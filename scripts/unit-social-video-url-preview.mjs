import assert from 'node:assert/strict';
import { canonicalSocialVideoKey, extractSocialPostUrls, extractSocialVideoUrls } from '../src/utils/socialVideoUrl.ts';

const short = 'https://vt.tiktok.com/Example123/';
const productId = '1738116836291806648';
const videoId = '7712794875497893126';
const video = `https://www.tiktok.com/@_/video/${videoId}`;
const youtube = 'https://youtu.be/independent';
const card = (metadata, changes = {}) => JSON.stringify({
  title: short, description: 'Shopping On TikTok Shop',
  href: `https://www.tiktok.com/view/product/${productId}?ec_search_share_params=${encodeURIComponent(JSON.stringify(metadata))}`,
  thumb: 'https://example.com/image.jpg', childnumber: 0, action: 'recommened.link', params: '{}', type: '', ...changes,
});
const product = { product_id: productId, group_id: productId, token_type: 'product_card', enter_from: 'mall' };
const videoMeta = { product_id: productId, group_id: videoId, token_type: 'video', enter_from: 'homepage_hot', share_material: 'product_card' };
const secondId = '1737635740191328021';
const secondCard = card({ ...videoMeta, product_id: secondId, share_material_id: secondId }).replace(`/product/${productId}?`, `/product/${secondId}?`);
for (const extract of [extractSocialPostUrls, extractSocialVideoUrls]) {
  assert.deepEqual(extract(card(product)), []);
  assert.deepEqual(extract(card(videoMeta)), [video]);
  assert.deepEqual(extract(secondCard), [video]);
  assert.deepEqual(extract(card(videoMeta, { description: youtube })), [youtube, video]);
  assert.deepEqual(extract(card(videoMeta, { description: `${video} ${youtube} ${video}` })), [video, youtube]);
  for (const metadata of [{}, { ...videoMeta, group_id: 7712794875497893126 }, { ...videoMeta, group_id: 'bad' }, { ...videoMeta, product_id: '123' }, { ...videoMeta, share_material_id: '123' }, { ...product, group_id: '123' }]) {
    const urls = extract(card(metadata));
    assert.equal(urls[0], short);
    assert.equal(urls.length, 2);
    assert(!urls.includes(video));
  }
  assert.equal(extract(card(videoMeta, { action: 'other' })).length, 2);
  assert.equal(extract(card(videoMeta, { title: 'https://example.com/' })).length, 1);
  assert.equal(extract(card(videoMeta, { href: 'https://www.tiktok.com/view/product/123?ec_search_share_params=%7B' })).length, 2);
  assert.deepEqual(extract(`text ${short} ${youtube} ${short}`), [short, youtube]);
}
assert.notEqual(canonicalSocialVideoKey('https://www.tiktok.com/view/product/123'), canonicalSocialVideoKey('https://www.tiktok.com/view/product/456'));
assert.equal(canonicalSocialVideoKey(short), 'tiktok:short:Example123');
console.log('social video preview tests passed');
