import assert from 'assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';

const dataDir = mkdtempSync(path.join(os.tmpdir(), 'zalo-tg-repost-index-'));
process.env.DATA_DIR = dataDir;
const index = await import('../dist/utils/socialVideoRepostIndex.js');
const scope = '35:zalo-room:1';
const canonicalKey = 'facebook:reel/123';

assert.equal(index.getSocialVideoRepostReference('zalo', scope, canonicalKey), undefined);
assert.equal(index.claimSocialVideoRepost('zalo', scope, canonicalKey), true);
assert.equal(index.claimSocialVideoRepost('zalo', scope, canonicalKey), false);
index.releaseSocialVideoRepost('zalo', scope, canonicalKey);
assert.equal(index.claimSocialVideoRepost('zalo', scope, canonicalKey), true);
index.saveSocialVideoRepostReference({
  canonicalKey,
  sourceUrl: 'https://www.facebook.com/reel/123?utm_source=test',
  target: 'zalo',
  scope,
  parts: [
    { index: 1, referenceUrl: 'https://cdn.example/part-2' },
    { index: 0, referenceUrl: 'https://cdn.example/part-1' },
  ],
});
index.releaseSocialVideoRepost('zalo', scope, canonicalKey);
const saved = index.getSocialVideoRepostReference('zalo', scope, canonicalKey);
assert.deepEqual(saved?.parts.map(part => part.index), [0, 1]);
assert.match(readFileSync(path.join(dataDir, 'social-video-repost-index.json'), 'utf8'), /facebook:reel\/123/);
index.saveSocialVideoRepostReference({ canonicalKey: 'youtube:no-reference', sourceUrl: 'https://youtu.be/no-reference', target: 'zalo', scope, parts: [] });
const reloadedIndex = await import('../dist/utils/socialVideoRepostIndex.js?reloaded');
assert.deepEqual(reloadedIndex.getSocialVideoRepostReference('zalo', scope, canonicalKey), saved);
assert.deepEqual(reloadedIndex.getSocialVideoRepostReference('zalo', scope, 'youtube:no-reference')?.parts, []);
index.deleteSocialVideoRepostReference('zalo', scope, canonicalKey);
index.deleteSocialVideoRepostReference('zalo', scope, 'youtube:no-reference');
assert.equal(index.getSocialVideoRepostReference('zalo', scope, canonicalKey), undefined);
rmSync(dataDir, { recursive: true, force: true });
console.log('social video repost index ok');
