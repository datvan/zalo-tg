import { createHash } from 'crypto';
import { createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'fs';
import path from 'path';
import { assertJobActive, ownJobAttempt, assertJobAttempt } from './jobContext.js';
import { dataPath, positiveEnv } from './paths.js';
import { writeJson } from './atomicJson.js';
import { canonicalSocialVideoKey, socialVideoLabel } from './socialVideoUrl.js';
import { normalizeMessageId } from './messageId.js';

export type DurableSocialVideoJobStatus = 'pending' | 'running' | 'done' | 'failed' | 'skipped';

export interface DurableSocialVideoJob {
  deliveryVersion?: 2;
  id: string;
  source: 'telegram' | 'zalo';
  target: 'telegram' | 'zalo';
  sourceMessageId: string;
  topicId: number;
  text: string;
  url: string;
  canonicalKey: string;
  label: string;
  zaloId: string;
  threadType: number;
  status: DurableSocialVideoJobStatus;
  attempts: number;
  maxAttempts: number;
  createdAt: string;
  updatedAt: string;
  lastError?: string;
  doneAt?: string;
  skippedAt?: string;
  skipNoticeAt?: string;
  skipReason?: 'duplicate' | 'not-video' | 'unavailable';
  retryHistory?: Array<{ at: string; reason: string; additionalAttempts: number }>;
  operatorHold?: { at: string; reason: string };
  mirrorSource?: boolean;
  telegramPartCount?: number;
  sourcePartCount?: number;
  sentParts?: Record<string, { clientId: string; result?: unknown; referenceUrl?: string; sentAt: string }>;
  sourceSentParts?: Record<string, { clientId: string; result?: unknown; referenceUrl?: string; sentAt: string }>;
  acknowledgement?: { marker: string; messageId: string; sentAt: string };
  partManifest?: Array<{ index: number; sizeBytes: number; sha256?: string }>;
  telegramPartManifest?: Array<{ index: number; sizeBytes: number; sha256?: string }>;
  zaloPartManifest?: Array<{ index: number; sizeBytes: number; sha256?: string }>;
  audioLoudnormTarget?: number | null;
}
export interface CreateDurableSocialVideoJobInput {
  source: 'telegram' | 'zalo';
  target: 'telegram' | 'zalo';
  sourceMessageId: string | number;
  topicId: number;
  text: string;
  url: string;
  zaloId: string;
  threadType: number;
  mirrorSource?: boolean;
}

const MAX_ATTEMPTS = positiveEnv('SOCIAL_VIDEO_DURABLE_MAX_ATTEMPTS', 5);
const QUEUE_DIR = process.env.SOCIAL_VIDEO_QUEUE_DIR
  ? path.resolve(process.env.SOCIAL_VIDEO_QUEUE_DIR)
  : dataPath('social-video-queue');

function ensureQueueDir(): void { mkdirSync(QUEUE_DIR, { recursive: true }); }
function hash(value: string): string { return createHash('sha1').update(value).digest('hex').slice(0, 16); }
function jobPath(id: string): string { return path.join(QUEUE_DIR, `${id}.json`); }

function writeJob(job: DurableSocialVideoJob): void {
  assertJobAttempt(job.id, job.attempts);
  writeJson(jobPath(job.id), job);
}

export function hasSocialVideoDeliveryReceipts(job: DurableSocialVideoJob): boolean {
  if (job.source !== 'zalo' || job.target !== 'telegram' || job.mirrorSource !== true) return false;
  const telegramIndices = job.telegramPartManifest?.map(part => part.index)
    ?? Array.from({ length: job.telegramPartCount ?? 0 }, (_, index) => index);
  const zaloIndices = job.zaloPartManifest?.map(part => part.index)
    ?? Array.from({ length: job.sourcePartCount ?? 0 }, (_, index) => index);
  return telegramIndices.length > 0 && zaloIndices.length > 0
    && telegramIndices.every(index => normalizeMessageId(job.sentParts?.[String(index)]?.clientId) !== null)
    && zaloIndices.every(index => normalizeMessageId(job.sourceSentParts?.[String(index)]?.clientId) !== null);
}

export function recordSocialVideoJobAcknowledgement(id: string, marker: string, messageId: unknown): DurableSocialVideoJob | undefined {
  const job = getSocialVideoJob(id);
  const normalizedId = normalizeMessageId(messageId);
  if (!job || !normalizedId || !hasSocialVideoDeliveryReceipts(job) || !['running', 'done'].includes(job.status)) return job;
  const next = { ...job, acknowledgement: { marker, messageId: normalizedId, sentAt: new Date().toISOString() }, updatedAt: new Date().toISOString() };
  writeJob(next);
  return next;
}

function readJobFile(filePath: string): DurableSocialVideoJob | undefined {
  try {
    const job = JSON.parse(readFileSync(filePath, 'utf8')) as DurableSocialVideoJob & { target?: 'telegram' | 'zalo' };
    if (!job.target && job.source === 'telegram') {
      job.target = 'zalo';
    }
    return job as DurableSocialVideoJob;
  } catch (err) {
    console.warn('[SocialVideo][DurableQueue] bad job file:', filePath, err);
    return undefined;
  }
}

export function socialVideoJobId(input: Pick<CreateDurableSocialVideoJobInput, 'source' | 'target' | 'sourceMessageId' | 'topicId' | 'url'>): string {
  return `${input.source}-${input.target}-${input.topicId}-${String(input.sourceMessageId)}-${hash(canonicalSocialVideoKey(input.url))}`;
}

export function socialVideoJobPartClientId(jobId: string, partIndex: number): string {
  const bucket = BigInt(`0x${hash(`${jobId}:${partIndex}`).slice(0, 10)}`) % 100_000_000_000n;
  return String(1_700_000_000_000n + bucket);
}

export function getSocialVideoJob(id: string): DurableSocialVideoJob | undefined {
  const filePath = jobPath(id);
  return existsSync(filePath) ? readJobFile(filePath) : undefined;
}

export function createDurableSocialVideoJob(input: CreateDurableSocialVideoJobInput): DurableSocialVideoJob {
  ensureQueueDir();
  const id = socialVideoJobId(input);
  const existing = getSocialVideoJob(id);
  if (existing) return existing;
  if (existsSync(jobPath(id))) throw new Error(`Invalid durable job; original preserved: ${id}`);
  const now = new Date().toISOString();
  const job: DurableSocialVideoJob = {
    id,
    deliveryVersion: 2,
    source: input.source,
    target: input.target,
    sourceMessageId: String(input.sourceMessageId),
    topicId: input.topicId,
    text: input.text,
    url: input.url,
    canonicalKey: canonicalSocialVideoKey(input.url),
    label: socialVideoLabel(input.url),
    zaloId: input.zaloId,
    threadType: input.threadType,
    status: 'pending',
    attempts: 0,
    maxAttempts: MAX_ATTEMPTS,
    createdAt: now,
    updatedAt: now,
    mirrorSource: input.mirrorSource ?? false,
  };
  writeJob(job);
  return job;
}

export function beginSocialVideoJob(id: string): DurableSocialVideoJob | undefined {
  const job = getSocialVideoJob(id);
  if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'skipped') return job;
  if (job.operatorHold) return job;
  if (job.attempts >= job.maxAttempts) {
    const failed = { ...job, status: 'failed' as const, updatedAt: new Date().toISOString(), lastError: job.lastError ?? `Maximum attempts exceeded (${job.maxAttempts})` };
    writeJob(failed);
    return failed;
  }
  assertJobActive();
  assertJobAttempt(id, job.attempts);
  ownJobAttempt(id, job.attempts + 1);
  const next = { ...job, status: 'running' as const, attempts: job.attempts + 1, updatedAt: new Date().toISOString(), lastError: undefined };
  writeJob(next);
  return next;
}

