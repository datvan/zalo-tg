import { socialVideoLabel } from './socialVideoUrl.js';
export { extractSocialVideoUrl, extractSocialVideoUrls, extractUnsupportedSocialPostUrl, canonicalSocialVideoKey, socialVideoLabel } from './socialVideoUrl.js';
import { canonicalSocialVideoKey } from './socialVideoUrl.js';
import { existsSync, mkdirSync, readdirSync, statSync, readFileSync, writeFileSync } from 'fs';
import { spawn, jobFetch as fetch, runWithJobSignal, assertJobActive } from './jobContext.js';
import { positiveEnv, dataPath } from './paths.js';
import path from 'path';
import { AudioRequiredError, cleanTemp, encodeH265, probeMedia, SegmentOversizeError, type MediaProbe, type H265EncodeResult } from './media.js';
import { markError, markHealth } from '../health.js';
import { fetchText, downloadBinary } from './tiktokWebFallback.js';
import { downloadTikTokViaBrowser } from './tiktokBrowserFallback.js';
import { downloadThreadsViaBrowser } from './threadsBrowserFallback.js';
import { downloadFacebookViaBrowser, facebookMissingVideoReason } from './facebookBrowserFallback.js';
import { FB_NETSCAPE_COOKIES_PATH, checkFacebookSessionAlive, refreshFacebookCookiesFile } from './facebookBrowserSession.js';
import { ytDlpBinPath } from './ytDlpMaintenance.js';
import { classifyTikTokData, tikTokSkipDetail, SocialVideoSkip } from './socialVideoClassification.js';

const TMP_DIR = process.env.TMP || process.env.TEMP || '/tmp';
const ZALO_MAX_BYTES = positiveEnv('ZALO_VIDEO_MAX_BYTES', 90 * 1024 * 1024);
const ZALO_TARGET_SEGMENT_BYTES = positiveEnv('ZALO_VIDEO_TARGET_BYTES', 85 * 1024 * 1024);
const TELEGRAM_MAX_BYTES = positiveEnv('TELEGRAM_VIDEO_MAX_BYTES', 50 * 1024 * 1024);
const TELEGRAM_TARGET_SEGMENT_BYTES = positiveEnv('TELEGRAM_VIDEO_TARGET_BYTES', 45 * 1024 * 1024);

export function telegramPartCountForSize(size: number): number {
  return size <= TELEGRAM_MAX_BYTES ? 1 : Math.ceil(size / TELEGRAM_TARGET_SEGMENT_BYTES);
}

export function zaloPartCountForSize(size: number): number {
  return size <= ZALO_MAX_BYTES ? 1 : Math.ceil(size / ZALO_TARGET_SEGMENT_BYTES);
}

export async function prepareTelegramVideoPaths(paths: string[], requireAudio = true, skipAudioBoost?: boolean): Promise<string[]> {
  return prepareVideoPaths(paths, TELEGRAM_MAX_BYTES, TELEGRAM_TARGET_SEGMENT_BYTES, 'Telegram', requireAudio, skipAudioBoost);
}

export async function prepareZaloVideoPaths(paths: string[], requireAudio = true, skipAudioBoost?: boolean): Promise<string[]> {
  return prepareVideoPaths(paths, ZALO_MAX_BYTES, ZALO_TARGET_SEGMENT_BYTES, 'Zalo', requireAudio, skipAudioBoost);
}

async function prepareVideoPaths(paths: string[], maxBytes: number, targetBytes: number, label: string, requireAudio: boolean, skipAudioBoost?: boolean): Promise<string[]> {
  const prepared: string[] = [];
  const generated = new Set<string>();
  try {
    for (const inputPath of paths) {
      const size = statSync(inputPath).size;
      if (size <= maxBytes) {
        prepared.push(inputPath);
        continue;
      }
      const probe = await probeMedia(inputPath);
      const parts = await splitVideoBySize(inputPath, probe, Math.ceil(size / targetBytes), maxBytes, label, requireAudio, skipAudioBoost);
      for (const part of parts) generated.add(part);
      prepared.push(...parts);
    }
    return prepared;
  } catch (err) {
    for (const part of generated) await cleanTemp(part);
    throw err;
  }
}
const MAX_QUEUE_PER_THREAD = 10;
const SOCIAL_JOB_TIMEOUT_MS = positiveEnv('SOCIAL_JOB_TIMEOUT_MS', 12 * 60 * 1000);
const SOCIAL_QUEUE_STALE_MS = positiveEnv('SOCIAL_QUEUE_STALE_MS', 15 * 60 * 1000);

let loggedYtDlpBin = false;

function getYtDlpCommand(): { command: string; argsPrefix: string[] } {
  const bin = ytDlpBinPath();
  if (!loggedYtDlpBin) {
    console.log(`[SocialVideo] Using yt-dlp binary: ${bin}`);
    loggedYtDlpBin = true;
  }
  const argsPrefix = process.env.YTDLP_ARGS_PREFIX?.trim() ? process.env.YTDLP_ARGS_PREFIX.split(',').map(s => s.trim()).filter(Boolean) : [];
  return { command: bin, argsPrefix };
}

function facebookCookiesPath(): string | undefined {
  const explicitPath = process.env.FB_COOKIES_PATH?.trim();
  if (explicitPath && existsSync(explicitPath)) return explicitPath;
  return existsSync(FB_NETSCAPE_COOKIES_PATH) ? FB_NETSCAPE_COOKIES_PATH : undefined;
}

function getYtDlpCookiesArgs(url: string): string[] {
  if (/facebook\.com|fb\.watch/i.test(url)) {
    const cookiePath = facebookCookiesPath();
    if (!cookiePath) return [];
    return ['--cookies', cookiePath];
  }
  const tiktokCookiePath = process.env.TIKTOK_COOKIES_PATH?.trim() || dataPath('tiktok-cookies.txt');
  if (/tiktok\.com/i.test(url) && existsSync(tiktokCookiePath)) return ['--cookies', tiktokCookiePath];
  const vkCookiePath = process.env.VK_COOKIES_PATH?.trim() || dataPath('vk-cookies.txt');
  if (/(^|\.)vk\.com|(^|\.)vkvideo\.ru/i.test(new URL(url).hostname) && existsSync(vkCookiePath)) return ['--cookies', vkCookiePath];
  return [];
}

