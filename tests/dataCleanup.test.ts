import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { executeDataCleanup, planDataCleanup } from '../src/utils/dataCleanup.js';

const now = new Date('2026-12-04T00:00:00Z');
const day = 86400000;
function fixture(fn: (root: string) => void) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-plan-'));
  try { fn(root); } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
function file(root: string, name: string, age = 0) {
  const p = path.join(root, name); fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, 'abc'); fs.utimesSync(p, now.getTime() / 1000 - age * 86400, now.getTime() / 1000 - age * 86400); return p;
}
const plan = (root: string, busyProfilePaths: string[] = []) => planDataCleanup({ root, now, busyProfilePaths });
const paths = (root: string, busy: string[] = []) => { const p = plan(root, busy); return [...p.candidates, ...p.reportOnly].map(c => c.path.split(path.sep).join('/')).sort(); };

test('selects allowed caches while preserving auth, JSON, busy and locked profiles', () => fixture(root => {
  file(root, 'data/fb-profile/Default/Cache/a');
  file(root, 'data/fb-profile/Default/Service Worker/CacheStorage/b');
  for (const n of ['Cookies', 'Network/Cookies', 'Login Data', 'Local State', 'Preferences', '.env', 'queue-job.json', 'mapping.json']) file(root, `data/fb-profile/${n}`);
  file(root, 'data/busy-login/Cache/a'); file(root, 'data/locked-profile/Cache/a'); file(root, 'data/locked-profile/SingletonLock');
  file(root, 'data/safe-profile/Cache/job.json');
  assert.deepEqual(paths(root, ['data/busy-login']), ['data/fb-profile/Default/Cache', 'data/fb-profile/Default/Service Worker/CacheStorage']);
  assert.equal(fs.existsSync(path.join(root, 'data/fb-profile/queue-job.json')), true);
}));

test('retention is strictly older than threshold and only allowlisted entries qualify', () => fixture(root => {
  for (const n of ['old.mp4', 'edge.mp4', 'old.txt', 'job.json']) file(root, `tmp/${n}`, n === 'edge.mp4' ? 14 : 15);
  for (const n of ['debug_old.txt', 'debug_edge.txt', 'debug_token.txt', 'debug_job.json']) file(root, `data/${n}`, n === 'debug_edge.txt' ? 30 : 31);
  file(root, 'work/design-runtime-backup-old/a', 15); file(root, 'work/design-runtime-backup-edge/a', 15); file(root, 'work/other/a', 15);
  fs.utimesSync(path.join(root, 'work/design-runtime-backup-old'), (now.getTime() - 15 * day) / 1000, (now.getTime() - 15 * day) / 1000);
  fs.utimesSync(path.join(root, 'work/design-runtime-backup-edge'), (now.getTime() - 14 * day) / 1000, (now.getTime() - 14 * day) / 1000);
  assert.deepEqual(paths(root), ['data/debug_old.txt', 'tmp/old.mp4', 'work/design-runtime-backup-old']);
}));

