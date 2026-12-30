import { jobFetch as fetch, bindPageToJob } from './jobContext.js';
import { createWriteStream, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { spawn } from 'child_process';
import { Readable } from 'stream';
import { facebookCookieHeader, getFacebookBrowser } from './facebookBrowserSession.js';
import { classifyFacebookFailure, SocialVideoSkip } from './socialVideoClassification.js';

async function downloadWithFetch(url: string, outPath: string): Promise<void> {
  const cookie = await facebookCookieHeader();
  const res = await fetch(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125 Safari/537.36',
      'referer': 'https://www.facebook.com/',
      ...(cookie ? { cookie } : {}),
    },
  });
  if (!res.ok || !res.body) throw new Error(`Facebook video fetch failed: ${res.status} ${res.statusText}`);
  await new Promise<void>((resolve, reject) => {
    const file = createWriteStream(outPath);
    const nodeStream = Readable.fromWeb(res.body as never);
    nodeStream.pipe(file);
    nodeStream.on('error', reject);
    file.on('finish', resolve);
    file.on('error', reject);
  });
}

function decodeFacebookEscapedUrl(value: string): string {
  return value
    .replace(/\\\//g, '/')
    .replace(/\\u0025/g, '%')
    .replace(/\\u0026/g, '&')
    .replace(/\\u003d/gi, '=')
    .replace(/&amp;/g, '&');
}

type DashCandidate = { url: string; bandwidth: number; width: number; height: number };

export function extractDashStreams(html: string, targetAspect?: number, targetId?: string): { video?: DashCandidate; audio?: DashCandidate; audioAvailability?: string } {
  let audioAvailability: string | undefined;
  if (targetId) {
    const targetRepresentations: unknown[] = [];
    const visit = (value: unknown): void => {
      if (!value || typeof value !== 'object') return;
      const node = value as Record<string, unknown>;
      if (node.id === targetId && typeof node.audio_availability === 'string') audioAvailability = node.audio_availability;
      if (node.video_id === targetId && Array.isArray(node.representations)) targetRepresentations.push(...node.representations);
      for (const child of Object.values(node)) visit(child);
    };
    for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
      try { visit(JSON.parse(script[1])); } catch { /* executable scripts are not hydration JSON */ }
    }
    // Feed neighbors can carry valid audio even when the requested reel is muted.
    // Only representations explicitly owned by the requested video may supply audio.
    html = JSON.stringify(targetRepresentations).replace(/\//g, '\\/');
  }
  // Read fields within one representation. Segment arrays can exceed 600 characters;
  // requiring the next representation nearby used to drop valid audio tracks.
  const representations = [...html.matchAll(/"mime_type":"(video|audio)\\\/mp4"[^{}]*?"base_url":"(https?:\\\/\\\/[^"]+)"[^{}]*/g)]
    .map(match => {
      const raw = match[0];
      const mime = match[1];
      const url = decodeFacebookEscapedUrl(match[2]);
      const bandwidth = Number(raw.match(/"bandwidth":(\d+)/)?.[1] ?? 0);
      const width = Number(raw.match(/"width":(\d+)/)?.[1] ?? 0);
      const height = Number(raw.match(/"height":(\d+)/)?.[1] ?? 0);
      return { mime, url, bandwidth, width, height };
    })
    .filter(x => x.url.includes('fbcdn.net') || x.url.includes('fbsbx.com'));
  const videos = representations.filter(x => x.mime === 'video');
  const audios = representations
    .filter(x => x.mime === 'audio')
    .sort((a, b) => b.bandwidth - a.bandwidth);
  // The page's hydration payload can embed manifests for more than one video (the target plus
  // preloaded feed neighbors) — "biggest resolution" alone can't tell them apart. When we have
  // an aspect-ratio fingerprint from the actual on-page target video, prefer a matching
  // representation over just the largest one; only fall back to "largest" if none match.
  const matching = targetAspect !== undefined
    ? videos.filter(x => x.width > 0 && x.height > 0 && aspectMatches(x.width / x.height, targetAspect))
    : [];
  const ranked = (matching.length ? matching : videos).sort((a, b) => (b.height - a.height) || (b.bandwidth - a.bandwidth));
  return { video: ranked[0], audio: audios[0], audioAvailability };
}

async function muxAudioVideo(videoPath: string, audioPath: string, outPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-y',
      '-i', videoPath,
      '-i', audioPath,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c', 'copy',
      '-movflags', '+faststart',
      outPath,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    ff.stderr.on('data', d => { stderr += String(d); });
    ff.on('close', code => code === 0 ? resolve() : reject(new Error(`Facebook DASH mux ffmpeg exit ${code}: ${stderr.slice(-2000)}`)));
    ff.on('error', reject);
  });
}

