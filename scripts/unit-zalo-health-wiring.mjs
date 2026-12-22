import assert from 'node:assert';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { EventEmitter } from 'node:events';
import ts from 'typescript';

// Regression guard for the 2026-07 incident: src/zalo/handler.ts silently lost every
// markHealth() call in a live hotpatch (no commit, so `git blame` couldn't find it).
// hasZaloEverWorked/zaloEventAge depend entirely on lastZaloEventAt / lastZaloToTgSuccessAt
// being written from real message traffic — scripts/unit-watchdog-zalo-stale.mjs only tests
// the shouldRestart() decision function with hand-fed fixtures, so it could not (and did
// not) catch the sensor itself going dark. This test asserts the actual source wiring:
// the handler files that are supposed to report traffic really do call markHealth with the
// specific fields the watchdog's staleness detectors read.

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const srcDir = path.resolve(__dirname, '..', 'src');

function read(relPath) {
  return readFileSync(path.join(srcDir, relPath), 'utf8');
}

function assertCallsMarkHealth(source, file, field) {
  const importsMarkHealth = /import\s*\{[^}]*\bmarkHealth\b[^}]*\}\s*from\s*['"][^'"]*health\.js['"]/.test(source);
  assert.ok(importsMarkHealth, `${file} must import markHealth from health.js`);
  const pattern = new RegExp(`markHealth\\(\\{[^}]*\\b${field}\\b[^}]*\\}\\)`);
  assert.ok(pattern.test(source), `${file} must call markHealth({ ${field}: ... }) somewhere — traffic sensor for this field is missing`);
}

const zaloHandler = read('zalo/handler.ts');
assertCallsMarkHealth(zaloHandler, 'src/zalo/handler.ts', 'lastZaloEventAt');
assertCallsMarkHealth(zaloHandler, 'src/zalo/handler.ts', 'lastZaloToTgSuccessAt');

const telegramHandler = read('telegram/handler.ts');
assertCallsMarkHealth(telegramHandler, 'src/telegram/handler.ts', 'lastTelegramUpdateAt');
assertCallsMarkHealth(telegramHandler, 'src/telegram/handler.ts', 'lastTgToZaloSuccessAt');

