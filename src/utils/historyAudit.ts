import type { ZaloAPI } from '../zalo/types.js';
import type { DurableSocialVideoJob } from './durableSocialVideoQueue.js';
import { canonicalSocialVideoKey, extractSocialPostUrls } from './socialVideoUrl.js';
import { normalizeMessageId } from './messageId.js';

export type HistoryMessage = { threadId: string; isSelf: boolean; data: { msgId: string; cliMsgId: string; realMsgId?: string; msgType?: string; quote?: { globalMsgId?: string | number; cliMsgId?: string | number }; ts: string; content: unknown } };
type HistoryApi = Pick<ZaloAPI, 'listener'>;
const busy = new WeakSet<object>();
const timedOut = new WeakSet<object>();

export interface HistoryAuditRequest {
  id: string;
  topicId: number;
  from: string;
  to: string;
  backfill?: boolean;
}

export function validateHistoryAuditRequest(value: unknown): HistoryAuditRequest {
  const r = value as HistoryAuditRequest | null;
  if (!r || typeof r.id !== 'string' || !/^[a-zA-Z0-9-]{1,64}$/.test(r.id)
    || !Number.isSafeInteger(r.topicId) || r.topicId <= 0
    || typeof r.from !== 'string' || typeof r.to !== 'string'
    || !/(Z|[+-]\d\d:\d\d)$/.test(r.from) || !/(Z|[+-]\d\d:\d\d)$/.test(r.to)
    || !Number.isFinite(Date.parse(r.from)) || !Number.isFinite(Date.parse(r.to))
    || Date.parse(r.from) >= Date.parse(r.to) || Date.parse(r.to) - Date.parse(r.from) > 86400000) {
    throw new Error('Expected id, group topicId, and an explicit timezone range of at most 24 hours');
  }
  if (r.backfill !== undefined && typeof r.backfill !== 'boolean') throw new Error('Invalid backfill flag');
  return { id: r.id, topicId: r.topicId, from: r.from, to: r.to, ...(r.backfill ? { backfill: true } : {}) };
}

