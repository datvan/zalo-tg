import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type { DurableSocialVideoJob } from '../src/utils/durableSocialVideoQueue.js';

const root = mkdtempSync(path.join(tmpdir(), 'social-admission-'));
process.env.DATA_DIR = root;
process.env.SOCIAL_VIDEO_QUEUE_DIR = path.join(root, 'queue');
process.env.TG_TOKEN = 'test-token';
process.env.TG_GROUP_ID = '-1001';
process.env.ZALO_SOCIAL_VIDEO_REPOST_GROUP_IDS = '123';
const { tryEnqueueSocialVideo, enqueueSocialVideo, stopSocialVideoQueue } = await import('../src/utils/socialVideo.js');
const { setupZaloHandler } = await import('../src/zalo/handler.js');

test('admission is synchronous and queue owns accepted mirror job', async () => {
  let release!: () => void;
  const blocker = tryEnqueueSocialVideo('blocker', 'blocker', () => new Promise<void>(resolve => { release = resolve; }));
  assert.equal(blocker.accepted, true);
  if (!blocker.accepted) return;
  let connected = false;
  const api = { listener: new EventEmitter() };
  const handler = setupZaloHandler(api as any, () => connected ? api as any : null);
  const job = { id: 'mirror', source: 'zalo', target: 'telegram', mirrorSource: true, zaloId: '123', threadType: 1, topicId: 35, status: 'pending', label: 'fixture' } as DurableSocialVideoJob;
  assert.deepEqual(handler.canEnqueue(job), { accepted: false, reason: 'unavailable' });
  assert.deepEqual(handler.enqueue(job), { accepted: false, reason: 'unavailable' });
  connected = true;
  assert.deepEqual(handler.canEnqueue({ ...job, operatorHold: { at: '', reason: '' } }), { accepted: false, reason: 'held' });
  assert.deepEqual(handler.canEnqueue({ ...job, status: 'failed' }), { accepted: true });
  assert.deepEqual(handler.enqueue({ ...job, status: 'failed' }), { accepted: false, reason: 'status' });
  assert.deepEqual(handler.enqueue(job), { accepted: true });
  assert.deepEqual(handler.canEnqueue(job), { accepted: false, reason: 'duplicate' });
  assert.deepEqual(handler.enqueue(job), { accepted: false, reason: 'duplicate' });
  assert.deepEqual(tryEnqueueSocialVideo('zalo:1:123', 'duplicate', async () => {}, job.id), { accepted: false, reason: 'duplicate' });
  assert.equal(await enqueueSocialVideo('zalo:1:123', 'duplicate', async () => {}, job.id), undefined);
  const pending: Promise<unknown>[] = [];
  for (let i = 0; i < 10; i++) {
    const result = tryEnqueueSocialVideo('full', String(i), async () => {});
    assert.equal(result.accepted, true);
    if (result.accepted) pending.push(result.completion.catch(() => {}));
  }
  assert.deepEqual(tryEnqueueSocialVideo('full', 'overflow', async () => {}), { accepted: false, reason: 'full' });
  await assert.rejects(enqueueSocialVideo('full', 'overflow', async () => {}), /queue full/);
  const stopping = stopSocialVideoQueue(0);
  assert.deepEqual(tryEnqueueSocialVideo('x', 'stopped', async () => {}), { accepted: false, reason: 'stopping' });
  await assert.rejects(enqueueSocialVideo('x', 'stopped', async () => {}), /queue stopping/);
  release();
  await Promise.all([stopping, blocker.completion.catch(() => {}), ...pending]);
  handler.stopRetries();
  rmSync(root, { recursive: true, force: true });
});
