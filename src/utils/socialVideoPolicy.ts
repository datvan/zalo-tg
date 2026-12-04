const ENV_KEY = 'ZALO_SOCIAL_VIDEO_REPOST_GROUP_IDS';

function parseGroupIds(raw: string | undefined): string[] {
  return [...new Set((raw ?? '').split(',')
    .map(value => value.trim())
    .filter(value => /^\d+$/.test(value)))];
}

/** Only explicitly configured Zalo groups may trigger automatic social-video reposts. */
export function allowedSocialVideoGroupIds(): string[] {
  return parseGroupIds(process.env[ENV_KEY]);
}

export function canAutoRepostSocialVideoGroup(zaloId: string | undefined, threadType: number | undefined): boolean {
  return threadType === 1 && zaloId !== undefined && allowedSocialVideoGroupIds().includes(zaloId);
}
