import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDataCleanupService } from '../src/utils/dataCleanupService.js';
import type { DataCleanupExecuteOptions, DataCleanupResult } from '../src/utils/dataCleanup.js';

async function fixture(fn: (h: ReturnType<typeof harness>) => Promise<void>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-service-'));
  try { await fn(harness(root)); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function harness(root: string) {
  let time = new Date('2026-12-05T20:59:59.000Z'), busy = false, discoverFail = false, notifyFail = false;
  const calls: DataCleanupExecuteOptions[] = [], messages: string[] = [];
  const result: DataCleanupResult = { plan: { generatedAt: '', root, candidates: [], totalBytes: 1048576, totalFiles: 3, warnings: ['secret filename'], overLimit: false }, deleted: [], skipped: [{ path: 'secret filename', reason: 'x' }], errors: [], freedBytes: 0 };
  const options = { root, enabled: true, now: () => time, execute: (o: DataCleanupExecuteOptions) => { calls.push(o); return result; }, queueBusy: () => busy, discoverBusyProfiles: () => { if (discoverFail) throw Error(); return ['data/active-profile']; }, notify: async (s: string) => { messages.push(s); if (notifyFail) throw Error(); } };
  return { root, options, calls, messages, result, service: () => createDataCleanupService(options), at: (s: string) => { time = new Date(s); }, setBusy: (v: boolean) => { busy = v; }, setDiscoverFail: (v: boolean) => { discoverFail = v; }, setNotifyFail: (v: boolean) => { notifyFail = v; }, state: () => JSON.parse(fs.readFileSync(path.join(root, 'data/cleanup-state.json'), 'utf8')), report: () => JSON.parse(fs.readFileSync(path.join(root, 'data/cleanup-report.json'), 'utf8')) };
}

test('fresh catchup and Sunday 04:00 Vietnam boundary; two dry runs then enabled apply and restart guard', async () => fixture(async h => {
  const s = h.service(); await s.tick(); assert.equal(h.calls[0].dryRun, true); assert.equal(h.state().lastCompletedSlot, '2026-11-28T21:00:00.000Z');
  await s.tick(); assert.equal(h.calls.length, 1);
  h.at('2026-12-05T21:00:00.000Z'); await s.tick(); assert.equal(h.calls[1].dryRun, true); assert.deepEqual(h.calls[1].busyProfilePaths, ['data/active-profile']);
  h.at('2026-12-12T21:00:00.000Z'); await h.service().tick(); assert.equal(h.calls[2].dryRun, false);
  await h.service().tick(); assert.equal(h.calls.length, 3); assert.equal(h.state().dryRunCount, 2);
  assert.match(h.messages[2], /planned 1.00 MB; freed 0.00 MB; deleted 0; skipped 1/); assert.doesNotMatch(h.messages[2], /secret/);
}));

test('disabled and forceDryRun never apply; catchup waits seven days', async () => fixture(async h => {
  h.options.enabled = false; const s = h.service(); await s.tick();
  h.at('2026-12-05T21:00:00.000Z'); await s.tick(); h.at('2026-12-12T21:00:00.000Z'); await s.tick();
  assert.ok(h.calls.every(c => c.dryRun)); h.options.enabled = true;
  const forced = createDataCleanupService({ ...h.options, forceDryRun: true }); h.at('2026-12-19T21:00:00.000Z'); await forced.tick(); assert.equal(h.calls.at(-1)?.dryRun, true);
  h.at('2026-12-25T20:59:59.000Z'); await forced.tick(); assert.equal(h.calls.length, 4);
}));

test('busy and discovery failure retry without marking slot', async () => fixture(async h => {
  const s = h.service(); h.setBusy(true); await s.tick(); h.setBusy(false); h.setDiscoverFail(true); await s.tick();
  assert.equal(h.calls.length, 0); assert.equal(fs.existsSync(path.join(h.root, 'data/cleanup-state.json')), false);
  h.setDiscoverFail(false); await s.tick(); assert.equal(h.calls.length, 1);
}));

test('overlap shares in-flight promise; stop clears timer without cancelling work', async () => fixture(async h => {
  let release!: (r: DataCleanupResult) => void;
  const s = createDataCleanupService({ ...h.options, execute: o => { h.calls.push(o); return new Promise(resolve => { release = resolve; }); } });
  const a = s.tick(), b = s.tick(); assert.equal(a, b); await Promise.resolve(); await Promise.resolve();
  s.start(); s.start(); s.stop(); assert.equal(h.calls.length, 1); assert.equal(h.messages.length, 0); release(h.result); await a; assert.equal(h.state().lastCompletedSlot, '2026-11-28T21:00:00.000Z');
}));

test('notification failure is recorded and cannot repeat deletion', async () => fixture(async h => {
  const s = h.service(); await s.tick(); h.at('2026-12-05T21:00:00.000Z'); await s.tick();
  h.at('2026-12-12T21:00:00.000Z'); h.setNotifyFail(true); await s.tick(); await h.service().tick();
  assert.equal(h.calls.length, 3); assert.equal(h.calls[2].dryRun, false); assert.equal(h.report().notificationError, true); assert.ok(h.state().errors.includes('Notification failed'));
}));

test('invalid state notifies once per slot without executing or overwriting', async () => fixture(async h => {
  fs.mkdirSync(path.join(h.root, 'data')); const state = path.join(h.root, 'data/cleanup-state.json'); fs.writeFileSync(state, '{bad');
  const service = h.service(); await service.tick(); await service.tick();
  assert.equal(h.calls.length, 0); assert.equal(h.messages.length, 1); assert.equal(fs.readFileSync(state, 'utf8'), '{bad');
}));

test('symlink state refuses unsafe execution', async t => fixture(async h => {
  fs.mkdirSync(path.join(h.root, 'data')); const state = path.join(h.root, 'data/cleanup-state.json');
  const target = path.join(h.root, 'protected.json'); fs.writeFileSync(target, 'protected');
  try { fs.symlinkSync(target, state, 'file'); } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM') { t.skip('symlink privilege unavailable'); return; } throw e; }
  await h.service().tick(); assert.equal(h.calls.length, 0); assert.equal(fs.readFileSync(target, 'utf8'), 'protected');
}));

test('interrupted slot is skipped and next slot is dry', async () => fixture(async h => {
  fs.mkdirSync(path.join(h.root, 'data')); fs.writeFileSync(path.join(h.root, 'data/cleanup-state.json'), JSON.stringify({ version: 1, dryRunCount: 5, lastCompletedSlot: null, lastSuccessfulRun: null, pendingSlot: '2026-11-28T21:00:00.000Z', errors: [] }));
  const s = h.service(); await s.tick(); assert.equal(h.calls.length, 0); assert.equal(h.state().pendingSlot, null); assert.equal(h.state().dryRunCount, 5);
  h.at('2026-12-05T21:00:00.000Z'); await s.tick(); assert.equal(h.calls.length, 1); assert.equal(h.calls[0].dryRun, true);
}));

test('independent services contend for one slot', async () => fixture(async h => {
  let release!: (r: DataCleanupResult) => void; let started!: () => void;
  const entered = new Promise<void>(resolve => { started = resolve; });
  const options = { ...h.options, execute: (o: DataCleanupExecuteOptions) => { h.calls.push(o); started(); return new Promise<DataCleanupResult>(resolve => { release = resolve; }); } };
  const a = createDataCleanupService(options).tick(); await entered; await createDataCleanupService(options).tick();
  assert.equal(h.calls.length, 1); assert.equal(h.messages.length, 0); release(h.result); await a;
}));

test('lock releases after executor throws', async () => fixture(async h => {
  const s = createDataCleanupService({ ...h.options, execute: () => { throw Error('failed'); } }); await s.tick();
  assert.equal(fs.existsSync(path.join(h.root, 'data/cleanup-service.lock')), false);
  h.at('2026-12-05T21:00:00.000Z'); await h.service().tick(); assert.equal(h.calls.length, 1);
}));

test('corrupt lock blocks execution and warns once', async () => fixture(async h => {
  fs.mkdirSync(path.join(h.root, 'data')); const lock = path.join(h.root, 'data/cleanup-service.lock'); fs.writeFileSync(lock, 'corrupt');
  const s = h.service(); await s.tick(); await s.tick(); assert.equal(h.calls.length, 0); assert.equal(h.messages.length, 1); assert.equal(fs.readFileSync(lock, 'utf8'), 'corrupt');
}));

test('junction data directory is refused without touching outside files', async () => fixture(async h => {
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'cleanup-state.json'), 'protected');
    fs.symlinkSync(outside, path.join(h.root, 'data'), 'junction');
    await h.service().tick(); assert.equal(h.calls.length, 0);
    assert.equal(fs.readFileSync(path.join(outside, 'cleanup-state.json'), 'utf8'), 'protected');
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
}));


test('start and stop manage one interval without real waits', async t => fixture(async h => {
  let callback: (() => void) | undefined, cleared = 0, intervals = 0;
  const token = {} as ReturnType<typeof setInterval>;
  t.mock.method(globalThis, 'setInterval', ((fn: () => void, ms: number) => { intervals++; assert.equal(ms, 60000); callback = fn; return token; }) as typeof setInterval);
  t.mock.method(globalThis, 'clearInterval', ((id: ReturnType<typeof setInterval>) => { assert.equal(id, token); cleared++; }) as typeof clearInterval);
  const s = h.service(); s.start(); s.start(); assert.equal(intervals, 1); callback!(); await s.tick(); s.stop(); s.stop(); assert.equal(cleared, 1); assert.equal(h.calls.length, 1);
}));
