import fs from 'node:fs';
import path from 'node:path';

const DAY = 24 * 60 * 60 * 1000;
const caches = ['Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Crashpad', 'component_crx_cache', 'SODA', 'SODALanguagePacks', 'optimization_guide_model_store', 'OptGuideOnDeviceModel', 'Service Worker/CacheStorage', 'Service Worker/ScriptCache'];
const media = /\.(?:mp4|mkv|webm|mov|avi|m4v|mp3|m4a|wav|ogg|opus|aac|flac|jpg|jpeg|png|gif|webp)$/i;
const protectedName = /^(?:cookies(?:-journal)?|login data(?:-journal)?|local state|preferences|\.env(?:\..*)?|\.git|node_modules|src)$/i;
const lockName = /^(?:singleton(?:lock|socket|cookie)|lockfile|lock|\.parentlock|parent\.lock)$/i;

type Candidate = { path: string; rule: string; bytes: number; fileCount: number };
export type DataCleanupOptions = { root: string; now: Date; busyProfilePaths: string[] };
export type DataCleanupPlan = { generatedAt: string; root: string; candidates: Candidate[]; totalBytes: number; totalFiles: number; reportOnly: Candidate[]; reportOnlyBytes: number; reportOnlyFiles: number; skippedBrowserCleanup: true; warnings: string[]; overLimit: boolean };

export function planDataCleanup(options: DataCleanupOptions): DataCleanupPlan {
  return plan(options);
}

function plan(options: DataCleanupOptions, snapshots?: Map<string, string>, includeReports = true): DataCleanupPlan {
  const root = path.resolve(options.root);
  const warnings: string[] = [];
  const candidates: Candidate[] = [];
  const reportOnly: Candidate[] = [];
  warnings.push('Browser cache cleanup skipped: no exclusive profile lease; single bridge instance required for temporary media cleanup.');
  const warn = (p: string, error: unknown) => warnings.push(`${path.relative(root, p) || '.'}: ${error instanceof Error ? error.message : String(error)}`);
  const inside = (p: string) => { const rel = path.relative(root, p); return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)); };
  const inspect = (p: string): fs.Stats | undefined => {
    try {
      if (!inside(p)) throw new Error('outside root');
      let current = root;
      const parts = path.relative(root, p).split(path.sep).filter(Boolean);
      for (const part of ['', ...parts]) {
        if (part) current = path.join(current, part);
        const stat = fs.lstatSync(current);
        if (stat.isSymbolicLink()) throw new Error('symlink or junction refused');
        if (!inside(fs.realpathSync(current))) throw new Error('resolved path outside root');
      }
      return fs.lstatSync(p);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn(p, error);
      return undefined;
    }
  };
  const entries = (p: string): string[] => {
    if (!inspect(p)?.isDirectory()) return [];
    try { return fs.readdirSync(p); } catch (error) { warn(p, error); return []; }
  };
  const measure = (p: string): { bytes: number; fileCount: number } | undefined => {
    const stat = inspect(p);
    if (!stat) return undefined;
    if (protectedName.test(path.basename(p)) || /\.json$/i.test(p)) { warn(p, 'protected entry'); return undefined; }
    if (stat.isFile()) return { bytes: stat.size, fileCount: 1 };
    if (!stat.isDirectory()) { warn(p, 'unsupported entry'); return undefined; }
    let names: string[];
    try { names = fs.readdirSync(p); } catch (error) { warn(p, error); return undefined; }
    let bytes = 0, fileCount = 0;
    for (const name of names) {
      const child = measure(path.join(p, name));
      if (!child) return undefined;
      bytes += child.bytes; fileCount += child.fileCount;
    }
    return { bytes, fileCount };
  };
  const add = (p: string, rule: string) => {
    const result = measure(p);
    if (result) {
      try {
        if (snapshots && rule === 'temporary-media') snapshots.set(path.relative(root, p), snapshot(root, p));
        (rule === 'temporary-media' ? candidates : reportOnly).push({ path: path.relative(root, p), rule, ...result });
      } catch (error) { warn(p, error); }
    }
  };
  const old = (stat: fs.Stats, days: number) => stat.mtimeMs < options.now.getTime() - days * DAY;
  const data = path.join(root, 'data');
  const comparable = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
  const busy = options.busyProfilePaths.map(p => comparable(path.resolve(root, p)));
  for (const name of includeReports ? entries(data) : []) {
    const profile = path.join(data, name);
    if (!/(?:profile|login)/i.test(name) || !inspect(profile)?.isDirectory()) continue;
    let profileEntries: string[];
    try { profileEntries = fs.readdirSync(profile); } catch (error) { warn(profile, error); continue; }
    const subprofiles = profileEntries.filter(n => /^(?:Default|Profile \d+)$/i.test(n) && inspect(path.join(profile, n))?.isDirectory());
    let locked = profileEntries.some(n => lockName.test(n));
    for (const name of subprofiles) {
      try { locked ||= fs.readdirSync(path.join(profile, name)).some(n => lockName.test(n)); }
      catch (error) { warn(path.join(profile, name), error); locked = true; }
    }
    const profileKey = comparable(profile);
    if (locked || busy.some(p => p === profileKey || p.startsWith(profileKey + path.sep) || profileKey.startsWith(p + path.sep))) {
      warnings.push(`${path.relative(root, profile)}: busy or locked profile`); continue;
    }
    for (const base of [profile, ...subprofiles.map(n => path.join(profile, n))]) {
      for (const cache of caches) {
        const target = path.join(base, cache);
        if (inspect(target)?.isDirectory()) add(target, 'browser-cache');
      }
    }
  }
  for (const name of includeReports ? entries(data) : []) {
    if (!/^debug_/i.test(name) || /cookie|token|secret/i.test(name)) continue;
    const p = path.join(data, name), stat = inspect(p);
    if (stat?.isFile() && old(stat, 30)) add(p, 'debug-file');
  }
  const work = path.join(root, 'work');
  for (const name of includeReports ? entries(work) : []) {
    if (!name.startsWith('design-runtime-backup-')) continue;
    const p = path.join(work, name), stat = inspect(p);
    if (stat?.isDirectory() && old(stat, 14)) add(p, 'design-runtime-backup');
  }
  const tmp = path.join(root, 'tmp');
  for (const name of entries(tmp)) {
    const p = path.join(tmp, name), stat = inspect(p);
    if (stat?.isFile() && media.test(name) && old(stat, 14)) add(p, 'temporary-media');
  }
  const totalBytes = candidates.reduce((sum, c) => sum + c.bytes, 0);
  const totalFiles = candidates.reduce((sum, c) => sum + c.fileCount, 0);
  return { generatedAt: options.now.toISOString(), root, candidates, totalBytes, totalFiles, reportOnly, reportOnlyBytes: reportOnly.reduce((sum, c) => sum + c.bytes, 0), reportOnlyFiles: reportOnly.reduce((sum, c) => sum + c.fileCount, 0), skippedBrowserCleanup: true, warnings, overLimit: totalBytes > 3 * 1024 ** 3 || totalFiles > 50_000 };
}