export function completeSocialVideoJob(id: string): DurableSocialVideoJob | undefined {
  const job = getSocialVideoJob(id);
  if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'skipped') return job;
  if (job.deliveryVersion === 2) {
    const telegramCount = job.telegramPartManifest?.length ?? job.telegramPartCount ?? (job.source === 'zalo' ? job.partManifest?.length : undefined);
    const zaloCount = job.zaloPartManifest?.length ?? job.sourcePartCount ?? (job.source === 'telegram' ? job.partManifest?.length : undefined);
    const telegramRequired = job.target === 'telegram' || job.mirrorSource;
    const zaloRequired = job.target === 'zalo' || job.mirrorSource;
    if (telegramRequired && (!telegramCount || !Array.from({ length: telegramCount }, (_, i) => job.sentParts?.[String(i)]).every(Boolean))) return job;
    if (zaloRequired && (!zaloCount || !Array.from({ length: zaloCount }, (_, i) => job.sourceSentParts?.[String(i)]).every(Boolean))) return job;
  }
  const hasAllParts = (parts: Record<string, unknown> | undefined, manifest: Array<{ index: number }> | undefined, fallbackCount: number | undefined): boolean => {
    if (manifest?.length) return manifest.every(part => Boolean(parts?.[String(part.index)]));
    if (fallbackCount === undefined) return true;
    return Array.from({ length: fallbackCount }, (_, index) => Boolean(parts?.[String(index)])).every(Boolean);
  };
  if (job.partManifest?.length || job.telegramPartManifest?.length || job.zaloPartManifest?.length || job.telegramPartCount !== undefined || job.sourcePartCount !== undefined) {
    const sentParts = job.sentParts ?? {};
    const sourceSentParts = job.sourceSentParts ?? {};
    if (job.mirrorSource === true) {
      const telegramManifest = job.telegramPartManifest ?? (job.source === 'zalo' ? job.partManifest : undefined);
      const zaloManifest = job.zaloPartManifest ?? (job.source === 'telegram' ? job.partManifest : undefined);
      if (!hasAllParts(sentParts, telegramManifest, job.telegramPartCount) || !hasAllParts(sourceSentParts, zaloManifest, job.sourcePartCount)) return job;
    } else if (!hasAllParts(sentParts, job.telegramPartManifest ?? job.partManifest, job.telegramPartCount)) {
      return job;
    }
  }
  const now = new Date().toISOString();
  const next = { ...job, status: 'done' as const, updatedAt: now, doneAt: now, lastError: undefined };
  writeJob(next);
  return next;
}

