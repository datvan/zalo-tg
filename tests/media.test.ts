import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { readdir } from 'node:fs/promises';
import { createServer } from 'node:http';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001';
process.env.DATA_DIR ||= path.join(os.tmpdir(), `zalo-tg-media-test-${process.pid}`);

const {
  cleanTemp,
  detectMediaType,
  downloadToTemp,
  downloadToTempFromCandidates,
  sanitizeFileName,
  telegramMediaBatches,
} = await import('../src/utils/media.js');

test('sanitizeFileName keeps Unicode while replacing unsafe characters', () => {
  assert.equal(sanitizeFileName('Hồ sơ/2026:"x"?.pdf'), 'Hồ sơ_2026__x__.pdf');
});

test('sanitizeFileName replaces dot-only and blank names with safe values', () => {
  assert.equal(sanitizeFileName('...'), '_');
  assert.equal(sanitizeFileName('   ', 'fallback.bin'), 'fallback.bin');
});

test('sanitizeFileName enforces a bounded filename length', () => {
  assert.equal(sanitizeFileName('a'.repeat(500)).length, 180);
});

test('telegramMediaBatches handles empty, exact and trailing-single batches', () => {
  assert.deepEqual(telegramMediaBatches([]), []);
  assert.deepEqual(telegramMediaBatches([1, 2], 2), [[1, 2]]);
  assert.deepEqual(telegramMediaBatches([1, 2, 3], 2), [[1, 2], [3]]);
});

test('telegramMediaBatches rejects invalid Telegram album sizes', () => {
  assert.throws(() => telegramMediaBatches([1], 1), /integer >= 2/);
  assert.throws(() => telegramMediaBatches([1], 2.5), /integer >= 2/);
});

test('detectMediaType handles case, query strings and unknown extensions', () => {
  assert.equal(detectMediaType('PHOTO.JPG?token=1'), 'image');
  assert.equal(detectMediaType('clip.WebM#x'), 'video');
  assert.equal(detectMediaType('archive.zip'), 'document');
  assert.equal(detectMediaType('https://x/y.png?download=.bin'), 'image');
});

test('downloadToTemp copies file URLs into bridge-owned storage', async () => {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'zalo-tg-file-url-'));
  const src = path.join(dir, 'nguồn.txt');
  await writeFile(src, 'payload', 'utf8');
  const copied = await downloadToTemp(pathToFileURL(src).toString(), '../unsafe?.txt', true);
  assert.equal(await readFile(copied, 'utf8'), 'payload');
  assert.notEqual(copied, src);
  assert.equal(path.basename(copied).includes('/'), false);
  await cleanTemp(copied);
  assert.equal(await readFile(src, 'utf8'), 'payload');
});

test('downloadToTemp explains an unshared Local Bot API file path', async () => {
  const missing = pathToFileURL(path.join(os.tmpdir(), `missing-local-bot-${process.pid}.webm`)).toString();
  await assert.rejects(
    () => downloadToTemp(missing, 'sticker.webm', true),
    /Local Bot API file is not visible.*same absolute path/,
  );
});

test('downloadToTempFromCandidates falls back when the preferred URL is unavailable', async () => {
  const server = createServer((request, response) => {
    if (request.url === '/missing') { response.writeHead(404); response.end(); }
    else response.end('fallback-image');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    const downloaded = await downloadToTempFromCandidates([`${base}/missing`, `${base}/photo`, `${base}/photo`], 'photo.jpg');
    assert.equal(await readFile(downloaded, 'utf8'), 'fallback-image');
    await cleanTemp(downloaded);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});

test('untrusted local file URLs are rejected before reading', async () => {
  await assert.rejects(() => downloadToTemp('file:///private.txt'), /require trusted Telegram/);
  await assert.rejects(() => downloadToTempFromCandidates(['file:///private.txt']), AggregateError);
});

test('cleanTemp is idempotent for missing paths', async () => {
  await cleanTemp(path.join(os.tmpdir(), `missing-${process.pid}-${Date.now()}`));
});

test('downloadToTemp rejects broken response streams and removes partial files', async () => {
  const marker = `broken-stream-${process.pid}.bin`;
  const server = createServer((_request, response) => {
    response.writeHead(200, { 'Content-Length': '100000' });
    response.write('partial');
    setTimeout(() => response.destroy(), 10);
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const address = server.address() as { port: number };
    await assert.rejects(() => downloadToTemp(`http://127.0.0.1:${address.port}/file`, marker));
    const files = await readdir(path.join(os.tmpdir(), 'zalo-tg'));
    assert.deepEqual(files.filter(name => name.endsWith(marker)), []);
  } finally { await new Promise<void>(resolve => server.close(() => resolve())); }
});
