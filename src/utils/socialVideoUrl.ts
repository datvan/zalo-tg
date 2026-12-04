// Stop at JSON/string delimiters when Zalo embeds link previews as serialized payloads.
const SOCIAL_VIDEO_RE = /https?:\/\/(?:www\.|m\.|vt\.|vm\.)?(?:tiktok\.com\/[^\s"'<>\\\]}]+|youtube\.com\/[^\s"'<>\\\]}]+|youtu\.be\/[^\s"'<>\\\]}]+|facebook\.com\/(?:(?:reel|share\/r|share\/v)\/|watch(?:\/|\?))[^\s"'<>\\\]}]+|fb\.watch\/[^\s"'<>\\\]}]+|threads\.(?:com|net)\/(?:@[^\/\s"'<>\\\]}]+\/post\/|share\/)[^\s"'<>\\\]}]+|vk\.com\/video[^\s"'<>\\\]}]+|vkvideo\.ru\/video[^\s"'<>\\\]}]+)/i;
const SOCIAL_VIDEO_RE_GLOBAL = /https?:\/\/(?:www\.|m\.|vt\.|vm\.)?(?:tiktok\.com\/[^\s"'<>\\\]}]+|youtube\.com\/[^\s"'<>\\\]}]+|youtu\.be\/[^\s"'<>\\\]}]+|facebook\.com\/(?:(?:reel|share\/r|share\/v)\/|watch(?:\/|\?))[^\s"'<>\\\]}]+|fb\.watch\/[^\s"'<>\\\]}]+|threads\.(?:com|net)\/(?:@[^\/\s"'<>\\\]}]+\/post\/|share\/)[^\s"'<>\\\]}]+|vk\.com\/video[^\s"'<>\\\]}]+|vkvideo\.ru\/video[^\s"'<>\\\]}]+)/ig;
const UNSUPPORTED_SOCIAL_POST_RE = /https?:\/\/(?:www\.|m\.)?facebook\.com\/share\/(?:p|post)\/\S+/i;
export function extractSocialVideoUrl(text: string): string | undefined {
  return extractSocialVideoUrls(text)[0];
}

