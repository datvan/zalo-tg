import assert from 'node:assert/strict';
import { encodeH265, runSizeGuardedFfmpeg, SegmentOversizeError, VideoCancellationError, VideoOversizeError } from '../src/utils/media.ts';

const handlers = new Map();
let closeObserved = false;
let killCalls = 0;
let removeBeforeClose = false;
const child = {
  pid: 4321,
  on(event, handler) {
    handlers.set(event, handler);
    return this;
  },
};

await assert.rejects(
  () => runSizeGuardedFfmpeg({
    args: ['-y', 'source.mp4', 'output.mp4'],
    outputPath: 'output.mp4',
    maxOutputBytes: 100,
  }, {
    spawn: () => child,
    outputSize: () => 101,
    killTree: async pid => {
      killCalls++;
      assert.equal(pid, 4321);
      handlers.get('close')(0);
    },
    removeOutput: async () => {
      removeBeforeClose = !closeObserved;
    },
    onClose: () => {
      closeObserved = true;
    },
  }),
  error => error instanceof VideoOversizeError,
);

assert.equal(killCalls, 1);
assert.equal(removeBeforeClose, false);
assert.equal(closeObserved, true);

const segmentHandlers = new Map();
const segmentChild = {
  pid: 9876,
  on(event, handler) {
    segmentHandlers.set(event, handler);
    return this;
  },
};
let segmentKillCalls = 0;
let segmentRemoved = false;
await assert.rejects(
  () => encodeH265('source.mp4', {
    purpose: 'social-segment',
    requireAudio: false,
    probe: {
      path: 'source.mp4', sizeBytes: 1_000_000, durationSeconds: 10, formatNames: ['mp4'],
      video: { codec: 'h264', profile: 'High', codecTag: 'avc1', pixelFormat: 'yuv420p', width: 1280, height: 720, fps: 30 },
    },
    startSeconds: 0,
    durationSeconds: 5,
    maxOutputBytes: 100,
    sizeGuardedDeps: {
      spawn: () => segmentChild,
      outputSize: () => 101,
      killTree: async pid => {
        segmentKillCalls++;
        assert.equal(pid, 9876);
        segmentHandlers.get('close')(0);
      },
      removeOutput: async () => { segmentRemoved = true; },
    },
  }),
  error => error instanceof SegmentOversizeError && error.outputPath !== 'source.mp4',
);
assert.equal(segmentKillCalls, 1);
assert.equal(segmentRemoved, true);

const cancelHandlers = new Map();
let forceKillCalls = 0;
let cancelRemoved = false;
const cancelChild = {
  pid: 6789,
  on(event, handler) {
    cancelHandlers.set(event, handler);
    return this;
  },
  kill() {
    forceKillCalls++;
    cancelHandlers.get('close')(137);
    return true;
  },
};
await assert.rejects(
  () => runSizeGuardedFfmpeg({ args: [], outputPath: 'cancel.mp4', maxOutputBytes: 100 }, {
    spawn: () => cancelChild,
    outputSize: () => 101,
    killTree: async () => { throw new Error('taskkill unavailable'); },
    removeOutput: async () => { cancelRemoved = true; },
  }),
  error => error instanceof VideoCancellationError,
);
assert.equal(forceKillCalls, 1);
assert.equal(cancelRemoved, true);

console.log('h265 process red/green checks passed');
