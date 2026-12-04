import { dataPath } from './paths.js';
import { readJson } from './atomicJson.js';
import { mkdirSync, renameSync, writeFileSync } from 'fs';
import path from 'path';


export type SocialVideoReferenceTarget = 'telegram' | 'zalo';

export interface SocialVideoReferencePart {
  index: number;
  referenceUrl: string;
  messageId?: number;
  sizeBytes?: number;
}

export interface SocialVideoRepostReference {
  canonicalKey: string;
  sourceUrl: string;
  target: SocialVideoReferenceTarget;
  scope: string;
  parts: SocialVideoReferencePart[];
  createdAt: string;
  updatedAt: string;
}

type IndexData = Record<string, SocialVideoRepostReference>;

const indexPath = dataPath('social-video-repost-index.json');
const index = loadIndex();
const claims = new Set<string>();

function key(target: SocialVideoReferenceTarget, scope: string, canonicalKey: string): string {
  return `${target}:${scope}:${canonicalKey}`;
}

function isReference(value: unknown): value is SocialVideoRepostReference {
  if (!value || typeof value !== 'object') return false;
  const item = value as Record<string, unknown>;
  return typeof item.canonicalKey === 'string'
    && typeof item.sourceUrl === 'string'
    && (item.target === 'telegram' || item.target === 'zalo')
    && typeof item.scope === 'string'
    && Array.isArray(item.parts)
    && item.parts.every(part => {
      if (!part || typeof part !== 'object') return false;
      const p = part as Record<string, unknown>;
      return Number.isInteger(p.index) && typeof p.referenceUrl === 'string' && p.referenceUrl.length > 0;
    })
    && typeof item.createdAt === 'string'
    && typeof item.updatedAt === 'string';
}

function loadIndex(): IndexData {
  const parsed = readJson<IndexData>(indexPath, () => ({}));
  if (!parsed || typeof parsed !== 'object' || Object.values(parsed).some(value => !isReference(value))) throw new Error(`Invalid repost index; original preserved: ${indexPath}`);
  return parsed;
}

function persist(): void {
  mkdirSync(path.dirname(indexPath), { recursive: true });
  const tempPath = `${indexPath}.${process.pid}.tmp`;
  writeFileSync(tempPath, JSON.stringify(index, null, 2), 'utf8');
  renameSync(tempPath, indexPath);
}

export function getSocialVideoRepostReference(
  target: SocialVideoReferenceTarget,
  scope: string,
  canonicalKey: string,
): SocialVideoRepostReference | undefined {
  return index[key(target, scope, canonicalKey)];
}

export function saveSocialVideoRepostReference(input: Omit<SocialVideoRepostReference, 'createdAt' | 'updatedAt'>): void {
  const now = new Date().toISOString();
  const entryKey = key(input.target, input.scope, input.canonicalKey);
  const existing = index[entryKey];
  index[entryKey] = {
    ...input,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    parts: [...input.parts].sort((a, b) => a.index - b.index),
  };
  persist();
}

export function deleteSocialVideoRepostReference(
  target: SocialVideoReferenceTarget,
  scope: string,
  canonicalKey: string,
): void {
  delete index[key(target, scope, canonicalKey)];
  persist();
}

export function claimSocialVideoRepost(
  target: SocialVideoReferenceTarget,
  scope: string,
  canonicalKey: string,
): boolean {
  const entryKey = key(target, scope, canonicalKey);
  if (claims.has(entryKey)) return false;
  claims.add(entryKey);
  return true;
}

export function releaseSocialVideoRepost(
  target: SocialVideoReferenceTarget,
  scope: string,
  canonicalKey: string,
): void {
  claims.delete(key(target, scope, canonicalKey));
}
