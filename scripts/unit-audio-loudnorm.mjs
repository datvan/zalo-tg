import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loudnormFilter, normalizeSocialAudio, parseLoudnormMeasurement } from '../src/utils/audioLoudnorm.ts';

const measurement = parseLoudnormMeasurement('noise {"input_i":"-21.05","input_tp":"-18.06","input_lra":"0.00","input_thresh":"-31.05","target_offset":"-0.05"}');
assert.match(loudnormFilter(-14.5, measurement), /measured_I=-21.05.*linear=true/);
assert.equal(parseLoudnormMeasurement('{"input_i":"-inf"}'), undefined);
assert.equal(loudnormFilter(-14.5), 'loudnorm=I=-14.5:TP=-1.0:LRA=11');

const dir = mkdtempSync(path.join(os.tmpdir(), 'loudnorm-test-'));
try {
  const silent = path.join(dir, 'silent.mp4');
  const source = path.join(dir, 'audio.mp4');
  const audioOnly = path.join(dir, 'audio-only.m4a');
  const run = args => { const result = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args], { encoding: 'utf8' }); assert.equal(result.status, 0, result.stderr); };
  copyFileSync(fileURLToPath(new URL('../tests/fixtures/media/color-silent.mp4', import.meta.url)), silent);
  copyFileSync(fileURLToPath(new URL('../tests/fixtures/media/color-tone.mp4', import.meta.url)), source);
  run(['-f', 'lavfi', '-i', 'sine=frequency=1000:duration=3', '-c:a', 'aac', audioOnly]);
  assert.equal(await normalizeSocialAudio(silent), silent);
  assert.notEqual(await normalizeSocialAudio(audioOnly), audioOnly);
  assert.equal(await normalizeSocialAudio(path.join(dir, 'missing.mp4')), path.join(dir, 'missing.mp4'));
  const output = await normalizeSocialAudio(source);
  assert.notEqual(output, source);
  const measured = spawnSync('ffmpeg', ['-hide_banner', '-i', output, '-af', 'loudnorm=I=-14.5:TP=-1:LRA=11:print_format=json', '-f', 'null', process.platform === 'win32' ? 'NUL' : '/dev/null'], { encoding: 'utf8' });
  assert.ok(Math.abs(Number(parseLoudnormMeasurement(measured.stderr)?.input_i) + 14.5) < 0.6, measured.stderr);
  console.log('audio loudnorm tests passed');
} finally { rmSync(dir, { recursive: true, force: true }); }
