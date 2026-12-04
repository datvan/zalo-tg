import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { readJson, writeJson } from './atomicJson.js';
import type { DataCleanupExecuteOptions, DataCleanupResult } from './dataCleanup.js';

const WEEK = 7 * 86400000;
const OFFSET = 7 * 3600000;
type State = { version: 1; dryRunCount: number; lastCompletedSlot: string | null; lastSuccessfulRun: string | null; pendingSlot: string | null; errors: string[]; recoveryDryRun?: boolean };
type Options = {
  root: string; enabled: boolean; forceDryRun?: boolean; intervalMs?: number;
  now: () => Date;
  execute: (options: DataCleanupExecuteOptions) => DataCleanupResult | Promise<DataCleanupResult>;
  queueBusy: () => boolean | Promise<boolean>;
  discoverBusyProfiles: () => string[] | Promise<string[]>;
  notify: (summary: string) => Promise<void>;
};
const fresh = (): State => ({ version: 1, dryRunCount: 0, lastCompletedSlot: null, lastSuccessfulRun: null, pendingSlot: null, errors: [] });
const validDate = (v: unknown) => v === null || (typeof v === 'string' && Number.isFinite(Date.parse(v)) && new Date(v).toISOString() === v);
function validState(v: State): boolean {
  return !!v && v.version === 1 && Number.isSafeInteger(v.dryRunCount) && v.dryRunCount >= 0 && validDate(v.lastCompletedSlot) && validDate(v.lastSuccessfulRun) && validDate(v.pendingSlot) && Array.isArray(v.errors) && v.errors.every(e => typeof e === 'string') && (v.recoveryDryRun === undefined || typeof v.recoveryDryRun === 'boolean');
}
function slotAt(now: Date): string {
  const local = new Date(now.getTime() + OFFSET);
  const midnight = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  let slot = midnight - local.getUTCDay() * 86400000 + 4 * 3600000 - OFFSET;
  if (slot > now.getTime()) slot -= WEEK;
  return new Date(slot).toISOString();
}

