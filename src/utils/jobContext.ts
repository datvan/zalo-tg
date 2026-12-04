import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn as nodeSpawn } from 'node:child_process';

const context = new AsyncLocalStorage<{ signal: AbortSignal; attempts: Map<string, number> }>();
export function runWithJobSignal<T>(signal: AbortSignal, run: () => T): T {
  return context.run({ signal, attempts: new Map() }, run);
}
export function assertJobActive(): void { context.getStore()?.signal.throwIfAborted(); }
export function bindPageToJob(page: { close(): Promise<void> }): () => void {
  const signal = context.getStore()?.signal;
  const abort = () => { void page.close().catch(() => undefined); };
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  return () => signal?.removeEventListener('abort', abort);
}
export function ownJobAttempt(id: string, attempt: number): void { context.getStore()?.attempts.set(id, attempt); }
export function assertJobAttempt(id: string, attempt: number): void {
  const owned = context.getStore()?.attempts.get(id);
  if (owned !== undefined && owned !== attempt) throw new Error(`Retired job attempt: ${id}`);
}
export const spawn: typeof nodeSpawn = ((command: string, args: string[], options: object) => {
  assertJobActive();
  const signal = context.getStore()?.signal;
  const child = nodeSpawn(command, args, options);
  const abort = () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    if (process.platform === 'win32' && child.pid) {
      const killer = nodeSpawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      killer.on('error', () => child.kill());
    } else child.kill('SIGKILL');
  };
  signal?.addEventListener('abort', abort, { once: true });
  child.once('close', () => signal?.removeEventListener('abort', abort));
  if (signal?.aborted) abort();
  return child;
}) as typeof nodeSpawn;
export const jobFetch: typeof fetch = (input, init) => {
  assertJobActive();
  const signal = context.getStore()?.signal;
  return fetch(input, { ...init, signal: signal && init?.signal ? AbortSignal.any([signal, init.signal]) : signal ?? init?.signal });
};