test('refuses symlinks and overlapping candidates', t => fixture(root => {
  file(root, 'data/test-profile/Cache/entry'); file(root, 'data/test-profile/Default/Cache/entry');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-outside-'));
  try {
    fs.writeFileSync(path.join(outside, 'secret'), 'x');
    try { fs.symlinkSync(outside, path.join(root, 'data/test-profile/Cache/link'), 'junction'); }
    catch (error) { if (process.platform === 'win32' && (error as NodeJS.ErrnoException).code === 'EPERM') { t.skip('symlink privilege unavailable'); return; } throw error; }
    const result = plan(root); assert.deepEqual(paths(root), ['data/test-profile/Default/Cache']);
    assert.ok(result.warnings.some(w => /symlink|junction/.test(w)));
    assert.equal(fs.readFileSync(path.join(outside, 'secret'), 'utf8'), 'x');
    const linkRoot = path.join(root, 'linked-root'); fs.symlinkSync(outside, linkRoot, 'junction');
    assert.equal(plan(linkRoot).candidates.length, 0);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
}));

test('reports bytes, cap and missing directories', () => fixture(root => {
  assert.deepEqual(plan(root).candidates, []);
  const p = file(root, 'tmp/large.mp4', 15); fs.truncateSync(p, 3 * 1024 ** 3 + 1); fs.utimesSync(p, (now.getTime() - 15 * day) / 1000, (now.getTime() - 15 * day) / 1000);
  const result = plan(root); assert.equal(result.totalBytes, 3 * 1024 ** 3 + 1); assert.equal(result.totalFiles, 1); assert.equal(result.overLimit, true);
  assert.equal(result.generatedAt, now.toISOString()); assert.equal(result.root, root);
}));


test('file count cap is strict', t => fixture(root => {
  const cache = path.join(root, 'data/test-profile/Cache');
  const sample = file(root, 'data/test-profile/Cache/sample');
  const originalRead = fs.readdirSync;
  const originalStat = fs.lstatSync;
  const originalReal = fs.realpathSync;
  const fake = (p: fs.PathLike) => typeof p === 'string' && path.dirname(p) === cache && path.basename(p).startsWith('fake-');
  const stats = new Map<string, fs.Stats>();
  for (const p of [root, path.join(root, 'data'), path.join(root, 'data/test-profile'), cache, sample]) stats.set(p, originalStat(p));
  t.mock.method(fs, 'readdirSync', ((p: fs.PathLike, ...args: unknown[]) => p === cache ? Array.from({ length: 50_001 }, (_, i) => `fake-${i}`) : (originalRead as Function)(p, ...args)) as typeof fs.readdirSync);
  t.mock.method(fs, 'lstatSync', ((p: fs.PathLike, ...args: unknown[]) => typeof p === 'string' && (fake(p) || stats.has(p)) ? stats.get(fake(p) ? sample : p)! : (originalStat as Function)(p, ...args)) as typeof fs.lstatSync);
  t.mock.method(fs, 'realpathSync', Object.assign(((p: fs.PathLike, ...args: unknown[]) => typeof p === 'string' && (fake(p) || stats.has(p)) ? p : (originalReal as Function)(p, ...args)), { native: originalReal.native }) as typeof fs.realpathSync);
  const result = plan(root);
  assert.equal(result.reportOnlyFiles, 50_001); assert.equal(result.totalFiles, 0); assert.equal(result.overLimit, false);
  t.mock.restoreAll();
}));

test('dry run preserves files and execution removes only eligible cache and media', () => fixture(root => {
  const cache = file(root, 'data/fb-profile/Cache/entry');
  const media = file(root, 'tmp/old.mp4', 15);
  const auth = file(root, 'data/fb-profile/Cookies');
  const job = file(root, 'data/jobs/pending.json');
  const debug = file(root, 'data/debug_old.txt', 31);
  const options = { root, now, busyProfilePaths: [] };
  const dry = executeDataCleanup(options);
  assert.equal(dry.deleted.length, 0); assert.equal(dry.freedBytes, 0);
  for (const p of [cache, media, auth, job, debug]) assert.equal(fs.readFileSync(p, 'utf8'), 'abc');
  const result = executeDataCleanup({ ...options, dryRun: false });
  assert.equal(result.deleted.length, 1); assert.equal(result.freedBytes, 3);
  assert.equal(fs.existsSync(cache), true); assert.equal(fs.existsSync(media), false);
  for (const p of [auth, job, debug]) assert.equal(fs.readFileSync(p, 'utf8'), 'abc');
}));

test('fresh busy status, missing files and changed content skip candidates', () => fixture(root => {
  const cache = file(root, 'data/fb-profile/Cache/entry');
  const missing = file(root, 'tmp/a.mp4', 15);
  const changed = file(root, 'tmp/b.mp4', 15);
  let calls = 0;
  const result = executeDataCleanup({ root, now, busyProfilePaths: [], dryRun: false, busyProfileProvider: () => {
    if (++calls === 2) { fs.unlinkSync(missing); fs.writeFileSync(changed, 'xyz'); }
    return calls === 1 ? [] : ['data/fb-profile'];
  } });
  assert.equal(result.deleted.length, 0); assert.equal(result.skipped.length, 2);
  assert.equal(fs.readFileSync(cache, 'utf8'), 'abc'); assert.equal(fs.readFileSync(changed, 'utf8'), 'xyz');
}));

test('late protected entries and links prevent cache deletion', t => fixture(root => {
  const cache = file(root, 'data/fb-profile/Cache/entry');
  file(root, 'tmp/trigger.mp4', 15);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-external-'));
  try {
    const secret = path.join(outside, 'secret'); fs.writeFileSync(secret, 'safe');
    let calls = 0;
    const result = executeDataCleanup({ root, now, busyProfilePaths: [], dryRun: false, busyProfileProvider: () => {
      if (++calls === 2) {
        file(root, 'data/fb-profile/Cache/Cookies');
        try { fs.symlinkSync(outside, path.join(root, 'data/fb-profile/Cache/link'), 'junction'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; t.diagnostic('junction privilege unavailable'); }
      }
      return [];
    } });
    assert.equal(result.deleted.length, 1); assert.equal(fs.existsSync(cache), true);
    assert.equal(fs.readFileSync(secret, 'utf8'), 'safe');
    assert.equal(fs.existsSync(path.join(root, 'data/fb-profile/Cache/Cookies')), true);
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
}));

test('over-limit plan refuses every deletion', () => fixture(root => {
  const small = file(root, 'tmp/small.mp4', 15);
  const large = file(root, 'tmp/large.mp4', 15); fs.truncateSync(large, 3 * 1024 ** 3 + 1);
  fs.utimesSync(large, (now.getTime() - 15 * day) / 1000, (now.getTime() - 15 * day) / 1000);
  const result = executeDataCleanup({ root, now, busyProfilePaths: [], dryRun: false });
  assert.equal(result.plan.overLimit, true); assert.equal(result.deleted.length, 0);
  assert.equal(fs.existsSync(small), true); assert.equal(fs.existsSync(large), true);
}));

test('new profile lock or external junction blocks deletion', t => fixture(root => {
  const cache = file(root, 'data/one-profile/Cache/entry');
  const linkedCache = file(root, 'data/two-profile/Cache/entry');
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cleanup-external-'));
  try {
    const secret = path.join(outside, 'secret'); fs.writeFileSync(secret, 'safe');
    let calls = 0;
    const result = executeDataCleanup({ root, now, busyProfilePaths: [], dryRun: false, busyProfileProvider: () => {
      if (++calls === 2) {
        file(root, 'data/one-profile/SingletonLock');
        try { fs.symlinkSync(outside, path.join(root, 'data/two-profile/Cache/link'), 'junction'); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error; t.skip('junction privilege unavailable'); }
      }
      return [];
    } });
    assert.equal(result.deleted.length, 0); assert.equal(fs.existsSync(cache), true); assert.equal(fs.existsSync(linkedCache), true);
    assert.equal(fs.readFileSync(secret, 'utf8'), 'safe');
  } finally { fs.rmSync(outside, { recursive: true, force: true }); }
}));

