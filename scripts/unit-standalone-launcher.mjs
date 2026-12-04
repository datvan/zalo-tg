import assert from 'node:assert/strict';
import { copyFileSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = mkdtempSync(path.join(tmpdir(), 'zalo-launcher-'));
try {
  mkdirSync(path.join(fixture, 'scripts'));
  mkdirSync(path.join(fixture, 'data'));
  const launcher = path.join(fixture, 'scripts/run-watchdog-pm2-hidden.ps1');
  copyFileSync(process.env.LAUNCHER_UNDER_TEST || path.join(root, 'scripts/run-watchdog-pm2-hidden.ps1'), launcher);
  const runtime = path.join(fixture, 'zalo-tg/runtime');
  const run = () => spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', launcher], {
    env: { ...process.env, LOCALAPPDATA: fixture }, encoding: 'utf8', timeout: 20000, windowsHide: true,
  });
  assert.equal(run().status, 1, 'missing runtime must fail');
  const log = path.join(fixture, 'data/watchdog-launcher.log');
  assert.ok(existsSync(log), 'early launcher failure must be logged');
  assert.match(readFileSync(log, 'utf8'), /Required runtime file missing/);
  mkdirSync(path.join(runtime, 'node_modules/pm2/bin'), { recursive: true });
  linkSync(process.execPath, path.join(runtime, 'node.exe'));
  writeFileSync(path.join(runtime, 'node_modules/pm2/bin/pm2'), '');
  const watchdog = path.join(fixture, 'scripts/watchdog-zalo-tg-pm2.mjs');
  writeFileSync(watchdog, `
    import assert from 'node:assert/strict';
    import path from 'node:path';
    assert.equal(process.env.PM2_HOME, path.join(process.env.LOCALAPPDATA, 'zalo-tg/pm2'));
    assert.equal(process.env.PM2_DAEMON_RPC_PORT, String.raw\`\\\\.\\pipe\\zalo-tg-rpc.sock\`);
    assert.equal(process.env.PATH.split(';')[0], path.dirname(process.execPath));
    assert.equal(process.cwd(), ${JSON.stringify(fixture)});
  `);
  const success = run();
  assert.equal(success.status, 0, success.stdout + success.stderr);
  writeFileSync(watchdog, 'process.exit(2);');
  assert.equal(run().status, 1, 'watchdog failure must reach task scheduler');
  assert.match(readFileSync(log, 'utf8'), /Watchdog exited with code 2/);
  console.log('unit-standalone-launcher: OK (missing runtime, isolated runtime, failure propagation)');
} finally {
  rmSync(fixture, { recursive: true, force: true });
}
