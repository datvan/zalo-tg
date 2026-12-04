type ShutdownHandler = (reason: string, exitCode: number) => Promise<void>;

let shutdownHandler: ShutdownHandler | null = null;
let shutdownPromise: Promise<void> | null = null;

/** Supervise the full polling lifetime, not just Telegraf's early onLaunch callback. */
export async function launchWithRetry(
  launch: (onLaunch: () => void) => Promise<void>,
  onLaunch: () => void,
  isStopping: () => boolean,
  sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)),
): Promise<void> {
  let initialized = false;
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (isStopping()) return;
    try {
      await launch(() => {
        if (initialized || isStopping()) return;
        initialized = true;
        onLaunch();
      });
      return;
    } catch (err) {
      if (isStopping()) return;
      console.error(`[Telegram] Launch/polling attempt ${attempt}/3 failed:`, err);
      if (attempt === 3) throw err;
      await sleep(1000 * 2 ** (attempt - 1));
    }
  }
}

/** Register the process-level graceful shutdown implementation. */
export function registerShutdownHandler(handler: ShutdownHandler): void {
  shutdownHandler = handler;
}

/** Request one idempotent graceful shutdown/restart from any module. */
export function requestShutdown(reason: string, exitCode = 0): Promise<void> {
  if (shutdownPromise) return shutdownPromise;
  shutdownPromise = shutdownHandler
    ? shutdownHandler(reason, exitCode)
    : Promise.resolve().then(() => { process.exit(exitCode); });
  return shutdownPromise;
}