/** Keep non-video social posts visible to the queue/audit instead of silently dropping them. */
export function extractSocialPostUrls(text: string): string[] {
  text = normalizeTikTokPreview(text);
  const urls = [...text.matchAll(/https?:\/\/[^\s"'<>\\\]}]+/ig)].map(m => unwrapFacebookLoginUrl(m[0].replace(/[\])}>.,!?'\"]+$/, '')));
  return [...new Map(urls.filter(url => {
    try {
      return /(^|\.)(tiktok\.com|youtube\.com|youtu\.be|facebook\.com|fb\.watch|threads\.com|threads\.net|vk\.com|vkvideo\.ru|instagram\.com|twitter\.com|x\.com|reddit\.com|redd\.it)$/.test(new URL(url).hostname.toLowerCase());
    } catch { return false; }
  }).map(url => [canonicalSocialVideoKey(url), url])).values()];
}

function normalizeTikTokPreview(text: string): string {
  try {
    const card = JSON.parse(text);
    if (!card || typeof card !== 'object' || Array.isArray(card) || card.action !== 'recommened.link'
      || typeof card.title !== 'string' || typeof card.href !== 'string') return text;
    const title = new URL(card.title);
    const href = new URL(card.href);
    if (!/^https?:$/.test(title.protocol) || !/^(vt|vm)\.tiktok\.com$/i.test(title.hostname)
      || !/^\/[^/]+\/?$/.test(title.pathname) || title.search || title.hash
      || !/^https?:$/.test(href.protocol) || !/^(www\.|m\.)?tiktok\.com$/i.test(href.hostname)) return text;
    const productId = href.pathname.match(/^\/view\/product\/(\d+)\/?$/i)?.[1];
    const params = href.searchParams.getAll('ec_search_share_params');
    if (!productId || params.length !== 1) return text;
    const meta = JSON.parse(params[0]);
    if (!meta || meta.product_id !== productId || typeof meta.group_id !== 'string' || !/^\d+$/.test(meta.group_id)
      || (meta.share_material !== undefined && meta.share_material !== 'product_card')
      || (meta.share_material_id !== undefined && meta.share_material_id !== productId)) return text;
    if (meta.token_type === 'product_card' && meta.group_id === productId && meta.enter_from === 'mall') {
      card.title = '';
      card.href = '';
    } else if (meta.token_type === 'video' && meta.group_id !== productId && typeof meta.enter_from === 'string' && meta.enter_from) {
      card.title = '';
      card.href = `https://www.tiktok.com/@_/video/${meta.group_id}`;
    } else return text;
    return JSON.stringify(card);
  } catch { return text; }
}

function unwrapFacebookLoginUrl(url: string): string {
  for (let i = 0; i < 3; i++) {
    try {
      const parsed = new URL(url);
      if (!/(^|\.)facebook\.com$/i.test(parsed.hostname) || !/^\/login\/?$/i.test(parsed.pathname)) break;
      const next = new URL(parsed.searchParams.get('next') ?? '');
      if (!/^https?:$/.test(next.protocol) || !/(^|\.)facebook\.com$/i.test(next.hostname)) break;
      url = next.href;
    } catch { break; }
  }
  return url;
}

export function extractSocialVideoUrls(text: string): string[] {
  text = normalizeTikTokPreview(text);
  const urls: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(SOCIAL_VIDEO_RE_GLOBAL)) {
    const url = match[0].replace(/[\])}>.,!?'\"]+$/, '');
    // TikTok photo posts are not videos. yt-dlp currently returns "Unsupported URL" for
    // /@user/photo/<id>, so do not enqueue them into the social-video repost pipeline.
    // The original message/link will still be bridged as plain text.
    if (/tiktok\.com\/[^\s]+\/photo\/\d+/i.test(url)) continue;
    const key = canonicalSocialVideoKey(url);
    if (seen.has(key)) continue;
    seen.add(key);
    urls.push(url);
  }
  return urls;
}



export function extractUnsupportedSocialPostUrl(text: string): { url: string; reason: string } | undefined {
  const match = text.match(SOCIAL_VIDEO_RE);
  if (!match) {
    const unsupportedMatch = text.match(UNSUPPORTED_SOCIAL_POST_RE);
    if (!unsupportedMatch) return undefined;
    const unsupportedUrl = unsupportedMatch[0].replace(/[\])}>.,!?]+$/, '');
    return { url: unsupportedUrl, reason: 'Link này là Facebook post, không phải video nên bridge không tự tải/repost dạng video.' };
  }
  const url = match[0].replace(/[\])}>.,!?]+$/, '');
  if (/tiktok\.com\/[^\s]+\/photo\/\d+/i.test(url)) {
    return { url, reason: 'Link này là TikTok photo post, không phải video nên bridge chưa hỗ trợ tải/upload tự động.' };
  }
  return undefined;
}
export function canonicalSocialVideoKey(url: string): string {
  url = unwrapFacebookLoginUrl(url);
  try {
    const u = new URL(url);
    const host = u.hostname.replace(/^www\.|^m\./i, '').toLowerCase();
    if (host.includes('tiktok.com')) {
      const postMatch = u.pathname.match(/\/(video|photo)\/(\d+)/i);
      if (postMatch) return `tiktok:${postMatch[1].toLowerCase()}:${postMatch[2]}`;
      const productId = u.pathname.match(/^\/view\/product\/(\d+)\/?$/i)?.[1];
      if (productId) return `tiktok:product:${productId}`;
      const shortCode = u.pathname.split('/').filter(Boolean)[0];
      return `tiktok:short:${shortCode || url}`;
    }
    if (host.includes('youtube.com') || host.includes('youtu.be')) {
      const id = host.includes('youtu.be') ? u.pathname.split('/').filter(Boolean)[0] : (u.searchParams.get('v') ?? u.pathname.split('/').filter(Boolean).pop());
      return `youtube:${id || url}`;
    }
    if (host.includes('threads.com') || host.includes('threads.net')) {
      const shortcode = u.pathname.match(/\/post\/([^/?#]+)/i)?.[1] ?? u.pathname.split('/').filter(Boolean).pop();
      return `threads:${shortcode || url}`;
    }
    if (host.includes('facebook.com') || host.includes('fb.watch')) {
      const parts = u.pathname.split('/').filter(Boolean);
      const id = u.searchParams.get('v')
        ?? u.pathname.match(/^\/groups\/[^/]+\/(?:permalink|posts)\/(\d+)\/?$/)?.[1]
        ?? parts.find(part => /^\d{8,}$/.test(part)) ?? parts.join('/');
      return `facebook:${id || url}`;
    }
    if (host.includes('vk.com') || host.includes('vkvideo.ru')) {
      const m = u.pathname.match(/video(-?\d+_\d+)/i) ?? url.match(/video(-?\d+_\d+)/i);
      return `vk:${m?.[1] || u.pathname || url}`;
    }
  } catch { /* keep raw fallback */ }
  return url.toLowerCase().replace(/[?#].*$/, '');
}

export function socialVideoLabel(url: string): string {
  const lower = url.toLowerCase();
  if (lower.includes('tiktok.com')) return 'TikTok';
  if (lower.includes('youtu.be') || lower.includes('youtube.com')) return 'YouTube';
  if (lower.includes('facebook.com') || lower.includes('fb.watch')) return 'Facebook Reels';
  if (lower.includes('threads.com') || lower.includes('threads.net')) return 'Threads';
  if (lower.includes('vk.com') || lower.includes('vkvideo.ru')) return 'VK Video';
  return 'Social video';
}

