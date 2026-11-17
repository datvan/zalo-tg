import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

const root = mkdtempSync(path.join(tmpdir(), 'zalo-sent-cache-'));
process.env.DATA_DIR = root;
process.env.TG_TOKEN = 'test-token';
process.env.TG_GROUP_ID = '-1001';
writeFileSync(path.join(root, 'sent-message-map.json'), JSON.stringify(Object.fromEntries(
  Array.from({ length: 5001 }, (_, i) => [String(i + 1), { msgId: `main-${i + 1}`, msgIds: [`alias-${i + 1}`, '0'], zaloId: 'fixture', threadType: 1 }]),
)));
const { sentMsgStore } = await import('../src/store.js');
test.after(() => rmSync(root, { recursive: true, force: true }));

test('startup bounds sent cache and restores all valid reverse IDs', () => {
  assert.equal(sentMsgStore.get(1), undefined);
  assert.equal(sentMsgStore.getByZaloMsgId('main-1'), undefined);
  assert.equal(sentMsgStore.getByZaloMsgId('alias-1'), undefined);
  assert.equal(sentMsgStore.getByZaloMsgId('main-2'), 2);
  assert.equal(sentMsgStore.getByZaloMsgId('alias-2'), 2);
  assert.equal(sentMsgStore.getByZaloMsgId('0'), undefined);
});

test('new send evicts oldest entry and its aliases', () => {
  sentMsgStore.save(6000, { msgIds: ['new-id'], zaloId: 'fixture', threadType: 1 });
  assert.equal(sentMsgStore.get(2), undefined);
  assert.equal(sentMsgStore.getByZaloMsgId('main-2'), undefined);
  assert.equal(sentMsgStore.getByZaloMsgId('alias-2'), undefined);
  assert.equal(sentMsgStore.getByZaloMsgId('new-id'), 6000);
});
