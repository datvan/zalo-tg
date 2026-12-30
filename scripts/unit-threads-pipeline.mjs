import assert from 'node:assert/strict';
import { test } from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'threads-pipeline-'));
process.env.TMP = dir;
process.env.DATA_DIR = path.join(dir, 'data');
process.env.SOCIAL_VIDEO_ALLOW_SILENT_KEYS = '';
const fixture = path.join(dir, 'fixture.mp4');
fs.copyFileSync(fileURLToPath(new URL('../tests/fixtures/media/silent-hevc.mp4', import.meta.url)), fixture);
const fake = path.join(dir, 'ytdlp.mjs');
fs.writeFileSync(fake, `import fs from 'node:fs'; const p=process.argv[process.argv.indexOf('-o')+1].replace('%(ext)s','mp4'); fs.copyFileSync(${JSON.stringify(fixture)},p); fs.writeFileSync(p.replace(/mp4$/, 'info.json'), JSON.stringify({title:'fixture'}));`);
process.env.YTDLP_BIN = process.execPath;
process.env.YTDLP_ARGS_PREFIX = fake;
const { downloadSocialVideo } = await import('../src/utils/socialVideo.ts');
const { encodeH265, probeMedia } = await import('../src/utils/media.ts');
const probe = await probeMedia(fixture);
assert.equal(probe.video.codec, 'hevc');
assert.equal(probe.audio, undefined);
assert.equal((await encodeH265(fixture, { purpose: 'social', probe })).kind, 'passthrough');
const initial = 'https://www.threads.com/share/BACt2nkoae';
const canonical = 'https://www.threads.com/@creator/post/Dbt7f55kwAc';
const video = 'https://fixture.invalid/target.mp4';
const originalLaunch = puppeteer.launch;
const originalFetch = globalThis.fetch;
let state;
puppeteer.launch = async () => ({ newPage: async () => ({
  setUserAgent: async () => {}, setViewport: async () => {}, on() {},
  goto: async url => { assert.equal(url, initial); if (state.failBrowser) throw new Error('fixture browser failed'); },
  url: () => state.finalUrl ?? canonical,
  evaluate: async fn => fn.toString().includes('application/json') ? [JSON.stringify(state.metadata)] : [{ src: video, top: 20, left: 0, width: 240, height: 430, viewportHeight: 844 }],
}), close: async () => {} });
globalThis.fetch = async url => {
  if (String(url) === video) {
    if (state.partial) return new Response(new ReadableStream({ start(controller) { controller.enqueue(new Uint8Array([1, 2, 3])); setTimeout(() => controller.error(new Error('fixture stream failed')), 20); } }));
    return new Response(fs.readFileSync(fixture));
  }
  if (String(url).startsWith('https://snapsave.vn/')) { state.snap++; return new Response('no token'); }
  throw new Error(`unexpected fetch ${url}`);
};
const media = audio => ({ pk: '123', id: '123_1', code: 'Dbt7f55kwAc', media_type: 2, has_audio: audio, video_versions: [{ url: video }] });
for (const [label, metadata, allowed] of [
  ['false', { post: media(false) }, true],
  ['true', { post: media(true) }, false],
  ['unknown', { post: media(undefined) }, false],
  ['neighbor', { post: { ...media(false), code: 'neighbor' } }, false],
  ['quote', { post: { ...media(true), video_versions: [], quoted_post: media(false) } }, false],
  ['silent carousel', { post: { code: 'Dbt7f55kwAc', media_type: 8, carousel_media: [{ ...media(false), code: 'child' }] } }, true],
  ['silent quoted attachment', { post: { code: 'Dbt7f55kwAc', media_type: 19, text_post_app_info: { share_info: { quoted_attachment_post: { ...media(false), code: 'child' } } } } }, true],
  ['silent inline media', { post: { code: 'Dbt7f55kwAc', media_type: 19, text_post_app_info: { linked_inline_media: { ...media(false), code: 'child' } } } }, true],
  ['audible carousel', { post: { code: 'Dbt7f55kwAc', media_type: 8, carousel_media: [{ ...media(true), code: 'child' }] } }, false],
  ['related post', { post: { code: 'Dbt7f55kwAc', media_type: 8, relatedPosts: [{ ...media(false), code: 'child' }] } }, false],
  ['type 19 quote', { post: { code: 'Dbt7f55kwAc', media_type: 19, quoted_post: { ...media(false), code: 'child' } } }, false],
  ['conflicting children', { post: { code: 'Dbt7f55kwAc', media_type: 8, carousel_media: [{ ...media(false), code: 'child' }, { ...media(true), code: 'child2' }] } }, false],
  ['unknown child audio', { post: { code: 'Dbt7f55kwAc', media_type: 8, carousel_media: [{ ...media(undefined), code: 'child' }] } }, false],
  ['wrong-domain', { post: media(false) }, false],
]) {
  test(label, async () => {
    state = { metadata, snap: 0, finalUrl: label === 'wrong-domain' ? 'https://evil.example/@creator/post/Dbt7f55kwAc' : canonical };
    if (allowed) {
      const result = await downloadSocialVideo(initial, true);
      assert.equal(result.requireAudio, false);
      assert.equal(result.paths.length, 1);
      assert.deepEqual(fs.readFileSync(result.paths[0]), fs.readFileSync(fixture));
      for (const p of result.paths) fs.rmSync(p, { force: true });
    } else {
      await assert.rejects(downloadSocialVideo(initial, true), /refusing silent upload/);
      assert.equal(state.snap, 1);
    }
  });
}
test('browser failure reaches SnapSave and cleans partial files', async () => {
  state = { partial: true, metadata: { post: media(false) }, snap: 0 };
  await assert.rejects(downloadSocialVideo(initial, true), /refusing silent upload/);
  assert.equal(state.snap, 1);
  assert.deepEqual(fs.readdirSync(dir).filter(name => name.startsWith('social_')), []);
});
process.on('exit', () => { puppeteer.launch = originalLaunch; globalThis.fetch = originalFetch; fs.rmSync(dir, { recursive: true, force: true }); });
