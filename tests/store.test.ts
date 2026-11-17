import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001';
process.env.DATA_DIR = path.join(os.tmpdir(), `zalo-tg-store-test-${process.pid}-${Date.now()}`);

const { config } = await import('../src/config.js');
const {
  friendsCache,
  msgStore,
  pollStore,
  sentMsgStore,
  store,
  userCache,
} = await import('../src/store.js');

type Quote = Parameters<typeof msgStore.save>[2];
function quote(id: string, zaloId = 'thread-a', threadType: 0 | 1 = 0): Quote {
  return {
    msgId: id,
    cliMsgId: `${id}-cli`,
    uidFrom: 'user-a',
    ts: '1',
    msgType: 'webchat',
    content: 'hello',
    ttl: 0,
    zaloId,
    threadType,
  };
}

test('topic store keeps topic and Zalo indexes one-to-one', () => {
  store.set({ topicId: 9101, zaloId: 'za', type: 0, name: 'A' });
  store.set({ topicId: 9101, zaloId: 'zb', type: 0, name: 'B' });
  assert.equal(store.getTopicByZalo('za', 0), undefined);
  assert.equal(store.getTopicByZalo('zb', 0), 9101);

  store.set({ topicId: 9102, zaloId: 'zb', type: 0, name: 'B2' });
  assert.equal(store.getEntryByTopic(9101), undefined);
  assert.equal(store.getEntryByTopic(9102)?.name, 'B2');
});

test('topic store updates names and removes both directions', () => {
  store.set({ topicId: 9103, zaloId: 'group-x', type: 1, name: 'Old' });
  store.set({ ...store.getEntryByTopic(9103)!, name: 'New' });
  assert.equal(store.getEntryByTopic(9103)?.name, 'New');
  assert.equal(store.remove(9103)?.zaloId, 'group-x');
  assert.equal(store.getEntryByTopic(9103), undefined);
  assert.equal(store.getTopicByZalo('group-x', 1), undefined);
});

test('topic store reload rejects malformed JSON and preserves data', async () => {
  const topicsPath = path.join(config.dataDir, 'topics.json');
  await mkdir(path.dirname(topicsPath), { recursive: true });
  await writeFile(topicsPath, '{broken', 'utf8');
  const before = store.all();
  assert.throws(() => store.reload(), /JSON/);
  assert.deepEqual(store.all(), before);
  assert.equal(await readFile(topicsPath, 'utf8'), '{broken');
});

test('msgStore ignores sentinel IDs and deduplicates input IDs', async () => {
  msgStore.save(9201, ['0', '', 'm-9201', 'm-9201'], quote('m-9201'));
  assert.equal(msgStore.getTgMsgId('0'), undefined);
  assert.equal(msgStore.getTgMsgId('m-9201'), 9201);
  const disk = JSON.parse(await readFile(path.join(config.dataDir, 'message-map.json'), 'utf8'));
  assert.deepEqual(Object.keys(disk).filter(id => id === 'm-9201'), ['m-9201']);
  assert.equal(disk['0'], undefined);
});

test('msgStore remapping moves reference ownership and removes orphan quote', () => {
  msgStore.save(9202, ['shared-remap'], quote('old'));
  msgStore.save(9203, ['shared-remap'], quote('new'));
  assert.equal(msgStore.getTgMsgId('shared-remap'), 9203);
  assert.equal(msgStore.getQuote(9202), undefined);
  assert.equal(msgStore.getQuote(9203)?.msgId, 'new');
});

test('userCache resolves names case- and diacritic-insensitively', () => {
  userCache.save('u-store-1', 'Đặng Mỹ Linh');
  assert.equal(userCache.resolveByName('dang my linh'), 'u-store-1');
  assert.equal(userCache.resolveByName('ĐẶNG   MỸ LINH'), 'u-store-1');
});

test('userCache removes stale global reverse lookup after rename', () => {
  userCache.save('u-store-2', 'Tên Cũ');
  userCache.save('u-store-2', 'Tên Mới');
  assert.equal(userCache.resolveByName('Tên Cũ'), undefined);
  assert.equal(userCache.resolveByName('Tên Mới'), 'u-store-2');
});