export type DataCleanupExecuteOptions = DataCleanupOptions & { dryRun?: boolean; busyProfileProvider?: () => string[] };
export type DataCleanupResult = { plan: DataCleanupPlan; deleted: Candidate[]; deletedFiles?: number; skipped: { path: string; reason: string }[]; errors: { path: string; error: string }[]; freedBytes: number };

function inspectForRemoval(root: string, p: string): fs.Stats {
  const inside = (value: string) => { const rel = path.relative(root, value); return rel === '' || (!path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`)); };
  if (!inside(p)) throw new Error('outside root');
  let current = root;
  for (const part of ['', ...path.relative(root, p).split(path.sep).filter(Boolean)]) {
    if (part) current = path.join(current, part);
    const stat = fs.lstatSync(current);
    if (stat.isSymbolicLink() || !inside(fs.realpathSync(current))) throw new Error('symlink, junction or outside root');
    if (part && (protectedName.test(part) || lockName.test(part) || /\.json$/i.test(part) || /(?:job|auth|token|secret|session)/i.test(part))) throw new Error('protected entry');
  }
  return fs.lstatSync(p);
}

function snapshot(root: string, p: string): string {
  const stat = inspectForRemoval(root, p);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('unsupported entry');
  return JSON.stringify([[stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeMs, stat.ctimeMs], stat.isDirectory() ? fs.readdirSync(p).sort().map(name => [name, snapshot(root, path.join(p, name))]) : null]);
}

// Checks and removal are not atomic; concurrent replacements can still race them.
export function executeDataCleanup(options: DataCleanupExecuteOptions): DataCleanupResult {
  const snapshots = new Map<string, string>();
  const initial = plan({ ...options, busyProfilePaths: [...options.busyProfilePaths, ...(options.busyProfileProvider?.() ?? [])] }, snapshots);
  const result: DataCleanupResult = { plan: initial, deleted: [], deletedFiles: 0, skipped: [], errors: [], freedBytes: 0 };
  if (options.dryRun !== false || initial.overLimit) return result;
  const remove = (p: string): void => {
    const stat = inspectForRemoval(initial.root, p);
    if (!stat.isFile()) throw new Error('not a temporary media file');
    fs.unlinkSync(p); result.freedBytes += stat.size; result.deletedFiles!++;
  };
  for (const candidate of initial.candidates) {
    if (candidate.rule !== 'temporary-media') {
      result.skipped.push({ path: candidate.path, reason: 'rule excluded from execution' }); continue;
    }
    const target = path.join(initial.root, candidate.path);
    try {
      const busyProfilePaths = [...options.busyProfilePaths, ...(options.busyProfileProvider?.() ?? [])];
      const fresh = plan({ ...options, busyProfilePaths }, undefined, false);
      const match = fresh.candidates.find(c => c.path === candidate.path && c.rule === candidate.rule && c.bytes === candidate.bytes && c.fileCount === candidate.fileCount);
      if (fresh.overLimit) {
        result.skipped.push({ path: candidate.path, reason: 'fresh plan over limit' }); break;
      }
      if (!match || snapshot(initial.root, target) !== snapshots.get(candidate.path)) {
        result.skipped.push({ path: candidate.path, reason: 'changed or no longer eligible' }); continue;
      }
      remove(target);
      result.deleted.push(candidate);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') result.skipped.push({ path: candidate.path, reason: 'missing or changed' });
      else result.errors.push({ path: candidate.path, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return result;
}