export function createDataCleanupService(options: Options) {
  const root = path.resolve(options.root), directory = path.join(root, 'data');
  const statePath = path.join(directory, 'cleanup-state.json'), reportPath = path.join(directory, 'cleanup-report.json'), lockPath = path.join(directory, 'cleanup-service.lock');
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight: Promise<void> | undefined;
  const warned = new Set<string>();
  const warn = async (key: string, message: string) => {
    if (warned.has(key)) return;
    warned.add(key);
    console.error(message);
    try { await options.notify(message); } catch (error) { console.error('Cleanup notification failed:', error); }
  };
  const addError = (state: State, error: string) => { state.errors = [...state.errors, error].slice(-20); };
  // Refuse links at every service-owned path before reading or replacing files.
  const checkPaths = () => {
    for (const p of [root, directory, statePath, reportPath, lockPath]) {
      try {
        const stat = fs.lstatSync(p);
        if (stat.isSymbolicLink() || (p === root || p === directory ? !stat.isDirectory() : !stat.isFile())) throw new Error('Unsafe cleanup state path');
        const real = fs.realpathSync(p), rel = path.relative(root, real);
        if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('Cleanup path outside root');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || p === root) throw error;
      }
    }
  };
  const save = (file: string, value: unknown) => { checkPaths(); writeJson(file, value); };
  const runLocked = async () => {
    let state: State;
    const now = options.now();
    if (!Number.isFinite(now.getTime())) return;
    const slot = slotAt(now);
    try { state = readJson<State>(statePath, fresh); if (!validState(state)) throw new Error('Invalid cleanup state'); }
    catch (error) {
      await warn(`state:${slot}:${String(error)}`, 'Cleanup state invalid or unreadable; preserved original and disabled cleanup. Manual recovery required.');
      return;
    }
    state.errors = state.errors.slice(-20);
    if (state.pendingSlot) {
      const interrupted = state.pendingSlot;
      if (!state.lastCompletedSlot || Date.parse(interrupted) > Date.parse(state.lastCompletedSlot)) state.lastCompletedSlot = interrupted;
      state.pendingSlot = null;
      state.recoveryDryRun = true;
      addError(state, `Interrupted cleanup slot ${interrupted}; skipped`);
      try { save(statePath, state); } catch (error) { console.error('Cleanup recovery state save failed:', error); return; }
      await warn(`interrupted:${interrupted}`, `Cleanup slot ${interrupted} interrupted and skipped; next scheduled run will be dry-run.`);
      return;
    }
    if (state.lastCompletedSlot && Date.parse(slot) - Date.parse(state.lastCompletedSlot) < WEEK) return;
    try { if (await options.queueBusy()) return; } catch { return; }
    let profiles: string[];
    try { profiles = await options.discoverBusyProfiles(); if (!Array.isArray(profiles) || !profiles.every(p => typeof p === 'string')) return; } catch { return; }
    const dryRun = options.forceDryRun === true || !options.enabled || state.recoveryDryRun === true || state.dryRunCount < 2 || state.lastCompletedSlot === null;
    state.pendingSlot = slot;
    try { save(statePath, state); } catch (error) { console.error('Cleanup pending state save failed:', error); return; }
    let result: DataCleanupResult | undefined;
    try { result = await options.execute({ root, now, busyProfilePaths: profiles, dryRun }); }
    catch (error) { addError(state, 'Cleanup execution failed'); console.error('Cleanup execution failed:', error); }
    state.pendingSlot = null;
    state.lastCompletedSlot = slot;
    if (dryRun && result) { state.dryRunCount++; if (result.errors.length === 0) state.recoveryDryRun = false; }
    if (result && result.errors.length === 0) state.lastSuccessfulRun = now.toISOString();
    if (result?.errors.length) addError(state, `Cleanup errors: ${result.errors.length}`);
    const summary = result
      ? `Cleanup ${dryRun ? 'dry-run' : 'applied'}: planned ${(result.plan.totalBytes / 1024 ** 2).toFixed(2)} MB; freed ${(result.freedBytes / 1024 ** 2).toFixed(2)} MB; deleted ${result.deleted.length}; skipped ${result.skipped.length}; errors ${result.errors.length}; warnings ${result.plan.warnings.length}; cap blocked ${(result.plan.overLimit || result.skipped.some(s => s.reason === 'fresh plan over limit')) ? 'yes' : 'no'}.`
      : `Cleanup ${dryRun ? 'dry-run' : 'applied'}: execution failed; errors 1.`;
    try { save(statePath, state); } catch (error) { console.error('Cleanup completion state save failed:', error); }
    const report = { slot, at: now.toISOString(), dryRun, plannedBytes: result?.plan.totalBytes ?? 0, freedBytes: result?.freedBytes ?? 0, deleted: result?.deleted.length ?? 0, skipped: result?.skipped.length ?? 0, errors: result?.errors.length ?? 1, warnings: result?.plan.warnings.length ?? 0, capBlocked: result ? result.plan.overLimit || result.skipped.some(s => s.reason === 'fresh plan over limit') : false, notificationError: false };
    try { save(reportPath, report); } catch (error) { console.error('Cleanup report or state save failed:', error); }
    try { await options.notify(summary); } catch {
      report.notificationError = true;
      addError(state, 'Notification failed');
      try { save(statePath, state); save(reportPath, report); } catch (error) { console.error('Cleanup report or state save failed:', error); }
    }
  };
  const run = async () => {
    try {
      checkPaths();
      fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
      checkPaths();
    } catch (error) { console.error('Cleanup unsafe path:', error); return; }
    const token = randomUUID();
    let fd: number;
    try { fd = fs.openSync(lockPath, 'wx', 0o600); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') { console.error('Cleanup lock acquisition failed:', error); return; }
      let active = false;
      try {
        checkPaths();
        const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (lock.host === os.hostname() && Number.isSafeInteger(lock.pid) && lock.pid > 0 && typeof lock.token === 'string' && lock.token) {
          try { process.kill(lock.pid, 0); active = true; } catch (e) { if ((e as NodeJS.ErrnoException).code === 'EPERM') active = true; }
        }
      } catch { /* Unknown lock owner must be recovered manually. */ }
      if (!active) await warn('lock', 'Cleanup lock owner cannot be confirmed active. Cleanup blocked; verify no cleanup process is running, then manually remove data/cleanup-service.lock.');
      return;
    }
    try {
      fs.writeFileSync(fd, JSON.stringify({ token, pid: process.pid, host: os.hostname() }));
      await runLocked();
    } catch (error) { console.error('Cleanup service failed:', error); }
    finally {
      try { fs.closeSync(fd); } catch (error) { console.error('Cleanup lock close failed:', error); }
      try {
        checkPaths();
        const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
        if (lock.token === token) fs.unlinkSync(lockPath);
        else console.error('Cleanup lock ownership changed; lock retained.');
      } catch (error) { console.error('Cleanup lock release failed; manual recovery may be required:', error); }
    }
  };
  return {
    tick(): Promise<void> {
      if (!inFlight) { inFlight = run().catch(error => { console.error('Cleanup service failed:', error); }).finally(() => { inFlight = undefined; }); }
      return inFlight;
    },
    start() { if (!timer) timer = setInterval(() => { void this.tick(); }, options.intervalMs ?? 60000); },
    stop() { if (timer) clearInterval(timer); timer = undefined; },
  };
}
