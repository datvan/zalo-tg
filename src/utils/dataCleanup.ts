import fs from 'node:fs';
import path from 'node:path';

const DAY = 24 * 60 * 60 * 1000;
const caches = ['Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'DawnGraphiteCache', 'DawnWebGPUCache', 'Crashpad', 'component_crx_cache', 'SODA', 'SODALanguagePacks', 'optimization_guide_model_store', 'OptGuideOnDeviceModel', 'Service Worker/CacheStorage', 'Service Worker/ScriptCache'];
const media = /\.(?:mp4|mkv|webm|mov|avi|m4v|mp3|m4a|wav|ogg|opus|aac|flac|jpg|jpeg|png|gif|webp)$/i;
const protectedName = /^(?:cookies(?:-journal)?|login data(?:-journal)?|local state|preferences|\.env(?:\..*)?|\.git|node_modules|src)$/i;
const lockName = /^(?:singleton(?:lock|socket|cookie)|lockfile|lock|\.parentlock|parent\.lock)$/i;

type Candidate = { path: string; rule: string; bytes: number; fileCount: number };
export type DataCleanupOptions = { root: string; now: Date; busyProfilePaths: string[] };
export type DataCleanupPlan = { generatedAt: string; root: string; candidates: Candidate[]; totalBytes: number; totalFiles: number; warnings: string[]; overLimit: boolean };

export function planDataCleanup(options: DataCleanupOptions): DataCleanupPlan {
  const root = path.resolve(options.root);
  const warnings: string[] = [];
  const candidates: Candidate[] = [];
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
    if (result) candidates.push({ path: path.relative(root, p), rule, ...result });
  };
  const old = (stat: fs.Stats, days: number) => stat.mtimeMs < options.now.getTime() - days * DAY;
  const data = path.join(root, 'data');
  const comparable = (p: string) => process.platform === 'win32' ? p.toLowerCase() : p;
  const busy = options.busyProfilePaths.map(p => comparable(path.resolve(root, p)));
  for (const name of entries(data)) {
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
  for (const name of entries(data)) {
    if (!/^debug_/i.test(name) || /cookie|token|secret/i.test(name)) continue;
    const p = path.join(data, name), stat = inspect(p);
    if (stat?.isFile() && old(stat, 30)) add(p, 'debug-file');
  }
  const work = path.join(root, 'work');
  for (const name of entries(work)) {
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
  return { generatedAt: options.now.toISOString(), root, candidates, totalBytes, totalFiles, warnings, overLimit: totalBytes > 3 * 1024 ** 3 || totalFiles > 50_000 };
}


