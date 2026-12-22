import { recoveryDecision } from '../dist/utils/recoveryPolicy.js';
import { restartStopped, waitingCount, foreignHealth, processAlive, killProcess, processStartTime, isLockHeld, sleep } from './watchdog-recovery.mjs';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Telegram } from 'telegraf';
import https from 'node:https';
import http from 'node:http';
import { config } from '../dist/config.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dataDir = path.resolve(root, process.env.DATA_DIR || 'data');
const logPath = path.join(dataDir, 'watchdog-pm2.log');
const healthPath = path.join(dataDir, 'health.json');
const app = process.env.ZALO_TG_PM2_APP || 'zalo-tg';
const maxHealthAgeMs = Number(process.env.WATCHDOG_MAX_HEALTH_AGE_MS || 3 * 60_000);
const maxJobAgeMs = Number(process.env.WATCHDOG_MAX_JOB_AGE_MS || (Number(process.env.SOCIAL_JOB_TIMEOUT_MS || 12 * 60_000) + 3 * 60_000));
const bootGraceMs = Number(process.env.WATCHDOG_BOOT_GRACE_MS || 5 * 60_000);
const minRestartGapMs = Number(process.env.WATCHDOG_MIN_RESTART_GAP_MS || 2 * 60_000);
const maxZaloEventAgeMs = Number(process.env.WATCHDOG_MAX_ZALO_EVENT_AGE_MS || 3 * 60 * 60_000);
const minZaloRuntimeBeforeStaleMs = Number(process.env.WATCHDOG_MIN_ZALO_RUNTIME_BEFORE_STALE_MS || 30 * 60_000);
const maxTgActiveAgeMs = Number(process.env.WATCHDOG_MAX_TG_ACTIVE_AGE_MS || 30 * 60_000);
const maxBidirectionalSilenceMs = Number(process.env.WATCHDOG_MAX_BIDIRECTIONAL_SILENCE_MS || 3 * 60 * 60_000);
const maxTrafficSilenceMs = Number(process.env.WATCHDOG_MAX_TRAFFIC_SILENCE_MS || 3 * 60 * 60_000);
const activeStartHour = Number(process.env.WATCHDOG_ACTIVE_START_HOUR || 8);
const activeEndHour = Number(process.env.WATCHDOG_ACTIVE_END_HOUR || 23);
const markerPath = path.join(dataDir, 'watchdog-pm2-last-restart.txt');
const pollingStatePath = path.join(dataDir, 'watchdog-telegram-polling.json');
const waitingStatePath = path.join(dataDir, 'watchdog-waiting-restart.json');
const maxPollAgeMs = 5 * 60_000;
const maxProbeGapMs = 3 * 60_000;
const pm2Script = path.join(path.dirname(process.execPath), 'node_modules', 'pm2', 'bin', 'pm2');

mkdirSync(dataDir, { recursive: true });

function log(msg) {
  const line = `${new Date().toISOString()} ${msg}\n`;
  appendFileSync(logPath, line, 'utf8');
  console.log(line.trim());
}

function pm2(args) {
  return execFileSync(process.execPath, [pm2Script, ...args], {
    cwd: root,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 45_000,
  }).trim();
}

function getPm2App() {
  const raw = pm2(['jlist']);
  const match = raw.match(/\[.*\]/s);
  const list = match ? JSON.parse(match[0]) : [];
  return list.find(p => p?.name === app);
}

function ageMs(ts) {
  if (!ts) return Infinity;
  const t = Date.parse(ts);
  return Number.isFinite(t) ? Date.now() - t : Infinity;
}

function sec(ms) {
  return Number.isFinite(ms) ? `${Math.round(ms / 1000)}s` : 'missing';
}

function inCooldown() {
  try {
    const ts = Number(readFileSync(markerPath, 'utf8'));
    return Number.isFinite(ts) && Date.now() - ts < minRestartGapMs;
  } catch { return false; }
}

function markRestart() {
  writeFileSync(markerPath, String(Date.now()), 'utf8');
}

async function restart(reason) {
  if (inCooldown()) return log(`SKIP restart cooldown reason=${reason}`);
  if (watchedHolder) {
    const verified = await foreignHealth(holderCheck);
    if (typeof verified !== 'object' || verified.pid !== watchedHolder.pid || verified.startedAt !== watchedHolder.startedAt) {
      log('WARN holder changed or could not be verified; doing nothing');
      return;
    }
    try {
      killProcess(verified.pid, true);
      markRestart();
      log(`KILLED verified holder pid=${verified.pid} reason=${reason}`);
    } catch (err) {
      log(`WARN holder kill failed: ${err?.message || err}`);
      process.exitCode = 2;
    }
    return;
  }
  log(`RESTART ${app}: ${reason}`);
  try {
    restartStopped({ pid: proc?.pid, app, pm2, alive: processAlive, kill: pid => killProcess(pid, true), wait: sleep, log });
    markRestart();
    log('RESTART OK');
  } catch (err) {
    log(`RESTART FAILED: ${err?.message || err}`);
    process.exitCode = 2;
  }
}

