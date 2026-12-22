import assert from 'node:assert';
import { recoveryDecision } from '../dist/utils/recoveryPolicy.js';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { restartStopped } from './watchdog-recovery.mjs';
function shouldRestart(h, now, cfg = {}) { return recoveryDecision(h, now, cfg)?.reason ?? false; }
const now=Date.parse('2026-06-02T04:02:54.442Z');
assert.strictEqual(shouldRestart({startedAt:'2026-05-31T06:34:18.049Z',zaloStartedAt:'2026-05-31T06:34:18.794Z',lastTelegramUpdateAt:'2026-06-02T04:02:51.215Z',lastTgToZaloSuccessAt:'2026-06-02T04:02:51.240Z',lastZaloEventAt:'2026-06-01T17:52:03.292Z',lastZaloToTgSuccessAt:'2026-06-01T17:52:14.693Z'}, now), 'zalo-listener-stale', 'old one-way incident must restart');
assert.strictEqual(shouldRestart({startedAt:'2026-06-02T04:00:00.000Z',zaloStartedAt:'2026-06-02T04:00:00.000Z',lastTelegramUpdateAt:'2026-06-02T04:02:51.000Z'}, now), false, 'fresh boot no false restart');
assert.strictEqual(shouldRestart({startedAt:'2026-05-31T00:00:00.000Z',zaloStartedAt:'2026-05-31T00:00:00.000Z'}, now, {activeStartHour:1, activeEndHour:23}), false, 'missing all traffic timestamps must not trigger bridge-traffic-stale');
assert.strictEqual(shouldRestart({startedAt:'2026-05-31T00:00:00.000Z',zaloStartedAt:'2026-05-31T00:00:00.000Z',lastTelegramUpdateAt:'2026-06-01T00:00:00.000Z'}, now, {activeStartHour:1, activeEndHour:23}), 'bridge-traffic-stale', 'stale recorded traffic may trigger bridge-traffic-stale');
assert.strictEqual(shouldRestart({startedAt:'2026-05-31T00:00:00.000Z',zaloStartedAt:'2026-05-31T00:00:00.000Z',lastTrafficAt:'2026-06-01T00:00:00.000Z'}, now, {activeStartHour:1, activeEndHour:23}), 'bridge-traffic-stale', 'stale recorded traffic timestamp may trigger bridge-traffic-stale');
assert.strictEqual(shouldRestart({startedAt:'2026-05-31T00:00:00.000Z',zaloStartedAt:'2026-05-31T00:00:00.000Z',lastTelegramUpdateAt:'2026-06-01T00:00:00.000Z',lastZaloEventAt:'2026-06-01T17:52:03.292Z'}, now, {activeStartHour:20, activeEndHour:23}), false, 'outside active hours no bidirectional restart');
assert.strictEqual(shouldRestart({startedAt:'2026-05-31T00:00:00.000Z',zaloStartedAt:'2026-05-31T00:00:00.000Z',lastTelegramUpdateAt:'2026-06-02T04:02:51.000Z',lastZaloEventAt:'2026-06-02T03:00:00.000Z'}, now), false, 'recent Zalo event no restart');
const incidentNow=Date.parse('2026-06-09T02:56:00.000Z'); // 09:56 Asia/Bangkok
assert.strictEqual(shouldRestart({startedAt:'2026-06-09T00:00:00.000Z',zaloStartedAt:'2026-06-09T00:00:00.000Z',updatedAt:'2026-06-09T02:55:30.000Z',lastTelegramUpdateAt:'2026-06-08T17:15:00.000Z',lastZaloEventAt:'2026-06-08T18:41:00.000Z',lastZaloToTgSuccessAt:'2026-06-08T18:41:00.000Z'}, incidentNow, {activeStartHour:0, activeEndHour:24}), 'bidirectional-half-dead', '2026-06-09 both-directions stale incident must restart');
assert.strictEqual(shouldRestart({startedAt:'2026-06-18T01:01:05.088Z',zaloStartedAt:'2026-06-18T01:01:05.822Z',lastZaloEventAt:'2026-06-18T01:01:25.000Z'}, Date.parse('2026-06-18T01:02:48.000Z')), false, 'missing Telegram timestamps must not become year-2000 phantom age');
assert.strictEqual(shouldRestart({startedAt:'2026-06-18T01:01:05.088Z',zaloStartedAt:'2026-06-18T01:01:05.822Z',lastTelegramUpdateAt:'2026-06-17T18:18:30.000Z',lastZaloEventAt:'2026-06-17T19:38:40.000Z',lastZaloToTgSuccessAt:'2026-06-17T19:38:41.000Z'}, Date.parse('2026-06-18T08:00:48.000Z'), {activeStartHour:1, activeEndHour:23}), 'bidirectional-half-dead', '2026-06-18 active-hours both-directions stale must restart');
assert.strictEqual(shouldRestart({startedAt:'2026-05-31T00:00:00.000Z',zaloStartedAt:'2026-05-31T00:00:00.000Z',lastTelegramUpdateAt:'2026-06-02T04:02:51.000Z',lastZaloEventAt:'2026-06-01T00:00:00.000Z'}, now, {activeStartHour:1, activeEndHour:23}), 'zalo-listener-stale', 'event-only Zalo traffic with active Telegram side must use recorded event age');
assert.strictEqual(shouldRestart({startedAt:'2026-05-31T00:00:00.000Z',zaloStartedAt:'2026-05-31T00:00:00.000Z',lastZaloEventAt:'2026-05-29T00:00:00.000Z'}, now, {activeStartHour:1, activeEndHour:23}), 'bridge-traffic-stale', 'event-only stale traffic must feed generic traffic age when listener detector is inactive');
const failed = { status: 'degraded', zaloConnectionState: 'connected', lastError: '[Zalo] reconnect 5/5 failed: fetch failed', startedAt: '2026-05-31T00:00:00.000Z', lastTrafficAt: '2026-06-01T00:00:00.000Z' };
assert.equal(recoveryDecision(failed, now)?.confirmed, true, 'persistent reconnect failure must confirm even with stale connected state');
assert.equal(recoveryDecision({ ...failed, status: 'error' }, now)?.confirmed, true);
assert.notEqual(recoveryDecision({ ...failed, status: 'ok', lastError: undefined }, now)?.confirmed, true, 'healthy idle chat must not confirm');
assert.notEqual(recoveryDecision({ ...failed, lastError: 'unrelated upload failed' }, now)?.confirmed, true);
assert.notEqual(recoveryDecision({ ...failed, zaloRecoveryStartedAt: new Date(now - 60_000).toISOString() }, now)?.confirmed, true, 'fresh failure must wait for threshold');
assert.equal(recoveryDecision({ ...failed, zaloRecoveryStartedAt: new Date(now - 15 * 60_000).toISOString() }, now)?.confirmed, true, '15-minute recovery failure must confirm');
assert.notEqual(recoveryDecision({ ...failed, lastTrafficAt: undefined, zaloRecoveryStartedAt: 'invalid' }, now)?.confirmed, true, 'missing or invalid failure age must not confirm');
assert.equal(recoveryDecision({ zaloConnectionState: 'disconnected' }, now)?.confirmed, true);
for (const code of [3000, 3003]) {
  assert.notEqual(recoveryDecision({ ...failed, zaloConnectionState: 'disconnected', zaloLoginRequired: true, lastError: `Zalo closed code ${code}` }, now)?.confirmed, true, 'kick must await manual login');
}
// Exercise the real restart gate with fake PM2 and marker storage; never run watchdog startup.
const watchdog = readFileSync(new URL('./watchdog-zalo-tg-pm2.mjs', import.meta.url), 'utf8');
let marker, restarts = 0;
const gate = vm.createContext({ Date, Number, markerPath: 'fixture', minRestartGapMs: 120_000, app: 'fixture', process: {}, proc: { pid: 0 }, watchedHolder: undefined,
  restartStopped, processAlive: () => false, killProcess: () => {}, sleep: () => {},
  readFileSync: () => { if (marker === undefined) throw new Error('missing'); return marker; },
  writeFileSync: (_path, value) => { marker = value; }, log: () => {}, pm2: () => { restarts++; } });
vm.runInContext(watchdog.slice(watchdog.indexOf('function inCooldown()'), watchdog.indexOf('let proc;')), gate);
await vm.runInContext('(async () => { await restart("zalo-disconnected"); await restart("zalo-disconnected"); })()', gate);
assert.equal(restarts, 2, 'one stop and one start within cooldown');
console.log('unit-watchdog-zalo-stale: OK');
