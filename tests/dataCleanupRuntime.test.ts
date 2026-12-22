import test from 'node:test';
import assert from 'node:assert/strict';
import { createCleanupRuntime, discoverBusyProfiles, profilesFromProcessOutput } from '../src/utils/dataCleanupRuntime.js';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, utimesSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

test('quoted browser profile with spaces is extracted', () => {
  const profile = path.resolve('profile with spaces');
  const output = JSON.stringify([{ CommandLine: `chrome.exe --user-data-dir="${profile}" --headless` }]);
  assert.deepEqual(profilesFromProcessOutput(output), [profile]);
});

test('Chromium child processes without profile do not block root profile discovery', () => {
  const profile = path.resolve('profile with spaces');
  const output = JSON.stringify([
    { CommandLine: `chrome.exe --user-data-dir="${profile}"` },
    { CommandLine: 'chrome.exe --type=renderer --lang=en-US' },
    { CommandLine: 'chrome.exe --type=gpu-process --gpu-preferences=abc' },
    { CommandLine: 'chrome.exe --type=utility --utility-sub-type=network.mojom.NetworkService' },
    { CommandLine: 'chrome.exe --type=crashpad-handler' },
  ]);
  assert.deepEqual(profilesFromProcessOutput(output), [profile]);
});

test('discovery fails closed on inaccessible or unknown browser profile', () => {
  assert.throws(() => discoverBusyProfiles(() => { throw new Error('denied'); }));
  assert.throws(() => profilesFromProcessOutput(JSON.stringify([{ CommandLine: null }])));
  assert.throws(() => profilesFromProcessOutput(JSON.stringify([{ CommandLine: 'chrome.exe' }])));
  assert.throws(() => profilesFromProcessOutput(JSON.stringify([{ CommandLine: 'chrome.exe --type=unknown' }])));
  assert.throws(() => profilesFromProcessOutput(JSON.stringify([{ CommandLine: 'chrome.exe --type=renderer-extra' }])));
  assert.throws(() => profilesFromProcessOutput(JSON.stringify([{ CommandLine: 'chrome.exe "--other= --type=renderer"' }])));
  assert.throws(() => profilesFromProcessOutput(JSON.stringify([{ CommandLine: 'chrome.exe --type=renderer --type=unknown' }])));
  assert.throws(() => profilesFromProcessOutput(JSON.stringify([{ CommandLine: 'chrome.exe --type=renderer --user-data-dir=' }])));
  assert.throws(() => profilesFromProcessOutput('{}'));
});