function decodeTikTokEscapedUrl(value: string): string {
  return value.replace(/\\u002F/g, '/').replace(/\\u0026/g, '&');
}

async function downloadTikTokWebFallback(url: string, outPath: string): Promise<void> {
  const html = await fetchText(url);
  const matches = html.match(/https:\\u002F\\u002F[^"']+?mime_type=video_mp4[^"']*/g) ?? [];
  const decoded = [...new Set(matches.map(decodeTikTokEscapedUrl))];
  const videoUrl = decoded.find(u => u.includes('/video/tos/') && u.includes('v16-webapp.tiktok.com')) ?? decoded.find(u => u.includes('/video/tos/')) ?? decoded[0];
  if (!videoUrl) throw new Error('TikTok web fallback found no MP4 URL');
  console.warn('[SocialVideo] TikTok web fallback MP4 URL found');
  await downloadBinary(videoUrl, outPath);
}

async function resolveTikTokOembedVideoUrl(url: string): Promise<string | undefined> {
  const apiUrl = `https://www.tiktok.com/oembed?url=${encodeURIComponent(url)}`;
  const html = await new Promise<string>((resolve, reject) => {
    const p = spawn('node', ['-e', `fetch(process.argv[1]).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exit(1)})`, apiUrl], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => { stdout += String(d); });
    p.stderr.on('data', d => { stderr += String(d); });
    p.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`TikTok oEmbed exit ${code}: ${stderr.slice(-1000)}`)));
    p.on('error', reject);
  });
  const data = JSON.parse(html) as { html?: string };
  const embedHtml = data.html ?? '';
  const id = embedHtml.match(/data-video-id="(\d+)"/i)?.[1] ?? url.match(/\/video\/(\d+)/i)?.[1];
  if (!id) return undefined;
  return `https://www.tiktok.com/player/v1/${id}`;
}