// The coordinator owns retry so retired zca-js listeners cannot resurrect through
// an internal retry timer. It must observe lifecycle events and use a bounded,
// jittered backoff instead of delegating retry to zca-js.
const indexTs = read('bridge.ts');
assert.ok(/listener\.start\(\s*\{\s*retryOnClose:\s*false/.test(indexTs), 'src/bridge.ts must disable zca-js internal retry');
assert.ok(/RECOVERY_MAX_ATTEMPTS/.test(indexTs), 'src/bridge.ts must bound coordinator reconnect attempts');
assert.ok(/recoveryDelay/.test(indexTs), 'src/bridge.ts must use recovery backoff with jitter');
assert.ok(/listener\.on\(\s*['"]error['"]/.test(indexTs), 'src/bridge.ts must handle listener "error" events');
assert.ok(/listener\.on\(\s*['"]closed['"]/.test(indexTs), 'src/bridge.ts must handle listener "closed" events');
assert.ok(!/process\.exit\(14\)/.test(indexTs), 'closed listener must not crash-loop PM2 with exit 14');
assert.match(indexTs, /recoveryDecision\(getHealth\(\)\)/);
assert.ok(/setTelegramApi\s*=\s*setupTelegramHandler/.test(indexTs), 'bridge.ts must own the Telegram API setter');
assert.ok(/stopOwnedApi\(false\)/.test(indexTs), 'installing a freshly authenticated API must preserve the QR login cache');
assert.ok(/wiredZaloApis\.has\(api as object\)/.test(indexTs), 'Zalo handler wiring must be idempotent per API instance');
assert.ok(/api: ZaloAPI \| null/.test(telegramHandler), 'Telegram API setter must accept null during recovery');
assert.equal((telegramHandler.match(/tgBot\.command\(['"]login['"]/g) ?? []).length, 1, 'Telegram must register exactly one /login handler');
assert.ok(/await onNewApi\(newApi\)/.test(telegramHandler), '/login must await installation before releasing its lease');

// Run the actual coordinator with fake transport and time; no bridge startup or disk writes.
function recoveryHarness() {
  let health = { status: 'ok', zaloConnectionState: 'connected' }, attempts = 0, notices = 0;
  let fail = true, closeCode;
  const timers = new Map();
  const handlers = { stopRetries() {}, replay() {} };
  const api = () => {
    const listener = new EventEmitter();
    listener.start = () => closeCode ? listener.emit('closed', closeCode, 'fixture') : listener.emit('connected');
    listener.stop = () => {};
    return { listener };
  };
  const context = vm.createContext({
    console: { log() {}, warn() {}, error() {} }, process: { on() {} },
    setInterval: () => ({ unref() {} }), clearInterval() {},
    setTimeout: (fn, ms) => { const timer = { fn, ms, unref() {} }; timers.set(timer, timer); return timer; },
    clearTimeout: timer => timers.delete(timer),
    startHealth: () => () => {}, startSocialVideoMonitor: () => () => {},
    createHistoryAuditService: () => ({ stop() {} }), setupZaloHandler: () => handlers,
    resetZaloApi() {}, getHealth: () => health,
    markHealth: patch => { health = { ...health, ...patch }; },
    tgBot: { telegram: { sendMessage: async () => { notices++; } } }, config: { telegram: { groupId: 'fixture' } },
    getZaloApi: async () => { attempts++; if (fail) throw new Error('fetch failed'); return api(); },
  });
  const prefix = indexTs.slice(0, indexTs.indexOf('async function main()')).replace(/^import .*;\r?\n/gm, '');
  vm.runInContext(ts.transpileModule(prefix, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText, context);
  vm.runInContext('sleep = async () => {};', context);
  return {
    get health() { return health; }, get attempts() { return attempts; }, get notices() { return notices; },
    get scheduled() { return [...timers.values()].filter(t => t.ms === 300_000); },
    connect(code) { fail = false; closeCode = code; },
    async close(code = 1006) {
      context.fixture = api();
      vm.runInContext('activeZaloApi = fixture; activeGeneration = 1;', context);
      await vm.runInContext(`recoverZalo(fixture, ${code}, 'fixture', 1)`, context);
    },
    async tick() {
      const timer = this.scheduled[0];
      assert.ok(timer, 'exhaustion must schedule background retry');
      timers.delete(timer); timer.fn();
      // Drain the bounded async retry chain without waiting on wall-clock timers.
      for (let i = 0; i < 100; i++) await Promise.resolve();
    },
    login() { return vm.runInContext('claimCoordinator()', context); },
    shutdown() { vm.runInContext('stopping = true; clearTimeout(recoveryTimer);', context); },
  };
}
const recovery = recoveryHarness();
await recovery.close();
assert.equal(recovery.attempts, 5);
assert.equal(recovery.health.zaloConnectionState, 'disconnected');
assert.equal(recovery.notices, 1);
const recoveryStartedAt = recovery.health.zaloRecoveryStartedAt;
await recovery.tick();
assert.equal(recovery.attempts, 10, 'background retry must continue after initial budget');
assert.equal(recovery.health.zaloRecoveryStartedAt, recoveryStartedAt, 'background attempts must preserve failure age');
assert.equal(recovery.notices, 1, 'background retries must not repeat Telegram notice');
recovery.connect();
await recovery.tick();
assert.equal(recovery.health.zaloConnectionState, 'connected');
assert.equal(recovery.health.zaloRecoveryStartedAt, undefined);
assert.equal(recovery.scheduled.length, 0);
for (const code of [3000, 3003]) {
  const kicked = recoveryHarness();
  await kicked.close(code);
  assert.equal(kicked.attempts, 0);
  assert.equal(kicked.health.zaloLoginRequired, true);
  assert.equal(kicked.scheduled.length, 0);
  const candidate = recoveryHarness();
  candidate.connect(code);
  await candidate.close();
  assert.equal(candidate.attempts, 1, 'kick during reconnect must stop retries too');
  assert.equal(candidate.health.zaloLoginRequired, true);
  assert.equal(candidate.scheduled.length, 0);
}
const manual = recoveryHarness();
await manual.close();
const release = manual.login();
assert.ok(release);
assert.equal(manual.scheduled.length, 0, '/login must cancel pending background retry');
release();
const stopped = recoveryHarness();
await stopped.close();
stopped.shutdown();
assert.equal(stopped.scheduled.length, 0);
console.log('unit-zalo-health-wiring: OK');