export async function collectGroupHistory(
  getApi: () => HistoryApi | null,
  groupId: string,
  from: string,
  signal: AbortSignal,
  limits: { pages: number; pageTimeoutMs: number; maxMessages?: number } = { pages: 10, pageTimeoutMs: 5000 },
) {
  const api = getApi();
  const maxMessages = limits.maxMessages ?? 2000;
  if (!api) throw new Error('Zalo is not connected');
  const listener = api.listener;
  if (busy.has(listener)) throw new Error('A history audit is already running');
  if (timedOut.has(listener)) throw new Error('Previous history request timed out; wait for a new Zalo connection');
  busy.add(listener);
  const messages = new Map<string, HistoryMessage>();
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let pages = 0;
  let stop = 'page-limit';
  let oldest: number | undefined;
  const pageStats: Array<{ page: number; received: number; targetGroup: number; targetAtOrAfterFrom: number; oldest: string | null; newest: string | null }> = [];
  try {
    for (; pages < limits.pages;) {
      if (getApi() !== api || signal.aborted) { stop = 'connection-changed'; break; }
      let batch: HistoryMessage[];
      try {
        batch = await new Promise<HistoryMessage[]>((resolve, reject) => {
          const cleanup = () => {
            clearTimeout(timer);
            listener.removeListener('old_messages', received);
            listener.removeListener('closed', closed);
            signal.removeEventListener('abort', aborted);
          };
          const received = (items: HistoryMessage[], type: number) => {
            if (type !== 1) return;
            cleanup(); resolve(items);
          };
          const closed = () => { cleanup(); reject(new Error('connection-changed')); };
          const aborted = () => { timedOut.add(listener); cleanup(); reject(new Error('cancelled')); };
          const timer = setTimeout(() => {
            timedOut.add(listener);
            cleanup(); reject(new Error('timeout'));
          }, limits.pageTimeoutMs);
          listener.on('old_messages', received);
          listener.on('closed', closed);
          signal.addEventListener('abort', aborted, { once: true });
          try { listener.requestOldMessages(1, cursor); }
          catch { cleanup(); reject(new Error('request-failed')); }
        });
      } catch (error) { stop = (error as Error).message; break; }
      pages++;
      if (getApi() !== api || signal.aborted) { stop = 'connection-changed'; break; }
      if (!batch.length) { stop = 'empty-page'; break; }
      const boundedBatch = batch.slice(0, 2000);
      const timestamps = boundedBatch.map(m => Number(m.data.ts)).filter(ts => Number.isFinite(ts) && ts > 0);
      const targetBatch = boundedBatch.filter(m => String(m.threadId) === groupId);
      pageStats.push({ page: pages, received: batch.length, targetGroup: targetBatch.length,
        targetAtOrAfterFrom: targetBatch.filter(m => Number(m.data.ts) >= Date.parse(from)).length,
        oldest: timestamps.length ? new Date(Math.min(...timestamps)).toISOString() : null,
        newest: timestamps.length ? new Date(Math.max(...timestamps)).toISOString() : null });
      for (const message of boundedBatch) {
        const ts = Number(message.data.ts);
        if (Number.isFinite(ts) && ts > 0) oldest = Math.min(oldest ?? ts, ts);
        if (String(message.threadId) !== groupId) continue;
        const id = normalizeMessageId(message.data.msgId) ?? normalizeMessageId(message.data.cliMsgId);
        if (!id || messages.has(id)) continue;
        if (messages.size >= maxMessages) break;
        messages.set(id, message);
      }
      // Group batches have no verified date ordering; an old item cannot end the scan.
      const next = normalizeMessageId(batch.at(-1)?.data.msgId);
      if (!next || cursors.has(next)) { stop = 'cursor-stalled'; break; }
      cursors.add(next); cursor = next;
      if (messages.size >= maxMessages || batch.length > 2000) { stop = 'message-limit'; break; }
    }
  } finally { busy.delete(listener); }
  return {
    messages: [...messages.values()], pages, stop, pageStats,
    oldestObserved: oldest === undefined ? null : new Date(oldest).toISOString(),
    coverage: 'unverified' as const,
  };
}

export function countHistoryLinkOccurrences(messages: HistoryMessage[], request: HistoryAuditRequest, groupId: string) {
  const occurrences = new Map<string, Set<string>>();
  for (const message of messages) {
    const ts = Number(message.data.ts);
    if (String(message.threadId) !== groupId || !Number.isFinite(ts) || ts < Date.parse(request.from) || ts > Date.parse(request.to)) continue;
    const id = normalizeMessageId(message.data.realMsgId) ?? normalizeMessageId(message.data.msgId) ?? normalizeMessageId(message.data.cliMsgId);
    if (!id) continue;
    const text = typeof message.data.content === 'string' ? message.data.content : JSON.stringify(message.data.content) ?? '';
    for (const url of extractSocialPostUrls(text)) {
      const ids = occurrences.get(url) ?? new Set<string>();
      ids.add(id);
      occurrences.set(url, ids);
    }
  }
  return [...occurrences].map(([url, ids]) => ({ url, count: ids.size, messageIds: [...ids] }));
}

