import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { collectGroupHistory, countHistoryLinkOccurrences, reconcileHistoryLinks, validateHistoryAuditRequest } from '../src/utils/historyAudit.js';
import type { DurableSocialVideoJob } from '../src/utils/durableSocialVideoQueue.js';
import { canonicalSocialVideoKey, extractSocialPostUrls } from '../src/utils/socialVideoUrl.js';

const request = { id: 'gap-test', topicId: 35, from: '2026-11-04T00:00:00+07:00', to: '2026-11-04T15:19:35+07:00' };
const message = (id: string, ts = '2026-11-04T08:00:00+07:00', threadId = 'xom') => ({
  threadId, isSelf: true, data: { msgId: id, cliMsgId: `client-${id}`, ts: String(Date.parse(ts)), content: 'https://youtu.be/fixture' },
});

test('counts identical URLs across distinct messages without requiring bot markers or source job IDs', () => {
  const source = message('source');
  source.data.content = 'https://youtu.be/fixture https://youtu.be/fixture';
  const other = message('reply');
  other.isSelf = false;
  const rows = countHistoryLinkOccurrences([source, source, other, message('outside', '2026-11-03T08:00:00+07:00'), message('other-group', undefined, 'other')], request, 'xom');
  assert.deepEqual(rows, [{ url: 'https://youtu.be/fixture', count: 2, messageIds: ['source', 'reply'] }]);
  assert.equal(countHistoryLinkOccurrences([source], request, 'xom')[0].count, 1);
});
function fixture(batches: ReturnType<typeof message>[][]) {
  const listener = new EventEmitter() as any;
  const calls: Array<[number, string | undefined]> = [];
  listener.requestOldMessages = (type: number, cursor: string | undefined) => {
    calls.push([type, cursor]);
    const batch = batches.shift();
    if (batch) queueMicrotask(() => { listener.emit('old_messages', [message('unrelated-dm')], 0); listener.emit('old_messages', batch, 1); });
  };
  return { api: { listener } as any, calls };
}

test('validates explicit timezone, existing topic shape and bounded range', () => {
  assert.deepEqual(validateHistoryAuditRequest(request), request);
  for (const bad of [{ ...request, id: '../escape' }, { ...request, topicId: 0 }, { ...request, from: '2026-11-04T00:00:00' }, { ...request, to: request.from }, { ...request, to: '2026-11-06T00:00:00Z' }]) {
    assert.throws(() => validateHistoryAuditRequest(bad));
  }
});

test('same-link bot video responses pair once per source; self user posts are still sources', () => {
  const first = message('first');
  const second = message('second', '2026-11-04T08:01:00+07:00');
  const response = { ...message('video', '2026-11-04T08:02:00+07:00'), data: { ...message('video').data,
    ts: String(Date.parse('2026-11-04T08:02:00+07:00')), msgType: 'chat.video.msg', content: '📘 Video\n🔗 https://youtu.be/fixture' } };
  const rows = reconcileHistoryLinks([second, response, first], request, 'xom', [], () => undefined);
  assert.equal(rows.length, 2, 'bot response must not become a new source link');
  assert.equal(rows.find(r => r.messageId === 'first')?.responseMessageId, 'video');
  assert.equal(rows.find(r => r.messageId === 'second')?.responseMessageId, null);
});

test('all social posts remain visible, multiple links and unsupported photo posts included', () => {
  assert.notEqual(canonicalSocialVideoKey('https://tiktok.com/@u/photo/4'), canonicalSocialVideoKey('https://tiktok.com/@u/photo/5'));
  assert.deepEqual(extractSocialPostUrls('https://instagram.com/reel/a https://x.com/u/status/2 https://facebook.com/share/p/3 https://tiktok.com/@u/photo/4 https://example.com/x'), [
    'https://instagram.com/reel/a', 'https://x.com/u/status/2', 'https://facebook.com/share/p/3', 'https://tiktok.com/@u/photo/4',
  ]);
});

test('Facebook login preview and source URL identify one social post', () => {
  const source = 'https://www.facebook.com/share/r/19tp3MQwX9/?mibextid=wwXIfr';
  const preview = `https://m.facebook.com/login/?next=${encodeURIComponent(source)}&refsrc=deprecated`;
  assert.deepEqual(extractSocialPostUrls(`${source} ${preview}`), [source]);
  assert.deepEqual(extractSocialPostUrls(preview), [source]);
  assert.equal(canonicalSocialVideoKey(preview), canonicalSocialVideoKey(source));
  const external = 'https://m.facebook.com/login/?next=https%3A%2F%2Fexample.com%2Fvideo';
  assert.equal(canonicalSocialVideoKey(external), 'facebook:login', 'Never unwrap an external login redirect');
});

