import { readJson, writeJson } from './utils/atomicJson.js';
import path from 'path';
import { config } from './config.js';
import { normalizeMessageId } from './utils/messageId.js';

// ── Types ─────────────────────────────────────────────────────────────────────

export interface TopicEntry {
  topicId: number;
  zaloId:  string;   // threadId (UID for DMs, groupId for groups)
  type:    0 | 1;    // 0 = ThreadType.User, 1 = ThreadType.Group
  name:    string;   // contact name or group name
}

interface StoreData {
  /** topicId (as string key) → entry */
  topics:    Record<string, TopicEntry>;
  /** `${type}:${zaloId}` → topicId */
  zaloIndex: Record<string, number>;
}

// ── Internal ──────────────────────────────────────────────────────────────────

const filePath = path.resolve(config.dataDir, 'topics.json');

function load(): StoreData {
  const data = readJson<StoreData>(filePath, () => ({ topics: {}, zaloIndex: {} }));
  if (!data.topics || !data.zaloIndex) throw new Error(`Invalid topic store; original preserved: ${filePath}`);
  return data;
}
function persist(data: StoreData): void { writeJson(filePath, data); }

function zaloKey(zaloId: string, type: 0 | 1): string {
  return `${type}:${zaloId}`;
}

// ── Public API ────────────────────────────────────────────────────────────────

let _data: StoreData = load();

export const store = {
  /** Find an existing Telegram topic ID for a given Zalo conversation. */
  getTopicByZalo(zaloId: string, type: 0 | 1): number | undefined {
    return _data.zaloIndex[zaloKey(zaloId, type)];
  },

  /** Look up the Zalo conversation linked to a Telegram topic. */
  getEntryByTopic(topicId: number): TopicEntry | undefined {
    return _data.topics[String(topicId)];
  },

  /** Persist a new topic ↔ Zalo mapping. */
  set(entry: TopicEntry): void {
    const next = { topics: { ..._data.topics }, zaloIndex: { ..._data.zaloIndex } };
    const previous = next.topics[String(entry.topicId)];
    if (previous && next.zaloIndex[zaloKey(previous.zaloId, previous.type)] === entry.topicId) {
      delete next.zaloIndex[zaloKey(previous.zaloId, previous.type)];
    }
    const key = zaloKey(entry.zaloId, entry.type);
    const previousTopicId = next.zaloIndex[key];
    const displaced = previousTopicId === undefined ? undefined : next.topics[String(previousTopicId)];
    if (displaced && zaloKey(displaced.zaloId, displaced.type) === key) delete next.topics[String(previousTopicId)];
    next.topics[String(entry.topicId)] = entry;
    next.zaloIndex[key] = entry.topicId;
    persist(next);
    _data = next;
  },

  /** All entries (for diagnostics). */
  all(): TopicEntry[] {
    return Object.values(_data.topics);
  },

  /** Remove a mapping by Telegram topicId. Returns the removed entry or undefined. */
  remove(topicId: number): TopicEntry | undefined {
    const entry = _data.topics[String(topicId)];
    if (!entry) return undefined;
    delete _data.topics[String(topicId)];
    const key = zaloKey(entry.zaloId, entry.type);
    if (_data.zaloIndex[key] === topicId) {
      delete _data.zaloIndex[key];
    }
    persist(_data);
    return entry;
  },

  /** Re-read from disk (useful after external edits). */
  reload(): void {
    _data = load();
  },
};

// ── Message ID mapping (in-memory, not persisted) ─────────────────────────────

/**
 * Data needed to quote a Zalo message when replying.
 * Field names match what zca-js sendMessage reads from the `quote` param.
 */
export interface ZaloQuoteData {
  msgId:    string;
  cliMsgId: string;
  uidFrom:  string;
  ts:       string;
  msgType:  string;
  content:  string | Record<string, unknown>;
  ttl:      number;
  /** The Zalo conversation ID (group ID or peer UID) this message belongs to. */
  zaloId:   string;
  /** 0 = DM, 1 = Group */
  threadType: 0 | 1;
}

const MSG_CACHE_MAX = 5000;
const msgMapPath = path.resolve(config.dataDir, 'message-map.json');

function loadMsgMap(): Record<string, number> { return readJson(msgMapPath, () => ({})); }
function persistMsgMap(): void { writeJson(msgMapPath, Object.fromEntries(_zaloToTg.entries())); }

/** zaloMsgId → Telegram message_id (used to find TG reply target) */
const _zaloToTg = new Map<string, number>(Object.entries(loadMsgMap()).flatMap(([id, tgId]) => {
  const normalized = normalizeMessageId(id);
  return normalized ? [[normalized, tgId] as const] : [];
}));
/** Telegram message_id → Zalo quote data (used when TG user replies) */
const _tgToQuote = new Map<number, ZaloQuoteData>();

