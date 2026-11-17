import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtempSync, mkdirSync, readFileSync, readdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const root = mkdtempSync(path.join(tmpdir(), 'zalo-history-audit-'));
process.env.DATA_DIR = root;
process.env.SOCIAL_VIDEO_QUEUE_DIR = path.join(root, 'social-video-queue');
process.env.TG_TOKEN = 'test-token';
process.env.TG_GROUP_ID = '-1001';
const { createHistoryAuditService } = await import('../src/utils/historyAuditService.js');
const { store } = await import('../src/store.js');
store.set({ topicId: 35, zaloId: 'xom', type: 1, name: 'Fixture group' });
mkdirSync(path.join(root, 'social-video-queue'));
const jobPath = path.join(root, 'social-video-queue', 'retained.json');
const jobBytes = JSON.stringify({ id: 'retained', source: 'zalo', target: 'telegram', topicId: 35, zaloId: 'xom', sourceMessageId: '0', url: 'https://youtu.be/old', status: 'done' });
writeFileSync(jobPath, jobBytes);
const listener = new EventEmitter() as any;
let calls = 0;
let oldOnly = false;
listener.requestOldMessages = () => {
  calls++;
  queueMicrotask(() => listener.emit('old_messages', calls === 1 ? [{ threadId: 'xom', isSelf: true, data: { msgId: '100', cliMsgId: '101', ts: String(Date.parse(oldOnly ? '2026-10-29T04:51:55.299Z' : '2026-11-04T08:00:00+07:00')), content: 'https://youtu.be/missed' } }] : [], 1));
};
const api = { listener } as any;
let connected: typeof api | null = null;
const service = createHistoryAuditService(() => connected);
test.after(() => { service.stop(); rmSync(root, { recursive: true, force: true }); });

test('local request uses current connection, writes report, never changes jobs or forwards messages', async () => {
  const request = { id: 'local-fixture', topicId: 35, from: '2026-11-04T00:00:00+07:00', to: '2026-11-04T15:19:35+07:00' };
  mkdirSync(path.join(root, 'history-audit'), { recursive: true });
  writeFileSync(path.join(root, 'history-audit/request.json'), JSON.stringify(request));
  const reportPath = path.join(root, 'history-audit/local-fixture.json');
  await delay(1100);
  assert.equal(existsSync(reportPath), false, 'local request waits until the bot has a connected API');
  assert.equal(calls, 0);
  connected = api;
  let report: any;
  for (let i = 0; i < 50; i++) {
    if (existsSync(reportPath)) { report = JSON.parse(readFileSync(reportPath, 'utf8')); if (report.status === 'finished') break; }
    await delay(50);
  }
  assert.equal(report?.status, 'finished');
  assert.equal(report.counts['no-evidence'], 1);
  assert.equal(report.coverage, 'unverified');
  assert.equal(report.targetMessages, 1);
  assert.equal(report.messagesInRange, 1);
  assert.equal(report.rows[0].messageId, '100');
  assert.equal(readFileSync(jobPath, 'utf8'), jobBytes);
  assert.deepEqual(readdirSync(path.join(root, 'social-video-queue')), ['retained.json']);
  assert.equal(listener.listenerCount('message'), 0);
  const previous = calls;
  await service.run(request);
  assert.equal(calls, previous, 'completed request must not read/replay again');
  await assert.rejects(service.run({ ...request, id: 'wrong-topic', topicId: 999 }), /existing Zalo group/);
  calls = 0; oldOnly = true;
  const insufficient = await service.run({ ...request, id: 'old-only' });
  assert.equal(insufficient.status, 'insufficient-history');
  assert.equal(insufficient.targetMessages, 1);
  assert.equal(insufficient.messagesInRange, 0);
  assert.deepEqual(insufficient.counts, {});
  assert.equal(calls, 2, 'old page must not prevent requesting the next page');
  assert.equal(readFileSync(jobPath, 'utf8'), jobBytes);
});

