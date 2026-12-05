process.env.DATA_DIR ||= (await import('node:fs')).mkdtempSync((await import('node:path')).join((await import('node:os')).tmpdir(), 'social-regression-'));
import assert from 'assert/strict';
import os from 'os';
import path from 'path';
import { readFileSync, existsSync, mkdtempSync, rmSync, writeFileSync } from 'fs';

const socialVideo = await import('../dist/utils/socialVideo.js');
const policy = await import('../dist/utils/socialVideoPolicy.js');
const selfVideo = await import('../dist/utils/selfVideoCaption.js');
const facebookFallback = await import('../dist/utils/facebookBrowserFallback.js');
const postUrl = 'https://www.facebook.com/share/p/1SPsHyKb8t/';
const postPage = 'https://www.facebook.com/example/posts/123456/';
const postHtml = ids => `<script>${JSON.stringify({ post_id: '123456', attachments: ids.map(id => ({ __typename: 'Video', id })) })}</script>`;
assert.equal(facebookFallback.facebookVideoResolution(postPage, postHtml([])).ambiguous, false);
assert.equal(facebookFallback.facebookVideoResolution(postPage, postHtml(['11', '22'])).ambiguous, true);
assert.equal(await facebookFallback.facebookMissingVideoReason(postUrl, false, async () => true, async () => 'No video found'), 'not-video');
assert.equal(await facebookFallback.facebookMissingVideoReason(postUrl, false, async () => true, async () => 'ERROR: [facebook] 123: No video formats found!'), 'not-video');
assert.equal(await facebookFallback.facebookMissingVideoReason(postUrl, false, async () => true, async () => ''), undefined);
assert.equal(await facebookFallback.facebookMissingVideoReason(postUrl, true, async () => true, async () => 'No video formats found'), undefined);
assert.equal(await facebookFallback.facebookMissingVideoReason(postUrl, false, async () => false, async () => 'No video formats found'), undefined);
assert.equal(await facebookFallback.facebookMissingVideoReason('https://www.facebook.com/reel/123456', false, async () => true, async () => 'No video formats found'), undefined);
assert.equal(await facebookFallback.facebookMissingVideoReason(postUrl, true, async () => true, async () => 'No video found'), undefined);
assert.equal(await facebookFallback.facebookMissingVideoReason(postUrl, false, async () => false, async () => 'No video found'), undefined);
assert.equal(await facebookFallback.facebookMissingVideoReason(postUrl, false, async () => true, async () => 'network error'), undefined);
assert.equal(await facebookFallback.facebookMissingVideoReason('https://www.facebook.com/reel/123456', false, async () => true, async () => 'No video found'), undefined);
const fbLogs = [];
const originalWarn = console.warn;
console.warn = message => fbLogs.push(message);
try {
  await facebookFallback.facebookMissingVideoReason(postUrl, false, async () => { throw new Error('session failed'); }, async () => '');
  assert.match(fbLogs.pop(), /ambiguous=false pathMatch=true authenticated=error: session failed probe=/);
  await facebookFallback.facebookMissingVideoReason(postUrl, false, async () => true, async () => 'No video found');
  assert.match(fbLogs.pop(), /authenticated=true probe=No video found/);
  await facebookFallback.facebookMissingVideoReason(postUrl, true, async () => { throw new Error('must not run'); }, async () => '');
  assert.match(fbLogs.pop(), /ambiguous=true pathMatch=true authenticated=not checked probe=/);
  await facebookFallback.facebookMissingVideoReason(postUrl, false, async () => true, async () => { throw new Error('probe failed'); });
  assert.match(fbLogs.pop(), /authenticated=true probe=error: probe failed/);
  await facebookFallback.facebookMissingVideoReason(postUrl, false, async () => true, async () => 'Cookie: secret-value\nNo video found');
  assert.doesNotMatch(fbLogs.pop(), /secret-value/);
} finally { console.warn = originalWarn; }
const threadsFallback = await import('../dist/utils/threadsBrowserFallback.js');
const store = await import('../dist/store.js');
const telegramHandlerSource = readFileSync(new URL('../src/telegram/handler.ts', import.meta.url), 'utf8');
const zaloHandlerSource = readFileSync(new URL('../src/zalo/handler.ts', import.meta.url), 'utf8');
await import('dotenv/config');
const configEnv = ['TG_TOKEN', 'TG_GROUP_ID', 'SOCIAL_VIDEO_DEDUP_ENABLED'].map(key => [key, process.env[key]]);
process.env.TG_TOKEN = 'unit-test-token';
process.env.TG_GROUP_ID = '-1001234567890';
delete process.env.SOCIAL_VIDEO_DEDUP_ENABLED;
const defaultConfig = await import('../dist/config.js?social-video-dedup-default');
assert.equal(defaultConfig.config.socialVideo.deduplicateLinks, true);
process.env.SOCIAL_VIDEO_DEDUP_ENABLED = 'false';
const disabledConfig = await import('../dist/config.js?social-video-dedup-disabled');
assert.equal(disabledConfig.config.socialVideo.deduplicateLinks, false);
for (const [key, value] of configEnv) {
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
}
assert.match(zaloHandlerSource, /runDurableSocialVideoJob/);
assert.match(telegramHandlerSource, /runDurableSocialVideoJob/);
const youtubeUrl = 'https://www.youtube.com/shorts/FA403sF_D30';
assert.deepEqual(socialVideo.extractSocialVideoUrls(youtubeUrl), [youtubeUrl]);
assert.equal(socialVideo.canonicalSocialVideoKey(youtubeUrl), 'youtube:FA403sF_D30');

