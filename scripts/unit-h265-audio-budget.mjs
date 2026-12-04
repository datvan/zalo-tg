import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { encodeH265, VideoOversizeError, SegmentOversizeError } from '../src/utils/media.ts';

const dir = mkdtempSync(path.join(os.tmpdir(), 'h265-audio-budget-'));
try {
  // Quiet PCM audio exercises the real loudness decision before the size guard.
  const samples = 48000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF'); wav.writeUInt32LE(wav.length - 8, 4); wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16); wav.writeUInt16LE(1, 20); wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(samples, 24); wav.writeUInt32LE(samples * 2, 28);
  wav.writeUInt16LE(2, 32); wav.writeUInt16LE(16, 34); wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i++) wav.writeInt16LE(Math.round(300 * Math.sin(2 * Math.PI * 440 * i / samples)), 44 + i * 2);
  const input = path.join(dir, 'quiet.wav');
  writeFileSync(input, wav);
  const probe = {
    path: input, sizeBytes: 1_000_000, durationSeconds: 10, formatNames: ['mp4'],
    video: { codec: 'h264', width: 576, height: 1024, fps: 30 },
    audio: { codec: 'aac', sampleRate: 48000, channels: 2, bitrateBps: 64000 },
  };
  async function encode(overrides = {}) {
    const outputPath = path.join(dir, 'output.mp4');
    const handlers = new Map();
    return encodeH265(input, {
      probe, purpose: 'social', requireAudio: true, outputPath, ...overrides,
      sizeGuardedDeps: {
        spawn: () => {
          writeFileSync(outputPath, Buffer.alloc(1_050_000));
          setTimeout(() => handlers.get('close')?.(0), 10);
          return { pid: 123, on: (event, handler) => handlers.set(event, handler) };
        },
        outputSize: () => 1_050_000,
        killTree: async () => handlers.get('close')?.(0),
        removeOutput: async () => rmSync(outputPath, { force: true }),
      },
    });
  }
  process.env.AUDIO_LOUDNORM_ENABLED = 'false';
  const result = await encode();
  assert.equal(result.kind, 'encoded');
  assert.equal(result.audio.kind, 'boost');
  assert.equal(result.outputSizeBytes, 1_050_000);
  process.env.AUDIO_LOUDNORM_ENABLED = 'true';
  const normalizedResult = await encode();
  assert.equal(normalizedResult.audio.kind, 'none');
  process.env.AUDIO_LOUDNORM_ENABLED = 'false';
  await assert.rejects(() => encode({ maxOutputBytes: 1_000_000 }), VideoOversizeError);
  await assert.rejects(() => encode({ purpose: 'social-segment', durationSeconds: 5 }), SegmentOversizeError);
  console.log('h265 audio budget checks passed');
} finally {
  delete process.env.AUDIO_LOUDNORM_ENABLED;
  rmSync(dir, { recursive: true, force: true });
}