test('manual CLI calls dry planner only and has no app or notification imports', () => {
  const cli = readFileSync('scripts/cleanup-dry.mjs', 'utf8');
  const runtime = readFileSync('src/utils/dataCleanupRuntime.ts', 'utf8');
  assert.match(cli, /dryCleanupSummary\(\)/);
  const dry = runtime.slice(runtime.indexOf('export function dryCleanupSummary'), runtime.indexOf('export function createCleanupRuntime'));
  assert.match(dry, /planDataCleanup\(/);
  assert.doesNotMatch(cli + dry, /executeDataCleanup|createDataCleanupService|sendMessage|src\/index/);
});

test('runtime sends safe summary to all configured admins and rechecks discovery', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cleanup-runtime-'));
  try {
    mkdirSync(path.join(root, 'data'));
    let discoveries = 0;
    const sent: Array<[number, string]> = [];
    const options = { root, dataDir: path.join(root, 'data'), adminUserIds: [11, 22, 11, 0], enabled: true, forceDryRun: false,
      queueBusy: () => false, discover: () => { discoveries++; return []; }, now: () => new Date('2026-12-06T00:00:00Z'),
      send: async (id: number, message: string) => { sent.push([id, message]); } };
    assert.equal(createCleanupRuntime({ ...options, adminUserIds: [0] }), null);
    assert.equal(createCleanupRuntime({ ...options, dataDir: path.join(root, 'other') }), null);
    await createCleanupRuntime(options)!.tick();
    assert.deepEqual(sent.map(item => item[0]), [11, 22]);
    assert.match(sent[0][1], /chạy thử/);
    assert.doesNotMatch(sent[0][1], /cleanup-runtime|secret/);
    assert.equal(discoveries, 1);
    assert.equal(existsSync(path.join(root, 'data', 'cleanup-state.json')), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

for (const warning of ['state', 'lock', 'interrupted'] as const) {
  test(`scheduler ${warning} warning never repeats a previous result`, async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), 'cleanup-runtime-'));
    try {
      const data = path.join(root, 'data'); mkdirSync(data);
      const statePath = path.join(data, 'cleanup-state.json');
      const sent: string[] = [];
      const service = createCleanupRuntime({ root, dataDir: data, adminUserIds: [11], enabled: true, forceDryRun: false,
        queueBusy: () => false, discover: () => [], now: () => new Date('2026-12-06T00:00:00Z'),
        send: async (_id, message) => { sent.push(message); } })!;
      await service.tick();
      assert.match(sent[0], /chạy thử.*Đã xóa/);
      if (warning === 'state') writeFileSync(statePath, 'invalid secret');
      if (warning === 'lock') writeFileSync(path.join(data, 'cleanup-service.lock'), 'invalid secret');
      if (warning === 'interrupted') {
        const state = JSON.parse(readFileSync(statePath, 'utf8'));
        state.pendingSlot = '2026-12-06T00:00:00.000Z';
        writeFileSync(statePath, JSON.stringify(state));
      }
      await service.tick();
      assert.equal(sent.length, 2);
      assert.match(sent[1], /Cảnh báo dọn dẹp/);
      assert.match(sent[1], warning === 'interrupted' ? /gián đoạn.*chạy thử/ : /thủ công/);
      assert.doesNotMatch(sent[1], /Đã xóa|giải phóng|\bMB\b|secret|cleanup-runtime|cleanup-service\.lock/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
}

test('discovery failure preserves cache and still cleans expired media and notifies', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cleanup-runtime-'));
  try {
    const data = path.join(root, 'data'); mkdirSync(data);
    writeFileSync(path.join(data, 'cleanup-state.json'), JSON.stringify({ version: 1, dryRunCount: 2, lastCompletedSlot: '2026-11-28T21:00:00.000Z', lastSuccessfulRun: null, pendingSlot: null, errors: [] }));
    const cache = path.join(data, 'test-profile', 'Cache'); mkdirSync(cache, { recursive: true }); writeFileSync(path.join(cache, 'file'), 'keep');
    const tmp = path.join(root, 'tmp'); mkdirSync(tmp); const media = path.join(tmp, 'old.mp4'); writeFileSync(media, 'old');
    utimesSync(media, new Date('2026-11-01'), new Date('2026-11-01'));
    let calls = 0; const sent: string[] = [];
    const service = createCleanupRuntime({ root, dataDir: data, adminUserIds: [11], enabled: true, forceDryRun: false, queueBusy: () => false,
      discover: () => { calls++; throw new Error('secret'); }, now: () => new Date('2026-12-06T00:00:00Z'),
      send: async (_id, message) => { sent.push(message); } })!;
    await service.tick();
    assert.equal(readFileSync(path.join(cache, 'file'), 'utf8'), 'keep');
    assert.equal(existsSync(media), false); assert.match(sent[0], /Đã xóa 1 mục, 1 tệp/);
    assert.equal(calls, 1); assert.match(sent[0], /Không kiểm tra đầy đủ/); assert.doesNotMatch(sent[0], /secret/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('queue becoming busy after discovery blocks synchronous deletion', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cleanup-runtime-'));
  try {
    const data = path.join(root, 'data'); mkdirSync(data);
    writeFileSync(path.join(data, 'cleanup-state.json'), JSON.stringify({ version: 1, dryRunCount: 2, lastCompletedSlot: '2026-11-28T21:00:00.000Z', lastSuccessfulRun: null, pendingSlot: null, errors: [] }));
    const tmp = path.join(root, 'tmp'); mkdirSync(tmp); const media = path.join(tmp, 'old.mp4'); writeFileSync(media, 'old');
    utimesSync(media, new Date('2026-11-01'), new Date('2026-11-01'));
    let busy = false;
    const service = createCleanupRuntime({ root, dataDir: data, adminUserIds: [11], enabled: true, forceDryRun: false,
      queueBusy: () => busy, discover: () => { busy = true; return []; }, now: () => new Date('2026-12-06T00:00:00Z'), send: async () => {} })!;
    await service.tick(); assert.equal(existsSync(media), true);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('profile becoming busy after planning blocks removal', async () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cleanup-runtime-'));
  try {
    const data = path.join(root, 'data'); mkdirSync(data);
    writeFileSync(path.join(data, 'cleanup-state.json'), JSON.stringify({ version: 1, dryRunCount: 2, lastCompletedSlot: '2026-11-28T21:00:00.000Z', lastSuccessfulRun: null, pendingSlot: null, errors: [] }));
    const profile = path.join(data, 'test-profile'), cache = path.join(profile, 'Cache');
    mkdirSync(cache, { recursive: true }); writeFileSync(path.join(cache, 'file'), 'keep');
    let calls = 0;
    const service = createCleanupRuntime({ root, dataDir: data, adminUserIds: [11], enabled: true, forceDryRun: false, queueBusy: () => false,
      discover: () => ++calls >= 3 ? [profile] : [], now: () => new Date('2026-12-06T00:00:00Z'), send: async () => {} })!;
    await service.tick();
    assert.equal(calls, 1); assert.equal(readFileSync(path.join(cache, 'file'), 'utf8'), 'keep');
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test('bridge wires startup, shutdown, actual queues and configured admins', () => {
  const index = readFileSync('src/bridge.ts', 'utf8');
  assert.match(index, /adminUserIds: config\.telegram\.adminUserIds/);
  assert.match(index, /health\.queueRunning.*health\.queueLength/s);
  assert.match(index, /getTgQueueState\(\)\.isBusy/);
  assert.match(index, /listSocialVideoJobs\(\).*status === 'pending'.*status === 'running'/);
  assert.match(index, /disposers\.push\(\(\) => cleanup\.stop\(\)\)/);
  assert.match(index, /cleanup\.start\(\);\s*void cleanup\.tick\(\)/);
});