test('authorized backfill creates one stable mirrored job and does not duplicate it on a second scan', async () => {
  // Production IDs are numeric; use a numeric fixture with the same topic for policy validation.
  store.set({ topicId: 36, zaloId: '123456', type: 1, name: 'Backfill fixture' });
  process.env.ZALO_SOCIAL_VIDEO_REPOST_GROUP_IDS = '123456';
  const other = new EventEmitter() as any;
  let page = 0;
  other.requestOldMessages = () => queueMicrotask(() => other.emit('old_messages', ++page % 2 ? [{ threadId: '123456', isSelf: false,
    data: { msgId: '200', cliMsgId: '201', ts: String(Date.parse('2026-11-04T08:00:00+07:00')), content: 'https://youtu.be/backfill' } }] : [], 1));
  const queued: string[] = [];
  const backfillApi = { listener: other } as any;
  const backfill = createHistoryAuditService(() => backfillApi, job => { queued.push(job.id); });
  try {
    const input = { id: 'backfill-fixture', topicId: 36, from: '2026-11-04T00:00:00+07:00', to: '2026-11-04T15:19:35+07:00', backfill: true };
    const first = await backfill.run(input);
    assert.equal(first.actions?.[0].action, 'queued');
    const files = readdirSync(path.join(root, 'social-video-queue'));
    const created = JSON.parse(readFileSync(path.join(root, 'social-video-queue', `${queued[0]}.json`), 'utf8'));
    assert.equal(created.mirrorSource, true);
    await backfill.run({ ...input, id: 'backfill-again' });
    assert.deepEqual(readdirSync(path.join(root, 'social-video-queue')), files);
    assert.equal(queued[0], queued[1]);
    assert.equal(readFileSync(jobPath, 'utf8'), jobBytes);
    const queue = await import('../src/utils/durableSocialVideoQueue.js');
    queue.beginSocialVideoJob(created.id);
    queue.setSocialVideoJobPartCounts(created.id, 1, 1);
    queue.markSocialVideoJobPartDone(created.id, 0, '777', {});
    queue.markSocialVideoJobSourcePartDone(created.id, 0, '888', { msgId: '889' });
    queue.completeSocialVideoJob(created.id);
    let acknowledgements = 0;
    backfillApi.sendMessage = async () => { acknowledgements++; return { message: { msgId: '990' } }; };
    const repair = await backfill.run({ ...input, id: 'backfill-repair' });
    assert.equal(repair.actions?.[0].action, 'already-delivered');
    assert.equal(acknowledgements, 0);
    assert.equal(queued.length, 2, 'completed videos never enqueue again');
    assert.equal(queue.getSocialVideoJob(created.id)?.sentParts?.['0'].clientId, '777');
    assert.equal(queue.getSocialVideoJob(created.id)?.sourceSentParts?.['0'].clientId, '888');
    await backfill.run({ ...input, id: 'backfill-repair-again' });
    assert.equal(acknowledgements, 0, 'completed job needs no separate acknowledgement');
  } finally { backfill.stop(); }
});

