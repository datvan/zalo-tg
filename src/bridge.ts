import { checkDependencies } from './utils/dependencies.js';
import { clearSelfVideoMarkers } from './utils/selfVideoCaption.js';
import { recoveryDecision } from './utils/recoveryPolicy.js';
import { getZaloApi, resetZaloApi } from './zalo/client.js';
import { setupZaloHandler } from './zalo/handler.js';
import { tgBot } from './telegram/bot.js';
import { setupTelegramHandler } from './telegram/handler.js';
import { stopMtprotoClient } from './telegram/mtproto.js';
import { config } from './config.js';
import { getHealth, markError, markHealth, startHealth } from './health.js';
import { startFacebookSessionWatchdog, closeFacebookBrowser } from './utils/facebookBrowserSession.js';
import { startTikTokSessionWatchdog, closeTikTokBrowser } from './utils/tiktokBrowserSession.js';
import { launchWithRetry, registerShutdownHandler, requestShutdown } from './lifecycle.js';
import { startSocialVideoMonitor, stopSocialVideoQueue } from './utils/socialVideo.js';
import { startYtDlpWatchdog } from './utils/ytDlpMaintenance.js';
import { escapeHtml } from './utils/format.js';
import type { ZaloAPI } from './zalo/types.js';
import { createHistoryAuditService } from './utils/historyAuditService.js';
import { createCleanupRuntime } from './utils/dataCleanupRuntime.js';
import { PROJECT_ROOT } from './utils/paths.js';
import { getTgQueueState } from './utils/tgQueue.js';
import { listSocialVideoJobs } from './utils/durableSocialVideoQueue.js';

const disposers: Array<() => void> = [startHealth(), startSocialVideoMonitor()];
const wiredZaloApis = new WeakMap<object, ReturnType<typeof setupZaloHandler>>();
let setTelegramApi: ((api: ZaloAPI | null) => void) | null = null;
let activeZaloApi: ZaloAPI | null = null;
const historyAudit = createHistoryAuditService(() => activeZaloApi, job => {
  if (!zaloSocialVideo) throw new Error('Zalo video handler is unavailable');
  zaloSocialVideo.enqueue(job);
});
disposers.push(historyAudit.stop);
let zaloSocialVideo: ReturnType<typeof setupZaloHandler> | null = null;
let recoveryAttempt = 0;
let stopping = false;
const RECOVERY_BASE_DELAY_MS = 5_000;
const RECOVERY_MAX_DELAY_MS = 60_000;
const RECOVERY_MAX_ATTEMPTS = 5;
const RECOVERY_BACKGROUND_DELAY_MS = 5 * 60_000;
let recoveryTimer: ReturnType<typeof setTimeout> | undefined;

process.on('beforeExit', (code) => {
  console.error('[ProcessDiag] beforeExit', code, new Error('beforeExit stack').stack);
});
process.on('exit', (code) => {
  console.error('[ProcessDiag] exit', code);
});
process.on('uncaughtException', (err) => {
  console.error('[ProcessDiag] uncaughtException', err);
});
process.on('unhandledRejection', (reason) => {
  console.error('[ProcessDiag] unhandledRejection', reason);
});

const silenceMonitor = setInterval(() => {
  if (stopping) return;
  const decision = recoveryDecision(getHealth());
  if (decision && !decision.confirmed) console.warn(`[BridgeWatchdog] quiet traffic; transport failure unconfirmed: ${decision.reason}`);
}, 60_000);
silenceMonitor.unref();
disposers.push(() => clearInterval(silenceMonitor));

let coordinatorBusy = false;
let startGeneration = 0;
let activeGeneration: number | null = null;
let ownedCandidate: { api: ZaloAPI; generation: number } | null = null;
let pendingRecovery: { api: ZaloAPI; code: number; reason: string; generation: number } | null = null;
function claimCoordinator(): (() => void) | null {
  if (coordinatorBusy) return null;
  coordinatorBusy = true;
  clearTimeout(recoveryTimer);
  recoveryTimer = undefined;
  stopOwnedApi();
  return () => {
    coordinatorBusy = false;
    const pending = pendingRecovery;
    pendingRecovery = null;
    if (!pending || stopping) return;
    const stillOwned = (
      (activeZaloApi === pending.api && activeGeneration === pending.generation)
      || (ownedCandidate?.api === pending.api && ownedCandidate.generation === pending.generation)
    );
    if (stillOwned) void recoverZalo(pending.api, pending.code, pending.reason, pending.generation);
  };
}
function stopOwnedApi(resetCache = true): void {
  zaloSocialVideo?.stopRetries();
  zaloSocialVideo = null;
  const candidate = ownedCandidate;
  const oldApi = activeZaloApi;
  ownedCandidate = null;
  activeZaloApi = null;
  activeGeneration = null;
  startGeneration++;
  setTelegramApi?.(null);
  try { candidate?.api.listener.stop(); } catch (err) { console.warn('[Zalo] candidate listener stop failed:', err); }
  if (oldApi && oldApi !== candidate?.api) {
    try { oldApi.listener.stop(); } catch (err) { console.warn('[Zalo] old listener stop failed:', err); }
  }
  if (resetCache) resetZaloApi();
}

