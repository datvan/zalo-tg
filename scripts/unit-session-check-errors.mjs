import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const dir = mkdtempSync(path.join(os.tmpdir(), 'session-errors-test-'));
process.env.DATA_DIR = dir;
const originalNow = Date.now;
try {
  const { sessionCheckErrors } = await import('../dist/utils/sessionCheckErrors.js');
  let now = 1_000_000_000;
  Date.now = () => now;
  for (const name of ['Facebook', 'TikTok']) {
    const alerts = [];
    const errors = sessionCheckErrors(name, reason => alerts.push(reason));
    await errors.fail(); await errors.fail(); errors.reset();
    await errors.fail(); await errors.fail();
    assert.equal(alerts.length, 0);
    await errors.fail(); await errors.fail();
    assert.equal(alerts.length, 1);
    const restarted = sessionCheckErrors(name, reason => alerts.push(reason));
    await restarted.fail(); await restarted.fail(); await restarted.fail();
    assert.equal(alerts.length, 1);
    now += 24 * 60 * 60_000;
    await restarted.fail();
    assert.equal(alerts.length, 2);
  }
  console.log('Session check error alert checks ok');
} finally { Date.now = originalNow; rmSync(dir, { recursive: true, force: true }); }
