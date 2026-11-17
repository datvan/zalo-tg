import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';

const root = mkdtempSync(path.join(tmpdir(), 'zalo-bridge-mapping-'));
process.env.DATA_DIR = root;
process.env.SOCIAL_VIDEO_QUEUE_DIR = path.join(root, 'queue');
process.env.TG_TOKEN = 'test-token';
process.env.TG_GROUP_ID = '-1001';
process.env.ZALO_SOCIAL_VIDEO_REPOST_GROUP_IDS = '123';
const { store, msgStore } = await import('../src/store.js');
const { normalizeMessageId } = await import('../src/utils/messageId.js');
test.after(async () => {
  const { stopSocialVideoQueue } = await import('../src/utils/socialVideo.js');
  await stopSocialVideoQueue();
  rmSync(root, { recursive: true, force: true });
});

test('reassigning a topic removes both displaced conversation mappings', () => {
  store.set({ topicId: 10, zaloId: 'a', type: 1, name: 'A' });
  store.set({ topicId: 20, zaloId: 'b', type: 1, name: 'B' });
  store.set({ topicId: 10, zaloId: 'b', type: 1, name: 'B moved' });
  assert.equal(store.getTopicByZalo('a', 1), undefined);
  assert.equal(store.getEntryByTopic(20), undefined);
  assert.equal(store.getTopicByZalo('b', 1), 10);
  assert.equal(store.getEntryByTopic(10)?.zaloId, 'b');
  store.reload();
  assert.deepEqual(store.all(), [{ topicId: 10, zaloId: 'b', type: 1, name: 'B moved' }]);
});

test('incoming zero canonical IDs create distinct pending video jobs while disconnected', async () => {
  const { setupZaloHandler } = await import('../src/zalo/handler.js');
  const { tgBot } = await import('../src/telegram/bot.js');
  const { listReplayableSocialVideoJobs } = await import('../src/utils/durableSocialVideoQueue.js');
  store.set({ topicId: 35, zaloId: '123', type: 1, name: 'Fixture' });
  const listener = new EventEmitter();
  const api = { listener, getGroupInfo: async () => ({ gridInfoMap: {} }) };
  const handlers = setupZaloHandler(api as any, () => null);
  const send = tgBot.telegram.sendMessage;
  let sent = 0;
  tgBot.telegram.sendMessage = (async () => ({ message_id: ++sent })) as any;
  try {
    const receive = listener.listeners('message')[0]!;
    for (const msgId of ['first', 'second']) await receive({
      type: 1, threadId: '123', isSelf: false,
      data: { msgId, realMsgId: '0', uidFrom: 'fixture', dName: 'Fixture', ts: '1', content: 'https://fb.watch/fixture' },
    });
    const jobs = listReplayableSocialVideoJobs();
    assert.deepEqual(jobs.map(job => job.sourceMessageId).sort(), ['first', 'second']);
    assert.ok(jobs.every(job => job.attempts === 0 && job.mirrorSource === true));
  } finally {
    handlers.stopRetries();
    tgBot.telegram.sendMessage = send;
  }
});

test('message ID normalization rejects sentinel values', () => {
  for (const value of [null, undefined, '', ' ', 0, '0']) assert.equal(normalizeMessageId(value), null);
  assert.equal(normalizeMessageId(' valid '), 'valid');
});

test('Telegram text failure cannot lose any social links before durable enqueue', async () => {
  const { setupZaloHandler } = await import('../src/zalo/handler.js');
  const { tgBot } = await import('../src/telegram/bot.js');
  const { listReplayableSocialVideoJobs } = await import('../src/utils/durableSocialVideoQueue.js');
  store.set({ topicId: 35, zaloId: '123', type: 1, name: 'Fixture' });
  const listener = new EventEmitter();
  const handlers = setupZaloHandler({ listener, getGroupInfo: async () => ({ gridInfoMap: {} }) } as any, () => null);
  const original = tgBot.telegram.sendMessage;
  tgBot.telegram.sendMessage = (async () => { throw new Error('Fixture Telegram offline'); }) as any;
  try {
    await listener.listeners('message')[0]!({ type: 1, threadId: '123', isSelf: false, data: {
      msgId: 'offline-multiple', uidFrom: 'fixture', dName: 'Fixture', ts: '1',
      content: 'https://youtu.be/offline-one https://youtu.be/offline-two',
    } });
    assert.equal(listReplayableSocialVideoJobs().filter(j => j.sourceMessageId === 'offline-multiple').length, 2);
  } finally { handlers.stopRetries(); tgBot.telegram.sendMessage = original; }
});

