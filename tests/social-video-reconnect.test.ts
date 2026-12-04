import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = mkdtempSync(path.join(tmpdir(), 'zalo-reconnect-'));
process.env.DATA_DIR = root;
process.env.SOCIAL_VIDEO_QUEUE_DIR = path.join(root, 'queue');
process.env.TG_TOKEN = 'test-token';
process.env.TG_GROUP_ID = '-1001';
process.env.SOCIAL_VIDEO_DEDUP_ENABLED = 'false';
const queue = await import('../src/utils/durableSocialVideoQueue.js');
const { createSocialVideoWorker } = await import('../src/utils/socialVideoWorker.js');
const { clearSelfVideoMarkers } = await import('../src/utils/selfVideoCaption.js');
const { config } = await import('../src/config.js');
const { consumeSelfVideoUrl } = await import('../src/utils/selfVideoCaption.js');
const { sentMsgStore } = await import('../src/store.js');
const { formatSocialVideoCaption } = await import('../src/utils/socialVideo.js');
test.after(() => { clearSelfVideoMarkers(); rmSync(root, { recursive: true, force: true }); });

test('queued video uses current Zalo API after download and between uploads', async () => {
  const file = path.join(root, 'part.mp4');
  writeFileSync(file, 'fixture');
  for (const source of ['zalo', 'telegram'] as const) {
    const calls: string[] = [];
    const api = (name: string) => ({
      uploadAttachment: async () => {
        calls.push(`${name}:upload`);
        current = latest;
        return [{ fileUrl: 'https://fixture/video', thumbUrl: 'https://fixture/thumb' }];
      },
      __zaloTgSendVideoWithClientId: async () => { calls.push(`${name}:send`); return { msgId: source }; },
      sendMessage: async () => { calls.push(`${name}:ack`); return { msgId: `ack-${name}` }; },
    });
    const old = api('old'), connected = api('connected'), latest = api('latest');
    let current = old;
    const worker = createSocialVideoWorker({
      downloadSocialVideo: async () => { current = connected; return { paths: [file], meta: { platform: 'Fixture' }, requireAudio: false }; },
      prepareTelegramVideoPaths: async () => [file], prepareZaloVideoPaths: async () => [file],
      getVideoInfo: async () => ({ durationMs: 1000, width: 720, height: 1280 }),
      createSocialVideoThumbnail: async () => file, cleanTemp: async () => {}, sleep: async () => {},
      telegram: { sendVideo: async (_chat: unknown, video: { source: AsyncIterable<unknown> }) => { for await (const chunk of video.source) void chunk; return { message_id: 123 }; } } as any,
    });
    const job = queue.createDurableSocialVideoJob({ source, target: source === 'zalo' ? 'telegram' : 'zalo', sourceMessageId: source, topicId: 1, text: '', url: 'https://fb.watch/fixture', zaloId: 'fixture', threadType: 1, mirrorSource: true });
    await worker(() => current as any, queue.beginSocialVideoJob(job.id)!);
    assert.deepEqual(calls, source === 'zalo'
      ? ['connected:upload', 'latest:upload', 'latest:send']
      : ['connected:upload', 'latest:upload', 'latest:send']);
    assert.equal(queue.completeSocialVideoJob(job.id)?.status, 'done');
  }
});

test('disconnect after Telegram delivery retains receipt and retries only missing Zalo delivery', async () => {
  const file = path.join(root, 'resume.mp4');
  writeFileSync(file, 'fixture');
  let telegramSends = 0, zaloSends = 0;
  const api = {
    uploadAttachment: async () => [{ fileUrl: 'https://fixture/video', thumbUrl: 'https://fixture/thumb' }],
    __zaloTgSendVideoWithClientId: async () => { zaloSends++; return { msgId: 'resumed' }; },
    sendMessage: async () => ({ msgId: 'ack-resumed' }),
  };
  let current: typeof api | null = api;
  const worker = createSocialVideoWorker({
    downloadSocialVideo: async () => ({ paths: [file], meta: { platform: 'Fixture' }, requireAudio: false }),
    prepareTelegramVideoPaths: async () => [file], prepareZaloVideoPaths: async () => [file],
    getVideoInfo: async () => ({ durationMs: 1000, width: 720, height: 1280 }),
    createSocialVideoThumbnail: async () => file, cleanTemp: async () => {}, sleep: async () => {},
    telegram: { sendVideo: async (_chat: unknown, video: { source: AsyncIterable<unknown> }) => {
      for await (const chunk of video.source) void chunk;
      telegramSends++; current = null; return { message_id: 456 };
    } } as any,
  });
  const job = queue.createDurableSocialVideoJob({ source: 'zalo', target: 'telegram', sourceMessageId: 'resume', topicId: 1, text: '', url: 'https://fb.watch/resume', zaloId: 'fixture', threadType: 1, mirrorSource: true });
  await assert.rejects(worker(() => current as any, queue.beginSocialVideoJob(job.id)!), /Zalo disconnected/);
  assert.equal(queue.getSocialVideoJob(job.id)?.sentParts?.['0']?.clientId, '456');
  assert.equal(zaloSends, 0);
  queue.failSocialVideoJob(job.id, 'disconnected');
  current = api;
  await worker(() => current as any, queue.beginSocialVideoJob(job.id)!);
  assert.equal(telegramSends, 1);
  assert.equal(zaloSends, 1);
  assert.equal(queue.completeSocialVideoJob(job.id)?.status, 'done');
});

