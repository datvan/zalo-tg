import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import ts from 'typescript';
import { recoveryDecision } from '../dist/utils/recoveryPolicy.js';
import { restartStopped, waitingCount, foreignHealth } from './watchdog-recovery.mjs';

const watchdog = readFileSync(new URL('./watchdog-zalo-tg-pm2.mjs', import.meta.url), 'utf8');
const now = Date.parse('2026-11-18T12:00:00Z');
const minute = 60_000;
const iso = ms => new Date(ms).toISOString();
const files = new Map();
let restarts = 0;
async function check({ time = now, pending = 3, failure = false, poll = time, uptime = now - 60 * minute, pid = 12, localServer = null, cooldown = false, holderPid = pid, holderStart = uptime, lockPid = holderPid, healthExtra = {}, lockHeld = true, reverifyFails = false, healthMode = 'normal', badStart = false } = {}) {
  const logs = [], requests = [], kills = [], pmCalls = [];
  let probes = 0;
  const health = { pid: holderPid, startedAt: iso(holderStart), updatedAt: iso(time), lastZaloEventAt: iso(time), lastTelegramPollAt: poll === null ? undefined : iso(poll), ...healthExtra };
  class Clock extends Date { static now() { return time; } }
  const context = vm.createContext({
    Date: Clock, Number, JSON, Math, Infinity, path, fileURLToPath: () => '/repo/scripts/watchdog-zalo-tg-pm2.mjs',
    process: { env: {}, execPath: '/runtime/node', exit() { throw new Error('EXIT'); } },
    config: { telegram: { token: 'SECRET_TOKEN', localServer } },
    https: { Agent: class {} }, http: { Agent: class {} }, AbortSignal,
    Telegram: class {
      constructor(token, options) { requests.push({ token, options }); }
      async callApi(method, payload, options) {
        requests.push({ method, payload, options });
        if (failure) throw new Error('network failed SECRET_TOKEN');
        return { pending_update_count: pending };
      }
    },
    recoveryDecision, restartStopped, waitingCount, foreignHealth,
    processAlive: () => false, killProcess: (target, tree) => kills.push({ target, tree }), processStartTime: () => badStart ? NaN : holderStart, isLockHeld: () => lockHeld && !(reverifyFails && ++probes > 2), sleep: () => {}, mkdirSync() {},
    existsSync: file => !file.endsWith('health.json') || healthMode !== 'missing',
    readFileSync(file) {
      if (file.endsWith('health.json')) {
        if (healthMode === 'missing') throw new Error('missing');
        if (healthMode === 'invalid') return '{';
        return JSON.stringify(health);
      }
      if (file.endsWith('bridge-lock.json')) return JSON.stringify({ pid: lockPid, processStartedAt: iso(holderStart) });
      if (file.endsWith('last-restart.txt') && cooldown) return String(time);
      if (!files.has(file)) throw new Error('missing');
      return files.get(file);
    },
    writeFileSync: (file, value) => files.set(file, value),
    appendFileSync() {}, console: { log: line => logs.push(line) },
    execFileSync(_node, args) {
      if (args.includes('jlist')) return JSON.stringify([{ name: 'zalo-tg', pid, pm2_env: { status: 'online', pm_uptime: uptime } }]);
      assert.ok(args.includes('restart') || args.includes('stop')); pmCalls.push(args[0]); if (args.includes('restart')) restarts++; return '';
    },
  });
  const source = watchdog.replace(/^import .*;\r?\n/gm, '').replaceAll('import.meta.url', '"file:///repo/scripts/watchdog-zalo-tg-pm2.mjs"');
  try { await vm.runInContext(`(async () => { ${source} })()`, context); }
  catch (err) { if (err.message !== 'EXIT') throw err; }
  assert.ok(logs.every(line => !line.includes('SECRET_TOKEN')), 'never log token, including errors');
  return { logs: logs.join('\n'), requests, kills, pmCalls };
}

assert.match((await check({ poll: null })).logs, /RESTART.*telegram-polling-stuck/, 'incident: fresh health and Zalo must not mask polling never started');
files.clear();
assert.match((await check({ poll: now - 6 * minute, pending: 0 })).logs, /RESTART.*telegram-polling-stuck/, 'stale poll must restart even without pending updates');
files.clear();
assert.doesNotMatch((await check({ poll: null, uptime: now - 4 * minute })).logs, /RESTART/);
assert.doesNotMatch((await check({ poll: now - 5 * minute })).logs, /RESTART/);
files.clear();
for (const minutes of [0, 2, 4]) assert.doesNotMatch((await check({ time: now + minutes * minute })).logs, /RESTART/);
assert.match((await check({ time: now + 6 * minute })).logs, /RESTART.*telegram-polling-stuck.*pending=3/);
files.clear();
await check(); await check({ time: now + 2 * minute });
assert.doesNotMatch((await check({ time: now + 4 * minute, pending: 2 })).logs, /RESTART/);
assert.doesNotMatch((await check({ time: now + 6 * minute, pending: 2 })).logs, /RESTART/);
assert.doesNotMatch((await check({ time: now + 8 * minute, pending: 0 })).logs, /RESTART/);
files.clear();
await check();
const failedProbe = await check({ time: now + 2 * minute, failure: true });
assert.match(failedProbe.logs, /WARN/);
assert.doesNotMatch(failedProbe.logs, /RESTART/);
assert.doesNotMatch((await check({ time: now + 6 * minute })).logs, /RESTART/);
files.clear();
await check();
assert.doesNotMatch((await check({ time: now + 6 * minute })).logs, /RESTART/, 'gap breaks consecutive evidence');
files.clear();
await check(); await check({ time: now + 2 * minute }); await check({ time: now + 4 * minute });
assert.doesNotMatch((await check({ time: now + 6 * minute, pid: 13 })).logs, /RESTART/, 'new process resets evidence');
const result = await check({ pending: 0, localServer: 'http://localhost:8081/custom' });
assert.equal(result.requests[0].options.apiRoot, 'http://localhost:8081/custom');
assert.equal(result.requests[1].method, 'getWebhookInfo');
assert.ok(result.requests[1].options.signal);
assert.match(result.logs, /pending=0.*tgPollAge=0s/);
assert.doesNotMatch(result.logs, /tgActiveAge=missing/);
const beforeCooldown = restarts;
assert.match((await check({ poll: null, cooldown: true })).logs, /SKIP restart cooldown reason=telegram-polling-stuck/);
assert.equal(restarts, beforeCooldown);