interface QueueItem<T> {
  label: string;
  run: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

export interface SocialVideoMeta {
  platform: string;
  uploader?: string;
  title?: string;
  sourceUrl?: string;
  durationSeconds?: number;
  sizeBytes?: number;
}

export interface SocialVideoDownloadResult {
  paths: string[];
  meta: SocialVideoMeta;
  requireAudio: boolean;
}

const queues = new Map<string, QueueItem<unknown>[]>();
const dedupKeys = new Map<string, number>();
const DEDUP_TTL_MS = 30 * 60 * 1000;
let globalRunning = false;
let accepting = true;
let activeController: AbortController | undefined;
let currentJobStartedAtMs = 0;
let currentJobLabel: string | undefined;

const UPLOAD_ATTACHMENT_TIMEOUT_MS = positiveEnv('ZALO_UPLOAD_ATTACHMENT_TIMEOUT_MS', 120_000);

/**
 * zca-js's uploadAttachment() has no built-in timeout: a stalled Zalo CDN connection
 * (observed as `fetch failed` / `UND_ERR_SOCKET other side closed`) can hang the call
 * indefinitely, wedging the social-video queue and eventually the whole process. Every
 * uploadAttachment() call site should go through this so a stuck upload fails fast into
 * its caller's existing fallback/retry path instead of hanging.
 */
export function withUploadTimeout<T>(promise: Promise<T>, label: string, timeoutMs = UPLOAD_ATTACHMENT_TIMEOUT_MS): Promise<T> {
  return withTimeout(promise, timeoutMs, label);
}

export async function withUploadRetry<T>(
  upload: () => Promise<T>,
  label: string,
  attempts = 3,
  retryDelayMs = 2000,
  timeoutMs = UPLOAD_ATTACHMENT_TIMEOUT_MS,
): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      assertJobActive();
      return await withUploadTimeout(upload(), label, timeoutMs);
    } catch (err) {
      assertJobActive();
      lastErr = err;
      if (attempt >= attempts) break;
      const delayMs = retryDelayMs * attempt;
      console.warn(`[SocialVideo] ${label} failed (${attempt}/${attempts}), retrying in ${delayMs}ms:`, err);
      await new Promise(resolve => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Social video job timeout after ${Math.round(timeoutMs / 1000)}s: ${label}`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

export function startSocialVideoMonitor(): () => void {
  const timer = setInterval(() => {
    if (!globalRunning || !currentJobStartedAtMs) return;
    const age = Date.now() - currentJobStartedAtMs;
    if (age <= SOCIAL_QUEUE_STALE_MS) return;
    const label = currentJobLabel ?? 'unknown';
    const err = new Error(`Social video queue stale after ${Math.round(age / 1000)}s: ${label}`);
    console.error('[SocialVideo][Queue] STALE', err.message);
    markError(err);
    // Keep the slot until adapters settle. The supervisor can recover a permanently stuck SDK call.
}, 60_000);
  timer.unref();
  return () => clearInterval(timer);

}

function pumpQueues(): void {
  if (globalRunning) return;
  const entry = [...queues.entries()].find(([, q]) => q.length > 0);
  if (!entry) return;
  const [threadKey, queue] = entry;
  const item = queue.shift()!;
  if (queue.length === 0) queues.delete(threadKey);
  globalRunning = true;
  currentJobStartedAtMs = Date.now();
  currentJobLabel = item.label;
  const remaining = [...queues.values()].reduce((sum, q) => sum + q.length, 0);
  markHealth({ queueRunning: true, queueLength: remaining, currentJob: item.label, currentJobStartedAt: new Date(currentJobStartedAtMs).toISOString() });
  console.log(`[SocialVideo][Queue] START label=${item.label} thread=${threadKey} remaining=${remaining}`);
  const controller = new AbortController();
  activeController = controller;
  const deadline = setTimeout(() => controller.abort(new Error(`Social video job timeout: ${item.label}`)), SOCIAL_JOB_TIMEOUT_MS);
  // Retain slot until uncancellable SDK calls settle. Never overlap a timed-out worker.
  runWithJobSignal(controller.signal, async () => {
    const result = await item.run();
    controller.signal.throwIfAborted();
    return result;
  })
    .then(item.resolve)
    .catch(err => { console.error(`[SocialVideo][Queue] FAIL label=${item.label}:`, err); markError(err); item.reject(err); })
    .finally(() => {
      clearTimeout(deadline);
      activeController = undefined;
      globalRunning = false;
      currentJobStartedAtMs = 0;
      currentJobLabel = undefined;
      const nextLength = [...queues.values()].reduce((sum, q) => sum + q.length, 0);
      markHealth({ status: 'ok', queueRunning: false, queueLength: nextLength, currentJob: undefined, currentJobStartedAt: undefined });
      pumpQueues();
    });
}

export type SocialVideoAdmission = { accepted: true } | { accepted: false; reason: 'stopping' | 'duplicate' | 'full' };

// Snapshot only: admission can change after an async yield. Acceptance is not delivery or durable receipt persistence.
export function canEnqueueSocialVideo(threadKey: string, dedupKey?: string): SocialVideoAdmission {
  if (!accepting) return { accepted: false, reason: 'stopping' };
  const timestamp = dedupKey ? dedupKeys.get(`${threadKey}:${dedupKey}`) : undefined;
  if (timestamp !== undefined && Date.now() - timestamp <= DEDUP_TTL_MS) return { accepted: false, reason: 'duplicate' };
  if ((queues.get(threadKey)?.length ?? 0) >= MAX_QUEUE_PER_THREAD) return { accepted: false, reason: 'full' };
  return { accepted: true };
}

export function tryEnqueueSocialVideo<T>(threadKey: string, label: string, run: () => Promise<T>, dedupKey?: string):
  { accepted: true; completion: Promise<T | undefined> } | { accepted: false; reason: 'stopping' | 'duplicate' | 'full' } {
  const admission = canEnqueueSocialVideo(threadKey, dedupKey);
  if (!admission.accepted) return admission;
  const now = Date.now();
  for (const [key, ts] of dedupKeys) {
    if (now - ts > DEDUP_TTL_MS) dedupKeys.delete(key);
  }
  const scopedDedupKey = dedupKey ? `${threadKey}:${dedupKey}` : undefined;
  if (scopedDedupKey) dedupKeys.set(scopedDedupKey, now);
  const queue = queues.get(threadKey) ?? [];
  queues.set(threadKey, queue);
  const position = queue.length + (globalRunning ? 1 : 0) + 1;
  markHealth({ queueLength: queue.length + 1 + (globalRunning ? 1 : 0) });
  console.log(`[SocialVideo][Queue] QUEUED label=${label} thread=${threadKey} position=${position}${dedupKey ? ` key=${dedupKey}` : ''}`);
  const completion = new Promise<T | undefined>((resolve, reject) => {
    queue.push({
      label,
      run: run as () => Promise<unknown>,
      // Both resolve and reject must clear the dedup key: it exists to collapse duplicate
      // *concurrent* requests (e.g. the same link posted twice within DEDUP_TTL_MS), not to
      // outlive a single completed attempt. The durable queue's retry-without-throwing path
      // (scheduleRetry) resolves this promise normally on a retryable failure — leaving the
      // key in place after resolve silently dropped every subsequent retry as a "duplicate"
      // until the 30-minute TTL expired, stalling the job indefinitely.
      resolve: ((value: unknown) => {
        if (scopedDedupKey) dedupKeys.delete(scopedDedupKey);
        resolve(value as T | undefined);
      }) as (value: unknown) => void,
      reject: (err: unknown) => {
        if (scopedDedupKey) dedupKeys.delete(scopedDedupKey);
        reject(err);
      },
    });
    pumpQueues();
  });
  return { accepted: true, completion };
}

export function enqueueSocialVideo<T>(threadKey: string, label: string, run: () => Promise<T>, dedupKey?: string): Promise<T | undefined> {
  const result = tryEnqueueSocialVideo(threadKey, label, run, dedupKey);
  if (result.accepted) return result.completion;
  if (result.reason === 'duplicate') {
    console.log(`[SocialVideo][Queue] SKIP duplicate label=${label} thread=${threadKey} key=${dedupKey}`);
    return Promise.resolve(undefined);
  }
  return Promise.reject(new Error(result.reason === 'stopping' ? 'Social video queue stopping' : `Social video queue full for ${threadKey}`));
}

async function hasVideoStream(inputPath: string): Promise<boolean> {
  const out = await new Promise<string>((resolve, reject) => {
    const p = spawn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=codec_type',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      inputPath,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => { stdout += String(d); });
    p.stderr.on('data', d => { stderr += String(d); });
    p.on('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(`ffprobe stream exit ${code}: ${stderr.slice(-1000)}`)));
    p.on('error', reject);
  });
  return out.includes('video');
}


async function hasAudioStream(inputPath: string): Promise<boolean> {
  const out = await new Promise<string>((resolve, reject) => {
    const p = spawn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'a:0',
      '-show_entries', 'stream=codec_type',
      '-of', 'default=noprint_wrappers=1:nokey=1',
      inputPath,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    p.stdout.on('data', d => { stdout += String(d); });
    p.stderr.on('data', d => { stderr += String(d); });
    p.on('close', code => code === 0 ? resolve(stdout.trim()) : reject(new Error(`ffprobe audio exit ${code}: ${stderr.slice(-1000)}`)));
    p.on('error', reject);
  });
  return out.includes('audio');
}

/**
 * Narrow, explicit, operator-invoked escape hatch for a specific known-silent-at-source
 * video (confirmed via yt-dlp + DASH manifest scan + browser network sniffing that
 * Facebook/TikTok/etc. never serves an audio track for it at all — not a download bug).
 * Scoped by canonical key via env var so it never silently weakens the general
 * anti-silent-video guard for anything else. Meant to be set only for the duration of
 * manually clearing one specific stuck job, then unset.
 */
function isSilentUploadAllowed(url: string): boolean {
  const allowed = (process.env.SOCIAL_VIDEO_ALLOW_SILENT_KEYS || '').split(',').map(s => s.trim()).filter(Boolean);
  return allowed.includes(canonicalSocialVideoKey(url));
}

async function normalizeForZalo(inputPath: string, suffix = '', allowSilent = false, skipAudioBoost?: boolean): Promise<H265EncodeResult> {
  const probe = await probeMedia(inputPath);
  if (!probe.audio && !allowSilent) throw new AudioRequiredError(inputPath);
  return encodeH265(inputPath, {
    prefix: `social_zalo${suffix || ''}`,
    purpose: 'social',
    requireAudio: !allowSilent,
    probe,
    allowSourceFallback: true,
    skipAudioBoost,
  });
}

export async function createSocialVideoThumbnail(inputPath: string): Promise<string> {
  const outputPath = path.join(TMP_DIR, `social_thumb_${Date.now()}.jpg`);
  await new Promise<void>((resolve, reject) => {
    const p = spawn('ffmpeg', [
      '-y', '-ss', '0.5', '-i', inputPath,
      '-frames:v', '1',
      '-vf', 'scale=480:-2',
      '-q:v', '4',
      outputPath,
    ], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', d => { stderr += String(d); });
    p.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg thumbnail exit ${code}: ${stderr.slice(-1000)}`)));
    p.on('error', reject);
  });
  return outputPath;
}