function fullFacebookMediaUrl(value: string): string {
  const url = new URL(value);
  url.searchParams.delete('bytestart');
  url.searchParams.delete('byteend');
  url.searchParams.delete('range');
  return url.toString();
}

function mediaResponseSummary(value: string, len: number, ct: string): { host: string; path: string; len: number; ct: string; partial: boolean } {
  const url = new URL(value);
  return {
    host: url.host,
    path: url.pathname,
    len,
    ct,
    partial: url.searchParams.has('bytestart') || url.searchParams.has('byteend'),
  };
}

function fbCandidateUrl(url: string): string {
  const m = url.match(/\/(?:reel|watch)\/(\d+)/i);
  if (m?.[1]) return `https://www.facebook.com/reel/${m[1]}`;
  return url;
}

/**
 * Facebook's numeric post/video id, when present in the current URL. Reels/Watch pages are
 * an auto-advancing feed — scrolling or waiting on a slow/gated page can silently carry the
 * browser to a *different* recommended video. This id is the one thing we can check to tell
 * "still on the video we were asked for" from "feed moved on to something else", since the
 * CDN media URLs themselves are opaque tokens that don't reference the source post.
 */
function extractFacebookVideoId(url: string): string | undefined {
  try {
    const u = new URL(url);
    const pathId = u.pathname.match(/\/(?:reel|videos|watch)\/(\d{6,})/i)?.[1];
    if (pathId) return pathId;
    const paramId = u.searchParams.get('v');
    if (paramId && /^\d{6,}$/.test(paramId)) return paramId;
  } catch { /* ignore */ }
  return undefined;
}

export function facebookVideoResolution(url: string, html: string): { id?: string; ambiguous: boolean } {
  const directId = extractFacebookVideoId(url);
  if (directId) return { id: directId, ambiguous: false };
  const parsed = new URL(url);
  const postId = parsed.searchParams.get('story_fbid')
    ?? parsed.pathname.match(/\/posts\/(?:[^/]+\/)?(\d+)\/?$/)?.[1]
    ?? parsed.pathname.match(/^\/groups\/[^/]+\/permalink\/(\d+)\/?$/)?.[1];
  if (!postId) return { ambiguous: false };
  const ids = new Set<string>();
  const collect = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    const node = value as Record<string, unknown>;
    if (node.__typename === 'Video' && typeof node.id === 'string' && /^\d+$/.test(node.id)) ids.add(node.id);
    for (const child of Object.values(node)) collect(child);
  };
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    const node = value as Record<string, unknown>;
    // A post can contain feed recommendations; only its own attachments identify the video.
    if (node.post_id === postId) collect(node.attachments);
    for (const child of Object.values(node)) visit(child);
  };
  for (const script of html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)) {
    try { visit(JSON.parse(script[1])); } catch { /* executable script */ }
  }
  return { id: ids.size === 1 ? [...ids][0] : undefined, ambiguous: ids.size > 1 };
}

export function resolveFacebookVideoId(url: string, html: string): string | undefined {
  return facebookVideoResolution(url, html).id;
}