const fbUrl = 'https://www.facebook.com/share/v/1Bf9EHKk2k/?mibextid=wwXIfr';
const urls = socialVideo.extractSocialVideoUrls(`${fbUrl}. ${fbUrl} https://www.tiktok.com/@user/photo/123`);
assert.deepEqual(urls, [fbUrl]);
assert.equal(socialVideo.canonicalSocialVideoKey(fbUrl), 'facebook:share/v/1Bf9EHKk2k');
assert.match(socialVideo.extractUnsupportedSocialPostUrl('https://www.facebook.com/share/post/123')?.reason ?? '', /video/);

const threadsUrl = 'https://www.threads.com/@creator/post/Dbt7f55kwAc?x=1';
assert.deepEqual(socialVideo.extractSocialVideoUrls(`${threadsUrl} https://www.threads.com/@creator`), [threadsUrl]);
assert.equal(socialVideo.canonicalSocialVideoKey(threadsUrl), 'threads:Dbt7f55kwAc');
assert.equal(threadsFallback.selectThreadsTargetVideo([
  { src: 'below', top: 1800, left: 0, width: 240, height: 430, viewportHeight: 844 },
  { src: 'target', top: 200, left: 0, width: 240, height: 430, viewportHeight: 844 },
]), 'target');
assert.equal(threadsFallback.selectThreadsTargetVideo([
  { src: 'below', top: 1800, left: 0, width: 240, height: 430, viewportHeight: 844 },
]), undefined);

const puppeteer = (await import('puppeteer')).default;
const originalLaunch = puppeteer.launch;
const originalFetch = globalThis.fetch;
const ownVideo = { pk: '4043008343554473511', id: '4043008343554473511_1', code: 'Dbt7f55kwAc', media_type: 2, video_versions: [{ url: 'https://fixture.invalid/target.mp4' }], has_audio: false, text_post_app_info: { is_reply: true, share_info: { quoted_post: null, reposted_post: null } } };
const hydration = media => [JSON.stringify({ data: { containing_thread: { thread_items: [{ post: media }] } } })];
const threadsOutput = path.join(process.env.DATA_DIR, 'threads-session-fixture.mp4');
let threadsBrowserClosed = false;
puppeteer.launch = async options => {
  assert.equal(options.userDataDir, (await import('../dist/utils/paths.js')).dataPath('threads-profile'));
  assert.ok(options.args.includes('--restore-last-session'));
  return {
    newPage: async () => ({
      setUserAgent: async () => {}, setViewport: async () => {}, on() {}, goto: async () => {}, url: () => threadsUrl,
      evaluate: async fn => fn.toString().includes('application/json') ? hydration(ownVideo) : [{ src: 'https://fixture.invalid/target.mp4', top: 20, left: 0, width: 240, height: 430, viewportHeight: 844 }],
    }),
    close: async () => { threadsBrowserClosed = true; },
  };
};
globalThis.fetch = async () => new Response('target-video');
try {
  const result = await threadsFallback.downloadThreadsViaBrowser(threadsUrl, threadsOutput);
  assert.equal(result?.sourceAudio, false);
  assert.equal(readFileSync(threadsOutput, 'utf8'), 'target-video');
  assert.equal(threadsBrowserClosed, true);
} finally {
  puppeteer.launch = originalLaunch;
  globalThis.fetch = originalFetch;
  rmSync(threadsOutput, { force: true });
}

assert.equal(threadsFallback.threadsSourceAudio(hydration(ownVideo), threadsUrlForFixture(), ownVideo.video_versions[0].url), false);
function threadsUrlForFixture() { return 'https://www.threads.com/@creator/post/Dbt7f55kwAc'; }
assert.equal(threadsFallback.threadsSourceAudio(hydration({ ...ownVideo, has_audio: true }), threadsUrlForFixture(), ownVideo.video_versions[0].url), true);
assert.equal(threadsFallback.threadsSourceAudio(hydration({ ...ownVideo, has_audio: undefined }), threadsUrlForFixture(), ownVideo.video_versions[0].url), undefined);
assert.equal(threadsFallback.threadsSourceAudio(hydration({ ...ownVideo, code: 'neighbor' }), threadsUrlForFixture(), ownVideo.video_versions[0].url), undefined);
assert.equal(threadsFallback.threadsSourceAudio(hydration({ ...ownVideo, video_versions: [], text_post_app_info: { share_info: { quoted_post: ownVideo } } }), threadsUrlForFixture(), ownVideo.video_versions[0].url), undefined);
assert.equal(threadsFallback.threadsSourceAudio(hydration(ownVideo), threadsUrlForFixture(), 'https://fixture.invalid/other.mp4'), undefined);
assert.equal(threadsFallback.threadsSourceAudio(hydration({ ...ownVideo, text_post_app_info: { share_info: { reposted_post: { id: 'other' } } } }), threadsUrlForFixture(), ownVideo.video_versions[0].url), undefined);
assert.equal(threadsFallback.threadsSourceAudio([...hydration(ownVideo), ...hydration({ ...ownVideo, has_audio: true })], threadsUrlForFixture(), ownVideo.video_versions[0].url), undefined);