test('different posts in one Facebook group remain distinct', () => {
  const a = 'https://www.facebook.com/groups/263510030791508/permalink/3074474969694986/';
  const b = 'https://www.facebook.com/groups/263510030791508/permalink/3075427282933088/';
  assert.equal(canonicalSocialVideoKey(a), 'facebook:3074474969694986');
  assert.notEqual(canonicalSocialVideoKey(a), canonicalSocialVideoKey(b));
  assert.deepEqual(extractSocialPostUrls(`${a} ${b}`), [a, b]);
});

test('a marked reply to a later source cannot hide an earlier missing source', () => {
  const first = message('first');
  const second = message('second', '2026-11-04T08:01:00+07:00');
  const response = message('response', '2026-11-04T08:02:00+07:00');
  response.data.content = 'Đã gửi video\n[bridge-video:second]\nhttps://youtu.be/fixture';
  const rows = reconcileHistoryLinks([first, second, response], request, 'xom', [], () => undefined);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].responseMessageId, null);
  assert.equal(rows[1].responseMessageId, null, 'text acknowledgement without video is not delivery proof');
});

test('bot failure link is neither a new source nor successful acknowledgement', () => {
  const failure = message('failure', '2026-11-04T08:01:00+07:00');
  failure.data.content = 'Không tải được video; cần kiểm tra lại:\nhttps://youtu.be/fixture';
  const rows = reconcileHistoryLinks([message('source'), failure], request, 'xom', [], () => undefined);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].responseMessageId, null);
});

test('a video and acknowledgement for one known job cannot cover a second same-link post', () => {
  const first = message('first');
  const second = message('second', '2026-11-04T08:01:00+07:00');
  const ack = message('ack', '2026-11-04T08:03:00+07:00');
  ack.data.content = 'Đã gửi video\n[bridge-video:first]\nhttps://youtu.be/fixture';
  const video = { ...message('video', '2026-11-04T08:02:00+07:00'), data: { ...message('video').data, ts: String(Date.parse('2026-11-04T08:02:00+07:00')), msgType: 'chat.video.msg', content: '📘 Video\n🔗 https://youtu.be/fixture' } };
  const job = { source: 'zalo', sourceMessageId: 'first', zaloId: 'xom', topicId: 35, url: 'https://youtu.be/fixture', acknowledgement: { messageId: 'ack' }, sourceSentParts: { 0: { result: { msgId: 'video' } } } } as unknown as DurableSocialVideoJob;
  const rows = reconcileHistoryLinks([ack, video, first, second], request, 'xom', [job], () => undefined);
  assert.equal(rows.length, 2);
  assert.equal(rows[0].responseMessageId, 'video');
  assert.equal(rows[1].responseMessageId, null);
});

test('an old timestamp in another group cannot stop scanning before the requested group arrives', async () => {
  const f = fixture([[message('other-old', '2026-10-29T04:51:55.299Z', 'other-group')], [message('today')], []]);
  const result = await collectGroupHistory(() => f.api, 'xom', request.from, new AbortController().signal);
  assert.equal(result.pages, 3);
  assert.deepEqual(result.messages.map(m => m.data.msgId), ['today']);
});

test('old messages in the target group do not prove later pages lack newer messages', async () => {
  const f = fixture([[message('old', '2026-10-29T04:51:55.299Z')], [message('today')], []]);
  const result = await collectGroupHistory(() => f.api, 'xom', request.from, new AbortController().signal);
  assert.deepEqual(result.messages.map(m => m.data.msgId), ['old', 'today']);
});

test('requests old messages on the existing listener, follows cursor, filters group and deduplicates', async () => {
  const f = fixture([[message('3'), message('2')], [message('2'), message('1', '2026-11-03T20:00:00+07:00'), message('other', undefined, 'other-group')], []]);
  const result = await collectGroupHistory(() => f.api, 'xom', request.from, new AbortController().signal);
  assert.deepEqual(f.calls, [[1, undefined], [1, '2'], [1, 'other']]);
  assert.deepEqual(result.messages.map(m => m.data.msgId), ['3', '2', '1']);
  assert.equal(result.stop, 'empty-page');
  assert.deepEqual(result.pageStats.map(p => p.targetGroup), [2, 2]);
  assert.equal(result.coverage, 'unverified');
  assert.equal(f.api.listener.listenerCount('old_messages'), 0);
  assert.equal(f.api.listener.listenerCount('closed'), 0);
});