function wireZaloListenerDiagnostics(api: ZaloAPI, generation: number): void {
  api.listener.on('error', (err: unknown) => {
    const msg = `[Zalo] listener error: ${err instanceof Error ? err.message : String(err)}`;
    console.error(msg);
    markHealth({ status: 'error', lastError: msg.slice(0, 1000) });
  });
  api.listener.on('disconnected', (code: number, reason: string) => {
    console.warn(`[Zalo] listener disconnected code=${code} reason=${reason}`);
    markHealth({ status: 'error', lastError: `zalo disconnected code=${code} reason=${reason}`.slice(0, 1000) });
  });
  api.listener.on('closed', (code: number, reason: string) => {
    const ownsActive = api === activeZaloApi && activeGeneration === generation;
    const ownsCandidate = ownedCandidate?.api === api && ownedCandidate.generation === generation;
    if ((!ownsActive && !ownsCandidate) || stopping) return;
    const msg = `[Zalo] listener closed code=${code} reason=${reason}`;
    console.error(msg);
    markHealth({ status: 'error', lastError: msg.slice(0, 1000) });
    void recoverZalo(api, code, reason, generation);
  });
}

function sleep(ms: number): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const timer = setTimeout(resolve, ms);
  timer.unref?.();
  return promise;
}
async function startZalo(api: ZaloAPI): Promise<void> {
  if (api === activeZaloApi) return;
  const generation = ++startGeneration;
  ownedCandidate = { api, generation };
  if (!wiredZaloApis.has(api as object)) {
    zaloSocialVideo = setupZaloHandler(api, () => activeZaloApi);
    wireZaloListenerDiagnostics(api, generation);
    wiredZaloApis.set(api as object, zaloSocialVideo);
  }
  zaloSocialVideo = wiredZaloApis.get(api as object)!;
  const { promise, resolve, reject } = Promise.withResolvers<void>();
  const timeout = setTimeout(() => reject(new Error('Zalo listener connection timed out')), 30_000);
  const cleanup = () => {
    clearTimeout(timeout);
    api.listener.removeListener('connected', onConnected);
    api.listener.removeListener('closed', onClosed);
    api.listener.removeListener('error', onError);
  };
  const onConnected = () => { cleanup(); resolve(); };
  const onClosed = (code: number, reason: string) => {
    cleanup();
    reject(new Error(`Zalo listener closed before connect: code=${code} reason=${reason}`));
  };
  const onError = (err: unknown) => {
    cleanup();
    reject(err instanceof Error ? err : new Error(String(err)));
  };
  api.listener.once('connected', onConnected);
  api.listener.once('closed', onClosed);
  api.listener.once('error', onError);
  try {
    api.listener.start({ retryOnClose: false });
    await promise;
  } catch (err) {
    cleanup();
    if (ownedCandidate?.api === api && ownedCandidate.generation === generation) stopOwnedApi();
    throw err;
  }
  if (ownedCandidate?.api !== api || ownedCandidate.generation !== generation || stopping) {
    try { api.listener.stop(); } catch { /* already closed */ }
    throw new Error('Zalo listener candidate was superseded');
  }
  activeZaloApi = api;
  activeGeneration = generation;
  ownedCandidate = null;
  setTelegramApi?.(api);
  zaloSocialVideo?.replay();
  markHealth({ status: 'ok', zaloConnectionState: 'connected', zaloStartedAt: new Date().toISOString(), lastError: undefined, zaloRecoveryStartedAt: undefined, zaloLoginRequired: false });
  console.log('[Boot] Zalo listener connected');
}

function recoveryDelay(attempt: number): number {
  const ceiling = Math.min(RECOVERY_MAX_DELAY_MS, RECOVERY_BASE_DELAY_MS * 2 ** (attempt - 1));
  return Math.round(ceiling * (0.75 + Math.random() * 0.5));
}

async function notifyLoginRequired(message: string): Promise<void> {
  markHealth({ status: 'degraded', lastError: message.slice(0, 1000) });
  await tgBot.telegram.sendMessage(
    config.telegram.groupId,
    `⚠️ ${message}\nGửi <b>/login</b> để đăng nhập lại.`,
    { parse_mode: 'HTML' },
  ).catch(() => undefined);
}