export const msgStore = {
  /**
   * Save a bidirectional mapping after a Zalo message is forwarded to Telegram.
   * @param tgMsgId      The Telegram message_id of the forwarded message.
   * @param zaloMsgIds   One or more Zalo IDs (msgId, realMsgId) that refer to the same message.
   * @param quote        Data needed to quote this message in future sends.
   */
  save(tgMsgId: number, zaloMsgIds: string[], quote: ZaloQuoteData): void {
    const ids = [...new Set(zaloMsgIds.map(normalizeMessageId).filter((id): id is string => id !== null))];
    if (!ids.length) return;
    const affected = new Set<number>();
    for (const id of ids) {
      const previous = _zaloToTg.get(id);
      if (previous !== undefined) affected.add(previous);
      _zaloToTg.set(id, tgMsgId);
    }
    while (_zaloToTg.size > MSG_CACHE_MAX) {
      const oldest = _zaloToTg.keys().next().value!;
      affected.add(_zaloToTg.get(oldest)!);
      _zaloToTg.delete(oldest);
    }
    const referenced = new Set(_zaloToTg.values());
    for (const id of affected) if (!referenced.has(id)) _tgToQuote.delete(id);
    _tgToQuote.set(tgMsgId, quote);
    persistMsgMap();
  },

  /** Get the Telegram message_id for a given Zalo message ID. */
  getTgMsgId(zaloMsgId: string): number | undefined {
    const id = normalizeMessageId(zaloMsgId);
    return id === null ? undefined : _zaloToTg.get(id);
  },

  /** Get the Zalo quote data for a given Telegram message_id (for TG→Zalo replies). */
  getQuote(tgMsgId: number): ZaloQuoteData | undefined {
    return _tgToQuote.get(tgMsgId);
  },
};

// ── User cache (in-memory, not persisted) ─────────────────────────────────────

/**
 * Lightweight cache of Zalo uid ↔ display name.
 * Populated automatically as messages arrive; used to resolve TG @mention text
 * back to a Zalo UID when forwarding TG → Zalo.
 */
const USER_CACHE_MAX = 500;
const _uidToName     = new Map<string, string>();
const _normToUid     = new Map<string, string>();

function _normName(name: string): string {
  return name.toLowerCase().normalize('NFD').replace(/\p{Mn}/gu, '').replace(/đ/g, 'd').trim().replace(/\s+/g, ' ');
}

export const userCache = {
  /** Record a Zalo user seen in a received message. */
  save(uid: string, displayName: string): void {
    const previous = _uidToName.get(uid);
    if (previous && _normToUid.get(_normName(previous)) === uid) _normToUid.delete(_normName(previous));
    if (!_uidToName.has(uid) && _uidToName.size >= USER_CACHE_MAX) {
      const firstUid = _uidToName.keys().next().value;
      if (firstUid) {
        const oldName = _uidToName.get(firstUid);
        _uidToName.delete(firstUid);
        if (oldName && _normToUid.get(_normName(oldName)) === firstUid) _normToUid.delete(_normName(oldName));
      }
    }
    _uidToName.set(uid, displayName);
    _normToUid.set(_normName(displayName), uid);
  },

  /** Find a Zalo UID by (normalised) display name. Used for TG→Zalo mention. */
  resolveByName(rawName: string): string | undefined {
    return _normToUid.get(_normName(rawName));
  },

  /** Get display name for a UID. */
  getName(uid: string): string | undefined {
    return _uidToName.get(uid);
  },
};

// ── Friends cache (in-memory, TTL-refreshed) ──────────────────────────────────

export interface ZaloFriend {
  userId:      string;
  displayName: string;
}

const FRIENDS_TTL_MS = 5 * 60 * 1000; // 5 minutes

let _friends:    ZaloFriend[] = [];
let _friendsTs:  number       = 0;

export const friendsCache = {
  /** Store a fresh friends list. */
  set(list: ZaloFriend[]): void {
    _friends   = list;
    _friendsTs = Date.now();
  },

  /** Search by substring (case/diacritic-insensitive). Returns up to `limit` results. */
  search(query: string, limit = 10): ZaloFriend[] {
    const q = _normName(query);
    return _friends
      .filter(f => {
        const n = _normName(f.displayName);
        return n.includes(q);
      })
      .slice(0, limit);
  },

  get(userId: string): ZaloFriend | undefined { return _friends.find(friend => friend.userId === userId); },

  /** True if the cache is still fresh. */
  isFresh(): boolean {
    return _friends.length > 0 && Date.now() - _friendsTs < FRIENDS_TTL_MS;
  },
};

// ── Sent message store (TG→Zalo direction) ────────────────────────────────────

