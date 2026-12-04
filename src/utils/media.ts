import axios from 'axios';
import { createWriteStream, existsSync, mkdirSync, statSync, unlinkSync } from 'fs';
import { copyFile, readFile, unlink, writeFile } from 'fs/promises';
import { fileURLToPath } from 'node:url';
import { pipeline } from 'node:stream/promises';
import { spawn } from './jobContext.js';
import { spawn as cleanupSpawn } from 'node:child_process';
import { gunzipSync } from 'zlib';
import puppeteer from 'puppeteer';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);
import path from 'path';
import os from 'os';

const TMP_DIR = path.join(os.tmpdir(), 'zalo-tg');

export interface MediaProbe {
  path: string;
  sizeBytes: number;
  durationSeconds: number;
  formatNames: string[];
  containerBitrateBps?: number;
  video: {
    codec: string;
    profile?: string;
    codecTag?: string;
    pixelFormat?: string;
    width: number;
    height: number;
    fps: number;
    bitrateBps?: number;
  };
  audio?: {
    codec: string;
    profile?: string;
    sampleRate?: number;
    channels?: number;
    channelLayout?: string;
    bitrateBps?: number;
  };
}

export class MediaProbeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaProbeError';
  }
}

interface ProbeChild {
  stdout: { on(event: 'data', listener: (data: unknown) => void): unknown };
  stderr: { on(event: 'data', listener: (data: unknown) => void): unknown };
  on(event: 'close' | 'error', listener: (...args: unknown[]) => void): unknown;
}

export interface MediaProbeDeps {
  spawn: (args: string[]) => ProbeChild;
  statSize?: (inputPath: string) => number;
}

function parseProbeNumber(value: unknown, label: string, positive = false): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const number = Number(value);
  if (!Number.isFinite(number) || (positive && number <= 0)) throw new MediaProbeError(`Invalid ffprobe ${label}`);
  return number;
}

function parseFrameRate(value: unknown): number {
  const text = String(value ?? '');
  const [numeratorText, denominatorText] = text.split('/');
  const numerator = Number(numeratorText);
  const denominator = denominatorText === undefined ? 1 : Number(denominatorText);
  if (!Number.isFinite(numerator) || !Number.isFinite(denominator) || numerator <= 0 || denominator <= 0) {
    throw new MediaProbeError('Invalid ffprobe frame rate');
  }
  return numerator / denominator;
}

function defaultProbeDeps(): MediaProbeDeps {
  return {
    spawn: args => spawn('ffprobe', args, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }) as unknown as ProbeChild,
    statSize: inputPath => statSync(inputPath).size,
  };
}

