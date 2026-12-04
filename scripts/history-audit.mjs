import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { validateHistoryAuditRequest } from '../dist/utils/historyAudit.js';
import { writeJson } from '../dist/utils/atomicJson.js';
import { dataPath } from '../dist/utils/paths.js';
import { getSocialVideoJob } from '../dist/utils/durableSocialVideoQueue.js';

const [topicId, from, to, mode] = process.argv.slice(2);
if (mode !== undefined && mode !== '--backfill') throw new Error('Expected --backfill or no mode');
const request = validateHistoryAuditRequest({ id: randomUUID(), topicId: Number(topicId), from, to, ...(mode ? { backfill: true } : {}) });
if (existsSync(dataPath('history-audit', 'request.json'))) {
  const previous = validateHistoryAuditRequest(JSON.parse(readFileSync(dataPath('history-audit', 'request.json'), 'utf8')));
  const previousPath = dataPath('history-audit', `${previous.id}.json`);
  if (!existsSync(previousPath) || JSON.parse(readFileSync(previousPath, 'utf8')).status === 'running') {
    throw new Error('Previous audit request is still pending; inspect it before creating another');
  }
}
writeJson(dataPath('history-audit', 'request.json'), request);
const reportPath = dataPath('history-audit', `${request.id}.json`);
for (let i = 0; i < (request.backfill ? 1800 : 75); i++) {
  if (existsSync(reportPath)) {
    const report = JSON.parse(readFileSync(reportPath, 'utf8'));
    if (report.status !== 'running') {
      if (request.backfill) {
        if (report.version !== 5 || report.request?.backfill !== true) throw new Error('Running bridge does not support video-with-link repost checks; no delivery claimed');
        const jobIds = [...new Set((report.actions ?? []).filter(row => row.action === 'queued').map(row => row.jobId))];
        const deadline = Date.now() + 30 * 60_000;
        let outcomes;
        do {
          outcomes = jobIds.map(id => {
            const job = getSocialVideoJob(id);
            return { jobId: id, status: job?.status ?? 'missing', acknowledged: Boolean(job?.acknowledgement) };
          });
          if (outcomes.every(row => ['done', 'failed', 'skipped', 'missing'].includes(row.status)) || Date.now() >= deadline) break;
          await new Promise(resolve => setTimeout(resolve, 5000));
        } while (true);
        report.deliveryOutcomes = outcomes;
        report.deliveryCheckedAt = new Date().toISOString();
        writeJson(reportPath, report);
      }
      console.log(JSON.stringify({ status: report.status, stop: report.stop, coverage: report.coverage, targetMessages: report.targetMessages, messagesInRange: report.messagesInRange, counts: report.counts,
        actions: report.actions?.reduce((all, row) => { all[row.action] = (all[row.action] ?? 0) + 1; return all; }, {}),
        delivery: report.deliveryOutcomes?.reduce((all, row) => { all[row.status] = (all[row.status] ?? 0) + 1; return all; }, {}), reportPath }));
      process.exit(['finished', 'insufficient-history'].includes(report.status) ? 0 : 1);
    }
  }
  await new Promise(resolve => setTimeout(resolve, 1000));
}
throw new Error(`No completed report yet. Check bridge version/connection; preserve request ${request.id} and inspect ${reportPath} before retrying.`);
