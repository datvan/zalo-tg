import assert from 'node:assert/strict';
import { encodeH265, VideoOversizeError } from '../src/utils/media.ts';
import { mkdtempSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const handlers = new Map();
const child = {
  pid: 2468,
  on(event, handler) {
    handlers.set(event, handler);
    return this;
  },
};
let removedAfterClose = false;
let closed = false;

const resultPromise = encodeH265('source.mp4', {
  purpose: 'social',
  requireAudio: false,
  probe: {
    path: 'source.mp4', sizeBytes: 100, durationSeconds: 2, formatNames: ['mp4'],
    video: { codec: 'h264', profile: 'High', codecTag: 'avc1', pixelFormat: 'yuv420p', width: 1280, height: 720, fps: 30 },
  },
  sizeGuardedDeps: {
    spawn: () => child,
    outputSize: () => 101,
    killTree: async pid => {
      assert.equal(pid, 2468);
      handlers.get('close')(0);
    },
    removeOutput: async () => { removedAfterClose = closed; },
    onClose: () => { closed = true; },
  },
});

const result = await resultPromise;
assert.deepEqual(result, {
  kind: 'source-fallback',
  path: 'source.mp4',
  ownership: 'input-owner',
  reason: 'observed-oversize',
  probe: result.probe,
  observedOutputBytes: 101,
  audio: { kind: 'none', gainDb: 0, audioCompatible: true },
});
assert.equal(removedAfterClose, true);

const dir = mkdtempSync(path.join(os.tmpdir(), 'h265-compatible-fallback-'));
try {
  const input = path.join(dir, 'source.mp4');
  const outputPath = path.join(dir, 'output.mp4');
  writeFileSync(input, Buffer.alloc(1000));
  async function encode(video, outputBytes, overrides = {}) {
    const events = new Map();
    let closed = false;
    return encodeH265(input, {
      probe: {
        path: input, sizeBytes: 1000, durationSeconds: 2, formatNames: ['mp4'],
        video: { codec: 'av1', profile: 'Main', codecTag: 'av01', pixelFormat: 'yuv420p', width: 720, height: 1280, fps: 30, ...video },
      },
      outputPath,
      ...overrides,
      sizeGuardedDeps: {
        spawn: () => {
          writeFileSync(outputPath, Buffer.alloc(outputBytes));
          setTimeout(() => events.get('close')?.(0), 10);
          return { pid: 2468, on: (event, handler) => events.set(event, handler) };
        },
        outputSize: () => outputBytes,
        killTree: async () => events.get('close')(0),
        onClose: () => { closed = true; },
        removeOutput: async () => {
          assert.equal(closed, true);
          rmSync(outputPath, { force: true });
        },
      },
    });
  }
  await assert.rejects(() => encode({}, 1001, { maxOutputBytes: 1000 }), VideoOversizeError);
  assert.equal(existsSync(outputPath), false, 'Rejected conversion output must be removed');
  assert.equal(existsSync(input), true, 'Original input must survive rejected conversion');
  const converted = await encode({}, 1500);
  assert.equal(converted.kind, 'encoded', 'AV1 conversion may grow within bounded default budget');
  assert.equal(converted.outputSizeBytes, 1500);
  await assert.rejects(() => encode({}, 2001), VideoOversizeError);
  const h264 = { codec: 'h264', profile: 'High', codecTag: 'avc1' };
  assert.equal((await encode(h264, 1001)).kind, 'source-fallback');
  for (const video of [
    { ...h264, pixelFormat: 'yuv420p10le' },
    { ...h264, profile: 'High 4:4:4 Predictive' },
    { ...h264, codecTag: undefined },
    { codec: 'vp9', codecTag: 'vp09' },
  ]) {
    await assert.rejects(() => encode(video, 1001, { maxOutputBytes: 1000 }), VideoOversizeError);
  }
} finally {
  rmSync(dir, { recursive: true, force: true });
}

console.log('h265 ownership checks passed');
