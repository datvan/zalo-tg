import path from 'path';
import { fileURLToPath } from 'url';

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

export function dataPath(...parts: string[]): string {
  return path.resolve(PROJECT_ROOT, process.env.DATA_DIR || 'data', ...parts);
}
export function positiveEnv(key: string, fallback: number): number {
  const value = Number(process.env[key] || fallback);
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${key} must be a positive safe integer`);
  return value;
}
