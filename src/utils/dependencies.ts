import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { ytDlpBinPath } from './ytDlpMaintenance.js';

const DEPENDENCY_CHECK_TIMEOUT_MS = 60_000;

export function checkDependencies(runVersionCheck: typeof execFileSync = execFileSync): Array<{ name: string; executable: string; version: string }> {
  const [major, minor] = process.versions.node.split('.').map(Number);
  if (major! < 22 || (major === 22 && minor! < 12)) throw new Error('Node >=22.12 required');
  return [['ffmpeg', '-version'], ['ffprobe', '-version'], [ytDlpBinPath(), '--version']].map(([command, flag]) => {
    const executable = path.isAbsolute(command!) ? command! : (process.env.PATH || '').split(path.delimiter)
      .map(folder => path.join(folder, command! + (process.platform === 'win32' ? '.exe' : ''))).find(file => existsSync(file)) || command!;
    let version: string;
    try {
      version = runVersionCheck(executable, [flag!], { encoding: 'utf8', windowsHide: true, timeout: DEPENDENCY_CHECK_TIMEOUT_MS }).split(/\r?\n/)[0]!.slice(0, 250);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== 'ETIMEDOUT') throw error;
      console.warn(`[Boot] Dependency check timed out ${JSON.stringify(executable)} after ${DEPENDENCY_CHECK_TIMEOUT_MS} ms`);
      version = 'unknown (timed out)';
    }
    return { name: command!, executable, version };
  });
}
