import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const moduleUrl = new URL('../dist/utils/ytDlpMaintenance.js', import.meta.url);
const originalCwd = process.cwd();
const originalEnv = { ...process.env };
const temp = mkdtempSync(path.join(os.tmpdir(), 'zalo-tg-ytdlp-'));
try {
  process.chdir(temp); // Do not overwrite the live bridge health file on import.
  const { ytDlpBinPath } = await import(moduleUrl.href);
  const scripts = path.join(temp, 'Scripts with spaces');
  mkdirSync(scripts);
  const executable = path.join(scripts, process.platform === 'win32' ? 'yt-dlp.exe' : 'yt-dlp');
  writeFileSync(executable, 'fixture');
  process.env.PATH = scripts;
  process.env.YTDLP_BIN = path.join(temp, 'removed-python', 'yt-dlp.exe');
  assert.equal(ytDlpBinPath(), executable, 'missing configured executable must fall back to installed yt-dlp');
  delete process.env.YTDLP_BIN;
  assert.equal(ytDlpBinPath(), executable, 'resolve PATH executable to an absolute path');
  const custom = path.join(temp, 'custom.exe');
  writeFileSync(custom, 'fixture');
  process.env.YTDLP_BIN = custom;
  assert.equal(ytDlpBinPath(), custom, 'existing explicit override must win');
  process.env.YTDLP_BIN = 'custom-ytdlp';
  assert.equal(ytDlpBinPath(), 'custom-ytdlp', 'preserve bare command overrides');
  console.log('yt-dlp executable resolution ok');
} finally {
  process.chdir(originalCwd);
  process.env = originalEnv;
  rmSync(temp, { recursive: true, force: true });
}
