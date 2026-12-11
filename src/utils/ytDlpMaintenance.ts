import { existsSync, statSync } from 'fs';
import { spawn, runWithJobSignal } from './jobContext.js';
import { positiveEnv } from './paths.js';
import path from 'path';
import { markHealth } from '../health.js';

/**
 * Keeps yt-dlp itself current and watches for YouTube extraction breaking — the mirror of
 * facebookBrowserSession.ts's session watchdog, but for a different failure class. Facebook
 * downloads fail because a *session cookie* goes stale; YouTube downloads fail because the
 * *yt-dlp binary* falls behind YouTube's frequent client/extractor changes (e.g. the
 * android_vr player_client YouTube blocked in Aug 2026, fixed in yt-dlp 2026.08.19). A cookie
 * file can't fix that — only shipping a newer yt-dlp can, so this module's "refresh" step is
 * `pip install --upgrade yt-dlp` instead of a cookie export.
 */

export function ytDlpBinPath(): string {
  const envBin = process.env.YTDLP_BIN?.trim();
  const isFile = (file: string) => existsSync(file) && statSync(file).isFile();
  // Keep command-name overrides, but recover when a Python reinstall removed an absolute path.
  if (envBin && (!/[\\/]/.test(envBin) || isFile(envBin))) return envBin;
  const name = process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp';
  const candidates = (process.env.PATH || '').split(path.delimiter)
    .filter(Boolean).map(dir => path.resolve(dir.replace(/^"|"$/g, ''), name));
  if (process.platform === 'win32') {
    if (process.env.APPDATA) candidates.push(path.join(process.env.APPDATA, 'Python', 'Python311', 'Scripts', name));
    if (process.env.ProgramFiles) candidates.push(path.join(process.env.ProgramFiles, 'Python311', 'Scripts', name));
  }
  return candidates.find(isFile) || envBin || 'yt-dlp';
}

/** pip lives alongside yt-dlp.exe in the same Scripts directory when installed via `pip install
 * yt-dlp` (the case here) — deriving it from the yt-dlp path avoids a second hardcoded path that
 * could silently drift out of sync with YTDLP_BIN if that env var is ever overridden. */
function pipBinPath(): string {
  const envBin = process.env.PIP_BIN?.trim();
  if (envBin) return envBin;
  const ytDlpBin = ytDlpBinPath();
  return existsSync(ytDlpBin) ? path.join(path.dirname(ytDlpBin), 'pip.exe') : 'pip';
}

function runCapture(command: string, args: string[], timeoutMs: number): Promise<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }> {
  const { promise, resolve } = Promise.withResolvers<{ code: number | null; stdout: string; stderr: string; timedOut: boolean }>();
  const p = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; p.kill(); }, timeoutMs);
  p.stdout.on('data', d => { stdout += String(d); });
  p.stderr.on('data', d => { stderr += String(d); });
  p.on('close', code => { clearTimeout(timer); resolve({ code, stdout, stderr, timedOut }); });
  p.on('error', err => { clearTimeout(timer); resolve({ code: null, stdout, stderr: String(err), timedOut }); });
  return promise;
}

export async function currentYtDlpVersion(): Promise<string | undefined> {
  const { code, stdout } = await runCapture(ytDlpBinPath(), ['--version'], positiveEnv('YTDLP_VERSION_TIMEOUT_MS', 60_000));
  return code === 0 ? stdout.trim() : undefined;
}

/** `pip install --upgrade yt-dlp` — safe to run unconditionally: pip no-ops (exit 0, "already
 * satisfied") when already current, so this never needs a pre-check for whether an update
 * exists. Returns the version after the attempt regardless of whether it changed. */
export async function upgradeYtDlp(): Promise<{ ok: boolean; version?: string; error?: string }> {
  const { code, stderr } = await runCapture(pipBinPath(), ['install', '--upgrade', 'yt-dlp'], 120_000);
  if (code !== 0) return { ok: false, error: stderr.slice(-800) || `pip exit ${code}` };
  const version = await currentYtDlpVersion();
  return { ok: true, version };
}

/** A long-lived, stable, publicly embeddable YouTube video used purely as an extraction canary —
 * not shown to users, just downloaded (`--simulate`, no bytes written) to prove yt-dlp can still
 * resolve a playable format against YouTube's current client requirements. */
const CANARY_URL = process.env.YTDLP_CANARY_URL?.trim() || 'https://www.youtube.com/watch?v=jNQXAC9IVRw';

export type YtDlpCheckResult = { alive: boolean; timedOut?: boolean; reason?: string };