let proc;
let watchedHolder;
let holderCheck;
try { proc = getPm2App(); }
catch (err) { log(`PM2 jlist failed: ${err?.message || err}`); process.exit(2); }

if (!proc) {
  try { writeFileSync(waitingStatePath, JSON.stringify({ count: 0 }), 'utf8'); }
  catch { log('WARN waiting restart observation could not be saved'); }
  log(`PM2 app missing: ${app}; trying start via pm2 start dist/index.js --name ${app}`);
  try { pm2(['start', 'dist/index.js', '--name', app, '--interpreter', process.execPath, '--restart-delay', '5000']); markRestart(); log('START OK'); } catch (err) { log(`START FAILED: ${err?.message || err}`); process.exitCode = 2; }
  process.exit();
}

holderCheck = {
  pmPid: proc.pid,
  readLock: () => JSON.parse(readFileSync(path.join(dataDir, 'bridge-lock.json'), 'utf8')),
  lockHeld: () => isLockHeld(dataDir), startTime: processStartTime, log,
};
const initialHolder = await foreignHealth(holderCheck);
if (initialHolder === 'handled') process.exit();
if (typeof initialHolder === 'object') watchedHolder = initialHolder;

if (watchedHolder) {
  let health;
  try { health = JSON.parse(readFileSync(healthPath, 'utf8')); } catch { /* Missing or invalid health. */ }
  const age = ageMs(health?.updatedAt);
  if (health?.pid !== watchedHolder.pid || !Number.isFinite(age) || age > maxHealthAgeMs) {
    const uptime = Date.now() - watchedHolder.startedAt;
    if (uptime < bootGraceMs) log(`SKIP restart boot grace uptime=${sec(uptime)} reason=holder health stale`);
    else await restart('holder health stale');
    process.exit();
  }
}

let previousWaiting = 0;
try { previousWaiting = JSON.parse(readFileSync(waitingStatePath, 'utf8')).count; } catch { /* No prior observation. */ }
const waiting = waitingCount(proc.pm2_env?.status, previousWaiting);
try { writeFileSync(waitingStatePath, JSON.stringify({ count: waiting }), 'utf8'); }
catch { log('WARN waiting restart observation could not be saved'); if (waiting) process.exit(2); }
if (!watchedHolder && waiting && waiting < 3) {
  log(`SKIP pm2 waiting restart observation=${waiting}/3`);
  process.exit();
}

if (!watchedHolder && proc.pm2_env?.status !== 'online') {
  await restart(`pm2 status=${proc.pm2_env?.status || 'unknown'}`);
  process.exit();
}

if (!existsSync(healthPath)) {
  await restart('health.json missing');
  process.exit();
}

let h;
try { h = JSON.parse(readFileSync(healthPath, 'utf8')); }
catch { await restart('health.json invalid'); process.exit(); }

const updatedAge = ageMs(h.updatedAt);
const stale = !Number.isFinite(updatedAge) || updatedAge > maxHealthAgeMs;
holderCheck = { ...holderCheck, health: h, stale };
const foreign = await foreignHealth(holderCheck);
if (foreign === 'handled') process.exit();
if (typeof foreign === 'object') watchedHolder = foreign;
if (watchedHolder && (h?.pid !== watchedHolder.pid || stale)) {
  const uptime = Date.now() - watchedHolder.startedAt;
  if (uptime < bootGraceMs) log(`SKIP restart boot grace uptime=${sec(uptime)} reason=holder health stale`);
  else await restart('holder health stale');
  process.exit();
}
if (stale) {
  // A just-restarted app on a loaded machine can take minutes before its first health write;
  // the stale age then still belongs to the previous process. Give it a boot grace first.
  const uptimeMs = Date.now() - (watchedHolder?.startedAt ?? Number(proc.pm2_env?.pm_uptime));
  if (Number.isFinite(uptimeMs) && uptimeMs >= 0 && uptimeMs < bootGraceMs) {
    log(`SKIP restart boot grace uptime=${sec(uptimeMs)} reason=health stale ${sec(updatedAge)}`);
    process.exit();
  }
  await restart(`health stale ${sec(updatedAge)}`);
  process.exit();
}