const caption = socialVideo.formatSocialVideoCaption({
  platform: 'Facebook Reels',
  title: 'Example video',
  durationSeconds: 15.833,
  sizeBytes: 1_383_838,
  sourceUrl: fbUrl,
  uploader: 'Ruben Roach',
});
assert.match(caption, /Example video/);
assert.match(caption, /0:16/);
assert.match(caption, /1\.32MB/);
assert.match(caption, /Ruben Roach/);
const longCaption = socialVideo.formatSocialVideoCaption({ platform: 'Facebook', title: 'x'.repeat(2000), sourceUrl: fbUrl });
assert.ok(longCaption.length <= 1000);
assert.ok(longCaption.includes(fbUrl), 'Long titles must not truncate the source link out of the video caption');

const previousRepostGroupIds = process.env.ZALO_SOCIAL_VIDEO_REPOST_GROUP_IDS;
process.env.ZALO_SOCIAL_VIDEO_REPOST_GROUP_IDS = '';
assert.deepEqual(policy.allowedSocialVideoGroupIds(), []);
assert.equal(policy.canAutoRepostSocialVideoGroup('7749954430135299633', 1), false);
process.env.ZALO_SOCIAL_VIDEO_REPOST_GROUP_IDS = '7749954430135299633';
assert.deepEqual(policy.allowedSocialVideoGroupIds(), ['7749954430135299633']);
assert.equal(policy.canAutoRepostSocialVideoGroup('7749954430135299633', 1), true);
assert.equal(policy.canAutoRepostSocialVideoGroup('143748763434415938', 1), false);
assert.equal(policy.canAutoRepostSocialVideoGroup('7749954430135299633', 0), false);
if (previousRepostGroupIds === undefined) delete process.env.ZALO_SOCIAL_VIDEO_REPOST_GROUP_IDS;
else process.env.ZALO_SOCIAL_VIDEO_REPOST_GROUP_IDS = previousRepostGroupIds;
assert.equal(facebookFallback.facebookUnavailablePageReason({
  title: 'Facebook',
  bodyHint: "This page isn't available at the moment",
}), 'Facebook page unavailable for current session');
assert.equal(facebookFallback.facebookUnavailablePageReason({
  title: 'Facebook',
  bodyHint: 'Video title and creator details',
}), undefined);
assert.equal(facebookFallback.facebookUnavailablePageReason({
  title: 'Facebook',
  bodyHint: 'Log in to view this 18+ content',
}), 'Facebook login/session is required or expired');

const dir = mkdtempSync(path.join(os.tmpdir(), 'zalo-tg-social-video-test-'));
const localPath = path.join(dir, 'video.mp4');
writeFileSync(localPath, 'fixture');
selfVideo.rememberSelfVideoCaption({ msgId: 101 }, caption);
assert.equal(selfVideo.hasSelfVideoCaption('101'), true);
assert.equal(selfVideo.takeSelfVideoCaption('101'), caption);
assert.equal(selfVideo.takeSelfVideoCaption('101'), undefined);
selfVideo.rememberSelfVideoMessage({ message: { msgId: 103 } });
assert.equal(selfVideo.consumeSelfVideoMessage('103'), true);
selfVideo.rememberSelfVideoUrl('https://www.facebook.com/reel/123/?x=1');
assert.equal(selfVideo.consumeSelfVideoUrl('https://www.facebook.com/reel/123/?x=1'), true);
assert.equal(selfVideo.consumeSelfVideoUrl('https://www.facebook.com/reel/123/?x=1'), false);
selfVideo.rememberSelfVideoFallback({ msgId: 102 }, localPath, caption);
const fallback = selfVideo.takeSelfVideoFallback('102');
assert.equal(fallback?.caption, caption);
assert.ok(fallback?.localPath && existsSync(fallback.localPath));
store.sentMsgStore.markPendingSelf('zalo-group', 1, 'caption\nhttps://www.threads.com/@creator/post/Dbt7f55kwAc');
assert.equal(store.sentMsgStore.consumePendingSelf('zalo-group', 1, 'caption https://www.threads.com/@creator/post/Dbt7f55kwAc'), true);
assert.equal(store.sentMsgStore.consumePendingSelf('zalo-group', 1, 'caption https://www.threads.com/@creator/post/Dbt7f55kwAc'), false);
rmSync(dir, { recursive: true, force: true });

console.log('social video regression guards ok');
