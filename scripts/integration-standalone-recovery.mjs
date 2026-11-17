import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = mkdtempSync(path.join(tmpdir(), 'zalo-recovery-'));
const pm2 = path.join(path.dirname(process.execPath), 'node_modules/pm2/bin/pm2');
const env = {
  ...process.env,
  PATH: `${path.dirname(process.execPath)};${process.env.SystemRoot}\\System32`,
  PM2_HOME: path.join(fixture, 'pm2'),
  PM2_DAEMON_RPC_PORT: `\\\\.\\pipe\\zalo-test-${process.pid}-rpc`,
  PM2_DAEMON_PUB_PORT: `\\\\.\\pipe\\zalo-test-${process.pid}-pub`,
  PM2_INTERACTOR_RPC_PORT: `\\\\.\\pipe\\zalo-test-${process.pid}-interactor`,
  PM2_SILENT: 'true',
  ZALO_TG_PM2_APP: 'zalo-recovery-test',
};
function run(script, args = []) {
  const result = spawnSync(process.execPath, [script, ...args], { env, cwd: fixture, encoding: 'utf8', timeout: 60000, windowsHide: true });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return result.stdout;
}
async function healthAfter(previousPid) {
  for (let i = 0; i < 100; i++) {
    try {
      const health = JSON.parse(readFileSync(path.join(fixture, 'data/health.json'), 'utf8'));
      if (health.pid !== previousPid && Date.now() - Date.parse(health.updatedAt) < 2000) return health;
    } catch {}
    await delay(200);
  }
  throw new Error('Private test app did not become healthy');
}
try {
  for (const dir of ['scripts', 'dist', 'data']) mkdirSync(path.join(fixture, dir));
  const watchdog = path.join(fixture, 'scripts/watchdog-zalo-tg-pm2.mjs');
  copyFileSync(path.join(root, 'scripts/watchdog-zalo-tg-pm2.mjs'), watchdog);
  writeFileSync(path.join(fixture, 'dist/index.js'), `
    const fs = require('node:fs');
    function heartbeat() { fs.writeFileSync('data/health.json', JSON.stringify({ pid: process.pid, status: 'ok', startedAt: new Date().toISOString(), updatedAt: new Date().toISOString(), queueRunning: false, queueLength: 0 })); }
    heartbeat(); setInterval(heartbeat, 300);
  `);
  run(watchdog);
  const initial = await healthAfter();
  assert.match(run(watchdog), /OK pm2=online/);
  process.kill(initial.pid);
  const recovered = await healthAfter(initial.pid);
  assert.notEqual(recovered.pid, initial.pid);
  assert.match(run(watchdog), /OK pm2=online/);
  run(pm2, ['kill']);
  run(watchdog);
  const coldRecovered = await healthAfter(recovered.pid);
  assert.notEqual(coldRecovered.pid, recovered.pid);
  console.log('integration-standalone-recovery: OK (cold start, healthy check, app crash, daemon loss)');
} finally {
  spawnSync(process.execPath, [pm2, 'kill'], { env, cwd: fixture, timeout: 10000, windowsHide: true, stdio: 'ignore' });
  rmSync(fixture, { recursive: true, force: true });
}