export function skipSocialVideoJob(id: string, reason: NonNullable<DurableSocialVideoJob['skipReason']> = 'duplicate', notice = false): DurableSocialVideoJob | undefined {
  const job = getSocialVideoJob(id);
  if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'skipped') return job;
  const now = new Date().toISOString();
  const next = { ...job, status: 'skipped' as const, skippedAt: now, skipReason: reason, ...(notice && !job.skipNoticeAt ? { skipNoticeAt: now } : {}), updatedAt: now, lastError: undefined };
  writeJob(next);
  return next;
}

export function markSocialVideoJobPartDone(id: string, partIndex: number, clientId: string, result: unknown, referenceUrl?: string): DurableSocialVideoJob | undefined {
  const job = getSocialVideoJob(id);
  if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'skipped') return job;
  if (job.sentParts?.[String(partIndex)]) return job;
  const next = {
    ...job,
    sentParts: { ...(job.sentParts ?? {}), [String(partIndex)]: { clientId, result, ...(referenceUrl ? { referenceUrl } : {}), sentAt: new Date().toISOString() } },
    updatedAt: new Date().toISOString(),
  };
  writeJob(next);
  return next;
}

export function markSocialVideoJobSourcePartDone(id: string, partIndex: number, clientId: string, result: unknown, referenceUrl?: string): DurableSocialVideoJob | undefined {
  const job = getSocialVideoJob(id);
  if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'skipped') return job;
  if (job.sourceSentParts?.[String(partIndex)]) return job;
  const next = {
    ...job,
    sourceSentParts: { ...(job.sourceSentParts ?? {}), [String(partIndex)]: { clientId, result, ...(referenceUrl ? { referenceUrl } : {}), sentAt: new Date().toISOString() } },
    updatedAt: new Date().toISOString(),
  };
  writeJob(next);
  return next;
}

export function setSocialVideoJobPartManifest(id: string, partManifest: Array<{ index: number; sizeBytes: number; sha256?: string }>, resetSentParts = false): DurableSocialVideoJob | undefined {
  const job = getSocialVideoJob(id);
  if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'skipped') return job;
  const next = {
    ...job,
    partManifest,
    zaloPartManifest: partManifest,
    ...(resetSentParts ? { sentParts: undefined, sourceSentParts: undefined } : {}),
    updatedAt: new Date().toISOString(),
  };
  writeJob(next);
  return next;
}

export function setSocialVideoJobPartManifests(
  id: string,
  telegramPartManifest: Array<{ index: number; sizeBytes: number; sha256?: string }>,
  zaloPartManifest: Array<{ index: number; sizeBytes: number; sha256?: string }>,
  resetTelegramParts = false,
  resetZaloParts = false,
): DurableSocialVideoJob | undefined {
  const job = getSocialVideoJob(id);
  if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'skipped') return job;
  const next = {
    ...job,
    partManifest: zaloPartManifest,
    telegramPartManifest,
    zaloPartManifest,
    ...(resetTelegramParts ? { sentParts: undefined } : {}),
    ...(resetZaloParts ? { sourceSentParts: undefined } : {}),
    updatedAt: new Date().toISOString(),
  };
  writeJob(next);
  return next;
}


export function setSocialVideoJobPartCounts(id: string, telegramPartCount: number, sourcePartCount: number): DurableSocialVideoJob | undefined {
  const job = getSocialVideoJob(id);
  if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'skipped') return job;
  const next = { ...job, telegramPartCount, sourcePartCount, updatedAt: new Date().toISOString() };
  writeJob(next);
  return next;
}