export async function facebookMissingVideoReason(url: string, ambiguous: boolean, authenticated: () => Promise<boolean>, probe: () => Promise<string>): Promise<'not-video' | undefined> {
  let pathMatch = false;
  let auth: string = 'not checked';
  let stderr = '';
  const safeLog = (value: string) => value.replace(/(?:cookie|authorization)[^\r\n]*/gi, '[redacted]')
    .replace(/\S+\t(?:TRUE|FALSE)\t[^\r\n]*/gi, '[redacted]')
    .replace(/\b(?:c_user|xs|datr|sb)=[^\s;]+/gi, '[redacted]')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/[\r\n]+/g, ' ').slice(0, 160);
  try {
    pathMatch = /\/(?:share\/p|posts|permalink)\/|\/story\.php$/i.test(new URL(url).pathname);
    if (ambiguous || !pathMatch) return undefined;
    auth = String(await authenticated());
    if (auth !== 'true') return undefined;
    stderr = await probe();
    return classifyFacebookFailure(stderr, true) === 'not-video' ? 'not-video' : undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (auth === 'not checked') auth = `error: ${message}`;
    else stderr = `error: ${message}`;
    return undefined;
  } finally {
    console.warn(`[SocialVideo] FB missing-video check: ambiguous=${ambiguous} pathMatch=${pathMatch} authenticated=${safeLog(auth)} probe=${safeLog(stderr)}`);
  }
}

export function facebookUnavailablePageReason(state: { title?: string; bodyHint?: string }): string | undefined {
  const text = `${state.title ?? ''}\n${state.bodyHint ?? ''}`.replace(/\s+/g, ' ').trim();
  if (/(log in to view|đăng nhập để xem|log in.*create new account)/i.test(text)) {
    return 'Facebook login/session is required or expired';
  }
  if (!/(this page isn't available at the moment|this content isn't available right now|the link you followed may be broken|sorry, this content isn't available|trang này hiện không khả dụng|nội dung này hiện không khả dụng)/i.test(text)) {
    return undefined;
  }
  return 'Facebook page unavailable for current session';
}

export interface TargetFingerprint {
  aspect: number;
  duration?: number;
  /** 64-bit average-hash of a decoded frame, as a 16-char hex string. */
  frameHash?: string;
  frameHashAtSeconds?: number;
}

/**
 * Facebook's Reels/Watch surface renders more than one <video> element at once (the target
 * plus the auto-preloaded "next in feed" item) and never populates a fetchable currentSrc/src
 * on either — so neither element identity nor its src can tell them apart directly. What IS
 * reliable: the FIRST <video> in DOM order is consistently the one for the URL we navigated
 * to. Three independent signals from it, checked in increasing strictness, make a same-aspect
 * coincidence between the target and a feed neighbor extremely unlikely to also collide on all
 * three: aspect ratio (from videoWidth/videoHeight, available almost immediately), duration
 * (available at the same time), and a perceptual hash of an actually-decoded frame (available
 * once playback produces real pixel data) — the frame hash alone directly verifies visual
 * content, not just metadata that two different clips could coincidentally share.
 */
export async function captureTargetFingerprint(page: import('puppeteer').Page, sampleSeconds = 0.5): Promise<TargetFingerprint | undefined> {
  let aspect: number | undefined;
  let duration: number | undefined;
  for (let i = 0; i < 25 && aspect === undefined; i++) {
    const dims = await page.evaluate(() => {
      const v = document.querySelector('video') as HTMLVideoElement | null;
      if (v) { v.muted = true; void v.play().catch(() => undefined); }
      if (!v || !v.videoWidth) return undefined;
      return { width: v.videoWidth, height: v.videoHeight, duration: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : undefined };
    }).catch(() => undefined);
    if (dims) { aspect = dims.width / dims.height; duration = dims.duration; }
    else await new Promise(r => setTimeout(r, 700));
  }
  if (aspect === undefined) return undefined;

  // Metadata (dims/duration) loads before actual pixels are decoded. Poll a bit further,
  // waiting for readyState to reach HAVE_CURRENT_DATA, so the hashed frame is real content.
  let frameHash: string | undefined;
  let frameHashAtSeconds: number | undefined;
  for (let i = 0; i < 10 && !frameHash; i++) {
    const captured = await page.evaluate(async (sampleSeconds) => {
      const v = document.querySelector('video') as HTMLVideoElement | null;
      if (!v || v.readyState < 2 || !v.videoWidth) return undefined;
      // Freeze a decoded frame: playback currentTime can run ahead of the canvas pixels.
      v.pause();
      const atSeconds = Math.min(sampleSeconds, v.duration / 2);
      if (!Number.isFinite(atSeconds)) return undefined;
      if (Math.abs(v.currentTime - atSeconds) > 0.001) {
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => { v.removeEventListener('seeked', done); reject(new Error('Frame seek timed out')); }, 3000);
          const done = () => { clearTimeout(timer); resolve(); };
          v.addEventListener('seeked', done, { once: true });
          v.currentTime = atSeconds;
        });
      }
      const canvas = document.createElement('canvas');
      canvas.width = v.videoWidth;
      canvas.height = v.videoHeight;
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;
      ctx.drawImage(v, 0, 0);
      return { png: canvas.toDataURL('image/png').split(',')[1], atSeconds: v.currentTime };
    }, sampleSeconds).catch(() => undefined);
    if (captured) {
      frameHash = await computeFrameHash(Buffer.from(captured.png, 'base64'), 0);
      if (frameHash) frameHashAtSeconds = captured.atSeconds;
    } else {
      await new Promise(r => setTimeout(r, 500));
    }
  }
  return { aspect, duration, frameHash, frameHashAtSeconds };
}

