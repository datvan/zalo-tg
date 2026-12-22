import { execFileSync } from 'node:child_process';
import net from 'node:net';
import { bridgeLockName } from '../dist/utils/bridgeLock.js';

export function restartStopped({ pid, app, pm2, alive, kill, wait, log }) {
  try { pm2(['stop', app]); } catch (err) { log(`WARN PM2 stop failed: ${err?.message || err}`); }
  const gone = () => {
    for (let i = 0; i < 30; i++) {
      if (!pid || !alive(pid)) return true;
      wait(1000);
    }
    return !pid || !alive(pid);
  };
  if (!gone()) {
    try { kill(pid); } catch (err) { log(`WARN kill failed: ${err?.message || err}`); }
    if (!gone()) throw new Error(`old PID ${pid} is still alive; refusing to start`);
  }
  pm2(['restart', app]);
}

export function waitingCount(status, previous) {
  return status === 'waiting restart' ? (Number.isSafeInteger(previous) && previous > 0 ? previous : 0) + 1 : 0;
}

export async function foreignHealth({ health, pmPid, stale, readLock, lockHeld, startTime, log }) {
  let held;
  try { held = await lockHeld(); } catch { log('WARN bridge lock status unknown; doing nothing'); return 'handled'; }
  if (!held) {
    if (!health?.pid || health.pid === pmPid || stale) return 'continue';
    log('WARN fresh foreign health without a held lock; doing nothing');
    return 'handled';
  }
  let lock, started;
  try {
    lock = readLock();
    if (lock?.pid === pmPid) return 'continue';
    if (Number.isSafeInteger(lock?.pid) && lock.pid > 0) started = await startTime(lock.pid);
  } catch { /* Cannot verify ownership. */ }
  const recorded = Date.parse(lock?.processStartedAt);
  if (!Number.isSafeInteger(lock?.pid) || lock.pid <= 0 || !Number.isFinite(recorded) || !Number.isFinite(started) || Math.abs(started - recorded) > 10_000) {
    log('WARN bridge lock held by unverified holder; doing nothing'); return 'handled';
  }
  return { pid: lock.pid, startedAt: recorded };
}

export function processAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (err) { if (err.code === 'ESRCH') return false; return true; }
}
export function killProcess(pid, tree = false) {
  if (process.platform === 'win32') execFileSync('taskkill', ['/PID', String(pid), ...(tree ? ['/T'] : []), '/F'], { windowsHide: true, timeout: 30_000 });
  else {
    if (tree) {
      const lines = execFileSync('ps', ['-eo', 'pid=,ppid='], { encoding: 'utf8', timeout: 10_000 }).trim().split('\n');
      const children = new Map();
      for (const line of lines) {
        const [child, parent] = line.trim().split(/\s+/).map(Number);
        if (!children.has(parent)) children.set(parent, []);
        children.get(parent).push(child);
      }
      const visit = parent => {
        for (const child of children.get(parent) || []) {
          visit(child);
          try { process.kill(child, 'SIGKILL'); } catch (err) { if (err.code !== 'ESRCH') throw err; }
        }
      };
      visit(pid);
    }
    process.kill(pid, 'SIGKILL');
  }
}
export function processStartTime(pid) {
  const output = process.platform === 'win32'
    ? execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`], { encoding: 'utf8', windowsHide: true, timeout: 10_000 })
    : execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', timeout: 10_000 });
  return Date.parse(output.trim());
}
export function isLockHeld(dataDir, connect = net.createConnection) {
  return new Promise((resolve, reject) => {
    const socket = connect(bridgeLockName(dataDir));
    socket.setTimeout(5000, () => { socket.destroy(); resolve(true); });
    socket.once('connect', () => { socket.destroy(); resolve(true); });
    socket.once('error', err => { if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') resolve(false); else reject(err); });
  });
}
export function sleep(ms) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
