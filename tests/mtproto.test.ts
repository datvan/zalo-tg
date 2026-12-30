import test from 'node:test';
import assert from 'node:assert/strict';

process.env.TG_TOKEN ||= 'test-token';
process.env.TG_GROUP_ID ||= '-1001';

const { decodeBotFileId } = await import('../src/telegram/mtproto.js');

function rleEncode(input: Buffer): Buffer {
  const out: number[] = [];
  let zeros = 0;
  for (const byte of input) {
    if (byte === 0) {
      zeros++;
      if (zeros === 255) {
        out.push(0, 255);
        zeros = 0;
      }
    } else {
      if (zeros > 0) {
        out.push(0, zeros);
        zeros = 0;
      }
      out.push(byte);
    }
  }
  if (zeros > 0) out.push(0, zeros);
  return Buffer.from(out);
}

function encodeV4FileId(opts: {
  typeId: number;
  dcId: number;
  id: bigint;
  accessHash: bigint;
  fileReference?: Buffer;
  webLocation?: boolean;
  subVersion?: number;
}): string {
  const parts: Buffer[] = [];
  const header = Buffer.alloc(8);
  let rawTypeId = opts.typeId;
  if (opts.webLocation) rawTypeId |= 0x01000000;
  if (opts.fileReference) rawTypeId |= 0x02000000;
  header.writeInt32LE(rawTypeId, 0);
  header.writeInt32LE(opts.dcId, 4);
  parts.push(header);

  if (opts.fileReference) {
    const len = opts.fileReference.length;
    const refBuf = len < 254
      ? Buffer.concat([Buffer.from([len]), opts.fileReference])
      : Buffer.concat([Buffer.from([254, len & 0xff, (len >> 8) & 0xff, (len >> 16) & 0xff]), opts.fileReference]);
    const paddedLen = (refBuf.length + 3) & ~3;
    const padded = Buffer.alloc(paddedLen);
    refBuf.copy(padded);
    parts.push(padded);
  }

  const ids = Buffer.alloc(16);
  ids.writeBigInt64LE(opts.id, 0);
  ids.writeBigInt64LE(opts.accessHash, 8);
  parts.push(ids);

  parts.push(Buffer.from([opts.subVersion ?? 30, 4]));
  const rle = rleEncode(Buffer.concat(parts));
  return rle.toString('base64url');
}

test('decodeBotFileId decodes v4 video file_id with RLE zeros and file_reference', () => {
  const fileRef = Buffer.from([1, 2, 0, 0, 0, 0, 99, 100]);
  const fileId = encodeV4FileId({
    typeId: 4, // video
    dcId: 5,
    id: 5900123456789012345n,
    accessHash: -1234567890123456789n,
    fileReference: fileRef,
  });

  const decoded = decodeBotFileId(fileId);
  assert.equal(decoded.typeId, 4);
  assert.equal(decoded.dcId, 5);
  assert.equal(decoded.id, 5900123456789012345n);
  assert.equal(decoded.accessHash, -1234567890123456789n);
  assert.deepEqual(decoded.fileReference, fileRef);
  assert.equal(decoded.kind, 'document');
});

test('decodeBotFileId handles file_id without file_reference and marks photos distinctly', () => {
  const photoId = encodeV4FileId({
    typeId: 2,
    dcId: 2,
    id: 123456789n,
    accessHash: 987654321n,
  });
  const decoded = decodeBotFileId(photoId);
  assert.equal(decoded.kind, 'photo');
  assert.equal(decoded.fileReference.length, 0);
  assert.equal(decoded.dcId, 2);
});

test('decodeBotFileId rejects web location and unsupported versions', () => {
  const webId = encodeV4FileId({
    typeId: 5,
    dcId: 1,
    id: 1n,
    accessHash: 2n,
    webLocation: true,
  });
  assert.throws(() => decodeBotFileId(webId), /Web location/);
  assert.throws(() => decodeBotFileId(Buffer.from([1, 2, 2]).toString('base64url')), /Unsupported Bot API file_id version/);
});
