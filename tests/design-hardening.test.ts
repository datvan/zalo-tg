import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
const root = mkdtempSync(path.join(tmpdir(), 'zalo-design-'));
process.env.DATA_DIR = root;
process.env.SOCIAL_VIDEO_QUEUE_DIR = path.join(root, 'queue');
process.env.TG_TOKEN = 'test-token';
process.env.TG_GROUP_ID = '-1001';
process.env.SOCIAL_VIDEO_DEDUP_ENABLED = 'false';
process.env.SOCIAL_JOB_TIMEOUT_MS = '30';
const queue = await import('../src/utils/durableSocialVideoQueue.js');
const { canonicalSocialVideoKey, extractSocialVideoUrls } = await import('../src/utils/socialVideoUrl.js');
const { readJson, writeJson } = await import('../src/utils/atomicJson.js');
const { runWithJobSignal, assertJobActive, spawn } = await import('../src/utils/jobContext.js');
const health = await import('../src/health.js');
const input = { source: 'zalo' as const, target: 'telegram' as const, sourceMessageId: 'fixture', topicId: 1, text: '', url: 'https://fb.watch/test', zaloId: 'fixture', threadType: 1, mirrorSource: true };
test.after(() => rmSync(root, { recursive: true, force: true }));
test('Facebook watch IDs remain distinct and extract without slash', () => {
  assert.notEqual(canonicalSocialVideoKey('https://facebook.com/watch?v=123'), canonicalSocialVideoKey('https://facebook.com/watch?v=456'));
  assert.deepEqual(extractSocialVideoUrls('https://facebook.com/watch?v=123'), ['https://facebook.com/watch?v=123']);
});
test('terminal jobs resist late failure and bounded retry preserves receipts', () => {
  const job = queue.createDurableSocialVideoJob(input);
  queue.beginSocialVideoJob(job.id);
  queue.setSocialVideoJobPartCounts(job.id, 1, 1);
  queue.markSocialVideoJobPartDone(job.id, 0, 'tg', {});
  assert.equal(queue.completeSocialVideoJob(job.id)?.status, 'running');
  queue.markSocialVideoJobSourcePartDone(job.id, 0, 'zalo', {});
  assert.equal(queue.completeSocialVideoJob(job.id)?.status, 'done');
  assert.equal(queue.failSocialVideoJob(job.id, 'late')?.status, 'done');
  assert.equal(queue.retryFailedSocialVideoJob(job.id, 1, 'operator')?.status, 'done');
  const failed = queue.createDurableSocialVideoJob({ ...input, sourceMessageId: 'failed' });
  queue.markSocialVideoJobPartDone(failed.id, 0, 'keep', {});
  for (let i = 0; i < failed.maxAttempts; i++) { queue.beginSocialVideoJob(failed.id); queue.failSocialVideoJob(failed.id, 'offline'); }
  assert.equal(queue.getSocialVideoJob(failed.id)?.status, 'failed');
  const retried = queue.retryFailedSocialVideoJob(failed.id, 1, 'login restored');
  assert.equal(retried?.sentParts?.['0']?.clientId, 'keep');
  assert.equal(retried?.retryHistory?.length, 1);
  assert.throws(() => queue.retryFailedSocialVideoJob(failed.id, 99, 'bad'), /1..5/);
});
test('import and health patches do not touch runtime files before explicit start', () => {
  health.markHealth({ status: 'ok' });
  assert.equal(existsSync(health.healthPath), false);
  const stop = health.startHealth();
  assert.equal(JSON.parse(readFileSync(health.healthPath, 'utf8')).pid, process.pid);
  stop();
  const before = readFileSync(health.healthPath, 'utf8');
  health.markHealth({ status: 'error' });
  assert.equal(readFileSync(health.healthPath, 'utf8'), before);
});
test('poll heartbeat is persisted without changing Telegram update or traffic timestamps', () => {
  const instance = health.createHealth(path.join(root, 'poll-heartbeat'));
  const updateAt = '2026-11-18T12:00:00.000Z';
  const pollAt = '2026-11-18T12:01:00.000Z';
  const stop = instance.startHealth();
  try {
    instance.markHealth({ lastTelegramUpdateAt: updateAt });
    instance.markHealth({ lastTelegramPollAt: pollAt });
    const saved = instance.readHealthFile()!;
    assert.equal(saved.lastTelegramPollAt, pollAt);
    assert.equal(saved.lastTelegramUpdateAt, updateAt);
    assert.equal(saved.lastTrafficAt, updateAt);
  } finally { stop(); }
});
test('corrupt JSON fails closed and remains intact; atomic replacement roundtrips', () => {
  const file = path.join(root, 'atomic.json');
  assert.deepEqual(readJson(file, () => ({})), {});
  writeJson(file, { ok: true }); assert.deepEqual(readJson(file, () => ({})), { ok: true });
  writeFileSync(file, '{broken');
  assert.throws(() => readJson(file, () => ({})), /original preserved/);
  assert.equal(readFileSync(file, 'utf8'), '{broken');
});
test('aborted attempt blocks next side effect and kills supported child', async () => {
  const controller = new AbortController();
  await runWithJobSignal(controller.signal, async () => {
    const child = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
    const closed = new Promise(resolve => { child.on('error', () => {}); child.on('close', resolve); });
    controller.abort(new Error('deadline'));
    assert.throws(assertJobActive, /deadline/);
    await closed;
  });
});
test('shared worker retry sends only missing destination in both directions', async () => {
  const { createSocialVideoWorker } = await import('../src/utils/socialVideoWorker.js');
  const file = path.join(root, 'part.mp4'); writeFileSync(file, 'video fixture');
  for (const source of ['zalo', 'telegram'] as const) {
    let tgSends = 0, zaloSends = 0, failZalo = true;
    const api = { sendMessage: async () => ({ message: { msgId: 'ack-fixture' } }),
      uploadAttachment: async () => [{ fileUrl: 'https://cdn.fixture/video', thumbUrl: 'https://cdn.fixture/thumb' }],
      __zaloTgSendVideoWithClientId: async () => { zaloSends++; if (failZalo) throw new Error('offline'); return { msgId: 'fixture-zalo' }; } };
    const worker = createSocialVideoWorker({
      downloadSocialVideo: async () => ({ paths: [file], meta: { platform: 'Fixture' }, requireAudio: false }),
      prepareTelegramVideoPaths: async () => [file], prepareZaloVideoPaths: async () => [file],
      getVideoInfo: async () => ({ durationMs: 1000, width: 720, height: 1280 }),
      createSocialVideoThumbnail: async () => file, cleanTemp: async () => {}, sleep: async () => {},
      telegram: { sendVideo: async () => { tgSends++; return { message_id: 123 }; } } as any,
    });
    let job = queue.createDurableSocialVideoJob({ ...input, source, target: source === 'zalo' ? 'telegram' : 'zalo', sourceMessageId: source });
    job = queue.beginSocialVideoJob(job.id)!;
    await assert.rejects(() => worker(api as any, job), /offline/);
    assert.equal(tgSends, 1);
    queue.failSocialVideoJob(job.id, 'offline'); failZalo = false;
    job = queue.beginSocialVideoJob(job.id)!;
    await worker(api as any, job);
    assert.equal(tgSends, 1); assert.equal(zaloSends, 4);
    assert.equal(queue.completeSocialVideoJob(job.id)?.status, 'done');
  }
  const { clearSelfVideoMarkers } = await import('../src/utils/selfVideoCaption.js'); clearSelfVideoMarkers();
});

