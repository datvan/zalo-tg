export type SocialVideoSkipReason = 'not-video' | 'unavailable';

export class SocialVideoSkip extends Error {
  constructor(public readonly reason: SocialVideoSkipReason, public readonly detail?: 'reviewing' | 'removed') { super(reason); }
}

export function tikTokSkipDetail(data: string): 'reviewing' | 'removed' | undefined {
  if (/status_reviewing/i.test(data)) return 'reviewing';
  if (/\b(?:private|removed|deleted)\b/i.test(data)) return 'removed';
  return undefined;
}

export function classifyFacebookFailure(error: string, authenticated: boolean): SocialVideoSkipReason | undefined {
  return authenticated && /\bNo video (?:formats )?found\b/i.test(error) ? 'not-video' : undefined;
}

export function classifyTikTokData(data: string): SocialVideoSkipReason | undefined {
  if (/"statusCode"\s*:\s*10204\b/.test(data) || /"status(?:Msg|_msg|Message)"\s*:\s*"[^"]*\b(?:content unavailable|content is unavailable|private (?:account|video|content)|(?:video|content|post) (?:is |was )?(?:unavailable|private|removed|deleted))\b/i.test(data)) return 'unavailable';
  if (/"imagePost"\s*:\s*\{\s*"[^"\s]+"\s*:/.test(data)) return 'not-video';
  return undefined;
}
