import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { spawn, assertJobActive } from './jobContext.js';
import { cleanTemp } from './media.js';

type Measurement = Record<'input_i' | 'input_tp' | 'input_lra' | 'input_thresh' | 'target_offset', string>;

export function parseLoudnormMeasurement(stderr: string): Measurement | undefined {
  const json = [...stderr.matchAll(/\{[^{}]*"input_i"[^{}]*\}/g)].at(-1)?.[0];
  try {
    const value = JSON.parse(json ?? '') as Record<string, unknown>;
    const keys = ['input_i', 'input_tp', 'input_lra', 'input_thresh', 'target_offset'] as const;
    if (keys.some(key => value[key] === undefined || !Number.isFinite(Number(value[key])))) return undefined;
    return Object.fromEntries(keys.map(key => [key, String(value[key])])) as Measurement;
  } catch { return undefined; }
}

export function loudnormFilter(target: number, measurement?: Measurement): string {
  const base = `loudnorm=I=${target}:TP=-1.0:LRA=11`;
  return measurement ? `${base}:measured_I=${measurement.input_i}:measured_TP=${measurement.input_tp}:measured_LRA=${measurement.input_lra}:measured_thresh=${measurement.input_thresh}:offset=${measurement.target_offset}:linear=true` : base;
}

function ffmpeg(args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffmpeg', args, { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', data => { stderr = (stderr + String(data)).slice(-16000); });
    child.on('error', reject);
    child.on('close', code => code === 0 ? resolve(stderr) : reject(new Error(`ffmpeg exit ${code}: ${stderr.slice(-1000)}`)));
  });
}

function audioBitrate(inputPath: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    const child = spawn('ffprobe', ['-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=bit_rate', '-of', 'json', inputPath], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    child.stdout.on('data', data => { stdout += String(data); });
    child.on('error', reject);
    child.on('close', code => {
      try {
        if (code !== 0) throw new Error(`ffprobe exit ${code}`);
        const streams = (JSON.parse(stdout) as { streams: Array<{ bit_rate?: string }> }).streams;
        if (!streams.length) return resolve(undefined);
        const bitrate = Number(streams[0]?.bit_rate);
        resolve(bitrate > 0 && Number.isFinite(bitrate) ? Math.min(Math.floor(bitrate), 128_000) : 128_000);
      } catch (error) { reject(error); }
    });
  });
}

export function socialAudioTarget(): number | undefined {
  if (/^(0|false|off)$/i.test(process.env.AUDIO_LOUDNORM_ENABLED?.trim() ?? '')) return undefined;
  const configured = Number(process.env.AUDIO_LOUDNORM_LUFS ?? -14.5);
  return Number.isFinite(configured) && configured >= -70 && configured <= -5 ? configured : -14.5;
}

export async function normalizeSocialAudio(inputPath: string, target = socialAudioTarget()): Promise<string> {
  if (target === undefined) return inputPath;
  const output = path.join(path.dirname(inputPath), `loudnorm_${randomUUID()}.mp4`);
  try {
    const bitrate = await audioBitrate(inputPath);
    if (bitrate === undefined) return inputPath;
    let measurement: Measurement | undefined;
    try {
      measurement = parseLoudnormMeasurement(await ffmpeg(['-hide_banner', '-nostats', '-i', inputPath, '-map', '0:a:0', '-af', `${loudnormFilter(target)}:print_format=json`, '-f', 'null', process.platform === 'win32' ? 'NUL' : '/dev/null']));
      if (!measurement) console.warn('[SocialVideo] Invalid loudness measurement; using one pass');
    } catch (error) {
      assertJobActive();
      console.warn('[SocialVideo] Loudness measurement failed; using one pass:', error);
    }
    assertJobActive();
    await ffmpeg(['-y', '-i', inputPath, '-map', '0:v:0?', '-map', '0:a:0', '-c:v', 'copy', '-af', loudnormFilter(target, measurement), '-c:a', 'aac', '-b:a', String(bitrate), '-movflags', '+faststart', output]);
    assertJobActive();
    return output;
  } catch (error) {
    await cleanTemp(output);
    assertJobActive();
    console.warn('[SocialVideo] Audio normalization failed; using original:', error);
    return inputPath;
  }
}
