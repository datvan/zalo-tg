import assert from 'node:assert/strict';
import { extractDashStreams, resolveFacebookVideoId, captureTargetFingerprint, computeFrameHash, downloadFacebookViaBrowser, FRAME_HASH_MAX_DISTANCE } from '../src/utils/facebookBrowserFallback.ts';

const postUrl = 'https://www.facebook.com/story.php?story_fbid=122189620364643476&id=61569304280047';
const postHtml = `<script type="application/json">${JSON.stringify({
  neighbor: { post_id: '999999999999999', attachments: [{ media: { __typename: 'Video', id: '888888888888888' } }] },
  story: { post_id: '122189620364643476', attachments: [{ styles: { attachment: { media: { __typename: 'Video', id: '2340929283411336' } } } }] },
})}</script>`;
assert.equal(resolveFacebookVideoId(postUrl, postHtml), '2340929283411336', 'Post IDs are not video IDs; resolve only matching post attachments');
assert.equal(resolveFacebookVideoId(postUrl, ''), undefined, 'Never use story_fbid as a video ID');
assert.equal(resolveFacebookVideoId('https://www.facebook.com/reel/2340929283411336', postHtml), '2340929283411336');
assert.equal(resolveFacebookVideoId(postUrl.replace('122189620364643476', '111111111111111'), postHtml), undefined);
const multiVideoPost = `<script type="application/json">${JSON.stringify({
  post_id: '122189620364643476', attachments: [
    { media: { __typename: 'Video', id: '2340929283411336' } },
    { media: { __typename: 'Video', id: '777777777777777' } },
  ],
})}</script>`;
assert.equal(resolveFacebookVideoId(postUrl, multiVideoPost), undefined, 'Multiple attached videos are ambiguous; never guess');
assert.equal(resolveFacebookVideoId('https://www.facebook.com/61569304280047/posts/example/122189620364643476/', postHtml), '2340929283411336');
const groupUrl = 'https://www.facebook.com/groups/263510030791508/permalink/122189620364643476/';
assert.equal(resolveFacebookVideoId(groupUrl, postHtml), '2340929283411336', 'Group permalink identifies the post, then resolves its own video attachment');
assert.equal(resolveFacebookVideoId(groupUrl, ''), undefined, 'Never treat a group post ID as a video ID');
assert.equal(resolveFacebookVideoId(groupUrl.replace('122189620364643476', '111111111111111'), postHtml), undefined, 'Never borrow a group feed neighbor');
assert.equal(resolveFacebookVideoId(groupUrl, multiVideoPost), undefined, 'Ambiguous group attachments must fail closed');

const representation = (id, mime, bandwidth, width, height, segments = []) => ({
  representation_id: id,
  mime_type: mime,
  codecs: mime.startsWith('audio') ? 'mp4a.40.5' : 'av01',
  base_url: `https://video.example.fbcdn.net/${id}.mp4?x=1&y=2`,
  bandwidth, height, width, segments,
});
const video = representation('target', 'video/mp4', 900000, 720, 1280);
const audio = representation('audio', 'audio/mp4', 49941, 0, 0,
  Array.from({ length: 100 }, (_, i) => ({ start: i * 1000, end: i * 1000 + 999 })));
