import 'dotenv/config';
import { dataPath } from './utils/paths.js';
import { acquireBridgeLock } from './utils/bridgeLock.js';

async function start(): Promise<void> {
  const shutdown = () => process.exit(0);
  const message = (value: unknown) => { if (value === 'shutdown') shutdown(); };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('message', message);

  let announced = false;
  const dataDir = dataPath();
  while (!await acquireBridgeLock(dataDir)) {
    if (!announced) {
      console.log('[Bridge] standby');
      announced = true;
    }
    await new Promise(resolve => setTimeout(resolve, 2_000));
  }
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
  process.off('message', message);
  await import('./bridge.js');
}

start().catch(err => {
  console.error('[Bridge] startup failed', err);
  process.exit(1);
});
