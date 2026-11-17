import assert from 'node:assert/strict';
import { AudioRequiredError, deriveH265RateControl, decideAudioNormalization, encodeH265, isH265PassthroughEligible, probeMedia, MediaProbeError } from '../src/utils/media.ts';

function probeChild(json, code = 0) {
  const handlers = new Map();
  const streams = {
    stdout: { on: (event, handler) => streams.stdout[event] = handler },
    stderr: { on: (event, handler) => streams.stderr[event] = handler },
    on: (event, handler) => handlers.set(event, handler),
  };
  queueMicrotask(() => {
    streams.stdout.data?.(json);
    streams.stderr.data?.('');
    handlers.get('close')?.(code);
  });
  return streams;
}

const probe = {
  path: 'source.mp4',
  sizeBytes: 10_000_000,
  durationSeconds: 10,
  formatNames: ['mov,mp4,m4a,3gp,3g2,mj2'],
  video: {
    codec: 'hevc',
    profile: 'Main',
    codecTag: 'hvc1',
    pixelFormat: 'yuv420p',
    width: 1280,
    height: 720,
    fps: 30,
  },
  audio: {
    codec: 'aac',
    sampleRate: 48000,
    channels: 2,
    bitrateBps: 128000,
  },
};

const rate = deriveH265RateControl(probe, { byteBudget: probe.sizeBytes, durationSeconds: probe.durationSeconds });
assert.deepEqual(rate, {
  sourceVideoBps: 7_872_000,
  targetVideoBps: 6_691_200,
  maxRateBps: 7_632_000,
  bufferSizeBps: 15_264_000,
});

assert.deepEqual(decideAudioNormalization({ hasAudio: true, inputLufs: -30, inputTruePeakDbtp: -10 }), {
  kind: 'boost',
  gainDb: 8,
});
assert.deepEqual(decideAudioNormalization({ hasAudio: true, inputLufs: -18, inputTruePeakDbtp: -3 }), {
  kind: 'none',
  gainDb: 0,
});
assert.deepEqual(decideAudioNormalization({ hasAudio: false }), {
  kind: 'none',
  gainDb: 0,
});
assert.deepEqual(decideAudioNormalization({ hasAudio: true, inputLufs: Number.NEGATIVE_INFINITY, inputTruePeakDbtp: -10 }), {
  kind: 'invalid-measurement',
  gainDb: 0,
});

assert.equal(isH265PassthroughEligible(probe, { kind: 'none', gainDb: 0, audioCompatible: true }), true);
assert.equal(isH265PassthroughEligible({ ...probe, video: { ...probe.video, codec: 'h264' } }, { kind: 'none', gainDb: 0, audioCompatible: true }), false);
assert.equal(isH265PassthroughEligible(probe, { kind: 'boost', gainDb: 2, audioCompatible: true }), false);

const silentProbe = { ...probe, audio: undefined };
const passthrough = await encodeH265('source.mp4', { probe: silentProbe, purpose: 'direct-zalo', requireAudio: false });
assert.equal(passthrough.kind, 'passthrough');
assert.equal(passthrough.path, 'source.mp4');
await assert.rejects(
  () => encodeH265('source.mp4', { probe: silentProbe, purpose: 'social', requireAudio: true }),
  error => error instanceof AudioRequiredError,
);

const parsed = await probeMedia('package.json', {
  spawn: () => probeChild(JSON.stringify({
    format: { format_name: 'mov,mp4,m4a,3gp,3g2,mj2', duration: '10.5', bit_rate: '8000000' },
    streams: [
      { codec_type: 'video', codec_name: 'hevc', profile: 'Main', codec_tag_string: 'hvc1', pix_fmt: 'yuv420p', width: 1280, height: 720, avg_frame_rate: '30000/1001', bit_rate: '7872000' },
      { codec_type: 'audio', codec_name: 'aac', sample_rate: '48000', channels: 2, channel_layout: 'stereo', bit_rate: '128000' },
    ],
  })),
});
assert.equal(parsed.durationSeconds, 10.5);
assert.equal(parsed.video.fps, 30000 / 1001);
assert.equal(parsed.video.bitrateBps, 7872000);
assert.equal(parsed.audio?.codec, 'aac');

await assert.rejects(
  () => probeMedia('package.json', {
    spawn: () => probeChild(JSON.stringify({ format: { duration: '1' }, streams: [] })),
  }),
  error => error instanceof MediaProbeError,
);

console.log('h265 policy red/green checks passed');