export async function probeMedia(inputPath: string, overrides?: Partial<MediaProbeDeps>): Promise<MediaProbe> {
  const defaults = defaultProbeDeps();
  const deps = { ...defaults, ...overrides };
  const args = [
    '-v', 'error',
    '-show_entries', 'format=format_name,duration,size,bit_rate:stream=index,codec_type,codec_name,profile,codec_tag_string,pix_fmt,width,height,avg_frame_rate,r_frame_rate,bit_rate,sample_rate,channels,channel_layout',
    '-of', 'json', inputPath,
  ];
  const child = deps.spawn(args);
  let stdout = '';
  let stderr = '';
  const exitCode = await new Promise<number>((resolve, reject) => {
    child.stdout.on('data', data => { stdout += String(data); });
    child.stderr.on('data', data => { stderr += String(data); });
    child.on('close', (...values) => resolve(typeof values[0] === 'number' ? values[0] : -1));
    child.on('error', (...values) => reject(values[0] instanceof Error ? values[0] : new MediaProbeError(String(values[0]))));
  });
  if (exitCode !== 0) throw new MediaProbeError(`ffprobe exit ${exitCode}: ${stderr.slice(-1000)}`);

  let data: { format?: Record<string, unknown>; streams?: Array<Record<string, unknown>> };
  try {
    data = JSON.parse(stdout) as typeof data;
  } catch (error) {
    throw new MediaProbeError(`Invalid ffprobe JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  const format = data.format ?? {};
  const streams = data.streams ?? [];
  const video = streams.find(stream => stream.codec_type === 'video');
  const audio = streams.find(stream => stream.codec_type === 'audio');
  const sizeBytes = deps.statSize?.(inputPath) ?? parseProbeNumber(format.size, 'size', true);
  const durationSeconds = parseProbeNumber(format.duration, 'duration', true);
  const width = parseProbeNumber(video?.width, 'video width', true);
  const height = parseProbeNumber(video?.height, 'video height', true);
  if (!video || !String(video.codec_name ?? '') || sizeBytes === undefined || sizeBytes <= 0 || durationSeconds === undefined || width === undefined || height === undefined) {
    throw new MediaProbeError('ffprobe output has no valid video, size, duration, or dimensions');
  }
  const videoFps = parseFrameRate(video.avg_frame_rate ?? video.r_frame_rate);
  return {
    path: inputPath,
    sizeBytes,
    durationSeconds,
    formatNames: String(format.format_name ?? '').split(',').map(value => value.trim()).filter(Boolean),
    containerBitrateBps: parseProbeNumber(format.bit_rate, 'container bitrate'),
    video: {
      codec: String(video.codec_name ?? ''),
      profile: typeof video.profile === 'string' ? video.profile : undefined,
      codecTag: typeof video.codec_tag_string === 'string' ? video.codec_tag_string : undefined,
      pixelFormat: typeof video.pix_fmt === 'string' ? video.pix_fmt : undefined,
      width,
      height,
      fps: videoFps,
      bitrateBps: parseProbeNumber(video.bit_rate, 'video bitrate'),
    },
    ...(audio ? {
      audio: {
        codec: String(audio.codec_name ?? ''),
        profile: typeof audio.profile === 'string' ? audio.profile : undefined,
        sampleRate: parseProbeNumber(audio.sample_rate, 'audio sample rate'),
        channels: parseProbeNumber(audio.channels, 'audio channels'),
        channelLayout: typeof audio.channel_layout === 'string' ? audio.channel_layout : undefined,
        bitrateBps: parseProbeNumber(audio.bit_rate, 'audio bitrate'),
      },
    } : {}),
  };
}

export interface AudioDecision {
  kind: 'boost' | 'none' | 'invalid-measurement';
  gainDb: number;
  audioCompatible?: boolean;
}

export interface H265RateControl {
  sourceVideoBps: number;
  targetVideoBps: number;
  maxRateBps: number;
  bufferSizeBps: number;
}

export function deriveH265RateControl(
  probe: MediaProbe,
  options: { byteBudget: number; durationSeconds: number },
): H265RateControl {
  const { byteBudget, durationSeconds } = options;
  if (!Number.isFinite(byteBudget) || byteBudget <= 0 || !Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    throw new Error('Invalid H.265 rate-control budget');
  }

  const totalBps = probe.containerBitrateBps && probe.containerBitrateBps > 0
    ? Math.floor(probe.containerBitrateBps)
    : Math.floor(probe.sizeBytes * 8 / probe.durationSeconds);
  const audioBps = !probe.audio
    ? 0
    : probe.audio.bitrateBps && probe.audio.bitrateBps > 0
      ? Math.min(Math.floor(probe.audio.bitrateBps), 128_000)
      : 96_000;
  const sourceVideoBps = probe.video.bitrateBps && probe.video.bitrateBps > 0
    ? Math.floor(probe.video.bitrateBps)
    : totalBps - audioBps;
  const budgetTotalBps = Math.floor(byteBudget * 8 / durationSeconds * 0.97);
  const budgetVideoBps = budgetTotalBps - audioBps;
  const targetVideoBps = Math.floor(Math.min(sourceVideoBps * 0.85, budgetVideoBps * 0.95));
  const maxRateBps = Math.floor(Math.min(sourceVideoBps, budgetVideoBps));

  if (sourceVideoBps <= 0 || targetVideoBps <= 0 || maxRateBps < targetVideoBps) {
    throw new Error('Unable to derive positive H.265 video bitrate');
  }
  return { sourceVideoBps, targetVideoBps, maxRateBps, bufferSizeBps: maxRateBps * 2 };
}

export function decideAudioNormalization(input: {
  hasAudio: boolean;
  inputLufs?: number;
  inputTruePeakDbtp?: number;
}): AudioDecision {
  if (!input.hasAudio) return { kind: 'none', gainDb: 0 };
  const { inputLufs, inputTruePeakDbtp } = input;
  if (!Number.isFinite(inputLufs) || !Number.isFinite(inputTruePeakDbtp)) {
    return { kind: 'invalid-measurement', gainDb: 0 };
  }
  const measuredLufs = inputLufs as number;
  const measuredTruePeakDbtp = inputTruePeakDbtp as number;
  if (measuredLufs >= -20) return { kind: 'none', gainDb: 0 };
  const gainDb = Math.max(0, Math.min(-16 - measuredLufs, 8, -1.5 - measuredTruePeakDbtp));
  return gainDb > 0 ? { kind: 'boost', gainDb } : { kind: 'none', gainDb: 0 };
}

function isCompatibleMp4Video(probe: MediaProbe): boolean {
  const format = probe.formatNames.join(',').toLowerCase();
  const video = probe.video;
  return /(^|,)(mov|mp4)(,|$)/.test(format)
    && video.pixelFormat === 'yuv420p'
    && video.width > 0 && video.height > 0
    && video.width % 2 === 0 && video.height % 2 === 0
    && ((video.codec.toLowerCase() === 'hevc' && video.profile === 'Main' && video.codecTag?.toLowerCase() === 'hvc1')
      || (video.codec.toLowerCase() === 'h264' && ['Baseline', 'Constrained Baseline', 'Main', 'High'].includes(video.profile ?? '') && video.codecTag?.toLowerCase() === 'avc1'));
}

export function isH265PassthroughEligible(probe: MediaProbe, audio: AudioDecision): boolean {
  const audioCompatible = audio.audioCompatible !== false
    && (!probe.audio || (
      probe.audio.codec.toLowerCase() === 'aac'
      && (probe.audio.channels === undefined || probe.audio.channels <= 2)
      && (probe.audio.sampleRate === undefined || probe.audio.sampleRate > 0)
    ));
  return isCompatibleMp4Video(probe)
    && probe.video.codec.toLowerCase() === 'hevc'
    && audio.kind === 'none' && audio.gainDb === 0
    && audioCompatible;
}

export class VideoOversizeError extends Error {
  readonly outputPath: string;
  readonly observedBytes: number;

  constructor(outputPath: string, observedBytes: number) {
    super(`H.265 output exceeded size limit: ${outputPath} (${observedBytes} bytes)`);
    this.name = 'VideoOversizeError';
    this.outputPath = outputPath;
    this.observedBytes = observedBytes;
  }
}

export class VideoCancellationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'VideoCancellationError';
  }
}

interface SizeGuardedChild {
  pid?: number;
  on(event: 'close' | 'error', listener: (...args: unknown[]) => void): SizeGuardedChild;
  kill?: (signal?: NodeJS.Signals | number) => boolean;
}

export interface SizeGuardedFfmpegDeps {
  spawn: (args: string[]) => SizeGuardedChild;
  outputSize: (outputPath: string) => number | undefined;
  killTree: (pid: number) => Promise<void>;
  removeOutput: (outputPath: string) => Promise<void>;
  onClose?: () => void;
}

export async function runSizeGuardedFfmpeg(
  options: { args: string[]; outputPath: string; maxOutputBytes: number },
  deps: SizeGuardedFfmpegDeps,
): Promise<void> {
  const child = deps.spawn(options.args);
  let timer: ReturnType<typeof setInterval> | undefined;
  let closed = false;
  let oversize = false;
  let killPromise: Promise<void> | undefined;
  let killError: Error | undefined;
  let resolveClose!: (code: number | null) => void;
  let rejectClose!: (error: Error) => void;
  const closePromise = new Promise<number | null>((resolve, reject) => {
    resolveClose = resolve;
    rejectClose = reject;
  });

  child.on('close', (...args: unknown[]) => {
    closed = true;
    if (timer) clearInterval(timer);
    deps.onClose?.();
    resolveClose(typeof args[0] === 'number' ? args[0] : null);
  });
  child.on('error', (...args: unknown[]) => {
    if (timer) clearInterval(timer);
    rejectClose(args[0] instanceof Error ? args[0] : new Error(String(args[0])));
  });

  const checkSize = async (): Promise<void> => {
    if (closed || oversize) return;
    const outputSize = deps.outputSize(options.outputPath);
    if (outputSize === undefined || outputSize <= options.maxOutputBytes) return;
    oversize = true;
    if (timer) clearInterval(timer);
    const pid = child.pid;
    killPromise = (async () => {
      if (pid === undefined) {
        killError = new VideoCancellationError('ffmpeg child has no PID after oversize');
        return;
      }
      try {
        await deps.killTree(pid);
      } catch (error) {
        if (!closed) {
          killError = new VideoCancellationError(`Unable to kill ffmpeg process tree: ${error instanceof Error ? error.message : String(error)}`);
          child.kill?.('SIGKILL');
        }
      }
    })();
  };

  timer = setInterval(() => { void checkSize(); }, 250);
  await checkSize();

  let exitCode: number | null;
  try {
    exitCode = await closePromise;
  } catch (error) {
    if (timer) clearInterval(timer);
    await deps.removeOutput(options.outputPath);
    throw error;
  }
  if (timer) clearInterval(timer);
  if (killPromise) await killPromise;
  if (killError) {
    await deps.removeOutput(options.outputPath);
    throw killError;
  }

  const finalSize = deps.outputSize(options.outputPath) ?? 0;
  if (oversize || finalSize > options.maxOutputBytes) {
    await deps.removeOutput(options.outputPath);
    throw new VideoOversizeError(options.outputPath, Math.max(finalSize, options.maxOutputBytes + 1));
  }
  if (exitCode !== 0 || finalSize <= 0) {
    await deps.removeOutput(options.outputPath);
    if (finalSize <= 0) throw new Error(`ffmpeg H.265 NVENC produced a missing or empty output: ${options.outputPath}`);
    throw new Error(`ffmpeg H.265 exited with code ${exitCode ?? 'unknown'}`);
  }
}

/** Download a remote URL to a temp file. Returns the local file path. */
export function sanitizeFileName(name: string, fallback = 'download'): string {
  const safe = name.normalize('NFC').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim().slice(0, 180);
  return /^\.+$/.test(safe) ? '_' : safe || fallback;
}

export function telegramMediaBatches<T>(items: T[], size = 10): T[][] {
  if (!Number.isInteger(size) || size < 2 || size > 10) throw new Error('Album size must be an integer >= 2 and <= 10');
  const batches: T[][] = [];
  for (let i = 0; i < items.length; i += size) batches.push(items.slice(i, i + size));
  return batches;
}

export async function downloadToTemp(url: string, fileName?: string, allowLocalFile = false): Promise<string> {
  if (url.startsWith('file:') && !allowLocalFile) throw new Error('Local file URLs require trusted Telegram Local Bot API');
  mkdirSync(TMP_DIR, { recursive: true });

  // Sanitize filename and add a unique prefix so concurrent downloads
  // with the same logical name (e.g. multiple 'photo.jpg' in a media group)
  // do not overwrite each other.
  const baseName = sanitizeFileName(fileName ?? `download_${Date.now()}`);

  const filePath = path.join(TMP_DIR, `${Date.now()}_${Math.random().toString(36).slice(2, 7)}_${baseName}`);

  try {
    if (url.startsWith('file:')) {
      try { await copyFile(fileURLToPath(url), filePath); }
      catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ENOENT') throw new Error('Local Bot API file is not visible; mount the file at the same absolute path', { cause: err });
        throw err;
      }
    } else {
      const resp = await axios.get<NodeJS.ReadableStream>(url, {
        responseType: 'stream',
        timeout: 30_000,
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ZaloTGBridge/1.0)' },
      });
      await pipeline(resp.data, createWriteStream(filePath));
    }
    if (statSync(filePath).size === 0) throw new Error('Downloaded empty file');
    return filePath;
  } catch (err) {
    await cleanTemp(filePath);
    throw err;
  }
}

export async function downloadToTempFromCandidates(urls: string[], fileName?: string): Promise<string> {
  const errors: unknown[] = [];
  for (const url of new Set(urls.filter(Boolean))) {
    try { return await downloadToTemp(url, fileName); }
    catch (err) { errors.push(err); }
  }
  throw new AggregateError(errors, 'All media download candidates failed');
}

/** Remove a temp file, ignoring errors. */
export async function cleanTemp(filePath: string): Promise<void> {
  try { await unlink(filePath); } catch { /* ignore */ }
}

/**
 * Convert an audio file to M4A (AAC) using ffmpeg.
 * Returns the path to the converted file (caller must clean it up).
 */
export async function convertToM4a(inputPath: string): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });
  const outputPath = path.join(TMP_DIR, `voice_${Date.now()}.m4a`);
  await new Promise<void>((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-y', '-i', inputPath,
      '-c:a', 'aac', '-b:a', '64k', '-ar', '44100',
      '-vn', outputPath,
    ], { windowsHide: true });
    ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`)));
    ff.on('error', reject);
  });
  return outputPath;
}
export interface H265EncodeOptions {
  prefix?: string;
  startSeconds?: number;
  durationSeconds?: number;
  purpose?: 'social' | 'direct-zalo' | 'social-segment' | 'direct-segment' | 'vietsub';
  requireAudio?: boolean;
  maxOutputBytes?: number;
  probe?: MediaProbe;
  allowSourceFallback?: boolean;
  videoFilter?: string;
  outputPath?: string;
  sizeGuardedDeps?: SizeGuardedFfmpegDeps;
  skipAudioBoost?: boolean;
}

