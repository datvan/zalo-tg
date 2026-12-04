import { dataPath } from './paths.js';
import { readJson, writeJson } from './atomicJson.js';

export function sessionCheckErrors(name: string, alert: (reason: string) => void | Promise<unknown>) {
  const file = dataPath(`${name}-check-error-cooldown.json`);
  let lastAlertAt = readJson(file, () => ({ lastAlertAt: 0 })).lastAlertAt;
  let failures = 0;
  return {
    reset: () => { failures = 0; },
    fail: async () => {
      failures++;
      const now = Date.now();
      if (failures >= 3 && (!lastAlertAt || now - lastAlertAt >= 24 * 60 * 60_000)) {
        await alert(`${name} session health check failed 3 consecutive times; session state unknown`);
        lastAlertAt = now;
        writeJson(file, { lastAlertAt });
      }
    },
  };
}
