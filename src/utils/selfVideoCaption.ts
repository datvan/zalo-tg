import { copyFileSync, existsSync, unlinkSync } from 'fs';
import path from 'path';

const pendingSelfVideoCaptions = new Map<string, { caption: string; at: number }>();
const pendingSelfVideoFallbacks = new Map<string, { localPath: string; caption: string; timer: NodeJS.Timeout }>();

function msgIdFromResult(result: unknown): string | undefined {
  const value = result as { msgId?: unknown; message?: { msgId?: unknown } };
  const msgId = value?.msgId ?? value?.message?.msgId;
  return msgId == null ? undefined : String(msgId);
}

const pendingSelfVideoMessages = new Map<string, number>();
const pendingSelfVideoUrls = new Map<string, number>();

function normalizeSelfVideoUrl(url: string): string {
  return url.trim().replace(/[\])}>.,!?'"]+$/, '').toLowerCase();
}

export function rememberSelfVideoMessage(result: unknown): void {
  pruneMarkers();
  const msgId = msgIdFromResult(result);
  if (msgId) pendingSelfVideoMessages.set(msgId, Date.now());
}

export function consumeSelfVideoMessage(msgId: string): boolean {
  const at = pendingSelfVideoMessages.get(msgId);
  pendingSelfVideoMessages.delete(msgId);
  return at !== undefined && Date.now() - at < 30 * 60_000;
}

export function rememberSelfVideoUrl(url: string): void {
  pruneMarkers();
  const normalized = normalizeSelfVideoUrl(url);
  if (normalized) pendingSelfVideoUrls.set(normalized, Date.now());
}

export function consumeSelfVideoUrl(url: string): boolean {
  const key = normalizeSelfVideoUrl(url);
  const at = pendingSelfVideoUrls.get(key);
  pendingSelfVideoUrls.delete(key);
  return at !== undefined && Date.now() - at < 30 * 60_000;
}


function removeFileQuietly(localPath: string): void {
  try {
    if (existsSync(localPath)) unlinkSync(localPath);
  } catch { /* ignore cleanup failure */ }
}

export function rememberSelfVideoCaption(result: unknown, caption: string): void {
  pruneMarkers();
  const msgId = msgIdFromResult(result);
  if (msgId) pendingSelfVideoCaptions.set(msgId, { caption, at: Date.now() });
}

export function hasSelfVideoCaption(msgId: string): boolean {
  pruneMarkers();
  return pendingSelfVideoCaptions.has(msgId);
}

export function takeSelfVideoCaption(msgId: string): string | undefined {
  pruneMarkers();
  const caption = pendingSelfVideoCaptions.get(msgId)?.caption;
  if (caption) pendingSelfVideoCaptions.delete(msgId);
  return caption;
}

export function rememberSelfVideoFallback(result: unknown, localPath: string, caption: string, ttlMs = 180_000): void {
  pruneMarkers();
  const msgId = msgIdFromResult(result);
  if (!msgId || !existsSync(localPath)) return;
  dropSelfVideoFallback(msgId);
  const parsed = path.parse(localPath);
  const fallbackPath = path.join(parsed.dir, `${parsed.name}_selfmirror_${msgId.replace(/[^\w.-]/g, '_')}${parsed.ext || '.mp4'}`);
  copyFileSync(localPath, fallbackPath);
  const timer = setTimeout(() => dropSelfVideoFallback(msgId), ttlMs);
  pendingSelfVideoFallbacks.set(msgId, { localPath: fallbackPath, caption, timer });
}

export function takeSelfVideoFallback(msgId: string): { localPath: string; caption: string } | undefined {
  const fallback = pendingSelfVideoFallbacks.get(msgId);
  if (!fallback) return undefined;
  pendingSelfVideoFallbacks.delete(msgId);
  clearTimeout(fallback.timer);
  return { localPath: fallback.localPath, caption: fallback.caption };
}

export function dropSelfVideoFallback(msgId: string): void {
  const fallback = pendingSelfVideoFallbacks.get(msgId);
  if (!fallback) return;
  pendingSelfVideoFallbacks.delete(msgId);
  clearTimeout(fallback.timer);
  removeFileQuietly(fallback.localPath);
}

function pruneMarkers(): void {
  for (const [key, value] of pendingSelfVideoCaptions) if (Date.now() - value.at > 30 * 60_000) pendingSelfVideoCaptions.delete(key);
  for (const map of [pendingSelfVideoMessages, pendingSelfVideoUrls]) for (const [key, at] of map) if (Date.now() - at > 30 * 60_000) {
    map.delete(key);
    pendingSelfVideoCaptions.delete(key);
  }
}
export function clearSelfVideoMarkers(): void {
  for (const key of pendingSelfVideoFallbacks.keys()) dropSelfVideoFallback(key);
  pendingSelfVideoMessages.clear(); pendingSelfVideoUrls.clear(); pendingSelfVideoCaptions.clear();
}