export interface H265EncodedResult {
  kind: 'encoded';
  path: string;
  ownership: 'caller';
  probe: MediaProbe;
  outputSizeBytes: number;
  rateControl: H265RateControl;
  audio: AudioDecision;
}

export interface H265PassthroughResult {
  kind: 'passthrough';
  path: string;
  ownership: 'input-owner';
  probe: MediaProbe;
  audio: AudioDecision;
}

export interface H265SourceFallbackResult {
  kind: 'source-fallback';
  path: string;
  ownership: 'input-owner';
  reason: 'predicted-oversize' | 'observed-oversize';
  probe: MediaProbe;
  observedOutputBytes?: number;
  audio: AudioDecision;
}

export type H265EncodeResult = H265EncodedResult | H265PassthroughResult | H265SourceFallbackResult;

export class AudioRequiredError extends Error {
  constructor(inputPath: string) {
    super(`H.265 input has no audio stream: ${inputPath}`);
    this.name = 'AudioRequiredError';
  }
}

export class SegmentOversizeError extends VideoOversizeError {
  readonly startSeconds: number;
  readonly durationSeconds: number;
  readonly maxBytes: number;

  constructor(input: { startSeconds: number; durationSeconds: number; maxBytes: number; observedBytes: number; outputPath: string }) {
    super(input.outputPath, input.observedBytes);
    this.name = 'SegmentOversizeError';
    this.startSeconds = input.startSeconds;
    this.durationSeconds = input.durationSeconds;
    this.maxBytes = input.maxBytes;
  }
}

