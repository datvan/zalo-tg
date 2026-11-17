import { readFileSync, writeFileSync, renameSync, mkdirSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

/** Missing is empty; corruption or permissions must never silently erase existing data. */
export function readJson<T>(file: string, missing: () => T): T {
  let text: string;
  try { text = readFileSync(file, 'utf8'); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return missing();
    throw error;
  }
  try { return JSON.parse(text) as T; }
  catch { throw new Error(`Invalid JSON; original preserved: ${file}`); }
}
export function writeJson(file: string, value: unknown): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    renameSync(temporary, file);
  } finally { try { unlinkSync(temporary); } catch {} }
}