test('legacy successful same-URL job with sentinel source ID blocks video replay', async () => {
  const queue = await import('../src/utils/durableSocialVideoQueue.js');
  const legacy = queue.createDurableSocialVideoJob({ source: 'zalo', target: 'telegram', sourceMessageId: '0', topicId: 36,
    zaloId: '123456', threadType: 1, text: '', url: 'https://youtu.be/legacy', mirrorSource: true });
  queue.beginSocialVideoJob(legacy.id);
  queue.setSocialVideoJobPartCounts(legacy.id, 1, 1);
  queue.markSocialVideoJobPartDone(legacy.id, 0, '777', {});
  queue.markSocialVideoJobSourcePartDone(legacy.id, 0, '888', { msgId: '889' });
  queue.completeSocialVideoJob(legacy.id);
  const before = readFileSync(path.join(root, 'social-video-queue', `${legacy.id}.json`), 'utf8');
  const history = new EventEmitter() as any;
  let page = 0;
  history.requestOldMessages = () => queueMicrotask(() => history.emit('old_messages', ++page === 1 ? [{ threadId: '123456', isSelf: true,
    data: { msgId: 'legacy-real-source', cliMsgId: 'client-source', ts: String(Date.parse('2026-11-04T08:00:00+07:00')), content: 'https://youtu.be/legacy' } }] : [], 1));
  const historyApi = { listener: history } as any;
  const queued: string[] = [];
  const svc = createHistoryAuditService(() => historyApi, job => { queued.push(job.id); });
  try {
    const report = await svc.run({ id: 'legacy-proof', topicId: 36, from: '2026-11-04T00:00:00+07:00', to: '2026-11-04T15:19:35+07:00', backfill: true });
    assert.equal(report.actions?.[0].action, 'related-delivery-review');
    assert.deepEqual(queued, []);
    assert.equal(readFileSync(path.join(root, 'social-video-queue', `${legacy.id}.json`), 'utf8'), before);
  } finally { svc.stop(); }
});

test('repeated text links do not prove repost success and queue only one mirrored job', async () => {
  const listener = new EventEmitter() as any;
  let page = 0;
  listener.requestOldMessages = () => queueMicrotask(() => listener.emit('old_messages', ++page === 1 ? ['source', 'unmarked-reply'].map(id => ({
    threadId: '123456', isSelf: false, data: { msgId: id, cliMsgId: id, ts: String(Date.parse('2026-11-04T08:00:00+07:00')), content: 'https://youtu.be/twice' },
  })) : [], 1));
  const api = { listener } as any;
  let queued = 0;
  const svc = createHistoryAuditService(() => api, () => { queued++; });
  try {
    const report = await svc.run({ id: 'literal-twice', topicId: 36, from: '2026-11-04T00:00:00+07:00', to: '2026-11-04T15:19:35+07:00', backfill: true });
    assert.equal(queued, 1);
    assert.equal(report.linkOccurrences?.[0].count, 2);
    assert.deepEqual(report.actions?.map(action => action.action), ['queued', 'duplicate-source-link']);
  } finally { svc.stop(); }
});

test('failure text and legacy acknowledgement cannot block backfill; matching native video can', async () => {
  for (const reply of ['failure', 'ack', 'matching-video', 'wrong-video', 'video-no-link']) {
    const url = `https://youtu.be/${reply}`;
    const history = new EventEmitter() as any;
    let page = 0;
    const source = { threadId: '123456', isSelf: false, data: { msgId: `source-${reply}`, cliMsgId: `source-${reply}`,
      ts: String(Date.parse('2026-11-04T08:00:00+07:00')), content: url } };
    const response = { threadId: '123456', isSelf: true, data: { msgId: `reply-${reply}`, cliMsgId: `reply-${reply}`,
      ts: String(Date.parse('2026-11-04T08:01:00+07:00')), msgType: reply.includes('video') ? 'chat.video.msg' : 'webchat',
      content: reply === 'failure' ? `Không tải được video; cần kiểm tra lại:\n${url}`
        : reply === 'ack' ? `Đã gửi video\n[bridge-video:source-${reply}]\n${url}`
        : reply === 'wrong-video' ? 'https://youtu.be/another-video' : reply === 'video-no-link' ? 'Video' : url } };
    history.requestOldMessages = () => queueMicrotask(() => history.emit('old_messages', ++page === 1 ? [source, response] : [], 1));
    const queued: string[] = [];
    const api = { listener: history } as any;
    const svc = createHistoryAuditService(() => api, job => queued.push(job.id));
    try {
      const report = await svc.run({ id: `reply-proof-${reply}`, topicId: 36, from: '2026-11-04T00:00:00+07:00', to: '2026-11-04T15:19:35+07:00', backfill: true });
      assert.equal(queued.length, reply === 'matching-video' ? 0 : 1, reply);
      assert.equal(report.rows?.find(row => row.url === url)?.responseMessageId, reply === 'matching-video' ? `reply-${reply}` : null);
    } finally { svc.stop(); }
  }
});