/** A slow check (yt-dlp took longer than the limit and was killed) is NOT proof YouTube broke:
 * it reports `timedOut` with `alive: false` so callers can tell it apart from a real failure. */
export async function checkYtDlpExtractionAlive(timeoutMs = positiveEnv('YTDLP_CHECK_TIMEOUT_MS', 90_000)): Promise<YtDlpCheckResult> {
  const { code, stderr, timedOut } = await runCapture(
    ytDlpBinPath(),
    ['--no-warnings', '-f', 'bv*+ba/b', '--simulate', CANARY_URL],
    timeoutMs,
  );
  if (code === 0) return { alive: true };
  if (timedOut) return { alive: false, timedOut: true, reason: `kiểm tra yt-dlp quá thời gian (${Math.round(timeoutMs / 1000)} giây)` };
  return { alive: false, reason: stderr.trim().slice(-500) || `yt-dlp exit ${code}` };
}

/** One retry after a pause, so a transient slowdown or network blip does not raise an alert. */
export async function checkYtDlpExtractionWithRetry(
  check: () => Promise<YtDlpCheckResult> = checkYtDlpExtractionAlive,
  retryDelayMs = 30_000,
): Promise<YtDlpCheckResult> {
  const first = await check();
  if (first.alive) return first;
  await new Promise(r => setTimeout(r, retryDelayMs));
  const second = await check();
  // A genuine failure on the first try must not be hidden by a slow second try.
  return second.alive || !second.timedOut || first.timedOut ? second : first;
}

const DEFAULT_CHECK_INTERVAL_MS = 6 * 60 * 60_000; // matches the Facebook session watchdog cadence.
const ALERT_COOLDOWN_MS = 12 * 60 * 60_000;
let lastAlertAt = 0;

/** Runs immediately and then on an interval: upgrades yt-dlp (a no-op when already current),
 * then confirms extraction still works against the canary video. If extraction is broken even
 * after the upgrade attempt, alerts (rate limited) — this is the case that needs a human, since
 * it means YouTube broke something newer than the latest yt-dlp release supports yet. */
export function startYtDlpWatchdog(onExtractionDead: (reason: string) => void): () => void {
  const controller = new AbortController();
  let stopped = false;
  let running = false;
  const run = () => runWithJobSignal(controller.signal, async () => {
    if (stopped || running) return;
    running = true;
    try {
    const upgrade = await upgradeYtDlp().catch(err => ({ ok: false as const, version: undefined, error: err instanceof Error ? err.message : String(err) }));
    if (!upgrade.ok) console.warn('[YtDlpWatchdog] upgrade failed:', upgrade.error);
    else if (upgrade.version) console.log(`[YtDlpWatchdog] yt-dlp version: ${upgrade.version}`);

    let result: YtDlpCheckResult;
    try {
      result = await checkYtDlpExtractionWithRetry();
    } catch (err) {
      console.warn('[YtDlpWatchdog] extraction check failed:', err instanceof Error ? err.message : err);
      return;
    }
    if (result.alive) {
      markHealth({ ytDlpOk: true, ytDlpCheckedAt: new Date().toISOString(), ytDlpVersion: upgrade.version, ytDlpError: undefined });
      return;
    }
    if (result.timedOut) {
      // Unknown, not broken: leave ytDlpOk unset so nothing reads a slow check as a dead extractor.
      markHealth({ ytDlpOk: undefined, ytDlpCheckedAt: new Date().toISOString(), ytDlpVersion: upgrade.version, ytDlpError: result.reason });
      // Both attempts were too slow, not a proven YouTube break: log only, no Telegram alert.
      console.warn(`[YtDlpWatchdog] extraction check timed out twice: ${result.reason}`);
      return;
    }
    markHealth({ ytDlpOk: false, ytDlpCheckedAt: new Date().toISOString(), ytDlpVersion: upgrade.version, ytDlpError: result.reason });
    console.warn(`[YtDlpWatchdog] extraction dead even after upgrade attempt: ${result.reason}`);
    const now = Date.now();
    if (now - lastAlertAt > ALERT_COOLDOWN_MS) {
      lastAlertAt = now;
      onExtractionDead(result.reason ?? 'unknown');
    }
    } finally { running = false; }
  });
  void run().catch(err => console.warn('[YtDlpWatchdog]', err));
  const timer = setInterval(() => void run().catch(err => console.warn('[YtDlpWatchdog]', err)), positiveEnv('YTDLP_CHECK_INTERVAL_MS', DEFAULT_CHECK_INTERVAL_MS));
  timer.unref();
  return () => { stopped = true; clearInterval(timer); controller.abort(); };
}
