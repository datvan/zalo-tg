import fs from 'node:fs';
import path from 'node:path';
import { readJson, writeJson } from './atomicJson.js';
import type { DataCleanupExecuteOptions, DataCleanupResult } from './dataCleanup.js';

const WEEK = 7 * 86400000;
const OFFSET = 7 * 3600000;
type State = { version: 1; dryRunCount: number; lastCompletedSlot: string | null; lastSuccessfulRun: string | null; pendingSlot: string | null; errors: string[] };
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
  return !!v && v.version === 1 && Number.isSafeInteger(v.dryRunCount) && v.dryRunCount >= 0 && validDate(v.lastCompletedSlot) && validDate(v.lastSuccessfulRun) && validDate(v.pendingSlot) && Array.isArray(v.errors) && v.errors.every(e => typeof e === 'string');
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
  const statePath = path.join(directory, 'cleanup-state.json'), reportPath = path.join(directory, 'cleanup-report.json');
  let timer: ReturnType<typeof setInterval> | undefined;
  let inFlight: Promise<void> | undefined;
  // Refuse links at every service-owned path before reading or replacing files.
  const checkPaths = () => {
    for (const p of [root, directory, statePath, reportPath]) {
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
  const run = async () => {
    let state: State;
    try { checkPaths(); } catch { return; }
    try { state = readJson<State>(statePath, fresh); if (!validState(state)) throw new Error('Invalid cleanup state'); }
    catch {
      try {
        const now = options.now();
        if (!Number.isFinite(now.getTime()) || await options.queueBusy()) return;
        const profiles = await options.discoverBusyProfiles();
        if (!Array.isArray(profiles) || !profiles.every(p => typeof p === 'string')) return;
        const result = await options.execute({ root, now, busyProfilePaths: profiles, dryRun: true });
        await options.notify(`Cleanup dry-run: planned ${(result.plan.totalBytes / 1024 ** 2).toFixed(2)} MB; freed 0.00 MB; deleted 0; skipped ${result.skipped.length}; errors ${result.errors.length}; warnings ${result.plan.warnings.length + 1}; cap blocked ${(result.plan.overLimit || result.skipped.some(s => s.reason === 'fresh plan over limit')) ? 'yes' : 'no'}. State invalid.`);
      } catch { /* state remains untouched and deletion stays disabled */ }
      return;
    }
    const now = options.now();
    if (!Number.isFinite(now.getTime())) return;
    const slot = slotAt(now);
    if (state.pendingSlot || (state.lastCompletedSlot && Date.parse(slot) - Date.parse(state.lastCompletedSlot) < WEEK)) return;
    try { if (await options.queueBusy()) return; } catch { return; }
    let profiles: string[];
    try { profiles = await options.discoverBusyProfiles(); if (!Array.isArray(profiles) || !profiles.every(p => typeof p === 'string')) return; } catch { return; }
    const dryRun = options.forceDryRun === true || !options.enabled || state.dryRunCount < 2 || state.lastCompletedSlot === null;
    state.pendingSlot = slot;
    try { save(statePath, state); } catch { return; }
    let result: DataCleanupResult | undefined;
    try { result = await options.execute({ root, now, busyProfilePaths: profiles, dryRun }); }
    catch { state.errors.push('Cleanup execution failed'); }
    state.pendingSlot = null;
    state.lastCompletedSlot = slot;
    if (dryRun && result) state.dryRunCount++;
    if (result && result.errors.length === 0) state.lastSuccessfulRun = now.toISOString();
    if (result?.errors.length) state.errors.push(`Cleanup errors: ${result.errors.length}`);
    const summary = result
      ? `Cleanup ${dryRun ? 'dry-run' : 'applied'}: planned ${(result.plan.totalBytes / 1024 ** 2).toFixed(2)} MB; freed ${(result.freedBytes / 1024 ** 2).toFixed(2)} MB; deleted ${result.deleted.length}; skipped ${result.skipped.length}; errors ${result.errors.length}; warnings ${result.plan.warnings.length}; cap blocked ${(result.plan.overLimit || result.skipped.some(s => s.reason === 'fresh plan over limit')) ? 'yes' : 'no'}.`
      : `Cleanup ${dryRun ? 'dry-run' : 'applied'}: execution failed; errors 1.`;
    try { save(statePath, state); } catch { /* pending slot remains guarded on disk */ }
    const report = { slot, at: now.toISOString(), dryRun, plannedBytes: result?.plan.totalBytes ?? 0, freedBytes: result?.freedBytes ?? 0, deleted: result?.deleted.length ?? 0, skipped: result?.skipped.length ?? 0, errors: result?.errors.length ?? 1, warnings: result?.plan.warnings.length ?? 0, capBlocked: result ? result.plan.overLimit || result.skipped.some(s => s.reason === 'fresh plan over limit') : false, notificationError: false };
    try { save(reportPath, report); } catch { /* completed slot remains guarded */ }
    try { await options.notify(summary); } catch {
      report.notificationError = true;
      state.errors.push('Notification failed');
      try { save(statePath, state); save(reportPath, report); } catch { /* completed slot remains guarded */ }
    }
  };
  return {
    tick(): Promise<void> {
      if (!inFlight) { inFlight = run().catch(() => {}).finally(() => { inFlight = undefined; }); }
      return inFlight;
    },
    start() { if (!timer) timer = setInterval(() => { void this.tick(); }, options.intervalMs ?? 60000); },
    stop() { if (timer) clearInterval(timer); timer = undefined; },
  };
}