async function recoverZalo(closedApi: ZaloAPI, code: number, reason: string, generation: number): Promise<void> {
  const ownsActive = activeZaloApi === closedApi && activeGeneration === generation;
  const ownsCandidate = ownedCandidate?.api === closedApi && ownedCandidate.generation === generation;
  if ((!ownsActive && !ownsCandidate) || stopping) return;
  if (coordinatorBusy) {
    pendingRecovery = { api: closedApi, code, reason, generation };
    return;
  }
  await retryZalo(code, reason);
}

async function retryZalo(code: number, reason: string, background = false): Promise<void> {
  if (stopping) return;
  const release = claimCoordinator();
  if (!release) {
    return;
  }
  try {
    if (code === 3000 || code === 3003) {
      stopOwnedApi();
      markHealth({ zaloConnectionState: 'disconnected', zaloLoginRequired: true, zaloRecoveryStartedAt: undefined });
      await notifyLoginRequired(`Zalo bị đóng kết nối (code ${code}: ${reason || 'duplicate/kick'}).`);
      return;
    }
    markHealth({ zaloRecoveryStartedAt: getHealth().zaloRecoveryStartedAt ?? new Date().toISOString(), zaloLoginRequired: false });
    stopOwnedApi();
    for (recoveryAttempt = 1; recoveryAttempt <= RECOVERY_MAX_ATTEMPTS; recoveryAttempt++) {
      await sleep(recoveryDelay(recoveryAttempt));
      if (stopping) return;
      try {
        const api = await getZaloApi();
        await startZalo(api);
        return;
      } catch (err) {
        const pending = pendingRecovery;
        if (pending && (pending.code === 3000 || pending.code === 3003)) {
          markHealth({ zaloConnectionState: 'disconnected', zaloLoginRequired: true, zaloRecoveryStartedAt: undefined });
          await notifyLoginRequired(`Zalo bị đóng kết nối (code ${pending.code}: duplicate/kick).`);
          stopOwnedApi();
          return;
        }
        const msg = `[Zalo] reconnect ${recoveryAttempt}/${RECOVERY_MAX_ATTEMPTS} failed: ${err instanceof Error ? err.message : String(err)}`;
        console.warn(msg);
        markHealth({ status: 'error', lastError: msg.slice(0, 1000) });
        stopOwnedApi();
      }
    }
    markHealth({ status: 'degraded', zaloConnectionState: 'disconnected' });
    if (!background) await notifyLoginRequired('[Zalo] reconnect failed: Zalo không thể tự kết nối lại sau số lần thử giới hạn. Tiếp tục thử mỗi 5 phút.');
    recoveryTimer = setTimeout(() => {
      recoveryTimer = undefined;
      void retryZalo(code, reason, true);
    }, RECOVERY_BACKGROUND_DELAY_MS);
    recoveryTimer.unref();
  } finally {
    recoveryAttempt = 0;
    release();
  }
}

async function installZaloApi(api: ZaloAPI): Promise<void> {
  if (api === activeZaloApi) return;
  stopOwnedApi(false);
  await startZalo(api);
}

