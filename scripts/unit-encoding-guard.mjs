import assert from 'assert/strict';
import { readFileSync } from 'fs';

const files = [
  'src/bridge.ts',
  'src/telegram/handler.ts',
  'src/zalo/handler.ts',
  'src/utils/media.ts',
  'src/utils/socialVideo.ts',
  'src/utils/socialVideoUrl.ts',
  'src/utils/socialVideoWorker.ts',
];
const text = files.map(file => readFileSync(file, 'utf8')).join('\n');
const videoText = [
  'src/utils/media.ts',
  'src/utils/socialVideo.ts',
  'src/utils/socialVietsub.ts',
].map(file => readFileSync(file, 'utf8')).join('\n');
const h265PolicyText = readFileSync('src/utils/media.ts', 'utf8').split('/** Convert Telegram video sticker')[0];

const videoCodecs = [...videoText.matchAll(/[\"']-c:v[\"']\s*,\s*[\"']([^\"']+)[\"']/g)].map(([, codec]) => codec);
assert.ok(videoCodecs.length > 0, 'no video encoder declarations found');
assert.ok(videoCodecs.every(codec => /_nvenc$/i.test(codec)), `non-NVENC video encoder found: ${videoCodecs.join(', ')}`);

assert.doesNotMatch(text, /(?:Ã.|Â.|â€|Ä‘|á»|ðŸ|�)/u);
assert.match(text, /Chưa đăng nhập Zalo/u);
assert.match(text, /Không tải được video; cần kiểm tra lại:/u);
assert.match(text, /Link này là TikTok photo post/u);
assert.match(text, /encodeVideoToH265/);
assert.match(text, /'-c:v', 'hevc_nvenc'/);
assert.doesNotMatch(text, /encodeVideoToH265[\s\S]{0,1200}(?:libx265|h264_nvenc)/u);
assert.match(text, /missing or empty output/);
assert.match(videoText, /probeMedia/);
assert.match(videoText, /'-rc', 'vbr'/);
assert.doesNotMatch(h265PolicyText, /'-cq'/u);
assert.match(videoText, /SegmentOversizeError/);

console.log('encoding guard ok');
