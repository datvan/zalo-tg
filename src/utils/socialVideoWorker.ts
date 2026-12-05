import { escapeHtml } from './format.js';
import { createReadStream } from 'node:fs';
import type { ZaloAPI } from '../zalo/types.js';
import { sentMsgStore } from '../store.js';
import { tgBot } from '../telegram/bot.js';
import { config } from '../config.js';
import { cleanTemp, getVideoInfo } from './media.js';
import { extractSocialVideoUrls, downloadSocialVideo, prepareTelegramVideoPaths, prepareZaloVideoPaths, formatSocialVideoCaption, createSocialVideoThumbnail } from './socialVideo.js';
import { buildSocialVideoJobPartManifest, hasSocialVideoDeliveryReceipts, hasSocialVideoJobPartManifestMismatch, markSocialVideoJobPartDone, markSocialVideoJobSourcePartDone, setSocialVideoJobPartCounts, setSocialVideoJobPartManifests, setSocialVideoJobAudioTarget, skipSocialVideoJob, socialVideoJobPartClientId, type DurableSocialVideoJob } from './durableSocialVideoQueue.js';
import { rememberSelfVideoCaption, rememberSelfVideoFallback, rememberSelfVideoMessage, rememberSelfVideoUrl } from './selfVideoCaption.js';
import { sendZaloVideoWithClientId } from './zaloSendVideoWithClientId.js';
import { claimSocialVideoRepost, getSocialVideoRepostReference, releaseSocialVideoRepost, saveSocialVideoRepostReference } from './socialVideoRepostIndex.js';
import { assertJobActive } from './jobContext.js';
import { positiveEnv } from './paths.js';
import { SocialVideoSkip } from './socialVideoClassification.js';
import { getSocialVideoJob, listSocialVideoJobs } from './durableSocialVideoQueue.js';
import { normalizeMessageId } from './messageId.js';
import { normalizeSocialAudio, socialAudioTarget } from './audioLoudnorm.js';
const productionDependencies = { downloadSocialVideo, prepareZaloVideoPaths, prepareTelegramVideoPaths, getVideoInfo, createSocialVideoThumbnail, telegram: tgBot.telegram, cleanTemp, sleep: (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)) };