export function reconcileHistoryLinks(
  messages: HistoryMessage[], request: HistoryAuditRequest, groupId: string,
  jobs: DurableSocialVideoJob[], getMapping: (id: string) => number | undefined,
) {
  const contentOf = (m: HistoryMessage) => typeof m.data.content === 'string' ? m.data.content : JSON.stringify(m.data.content) ?? '';
  const responseOwners = new Map<string, string>();
  for (const job of jobs.filter(j => j.source === 'zalo' && j.zaloId === groupId && j.topicId === request.topicId)) {
    if (job.acknowledgement?.messageId) responseOwners.set(job.acknowledgement.messageId, job.sourceMessageId);
    for (const part of Object.values(job.sourceSentParts ?? {})) {
      const result = part.result as { msgId?: unknown; message?: { msgId?: unknown } } | undefined;
      const id = normalizeMessageId(result?.msgId) ?? normalizeMessageId(result?.message?.msgId);
      if (id) responseOwners.set(id, job.sourceMessageId);
    }
  }
  const responses = messages.filter(m => String(m.threadId) === groupId && m.isSelf
    && m.data.msgType === 'chat.video.msg' && extractSocialPostUrls(contentOf(m)).length > 0);
  const used = new Set<string>();
  return [...messages].sort((a, b) => Number(a.data.ts) - Number(b.data.ts)).flatMap(message => {
    const ts = Number(message.data.ts);
    if (String(message.threadId) !== groupId || !Number.isFinite(ts) || ts < Date.parse(request.from) || ts > Date.parse(request.to)) return [];
    if (responses.includes(message) || (message.isSelf && /^(?:Không tải được video; cần kiểm tra lại:\nhttps?:\/\/|Đã gửi video\n\[bridge-video:[^\]\r\n]+\]\nhttps?:\/\/)/.test(contentOf(message)))) return [];
    const ids = [message.data.realMsgId, message.data.msgId, message.data.cliMsgId].map(normalizeMessageId).filter((id): id is string => id !== null);
    const content = typeof message.data.content === 'string' ? message.data.content : JSON.stringify(message.data.content);
    return extractSocialPostUrls(content ?? '').map(url => {
      const key = canonicalSocialVideoKey(url);
      const response = responses.find(m => {
        const responseKey = `${m.data.msgId}:${key}`;
        if (used.has(responseKey) || Number(m.data.ts) < ts || !extractSocialPostUrls(contentOf(m)).some(u => canonicalSocialVideoKey(u) === key)) return false;
        const owner = responseOwners.get(m.data.msgId);
        if (owner && !ids.includes(owner)) return false;
        const quote = normalizeMessageId(m.data.quote?.globalMsgId) ?? normalizeMessageId(m.data.quote?.cliMsgId);
        if (quote && !ids.includes(quote)) return false;
        const marker = contentOf(m).match(/\[bridge-video:([^\]\r\n]+)\]/)?.[1];
        if (marker && !ids.includes(marker)) return false;
        // Later parts cannot acknowledge another occurrence of the same source link.
        if (Number(contentOf(m).match(/\[Part (\d+)\//)?.[1] ?? 1) > 1) return false;
        return true;
      });
      if (response) used.add(`${response.data.msgId}:${key}`);
      const related = jobs.filter(j => j.source === 'zalo' && j.target === 'telegram' && j.zaloId === groupId && j.topicId === request.topicId && canonicalSocialVideoKey(j.url) === key);
      const exact = related.filter(j => normalizeMessageId(j.sourceMessageId) !== null && ids.includes(j.sourceMessageId));
      const mapping = ids.map(getMapping).find(id => Number.isSafeInteger(id) && id! > 0);
      const recorded = exact.some(j => {
        const manifest = j.telegramPartManifest ?? j.partManifest;
        const indices = manifest?.map(part => part.index) ?? Array.from({ length: j.telegramPartCount ?? 0 }, (_, i) => i);
        return indices.length > 0 && indices.every(i => normalizeMessageId(j.sentParts?.[String(i)]?.clientId) !== null);
      });
      const classification = recorded ? 'video-receipts-recorded'
        : exact.some(j => j.status === 'failed') ? 'job-failed'
        : exact.some(j => j.status === 'pending' || j.status === 'running') ? 'job-pending'
        : exact.some(j => j.status === 'done') ? 'job-done-unverified'
        : exact.some(j => j.status === 'skipped') ? 'job-skipped'
        : related.length ? 'related-url-job' : mapping !== undefined ? 'source-mapping-only' : 'no-evidence';
      return { messageId: ids[0] ?? null, at: new Date(ts).toISOString(), isSelf: message.isSelf, url, key, classification,
        responseMessageId: response?.data.msgId ?? null,
        telegramMessageId: mapping, jobs: related.map(j => ({ id: j.id, status: j.status, exactSource: exact.includes(j) })) };
    });
  });
}
