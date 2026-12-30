import { jobFetch as fetch, bindPageToJob } from './jobContext.js';
import { createWriteStream } from 'fs';
import { Readable } from 'stream';
import { pipeline } from 'stream/promises';
import puppeteer from 'puppeteer';
import { dataPath } from './paths.js';

export interface ThreadsVideoCandidate {
  src: string;
  top: number;
  left: number;
  width: number;
  height: number;
  viewportHeight: number;
}

/** Pick media from the target post viewport; never guess from feed downloads. */
export function selectThreadsTargetVideo(candidates: readonly ThreadsVideoCandidate[]): string | undefined {
  return candidates
    .filter(candidate => candidate.src && candidate.width > 0 && candidate.height > 0
      && candidate.top < candidate.viewportHeight && candidate.top + candidate.height > 0)
    .sort((a, b) => a.top - b.top || a.left - b.left)[0]?.src;
}

export function threadsSourceAudio(scripts: readonly string[], postUrl: string, selectedVideo: string): boolean | undefined {
  let shortcode: string | undefined;
  try {
    const parsed = new URL(postUrl);
    if (parsed.protocol !== 'https:' || !['threads.com', 'www.threads.com', 'threads.net', 'www.threads.net'].includes(parsed.hostname) || parsed.port || parsed.username || parsed.password) return undefined;
    shortcode = parsed.pathname.match(/^\/@[^/]+\/post\/([A-Za-z0-9_-]+)\/?$/)?.[1];
  } catch { return undefined; }
  if (!shortcode) return undefined;
  const matches: Array<{ id: string; audio: boolean | undefined; ownsVideo: boolean }> = [];
  const childMatches: Array<boolean | undefined> = [];
  const visit = (value: unknown): void => {
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value)) { value.forEach(visit); return; }
    const item = value as Record<string, unknown>;
    if (item.code === shortcode && item.media_type === 2) {
      const id = typeof item.pk === 'string' ? item.pk : '';
      const fullId = typeof item.id === 'string' ? item.id : '';
      const versions = Array.isArray(item.video_versions) ? item.video_versions : [];
      const ownsVideo = versions.some(version => {
        if (!version || typeof version !== 'object') return false;
        const url = (version as Record<string, unknown>).url;
        try { return typeof url === 'string' && new URL(url).href === new URL(selectedVideo).href; } catch { return false; }
      });
      const info = item.text_post_app_info as { share_info?: { reposted_post?: unknown } } | undefined;
      matches.push({ id: id && (fullId === id || fullId.startsWith(`${id}_`)) && !info?.share_info?.reposted_post ? id : '', audio: typeof item.has_audio === 'boolean' ? item.has_audio : undefined, ownsVideo });
    }
    if (item.code === shortcode && item.media_type !== 2) {
      const info = item.text_post_app_info as { share_info?: { quoted_attachment_post?: unknown }; linked_inline_media?: unknown } | undefined;
      const candidates = [
        ...(Array.isArray(item.carousel_media) ? item.carousel_media : []),
        info?.share_info?.quoted_attachment_post,
        info?.linked_inline_media,
      ];
      for (const candidate of candidates) {
        if (!candidate || typeof candidate !== 'object') continue;
        const media = candidate as Record<string, unknown>;
        if (media.media_type !== 2 || !Array.isArray(media.video_versions)) continue;
        if (media.video_versions.some(version => version && typeof version === 'object' && (version as Record<string, unknown>).url === selectedVideo)) {
          childMatches.push(typeof media.has_audio === 'boolean' ? media.has_audio : undefined);
        }
      }
    }
    for (const [key, child] of Object.entries(item)) {
      if (!['quoted_post', 'quoted_attachment_post', 'reposted_post', 'relatedPosts', 'carousel_media', 'linked_inline_media'].includes(key)) visit(child);
    }
  };
  for (const script of scripts) {
    try { visit(JSON.parse(script)); } catch { /* Ignore non-JSON scripts. */ }
  }
  if (!matches.length) {
    if (!childMatches.length || childMatches.some(audio => audio === undefined)) return undefined;
    return childMatches.every(audio => audio === childMatches[0]) ? childMatches[0] : undefined;
  }
  if (matches.some(match => !match.id || !match.ownsVideo || match.audio === undefined)) return undefined;
  const first = matches[0];
  return matches.every(match => match.id === first.id && match.audio === first.audio) ? first.audio : undefined;
}