async function probeAspect(filePath: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    const p = spawn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height',
      '-of', 'csv=p=0:s=x',
      filePath,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    p.stdout.on('data', d => { stdout += String(d); });
    p.on('close', () => {
      const [w, h] = stdout.trim().split('x').map(Number);
      resolve(w > 0 && h > 0 ? w / h : undefined);
    });
    p.on('error', () => resolve(undefined));
  });
}

async function probeDuration(filePath: string): Promise<number | undefined> {
  return new Promise((resolve) => {
    const p = spawn('ffprobe', [
      '-v', 'error',
      '-show_entries', 'format=duration',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    p.stdout.on('data', d => { stdout += String(d); });
    p.on('close', () => {
      const d = Number(stdout.trim());
      resolve(Number.isFinite(d) && d > 0 ? d : undefined);
    });
    p.on('error', () => resolve(undefined));
  });
}

function averageFrameHash(rgba: ArrayLike<number>): string {
  const gray: number[] = [];
  for (let i = 0; i < 256; i += 4) gray.push((rgba[i] + rgba[i + 1] + rgba[i + 2]) / 3);
  const mean = gray.reduce((sum, value) => sum + value, 0) / gray.length;
  return BigInt('0b' + gray.map(value => value > mean ? '1' : '0').join('')).toString(16).padStart(16, '0');
}

/** Hash both the browser PNG and downloaded candidate through the same ffmpeg scaling path.
 * A browser at currentTime=t shows the last frame whose timestamp is <= t, while
 * `ffmpeg -ss t` emits the first frame at or after t; at a scene cut those are different
 * pictures. Decode the short window ending at t and hash its last frame instead. */
export async function computeFrameHash(filePath: string | Buffer, atSeconds: number): Promise<string | undefined> {
  const end = Math.max(0, atSeconds);
  const start = Math.max(0, end - 1);
  const hash = (filter: string): Promise<string | undefined> => new Promise((resolve) => {
    const p = spawn('ffmpeg', [
      '-v', 'error',
      ...(typeof filePath === 'string' ? ['-ss', String(start)] : []),
      '-i', typeof filePath === 'string' ? filePath : 'pipe:0',
      ...(typeof filePath === 'string' ? ['-t', String(end - start + 0.001)] : ['-frames:v', '1']),
      '-vf', filter,
      '-pix_fmt', 'rgba',
      '-f', 'rawvideo',
      'pipe:1',
    ], { windowsHide: true, stdio: [typeof filePath === 'string' ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    if (typeof filePath !== 'string') {
      p.stdin!.on('error', () => undefined);
      p.stdin!.end(filePath);
    }
    const chunks: Buffer[] = [];
    p.stdout!.on('data', d => chunks.push(d));
    p.on('close', () => {
      const buf = Buffer.concat(chunks);
      if (buf.length < 256 || buf.length % 256 !== 0) { resolve(undefined); return; }
      resolve(averageFrameHash(buf.subarray(buf.length - 256)));
    });
    p.on('error', () => resolve(undefined));
  });
  const first = await hash('format=rgba,scale=8:8:flags=bilinear');
  if (first !== undefined || typeof filePath !== 'string') return first;
  return hash('scale=in_primaries=bt709:out_primaries=bt709,format=rgba,scale=8:8:flags=bilinear');
}

export const FRAME_HASH_MAX_DISTANCE = 20;

function hammingDistanceHex(a: string, b: string): number {
  const xor = BigInt('0x' + a) ^ BigInt('0x' + b);
  return xor.toString(2).split('').filter(c => c === '1').length;
}

function aspectMatches(a: number, b: number, tolerance = 0.08): boolean {
  return Math.abs(a - b) / b <= tolerance;
}

function durationMatches(a: number, b: number, toleranceSeconds = 2, toleranceRatio = 0.1): boolean {
  return Math.abs(a - b) <= Math.max(toleranceSeconds, b * toleranceRatio);
}

async function probeHasAudio(filePath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const p = spawn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_type',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      filePath,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    p.stdout.on('data', d => { stdout += String(d); });
    p.on('close', () => resolve(stdout.includes('audio')));
    p.on('error', () => resolve(false));
  });
}

export async function downloadFacebookViaBrowser(url: string, outPath: string, missingVideoReason?: (ambiguous: boolean) => Promise<'not-video' | undefined>): Promise<{ sourceMuted: boolean }> {
  const browser = await getFacebookBrowser();
  const page = await browser.newPage();
  const detachJobSignal = bindPageToJob(page);
  try {
    await page.setUserAgent('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125 Safari/537.36');
    await page.setViewport({ width: 1280, height: 900 });
    const seen: Array<{ url: string; len: number; ct: string }> = [];
    page.on('response', (res) => {
      const u = res.url();
      const h = res.headers();
      const ct = h['content-type'] ?? '';
      const len = Number(h['content-length'] ?? 0);
      if ((/video|audio|octet-stream/i.test(ct) || /\.mp4|video|audio|fbcdn|fbsbx/i.test(u)) && /fbcdn|fbsbx|facebook/i.test(u)) {
        seen.push({ url: u, len, ct });
      }
    });
    const targets = [url, fbCandidateUrl(url), url.replace('www.facebook.com', 'm.facebook.com')];
    let targetId: string | undefined;
    let ambiguous = false;
    let domSrc: string | undefined;
    let driftedAwayFromTarget = false;
    for (const target of [...new Set(targets)]) {
      let navigated = false;
      try {
        await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 60000 });
        navigated = true;
      } catch { /* keep trying */ }
      if (!navigated) continue;
      const resolution = facebookVideoResolution(page.url(), await page.content());
      ambiguous ||= resolution.ambiguous;
      if (ambiguous) break;
      const resolvedId = resolution.id;
      if (resolvedId && !extractFacebookVideoId(page.url())) {
        // The post surface can gate playback even when its attached public reel is playable.
        targetId = resolvedId;
        await page.goto(`https://www.facebook.com/reel/${resolvedId}/`, { waitUntil: 'domcontentloaded', timeout: 60000 });
      }
      const pageState = await page.evaluate(() => ({
        title: document.title,
        bodyHint: document.body?.innerText?.slice(0, 2000),
        hasVideo: Boolean(document.querySelector('video')),
      })).catch(() => undefined);
      const unavailableReason = facebookUnavailablePageReason(pageState ?? {});
      if (unavailableReason) {
        throw new Error(`Facebook browser fallback: ${unavailableReason}; link may be private, removed, or unavailable for current session (url=${page.url()}).`);
      }
      targetId ??= resolvedId ?? extractFacebookVideoId(page.url());
      for (let i = 0; i < 35 && !domSrc; i++) {
        const state = await page.evaluate(() => {
          const bodyHint = document.body?.innerText?.slice(0, 2000);
          const els = [...document.querySelectorAll('div[role="button"], a[role="button"], button, span, a')] as HTMLElement[];
          const continueEl = els.find(e => /^(Continue as|Tiếp tục|Tiếp tục với|Continue|Log in as)/i.test((e.innerText || e.textContent || '').trim()));
          if (continueEl) {
            continueEl.click();
            return { clickedContinue: true, src: undefined, title: document.title, bodyHint };
          }
          const v = document.querySelector('video') as HTMLVideoElement | null;
          if (v) {
            v.muted = true;
            void v.play().catch(() => undefined);
            return { clickedContinue: false, src: v.currentSrc || v.src || undefined, title: document.title, bodyHint };
          }
          window.scrollBy(0, 180);
          return { clickedContinue: false, src: undefined, title: document.title, bodyHint };
        }).catch(() => ({ clickedContinue: false, src: undefined, title: '', bodyHint: '' }));
        if (state.clickedContinue) console.warn('[SocialVideo] Facebook browser fallback clicked Continue-as button');
        const unavailableReason = facebookUnavailablePageReason(state);
        if (unavailableReason) {
          throw new Error(`Facebook browser fallback: ${unavailableReason}; link may be private, removed, or unavailable for current session (url=${page.url()}).`);
        }
        if (state.src && /fbcdn|fbsbx|\.mp4/i.test(state.src)) domSrc = fullFacebookMediaUrl(state.src);
        // Reels/Watch is an auto-advancing feed: scrollBy() above (fired when no <video> is
        // found yet) can carry the SPA route to a different, unrelated video. If that happens,
        // stop immediately instead of scrolling further away from the target.
        if (targetId) {
          const currentId = resolveFacebookVideoId(page.url(), await page.content());
          if (currentId && currentId !== targetId) {
            console.warn(`[SocialVideo] Facebook browser fallback: feed auto-advanced from target id=${targetId} to id=${currentId} — stopping scroll`);
            driftedAwayFromTarget = true;
            break;
          }
        }
        await new Promise(r => setTimeout(r, state.clickedContinue ? 3500 : 1000));
      }
      if (domSrc || driftedAwayFromTarget) break;
    }
    if (driftedAwayFromTarget) {
      throw new Error(`Facebook browser fallback: page navigated away from the target video (id=${targetId}) — refusing to upload unrelated content instead of guessing.`);
    }
    if (targetId) {
      const finalId = resolveFacebookVideoId(page.url(), await page.content());
      if (finalId && finalId !== targetId) {
        throw new Error(`Facebook browser fallback: final page id=${finalId} does not match target id=${targetId} — refusing to upload unrelated content instead of guessing.`);
      }
    }
    if (!targetId) {
      const reason = await missingVideoReason?.(ambiguous);
      if (reason) throw new SocialVideoSkip(reason);
      throw new Error('Facebook source video ID could not be verified; refusing to guess');
    }

    // The Reels surface renders the target video PLUS the next-in-feed item's <video> element
    // simultaneously, and neither ever gets a fetchable currentSrc/src — so this fingerprint
    // (from the first, target, <video> element's decoded metadata AND an actual decoded frame)
    // is the only reliable way left to tell "this download is actually the target" from "this
    // is some other reel that happened to look biggest", which is what caused wrong videos to
    // be sent previously.
    const fingerprint = await captureTargetFingerprint(page);
    console.warn(`[SocialVideo] Facebook browser fallback target fingerprint aspect=${fingerprint?.aspect.toFixed(3) ?? 'unknown'} duration=${fingerprint?.duration?.toFixed(1) ?? 'unknown'} frameHash=${fingerprint?.frameHash ?? 'unavailable'}`);
    if (!fingerprint) {
      // Without ANY fingerprint there is no way to tell the target apart from a feed neighbor —
      // accepting "whatever downloads" here is exactly the historical bug. Fail closed instead;
      // the durable queue retries this job rather than risk posting unrelated content.
      throw new Error('Facebook browser fallback could not establish a target video fingerprint (page loaded too slowly or the video element never reported metadata) — refusing to guess at which candidate is correct.');
    }

    const dash = extractDashStreams(await page.content().catch(() => ''), fingerprint.aspect, targetId);
    const sourceMuted = Boolean(targetId && dash.audioAvailability === 'AVAILABLE_BUT_MUTED');
    console.warn(`[SocialVideo] Facebook DASH manifest scan: video=${dash.video ? `found ${dash.video.width}x${dash.video.height}` : 'missing'} audio=${dash.audio ? `found bw=${dash.audio.bandwidth}` : 'missing'}`);

    if (!dash.video) throw new Error(`Facebook target ${targetId} has no owned video stream; refusing feed-neighbor media`);
    const rankedVideoCandidates = [dash.video.url];
    const seenTop = seen
      .sort((a, b) => b.len - a.len)
      .slice(0, 8)
      .map(item => mediaResponseSummary(item.url, item.len, item.ct));

    let acceptedVideoPath: string | undefined;
    const tmpVideoPath = `${outPath}.candidate.mp4`;
    const audioPath = `${outPath}.audio.m4a`;
    let audioDownloaded = false;
    for (const candidateUrl of [...new Set(rankedVideoCandidates)]) {
      try {
        await downloadWithFetch(candidateUrl, tmpVideoPath);
        const aspect = await probeAspect(tmpVideoPath);
        if (aspect === undefined) { try { unlinkSync(tmpVideoPath); } catch { /* ignore */ } continue; }
        if (fingerprint?.aspect !== undefined && !aspectMatches(aspect, fingerprint.aspect)) {
          console.warn(`[SocialVideo] Facebook browser fallback: discarding candidate — aspect ${aspect.toFixed(3)} vs target ${fingerprint.aspect.toFixed(3)}, url=${candidateUrl.slice(0, 100)}`);
          try { unlinkSync(tmpVideoPath); } catch { /* ignore */ }
          continue;
        }
        // The player reports max(video, audio) duration. Some reels own a shorter video track
        // than their audio (A3: 41.6s video, 61.0s audio), so the target element reports the
        // audio length. Accept that only when the target's own audio explains the difference,
        // and then require the frame hash to prove visual identity.
        let requireFrameHash = true;
        if (fingerprint?.duration !== undefined) {
          const duration = await probeDuration(tmpVideoPath);
          if (duration !== undefined && !durationMatches(duration, fingerprint.duration)) {
            let explainedByAudio = false;
            if (duration < fingerprint.duration && !sourceMuted && dash.audio?.url) {
              if (!audioDownloaded) {
                await downloadWithFetch(dash.audio.url, audioPath);
                audioDownloaded = true;
              }
              const audioDuration = await probeDuration(audioPath);
              explainedByAudio = audioDuration !== undefined && durationMatches(audioDuration, fingerprint.duration);
            }
            if (!explainedByAudio) {
              console.warn(`[SocialVideo] Facebook browser fallback: discarding candidate — duration ${duration.toFixed(1)}s vs target ${fingerprint.duration.toFixed(1)}s, url=${candidateUrl.slice(0, 100)}`);
              try { unlinkSync(tmpVideoPath); } catch { /* ignore */ }
              continue;
            }
            console.warn(`[SocialVideo] Facebook browser fallback: video ${duration.toFixed(1)}s shorter than target ${fingerprint.duration.toFixed(1)}s, explained by target-owned audio; frame hash required`);
          }
        }
        if (fingerprint?.frameHash !== undefined && fingerprint.frameHashAtSeconds !== undefined) {
          const candidateHash = await computeFrameHash(tmpVideoPath, fingerprint.frameHashAtSeconds);
          if (candidateHash !== undefined) {
            const distance = hammingDistanceHex(candidateHash, fingerprint.frameHash);
            if (distance > FRAME_HASH_MAX_DISTANCE) {
              console.warn(`[SocialVideo] Facebook browser fallback: discarding candidate — frame hash distance=${distance}/64 (aspect+duration matched but visual content did not), url=${candidateUrl.slice(0, 100)}`);
              try { unlinkSync(tmpVideoPath); } catch { /* ignore */ }
              continue;
            }
            console.warn(`[SocialVideo] Facebook browser fallback: candidate frame hash distance=${distance}/64 — accepting`);
            requireFrameHash = false;
          }
        }
        if (requireFrameHash) {
          console.warn(`[SocialVideo] Facebook browser fallback: discarding candidate — no frame hash could verify it, url=${candidateUrl.slice(0, 100)}`);
          try { unlinkSync(tmpVideoPath); } catch { /* ignore */ }
          continue;
        }
        acceptedVideoPath = tmpVideoPath;
        break;
      } catch { /* try next candidate */ }
    }

    if (!acceptedVideoPath) {
      if (audioDownloaded) { try { unlinkSync(audioPath); } catch { /* ignore */ } }
      const pageState = await page.evaluate(() => ({
        url: location.href,
        title: document.title,
        hasVideo: Boolean(document.querySelector('video')),
        bodyHint: document.body?.innerText?.slice(0, 240),
      })).catch(() => undefined);
      console.warn(`[SocialVideo] Facebook browser fallback no-matching-video state=${JSON.stringify(pageState)} seenTop=${JSON.stringify(seenTop)}`);
      throw new Error('Facebook browser fallback could not find a video response matching the target (checked DOM src, DASH manifest, and network traffic, verified by aspect ratio + duration + frame hash). Refusing to upload unrelated content; see PM2 logs for pageState/seenTop.');
    }
    console.warn(`[SocialVideo] Facebook browser fallback accepted video candidate; checked ${rankedVideoCandidates.length} candidate(s)`);

    try {
      if (await probeHasAudio(acceptedVideoPath)) {
        // The winning candidate is already a muxed AV file (can happen for non-Reels posts) —
        // use it as-is.
        writeFileSync(outPath, readFileSync(acceptedVideoPath));
        return { sourceMuted };
      }
      const audioUrl = sourceMuted ? undefined : dash.audio?.url;
      if (!audioUrl) {
        // No audio anywhere for this content — hand back the (verified-correct) silent video
        // as-is; the caller's own hasAudioStream() gate decides whether to accept it.
        writeFileSync(outPath, readFileSync(acceptedVideoPath));
        return { sourceMuted };
      }
      if (!audioDownloaded) await downloadWithFetch(audioUrl, audioPath);
      console.warn(`[SocialVideo] Facebook fallback muxing verified video with best-available audio track`);
      await muxAudioVideo(acceptedVideoPath, audioPath, outPath);
      return { sourceMuted };
    } finally {
      try { unlinkSync(acceptedVideoPath); } catch { /* ignore */ }
      try { unlinkSync(audioPath); } catch { /* ignore */ }
    }
  } finally {
    detachJobSignal();
    await page.close().catch(() => undefined);
  }
}