test('a matching video for a later same-link source blocks a duplicate URL backfill', async () => {
  const history = new EventEmitter() as any;
  let page = 0;
  const messages = ['901', '902', '903'].map((id, index) => ({ threadId: '123456', isSelf: index === 2,
    data: { msgId: id, cliMsgId: id, ts: String(Date.parse('2026-11-04T08:00:00+07:00') + index * 1000),
      msgType: index === 2 ? 'chat.video.msg' : 'webchat', content: 'https://youtu.be/later-repost',
      ...(index === 2 ? { quote: { globalMsgId: '902' } } : {}) } }));
  history.requestOldMessages = () => queueMicrotask(() => history.emit('old_messages', ++page === 1 ? messages : [], 1));
  const api = { listener: history } as any;
  let queued = 0;
  const svc = createHistoryAuditService(() => api, () => queued++);
  try {
    await svc.run({ id: 'later-source-repost', topicId: 36, from: '2026-11-04T00:00:00+07:00', to: '2026-11-04T15:19:35+07:00', backfill: true });
    assert.equal(queued, 0);
  } finally { svc.stop(); }
});

test('backfill picks original alias and retains partial receipts', async () => {
  const queue = await import('../src/utils/durableSocialVideoQueue.js');
  const url = 'https://www.facebook.com/reel/1234567890123456/';
  const original = queue.createDurableSocialVideoJob({ source: 'zalo', target: 'telegram', sourceMessageId: '99001', topicId: 36,
    zaloId: '123456', threadType: 1, text: url, url, mirrorSource: true });
  const alias = { ...original, id: 'aaa-login-alias', url: `https://m.facebook.com/login/?next=${encodeURIComponent(url)}` };
  writeFileSync(path.join(root, 'social-video-queue', `${alias.id}.json`), JSON.stringify(alias));
  const history = new EventEmitter() as any;
  let page = 0;
  history.requestOldMessages = () => queueMicrotask(() => history.emit('old_messages', ++page % 2 ? [{ threadId: '123456', isSelf: false,
    data: { msgId: '99001', cliMsgId: '99001', ts: String(Date.parse('2026-11-04T08:00:00+07:00')), content: url } }] : [], 1));
  const queued: string[] = [];
  const api = { listener: history } as any;
  const svc = createHistoryAuditService(() => api, job => queued.push(job.id));
  const input = { id: 'alias-original', topicId: 36, from: '2026-11-04T00:00:00+07:00', to: '2026-11-04T15:19:35+07:00', backfill: true };
  try {
    const first = await svc.run(input);
    assert.deepEqual(queued, [original.id], JSON.stringify(first));
    queue.beginSocialVideoJob(original.id);
    queue.setSocialVideoJobPartCounts(original.id, 1, 1);
    queue.markSocialVideoJobPartDone(original.id, 0, 'already-sent', {});
    queue.failSocialVideoJob(original.id, new Error('missing source send'));
    await svc.run({ ...input, id: 'alias-partial' });
    assert.equal(queued[1], original.id);
    assert.equal(queue.getSocialVideoJob(original.id)?.sentParts?.['0'].clientId, 'already-sent');
    queue.beginSocialVideoJob(alias.id);
    queue.setSocialVideoJobPartCounts(alias.id, 1, 1);
    queue.markSocialVideoJobSourcePartDone(alias.id, 0, 'other-send', {});
    queue.failSocialVideoJob(alias.id, new Error('conflicting progress'));
    const conflict = await svc.run({ ...input, id: 'alias-conflict' });
    assert.equal(conflict.actions?.[0].action, 'conflicting-delivery-review');
    assert.equal(queued.length, 2);
  } finally { svc.stop(); }
});