export function setSocialVideoJobAudioTarget(id: string, target: number | null): DurableSocialVideoJob | undefined {
  const job = getSocialVideoJob(id);
  if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'skipped') return job;
  const next = { ...job, audioLoudnormTarget: target, updatedAt: new Date().toISOString() };
  writeJob(next);
  return next;
}

export async function buildSocialVideoJobPartManifest(paths: string[]): Promise<Array<{ index: number; sizeBytes: number; sha256: string }>> {
  return Promise.all(paths.map(async (filePath, index) => {
    const sha256 = await new Promise<string>((resolve, reject) => {
      const hashStream = createHash('sha256');
      const input = createReadStream(filePath);
      input.on('error', reject);
      input.on('data', chunk => hashStream.update(chunk));
      input.on('end', () => resolve(hashStream.digest('hex')));
    });
    return { index, sizeBytes: statSync(filePath).size, sha256 };
  }));
}

export function hasSocialVideoJobPartManifestMismatch(job: DurableSocialVideoJob, current: Array<{ index: number; sizeBytes: number; sha256?: string }>): boolean {
  const previous = job.partManifest;
  if (!previous?.length) return false;
  if (current.length !== previous.length) return true;
  return previous.some((part, index) => {
    const next = current[index];
    return !next || part.index !== next.index || part.sizeBytes !== next.sizeBytes || part.sha256 !== next.sha256;
  });
}

export function failSocialVideoJob(id: string, err: unknown): DurableSocialVideoJob | undefined {
  const job = getSocialVideoJob(id);
  if (!job || job.status === 'done' || job.status === 'failed' || job.status === 'skipped') return job;
  const next = { ...job, status: (job.attempts >= job.maxAttempts ? 'failed' : 'pending') as DurableSocialVideoJobStatus, updatedAt: new Date().toISOString(), lastError: err instanceof Error ? err.message : String(err) };
  writeJob(next);
  return next;
}

export function holdSocialVideoJob(id: string, reason: string): DurableSocialVideoJob | undefined {
  if (!reason.trim()) throw new Error('Operator hold requires a reason');
  const job = getSocialVideoJob(id);
  if (!job || (job.status !== 'pending' && job.status !== 'running')) return job;
  const next = { ...job, operatorHold: { at: new Date().toISOString(), reason }, updatedAt: new Date().toISOString() };
  writeJob(next);
  return next;
}

export function listSocialVideoJobs(): DurableSocialVideoJob[] {
  ensureQueueDir();
  return readdirSync(QUEUE_DIR)
    .filter(name => name.endsWith('.json'))
    .map(name => readJobFile(path.join(QUEUE_DIR, name)))
    .filter((job): job is DurableSocialVideoJob => !!job)
    .sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

export function listReplayableSocialVideoJobs(): DurableSocialVideoJob[] {
  return listSocialVideoJobs().filter(job => !job.operatorHold && (job.status === 'pending' || job.status === 'running'));
}

export function releaseSocialVideoJobHold(id: string, reason: string): DurableSocialVideoJob | undefined {
  if (!reason.trim()) throw new Error('Releasing operator hold requires a reason');
  const job = getSocialVideoJob(id);
  if (!job?.operatorHold || !['pending', 'running'].includes(job.status)) return job;
  const next = { ...job, status: 'pending' as const, operatorHold: undefined, lastError: reason, updatedAt: new Date().toISOString() };
  writeJob(next);
  return next;
}

/** Explicit operator retry. Receipts survive; completed jobs never reopen. */
export function retryFailedSocialVideoJob(id: string, additionalAttempts: number, reason: string): DurableSocialVideoJob | undefined {
  if (!Number.isSafeInteger(additionalAttempts) || additionalAttempts < 1 || additionalAttempts > 5 || !reason.trim()) throw new Error('Retry requires reason and 1..5 additional attempts');
  const job = getSocialVideoJob(id);
  if (!job || job.status !== 'failed') return job;
  const at = new Date().toISOString();
  const next = { ...job, status: 'pending' as const, maxAttempts: job.attempts + additionalAttempts, updatedAt: at,
    retryHistory: [...(job.retryHistory ?? []), { at, reason, additionalAttempts }] };
  writeJob(next);
  return next;
}

export function retrySkippedSocialVideoJob(id: string, reason: string): DurableSocialVideoJob | undefined {
  if (!reason.trim()) throw new Error('Retry requires a reason');
  const job = getSocialVideoJob(id);
  if (!job || job.status !== 'skipped') return job;
  const at = new Date().toISOString();
  const next = { ...job, status: 'pending' as const, maxAttempts: job.attempts + 1, updatedAt: at,
    skippedAt: undefined, skipReason: undefined,
    retryHistory: [...(job.retryHistory ?? []), { at, reason, additionalAttempts: 1 }] };
  writeJob(next);
  return next;
}