async function downloadWithFetch(url: string, outPath: string): Promise<void> {
  const res = await fetch(url, {
    headers: {
      'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/125 Safari/537.36',
      'referer': 'https://www.threads.com/',
      'range': 'bytes=0-',
    },
  });
  if (!res.ok || !res.body) throw new Error(`Threads video fetch failed: ${res.status} ${res.statusText}`);
  await pipeline(Readable.fromWeb(res.body as never), createWriteStream(outPath));
}

export async function downloadThreadsViaBrowser(url: string, outPath: string): Promise<{ sourceAudio: boolean | undefined }> {
  const browser = await puppeteer.launch({
    headless: true,
    userDataDir: dataPath('threads-profile'),
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--autoplay-policy=no-user-gesture-required', '--restore-last-session'],
  });
  let detachJobSignal = () => {};
  try {
    const page = await browser.newPage();
    detachJobSignal = bindPageToJob(page);
    await page.setUserAgent('Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Version/17.0 Mobile/15E148 Safari/604.1');
    await page.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    const seen: Array<{ url: string; len: number; ct: string }> = [];
    page.on('response', async (res) => {
      const u = res.url();
      const h = res.headers();
      const ct = h['content-type'] ?? '';
      const len = Number(h['content-length'] ?? 0);
      if (/video|octet-stream/i.test(ct) && /cdninstagram|fbcdn|threads/i.test(u)) {
        seen.push({ url: u, len, ct });
      }
    });
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 60000 });
    let candidate: string | undefined;
    for (let i = 0; i < 8 && !candidate; i++) {
      const videos = await page.evaluate(() => {
        const viewportHeight = window.innerHeight;
        return [...document.querySelectorAll('video')].map(video => {
          const rect = video.getBoundingClientRect();
          if (rect.top < viewportHeight && rect.bottom > 0) {
            video.muted = true;
            void video.play().catch(() => undefined);
          }
          return {
            src: video.currentSrc || video.src,
            top: rect.top,
            left: rect.left,
            width: rect.width,
            height: rect.height,
            viewportHeight,
          };
        });
      }).catch(() => [] as ThreadsVideoCandidate[]);
      candidate = selectThreadsTargetVideo(videos);
      if (!candidate) await new Promise(r => setTimeout(r, 750));
    }
    if (!candidate) throw new Error(`Threads browser fallback could not find target video in the visible post; networkCandidates=${seen.length}`);
    console.warn(`[SocialVideo] Threads browser fallback selected target viewport video; networkCandidates=${seen.length}`);
    const scripts = await page.evaluate(() => [...document.querySelectorAll('script[type="application/json"]')].map(script => script.textContent ?? ''));
    const finalUrl = page.url();
    let validNavigation = false;
    try {
      const initial = new URL(url);
      const final = new URL(finalUrl);
      const validHost = (value: URL) => value.protocol === 'https:' && ['threads.com', 'www.threads.com', 'threads.net', 'www.threads.net'].includes(value.hostname) && !value.port && !value.username && !value.password;
      const initialPost = initial.pathname.match(/^\/@[^/]+\/post\/([A-Za-z0-9_-]+)\/?$/)?.[1];
      const finalPost = final.pathname.match(/^\/@[^/]+\/post\/([A-Za-z0-9_-]+)\/?$/)?.[1];
      validNavigation = validHost(initial) && validHost(final) && !!finalPost && (initialPost === finalPost || /^\/share\/[A-Za-z0-9_-]+\/?$/.test(initial.pathname));
    } catch { /* Invalid navigation cannot establish source identity. */ }
    const sourceAudio = validNavigation ? threadsSourceAudio(scripts, finalUrl, candidate) : undefined;
    console.warn(`[SocialVideo] Threads navigation target=${finalUrl}`);
    console.warn(`[SocialVideo] Threads selected video source audio=${sourceAudio ?? 'unknown'}`);
    await downloadWithFetch(candidate, outPath);
    return { sourceAudio };
  } finally {
    detachJobSignal();
    await browser.close().catch(() => undefined);
  }
}