files.clear();
let holder = await check({ holderPid: 77, uptime: now - minute, holderStart: now - 60 * minute, pending: 0 });
assert.match(holder.logs, /OK .*watchedPid=77.*tgPollAge=0s/);
assert.deepEqual(holder.kills, []);
assert.deepEqual(holder.pmCalls, []);
files.clear();
holder = await check({ holderPid: 77, uptime: now - minute, holderStart: now - 60 * minute, healthExtra: { zaloConnectionState: 'disconnected' } });
assert.match(holder.logs, /KILLED verified holder pid=77.*zalo-disconnected/);
assert.deepEqual(holder.kills, [{ target: 77, tree: true }]);
assert.deepEqual(holder.pmCalls, []);
files.clear();
holder = await check({ holderPid: 77, uptime: now - minute, holderStart: now - 60 * minute, poll: null });
assert.match(holder.logs, /KILLED verified holder pid=77.*telegram-polling-stuck/);
assert.deepEqual(holder.pmCalls, []);
files.clear();
holder = await check({ holderPid: 77, uptime: now - minute, holderStart: now - 60 * minute, healthExtra: { queueRunning: true, currentJobStartedAt: iso(now - 30 * minute) } });
assert.match(holder.logs, /KILLED verified holder pid=77.*queue stuck/);
assert.deepEqual(holder.pmCalls, []);
files.clear();
holder = await check({ holderPid: 77, healthExtra: { zaloConnectionState: 'disconnected' }, reverifyFails: true });
assert.deepEqual(holder.kills, []);
assert.deepEqual(holder.pmCalls, []);
assert.match(holder.logs, /could not be verified/);
files.clear();
holder = await check({ holderPid: 77, lockPid: 78, badStart: true, healthExtra: { zaloConnectionState: 'disconnected' } });
assert.deepEqual(holder.kills, []);
assert.deepEqual(holder.pmCalls, []);
assert.match(holder.logs, /unverified/);
files.clear();
for (const healthMode of ['missing', 'invalid', 'normal']) {
  const healthExtra = healthMode === 'normal' ? { pid: 12 } : {};
  holder = await check({ holderPid: 77, holderStart: now - 4 * minute, healthMode, healthExtra });
  assert.match(holder.logs, /boot grace/);
  assert.deepEqual(holder.kills, []);
  assert.deepEqual(holder.pmCalls, []);
  files.clear();
  holder = await check({ holderPid: 77, holderStart: now - 6 * minute, healthMode, healthExtra });
  assert.match(holder.logs, /KILLED verified holder pid=77.*holder health stale/);
  assert.deepEqual(holder.kills, [{ target: 77, tree: true }]);
  assert.deepEqual(holder.pmCalls, []);
  files.clear();
}
holder = await check({ holderPid: 77, holderStart: now - 6 * minute, healthExtra: { updatedAt: iso(now - 4 * minute) } });
assert.deepEqual(holder.kills, [{ target: 77, tree: true }]);
assert.deepEqual(holder.pmCalls, []);
files.clear();

// Exercise the bot's real callApi wrapper without credentials, network or runtime files.
const botSource = readFileSync(new URL('../src/telegram/bot.ts', import.meta.url), 'utf8');
const marks = [], calls = [];
const botContext = vm.createContext({
  config: { telegram: { token: 'fixture' } }, https: { Agent: class {} }, http: { Agent: class {} },
  markHealth: patch => marks.push(patch), console,
  Telegraf: class {
    telegram = { async callApi(...args) { calls.push(args); if (args[1]?.fail) throw new Error('ECONNRESET'); return args[1]?.result ?? []; } };
    catch() {}
  },
});
vm.runInContext(ts.transpileModule(botSource.replace(/^import .*;\r?\n/gm, '').replace(/^export /gm, ''), {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None },
}).outputText, botContext);
const call = (method, payload, options) => { botContext.fixture = { method, payload, options }; return vm.runInContext('tgBot.telegram.callApi(fixture.method, fixture.payload, fixture.options)', botContext); };
const options = { signal: new AbortController().signal };
const empty = await call('getUpdates', { timeout: 50 }, options);
assert.equal(empty.length, 0);
assert.equal(calls[0][2], options, 'preserve abort signal');
assert.ok(Number.isFinite(Date.parse(marks[0]?.lastTelegramPollAt)), 'empty polls update heartbeat');
assert.equal(marks[0].lastTelegramUpdateAt, undefined, 'polling is not traffic');
await call('getUpdates', { result: [{ update_id: 1 }] });
assert.equal(marks.length, 2);
await call('getWebhookInfo', {});
await assert.rejects(call('getUpdates', { fail: true }), /ECONNRESET/);
assert.equal(marks.length, 2, 'failed polls and other methods cannot refresh heartbeat');
console.log('unit-watchdog-telegram-polling: OK');