const neighbor = representation('neighbor', 'video/mp4', 4000000, 1920, 1080);
// Facebook embeds escaped JSON with long segment arrays after the stream URL.
const html = JSON.stringify([video, audio, neighbor]).replaceAll('/', '\\/').replaceAll('&', '\\u0026');
const result = extractDashStreams(html, 720 / 1280);
assert.equal(result.video?.url, video.base_url);
assert.equal(result.audio?.url, audio.base_url, 'Audio must survive segment arrays longer than 600 characters');
assert.equal(result.audio?.bandwidth, 49941);
assert.equal(result.video?.width, 720);
assert.equal(result.video?.height, 1280);
assert.equal(extractDashStreams(JSON.stringify([video]).replaceAll('/', '\\/')).audio, undefined);
assert.equal(extractDashStreams('').video, undefined);
const hydration = (audioAvailability, targetReps) => `<script type="application/json">${JSON.stringify({
  video: { id: '1823941573071286', audio_availability: audioAvailability },
  all_video_dash_prefetch_representations: [
    { video_id: '1823941573071286', representations: targetReps },
    { video_id: '9999999999999999', representations: [neighbor, { ...audio, bandwidth: 999999 }] },
  ],
})}</script>`;
const muted = extractDashStreams(hydration('AVAILABLE_BUT_MUTED', [video]), 720 / 1280, '1823941573071286');
assert.equal(muted.audioAvailability, 'AVAILABLE_BUT_MUTED');
assert.equal(muted.audio, undefined, 'A muted reel must never borrow audio from feed neighbors');
assert.equal(muted.video?.url, video.base_url);
const scoped = extractDashStreams(hydration('AVAILABLE', [video, audio]), 720 / 1280, '1823941573071286');
assert.equal(scoped.audio?.bandwidth, 49941, 'Select target audio even when neighbor audio has higher bandwidth');
assert.equal(extractDashStreams(html, 720 / 1280, 'unknown').audio, undefined);
const unknownAvailability = extractDashStreams(hydration(undefined, [video]), 720 / 1280, '1823941573071286');
assert.equal(unknownAvailability.audioAvailability, undefined, 'Missing audio alone must not classify a source as Facebook-muted');
assert.equal(unknownAvailability.audio, undefined);
const otherMuted = `<script type="application/json">${JSON.stringify({
  video: { id: '9999999999999999', audio_availability: 'AVAILABLE_BUT_MUTED' },
  target: { video_id: '1823941573071286', representations: [video] },
})}</script>`;
assert.equal(extractDashStreams(otherMuted, 720 / 1280, '1823941573071286').audioAvailability, undefined,
  'Neighbor muted state must not authorize silent upload of target');
console.log('Facebook DASH audio extraction checks passed');

// A successful yt-dlp extraction can still be a feed neighbor; Facebook must use the verified browser path.
const fs = await import('node:fs');
const os = await import('node:os');
const path = await import('node:path');
const puppeteer = (await import('puppeteer')).default;
const fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'facebook-download-route-'));
const marker = path.join(fixtureDir, 'unverified-ytdlp-ran');
const fake = path.join(fixtureDir, 'fake-ytdlp.mjs');
fs.writeFileSync(fake, `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(marker)}, 'ran'); process.exit(1);`);
const originalLaunch = puppeteer.launch;
const originalBin = process.env.YTDLP_BIN;
const originalArgs = process.env.YTDLP_ARGS_PREFIX;
process.env.YTDLP_BIN = process.execPath;
process.env.YTDLP_ARGS_PREFIX = fake;
puppeteer.launch = async () => { throw new Error('fixture-verified-browser-stop'); };
try {
  const { downloadSocialVideo } = await import('../src/utils/socialVideo.ts');
  await assert.rejects(downloadSocialVideo('https://www.facebook.com/share/r/fixture/'), /fixture-verified-browser-stop/);
  assert.equal(fs.existsSync(marker), false, 'Facebook must never accept unverified yt-dlp media before checking source identity');
} finally {
  puppeteer.launch = originalLaunch;
  if (originalBin === undefined) delete process.env.YTDLP_BIN; else process.env.YTDLP_BIN = originalBin;
  if (originalArgs === undefined) delete process.env.YTDLP_ARGS_PREFIX; else process.env.YTDLP_ARGS_PREFIX = originalArgs;
  fs.rmSync(fixtureDir, { recursive: true, force: true });
}