test('completed video receipts need no separate message or repeated upload', async () => {
  const file = path.join(root, 'ack-retry.mp4');
  writeFileSync(file, 'fixture');
  let downloads = 0, telegramSends = 0, videoUploads = 0, acknowledgements = 0;
  const api = {
    uploadAttachment: async () => { videoUploads++; return [{ fileUrl: 'https://fixture/video', thumbUrl: 'https://fixture/thumb' }]; },
    __zaloTgSendVideoWithClientId: async () => ({ msgId: 'zalo-video' }),
    sendMessage: async () => {
      acknowledgements++;
      if (acknowledgements === 1) throw new Error('Zalo acknowledgement failed');
      return { msgId: 'zalo-ack' };
    },
  };
  const worker = createSocialVideoWorker({
    downloadSocialVideo: async () => { downloads++; return { paths: [file], meta: { platform: 'Fixture' }, requireAudio: false }; },
    prepareTelegramVideoPaths: async () => [file], prepareZaloVideoPaths: async () => [file],
    getVideoInfo: async () => ({ durationMs: 1000, width: 720, height: 1280 }),
    createSocialVideoThumbnail: async () => file, cleanTemp: async () => {}, sleep: async () => {},
    telegram: { sendVideo: async (_chat: unknown, video: { source: AsyncIterable<unknown> }) => {
      for await (const chunk of video.source) void chunk;
      telegramSends++;
      return { message_id: 789 };
    } } as any,
  });
  const job = queue.createDurableSocialVideoJob({ source: 'zalo', target: 'telegram', sourceMessageId: 'ack-retry', topicId: 1, text: '', url: 'https://fb.watch/ack-retry', zaloId: 'fixture', threadType: 1, mirrorSource: true });
  await worker(api as any, queue.beginSocialVideoJob(job.id)!);
  assert.equal(queue.getSocialVideoJob(job.id)?.sourceSentParts?.['0']?.clientId !== undefined, true);
  await worker(api as any, queue.getSocialVideoJob(job.id)!);
  assert.deepEqual({ downloads, telegramSends, videoUploads, acknowledgements }, { downloads: 1, telegramSends: 1, videoUploads: 2, acknowledgements: 0 });
  assert.equal(queue.getSocialVideoJob(job.id)?.acknowledgement, undefined);
  assert.equal(queue.completeSocialVideoJob(job.id)?.status, 'done');
});

test('distinct Zalo source messages with the same URL each mirror without a separate message', async () => {
  const previousDeduplication = config.socialVideo.deduplicateLinks;
  config.socialVideo.deduplicateLinks = true;
  const file = path.join(root, 'same-url.mp4');
  writeFileSync(file, 'fixture');
  let telegramSends = 0, zaloVideoSends = 0, acknowledgements = 0;
  const api = {
    uploadAttachment: async () => [{ fileUrl: 'https://fixture/video', thumbUrl: 'https://fixture/thumb' }],
    __zaloTgSendVideoWithClientId: async () => { zaloVideoSends++; return { msgId: `zalo-video-${zaloVideoSends}` }; },
    sendMessage: async () => { acknowledgements++; return { msgId: `ack-${acknowledgements}` }; },
  };
  const worker = createSocialVideoWorker({
    downloadSocialVideo: async () => ({ paths: [file], meta: { platform: 'Fixture' }, requireAudio: false }),
    prepareTelegramVideoPaths: async () => [file], prepareZaloVideoPaths: async () => [file],
    getVideoInfo: async () => ({ durationMs: 1000, width: 720, height: 1280 }),
    createSocialVideoThumbnail: async () => file, cleanTemp: async () => {}, sleep: async () => {},
    telegram: { sendVideo: async (_chat: unknown, video: { source: AsyncIterable<unknown> }) => {
      for await (const chunk of video.source) void chunk;
      telegramSends++;
      return { message_id: 900 + telegramSends };
    } } as any,
  });
  try {
    for (const sourceMessageId of ['same-url-a', 'same-url-b']) {
      const job = queue.createDurableSocialVideoJob({ source: 'zalo', target: 'telegram', sourceMessageId, topicId: 1, text: '', url: 'https://fb.watch/same-url', zaloId: 'fixture', threadType: 1, mirrorSource: true });
      await worker(api as any, queue.beginSocialVideoJob(job.id)!);
      assert.equal(consumeSelfVideoUrl(job.url), false, 'the repost must not suppress a later self-authored source link');
      assert.equal(sentMsgStore.consumePendingSelf(job.zaloId, job.threadType, formatSocialVideoCaption({ platform: 'Fixture' })), true, 'exact outgoing caption echo remains suppressed');
      assert.equal(queue.completeSocialVideoJob(job.id)?.status, 'done');
    }
    assert.deepEqual({ telegramSends, zaloVideoSends, acknowledgements }, { telegramSends: 2, zaloVideoSends: 2, acknowledgements: 0 });
  } finally {
    config.socialVideo.deduplicateLinks = previousDeduplication;
  }
});

