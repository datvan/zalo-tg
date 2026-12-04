import test from 'node:test';
import assert from 'node:assert/strict';

process.env.TG_TOKEN = 'test-token';
process.env.TG_GROUP_ID = '-1001';
process.env.ADMIN_USER_IDS = '42';
process.env.ZALO_SOCIAL_VIDEO_REPOST_GROUP_IDS = '123';
const { createAdminSocialVideoRetry } = await import('../src/telegram/handler.js');

function setup(overrides: Record<string, unknown> = {}) {
  const job = { id: 'safe-id', source: 'zalo', target: 'telegram', mirrorSource: true, status: 'failed', operatorHold: false, zaloId: '123', threadType: 1, ...overrides };
  const calls: unknown[][] = [];
  const replies: string[] = [];
  const ctx = { from: { id: 42 }, chat: { id: -1001 }, reply: async (message: string) => { replies.push(message); } };
  const queue = {
    get: (id: string) => { calls.push(['get', id]); return job; },
    retry: (id: string, count: number, reason: string) => { calls.push(['retry', id, count, reason]); return { ...job, status: 'pending' }; },
  };
  const handler = {
    canEnqueue: (value: unknown) => { calls.push(['canEnqueue', value]); return { accepted: true }; },
    enqueue: (value: unknown) => { calls.push(['enqueue', value]); return { accepted: true }; },
  };
  const command = (getHandler = () => handler) => createAdminSocialVideoRetry(getHandler as any, queue as any);
  return { job, calls, replies, ctx: ctx as any, queue, handler, command };
}

test('admin retry rejects unauthorized before reading job', async () => {
  const f = setup();
  f.ctx.from.id = 9;
  await f.command()(f.ctx, 'safe-id');
  assert.deepEqual(f.calls, []);
});

test('rejects invalid IDs before reading the queue', async () => {
  const f = setup();
  for (const id of ['', '../bad', 'a'.repeat(201)]) await f.command()(f.ctx, id);
  assert.deepEqual(f.calls, []);
  assert.equal(f.replies.length, 3);
  assert.ok(f.replies.every(message => message.includes('ID không hợp lệ')));
});

test('rejects when Zalo is not connected', async () => {
  const f = setup();
  await f.command(() => null as any)(f.ctx, 'safe-id');
  assert.match(f.replies[0], /chưa kết nối/);
  assert.deepEqual(f.calls, [['get', 'safe-id']]);
});

test('rejects held jobs and wrong status or direction', async () => {
  for (const change of [{ operatorHold: true }, { status: 'pending' }, { source: 'telegram' }, { target: 'zalo' }, { mirrorSource: false }]) {
    const f = setup(change);
    await f.command()(f.ctx, 'safe-id');
    assert.match(f.replies[0], /không đủ điều kiện/);
    assert.deepEqual(f.calls, [['get', 'safe-id']]);
  }
});

test('rejects concurrent duplicate while admission is in progress', async () => {
  const f = setup();
  const command = f.command();
  let duplicate: Promise<void> | undefined;
  f.handler.canEnqueue = value => {
    f.calls.push(['canEnqueue', value]);
    duplicate = command(f.ctx, 'safe-id');
    return { accepted: true };
  };
  await command(f.ctx, 'safe-id');
  await duplicate;
  assert.ok(f.replies.some(message => message.includes('đang được xử lý')));
  assert.equal(f.calls.filter(([name]) => name === 'get').length, 1);
  assert.equal(f.calls.filter(([name]) => name === 'retry').length, 1);
  assert.equal(f.calls.filter(([name]) => name === 'enqueue').length, 1);
});

test('admission rejection leaves job unchanged', async () => {
  const f = setup();
  f.handler.canEnqueue = value => { f.calls.push(['canEnqueue', value]); return { accepted: false, reason: 'busy' } as any; };
  await f.command()(f.ctx, 'safe-id');
  assert.match(f.replies[0], /busy/);
  assert.deepEqual(f.calls, [['get', 'safe-id'], ['canEnqueue', f.job]]);
});

test('enqueue rejection reports pending after transition', async () => {
  const f = setup();
  f.handler.enqueue = value => { f.calls.push(['enqueue', value]); return { accepted: false, reason: 'busy' } as any; };
  await f.command()(f.ctx, 'safe-id');
  assert.match(f.replies[0], /pending.*busy/);
  assert.deepEqual(f.calls, [
    ['get', 'safe-id'],
    ['canEnqueue', f.job],
    ['retry', 'safe-id', 1, 'Telegram admin 42 requested retry'],
    ['enqueue', { ...f.job, status: 'pending' }],
  ]);
});

test('valid admission transitions once then enqueues pending job once', async () => {
  const f = setup();
  await f.command()(f.ctx, 'safe-id');
  const pending = { ...f.job, status: 'pending' };
  assert.deepEqual(f.calls, [
    ['get', 'safe-id'],
    ['canEnqueue', f.job],
    ['retry', 'safe-id', 1, 'Telegram admin 42 requested retry'],
    ['enqueue', pending],
  ]);
  assert.match(f.replies[0], /chưa xác nhận gửi/);
});
