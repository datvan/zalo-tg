import assert from 'node:assert/strict';
import { restartStopped, waitingCount, foreignHealth, isLockHeld } from './watchdog-recovery.mjs';
import { EventEmitter } from 'node:events';

let events = [], alive = true;
const opts = { pid: 42, app: 'app', pm2: args => events.push(args[0]), alive: () => alive, kill: () => events.push('kill'), wait: () => { events.push('wait'); alive = false; }, log: () => {} };
restartStopped(opts);
assert.deepEqual(events, ['stop', 'wait', 'restart']);
events = []; alive = true;
assert.throws(() => restartStopped({ ...opts, wait: () => {}, alive: () => true }), /refusing to start/);
assert.deepEqual(events, ['stop', 'kill']);
events = [];
restartStopped({ ...opts, pm2: args => { events.push(args[0]); if (args[0] === 'stop') throw Error('stop failed'); }, alive: () => false });
assert.deepEqual(events, ['stop', 'restart']);
let count = 0;
for (const expected of [1, 2, 3]) { count = waitingCount('waiting restart', count); assert.equal(count, expected); }
assert.equal(waitingCount('online', count), 0);
assert.equal(waitingCount('waiting restart', waitingCount('stopped', count)), 1);
const now = Date.parse('2026-12-22T12:00:00Z');
const start = now - 600_000;
const fixture = { health: { pid: 123 }, pmPid: 456, stale: true, now, bootGraceMs: 300_000,
  readLock: () => ({ pid: 123, processStartedAt: new Date(start).toISOString() }), lockHeld: async () => true,
  startTime: async () => start, kill: pid => events.push(`kill ${pid}`), cooldown: () => false,
  markRestart: () => events.push('mark'), log: message => events.push(message) };
events = [];
assert.deepEqual(await foreignHealth(fixture), { pid: 123, startedAt: start });
assert.deepEqual(events, []);
assert.deepEqual(await foreignHealth({ ...fixture, health: undefined }), { pid: 123, startedAt: start });
assert.deepEqual(await foreignHealth({ ...fixture, health: { pid: 456 } }), { pid: 123, startedAt: start });
assert.equal(await foreignHealth({ ...fixture, readLock: () => ({ pid: 456 }) }), 'continue');
for (const changes of [
  { readLock: () => { throw Error('missing'); } },
  { readLock: () => ({ pid: 0, processStartedAt: new Date(start).toISOString() }) },
  { readLock: () => ({ pid: 123, processStartedAt: 'bad' }) },
  { startTime: async () => { throw Error('access denied'); } },
  { startTime: async () => NaN }, { startTime: async () => start + 10_001 },
  { lockHeld: async () => { throw Error('probe error'); } },
]) {
  events = [];
  assert.equal(await foreignHealth({ ...fixture, ...changes }), 'handled');
  assert.ok(!events.some(e => e.startsWith('kill ')), 'unverified holder must not be killed');
}
events = [];
assert.equal(await foreignHealth({ ...fixture, lockHeld: async () => false }), 'continue');
assert.ok(!events.some(e => e.startsWith('kill ')));
events = [];
assert.deepEqual(await foreignHealth({ ...fixture, stale: false }), { pid: 123, startedAt: start });
assert.ok(!events.some(e => e.startsWith('kill ')));
assert.equal(await foreignHealth({ ...fixture, stale: false, lockHeld: async () => false }), 'handled');
const socket = new EventEmitter();
socket.destroy = () => {};
socket.setTimeout = (_ms, callback) => queueMicrotask(callback);
assert.equal(await isLockHeld('fixture', () => socket), true, 'busy lock timeout is held');
console.log('unit-watchdog-restart: OK');