export interface SentMsgInfo {
  msgId?: string | number;
  msgIds?: Array<string | number>;
  zaloId: string;
  threadType: 0 | 1;
}
function sentIds(info: SentMsgInfo): string[] {
  return [...new Set([info.msgId, ...(info.msgIds ?? [])].map(normalizeMessageId).filter((id): id is string => id !== null))];
}

const SENT_MAX = 5000;
const sentMapPath = path.resolve(config.dataDir, 'sent-message-map.json');

type SentStoreDisk = Record<string, SentMsgInfo>;

function loadSentMap(): SentStoreDisk { return readJson(sentMapPath, () => ({})); }
function persistSentMap(): void { writeJson(sentMapPath, Object.fromEntries([..._sentMap.entries()].map(([k, v]) => [String(k), v]))); }
interface PendingSelfMessage { key: string; at: number }
function pendingSelfKey(zaloId: string, threadType: 0 | 1, text: string): string { return `${threadType}:${zaloId}:${text.replace(/\s+/g, ' ').trim()}`; }
const _sentInitial = loadSentMap();
const _sentMap = new Map<number, SentMsgInfo>(Object.entries(_sentInitial).map(([k, v]) => [Number(k), v]));
const _sentByZaloId = new Map<string, number>();
while (_sentMap.size > SENT_MAX) _sentMap.delete(_sentMap.keys().next().value!);
for (const [tgId, info] of _sentMap) for (const id of sentIds(info)) _sentByZaloId.set(id, tgId);
function removeSent(tgId: number): void {
  const previous = _sentMap.get(tgId);
  if (previous) for (const id of sentIds(previous)) if (_sentByZaloId.get(id) === tgId) _sentByZaloId.delete(id);
  _sentMap.delete(tgId);
}
const _pendingSelfMessages: PendingSelfMessage[] = [];
const _sending = new Map<string, number>();
export const sentMsgStore = {
  save(tgMsgId: number, info: SentMsgInfo): void {
    removeSent(tgMsgId);
    _sentMap.set(tgMsgId, info);
    for (const id of sentIds(info)) _sentByZaloId.set(id, tgMsgId);
    while (_sentMap.size > SENT_MAX) removeSent(_sentMap.keys().next().value!);
    persistSentMap();
  },
  get(tgMsgId: number): SentMsgInfo | undefined { return _sentMap.get(tgMsgId); },
  getByZaloMsgId(zaloMsgId: string): number | undefined { return _sentByZaloId.get(zaloMsgId); },
  markPendingSelf(zaloId: string, threadType: 0 | 1, text: string): void { _pendingSelfMessages.push({ key: pendingSelfKey(zaloId, threadType, text), at: Date.now() }); },
  consumePendingSelf(zaloId: string, threadType: 0 | 1, text: string): boolean { while (_pendingSelfMessages.length && Date.now() - _pendingSelfMessages[0]!.at > 30 * 60_000) _pendingSelfMessages.shift(); const key = pendingSelfKey(zaloId, threadType, text); const i = _pendingSelfMessages.findIndex(e => e.key === key); if (i < 0) return false; _pendingSelfMessages.splice(i, 1); return true; },
  markSending(zaloId: string): void { _sending.set(zaloId, (_sending.get(zaloId) ?? 0) + 1); },
  unmarkSending(zaloId: string): void { const remaining = (_sending.get(zaloId) ?? 0) - 1; if (remaining <= 0) _sending.delete(zaloId); else _sending.set(zaloId, remaining); },
  isSendingTo(zaloId: string): boolean { return _sending.has(zaloId); },
};

// ── TG media group buffer (TG→Zalo album sync) ────────────────────────────────

export interface MediaGroupItem {
  fileId:    string;
  fname:     string;
  fileSize?: number;
  isVideo?:  boolean;
  caption?:  string;
  captionMentions?: Array<{ pos: number; uid: string; len: number }>;
}

interface MediaGroupBuffer {
  timer:      ReturnType<typeof setTimeout>;
  items:      MediaGroupItem[];
  topicId:    number;
  zaloId:     string;
  threadType: 0 | 1;
  replyToMsgId?: number;
}

const _mgBuffers = new Map<string, MediaGroupBuffer>();

export const mediaGroupStore = {
  /** Add a photo/video to an in-flight media group buffer. Returns the buffer. */
  add(
    groupId: string,
    item: MediaGroupItem,
    meta: Omit<MediaGroupBuffer, 'timer' | 'items'>,
    onFlush: (items: MediaGroupItem[], meta: Omit<MediaGroupBuffer, 'timer' | 'items'>) => void,
  ): void {
    const existing = _mgBuffers.get(groupId);
    if (existing) {
      clearTimeout(existing.timer);
      existing.items.push(item);
      existing.timer = setTimeout(() => {
        _mgBuffers.delete(groupId);
        onFlush(existing.items, existing);
      }, 500);
    } else {
      const buf: MediaGroupBuffer = {
        ...meta,
        items: [item],
        timer: setTimeout(() => {
          _mgBuffers.delete(groupId);
          onFlush(buf.items, buf);
        }, 500),
      };
      _mgBuffers.set(groupId, buf);
    }
  },
};

