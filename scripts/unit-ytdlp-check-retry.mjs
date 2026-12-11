import assert from 'node:assert/strict';
import { checkYtDlpExtractionWithRetry } from '../dist/utils/ytDlpMaintenance.js';

const seq = (...r) => { let i = 0; return async () => r[Math.min(i++, r.length - 1)]; };
const calls = (...r) => { const f = seq(...r); let n = 0; const g = async () => { n++; return f(); }; g.n = () => n; return g; };

let c = calls({ alive: true });
assert.equal((await checkYtDlpExtractionWithRetry(c, 0)).alive, true);
assert.equal(c.n(), 1, 'success: no retry');

c = calls({ alive: false, timedOut: true, reason: 'slow' }, { alive: true });
assert.equal((await checkYtDlpExtractionWithRetry(c, 0)).alive, true);
assert.equal(c.n(), 2, 'timeout then ok: one retry, no alert');

c = calls({ alive: false, timedOut: true, reason: 'slow' });
const t = await checkYtDlpExtractionWithRetry(c, 0);
assert.equal(t.alive, false); assert.equal(t.timedOut, true);

c = calls({ alive: false, reason: 'ERROR: sign in' });
const h = await checkYtDlpExtractionWithRetry(c, 0);
assert.equal(h.alive, false); assert.ok(!h.timedOut);
console.log('unit-ytdlp-check-retry OK');

const c5 = calls({ alive: false, reason: 'ERROR: sign in' }, { alive: false, timedOut: true, reason: 'slow' });
const r5 = await checkYtDlpExtractionWithRetry(c5, 0);
assert.ok(!r5.timedOut, 'real first failure is kept when the retry only times out');
console.log('unit-ytdlp-check-retry (first failure kept) OK');