test('friendsCache searches display names without diacritics', () => {
  friendsCache.set([
    { userId: 'f1', displayName: 'Nguyễn Văn A', alias: 'Anh Cả' },
    { userId: 'f2', displayName: 'Trần Thị B' },
  ]);
  assert.equal(friendsCache.search('nguyen van')[0]?.userId, 'f1');
  assert.equal(friendsCache.search('tran thi')[0]?.userId, 'f2');
  assert.equal(friendsCache.isFresh(), true);
});

test('sentMsgStore clears stale reverse IDs when an entry is replaced', () => {
  sentMsgStore.save(9301, { msgIds: ['z-old'], zaloId: 'peer', threadType: 0 });
  sentMsgStore.save(9301, { msgIds: ['z-new'], zaloId: 'peer', threadType: 0 });
  assert.equal(sentMsgStore.getByZaloMsgId('z-old'), undefined);
  assert.equal(sentMsgStore.getByZaloMsgId('z-new'), 9301);
});

test('sentMsgStore reference-counts concurrent in-flight sends', () => {
  sentMsgStore.markSending('peer-concurrent');
  sentMsgStore.markSending('peer-concurrent');
  sentMsgStore.unmarkSending('peer-concurrent');
  assert.equal(sentMsgStore.isSendingTo('peer-concurrent'), true);
  sentMsgStore.unmarkSending('peer-concurrent');
  assert.equal(sentMsgStore.isSendingTo('peer-concurrent'), false);
});

test('sentMsgStore replacement preserves IDs reassigned to another Telegram message', () => {
  sentMsgStore.save(9310, { msgIds: ['shared', 'only-old', '0'], zaloId: 'peer', threadType: 0 });
  sentMsgStore.save(9311, { msgId: 'shared', msgIds: ['second'], zaloId: 'peer', threadType: 0 });
  sentMsgStore.save(9310, { msgId: 'replacement', zaloId: 'peer', threadType: 0 });
  assert.equal(sentMsgStore.getByZaloMsgId('shared'), 9311);
  assert.equal(sentMsgStore.getByZaloMsgId('second'), 9311);
  assert.equal(sentMsgStore.getByZaloMsgId('only-old'), undefined);
  assert.equal(sentMsgStore.getByZaloMsgId('0'), undefined);
});

test('userCache eviction does not remove a shared name owned by another user', () => {
  userCache.save('evict-old', 'Shared name');
  userCache.save('evict-new', 'Shared name');
  for (let i = 0; i < 498; i++) userCache.save(`filler-${i}`, `Filler ${i}`);
  userCache.save('last', 'Last');
  assert.equal(userCache.resolveByName('Shared name'), 'evict-new');
});

test('pollStore removes stale Telegram and UUID indexes when a poll is replaced', () => {
  pollStore.save({
    pollId: 9501,
    zaloGroupId: 'g',
    tgPollMsgId: 9511,
    tgPollUUID: 'uuid-old',
    tgScoreMsgId: 9521,
    tgThreadId: 9531,
    options: [{ option_id: 1, content: 'A' }],
  });
  pollStore.save({
    pollId: 9501,
    zaloGroupId: 'g',
    tgPollMsgId: 9512,
    tgPollUUID: 'uuid-new',
    tgScoreMsgId: 9522,
    tgThreadId: 9531,
    options: [{ option_id: 1, content: 'A' }],
  });
  assert.equal(pollStore.getByTgMsgId(9511), undefined);
  assert.equal(pollStore.getByTgPollUUID('uuid-old'), undefined);
  assert.equal(pollStore.getByTgMsgId(9512)?.pollId, 9501);
  assert.equal(pollStore.getByTgPollUUID('uuid-new')?.pollId, 9501);
});

test('msgStore persistence writes atomic JSON mapping', async () => {
  msgStore.save(9601, ['persist-id'], quote('persist-id'));
  const data = JSON.parse(await readFile(path.join(config.dataDir, 'message-map.json'), 'utf8'));
  assert.equal(data['persist-id'], 9601);
});