export function createSocialVideoWorker(dependencies = productionDependencies) {
  const { downloadSocialVideo, prepareZaloVideoPaths, prepareTelegramVideoPaths, getVideoInfo, createSocialVideoThumbnail, telegram, cleanTemp, sleep } = dependencies;
  return async (api: ZaloAPI | (() => ZaloAPI | null), job: DurableSocialVideoJob, saveMapping?: (sent: { message_id: number }) => void, sendOptions?: Parameters<typeof tgBot.telegram.sendVideo>[2]): Promise<boolean> => {
    if (job.operatorHold) return false;
    const currentApi = (): ZaloAPI => {
      const current = typeof api === 'function' ? api() : api;
      if (!current) throw new Error('Zalo disconnected; durable video job retained');
      return current;
    };
    assertJobActive();
    if (job.source === 'zalo' && hasSocialVideoDeliveryReceipts(job)) {
      return true;
    }
    const target = job.source === 'zalo' ? 'telegram' : 'zalo';
    const shouldDeduplicate = config.socialVideo.deduplicateLinks && job.source !== 'zalo';
    const scope = `${job.topicId}:${job.zaloId}:${job.threadType}`;
    if (shouldDeduplicate) {
      const cached = getSocialVideoRepostReference(target, scope, job.canonicalKey);
      if (cached) {
        skipSocialVideoJob(job.id);
        console.log(`[TG->Zalo][SocialVideo] Skipped duplicate link key=${job.canonicalKey}`);
        return false;
      }
    }
    if (shouldDeduplicate && !claimSocialVideoRepost(target, scope, job.canonicalKey)) {
      skipSocialVideoJob(job.id);
      console.log(`[TG->Zalo][SocialVideo] Skipped duplicate already processing key=${job.canonicalKey}`);
      return false;
    }
    const localPaths: string[] = [];
    const downloadedPaths: string[] = [];
    const telegramPaths: string[] = [];
    const referenceParts = new Map<number, { index: number; referenceUrl: string }>(Object.entries((target === 'telegram' ? job.sentParts : job.sourceSentParts) ?? {}).flatMap(([index, part]) => part.referenceUrl ? [[Number(index), { index: Number(index), referenceUrl: part.referenceUrl }]] : []));
    const telegramPartResults = new Set<number>(Object.keys(job.sentParts ?? {}).map(Number));
    try {
      const sleepSocialUpload = sleep;
      console.log(`[TG->Zalo][SocialVideo] Downloading ${job.label}: ${job.url}`);
      assertJobActive();
      const hasReceipts = Object.keys(job.sentParts ?? {}).length > 0 || Object.keys(job.sourceSentParts ?? {}).length > 0;
      const audioTarget = job.audioLoudnormTarget !== undefined ? job.audioLoudnormTarget : hasReceipts ? null : socialAudioTarget() ?? null;
      if (job.audioLoudnormTarget === undefined) setSocialVideoJobAudioTarget(job.id, audioTarget);
      let downloadUrl = job.url;
      try {
        const card = JSON.parse(job.text);
        if (card && !Array.isArray(card) && card.action === 'recommened.link' && (job.url === card.title || job.url === card.href)) {
          const title = new URL(card.title);
          const href = new URL(card.href);
          const productId = href.pathname.match(/^\/view\/product\/(\d+)\/?$/i)?.[1];
          const params = href.searchParams.getAll('ec_search_share_params');
          const meta = params.length === 1 ? JSON.parse(params[0]) : null;
          const urls = extractSocialVideoUrls(job.text);
          if (/^https?:$/.test(title.protocol) && /^(vt|vm)\.tiktok\.com$/i.test(title.hostname)
            && !title.username && !title.password && !title.port
            && /^\/[^/]+\/?$/.test(title.pathname) && !title.search && !title.hash
            && /^https?:$/.test(href.protocol) && /^(www\.|m\.)?tiktok\.com$/i.test(href.hostname)
            && !href.username && !href.password && !href.port
            && productId && meta?.product_id === productId && meta.token_type === 'video'
            && typeof meta.group_id === 'string' && /^\d+$/.test(meta.group_id) && meta.group_id !== productId
            && urls.length === 1 && urls[0] === `https://www.tiktok.com/@_/video/${meta.group_id}`) downloadUrl = urls[0];
        }
      } catch { /* Keep the original URL for non-preview text. */ }
      const downloaded = await downloadSocialVideo(downloadUrl, audioTarget !== null);
      if (downloadUrl !== job.url) downloaded.meta.sourceUrl = job.url;
      assertJobActive();
      downloadedPaths.push(...downloaded.paths);
      const normalizedPaths: string[] = [];
      for (const inputPath of downloaded.paths) {
        const normalized = audioTarget === null ? inputPath : await normalizeSocialAudio(inputPath, audioTarget);
        normalizedPaths.push(normalized);
        downloadedPaths.push(normalized);
      }
      const preparedZaloPaths = await prepareZaloVideoPaths(normalizedPaths, downloaded.requireAudio, audioTarget !== null);
      const preparedTelegramPaths = await prepareTelegramVideoPaths(normalizedPaths, downloaded.requireAudio, audioTarget !== null);
      localPaths.push(...preparedZaloPaths);
      telegramPaths.push(...preparedTelegramPaths);
      const telegramManifest = await buildSocialVideoJobPartManifest(preparedTelegramPaths);
      const zaloManifest = await buildSocialVideoJobPartManifest(preparedZaloPaths);
      // Link previews can expose two URLs for one video in the same source message.
      if (job.source === 'zalo' && normalizeMessageId(job.sourceMessageId)
        && !Object.keys(job.sentParts ?? {}).length && !Object.keys(job.sourceSentParts ?? {}).length
        && listSocialVideoJobs().some(other => other.id !== job.id && other.source === job.source
          && other.sourceMessageId === job.sourceMessageId && other.topicId === job.topicId
          && other.zaloId === job.zaloId && other.threadType === job.threadType
          && hasSocialVideoDeliveryReceipts(other)
          && other.telegramPartManifest?.every(part => Boolean(part.sha256)) && other.telegramPartManifest.length > 0
          && other.zaloPartManifest?.every(part => Boolean(part.sha256)) && other.zaloPartManifest.length > 0
          && !hasSocialVideoJobPartManifestMismatch({ ...other, partManifest: other.telegramPartManifest }, telegramManifest)
          && !hasSocialVideoJobPartManifestMismatch({ ...other, partManifest: other.zaloPartManifest }, zaloManifest))) {
        skipSocialVideoJob(job.id);
        console.log(`[SocialVideo] Skipped identical video alias from source ${job.sourceMessageId}`);
        return false;
      }
      const telegramChanged = job.telegramPartManifest?.length
        ? hasSocialVideoJobPartManifestMismatch({ ...job, partManifest: job.telegramPartManifest }, telegramManifest)
        : false;
      const zaloChanged = job.zaloPartManifest?.length
        ? hasSocialVideoJobPartManifestMismatch({ ...job, partManifest: job.zaloPartManifest }, zaloManifest)
        : hasSocialVideoJobPartManifestMismatch(job, zaloManifest);
      if ((telegramChanged && Object.keys(job.sentParts ?? {}).length) || (zaloChanged && Object.keys(job.sourceSentParts ?? {}).length)) throw new Error('Video manifest changed after delivery; receipts preserved, operator review required');
      setSocialVideoJobPartCounts(job.id, preparedTelegramPaths.length, preparedZaloPaths.length);
      if (telegramChanged || zaloChanged) {
        console.warn(`[TG->Zalo][SocialVideo] Download changed for ${job.id}; resetting affected part progress telegram=${telegramChanged} zalo=${zaloChanged}`);
        setSocialVideoJobPartManifests(job.id, telegramManifest, zaloManifest, telegramChanged, zaloChanged);
        job = { ...job, partManifest: zaloManifest, telegramPartManifest: telegramManifest, zaloPartManifest: zaloManifest, ...(telegramChanged ? { sentParts: undefined } : {}), ...(zaloChanged ? { sourceSentParts: undefined } : {}) };
        if (zaloChanged) referenceParts.clear();
        if (telegramChanged) telegramPartResults.clear();
      } else {
        setSocialVideoJobPartManifests(job.id, telegramManifest, zaloManifest);
      }
      const withSocialUploadTimeout = async <T>(promise: Promise<T>, label: string, timeoutMs = positiveEnv('SOCIAL_UPLOAD_TIMEOUT_MS', 120_000)): Promise<T> => {
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            promise,
            new Promise<T>((_, reject) => { timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs); }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      };
      const uploadSocialVideoWithRetry = async (localPath: string, partLabel: string) => {
        let lastErr: unknown;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            assertJobActive();
            return await withSocialUploadTimeout(currentApi().uploadAttachment(localPath, job.zaloId, job.threadType) as Promise<Array<{
              fileUrl?: string;
              normalUrl?: string;
              hdUrl?: string;
              thumbUrl?: string;
            }>>, `[TGZalo][SocialVideo] uploadAttachment ${partLabel}`);
          } catch (err) {
            assertJobActive();
            lastErr = err;
            if (attempt >= 3) break;
            const delay = 2000 * attempt;
            console.warn(`[TGZalo][SocialVideo] uploadAttachment ${partLabel} failed (${attempt}/3), retrying in ${delay}ms:`, err);
            await sleepSocialUpload(delay);
          }
        }
        throw lastErr;
      };
      const sendSocialVideoPartWithRetry = async (localPath: string, partIndex: number, partLabel: string, partCaption: string) => {
        let lastErr: unknown;
        const clientId = socialVideoJobPartClientId(job.id, partIndex);
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            assertJobActive();
            if (attempt > 1) console.log(`[TG->Zalo][SocialVideo] Retry upload+send ${partLabel} attempt=${attempt}/3`);
            const uploaded = await uploadSocialVideoWithRetry(localPath, partLabel);
            console.log(`[TG->Zalo][SocialVideo] Upload result ${partLabel} attempt=${attempt}/3:`, JSON.stringify(uploaded[0] ?? {}));
            const nativeVideoUrl = uploaded[0]?.fileUrl ?? uploaded[0]?.normalUrl ?? uploaded[0]?.hdUrl;
            let thumbnailPath: string | undefined;
            let thumbnailUrl: string | undefined;
            const videoInfo = await getVideoInfo(localPath).catch(() => ({ durationMs: 30_000, width: 720, height: 1280 }));
            try {
            assertJobActive();
              thumbnailPath = await createSocialVideoThumbnail(localPath);
              const thumbnailUploaded = await withSocialUploadTimeout(currentApi().uploadAttachment(thumbnailPath, job.zaloId, job.threadType) as Promise<Array<{
                fileUrl?: string;
                normalUrl?: string;
                hdUrl?: string;
                thumbUrl?: string;
              }>>, `[TG->Zalo][SocialVideo] uploadThumbnail ${partLabel}`);
              thumbnailUrl = thumbnailUploaded[0]?.thumbUrl ?? thumbnailUploaded[0]?.normalUrl ?? thumbnailUploaded[0]?.hdUrl ?? thumbnailUploaded[0]?.fileUrl;
              console.log(`[TG->Zalo][SocialVideo] Thumbnail result ${partLabel} attempt=${attempt}/3:`, JSON.stringify(thumbnailUploaded[0] ?? {}));
            } finally {
              if (thumbnailPath) cleanTemp(thumbnailPath);
            }
            if (!nativeVideoUrl || !thumbnailUrl) throw new Error('Missing videoUrl/thumbUrl from uploadAttachment');
            rememberSelfVideoUrl(nativeVideoUrl);
            sentMsgStore.markPendingSelf(job.zaloId, job.threadType as 0 | 1, partCaption);
            assertJobActive();
            const sendResult = await sendZaloVideoWithClientId(currentApi(), {
              msg: partCaption,
              videoUrl: nativeVideoUrl,
              thumbnailUrl,
              duration: videoInfo.durationMs,
              width: videoInfo.width,
              height: videoInfo.height,
            }, job.zaloId, job.threadType, clientId) as { msgId?: number | string; message?: { msgId?: number | string } } | undefined;
            markSocialVideoJobSourcePartDone(job.id, partIndex, clientId, sendResult, nativeVideoUrl);
            rememberSelfVideoMessage(sendResult);
            rememberSelfVideoCaption(sendResult, partCaption);
            rememberSelfVideoFallback(sendResult, localPath, partCaption);
            if (job.source !== 'zalo') rememberSelfVideoUrl(job.url);
            return { sendResult, uploaded };
          } catch (err) {
            assertJobActive();
            lastErr = err;
            if (attempt >= 3) break;
            const delay = 3000 * attempt;
            console.warn(`[TG->Zalo][SocialVideo] Send part ${partLabel} failed attempt=${attempt}/3, retrying in ${delay}ms:`, err);
            await sleepSocialUpload(delay);
          }
        }
        throw lastErr;
      };
      for (let i = 0; i < telegramPaths.length; i++) {
        assertJobActive();
        if (job.sentParts?.[String(i)]) continue;
        const partPath = telegramPaths[i]!;
        const videoInfo = await getVideoInfo(partPath).catch(() => ({ durationMs: 30_000, width: 720, height: 1280 }));
        let sent: Awaited<ReturnType<typeof telegram.sendVideo>> | undefined;
        let lastErr: unknown;
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            assertJobActive();
            const caption = formatSocialVideoCaption(downloaded.meta, telegramPaths.length > 1 ? `Part ${i + 1}/${telegramPaths.length}` : undefined);
            sent = await telegram.sendVideo(config.telegram.groupId, { source: createReadStream(partPath) }, {
              ...sendOptions,
              message_thread_id: job.topicId,
              caption: sendOptions?.parse_mode === 'HTML' ? escapeHtml(caption) : caption,
              duration: Math.round(videoInfo.durationMs / 1000), width: videoInfo.width, height: videoInfo.height,
            });
            break;
          } catch (err) {
            assertJobActive();
            lastErr = err;
            if (attempt >= 3) break;
            const delay = 3000 * attempt;
            console.warn(`[TG->TG][SocialVideo] Send part ${i + 1}/${telegramPaths.length} failed attempt=${attempt}/3, retrying in ${delay}ms:`, err);
            await sleepSocialUpload(delay);
          }
        }
        if (!sent) throw lastErr;
        telegramPartResults.add(i);
        const referenceUrl = `https://t.me/c/${String(config.telegram.groupId).replace(/^-100/, '')}/${sent.message_id}`;
        if (target === 'telegram') referenceParts.set(i, { index: i, referenceUrl });
        markSocialVideoJobPartDone(job.id, i, String(sent.message_id), sent, referenceUrl);
        saveMapping?.(sent);
        console.log(`[${job.source === 'zalo' ? 'Zalo\u2192TG' : 'TG->TG'}][SocialVideo] Sent part ${i + 1}/${telegramPaths.length} msgId=${sent.message_id}`);
      }
      for (let i = 0; i < (job.source === 'zalo' && !job.mirrorSource ? 0 : localPaths.length); i++) {
        assertJobActive();
        if (job.sourceSentParts?.[String(i)]) {
          console.log(`[TG->Zalo][SocialVideo] Skip already-sent part ${i + 1}/${localPaths.length} job=${job.id}`);
          continue;
        }
        const partLabel = `part ${i + 1}/${localPaths.length}`;
        const partCaption = formatSocialVideoCaption(downloaded.meta, localPaths.length > 1 ? `Part ${i + 1}/${localPaths.length}` : undefined);
        const { sendResult, uploaded } = await sendSocialVideoPartWithRetry(localPaths[i]!, i, partLabel, partCaption);
        const nativeVideoUrl = uploaded[0]?.fileUrl ?? uploaded[0]?.normalUrl ?? uploaded[0]?.hdUrl;
        if (nativeVideoUrl && target === 'zalo') referenceParts.set(i, { index: i, referenceUrl: nativeVideoUrl });
        rememberSelfVideoCaption(sendResult, partCaption);
        rememberSelfVideoFallback(sendResult, localPaths[i]!, partCaption);
        rememberSelfVideoMessage(sendResult);
        if (job.source !== 'zalo') rememberSelfVideoUrl(job.url);
        markSocialVideoJobSourcePartDone(job.id, i, socialVideoJobPartClientId(job.id, i), sendResult, nativeVideoUrl);
        console.log(`[${job.source === 'zalo' ? 'Zalo\u2192Zalo' : 'TG->Zalo'}][SocialVideo] ${job.source === 'zalo' ? 'Sent source part' : 'Sent native video'} ${partLabel} target=${job.threadType}:${job.zaloId} result=${JSON.stringify(sendResult ?? {})}`);
      }
      assertJobActive();
      if (shouldDeduplicate && localPaths.length > 0 && telegramPaths.every((_, index) => telegramPartResults.has(index))) {
        saveSocialVideoRepostReference({ canonicalKey: job.canonicalKey, sourceUrl: job.url, target, scope, parts: [...referenceParts.values()] });
      }
      assertJobActive();
      return true;
    } catch (err) {
      if (!(err instanceof SocialVideoSkip)) throw err;
      assertJobActive();
      const sendNotice = !getSocialVideoJob(job.id)?.skipNoticeAt;
      skipSocialVideoJob(job.id, err.reason, sendNotice);
      if (sendNotice) {
        const detail = err.reason === 'not-video' ? 'Link không phải video (bài ảnh/chữ)' : err.detail === 'reviewing' ? 'Video đang bị giữ lại kiểm duyệt' : err.detail === 'removed' ? 'Video đã bị gỡ hoặc để riêng tư' : 'Video không khả dụng';
        const message = `ℹ️ ${detail}, bot không repost: ${job.url}`;
        try {
          if (job.source === 'zalo') {
            sentMsgStore.markPendingSelf(job.zaloId, job.threadType as 0 | 1, message);
            await currentApi().sendMessage({ msg: message }, job.zaloId, job.threadType);
          } else {
            await telegram.sendMessage(config.telegram.groupId, message, { message_thread_id: job.topicId });
          }
        } catch (noticeError) { console.warn('[SocialVideo] Skip notice failed:', noticeError); }
      }
      console.log(`[SocialVideo] Skipped job=${job.id} reason=${err.reason}`);
      return false;
    } finally {
      if (shouldDeduplicate) releaseSocialVideoRepost(target, scope, job.canonicalKey);
      for (const localPath of new Set([...downloadedPaths, ...localPaths, ...telegramPaths])) await cleanTemp(localPath);
    }
  };


}
export const runDurableSocialVideoJob = createSocialVideoWorker();