const { execFileSync } = await import('node:child_process');
const { pathToFileURL } = await import('node:url');
const hashDir = fs.mkdtempSync(path.join(os.tmpdir(), 'facebook-hash-'));
let browser;
try {
  const fixture = path.join(hashDir, 'fixture.mp4');
  const other = path.join(hashDir, 'other.mp4');
  for (const [file, filter] of [[fixture, "nullsrc=size=320x240:rate=10,geq=r='128+100*sin(X*0.19)*cos(Y*0.17)':g='128+100*sin(X*0.21)*cos(Y*0.23)':b='128+100*sin(X*0.27)*cos(Y*0.13)'"], [other, 'smptebars=size=320x240:rate=10']]) {
    execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', filter, '-t', '5', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', file]);
  }
  const targetUrl = 'https://www.facebook.com/reel/1823941573071286/';
  const candidateUrl = 'https://video.example.fbcdn.net/fixture.mp4';
  const targetHtml = hydration('AVAILABLE_BUT_MUTED', [{ ...video, base_url: candidateUrl, width: 320, height: 240 }]);
  let evaluations = 0;
  let fetched = 0;
  const fakePage = {
    setUserAgent: async () => {}, setViewport: async () => {}, on: () => {}, goto: async () => {},
    url: () => targetUrl, content: async () => targetHtml, close: async () => {},
    evaluate: async () => {
      evaluations++;
      if (evaluations === 1) return { hasVideo: true };
      if (evaluations === 2) return { src: candidateUrl };
      if (evaluations === 3) return { width: 320, height: 240, duration: 5 };
      if (evaluations <= 13) return { png: Buffer.from('invalid PNG').toString('base64'), atSeconds: 0.5 };
      return { url: targetUrl, hasVideo: true };
    },
  };
  const originalFetch = globalThis.fetch;
  puppeteer.launch = async () => ({ on: () => {}, newPage: async () => fakePage, cookies: async () => [], close: async () => {} });
  globalThis.fetch = async url => { assert.equal(url, candidateUrl); fetched++; return new Response(fs.readFileSync(fixture)); };
  try {
    const output = path.join(hashDir, 'unverified.mp4');
    await assert.rejects(downloadFacebookViaBrowser(targetUrl, output), /could not find a video response matching the target/);
    assert.equal(evaluations, 14, 'Browser PNG hashing must fail on every capture attempt');
    assert.equal(fetched, 1, 'Matching-duration candidate must reach the download path');
    assert.equal(fs.existsSync(output), false, 'Missing source hash must never produce an accepted video');
    console.log('PNG FFmpeg hash failure: matching-duration candidate rejected');
  } finally {
    const { closeFacebookBrowser } = await import('../src/utils/facebookBrowserSession.ts');
    await closeFacebookBrowser();
    puppeteer.launch = originalLaunch;
    globalThis.fetch = originalFetch;
  }
  browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox', '--allow-file-access-from-files'] });
  const page = await browser.newPage();
  await page.evaluateOnNewDocument(() => { globalThis.__name = value => value; });
  await page.goto(pathToFileURL(fixture).href);
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2);
  const distance = (a, b) => (BigInt('0x' + a) ^ BigInt('0x' + b)).toString(2).replaceAll('0', '').length;
  for (const time of [0.5, 2]) {
    const target = await captureTargetFingerprint(page, time);
    const same = await computeFrameHash(fixture, time);
    const different = await computeFrameHash(other, time);
    assert.ok(target?.frameHash && same && different, `both capture paths must decode a frame: ${JSON.stringify({time, target, same, different})}`);
    console.log('hash distances', time, distance(target.frameHash, same), distance(target.frameHash, different));
    assert.ok(distance(target.frameHash, same) <= FRAME_HASH_MAX_DISTANCE, `same video at ${time}s distance ${distance(target.frameHash, same)}`);
    assert.ok(distance(target.frameHash, different) > FRAME_HASH_MAX_DISTANCE, `different video at ${time}s must reject`);
  }
  // Fine texture and a second encoding expose different resampling paths.
  const textured = path.join(hashDir, 'textured.mp4');
  const recompressed = path.join(hashDir, 'recompressed.mp4');
  const texture = "nullsrc=size=320x240:rate=10,geq=r='128+50*sin(X*0.025)*cos(Y*0.035)+45*sin(X*0.41)*cos(Y*0.37)+35*sin(X*1.7+Y*1.3)':g='128+50*sin(X*0.025)*cos(Y*0.035)+45*sin(X*0.41)*cos(Y*0.37)+35*sin(X*1.7+Y*1.3)':b='128+50*sin(X*0.025)*cos(Y*0.035)+45*sin(X*0.41)*cos(Y*0.37)+35*sin(X*1.7+Y*1.3)'";
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-i', texture, '-t', '2', '-c:v', 'libx264', '-crf', '16', '-pix_fmt', 'yuv420p', textured]);
  execFileSync('ffmpeg', ['-v', 'error', '-i', textured, '-c:v', 'libx264', '-crf', '22', '-pix_fmt', 'yuv420p', recompressed]);
  await page.goto(pathToFileURL(textured).href);
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2);
  const texturedTarget = await captureTargetFingerprint(page, 0.5);
  const texturedCandidate = await computeFrameHash(recompressed, 0.5);
  const unrelatedCandidate = await computeFrameHash(other, 0.5);
  assert.ok(texturedTarget?.frameHash && texturedCandidate && unrelatedCandidate);
  console.log('texture distances', distance(texturedTarget.frameHash, texturedCandidate), distance(texturedTarget.frameHash, unrelatedCandidate));
  assert.ok(distance(texturedTarget.frameHash, texturedCandidate) <= FRAME_HASH_MAX_DISTANCE, 're-encoded target must match');
  assert.ok(distance(texturedTarget.frameHash, unrelatedCandidate) > FRAME_HASH_MAX_DISTANCE, 'unrelated video must reject');
  // Scene cut between sample frames: rate 4 puts pattern frames at 0, 0.25, 0.5 and bars at 0.75.
  // A browser at currentTime 0.6 shows the 0.5 pattern frame; the candidate hash must match it.
  const cut = path.join(hashDir, 'cut.mp4');
  const pattern = "nullsrc=size=320x240:rate=4,geq=r='128+100*sin(X*0.19)*cos(Y*0.17)':g='128+100*sin(X*0.21)*cos(Y*0.23)':b='128+100*sin(X*0.27)*cos(Y*0.13)'";
  execFileSync('ffmpeg', ['-v', 'error', '-f', 'lavfi', '-t', '0.75', '-i', pattern, '-f', 'lavfi', '-t', '1', '-i', 'smptebars=size=320x240:rate=4', '-filter_complex', '[0:v][1:v]concat=n=2:v=1[v]', '-map', '[v]', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', cut]);
  const shown = await computeFrameHash(cut, 0.6);
  const before = await computeFrameHash(cut, 0.5);
  const after = await computeFrameHash(cut, 0.75);
  await page.goto(pathToFileURL(cut).href);
  await page.waitForFunction(() => document.querySelector('video')?.readyState >= 2);
  const cutTarget = await captureTargetFingerprint(page, 0.6);
  assert.ok(shown && before && after, 'scene-cut fixture must decode');
  assert.ok(cutTarget?.frameHash && distance(cutTarget.frameHash, shown) <= FRAME_HASH_MAX_DISTANCE, 'browser and candidate must select the same frame before the cut');
  assert.ok(distance(cutTarget.frameHash, after) > FRAME_HASH_MAX_DISTANCE, 'browser frame must reject the next scene');
  console.log('scene cut distances', distance(shown, before), distance(shown, after));
  assert.ok(distance(shown, before) <= FRAME_HASH_MAX_DISTANCE, 'hash at 0.6s must use the frame displayed at 0.6s, not the next one');
  assert.ok(distance(shown, after) > FRAME_HASH_MAX_DISTANCE, 'next scene must remain distinguishable');
} finally {
  if (browser) await browser.close();
  fs.rmSync(hashDir, { recursive: true, force: true });
}