async function normalizeSegmentForZalo(inputPath: string, probe: MediaProbe, start: number, duration: number, idx: number, maxBytes: number, requireAudio: boolean, skipAudioBoost?: boolean): Promise<string> {
  const result = await encodeH265(inputPath, {
    prefix: `social_zalo_part${idx}`,
    purpose: 'social-segment',
    requireAudio,
    probe,
    startSeconds: start,
    durationSeconds: duration,
    maxOutputBytes: maxBytes,
    skipAudioBoost,
  });
  if (result.kind !== 'encoded') throw new Error(`Segment encoding returned unexpected result: ${result.kind}`);
  return result.path;
}

async function splitVideoBySize(
  inputPath: string,
  probe: MediaProbe,
  initialParts: number,
  maxBytes: number,
  label: string,
  requireAudio: boolean,
  skipAudioBoost?: boolean,
): Promise<string[]> {
  let parts = Math.max(2, initialParts);
  for (let attempt = 0; attempt < 8; attempt++) {
    const outputs: string[] = [];
    let largestSize = 0;
    const segmentDuration = Math.ceil(probe.durationSeconds / parts);
    try {
      for (let i = 0; i < parts; i++) {
        const start = i * segmentDuration;
        if (start >= probe.durationSeconds) break;
        const out = await normalizeSegmentForZalo(inputPath, probe, start, Math.min(segmentDuration, probe.durationSeconds - start), attempt * parts + i + 1, maxBytes, requireAudio, skipAudioBoost);
        const size = statSync(out).size;
        largestSize = Math.max(largestSize, size);
        outputs.push(out);
        if (size > maxBytes) break;
      }
      if (largestSize <= maxBytes && outputs.length > 0) return outputs;
    } catch (err) {
      for (const output of outputs) await cleanTemp(output);
      if (!(err instanceof SegmentOversizeError)) throw err;
      largestSize = err.observedBytes;
    }
    for (const output of outputs) await cleanTemp(output);
    parts = Math.max(parts + 1, Math.ceil(parts * Math.max(1.5, largestSize / maxBytes) * 1.1));
    console.warn(`[SocialVideo] ${label} split attempt ${attempt + 1} exceeded ${maxBytes} bytes; retrying with ${parts} part(s)`);
  }
  throw new Error(`${label} video could not be split into parts below ${maxBytes} bytes`);
}

function cleanMetaText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value.replace(/\s+/g, ' ').trim();
  return cleaned ? cleaned.slice(0, 160) : undefined;
}

function cleanTitleText(value: unknown): string | undefined {
  const cleaned = cleanMetaText(value);
  if (!cleaned || /^video$/i.test(cleaned)) return undefined;
  return cleaned;
}


function decodeHtmlEntities(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#039;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>');
}

function extractAttr(html: string, name: string): string | undefined {
  const m = html.match(new RegExp(`${name}=["']([^"']+)["']`, 'i'));
  return m ? decodeHtmlEntities(m[1]) : undefined;
}