test('stalled and empty pages never claim complete history', async () => {
  for (const batches of [[[message('1')], [message('1')]], [[]]]) {
    const f = fixture(batches);
    const result = await collectGroupHistory(() => f.api, 'xom', request.from, new AbortController().signal);
    assert.ok(['cursor-stalled', 'empty-page'].includes(result.stop));
    assert.equal(result.coverage, 'unverified');
  }
});

test('retained target messages remain bounded across multiple large pages', async () => {
  const f = fixture([Array.from({ length: 1500 }, (_, i) => message(`a-${i}`)), Array.from({ length: 1500 }, (_, i) => message(`b-${i}`))]);
  const result = await collectGroupHistory(() => f.api, 'xom', request.from, new AbortController().signal);
  assert.equal(result.messages.length, 2000);
  assert.equal(result.stop, 'message-limit');
});

test('timeout cleans listeners and prevents late reply reuse on the same connection', async () => {
  const f = fixture([]);
  const result = await collectGroupHistory(() => f.api, 'xom', request.from, new AbortController().signal, { pages: 2, pageTimeoutMs: 5 });
  assert.equal(result.stop, 'timeout');
  assert.equal(f.api.listener.listenerCount('old_messages'), 0);
  await assert.rejects(collectGroupHistory(() => f.api, 'xom', request.from, new AbortController().signal), /timed out/);
});

test('rejects simultaneous audits and cancels without restarting the listener', async () => {
  const f = fixture([]);
  const controller = new AbortController();
  const pending = collectGroupHistory(() => f.api, 'xom', request.from, controller.signal);
  await assert.rejects(collectGroupHistory(() => f.api, 'xom', request.from, new AbortController().signal), /already running/);
  controller.abort();
  assert.equal((await pending).stop, 'cancelled');
  assert.equal(f.calls.length, 1);
  assert.equal(f.api.listener.listenerCount('closed'), 0);
});

test('connection replacement discards an old listener response', async () => {
  const f = fixture([]);
  let current = f.api;
  const pending = collectGroupHistory(() => current, 'xom', request.from, new AbortController().signal);
  current = fixture([]).api;
  f.api.listener.emit('old_messages', [message('old')], 1);
  const result = await pending;
  assert.equal(result.stop, 'connection-changed');
  assert.equal(result.messages.length, 0);
});

test('retains partial results at page limit and ignores unrelated event types', async () => {
  const f = fixture([[message('3')], [message('2')]]);
  const result = await collectGroupHistory(() => f.api, 'xom', request.from, new AbortController().signal, { pages: 1, pageTimeoutMs: 20 });
  assert.equal(result.stop, 'page-limit');
  assert.equal(result.messages.length, 1);
  assert.equal(result.coverage, 'unverified');
});

test('reconciliation binds exact source, group and URL; sentinel and same URL alone are not delivery proof', () => {
  const job = { id: 'job', source: 'zalo', target: 'telegram', sourceMessageId: '10', topicId: 35, zaloId: 'xom', url: 'https://youtu.be/fixture', status: 'done' } as DurableSocialVideoJob;
  const classify = (jobs: DurableSocialVideoJob[], mapping?: number) => reconcileHistoryLinks([message('10')], request, 'xom', jobs, () => mapping)[0].classification;
  assert.equal(classify([]), 'no-evidence');
  assert.equal(classify([], 77), 'source-mapping-only');
  assert.equal(classify([], 0), 'no-evidence');
  assert.equal(classify([job]), 'job-done-unverified');
  assert.equal(classify([{ ...job, sourceMessageId: '0' }]), 'related-url-job');
  assert.equal(classify([{ ...job, zaloId: 'other' }]), 'no-evidence');
  assert.equal(classify([{ ...job, source: 'telegram' }]), 'no-evidence');
  assert.equal(classify([{ ...job, status: 'failed' }]), 'job-failed');
  assert.equal(classify([{ ...job, status: 'failed' }], 77), 'job-failed', 'source link mapping cannot override a failed video job');
  assert.equal(classify([{ ...job, status: 'pending' }]), 'job-pending');
  assert.equal(classify([{ ...job, status: 'skipped' }]), 'job-skipped');
  const receipt = { clientId: '77', sentAt: '2026-11-04T01:00:00Z' };
  assert.equal(classify([{ ...job, telegramPartCount: 2, sentParts: { 0: receipt } }]), 'job-done-unverified');
  assert.equal(classify([{ ...job, telegramPartCount: 2, sentParts: { 0: receipt, 1: receipt } }]), 'video-receipts-recorded');
  assert.equal(reconcileHistoryLinks([message('old', '2026-11-03T16:00:00Z'), message('another', undefined, 'other')], request, 'xom', [], () => undefined).length, 0);
});