// ── Zalo album buffer (Zalo→TG multi-photo) ────────────────────────────────────

interface ZaloAlbumBuffer {
  timer:      ReturnType<typeof setTimeout>;
  items:      Array<{ url: string; fallbackUrls: string[]; msgIds: string[]; quote?: ZaloQuoteData }>;
  senderName: string;
  topicId:    number;
  tgBase:     { message_thread_id: number; reply_parameters?: { message_id: number; allow_sending_without_reply: boolean } };
  zaloQuote:  ZaloQuoteData | undefined;
  caption?: string;
}

const _zaloAlbumBuffers = new Map<string, ZaloAlbumBuffer>(); // key = `${threadId}:${uidFrom}`

export const zaloAlbumStore = {
  add(
    key: string,
    url: string,
    msgIds: string[],
    meta: Omit<ZaloAlbumBuffer, 'timer' | 'items'>,
    onFlush: (buf: Omit<ZaloAlbumBuffer, 'timer'>) => void,
    fallbackUrls: string[] = [],
  ): void {
    msgIds = [...new Set(msgIds.map(normalizeMessageId).filter((id): id is string => id !== null))];
    const existing = _zaloAlbumBuffers.get(key);
    const buf = existing ?? { ...meta, items: [], timer: undefined! } as ZaloAlbumBuffer;
    if (existing) clearTimeout(existing.timer);
    const urls = new Set([url, ...fallbackUrls].filter(Boolean));
    const item = buf.items.find(item => [item.url, ...item.fallbackUrls].some(u => urls.has(u)) || item.msgIds.some(id => msgIds.includes(id)));
    if (item) {
      item.msgIds = [...new Set([...item.msgIds, ...msgIds])];
      item.fallbackUrls = [...new Set([...item.fallbackUrls, ...urls])].filter(u => u !== item.url);
    } else {
      buf.items.push({ url, fallbackUrls: [...urls].filter(u => u !== url), msgIds: [...new Set(msgIds)], quote: meta.zaloQuote });
    }
    buf.timer = setTimeout(() => {
      _zaloAlbumBuffers.delete(key);
      Promise.resolve().then(() => onFlush(buf)).catch(err => console.error('[Store] Album flush error:', err));
    }, 600);
    _zaloAlbumBuffers.set(key, buf);
  },
};

// ── Poll store (Zalo ↔ TG native poll) ───────────────────────────────────────

export interface PollEntry {
  pollId:           number;
  zaloGroupId:      string;
  tgPollMsgId:      number;    // TG message_id of the bot-owned clone poll
  tgOrigPollMsgId?: number;    // TG message_id of the user's original poll (to stopPoll on lock)
  tgPollUUID:       string;    // TG poll identifier from ctx.pollAnswer.poll_id
  tgScoreMsgId:     number;    // TG message_id of the editable vote-count text below
  tgThreadId:       number;    // Forum thread (topic) id
  options: {
    option_id: number;
    content:   string;
  }[];
}

const _pollByZaloId = new Map<number, PollEntry>();       // pollId → entry
const _pollByTgId   = new Map<number, PollEntry>();       // tgPollMsgId → entry
const _pollByUUID   = new Map<string, PollEntry>();       // tgPollUUID → entry

export const pollStore = {
  save(entry: PollEntry): void {
    const previous = _pollByZaloId.get(entry.pollId);
    if (previous) {
      if (_pollByTgId.get(previous.tgPollMsgId) === previous) _pollByTgId.delete(previous.tgPollMsgId);
      if (_pollByUUID.get(previous.tgPollUUID) === previous) _pollByUUID.delete(previous.tgPollUUID);
    }
    _pollByZaloId.set(entry.pollId, entry);
    _pollByTgId.set(entry.tgPollMsgId, entry);
    _pollByUUID.set(entry.tgPollUUID, entry);
  },

  getByPollId(pollId: number): PollEntry | undefined {
    return _pollByZaloId.get(pollId);
  },

  getByTgMsgId(tgMsgId: number): PollEntry | undefined {
    return _pollByTgId.get(tgMsgId);
  },

  getByTgPollUUID(uuid: string): PollEntry | undefined {
    return _pollByUUID.get(uuid);
  },

  /** Update tgScoreMsgId after editing */
  updateScoreMsg(pollId: number, newMsgId: number): void {
    const e = _pollByZaloId.get(pollId);
    if (e) e.tgScoreMsgId = newMsgId;
  },
};