async function measureAudioLoudness(inputPath: string): Promise<{ inputLufs: number; inputTruePeakDbtp: number } | undefined> {
  return new Promise((resolve) => {
    const ff = spawn('ffmpeg', [
      '-hide_banner', '-nostats', '-i', inputPath,
      '-map', '0:a:0',
      '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json',
      '-f', 'null', 'NUL',
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    ff.stderr.on('data', data => { stderr += String(data); });
    ff.on('close', () => {
      const matches = [...stderr.matchAll(/\{[^{}]*"input_i"[^{}]*\}/g)];
      const json = matches.at(-1)?.[0];
      if (!json) return resolve(undefined);
      try {
        const parsed = JSON.parse(json) as { input_i?: string | number; input_tp?: string | number };
        const inputLufs = parsed.input_i === '-inf' ? Number.NEGATIVE_INFINITY : Number(parsed.input_i);
        const inputTruePeakDbtp = parsed.input_tp === '-inf' ? Number.NEGATIVE_INFINITY : Number(parsed.input_tp);
        resolve({ inputLufs, inputTruePeakDbtp });
      } catch {
        resolve(undefined);
      }
    });
    ff.on('error', () => resolve(undefined));
  });
}

function createDefaultSizeGuardedDeps(stderr: { value: string }): SizeGuardedFfmpegDeps {
  return {
    spawn: args => {
      const child = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      child.stderr.on('data', data => { stderr.value += String(data); });
      return child as unknown as SizeGuardedChild;
    },
    outputSize: outputPath => existsSync(outputPath) ? statSync(outputPath).size : undefined,
    killTree: pid => new Promise((resolve, reject) => {
      const killer = cleanupSpawn('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
      let error = '';
      killer.stderr.on('data', data => { error += String(data); });
      killer.on('close', code => code === 0 ? resolve() : reject(new Error(`taskkill exit ${code}: ${error.slice(-1000)}`)));
      killer.on('error', reject);
    }),
    removeOutput: outputPath => cleanTemp(outputPath),
  };
}

export async function encodeH265(inputPath: string, options: H265EncodeOptions = {}): Promise<H265EncodeResult> {
  mkdirSync(TMP_DIR, { recursive: true });
  const isSegment = options.startSeconds !== undefined || options.durationSeconds !== undefined || options.purpose?.endsWith('-segment');
  const purpose = options.purpose ?? (isSegment ? 'social-segment' : 'social');
  const requireAudio = options.requireAudio ?? false;
  const probe = options.probe ?? await probeMedia(inputPath);
  if (requireAudio && !probe.audio) throw new AudioRequiredError(inputPath);

  const social = (purpose === 'social' || purpose === 'social-segment') && (options.skipAudioBoost ?? !/^(0|false|off)$/i.test(process.env.AUDIO_LOUDNORM_ENABLED?.trim() ?? ''));
  const measured = probe.audio && !social ? await measureAudioLoudness(inputPath) : undefined;
  const audio = {
    ...(social ? { kind: 'none' as const, gainDb: 0 } : decideAudioNormalization({ hasAudio: Boolean(probe.audio), ...measured })),
    audioCompatible: !probe.audio || (
      probe.audio.codec.toLowerCase() === 'aac'
      && (probe.audio.channels === undefined || probe.audio.channels <= 2)
      && (probe.audio.sampleRate === undefined || probe.audio.sampleRate > 0)
    ),
  } satisfies AudioDecision;
  const needsEvenDimensionFilter = probe.video.width % 2 !== 0 || probe.video.height % 2 !== 0;
  const hasVideoFilter = Boolean(options.videoFilter) || needsEvenDimensionFilter;
  const compatibleVideo = isCompatibleMp4Video(probe);
  const canFallbackToSource = compatibleVideo && !options.videoFilter
    && !needsEvenDimensionFilter
    && audio.kind !== 'boost'
    && audio.audioCompatible !== false;
  if (!isSegment && !options.videoFilter && isH265PassthroughEligible(probe, audio)) {
    return { kind: 'passthrough', path: inputPath, ownership: 'input-owner', probe, audio };
  }

  const operationDuration = options.durationSeconds ?? probe.durationSeconds;
  // Incompatible sources must convert even when HEVC grows; never fall back to AV1 to save bytes.
  const defaultMaxOutputBytes = !isSegment && !compatibleVideo
    ? probe.sizeBytes * 2
    : !isSegment && audio.kind === 'boost' ? Math.ceil(probe.sizeBytes * 1.1) : probe.sizeBytes;
  const maxOutputBytes = options.maxOutputBytes ?? defaultMaxOutputBytes;
  const rateControl = deriveH265RateControl(probe, { byteBudget: maxOutputBytes, durationSeconds: operationDuration });
  const prefix = options.prefix?.replace(/[^a-zA-Z0-9._-]/g, '_') || 'video_h265';
  const outputPath = options.outputPath ?? path.join(TMP_DIR, `${prefix}_${Date.now()}_${Math.random().toString(36).slice(2, 8)}.mp4`);
  const audioBitrate = probe.audio?.bitrateBps && probe.audio.bitrateBps > 0
    ? Math.min(Math.floor(probe.audio.bitrateBps), 128_000)
    : 128_000;
  const args = [
    '-y',
    ...(options.startSeconds !== undefined ? ['-ss', String(options.startSeconds)] : []),
    '-i', inputPath,
    ...(options.durationSeconds !== undefined ? ['-t', String(options.durationSeconds)] : []),
    '-map', '0:v:0', '-map', '0:a:0?',
    ...(hasVideoFilter ? ['-vf', options.videoFilter ?? 'scale=trunc(iw/2)*2:trunc(ih/2)*2'] : []),
    '-c:v', 'hevc_nvenc', '-preset', 'p5', '-profile:v', 'main', '-tag:v', 'hvc1',
    '-rc', 'vbr', '-b:v', `${rateControl.targetVideoBps}`, '-maxrate', `${rateControl.maxRateBps}`, '-bufsize', `${rateControl.bufferSizeBps}`,
    '-pix_fmt', 'yuv420p',
    ...(probe.audio ? [
      ...(audio.kind === 'boost' ? ['-af', `volume=${audio.gainDb.toFixed(2)}dB,alimiter=limit=0.841395:attack=5:release=50:level=false`] : []),
      '-c:a', 'aac', '-b:a', `${audioBitrate}`, '-ar', probe.audio.sampleRate === 44100 ? '44100' : '48000', '-ac', '2',
    ] : ['-an']),
    '-movflags', '+faststart', outputPath,
  ];
  const stderr = { value: '' };
  console.log(`[VideoEncode][H265][NVENC] start input=${inputPath} output=${outputPath} purpose=${purpose}`);
  try {
    await runSizeGuardedFfmpeg({ args, outputPath, maxOutputBytes }, options.sizeGuardedDeps ?? createDefaultSizeGuardedDeps(stderr));
  } catch (error) {
    if (error instanceof VideoOversizeError) {
      if (isSegment) {
        throw new SegmentOversizeError({
          startSeconds: options.startSeconds ?? 0,
          durationSeconds: operationDuration,
          maxBytes: maxOutputBytes,
          observedBytes: error.observedBytes,
          outputPath,
        });
      }
      if (options.allowSourceFallback !== false && canFallbackToSource) {
        return { kind: 'source-fallback', path: inputPath, ownership: 'input-owner', reason: 'observed-oversize', probe, observedOutputBytes: error.observedBytes, audio };
      }
      await cleanTemp(outputPath);
      throw error;
    }
    if (error instanceof VideoCancellationError) {
      await cleanTemp(outputPath);
      throw error;
    }
    await cleanTemp(outputPath);
    throw new Error(`ffmpeg H.265 NVENC failed: ${error instanceof Error ? error.message : String(error)}${stderr.value ? ` ${stderr.value.slice(-1000)}` : ''}`);
  }
  const outputSizeBytes = statSync(outputPath).size;
  console.log(`[VideoEncode][H265][NVENC] OK output=${outputPath} size=${outputSizeBytes}`);
  return { kind: 'encoded', path: outputPath, ownership: 'caller', probe, outputSizeBytes, rateControl, audio };
}

/** Compatibility wrapper for callers not yet migrated to structured ownership. */
export async function encodeVideoToH265(inputPath: string, options: H265EncodeOptions = {}): Promise<string> {
  return (await encodeH265(inputPath, options)).path;
}

/** Convert Telegram video sticker/webm to MP4 so Zalo receives motion, not a still thumbnail. */
export async function getVideoInfo(inputPath: string): Promise<{ durationMs: number; width: number; height: number }> {
  return new Promise((resolve, reject) => {
    const ff = spawn('ffprobe', [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-show_entries', 'stream=width,height:format=duration',
      '-of', 'json',
      inputPath,
    ], { windowsHide: true });
    let out = '';
    let err = '';
    ff.stdout.on('data', d => { out += String(d); });
    ff.stderr.on('data', d => { err += String(d); });
    ff.on('close', code => {
      if (code !== 0) return reject(new Error(`ffprobe exit ${code}: ${err}`));
      try {
        const data = JSON.parse(out) as { streams?: Array<{ width?: number; height?: number }>; format?: { duration?: string } };
        const stream = data.streams?.[0] ?? {};
        resolve({
          durationMs: Math.max(0, Math.round(Number(data.format?.duration ?? 0) * 1000)),
          width: stream.width ?? 1280,
          height: stream.height ?? 720,
        });
      } catch (e) { reject(e); }
    });
    ff.on('error', reject);
  });
}

export async function convertToMp4(inputPath: string): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });
  const outputPath = path.join(TMP_DIR, `animation_${Date.now()}.mp4`);
  await new Promise<void>((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-y', '-i', inputPath,
      '-movflags', '+faststart',
      '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '23', '-b:v', '0',
      '-an', outputPath,
    ], { windowsHide: true });
    ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`)));
    ff.on('error', reject);
  });
  return outputPath;
}

/** Render Telegram TGS/Lottie sticker to MP4 using headless Chromium + ffmpeg. */
export async function convertTgsToMp4(inputPath: string): Promise<string> {
  mkdirSync(TMP_DIR, { recursive: true });
  const raw = await readFile(inputPath);
  const jsonText = gunzipSync(raw).toString('utf8');
  const lottieJsonPath = path.join(TMP_DIR, `sticker_${Date.now()}.json`);
  const webmPath = path.join(TMP_DIR, `sticker_${Date.now()}.webm`);
  await writeFile(lottieJsonPath, jsonText, 'utf8');

  const framesDir = path.join(TMP_DIR, `frames_${Date.now()}`);
  mkdirSync(framesDir, { recursive: true });
  const animData = JSON.parse(jsonText) as { fr?: number; ip?: number; op?: number };
  const fps = Math.min(60, Math.max(24, Math.round(animData.fr ?? 30)));
  const startFrame = Math.floor(animData.ip ?? 0);
  const endFrame = Math.ceil(animData.op ?? startFrame + fps * 3);
  const maxFrames = fps * 3;
  const frameCount = Math.min(maxFrames, Math.max(1, endFrame - startFrame));

  const browser = await puppeteer.launch({
    headless: true,
    pipe: true,
    args: ['--disable-gpu', '--disable-dev-shm-usage', '--no-first-run', '--no-default-browser-check'],
  });
  try {
    const page = await browser.newPage();
    await page.setViewport({ width: 512, height: 512, deviceScaleFactor: 1 });
    await page.goto('about:blank');
    await page.addScriptTag({ path: require.resolve('lottie-web/build/player/lottie.min.js') });
    await page.setContent(`<!doctype html><html><body style="margin:0;background:#000;overflow:hidden"><div id="anim" style="width:512px;height:512px"></div></body></html>`);
    await page.evaluate(async (data) => {
      await new Promise<void>((resolve, reject) => {
        const anim = (window as any).lottie.loadAnimation({
          container: document.getElementById('anim'),
          renderer: 'svg',
          loop: false,
          autoplay: false,
          animationData: data,
        });
        (window as any).__tgStickerAnim = anim;
        anim.addEventListener('DOMLoaded', () => resolve());
        anim.addEventListener('data_failed', () => reject(new Error('lottie data_failed')));
      });
    }, animData);

    for (let i = 0; i < frameCount; i++) {
      const frameNo = startFrame + i;
      await page.evaluate((f) => {
        (window as any).__tgStickerAnim.goToAndStop(f, true);
      }, frameNo);
      const framePath = path.join(framesDir, `frame_${String(i + 1).padStart(4, '0')}.png`);
      await page.screenshot({ path: framePath as `${string}.png`, omitBackground: false });
    }
  } finally {
    await browser.close();
    await cleanTemp(lottieJsonPath);
  }

  const outputPath = path.join(TMP_DIR, `animation_${Date.now()}.mp4`);
  await new Promise<void>((resolve, reject) => {
    const ff = spawn('ffmpeg', [
      '-y', '-framerate', String(fps),
      '-i', path.join(framesDir, 'frame_%04d.png'),
      '-movflags', '+faststart',
      '-pix_fmt', 'yuv420p',
      '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2',
      '-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '20', '-b:v', '0',
      '-an', outputPath,
    ], { windowsHide: true });
    ff.on('close', code => code === 0 ? resolve() : reject(new Error(`ffmpeg exit ${code}`)));
    ff.on('error', reject);
  });

  try {
    const { rm } = await import('fs/promises');
    await rm(framesDir, { recursive: true, force: true });
  } catch { /* ignore */ }
  return outputPath;
}

const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp']);
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.avi', '.mkv', '.webm', '.flv']);

/** Guess media type from filename or URL. */
export function detectMediaType(fileNameOrUrl: string): 'image' | 'video' | 'document' {
  const lower = fileNameOrUrl.toLowerCase();
  const ext   = path.extname(lower.split(/[?#]/)[0] ?? '');
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (/\.(jpg|jpeg|png|gif|webp)(\?|$)/.test(lower)) return 'image';
  if (/\.(mp4|mov|avi|mkv|webm)(\?|$)/.test(lower))  return 'video';
  return 'document';
}