async function downloadThreadsViaSnapSave(url: string, outPath: string): Promise<void> {
  const base = 'https://snapsave.vn/';
  const headers: Record<string, string> = {
    'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/125 Safari/537.36',
    'accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
    'accept-language': 'vi,en-US;q=0.9,en;q=0.8',
  };
  const home = await fetch(base, { headers, redirect: 'follow' });
  const homeText = await home.text();
  const token = homeText.match(/name=["']_token["']\s+value=["']([^"']+)["']/i)?.[1]
    || homeText.match(/value=["']([^"']+)["']\s+name=["']_token["']/i)?.[1];
  if (!token) throw new Error('SnapSave token not found');
  const cookie = home.headers.get('set-cookie')?.split(',').map(x => x.split(';')[0]).join('; ');
  const postHeaders: Record<string, string> = {
    ...headers,
    'accept': 'application/json, text/javascript, */*; q=0.01',
    'content-type': 'application/x-www-form-urlencoded; charset=UTF-8',
    'origin': 'https://snapsave.vn',
    'referer': base,
    'x-requested-with': 'XMLHttpRequest',
  };
  if (cookie) postHeaders.cookie = cookie;
  const body = new URLSearchParams({ _token: token, platform: 'threads', url });
  const fetchRes = await fetch('https://snapsave.vn/fetch', { method: 'POST', headers: postHeaders, body });
  const fetchTextRes = await fetchRes.text();
  if (!fetchRes.ok) throw new Error(`SnapSave fetch HTTP ${fetchRes.status}: ${fetchTextRes.slice(0, 240)}`);
  let json: any;
  try { json = JSON.parse(fetchTextRes); } catch { throw new Error(`SnapSave fetch non-JSON: ${fetchTextRes.slice(0, 240)}`); }
  if (!json?.status) throw new Error(`SnapSave fetch failed: ${String(json?.message || fetchTextRes).slice(0, 240)}`);
  const resultHtml = String(json.data || json.html || json.result || '');
  const videoFormMatch = resultHtml.match(/<form[^>]+name=["']media-download-[^"']+["'][\s\S]*?<\/form>/i);
  const videoForm = videoFormMatch?.[0];
  if (!videoForm) throw new Error('SnapSave media-download form not found');
  const mediaToken = extractAttr(videoForm.match(/name=["']_token["'][^>]*>/i)?.[0] || '', 'value') || token;
  const username = extractAttr(videoForm.match(/name=["']username["'][^>]*>/i)?.[0] || '', 'value') || '';
  const actionType = extractAttr(videoForm.match(/name=["']action_type["'][^>]*>/i)?.[0] || '', 'value') || 'download';
  const selectMatch = videoForm.match(/<select[^>]+name=["']url["'][\s\S]*?<\/select>/i)?.[0] || videoForm;
  const encryptedUrl = extractAttr(selectMatch.match(/<option[^>]+value=["'][^"']+["'][^>]*>/i)?.[0] || '', 'value');
  if (!encryptedUrl) throw new Error('SnapSave encrypted media URL not found');
  const mediaBody = new URLSearchParams({ _token: mediaToken, username, action_type: actionType, url: encryptedUrl });
  const mediaRes = await fetch('https://snapsave.vn/media-download', { method: 'POST', headers: postHeaders, body: mediaBody, redirect: 'follow' });
  if (!mediaRes.ok) {
    const errText = await mediaRes.text().catch(() => '');
    throw new Error(`SnapSave media-download HTTP ${mediaRes.status}: ${errText.slice(0, 240)}`);
  }
  const buf = Buffer.from(await mediaRes.arrayBuffer());
  if (buf.length < 1024 * 32) throw new Error(`SnapSave media-download too small: ${buf.length}`);
  writeFileSync(outPath, buf);
  console.warn(`[SocialVideo] SnapSave Threads fallback downloaded bytes=${buf.length}`);
}

async function downloadTikTokViaTikwm(url: string, outPath: string): Promise<void> {
  const api = `https://tikwm.com/api/?url=${encodeURIComponent(url)}`;
  const text = await new Promise<string>((resolve, reject) => {
    const p = spawn('node', ['-e', `fetch(process.argv[1],{headers:{'user-agent':'Mozilla/5.0','accept':'application/json'}}).then(r=>r.text()).then(t=>process.stdout.write(t)).catch(e=>{console.error(e);process.exit(1)})`, api], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', d => { stdout += String(d); });
    p.stderr.on('data', d => { stderr += String(d); });
    p.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`TikWM API exit ${code}: ${stderr.slice(-500)}`)));
    p.on('error', reject);
  });
  const j = JSON.parse(text) as Record<string, any>;
  if (Number(j.code) !== 0 || !j.data) throw new Error(`TikWM API failed code=${j.code} msg=${j.msg || j.message || ''}`);
  const d = j.data as Record<string, any>;
  const candidates = [d.play, d.wmplay, d.hdplay, d.download, d.play_addr?.url_list?.[0], d.video?.play_addr?.url_list?.[0]].filter((x: any) => typeof x === 'string' && /^https?:\/\//.test(x));
  const picked = candidates[0];
  if (!picked) throw new Error('TikWM API returned no MP4 URL');
  console.warn(`[SocialVideo] TikWM fallback URL found id=${d.id || ''} duration=${d.duration || ''} title=${String(d.title || '').slice(0,80)}`);
  await downloadBinary(picked, outPath);
}

async function downloadTikTokDirectFromExistingInfo(infoPath: string, outPath: string): Promise<void> {
  const data = JSON.parse(readFileSync(infoPath, 'utf8')) as Record<string, any>;
  const formats = Array.isArray(data.formats) ? data.formats : [];
  const candidates = formats
    .filter((f: any) => String(f.url || '').startsWith('http') && String(f.ext || '').includes('mp4'))
    .sort((a: any, b: any) => {
      const ah = /^h264/i.test(String(a.vcodec || '')) ? 1 : 0;
      const bh = /^h264/i.test(String(b.vcodec || '')) ? 1 : 0;
      if (ah !== bh) return bh - ah;
      return Number(b.filesize || b.filesize_approx || b.tbr || 0) - Number(a.filesize || a.filesize_approx || a.tbr || 0);
    });
  const picked = candidates[0];
  if (!picked?.url) throw new Error('TikTok existing info fallback found no media URL');
  console.warn(`[SocialVideo] TikTok existing-info fallback URL found format=${picked.format_id || ''} codec=${picked.vcodec || ''} size=${picked.filesize || picked.filesize_approx || ''}`);
  await downloadBinary(String(picked.url), outPath);
}

async function downloadTikTokDirectFromInfo(url: string, outPath: string): Promise<void> {
  const { command, argsPrefix } = getYtDlpCommand();
  const args = [...argsPrefix, ...getYtDlpCookiesArgs(url), '--dump-single-json', '--no-playlist', '--no-warnings', '--skip-download', url];
  const json = await new Promise<string>((resolve, reject) => {
    const p = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = ''; let stderr = '';
    p.stdout.on('data', d => { stdout += String(d); });
    p.stderr.on('data', d => { stderr += String(d); });
    p.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`TikTok info direct exit ${code}: ${stderr.slice(-1000)}`)));
    p.on('error', reject);
  });
  const data = JSON.parse(json) as Record<string, any>;
  const formats = Array.isArray(data.formats) ? data.formats : [];
  const candidates = formats
    .filter((f: any) => String(f.url || '').startsWith('http') && String(f.ext || '').includes('mp4'))
    .sort((a: any, b: any) => Number(b.filesize || b.filesize_approx || b.tbr || 0) - Number(a.filesize || a.filesize_approx || a.tbr || 0));
  const picked = candidates.find((f: any) => /^h264/i.test(String(f.vcodec || ''))) || candidates[0];
  if (!picked?.url) throw new Error('TikTok info direct fallback found no media URL');
  console.warn(`[SocialVideo] TikTok direct-info fallback URL found format=${picked.format_id || ''} size=${picked.filesize || picked.filesize_approx || ''}`);
  await downloadBinary(String(picked.url), outPath);
}

async function fetchSocialVideoMeta(url: string): Promise<SocialVideoMeta> {
  const platform = socialVideoLabel(url);
  try {
    const { command, argsPrefix } = getYtDlpCommand();
    const args = [
      ...argsPrefix,
      ...getYtDlpCookiesArgs(url),
      '--dump-single-json',
      '--no-playlist',
      '--no-warnings',
      '--skip-download',
      url,
    ];
    const json = await new Promise<string>((resolve, reject) => {
      const p = spawn(command, args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
      let stdout = '';
      let stderr = '';
      p.stdout.on('data', d => { stdout += String(d); });
      p.stderr.on('data', d => { stderr += String(d); });
      p.on('close', code => code === 0 ? resolve(stdout) : reject(new Error(`yt-dlp metadata exit ${code}: ${stderr.slice(-1000)}`)));
      p.on('error', reject);
    });
    const data = JSON.parse(json) as Record<string, unknown>;
    return {
      platform,
      uploader: cleanMetaText(data.uploader) ?? cleanMetaText(data.channel) ?? cleanMetaText(data.creator) ?? cleanMetaText(data.uploader_id),
      title: cleanTitleText(data.title) ?? cleanTitleText(data.fulltitle) ?? cleanMetaText(data.description),
    };
  } catch (err) {
    console.warn('[SocialVideo] Metadata fetch failed:', err);
    return { platform };
  }
}

function formatDuration(seconds?: number): string | undefined {
  if (!Number.isFinite(seconds) || !seconds || seconds <= 0) return undefined;
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

function formatSize(bytes?: number): string | undefined {
  if (!Number.isFinite(bytes) || !bytes || bytes <= 0) return undefined;
  return `${(bytes / 1024 / 1024).toFixed(2)}MB`;
}

function formatSharer(uploader?: string): string | undefined {
  const clean = cleanMetaText(uploader);
  if (!clean) return undefined;
  if (clean.startsWith('@')) return clean;
  if (/^[A-Za-z0-9._-]{2,64}$/.test(clean)) return `@${clean}`;
  return clean;
}

export function formatSocialVideoCaption(meta: SocialVideoMeta, partLabel?: string): string {
  const title = cleanTitleText(meta.title) ?? 'Video';
  const platform = cleanMetaText(meta.platform);
  const headingBase = platform ? `${title} - ${platform}` : title;
  const lines = [
    `📘 ${partLabel ? `[${partLabel}] ` : ''}${headingBase}`,
    formatDuration(meta.durationSeconds) ? `⏱️ ${formatDuration(meta.durationSeconds)}` : undefined,
    formatSize(meta.sizeBytes) ? `💾 ${formatSize(meta.sizeBytes)}` : undefined,
    meta.sourceUrl ? `🔗 ${meta.sourceUrl}` : undefined,
    formatSharer(meta.uploader) ? `👤 Chia sẻ bởi: ${formatSharer(meta.uploader)}` : undefined,
  ].filter(Boolean) as string[];
  return lines.join('\n').slice(0, 1000);
}

function metaFromInfoJson(data: Record<string, unknown>, platform: string): SocialVideoMeta {
  return {
    platform,
    uploader: cleanMetaText(data.uploader) ?? cleanMetaText(data.channel) ?? cleanMetaText(data.creator) ?? cleanMetaText(data.uploader_id),
    title: cleanTitleText(data.title) ?? cleanTitleText(data.fulltitle) ?? cleanMetaText(data.description),
  };
}

export async function downloadSocialVideo(url: string, skipAudioBoost?: boolean): Promise<SocialVideoDownloadResult> {
  mkdirSync(TMP_DIR, { recursive: true });
  const jobId = Date.now();
  const outBase = `social_${jobId}`;
  const outTpl = path.join(TMP_DIR, `${outBase}.%(ext)s`);
  const { command, argsPrefix } = getYtDlpCommand();
  const commonArgs = [
    ...argsPrefix,
    ...getYtDlpCookiesArgs(url),
    '--no-playlist',
    '--no-warnings',
    '--merge-output-format', 'mp4',
    '--write-info-json',
    '-o', outTpl,
  ];
  const isFacebook = /facebook\.com|fb\.watch/i.test(url);
  const isThreads = /threads\.(?:com|net)/i.test(url);
  // Facebook extraction can return feed-neighbor media under the requested post's metadata.
  const formats = isFacebook ? [] : [
    // TikTok sometimes labels HEVC/bytevc1 formats as AAC but downloads video-only.
    // Prefer progressive H264 MP4 with real audio first; only then try muxed/fallback formats.
    'b[vcodec^=h264][acodec!=none][height<=720][ext=mp4]/b[vcodec^=h264][acodec!=none][ext=mp4]/b[acodec!=none][ext=mp4]',
    'b[vcodec!=none][acodec!=none][ext=mp4]/best[vcodec!=none][acodec!=none]',
    'bv*[vcodec!=none][ext=mp4]+ba[acodec!=none]/bv*[vcodec!=none]+ba[acodec!=none]',
    'bestvideo[vcodec!=none]+bestaudio/best',
  ];
  const tryDownload = (targetUrl: string, format: string, attempt: number) => new Promise<void>((resolve, reject) => {
    console.log(`[SocialVideo][Download] yt-dlp start url=${targetUrl} attempt=${attempt} format=${format}`);
    const attemptTpl = path.join(TMP_DIR, `${outBase}.f${attempt}.%(ext)s`);
    const p = spawn(command, [...commonArgs.filter((v, i, a) => !(v === '-o' || a[i-1] === '-o')), '-o', attemptTpl, '-f', format, targetUrl], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    p.stderr.on('data', d => { stderr += String(d); });
    p.on('close', code => { if(code===0){ console.log(`[SocialVideo][Download] yt-dlp OK url=${targetUrl} format=${format}`); resolve(); } else { console.error(`[SocialVideo][Download] yt-dlp FAIL code=${code} url=${targetUrl} format=${format} stderr=${stderr.slice(-1000)}`); reject(new Error(`yt-dlp exit ${code}: ${stderr.slice(-4000)}`)); } });
    p.on('error', reject);
  });

  let rawPath: string | undefined;
  let facebookSourceMuted = false;
  let threadsSilentPath: string | undefined;
  let downloadErr: unknown;
  let ytdlpHadUsableAv = false;
  const rounds = /tiktok\.com/i.test(url) ? 4 : 1;
  outer: for (let round = 0; round < rounds; round++) {
    if (round > 0) {
      const delayMs = 1500 + round * 1000;
      console.warn(`[SocialVideo] TikTok retry round ${round + 1}/${rounds} after no audio+video; delay=${delayMs}ms`);
      await new Promise(r => setTimeout(r, delayMs));
    }
    for (const [fmtIndex, format] of formats.entries()) {
      const attempt = round * formats.length + fmtIndex;
      try {
        await tryDownload(url, format, attempt);
        const nowCandidates = readdirSync(TMP_DIR).filter(name => name.startsWith(`${outBase}.f${attempt}.`)).map(name => path.join(TMP_DIR, name));
        for (const candidate of nowCandidates.filter(x => x.toLowerCase().endsWith('.mp4')).sort((a,b)=>statSync(b).size-statSync(a).size)) {
          const hasVideo = await hasVideoStream(candidate);
          const hasAudio = await hasAudioStream(candidate);
          console.log(`[SocialVideo][Download] post-format candidate=${candidate} video=${hasVideo} audio=${hasAudio}`);
          if (hasVideo && hasAudio) { rawPath = candidate; ytdlpHadUsableAv = true; downloadErr = undefined; break outer; }
        }
        downloadErr = undefined;
        console.warn(`[SocialVideo] yt-dlp format produced no audio+video; trying next format: ${format}`);
      } catch (err) {
        downloadErr = err;
        console.warn(`[SocialVideo] yt-dlp format failed, retrying if possible: ${format}`, err);
      }
    }
  }
  if ((downloadErr || isFacebook || isThreads) && !rawPath) {
    const fallbackPath = path.join(TMP_DIR, `${outBase}.mp4`);
    if (isFacebook) {
      console.warn('[SocialVideo] Facebook requires source-verified browser download');
      const facebookResult = await downloadFacebookViaBrowser(url, fallbackPath, ambiguous => facebookMissingVideoReason(url, ambiguous,
        async () => (await checkFacebookSessionAlive()).alive && await refreshFacebookCookiesFile(),
        () => new Promise<string>((resolve, reject) => {
          const p = spawn(command, [...argsPrefix, ...getYtDlpCookiesArgs(url), '--no-playlist', '--skip-download', '--dump-single-json', url], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
          let stderr = '';
          p.stderr.on('data', d => { stderr += String(d); });
          p.on('close', code => resolve(code === 0 ? '' : stderr));
          p.on('error', reject);
        }),
      ));
      facebookSourceMuted = facebookResult.sourceMuted;
      if (facebookSourceMuted) console.warn('[SocialVideo] Facebook confirmed muted source; allowing verified video without audio');
    } else if (isThreads) {
      console.warn('[SocialVideo] Threads yt-dlp unsupported/failed; retrying browser MP4 fallback');
      try {
        const threadsResult = await downloadThreadsViaBrowser(url, fallbackPath);
        if (threadsResult.sourceAudio === false) threadsSilentPath = fallbackPath;
      } catch (err) {
        await cleanTemp(fallbackPath);
        assertJobActive();
        console.warn('[SocialVideo] Threads browser fallback failed:', err);
      }
    } else {
      if (!/tiktok\.com/i.test(url)) throw downloadErr;
      try {
        const data = await fetchText(url);
        const reason = classifyTikTokData(data);
        if (reason) throw new SocialVideoSkip(reason, tikTokSkipDetail(data));
      } catch (err) {
        if (err instanceof SocialVideoSkip) throw err;
        assertJobActive();
      }
      console.warn(`[SocialVideo] TikTok yt-dlp failed (${String(downloadErr).slice(0, 240)}); continuing to TikTok fallback chain`);
      try {
        await downloadTikTokViaBrowser(url, fallbackPath);
        const hasVideo = await hasVideoStream(fallbackPath);
        const hasAudio = await hasAudioStream(fallbackPath);
        console.log(`[SocialVideo][Download] initialBrowserFallback=${fallbackPath} video=${hasVideo} audio=${hasAudio}`);
        if (hasVideo && hasAudio) rawPath = fallbackPath;
      } catch (err) {
        if (err instanceof SocialVideoSkip) throw err;
        console.warn('[SocialVideo] initial TikTok browser fallback failed:', err);
      }
    }
  }

  const candidates = readdirSync(TMP_DIR)
    .filter(name => name.startsWith(`${outBase}.`))
    .map(name => path.join(TMP_DIR, name));
  const mediaCandidates = candidates.filter(name => !name.endsWith('.info.json'));
  const infoPath = candidates.find(name => name.endsWith('.info.json'));
  const sortedMediaCandidates = mediaCandidates.sort((a, b) => statSync(b).size - statSync(a).size);
  let allowSilent = facebookSourceMuted || isSilentUploadAllowed(url);
  if (!rawPath) for (const candidate of sortedMediaCandidates) {
    const hasVideo = await hasVideoStream(candidate);
    const hasAudio = await hasAudioStream(candidate);
    const candidateSilent = allowSilent || candidate === threadsSilentPath;
    console.log(`[SocialVideo][Download] fallback candidate=${candidate} video=${hasVideo} audio=${hasAudio}${candidateSilent ? ' (silent upload allowed)' : ''}`);
    if (hasVideo && (hasAudio || candidateSilent)) {
      allowSilent = candidateSilent;
      rawPath = candidate;
      break;
    }
  }
  if (!rawPath && /tiktok\.com/i.test(url) && infoPath) {
    const directExistingPath = path.join(TMP_DIR, `${outBase}.direct-existing.mp4`);
    console.warn('[SocialVideo] yt-dlp output had no audio+video; retrying TikTok existing info-json direct URL fallback');
    try {
      await downloadTikTokDirectFromExistingInfo(infoPath, directExistingPath);
      candidates.push(directExistingPath);
      const hasVideo = await hasVideoStream(directExistingPath);
      const hasAudio = await hasAudioStream(directExistingPath);
      console.log(`[SocialVideo][Download] directExisting=${directExistingPath} video=${hasVideo} audio=${hasAudio}`);
      if (hasVideo && hasAudio) rawPath = directExistingPath;
    } catch (err) {
      console.warn('[SocialVideo] TikTok existing-info fallback failed:', err);
    }
  }
  if (!rawPath && /tiktok\.com/i.test(url)) {
    const directPath = path.join(TMP_DIR, `${outBase}.direct.mp4`);
    console.warn('[SocialVideo] retrying TikTok direct-info fallback via fresh extractor');
    try {
      await downloadTikTokDirectFromInfo(url, directPath);
      candidates.push(directPath);
      const hasVideo = await hasVideoStream(directPath);
      const hasAudio = await hasAudioStream(directPath);
      console.log(`[SocialVideo][Download] directInfo=${directPath} video=${hasVideo} audio=${hasAudio}`);
      if (hasVideo && hasAudio) rawPath = directPath;
    } catch (err) {
      console.warn('[SocialVideo] TikTok direct-info fallback failed:', err);
    }
  }
  if (!rawPath && /tiktok\.com/i.test(url)) {
    const fallbackPath = path.join(TMP_DIR, `${outBase}.browser.mp4`);
    console.warn('[SocialVideo] retrying TikTok browser fallback');
    try {
      await downloadTikTokViaBrowser(url, fallbackPath);
      candidates.push(fallbackPath);
      const hasVideo = await hasVideoStream(fallbackPath);
      const hasAudio = await hasAudioStream(fallbackPath);
      console.log(`[SocialVideo][Download] browserFallback=${fallbackPath} video=${hasVideo} audio=${hasAudio}`);
      if (hasVideo && hasAudio) rawPath = fallbackPath;
    } catch (err) {
      if (err instanceof SocialVideoSkip) throw err;
      console.warn('[SocialVideo] TikTok browser fallback failed:', err);
    }
  }
  if (!rawPath && isThreads) {
    const snapSavePath = path.join(TMP_DIR, `${outBase}.snapsave.mp4`);
    console.warn('[SocialVideo] retrying Threads SnapSave fallback');
    try {
      await downloadThreadsViaSnapSave(url, snapSavePath);
      candidates.push(snapSavePath);
      const hasVideo = await hasVideoStream(snapSavePath);
      const hasAudio = await hasAudioStream(snapSavePath);
      console.log(`[SocialVideo][Download] snapSaveThreads=${snapSavePath} video=${hasVideo} audio=${hasAudio}`);
      if (hasVideo && hasAudio) rawPath = snapSavePath;
    } catch (err) {
      await cleanTemp(snapSavePath);
      console.warn('[SocialVideo] SnapSave Threads fallback failed:', err);
    }
  }

  if (!rawPath && /tiktok\.com/i.test(url)) {
    const tikwmPath = path.join(TMP_DIR, `${outBase}.tikwm.mp4`);
    console.warn('[SocialVideo] retrying TikTok TikWM API fallback');
    try {
      await downloadTikTokViaTikwm(url, tikwmPath);
      candidates.push(tikwmPath);
      const hasVideo = await hasVideoStream(tikwmPath);
      const hasAudio = await hasAudioStream(tikwmPath);
      console.log(`[SocialVideo][Download] tikwmFallback=${tikwmPath} video=${hasVideo} audio=${hasAudio}`);
      if (hasVideo && hasAudio) rawPath = tikwmPath;
    } catch (err) {
      console.warn('[SocialVideo] TikWM fallback failed:', err);
    }
  }

  if (!rawPath) {
    for (const candidate of candidates) await cleanTemp(candidate);
    throw new Error(`yt-dlp/direct/browser did not create audio+video output for ${outBase}; refusing silent upload`);
  }

  let meta: SocialVideoMeta | undefined;
  if (infoPath) {
    try {
      const json = await import('fs').then(fs => fs.readFileSync(infoPath, 'utf8'));
      meta = metaFromInfoJson(JSON.parse(json) as Record<string, unknown>, socialVideoLabel(url));
      console.log('[SocialVideo] Metadata:', JSON.stringify(meta));
    } catch (err) {
      console.warn('[SocialVideo] Info JSON metadata parse failed:', err);
    }
  }
  meta ??= isFacebook ? { platform: socialVideoLabel(url), title: 'Video' } : await fetchSocialVideoMeta(url);
  if (!meta.title && !meta.uploader) meta = { ...meta, title: url };
  meta = { ...meta, sourceUrl: url };

  let outPath: string | undefined;
  let returnedSourcePath: string | undefined;
  try {
    console.log(`[SocialVideo][Normalize] start raw=${rawPath}${allowSilent ? ' (silent upload allowed)' : ''}`);
    const normalized = await normalizeForZalo(rawPath, '', allowSilent, skipAudioBoost);
    outPath = normalized.path;
    if (normalized.kind !== 'encoded') returnedSourcePath = normalized.path;
    console.log(`[SocialVideo][Normalize] OK out=${outPath} size=${statSync(outPath).size}`);
    if (!allowSilent && !(await hasAudioStream(outPath))) throw new Error(`Normalized social video has no audio stream; refusing to upload silent video: ${outPath}`);
    const durationSeconds = normalized.probe.durationSeconds;
    const paths = [outPath];
    meta = {
      ...meta,
      durationSeconds,
      sizeBytes: statSync(outPath).size,
    };
    return { paths, meta, requireAudio: !allowSilent };
  } finally {
    for (const candidate of candidates) {
      if (candidate !== returnedSourcePath) await cleanTemp(candidate);
    }
  }
}

export async function stopSocialVideoQueue(deadlineMs = 20_000): Promise<void> {
  accepting = false;
  for (const queue of queues.values()) for (const item of queue) item.reject(new Error('Queue stopped; durable job retained'));
  queues.clear();
  activeController?.abort(new Error('Bridge stopping'));
  const until = Date.now() + deadlineMs;
  while (globalRunning && Date.now() < until) await new Promise(resolve => setTimeout(resolve, 50));
}
