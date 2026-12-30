import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { Api, TelegramClient, extensions, helpers, sessions } from 'telegram';
import { LogLevel } from 'telegram/extensions/Logger.js';
import { config } from '../config.js';
import { buildTempFilePath, cleanTemp } from '../utils/media.js';

const { Logger } = extensions;
const { StringSession } = sessions;

const WEB_LOCATION_FLAG = 0x01000000;
const FILE_REFERENCE_FLAG = 0x02000000;
const PHOTO_TYPE_IDS = new Set([0, 1, 2, 20, 22]);

export interface DecodedBotFileId {
  typeId: number;
  dcId: number;
  id: bigint;
  accessHash: bigint;
  fileReference: Buffer<ArrayBuffer>;
  kind: 'document' | 'photo';
}

function rleDecode(input: Buffer): Buffer {
  const out: number[] = [];
  for (let i = 0; i < input.length; i++) {
    const byte = input[i]!;
    if (byte === 0) {
      if (i + 1 >= input.length) throw new Error('Invalid RLE encoding in Bot API file_id');
      const count = input[++i]!;
      for (let k = 0; k < count; k++) out.push(0);
    } else {
      out.push(byte);
    }
  }
  return Buffer.from(out);
}

function readTlBytes(buf: Buffer, offset: number): { value: Buffer<ArrayBuffer>; nextOffset: number } {
  if (offset >= buf.length) throw new Error('Unexpected EOF reading file_reference');
  const first = buf[offset]!;
  let len: number;
  let headerLen: number;
  if (first < 254) {
    len = first;
    headerLen = 1;
  } else {
    if (offset + 4 > buf.length) throw new Error('Unexpected EOF reading extended file_reference length');
    len = buf[offset + 1]! | (buf[offset + 2]! << 8) | (buf[offset + 3]! << 16);
    headerLen = 4;
  }
  const end = offset + headerLen + len;
  if (end > buf.length) throw new Error('Unexpected EOF reading file_reference payload');
  const value = Buffer.alloc(len);
  buf.copy(value, 0, offset + headerLen, end);
  const padded = (headerLen + len + 3) & ~3;
  return { value, nextOffset: offset + padded };
}

export function decodeBotFileId(fileId: string): DecodedBotFileId {
  const normalized = fileId.replace(/-/g, '+').replace(/_/g, '/');
  const raw = Buffer.from(normalized, 'base64');
  const decoded = rleDecode(raw);
  if (decoded.length < 2) throw new Error('Bot API file_id too short');
  const majorVersion = decoded[decoded.length - 1]!;
  if (majorVersion !== 4) {
    throw new Error(`Unsupported Bot API file_id version: ${majorVersion}`);
  }
  const payload = decoded.subarray(0, decoded.length - 2);
  if (payload.length < 24) throw new Error('Bot API file_id payload too short');

  const rawTypeId = payload.readInt32LE(0);
  const dcId = payload.readInt32LE(4);
  if ((rawTypeId & WEB_LOCATION_FLAG) !== 0) {
    throw new Error('Web location file_id is not supported for MTProto download');
  }
  const typeId = rawTypeId & 0x00ffffff;
  let offset = 8;
  let fileReference: Buffer<ArrayBuffer> = Buffer.alloc(0);
  if ((rawTypeId & FILE_REFERENCE_FLAG) !== 0) {
    const parsed = readTlBytes(payload, offset);
    fileReference = parsed.value;
    offset = parsed.nextOffset;
  }
  if (offset + 16 > payload.length) {
    throw new Error('Bot API file_id missing id/access_hash');
  }
  const id = payload.readBigInt64LE(offset);
  const accessHash = payload.readBigInt64LE(offset + 8);
  return {
    typeId,
    dcId,
    id,
    accessHash,
    fileReference,
    kind: PHOTO_TYPE_IDS.has(typeId) ? 'photo' : 'document',
  };
}

let activeClient: TelegramClient | null = null;
let initPromise: Promise<TelegramClient> | null = null;

function sessionFilePath(): string {
  return path.join(config.dataDir, 'tg-mtproto.session');
}

function readSavedSession(): string {
  const file = sessionFilePath();
  if (!existsSync(file)) return '';
  try {
    return readFileSync(file, 'utf8').trim();
  } catch {
    return '';
  }
}

function saveSession(value: string): void {
  const file = sessionFilePath();
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, value, { encoding: 'utf8', mode: 0o600 });
}

async function createAndStartClient(sessionStr: string): Promise<TelegramClient> {
  const apiId = config.telegram.apiId;
  const apiHash = config.telegram.apiHash;
  if (!apiId || !apiHash) {
    throw new Error('TG_API_ID and TG_API_HASH are required for MTProto download');
  }
  const baseLogger = new Logger(LogLevel.WARN);
  const client = new TelegramClient(new StringSession(sessionStr), apiId, apiHash, {
    connectionRetries: 5,
    baseLogger,
  });
  await client.start({ botAuthToken: config.telegram.token });
  const saved = String(client.session.save() ?? '');
  if (saved && saved !== sessionStr) {
    saveSession(saved);
  }
  return client;
}

async function getMtprotoClient(): Promise<TelegramClient> {
  if (activeClient?.connected) return activeClient;
  if (initPromise) return initPromise;
  initPromise = (async () => {
    const saved = readSavedSession();
    try {
      const client = await createAndStartClient(saved);
      activeClient = client;
      return client;
    } catch (err) {
      if (!saved) throw err;
      console.warn('[TG→Zalo][MTProto] Saved session failed, re-authorizing bot:', err);
      saveSession('');
      const client = await createAndStartClient('');
      activeClient = client;
      return client;
    }
  })().finally(() => {
    initPromise = null;
  });
  return initPromise;
}

export async function downloadViaMtproto(
  fileId: string,
  filename: string,
  fileSize?: number,
): Promise<string> {
  const decoded = decodeBotFileId(fileId);
  if (decoded.kind !== 'document') {
    throw new Error(`MTProto fallback only supports document/video/audio file_id (got typeId=${decoded.typeId})`);
  }
  const client = await getMtprotoClient();
  const tempPath = buildTempFilePath(filename);
  const location = new Api.InputDocumentFileLocation({
    id: helpers.returnBigInt(decoded.id),
    accessHash: helpers.returnBigInt(decoded.accessHash),
    fileReference: decoded.fileReference,
    thumbSize: '',
  });
  try {
    console.log(`[TG→Zalo][MTProto] Downloading ${filename} (${fileSize ? `${(fileSize / 1024 / 1024).toFixed(1)} MB` : 'unknown size'}, dc=${decoded.dcId})`);
    await client.downloadFile(location, {
      dcId: decoded.dcId,
      outputFile: tempPath,
      ...(fileSize ? { fileSize: helpers.returnBigInt(fileSize) } : {}),
    });
    if (!existsSync(tempPath) || statSync(tempPath).size === 0) {
      throw new Error('MTProto downloaded empty file');
    }
    return tempPath;
  } catch (err) {
    await cleanTemp(tempPath);
    throw err;
  }
}

export async function stopMtprotoClient(): Promise<void> {
  const pending = initPromise;
  const client = activeClient ?? (pending ? await pending.catch(() => null) : null);
  activeClient = null;
  if (!client) return;
  try {
    await client.destroy();
  } catch {
    await client.disconnect().catch(() => undefined);
  }
}