test('photo handler falls back from HD, batches 11 photos and maps replies per photo', async () => {
  const { setupZaloHandler } = await import('../src/zalo/handler.js');
  const { ZALO_MSG_TYPES } = await import('../src/zalo/types.js');
  const { tgBot } = await import('../src/telegram/bot.js');
  const listener = new EventEmitter();
  const api = { listener, getGroupInfo: async () => ({ gridInfoMap: {} }) };
  const controls = setupZaloHandler(api as any, () => null);
  const server = createServer((request, response) => {
    if (request.url?.startsWith('/missing')) { response.writeHead(404); response.end(); }
    else response.end('photo-fixture');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  store.set({ topicId: 77, zaloId: 'album-fixture', type: 1, name: 'Fixture' });
  const originalPhoto = tgBot.telegram.sendPhoto, originalGroup = tgBot.telegram.sendMediaGroup;
  const sizes: number[] = [];
  let nextId = 7700;
  let done!: () => void;
  const flushed = new Promise<void>(resolve => { done = resolve; });
  tgBot.telegram.sendMediaGroup = (async (_chat: unknown, photos: any[]) => {
    sizes.push(photos.length);
    for (const photo of photos) for await (const chunk of photo.media.source) void chunk;
    return photos.map(() => ({ message_id: ++nextId }));
  }) as any;
  tgBot.telegram.sendPhoto = (async (_chat: unknown, photo: any) => {
    sizes.push(1);
    for await (const chunk of photo.source) void chunk;
    done();
    return { message_id: ++nextId };
  }) as any;
  try {
    const receive = listener.listeners('message')[0]!;
    for (let i = 0; i < 11; i++) {
      await receive({ type: 1, threadId: 'album-fixture', isSelf: false, data: {
        msgId: `photo-${i}`, realMsgId: '0', uidFrom: 'fixture', dName: 'Fixture', ts: '1',
        msgType: ZALO_MSG_TYPES.PHOTO, content: {
          href: `${base}/photo-${i}`,
          params: JSON.stringify({ hd: `${base}/missing-${i}` }),
        },
      } });
    }
    await Promise.race([flushed, new Promise((_, reject) => setTimeout(() => reject(new Error('Album flush timed out')), 5000).unref())]);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(sizes, [10, 1]);
    for (let i = 0; i < 11; i++) {
      assert.equal(msgStore.getTgMsgId(`photo-${i}`), 7701 + i);
      assert.equal(msgStore.getQuote(7701 + i)?.msgId, `photo-${i}`);
    }
  } finally {
    await new Promise<void>(resolve => server.close(() => resolve()));
    controls.stopRetries();
    tgBot.telegram.sendPhoto = originalPhoto;
    tgBot.telegram.sendMediaGroup = originalGroup;
  }
});

test('retiring Zalo handler cancels its scheduled retry timer', async (t) => {
  const { setupZaloHandler } = await import('../src/zalo/handler.js');
  const { tgBot } = await import('../src/telegram/bot.js');
  const { enqueueSocialVideo } = await import('../src/utils/socialVideo.js');
  let release!: () => void;
  const blocker = enqueueSocialVideo('blocker', 'fixture', () => new Promise<void>(resolve => { release = resolve; }));
  const buffers: Array<Promise<unknown>> = [];
  // Fill this conversation's queue without starting network work.
  for (let i = 0; i < 10; i++) buffers.push(enqueueSocialVideo('zalo:1:123', 'buffer', async () => {}).catch(() => {}));
  let apiReads = 0;
  const listener = new EventEmitter();
  const api = { listener, getGroupInfo: async () => ({ gridInfoMap: {} }) };
  const handlers = setupZaloHandler(api as any, () => { apiReads++; return null; });
  const send = tgBot.telegram.sendMessage;
  tgBot.telegram.sendMessage = (async () => ({ message_id: 999 })) as any;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const receive = listener.listeners('message')[0]!;
    const message = {
      type: 1, threadId: '123', isSelf: false,
      data: { msgId: 'timer', uidFrom: 'fixture', dName: 'Fixture', ts: '1', content: 'https://fb.watch/timer' },
    };
    await receive(message);
    await new Promise<void>(resolve => setImmediate(resolve));
    apiReads = 0;
    t.mock.timers.tick(30_001);
    assert.equal(apiReads, 1);
    await receive({ ...message, data: { ...message.data, msgId: 'timer-cancelled' } });
    await new Promise<void>(resolve => setImmediate(resolve));
    handlers.stopRetries();
    apiReads = 0;
    t.mock.timers.tick(30_001);
    assert.equal(apiReads, 0);
  } finally {
    t.mock.timers.reset();
    handlers.stopRetries();
    tgBot.telegram.sendMessage = send;
    release();
    await blocker;
    await Promise.all(buffers);
  }
});

test('reassigning a stale historical index preserves its current topic owner', () => {
  writeFileSync(path.join(root, 'topics.json'), JSON.stringify({
    topics: { '40': { topicId: 40, zaloId: 'owner', type: 1, name: 'Owner' } },
    zaloIndex: { '1:stale': 40, '1:owner': 40 },
  }));
  store.reload();
  store.set({ topicId: 50, zaloId: 'stale', type: 1, name: 'Moved' });
  assert.equal(store.getEntryByTopic(40)?.zaloId, 'owner');
  assert.equal(store.getTopicByZalo('owner', 1), 40);
  assert.equal(store.getTopicByZalo('stale', 1), 50);
});

function quote(id: string) {
  return { msgId: id, cliMsgId: id, uidFrom: 'fixture', ts: '1', msgType: 'webchat', content: 'fixture', ttl: 0, zaloId: 'a', threadType: 1 as const };
}

test('message mappings reject sentinel IDs and keep live aliases during eviction', () => {
  msgStore.save(9999, Array.from({ length: 5000 }, (_, i) => `prior-${i}`), quote('prior'));
  msgStore.save(100, ['0', '', ' first ', 'first', 'second'], quote('first'));
  assert.equal(msgStore.getTgMsgId('0'), undefined);
  assert.equal(msgStore.getTgMsgId(''), undefined);
  assert.equal(msgStore.getTgMsgId('first'), 100);
  assert.equal(msgStore.getTgMsgId(' first '), 100);
  const fillers = Array.from({ length: 4998 }, (_, i) => `filler-${i}`);
  msgStore.save(200, fillers, quote('fillers'));
  msgStore.save(300, ['new'], quote('new'));
  assert.equal(msgStore.getTgMsgId('first'), undefined);
  assert.equal(msgStore.getTgMsgId('second'), 100);
  assert.equal(msgStore.getQuote(100)?.msgId, 'first');
  msgStore.save(300, ['second'], quote('new'));
  assert.equal(msgStore.getQuote(100), undefined);
  assert.equal(msgStore.getTgMsgId('second'), 300);
});
