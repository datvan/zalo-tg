import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import type { ZaloAPI } from '../zalo/types.js';
import { store, msgStore } from '../store.js';
import { dataPath } from './paths.js';
import { writeJson } from './atomicJson.js';
import { createDurableSocialVideoJob, getSocialVideoJob, retryFailedSocialVideoJob, retrySkippedSocialVideoJob, type DurableSocialVideoJob } from './durableSocialVideoQueue.js';
import { hasSocialVideoDeliveryReceipts } from './durableSocialVideoQueue.js';
import { canAutoRepostSocialVideoGroup } from './socialVideoPolicy.js';
import { collectGroupHistory, countHistoryLinkOccurrences, reconcileHistoryLinks, validateHistoryAuditRequest } from './historyAudit.js';
import { canonicalSocialVideoKey } from './socialVideoUrl.js';

export function createHistoryAuditService(getApi: () => ZaloAPI | null, enqueue?: (job: DurableSocialVideoJob) => void) {
  const directory = dataPath('history-audit');
  const requestPath = path.join(directory, 'request.json');
  let running = false;
  let stopped = false;
  let active: AbortController | undefined;
  let seenRequest = '';
  const run = async (input: unknown) => {
    const request = validateHistoryAuditRequest(input);
    if (stopped || running) throw new Error('History audit unavailable or busy');
    const entry = store.getEntryByTopic(request.topicId);
    if (!entry || entry.type !== 1) throw new Error('Expected an existing Zalo group topic');
    if (request.backfill && (!enqueue || !canAutoRepostSocialVideoGroup(entry.zaloId, entry.type))) throw new Error('Backfill requires an allowed group and active video queue');
    const reportPath = path.join(directory, `${request.id}.json`);
    // A started request is never silently replayed after a crash/restart.
    if (existsSync(reportPath)) return JSON.parse(readFileSync(reportPath, 'utf8'));
    running = true;
    active = new AbortController();
    try {
      writeJson(reportPath, { request, status: 'running', startedAt: new Date().toISOString() });
      const history = await collectGroupHistory(getApi, entry.zaloId, request.from, active.signal,
        { pages: 100, pageTimeoutMs: 5000, maxMessages: 100000 });
      const queueDir = process.env.SOCIAL_VIDEO_QUEUE_DIR ? path.resolve(process.env.SOCIAL_VIDEO_QUEUE_DIR) : dataPath('social-video-queue');
      const jobs = existsSync(queueDir) ? readdirSync(queueDir).filter(n => n.endsWith('.json')).map(n => JSON.parse(readFileSync(path.join(queueDir, n), 'utf8')) as DurableSocialVideoJob) : [];
      const rows = reconcileHistoryLinks(history.messages, request, entry.zaloId, jobs, id => msgStore.getTgMsgId(id));
      const linkOccurrences = countHistoryLinkOccurrences(history.messages, request, entry.zaloId);
      const messagesInRange = history.messages.filter(m => Number(m.data.ts) >= Date.parse(request.from) && Number(m.data.ts) <= Date.parse(request.to)).length;
      const counts = rows.reduce<Record<string, number>>((all, row) => { all[row.classification] = (all[row.classification] ?? 0) + 1; return all; }, {});
      const actions: Array<{ messageId: string | null; jobId?: string; action: string }> = [];
      if (request.backfill) {
        const processedKeys = new Set<string>();
        const repostedKeys = new Set(rows.filter(row => row.responseMessageId).map(row => row.key));
        for (const row of rows) {
          if (processedKeys.has(row.key)) {
            actions.push({ messageId: row.messageId, action: 'duplicate-source-link' });
            continue;
          }
          processedKeys.add(row.key);
          if (repostedKeys.has(row.key)) {
            actions.push({ messageId: row.messageId, action: 'already-reposted-video-link' });
            continue;
          }
          if (!row.messageId) { actions.push({ messageId: null, action: 'invalid-source-id' }); continue; }
          try {
            const related = jobs.filter(j => j.zaloId === entry.zaloId && j.topicId === request.topicId && canonicalSocialVideoKey(j.url) === row.key)
              .map(j => getSocialVideoJob(j.id)).filter((j): j is DurableSocialVideoJob => Boolean(j));
            const exactIds = new Set(row.jobs.filter(j => j.exactSource).map(j => j.id));
            // Legacy source ID 0 cannot bind a post, but its delivery evidence still forbids replay.
            if (related.some(j => !exactIds.has(j.id) && (j.status === 'done' || Object.keys(j.sentParts ?? {}).length || Object.keys(j.sourceSentParts ?? {}).length))) {
              actions.push({ messageId: row.messageId, action: 'related-delivery-review' });
              continue;
            }
            const exact = related.filter(j => exactIds.has(j.id));
            const delivered = exact.filter(j => Object.keys(j.sentParts ?? {}).length || Object.keys(j.sourceSentParts ?? {}).length);
            if (delivered.length > 1 && !delivered.some(hasSocialVideoDeliveryReceipts)) {
              actions.push({ messageId: row.messageId, action: 'conflicting-delivery-review' });
              continue;
            }
            let job = exact.find(hasSocialVideoDeliveryReceipts) ?? delivered[0] ?? exact.find(j => j.url === row.url) ?? exact[0];
            if (job?.operatorHold) { actions.push({ messageId: row.messageId, jobId: job.id, action: 'operator-held' }); continue; }
            if (job?.status === 'done') {
              if (!hasSocialVideoDeliveryReceipts(job)) { actions.push({ messageId: row.messageId, jobId: job.id, action: 'unverified-completed-job' }); continue; }
              actions.push({ messageId: row.messageId, jobId: job.id, action: 'already-delivered' });
              continue;
            }
            job ??= createDurableSocialVideoJob({ source: 'zalo', target: 'telegram', sourceMessageId: row.messageId,
              topicId: request.topicId, text: row.url, url: row.url, zaloId: entry.zaloId, threadType: entry.type, mirrorSource: true });
            if (job.status === 'failed') job = retryFailedSocialVideoJob(job.id, 1, `Authorized history backfill ${request.id}`)!;
            if (job.status === 'skipped') job = retrySkippedSocialVideoJob(job.id, `Authorized history backfill ${request.id}`)!;
            enqueue!(job);
            actions.push({ messageId: row.messageId, jobId: job.id, action: 'queued' });
          } catch {
            actions.push({ messageId: row.messageId, action: 'action-failed' });
          }
          writeJson(reportPath, { request, status: 'running', actions });
        }
      }
      const report = { version: 5, request, status: messagesInRange > 0 ? 'finished' : 'insufficient-history', at: new Date().toISOString(), pages: history.pages, stop: history.stop, oldestObserved: history.oldestObserved, coverage: history.coverage,
        targetMessages: history.messages.length, messagesInRange, pageStats: history.pageStats,
        note: 'Only a native video with the matching source link is a history repost response. URL counts are informational. Completed jobs are never reopened.', counts, rows, actions, linkOccurrences };
      writeJson(reportPath, report);
      return report;
    } catch {
      const report = { request, status: 'failed', at: new Date().toISOString(), error: 'Audit failed; inspect existing report and durable jobs before retrying.' };
      writeJson(reportPath, report);
      return report;
    } finally { running = false; active = undefined; }
  };
  const timer = setInterval(() => {
    if (running || stopped || !getApi() || !existsSync(requestPath)) return;
    try {
      if (statSync(requestPath).size > 4096) throw new Error('Oversized request');
      const text = readFileSync(requestPath, 'utf8');
      if (text === seenRequest) return;
      seenRequest = text;
      const request = validateHistoryAuditRequest(JSON.parse(text));
      void run(request).catch(() => console.warn('[HistoryAudit] Request rejected; check topic and connection'));
    } catch { console.warn('[HistoryAudit] Invalid local request; no history requested'); }
  }, 1000);
  timer.unref();
  return { run, stop() { stopped = true; clearInterval(timer); active?.abort(); } };
}