test('one source message with short and full URLs sends identical video only once', async () => {
  const file = path.join(root, 'alias.mp4');
  writeFileSync(file, 'same downloaded content');
  let telegramSends = 0, zaloSends = 0;
  const api = {
    uploadAttachment: async () => [{ fileUrl: 'https://fixture/video', thumbUrl: 'https://fixture/thumb' }],
    __zaloTgSendVideoWithClientId: async () => ({ msgId: `alias-${++zaloSends}` }),
  };
  const worker = createSocialVideoWorker({
    downloadSocialVideo: async () => ({ paths: [file], meta: { platform: 'Fixture' }, requireAudio: false }),
    prepareTelegramVideoPaths: async () => [file], prepareZaloVideoPaths: async () => [file],
    getVideoInfo: async () => ({ durationMs: 1000, width: 720, height: 1280 }),
    createSocialVideoThumbnail: async () => file, cleanTemp: async () => {}, sleep: async () => {},
    telegram: { sendVideo: async (_chat: unknown, video: { source: AsyncIterable<unknown> }) => {
      for await (const chunk of video.source) void chunk;
      return { message_id: 1200 + ++telegramSends };
    } } as any,
  });
  const create = (url: string) => queue.createDurableSocialVideoJob({ source: 'zalo', target: 'telegram', sourceMessageId: 'one-alias-source', topicId: 1, text: '', url, zaloId: 'fixture', threadType: 1, mirrorSource: true });
  const first = create('https://vt.tiktok.com/alias/');
  await worker(api as any, queue.beginSocialVideoJob(first.id)!);
  queue.completeSocialVideoJob(first.id);
  const alias = create('https://www.tiktok.com/@fixture/video/1234567890');
  assert.equal(await worker(api as any, queue.beginSocialVideoJob(alias.id)!), false);
  assert.equal(queue.getSocialVideoJob(alias.id)?.status, 'skipped');
  assert.deepEqual({ telegramSends, zaloSends }, { telegramSends: 1, zaloSends: 1 });
  writeFileSync(file, 'different second video');
  const distinct = create('https://www.tiktok.com/@fixture/video/9876543210');
  await worker(api as any, queue.beginSocialVideoJob(distinct.id)!);
  assert.deepEqual({ telegramSends, zaloSends }, { telegramSends: 2, zaloSends: 2 }, 'Different videos from one message still send');
});

test('operator-held jobs preserve receipts and never enter restart replay', () => {
  const pending = queue.createDurableSocialVideoJob({ source: 'zalo', target: 'telegram', sourceMessageId: 'held', topicId: 1, text: '', url: 'https://fb.watch/held', zaloId: 'fixture', threadType: 1, mirrorSource: true });
  queue.markSocialVideoJobPartDone(pending.id, 0, 'telegram-receipt', { message_id: 1 });
  const held = queue.holdSocialVideoJob(pending.id, 'Existing delivery is being reconciled')!;
  assert.deepEqual(held.sentParts?.['0'], queue.getSocialVideoJob(pending.id)?.sentParts?.['0']);
  assert.equal(queue.beginSocialVideoJob(pending.id)?.attempts, 0);
  assert.equal(queue.getSocialVideoJob(pending.id)?.status, 'pending');
  assert.equal(queue.listReplayableSocialVideoJobs().some(job => job.id === pending.id), false);
  assert.throws(() => queue.releaseSocialVideoJobHold(pending.id, ''), /reason/);
  const released = queue.releaseSocialVideoJobHold(pending.id, 'URL occurs once; reconciliation completed')!;
  assert.equal(released.operatorHold, undefined);
  assert.deepEqual(released.sentParts, held.sentParts);
  assert.equal(queue.listReplayableSocialVideoJobs().some(job => job.id === pending.id), true);

  const completed = queue.createDurableSocialVideoJob({ source: 'zalo', target: 'telegram', sourceMessageId: 'done-held', topicId: 1, text: '', url: 'https://fb.watch/done-held', zaloId: 'fixture', threadType: 1, mirrorSource: true });
  queue.beginSocialVideoJob(completed.id);
  queue.setSocialVideoJobPartCounts(completed.id, 1, 1);
  queue.markSocialVideoJobPartDone(completed.id, 0, 'telegram-receipt', {});
  queue.markSocialVideoJobSourcePartDone(completed.id, 0, 'zalo-receipt', {});
  assert.equal(queue.completeSocialVideoJob(completed.id)?.status, 'done');
  const doneBeforeHold = queue.getSocialVideoJob(completed.id);
  assert.deepEqual(queue.holdSocialVideoJob(completed.id, 'Reconciliation finished'), doneBeforeHold);
});