const zaloStartedAge = ageMs(h.zaloStartedAt || h.startedAt);
const zaloEventAge = ageMs(h.lastZaloEventAt || h.lastZaloToTgSuccessAt);
const tgActiveAge = Math.min(ageMs(h.lastTelegramUpdateAt), ageMs(h.lastTgToZaloSuccessAt));
const trafficAge = ageMs(h.lastTrafficAt || h.lastZaloEventAt || h.lastTelegramUpdateAt || h.lastTgToZaloSuccessAt || h.lastZaloToTgSuccessAt);
const hasZaloEverWorked = !!(h.lastZaloEventAt || h.lastZaloToTgSuccessAt);
const hasTelegramEverWorked = !!(h.lastTelegramUpdateAt || h.lastTgToZaloSuccessAt);
const hasTrafficEverWorked = !!(h.lastTrafficAt || hasZaloEverWorked || hasTelegramEverWorked);
const tgSideActive = Number.isFinite(tgActiveAge) && tgActiveAge <= maxTgActiveAgeMs;
const watchedPid = watchedHolder?.pid ?? proc.pid;
const watchedStartedAt = watchedHolder?.startedAt ?? Number(proc.pm2_env?.pm_uptime);
const tgPollAge = h.pid === watchedPid ? ageMs(h.lastTelegramPollAt) : Infinity;
const processAge = Date.now() - watchedStartedAt;
const processKey = `${watchedPid}:${watchedStartedAt}`;
let pendingCount;
let pollingState;
try {
  const telegram = new Telegram(config.telegram.token, {
    apiRoot: config.telegram.localServer || 'https://api.telegram.org',
    agent: config.telegram.localServer?.startsWith('http:') ? new http.Agent({ family: 4 }) : new https.Agent({ family: 4 }),
  });
  const info = await telegram.callApi('getWebhookInfo', {}, { signal: AbortSignal.timeout(10_000) });
  if (!Number.isSafeInteger(info.pending_update_count) || info.pending_update_count < 0) throw new Error('invalid pending count');
  pendingCount = info.pending_update_count;
  let previous;
  try { previous = JSON.parse(readFileSync(pollingStatePath, 'utf8')); } catch { /* First check starts a new observation. */ }
  const now = Date.now();
  if (pendingCount > 0 && processAge > maxPollAgeMs) {
    const consecutive = previous?.processKey === processKey
      && Number.isFinite(previous.checkedAt) && now >= previous.checkedAt && now - previous.checkedAt <= maxProbeGapMs
      && Number.isSafeInteger(previous.pendingCount) && previous.pendingCount > 0 && pendingCount >= previous.pendingCount
      && Number.isFinite(previous.since) && previous.since <= previous.checkedAt;
    pollingState = { processKey, checkedAt: now, pendingCount, since: consecutive ? previous.since : now };
  }
} catch {
  // Telegram errors can include the request URL/token. Never log the raw error.
  log('WARN Telegram getWebhookInfo failed; backlog evidence reset');
}
try { writeFileSync(pollingStatePath, JSON.stringify(pollingState || {}), 'utf8'); }
catch { log('WARN Telegram polling observation could not be saved'); }

if (processAge > maxPollAgeMs && (tgPollAge > maxPollAgeMs || (pollingState && Date.now() - pollingState.since >= maxPollAgeMs))) {
  await restart(`telegram-polling-stuck pending=${pendingCount ?? 'unknown'} tgPollAge=${sec(tgPollAge)} backlogAge=${pollingState ? sec(Date.now() - pollingState.since) : 'none'}`);
  process.exit();
}
const decision = recoveryDecision(h, Date.now(), { maxZaloEventAgeMs, minZaloRuntimeBeforeStaleMs, maxTgActiveAgeMs, maxBidirectionalSilenceMs, maxTrafficSilenceMs, activeStartHour, activeEndHour });
if (decision?.confirmed) { await restart(decision.reason); process.exit(); }
if (decision) log(`SUSPECT ${decision.reason}; quiet traffic alone does not prove failure`);

if (h.queueRunning && h.currentJobStartedAt) {
  const jobAge = ageMs(h.currentJobStartedAt);
  if (Number.isFinite(jobAge) && jobAge > maxJobAgeMs) {
    await restart(`queue stuck ${sec(jobAge)} job=${h.currentJob || 'unknown'} len=${h.queueLength || 0}`);
    process.exit();
  }
}

log(`OK pm2=online pid=${proc.pid} watchedPid=${watchedPid} healthAge=${sec(updatedAge)} trafficAge=${sec(trafficAge)} pending=${pendingCount ?? 'unknown'} tgPollAge=${sec(tgPollAge)} zaloEventAge=${sec(zaloEventAge)} queue=${h.queueRunning ? 'running' : 'idle'} len=${h.queueLength || 0}`);