test('health instances write only their own directory', () => {
  const a = health.createHealth(path.join(root, 'a')), b = health.createHealth(path.join(root, 'b'));
  const stopA = a.startHealth(), stopB = b.startHealth();
  a.markHealth({ currentJob: 'a' }); b.markHealth({ currentJob: 'b' });
  assert.equal(a.readHealthFile()?.currentJob, 'a'); assert.equal(b.readHealthFile()?.currentJob, 'b');
  stopA(); stopB();
});

test('Facebook observation separates authenticated, checkpoint, logged-out and unknown', async () => {
  const { classifyFacebookSession } = await import('../src/utils/facebookBrowserSession.js');
  const base = { url: 'https://facebook.com/', hasLoginForm: false, hasLoginCookies: true, hasAuthenticatedUi: true };
  assert.equal(classifyFacebookSession(base), 'authenticated');
  assert.equal(classifyFacebookSession({ ...base, url: 'https://facebook.com/checkpoint' }), 'checkpoint');
  assert.equal(classifyFacebookSession({ ...base, hasLoginCookies: false }), 'logged-out');
  assert.equal(classifyFacebookSession({ ...base, hasAuthenticatedUi: false }), 'unknown');
});

test('terminal JSON roundtrips shared Go fixture', async () => {
  const { serializeTerminalEnvelope } = await import('../src/utils/terminalContract.js');
  const fixture = readFileSync(new URL('./fixtures/terminal-envelope.json', import.meta.url), 'utf8');
  assert.equal(serializeTerminalEnvelope(JSON.parse(fixture)), fixture.replace(/\r\n/g, '\n'));
});

test('quiet traffic is suspicious; disconnected transport is confirmed', async () => {
  const { recoveryDecision } = await import('../src/utils/recoveryPolicy.js');
  const now = Date.now();
  const result = recoveryDecision({ startedAt: new Date(now - 86400000).toISOString(), lastTrafficAt: new Date(now - 86400000).toISOString() }, now, { activeStartHour: 0, activeEndHour: 24 });
  assert.equal(result?.confirmed, false);
  assert.equal(recoveryDecision({ zaloConnectionState: 'disconnected' }, now)?.confirmed, true);
});

test('queue retains slot until timed-out SDK work settles', async () => {
  const { enqueueSocialVideo } = await import('../src/utils/socialVideo.js');
  let finish!: () => void, secondStarted = false;
  const gate = new Promise<void>(resolve => { finish = resolve; });
  const first = enqueueSocialVideo('fixture', 'uncancellable', async () => { await gate; });
  const rejected = assert.rejects(first, /timeout/);
  const second = enqueueSocialVideo('fixture', 'next', async () => { secondStarted = true; });
  await new Promise(resolve => setTimeout(resolve, 60));
  assert.equal(secondStarted, false);
  finish(); await rejected; await second; assert.equal(secondStarted, true);
});
test('retired attempt cannot overwrite newer receipt', async () => {
  const job = queue.createDurableSocialVideoJob({ ...input, sourceMessageId: 'generation' });
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const old = runWithJobSignal(new AbortController().signal, async () => {
    queue.beginSocialVideoJob(job.id); await gate;
    assert.throws(() => queue.markSocialVideoJobPartDone(job.id, 0, 'stale', {}), /Retired job attempt/);
  });
  queue.beginSocialVideoJob(job.id); release(); await old;
  assert.equal(queue.getSocialVideoJob(job.id)?.sentParts, undefined);
});
