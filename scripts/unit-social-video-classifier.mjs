import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { classifyFacebookFailure, classifyTikTokData, tikTokSkipDetail, SocialVideoSkip } from '../dist/utils/socialVideoClassification.js';

assert.equal(classifyFacebookFailure('ERROR: [facebook] 123: No video found.', true), 'not-video');
assert.equal(classifyFacebookFailure('No video found', false), undefined);
assert.equal(classifyFacebookFailure('network error', true), undefined);
assert.equal(classifyTikTokData('{"imagePost":{"images":[{"url":"photo"}]}}'), 'not-video');
assert.equal(classifyTikTokData('{"statusCode":10204,"statusMsg":"content_classification,status_reviewing"}'), 'unavailable');
assert.equal(tikTokSkipDetail('{"statusMsg":"content_classification,status_reviewing"}'), 'reviewing');
assert.equal(tikTokSkipDetail('{"statusMsg":"private video"}'), 'removed');
assert.equal(tikTokSkipDetail('{"statusCode":10204}'), undefined);
assert.equal(classifyTikTokData('{"statusCode":0,"imagePost":null}'), undefined);
assert.equal(classifyTikTokData('{"statusCode":10000,"statusMsg":"network error"}'), undefined);
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), 'social-skip-'));
process.env.SOCIAL_VIDEO_QUEUE_DIR = join(process.env.DATA_DIR, 'queue');
process.env.TG_TOKEN = 'unit-test-token';
process.env.TG_GROUP_ID = '-1001234567890';
const queue = await import('../dist/utils/durableSocialVideoQueue.js');
const { createSocialVideoWorker } = await import('../dist/utils/socialVideoWorker.js');
for (const [source, reason, detail, expected] of [
  ['zalo', 'not-video', undefined, 'Link không phải video (bài ảnh/chữ)'],
  ['telegram', 'unavailable', 'reviewing', 'đang bị giữ lại kiểm duyệt'],
  ['zalo', 'unavailable', 'removed', 'đã bị gỡ hoặc để riêng tư'],
  ['telegram', 'unavailable', undefined, 'Video không khả dụng'],
]) {
  const job = queue.createDurableSocialVideoJob({ source, target: source === 'zalo' ? 'telegram' : 'zalo', sourceMessageId: String(expected), topicId: 1, text: 'test', url: 'https://www.tiktok.com/@test/video/123', zaloId: 'room', threadType: 1, mirrorSource: true });
  const sends = [];
  const telegram = { sendMessage: async (...args) => sends.push(args), sendVideo: () => { throw new Error('unexpected video'); } };
  const api = { sendMessage: async (...args) => sends.push(args) };
  const worker = createSocialVideoWorker({ downloadSocialVideo: async () => { throw new SocialVideoSkip(reason, detail); }, telegram, cleanTemp: async () => {}, sleep: async () => {} });
  assert.equal(await worker(api, job), false);
  const stored = queue.getSocialVideoJob(job.id);
  assert.equal(stored.skipReason, reason);
  assert.equal(stored.status, 'skipped');
  assert.ok(stored.skipNoticeAt);
  assert.equal(sends.length, 1);
  assert.ok(JSON.stringify(sends[0]).includes(expected));
  assert.match(JSON.stringify(sends[0]), /https:\/\/www.tiktok.com/);
  if (source === 'zalo') { assert.equal(sends[0][1], 'room'); assert.equal(sends[0][2], 1); }
  else { assert.equal(String(sends[0][0]), '-1001234567890'); assert.equal(sends[0][2].message_thread_id, 1); }
  queue.retrySkippedSocialVideoJob(job.id, 'test replay');
  assert.equal(await worker(api, queue.getSocialVideoJob(job.id)), false);
  assert.equal(sends.length, 1);
}
const failedJob = queue.createDurableSocialVideoJob({ source: 'zalo', target: 'telegram', sourceMessageId: 'failure', topicId: 1, text: 'test', url: 'https://www.tiktok.com/@test/video/456', zaloId: 'room', threadType: 1 });
const failure = new Error('network failure');
const failingWorker = createSocialVideoWorker({ downloadSocialVideo: async () => { throw failure; }, telegram: {}, cleanTemp: async () => {}, sleep: async () => {} });
await assert.rejects(failingWorker({}, failedJob), err => err === failure);
assert.notEqual(queue.getSocialVideoJob(failedJob.id).status, 'skipped');
console.log('social video classifier passed');