async function main(): Promise<void> {
  for (const dependency of checkDependencies()) console.log('[Boot] Dependency', JSON.stringify(dependency));
  disposers.push(clearSelfVideoMarkers);
  console.log('╔══════════════════════════════════════╗');
  console.log('Zalo <-> Telegram Bridge  v1.0.1210');
  console.log('╚══════════════════════════════════════╝');

  // The coordinator owns publication: Telegram sees an API only after its listener connects.
  setTelegramApi = setupTelegramHandler(
    null,
    async (newApi) => { await installZaloApi(newApi); },
    claimCoordinator,
    historyAudit.run,
    api => api === activeZaloApi && zaloSocialVideo === wiredZaloApis.get(api as object) ? zaloSocialVideo : null,
  );

  // ── Start Telegram bot so /login can be received immediately ───────────────
  // Telegraf calls onLaunch after getMe(), before deleteWebhook() and polling.
  // Run boot side effects once; supervise the full launch promise below.
  const onTelegramLaunch = () => {
    console.log('[Boot] Telegram bot authenticated ✓');

    const cleanup = createCleanupRuntime({
      root: PROJECT_ROOT, dataDir: config.dataDir, adminUserIds: config.telegram.adminUserIds,
      enabled: process.env.CLEANUP_ENABLED === '1', forceDryRun: process.env.CLEANUP_FORCE_DRY_RUN === '1',
      queueBusy: () => {
        const health = getHealth();
        return stopping || health.queueRunning || health.queueLength > 0 || getTgQueueState().isBusy
          || listSocialVideoJobs().some(job => job.status === 'pending' || job.status === 'running');
      },
      send: (admin, message) => tgBot.telegram.sendMessage(admin, message),
    });
    if (cleanup) {
      disposers.push(() => cleanup.stop());
      cleanup.start();
      void cleanup.tick();
    } else console.warn('[Cleanup] Scheduler disabled: no admin recipient or unsupported DATA_DIR');

    // ── Attempt Zalo login in background ────────────────────────────────────
    // If credentials.json exists → connects automatically and updates currentApi.
    // If not → notifies the user to run /login.
    void (async () => {
      const releaseAutoLogin = claimCoordinator();
      if (!releaseAutoLogin) {
        console.warn('[Boot] Saved Zalo login skipped: another login/recovery is active');
        return;
      }
      try {
        const api = await getZaloApi();
        await startZalo(api);
      } catch (err) {
        console.warn('[Boot] Zalo auto-login failed:', err);
        await tgBot.telegram
          .sendMessage(
            config.telegram.groupId,
            '⚠️ Chưa đăng nhập Zalo. Gửi <b>/login</b> để đăng nhập.',
            { parse_mode: 'HTML' },
          )
          .catch(() => undefined);
      } finally {
        releaseAutoLogin();
      }
    })();

    disposers.push(startFacebookSessionWatchdog((reason) => {
      return tgBot.telegram
        .sendMessage(
          config.telegram.groupId,
          `⚠️ Kiểm tra phiên Facebook: <code>${escapeHtml(reason)}</code>\nĐăng nhập lại nếu cần: <code>node scripts/login-facebook-profile.mjs</code>`,
          { parse_mode: 'HTML' },
        );
    }, (expiresAt) => {
      const deadline = new Date(expiresAt).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' });
      return tgBot.telegram
        .sendMessage(
          config.telegram.groupId,
          `⚠️ Cookie đăng nhập Facebook còn dưới 24 giờ, dự kiến hết hạn lúc ${escapeHtml(deadline)} (giờ Việt Nam).\nPhiên có thể tự gia hạn; nếu cần, hãy đăng nhập lại. Đây là hạn cookie, không phải lịch Facebook thu hồi phiên.`,
          { parse_mode: 'HTML' },
        );
    }));

    disposers.push(startTikTokSessionWatchdog((reason) => tgBot.telegram.sendMessage(
      config.telegram.groupId,
      `⚠️ Kiểm tra phiên TikTok: <code>${escapeHtml(reason)}</code>\nĐăng nhập lại nếu cần: <code>node scripts/login-tiktok-profile.mjs</code>`,
      { parse_mode: 'HTML' },
    ), (expiresAt) => tgBot.telegram.sendMessage(
      config.telegram.groupId,
      `⚠️ Cookie đăng nhập TikTok còn dưới 24 giờ: ${escapeHtml(new Date(expiresAt).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' }))} (giờ Việt Nam).`,
      { parse_mode: 'HTML' },
    )));

    disposers.push(startYtDlpWatchdog((reason) => {
      tgBot.telegram
        .sendMessage(
          config.telegram.groupId,
          `⚠️ yt-dlp không tải được video YouTube ngay cả sau khi tự update — YouTube có thể vừa đổi thêm thứ mới. Cần kiểm tra thủ công: <code>yt-dlp -U</code> hoặc chờ bản yt-dlp mới hơn.\n<code>${escapeHtml(reason)}</code>`,
          { parse_mode: 'HTML' },
        )
        .catch(() => undefined);
    }));
  };

  registerShutdownHandler(async (signal, exitCode) => {
    stopping = true;
    clearTimeout(recoveryTimer);
    markHealth({ status: 'stopping' });
    console.log(`\n[Boot] Received ${signal}, shutting down...`);
    stopOwnedApi();
    const deadline = setTimeout(() => process.exit(exitCode), 25_000);
    try {
      try { tgBot.stop(signal); } catch {}
      for (const dispose of disposers) dispose();
      await stopSocialVideoQueue();
      await stopMtprotoClient();
      await closeFacebookBrowser();
      await closeTikTokBrowser();
    } finally {
      clearTimeout(deadline);
      process.exit(exitCode);
    }
  });

  process.once('SIGINT',  () => void requestShutdown('SIGINT'));
  process.once('SIGTERM', () => void requestShutdown('SIGTERM'));
  process.on('message', message => {
    if (message === 'shutdown') void requestShutdown('PM2');
  });

  await launchWithRetry(
    onLaunch => tgBot.launch({ allowedUpdates: ['message', 'callback_query', 'message_reaction', 'poll_answer', 'poll'] }, onLaunch),
    onTelegramLaunch,
    () => stopping,
  );
}

main().catch((err: unknown) => {
  markError(err);
  console.error('[Boot] Fatal error:', err);
  process.exit(1);
});





