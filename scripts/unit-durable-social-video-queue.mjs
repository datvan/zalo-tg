import { mkdtempSync, rmSync, writeFileSync } from 'fs';
import { createHash } from 'crypto';
import { tmpdir } from 'os';
import path from 'path';
import assert from 'assert/strict';

const root = mkdtempSync(path.join(tmpdir(), 'zalo-tg-social-queue-'));
process.env.SOCIAL_VIDEO_QUEUE_DIR = root;

const queue = await import('../dist/utils/durableSocialVideoQueue.js');

const first = queue.createDurableSocialVideoJob({
  source: 'telegram',
  target: 'zalo',
  sourceMessageId: 123,
  topicId: 35,
  text: 'https://fb.watch/example',
  url: 'https://fb.watch/example',
  zaloId: 'zalo-room',
  threadType: 1,
});
const second = queue.createDurableSocialVideoJob({
  source: 'telegram',
  target: 'zalo',
  sourceMessageId: 123,
  topicId: 35,
  text: 'https://fb.watch/example',
  url: 'https://fb.watch/example',
  zaloId: 'zalo-room',
  threadType: 1,
});

assert.equal(first.id, second.id);
assert.equal(queue.listReplayableSocialVideoJobs().length, 1);
assert.equal(queue.beginSocialVideoJob(first.id)?.status, 'running');
assert.equal(queue.failSocialVideoJob(first.id, new Error('x'))?.status, 'pending');
assert.equal(queue.beginSocialVideoJob(first.id)?.attempts, 2);
const clientId = queue.socialVideoJobPartClientId(first.id, 0);
assert.match(clientId, /^17\d{11}$/);
const reverse = queue.createDurableSocialVideoJob({
  source: 'zalo',
  target: 'telegram',
  sourceMessageId: 'zalo-456',
  topicId: 35,
  text: 'https://fb.watch/reverse',
  url: 'https://fb.watch/reverse',
  zaloId: 'zalo-room',
  threadType: 1,
});
assert.equal(reverse.source, 'zalo');
assert.equal(reverse.target, 'telegram');
assert.notEqual(reverse.id, first.id);
queue.markSocialVideoJobPartDone(first.id, 0, clientId, { msgId: 'zalo-msg' });
assert.equal(queue.getSocialVideoJob(first.id)?.sentParts?.['0']?.clientId, clientId);
queue.setSocialVideoJobPartCounts(first.id, 1, 1);
queue.markSocialVideoJobSourcePartDone(first.id, 0, clientId, { msgId: 'zalo-msg' });
assert.equal(queue.completeSocialVideoJob(first.id)?.status, 'done');
assert.equal(queue.failSocialVideoJob(first.id, 'late callback')?.status, 'done');

const manifestDir = mkdtempSync(path.join(tmpdir(), 'zalo-tg-social-manifest-'));
const manifestPath = path.join(manifestDir, 'part.mp4');
writeFileSync(manifestPath, 'fixture-part');
const manifest = await queue.buildSocialVideoJobPartManifest([manifestPath]);
assert.equal(manifest[0].sizeBytes, 12);
assert.equal(manifest[0].sha256, createHash('sha256').update('fixture-part').digest('hex'));
assert.equal(queue.setSocialVideoJobPartManifest(reverse.id, [{ index: 0, sizeBytes: 12, sha256: manifest[0].sha256 }])?.partManifest?.[0]?.sha256, manifest[0].sha256);
assert.equal(queue.completeSocialVideoJob(reverse.id)?.status, 'pending');
queue.markSocialVideoJobPartDone(reverse.id, 0, 'telegram-msg-0', { message_id: 1 });
assert.equal(queue.completeSocialVideoJob(reverse.id)?.status, 'done');
assert.equal(queue.listReplayableSocialVideoJobs().length, 0);
assert.equal(queue.hasSocialVideoJobPartManifestMismatch(queue.getSocialVideoJob(reverse.id), [{ index: 0, sizeBytes: 12, sha256: manifest[0].sha256 }, { index: 1, sizeBytes: 12, sha256: manifest[0].sha256 }]), true);
const splitJob = queue.createDurableSocialVideoJob({
  source: 'telegram', target: 'zalo', sourceMessageId: 'split', topicId: 35,
  text: 'https://youtube.com/shorts/split', url: 'https://youtube.com/shorts/split',
  zaloId: 'zalo-room', threadType: 1, mirrorSource: true,
});
const telegramManifest = [{ index: 0, sizeBytes: 10 }, { index: 1, sizeBytes: 11 }, { index: 2, sizeBytes: 12 }];
const zaloManifest = [{ index: 0, sizeBytes: 20 }, { index: 1, sizeBytes: 21 }];
queue.setSocialVideoJobPartCounts(splitJob.id, 3, 2);
queue.setSocialVideoJobPartManifests(splitJob.id, telegramManifest, zaloManifest);
queue.markSocialVideoJobPartDone(splitJob.id, 0, 'tg-0', { message_id: 10 });
queue.markSocialVideoJobPartDone(splitJob.id, 1, 'tg-1', { message_id: 11 });
queue.markSocialVideoJobPartDone(splitJob.id, 2, 'tg-2', { message_id: 12 });
queue.markSocialVideoJobSourcePartDone(splitJob.id, 0, 'zalo-0', { msgId: 20 });
assert.equal(queue.completeSocialVideoJob(splitJob.id)?.status, 'pending');
queue.markSocialVideoJobSourcePartDone(splitJob.id, 1, 'zalo-1', { msgId: 21 });
assert.equal(queue.completeSocialVideoJob(splitJob.id)?.status, 'done');
const duplicate = queue.createDurableSocialVideoJob({
  source: 'telegram', target: 'zalo', sourceMessageId: 'duplicate', topicId: 35,
  text: 'https://youtube.com/shorts/duplicate', url: 'https://youtube.com/shorts/duplicate',
  zaloId: 'zalo-room', threadType: 1,
});
const skipped = queue.skipSocialVideoJob(duplicate.id);
assert.equal(skipped?.status, 'skipped');
assert.equal(skipped?.skipReason, 'duplicate');
assert.equal(queue.beginSocialVideoJob(duplicate.id)?.status, 'skipped');
assert.equal(queue.completeSocialVideoJob(duplicate.id)?.status, 'skipped');
assert.equal(queue.failSocialVideoJob(duplicate.id, new Error('duplicate'))?.status, 'skipped');
assert.equal(queue.listReplayableSocialVideoJobs().some(job => job.id === duplicate.id), false);
rmSync(manifestDir, { recursive: true, force: true });
rmSync(root, { recursive: true, force: true });
console.log('durable social video queue ok');
