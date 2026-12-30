import { utf8Bytes, concatBytes, equalBytes } from './bytes.js';
import { sealBytes, openBytes, importMessageKey, HISTORY_KEY_BYTES, MESSAGE_OVERHEAD_BYTES } from './crypto.js';
import { ringMask } from './ring.js';
import { CLASSES, chainMode } from './chain.js';
import { askDeadlineKey, RingNotReadyError, DEADLINE_KEY, DEADLINE_NOT_NOW, DEADLINE_GONE } from './deadline.js';
import { sealMedia, openMedia, readImageHeader, generateMediaKey, MEDIA_KEY_BYTES, MEDIA_SEALED_MAX_BYTES } from '../core/media.js';
import {
  sealSecret, openSecret, readSealHeader, parseDeviceCard, SealError, SEAL_KIND, SEAL_SCOPE, FILE_KEY_BYTES, MAX_DEVICE_CARD_CHARS,
  SEAL_VERSION, SEAL_VERSION_V1,
} from './seal.js';
import { EC_RAW_PUBLIC_KEY_BYTES, KEM_KEY_ID_BYTES, EC_RAW_PUBLIC_KEY_BYTES_V6 } from './crypto.js';
import { KEM_CIPHERTEXT_BYTES, KEM_1024_CIPHERTEXT_BYTES } from './kem.js';

export const VAULT_FILE_MAGIC = Object.freeze([0x50, 0x48, 0x56, 0x31]);
export const VAULT_SLOT_KIND = Object.freeze({ vault: 1, recipient: 2, recipientV2: 3, vaultV2: 4 });
export const VAULT_BODY_KIND = Object.freeze({ media: 1, chunked: 2, chunkedV2: 3 });
export const VAULT_NONCE_BYTES = 16;

const FILE_ID_BYTES = 16;
const AAD_BYTES = 4 + 1 + 1 + 1 + 8 + 4 + FILE_ID_BYTES + VAULT_NONCE_BYTES;
const HEADER_BYTES = AAD_BYTES + 2;
const VAULT_KEY_SLOT_BYTES = MESSAGE_OVERHEAD_BYTES + MEDIA_KEY_BYTES;
export const VAULT_FILE_MAX_BYTES = HEADER_BYTES + VAULT_KEY_SLOT_BYTES + MEDIA_SEALED_MAX_BYTES;
const SEAL_FIXED_BYTES = 10;
const MAX_CARD_LABEL_AND_PURPOSE_BYTES = Math.floor((MAX_DEVICE_CARD_CHARS - 5) / 4) * 3;
const RECIPIENT_SLOT_FIXED_BYTES = SEAL_FIXED_BYTES + MAX_CARD_LABEL_AND_PURPOSE_BYTES + KEM_KEY_ID_BYTES + MESSAGE_OVERHEAD_BYTES + FILE_KEY_BYTES;
const RECIPIENT_SLOT_MAX_BYTES = Object.freeze({
  [VAULT_SLOT_KIND.recipient]: RECIPIENT_SLOT_FIXED_BYTES + EC_RAW_PUBLIC_KEY_BYTES + KEM_CIPHERTEXT_BYTES,
  [VAULT_SLOT_KIND.recipientV2]: RECIPIENT_SLOT_FIXED_BYTES + EC_RAW_PUBLIC_KEY_BYTES_V6 + KEM_1024_CIPHERTEXT_BYTES,
});
const SEAL_VERSION_OF_SLOT = Object.freeze({ [VAULT_SLOT_KIND.recipient]: SEAL_VERSION_V1, [VAULT_SLOT_KIND.recipientV2]: SEAL_VERSION });
const isRecipientSlot = (slotKind) => slotKind in SEAL_VERSION_OF_SLOT;
const isVaultSlot = (slotKind) => slotKind === VAULT_SLOT_KIND.vault || slotKind === VAULT_SLOT_KIND.vaultV2;
const isChunkedBody = (bodyKind) => bodyKind === VAULT_BODY_KIND.chunked || bodyKind === VAULT_BODY_KIND.chunkedV2;
export const VAULT_DEVICE_FILE_MAX_BYTES = HEADER_BYTES + RECIPIENT_SLOT_MAX_BYTES[VAULT_SLOT_KIND.recipientV2] + MEDIA_SEALED_MAX_BYTES;
export const VAULT_HKDF_LABELS = Object.freeze({
  recipientBody: 'phoenician/vault/recipient/1',
  chunked: 'phoenician/vault/chunked/1',
  wrap: 'phoenician/vault/1',
  fileMask: 'phoenician/v1/file-mask',
});
const BODY_LABEL = utf8Bytes(VAULT_HKDF_LABELS.recipientBody);

export const VAULT_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png', 'application/pdf']);
export const VAULT_CHUNK_BYTES = 65_536;
export const VAULT_CHUNKS_MAX = 2 ** 24;
export const VAULT_CHUNKED_MEMORY_MAX_BYTES = 67_108_864;
const CHUNK_TAG_BYTES = 16;
const SEALED_CHUNK_BYTES = VAULT_CHUNK_BYTES + CHUNK_TAG_BYTES;
export const VAULT_CHUNKED_BODY_MAX_BYTES = VAULT_CHUNKS_MAX * SEALED_CHUNK_BYTES;
const CHUNK_NONCE_BYTES = 12;
const CHUNK_COUNTER_AT = 7;
const CHUNK_FINAL_AT = 11;
const CHUNKED_PLAIN_MAX_BYTES = VAULT_CHUNKS_MAX * VAULT_CHUNK_BYTES;
const CHUNKED_PLAIN_MIN_BYTES = 32;
const CHUNKED_SIZE_BYTES = 8;
const CHUNKED_LABEL = utf8Bytes(VAULT_HKDF_LABELS.chunked);

const MAGIC = Uint8Array.from(VAULT_FILE_MAGIC);
const WRAP_LABEL = utf8Bytes(VAULT_HKDF_LABELS.wrap);
const FILE_MASK_LABEL = utf8Bytes(VAULT_HKDF_LABELS.fileMask);
const HKDF_SHA256 = Object.freeze({ hash: 'SHA-256', salt: new Uint8Array(32) });
const HKDF_SHA384 = Object.freeze({ hash: 'SHA-384', salt: new Uint8Array(48) });
const SLOT_HKDF = Object.freeze({
  [VAULT_SLOT_KIND.vault]: HKDF_SHA256,
  [VAULT_SLOT_KIND.recipient]: HKDF_SHA256,
  [VAULT_SLOT_KIND.recipientV2]: HKDF_SHA384,
  [VAULT_SLOT_KIND.vaultV2]: HKDF_SHA384,
});
const BODY_HKDF = Object.freeze({ [VAULT_BODY_KIND.chunked]: HKDF_SHA256, [VAULT_BODY_KIND.chunkedV2]: HKDF_SHA384 });
const CLASS_BYTE = Object.freeze({ h: 1, d: 2, w: 3 });
const U32_MAX = 0xffffffff;

export class VaultError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'VaultError';
    this.code = code;
  }
}

function assertHistoryKey(historyKey) {
  if (!(historyKey instanceof Uint8Array) || historyKey.length !== HISTORY_KEY_BYTES) throw new TypeError('vault: history key must be 32 bytes');
}

function assertPlace(cls, slot, expiresAt) {
  if (cls === null) {
    if (slot !== 0 || expiresAt !== 0) throw new RangeError('vault: a non-expiring file has slot 0 and no expiry');
    return;
  }
  if (!CLASSES.includes(cls)) throw new RangeError(`vault: unknown class ${cls}`);
  if (!Number.isSafeInteger(slot) || slot < 0) throw new RangeError('vault: invalid slot');
  if (!Number.isSafeInteger(expiresAt) || expiresAt < 0 || expiresAt > U32_MAX) throw new RangeError('vault: invalid expiry');
}

async function wrapKey(historyKey, fileId, usage, slotKind) {
  const ikm = await crypto.subtle.importKey('raw', historyKey, 'HKDF', false, ['deriveBits']);
  const info = concatBytes(WRAP_LABEL, fileId);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', ...SLOT_HKDF[slotKind], info }, ikm, 256);
  return importMessageKey(new Uint8Array(bits), usage);
}

export async function maskKey(ring, cls, slot, nonce, key32) {
  if (!(key32 instanceof Uint8Array) || key32.length !== MEDIA_KEY_BYTES) throw new TypeError('vault: key must be 32 bytes');
  const mask = await ringMask(ring, cls, slot, nonce);
  if (!mask) return null;
  return key32.map((byte, i) => byte ^ mask[i]);
}

async function deadlineMask(deadlineKey, slot, nonce) {
  const ikm = await crypto.subtle.importKey('raw', deadlineKey, 'HKDF', false, ['deriveBits']);
  const slotBytes = new Uint8Array(8);
  new DataView(slotBytes.buffer).setBigUint64(0, BigInt(slot));
  const info = concatBytes(FILE_MASK_LABEL, nonce, slotBytes);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', ...HKDF_SHA384, info }, ikm, 256));
}

export async function deadlineMaskKey(keys, cls, slot, nonce, key32) {
  if (!(key32 instanceof Uint8Array) || key32.length !== MEDIA_KEY_BYTES) throw new TypeError('vault: key must be 32 bytes');
  const answer = await askDeadlineKey(keys, cls, slot);
  if (answer.status !== DEADLINE_KEY) return { status: answer.status };
  const mask = await deadlineMask(answer.key, slot, nonce);
  try {
    return { status: DEADLINE_KEY, key: key32.map((byte, i) => byte ^ mask[i]) };
  } finally {
    mask.fill(0);
  }
}

export async function remaskKey(ring, keys, cls, slot, nonce, ringMasked) {
  const key = ring ? await maskKey(ring, cls, slot, nonce, ringMasked) : null;
  if (!key) return { status: DEADLINE_GONE };
  try {
    return await deadlineMaskKey(keys, cls, slot, nonce, key);
  } finally {
    key.fill(0);
  }
}

async function placeKey({ ring, keys }, cls, slot, nonce, key32) {
  if (!chainMode({ ring, keys })) return maskKey(ring, cls, slot, nonce, key32);
  const result = await deadlineMaskKey(keys, cls, slot, nonce, key32);
  if (result.status === DEADLINE_NOT_NOW) throw new RingNotReadyError(null);
  return result.key ?? null;
}

function encodeAad({ slotKind, bodyKind, cls, slot, expiresAt, fileId, maskNonce }) {
  const aad = new Uint8Array(AAD_BYTES);
  const view = new DataView(aad.buffer);
  aad.set(MAGIC, 0);
  aad[4] = slotKind;
  aad[5] = bodyKind;
  aad[6] = cls === null ? 0 : CLASS_BYTE[cls];
  view.setBigUint64(7, BigInt(slot));
  view.setUint32(15, expiresAt);
  aad.set(fileId, 19);
  aad.set(maskNonce, 19 + FILE_ID_BYTES);
  return aad;
}

export async function sealVaultFile({ historyKey, ring = null, keys = null, mime, bytes, cls = null, slot = 0, expiresAt = 0 }) {
  assertHistoryKey(historyKey);
  chainMode({ ring, keys });
  assertPlace(cls, slot, expiresAt);
  if (readImageHeader(bytes).mime !== mime) throw new RangeError('vault: the bytes are not of that type');
  const fileKey = generateMediaKey();
  const fileId = crypto.getRandomValues(new Uint8Array(FILE_ID_BYTES));
  const maskNonce = crypto.getRandomValues(new Uint8Array(VAULT_NONCE_BYTES));
  const slotKey = cls === null ? fileKey : await placeKey({ ring, keys }, cls, slot, maskNonce, fileKey).catch((error) => {
    fileKey.fill(0);
    throw error;
  });
  if (!slotKey) {
    fileKey.fill(0);
    throw new VaultError('EXPIRED');
  }
  const aad = encodeAad({ slotKind: VAULT_SLOT_KIND.vaultV2, bodyKind: VAULT_BODY_KIND.media, cls, slot, expiresAt, fileId, maskNonce });
  const keySlot = await sealBytes(await wrapKey(historyKey, fileId, 'encrypt', VAULT_SLOT_KIND.vaultV2), slotKey, aad);
  const body = await sealMedia(fileKey, { mime, bytes });
  const keySlotLength = new Uint8Array(2);
  new DataView(keySlotLength.buffer).setUint16(0, keySlot.length);
  return concatBytes(aad, keySlotLength, keySlot, body);
}

function parseVaultHeader(file) {
  if (!(file instanceof Uint8Array) || file.length < HEADER_BYTES) throw new VaultError('CORRUPT');
  if (!equalBytes(file.subarray(0, MAGIC.length), MAGIC)) throw new VaultError('CORRUPT');
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  const slotKind = file[4];
  const bodyKind = file[5];
  if (slotKind === 0 || bodyKind === 0) throw new VaultError('CORRUPT');
  if (!Object.values(VAULT_SLOT_KIND).includes(slotKind) || !Object.values(VAULT_BODY_KIND).includes(bodyKind)) throw new VaultError('NEWER_VERSION');
  const cls = file[6] === 0 ? null : Object.keys(CLASS_BYTE).find((key) => CLASS_BYTE[key] === file[6]);
  if (cls === undefined) throw new VaultError('CORRUPT');
  const slotBig = view.getBigUint64(7);
  if (slotBig > BigInt(Number.MAX_SAFE_INTEGER)) throw new VaultError('CORRUPT');
  const slot = Number(slotBig);
  const expiresAt = view.getUint32(15);
  if (cls === null && (slot !== 0 || expiresAt !== 0)) throw new VaultError('CORRUPT');
  if (isRecipientSlot(slotKind) && cls !== null) throw new VaultError('CORRUPT');
  if (isChunkedBody(bodyKind) && cls !== null) throw new VaultError('CORRUPT');
  if (bodyKind === VAULT_BODY_KIND.chunkedV2 && SLOT_HKDF[slotKind] !== HKDF_SHA384) throw new VaultError('CORRUPT');
  const keySlotLength = view.getUint16(AAD_BYTES);
  const bodyAt = HEADER_BYTES + keySlotLength;
  const slotFits = isVaultSlot(slotKind) ? keySlotLength === VAULT_KEY_SLOT_BYTES : keySlotLength <= RECIPIENT_SLOT_MAX_BYTES[slotKind];
  if (!slotFits || file.length < bodyAt) throw new VaultError('CORRUPT');
  return {
    slotKind,
    bodyKind,
    cls,
    slot,
    expiresAt,
    fileId: file.slice(19, 19 + FILE_ID_BYTES),
    maskNonce: file.slice(19 + FILE_ID_BYTES, AAD_BYTES),
    aad: file.slice(0, AAD_BYTES),
    keySlot: file.slice(HEADER_BYTES, bodyAt),
    bodyAt,
  };
}

function parseVaultFile(file) {
  const header = parseVaultHeader(file);
  if (file.length <= header.bodyAt + MESSAGE_OVERHEAD_BYTES) throw new VaultError('CORRUPT');
  return { ...header, body: file.subarray(header.bodyAt) };
}

function parseChunkedHeader(header) {
  const parsed = parseVaultHeader(header);
  if (!isChunkedBody(parsed.bodyKind) || header.length !== parsed.bodyAt) throw new VaultError('CORRUPT');
  return parsed;
}

export function readVaultHeader(file) {
  const { slotKind, bodyKind, cls, slot, expiresAt, fileId, keySlot } = parseVaultFile(file);
  if (!isRecipientSlot(slotKind)) return { slotKind, bodyKind, cls, slot, expiresAt, fileId };
  let seal;
  try {
    seal = readSealHeader(keySlot);
  } catch {
    throw new VaultError('CORRUPT');
  }
  if (seal.version !== SEAL_VERSION_OF_SLOT[slotKind]) throw new VaultError('CORRUPT');
  return { slotKind, bodyKind, cls, slot, expiresAt, fileId, label: seal.label, purpose: seal.purpose };
}

async function openVaultSlot(historyKey, { slotKind, fileId, keySlot, aad }) {
  let slotKey;
  try {
    slotKey = await openBytes(await wrapKey(historyKey, fileId, 'decrypt', slotKind), keySlot, aad);
  } catch {
    throw new VaultError('WRONG_VAULT');
  }
  if (slotKey.length !== MEDIA_KEY_BYTES) throw new VaultError('CORRUPT');
  return slotKey;
}

export async function openVaultFile({ historyKey, ring = null, keys = null, file, now = Date.now() }) {
  assertHistoryKey(historyKey);
  chainMode({ ring, keys });
  const parsed = parseVaultFile(file);
  if (!isVaultSlot(parsed.slotKind)) throw new VaultError('WRONG_VAULT');
  const chunked = isChunkedBody(parsed.bodyKind);
  if (file.length > (chunked ? VAULT_CHUNKED_MEMORY_MAX_BYTES : VAULT_FILE_MAX_BYTES)) throw new VaultError('TOO_LARGE');
  if (chunked) chunkedLayout(parsed.body.length);
  const { cls, slot, expiresAt, fileId, maskNonce } = parsed;
  if (expiresAt !== 0 && Math.floor(now / 1000) > expiresAt) throw new VaultError('EXPIRED');
  const slotKey = await openVaultSlot(historyKey, parsed);
  if (chunked) {
    try {
      return { ...await openChunkedBody(slotKey, fileId, parsed.body, parsed.bodyKind), cls: null, expiresAt: 0 };
    } finally {
      slotKey.fill(0);
    }
  }
  const fileKey = cls === null ? slotKey : await placeKey({ ring, keys }, cls, slot, maskNonce, slotKey).catch((error) => {
    slotKey.fill(0);
    throw error;
  });
  if (!fileKey) {
    slotKey.fill(0);
    throw new VaultError('EXPIRED');
  }
  let image;
  try {
    image = await openMedia(fileKey, parsed.body.slice());
    readImageHeader(image.bytes);
  } catch {
    throw new VaultError('CORRUPT');
  }
  return { mime: image.mime, bytes: image.bytes, cls, expiresAt };
}

async function recipientBodyKey(fileKey, aad, slotKind) {
  const ikm = await crypto.subtle.importKey('raw', fileKey, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', ...SLOT_HKDF[slotKind], info: concatBytes(BODY_LABEL, aad) }, ikm, 256);
  return new Uint8Array(bits);
}

export async function sealVaultFileFor({ card, mime, bytes }) {
  const device = typeof card === 'string' ? parseDeviceCard(card) : card;
  if (readImageHeader(bytes).mime !== mime) throw new RangeError('vault: the bytes are not of that type');
  const fileKey = generateMediaKey();
  const fileId = crypto.getRandomValues(new Uint8Array(FILE_ID_BYTES));
  const maskNonce = crypto.getRandomValues(new Uint8Array(VAULT_NONCE_BYTES));
  const aad = encodeAad({ slotKind: VAULT_SLOT_KIND.recipientV2, bodyKind: VAULT_BODY_KIND.media, cls: null, slot: 0, expiresAt: 0, fileId, maskNonce });
  try {
    const keySlot = await sealSecret({
      offer: { publicKey: device.publicKey, kemPublicKey: device.kemPublicKey },
      secret: fileKey,
      label: device.label,
      kind: SEAL_KIND.fileKey,
      scope: SEAL_SCOPE.purpose,
      purpose: device.purpose,
      notAfter: 0,
    });
    const bodyKey = await recipientBodyKey(fileKey, aad, VAULT_SLOT_KIND.recipientV2);
    const body = await sealMedia(bodyKey, { mime, bytes });
    bodyKey.fill(0);
    const keySlotLength = new Uint8Array(2);
    new DataView(keySlotLength.buffer).setUint16(0, keySlot.length);
    return concatBytes(aad, keySlotLength, keySlot, body);
  } finally {
    fileKey.fill(0);
  }
}

const PASSED_SEAL_CODES = new Set(['WRONG_RECIPIENT', 'SCOPE_MISMATCH', 'EXPIRED']);

async function openRecipientSlot({ identity, slotKind, keySlot, argv, now }) {
  let header;
  try {
    header = readSealHeader(keySlot);
  } catch {
    throw new VaultError('CORRUPT');
  }
  if (header.version !== SEAL_VERSION_OF_SLOT[slotKind]) throw new VaultError('CORRUPT');
  let opened;
  try {
    opened = await openSecret({ identity, record: keySlot, argv, now });
  } catch (error) {
    if (error instanceof SealError && PASSED_SEAL_CODES.has(error.code)) throw new VaultError(error.code);
    throw new VaultError('CORRUPT');
  }
  if (opened.kind !== SEAL_KIND.fileKey || opened.secret.length !== FILE_KEY_BYTES) throw new VaultError('CORRUPT');
  return opened;
}

export async function openVaultFileWith({ identity, file, argv, now = Date.now() }) {
  const parsed = parseVaultFile(file);
  if (!isRecipientSlot(parsed.slotKind)) throw new VaultError('WRONG_RECIPIENT');
  const chunked = isChunkedBody(parsed.bodyKind);
  if (file.length > (chunked ? VAULT_CHUNKED_MEMORY_MAX_BYTES : VAULT_DEVICE_FILE_MAX_BYTES)) throw new VaultError('TOO_LARGE');
  if (chunked) chunkedLayout(parsed.body.length);
  const opened = await openRecipientSlot({ identity, slotKind: parsed.slotKind, keySlot: parsed.keySlot, argv, now });
  if (chunked) {
    try {
      return { ...await openChunkedBody(opened.secret, parsed.fileId, parsed.body, parsed.bodyKind), label: opened.label };
    } finally {
      opened.secret.fill(0);
    }
  }
  const bodyKey = await recipientBodyKey(opened.secret, parsed.aad, parsed.slotKind);
  opened.secret.fill(0);
  let image;
  try {
    image = await openMedia(bodyKey, parsed.body.slice());
    readImageHeader(image.bytes);
  } catch {
    throw new VaultError('CORRUPT');
  } finally {
    bodyKey.fill(0);
  }
  return { mime: image.mime, bytes: image.bytes, label: opened.label };
}

function assertFileKey(fileKey) {
  if (!(fileKey instanceof Uint8Array) || fileKey.length !== FILE_KEY_BYTES) throw new TypeError('vault: file key must be 32 bytes');
}

function assertChunkedBodyKind(bodyKind) {
  if (!isChunkedBody(bodyKind)) throw new RangeError('vault: not a chunked body kind');
}

function assertFileId(fileId) {
  if (!(fileId instanceof Uint8Array) || fileId.length !== FILE_ID_BYTES) throw new TypeError('vault: file id must be 16 bytes');
}

function floorLog2(x) {
  let high = 0;
  let rest = x;
  while (rest >= 2 ** 32) {
    rest = Math.floor(rest / 2 ** 32);
    high += 32;
  }
  return high + 31 - Math.clz32(rest);
}

function paddedPlainBytes(unpaddedBytes) {
  const exponent = floorLog2(unpaddedBytes);
  const step = Math.max(CHUNKED_PLAIN_MIN_BYTES, 2 ** (exponent - floorLog2(exponent) - 1));
  return Math.max(CHUNKED_PLAIN_MIN_BYTES, Math.ceil(unpaddedBytes / step) * step);
}

export function newChunkedFile() {
  return {
    fileKey: crypto.getRandomValues(new Uint8Array(FILE_KEY_BYTES)),
    fileId: crypto.getRandomValues(new Uint8Array(FILE_ID_BYTES)),
  };
}

function chunkedLayout(bodyBytes) {
  if (!Number.isSafeInteger(bodyBytes) || bodyBytes < 1) throw new VaultError('CORRUPT');
  const chunks = Math.ceil(bodyBytes / SEALED_CHUNK_BYTES);
  const lastBytes = bodyBytes - (chunks - 1) * SEALED_CHUNK_BYTES;
  const plainBytes = bodyBytes - chunks * CHUNK_TAG_BYTES;
  if (chunks > VAULT_CHUNKS_MAX || lastBytes <= CHUNK_TAG_BYTES) throw new VaultError('CORRUPT');
  if (paddedPlainBytes(plainBytes) !== plainBytes) throw new VaultError('CORRUPT');
  return { chunks, lastBytes, plainBytes };
}

async function chunkKey(fileKey, fileId, usage, bodyKind) {
  const chunkBytes = new Uint8Array(4);
  new DataView(chunkBytes.buffer).setUint32(0, VAULT_CHUNK_BYTES);
  const ikm = await crypto.subtle.importKey('raw', fileKey, 'HKDF', false, ['deriveBits']);
  const info = concatBytes(CHUNKED_LABEL, fileId, chunkBytes);
  const bits = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', ...BODY_HKDF[bodyKind], info }, ikm, 256));
  try {
    return await importMessageKey(bits, usage);
  } finally {
    bits.fill(0);
  }
}

function chunkNonce(index, final) {
  const nonce = new Uint8Array(CHUNK_NONCE_BYTES);
  new DataView(nonce.buffer).setUint32(CHUNK_COUNTER_AT, index);
  nonce[CHUNK_FINAL_AT] = final ? 1 : 0;
  return nonce;
}

function encodeChunkedHead(mime, size) {
  const type = utf8Bytes(mime);
  const head = new Uint8Array(1 + type.length + CHUNKED_SIZE_BYTES);
  head[0] = type.length;
  head.set(type, 1);
  new DataView(head.buffer).setBigUint64(1 + type.length, BigInt(size));
  return head;
}

function parseChunkedHead(firstChunk, plainBytes) {
  const dataAt = 1 + firstChunk[0] + CHUNKED_SIZE_BYTES;
  if (firstChunk.length < dataAt) throw new VaultError('CORRUPT');
  const mime = String.fromCharCode(...firstChunk.subarray(1, 1 + firstChunk[0]));
  if (!VAULT_MIME_TYPES.includes(mime)) throw new VaultError('CORRUPT');
  const sizeBig = new DataView(firstChunk.buffer, firstChunk.byteOffset, firstChunk.byteLength).getBigUint64(dataAt - CHUNKED_SIZE_BYTES);
  if (sizeBig > BigInt(CHUNKED_PLAIN_MAX_BYTES)) throw new VaultError('CORRUPT');
  const size = Number(sizeBig);
  if (paddedPlainBytes(dataAt + size) !== plainBytes) throw new VaultError('CORRUPT');
  return { mime, size, dataAt };
}

function chunkedPlan(mime, size) {
  if (!VAULT_MIME_TYPES.includes(mime)) throw new RangeError('vault: unknown type');
  if (!Number.isSafeInteger(size) || size < 0 || size > CHUNKED_PLAIN_MAX_BYTES) throw new RangeError('vault: invalid size');
  const head = encodeChunkedHead(mime, size);
  const plainBytes = paddedPlainBytes(head.length + size);
  const chunks = Math.ceil(plainBytes / VAULT_CHUNK_BYTES);
  if (chunks > VAULT_CHUNKS_MAX) throw new RangeError('vault: too many chunks');
  return { head, plainBytes, chunks };
}

export function chunkedBodyBytes({ mime, size }) {
  const { plainBytes, chunks } = chunkedPlan(mime, size);
  return plainBytes + chunks * CHUNK_TAG_BYTES;
}

export function createChunkSealer({ fileKey, fileId, mime, size }) {
  assertFileKey(fileKey);
  assertFileId(fileId);
  const { head, plainBytes, chunks } = chunkedPlan(mime, size);
  const key = chunkKey(fileKey, fileId, 'encrypt', VAULT_BODY_KIND.chunkedV2);
  let pending = head;
  let fed = 0;
  let index = 0;
  let ended = false;

  const seal = async (at, plain) => new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: chunkNonce(at, at === chunks - 1) }, await key, plain));

  function takeWholeChunks() {
    const sealed = [];
    let at = 0;
    while (pending.length - at >= VAULT_CHUNK_BYTES && index < chunks - 1) {
      sealed.push(seal(index, pending.subarray(at, at + VAULT_CHUNK_BYTES)));
      index += 1;
      at += VAULT_CHUNK_BYTES;
    }
    pending = pending.slice(at);
    return sealed;
  }

  return {
    async next(plaintext) {
      if (ended) throw new RangeError('vault: the body has ended');
      if (!(plaintext instanceof Uint8Array)) throw new TypeError('vault: plaintext must be bytes');
      if (fed + plaintext.length > size) throw new RangeError('vault: more bytes than the size given');
      fed += plaintext.length;
      pending = concatBytes(pending, plaintext);
      return concatBytes(...await Promise.all(takeWholeChunks()));
    },
    async end() {
      if (ended) throw new RangeError('vault: the body has ended');
      if (fed !== size) throw new RangeError('vault: fewer bytes than the size given');
      ended = true;
      const rest = new Uint8Array(plainBytes - index * VAULT_CHUNK_BYTES);
      rest.set(pending);
      pending = rest;
      const sealed = takeWholeChunks();
      sealed.push(seal(index, pending));
      pending = new Uint8Array(0);
      return concatBytes(...await Promise.all(sealed));
    },
  };
}

function chunkOpener({ fileKey, fileId, bodyBytes, bodyKind }) {
  assertFileKey(fileKey);
  assertFileId(fileId);
  assertChunkedBodyKind(bodyKind);
  const layout = chunkedLayout(bodyBytes);
  const key = chunkKey(fileKey, fileId, 'decrypt', bodyKind);
  let head = null;
  return {
    layout,
    head: () => head,
    async open(index, chunk) {
      if (!Number.isInteger(index) || index < 0 || index >= layout.chunks) throw new VaultError('CORRUPT');
      if (index !== 0 && !head) throw new RangeError('vault: chunk 0 has not been opened');
      const final = index === layout.chunks - 1;
      if (!(chunk instanceof Uint8Array) || chunk.length !== (final ? layout.lastBytes : SEALED_CHUNK_BYTES)) throw new VaultError('CORRUPT');
      let plain;
      try {
        plain = new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: chunkNonce(index, final) }, await key, chunk));
      } catch {
        throw new VaultError('CORRUPT');
      }
      if (index === 0) head = parseChunkedHead(plain, layout.plainBytes);
      return plain;
    },
  };
}

export function createChunkOpener({ fileKey, fileId, bodyBytes, bodyKind }) {
  const opener = chunkOpener({ fileKey, fileId, bodyBytes, bodyKind });
  return {
    open: opener.open,
    head() {
      const head = opener.head();
      if (!head) throw new RangeError('vault: chunk 0 has not been opened');
      return { ...head };
    },
  };
}

async function openChunkedBody(fileKey, fileId, body, bodyKind) {
  const opener = chunkOpener({ fileKey, fileId, bodyBytes: body.length, bodyKind });
  const stream = new Uint8Array(opener.layout.plainBytes);
  for (let index = 0; index < opener.layout.chunks; index += 1) {
    const sealed = body.subarray(index * SEALED_CHUNK_BYTES, (index + 1) * SEALED_CHUNK_BYTES);
    stream.set(await opener.open(index, sealed), index * VAULT_CHUNK_BYTES);
  }
  const { mime, size, dataAt } = opener.head();
  if (stream.subarray(dataAt + size).some((byte) => byte !== 0)) throw new VaultError('CORRUPT');
  return { mime, bytes: stream.slice(dataAt, dataAt + size) };
}

function chunkedHeader(slotKind, bodyKind, fileId) {
  const maskNonce = crypto.getRandomValues(new Uint8Array(VAULT_NONCE_BYTES));
  return encodeAad({ slotKind, bodyKind, cls: null, slot: 0, expiresAt: 0, fileId, maskNonce });
}

function withKeySlot(aad, keySlot) {
  const keySlotLength = new Uint8Array(2);
  new DataView(keySlotLength.buffer).setUint16(0, keySlot.length);
  return concatBytes(aad, keySlotLength, keySlot);
}

export async function chunkedVaultHeader({ historyKey, fileId, fileKey, bodyKind }) {
  assertHistoryKey(historyKey);
  assertFileId(fileId);
  assertFileKey(fileKey);
  assertChunkedBodyKind(bodyKind);
  const aad = chunkedHeader(VAULT_SLOT_KIND.vaultV2, bodyKind, fileId);
  return withKeySlot(aad, await sealBytes(await wrapKey(historyKey, fileId, 'encrypt', VAULT_SLOT_KIND.vaultV2), fileKey, aad));
}

export async function chunkedDeviceHeader({ card, fileId, fileKey, bodyKind }) {
  assertFileId(fileId);
  assertFileKey(fileKey);
  assertChunkedBodyKind(bodyKind);
  const device = typeof card === 'string' ? parseDeviceCard(card) : card;
  const keySlot = await sealSecret({
    offer: { publicKey: device.publicKey, kemPublicKey: device.kemPublicKey },
    secret: fileKey,
    label: device.label,
    kind: SEAL_KIND.fileKey,
    scope: SEAL_SCOPE.purpose,
    purpose: device.purpose,
    notAfter: 0,
  });
  return withKeySlot(chunkedHeader(VAULT_SLOT_KIND.recipientV2, bodyKind, fileId), keySlot);
}

export async function openChunkedHeader({ historyKey, header }) {
  assertHistoryKey(historyKey);
  const parsed = parseChunkedHeader(header);
  if (!isVaultSlot(parsed.slotKind)) throw new VaultError('WRONG_VAULT');
  return { fileId: parsed.fileId, fileKey: await openVaultSlot(historyKey, parsed), bodyKind: parsed.bodyKind };
}

export async function openChunkedHeaderWith({ identity, header, argv, now = Date.now() }) {
  const parsed = parseChunkedHeader(header);
  if (!isRecipientSlot(parsed.slotKind)) throw new VaultError('WRONG_RECIPIENT');
  const opened = await openRecipientSlot({ identity, slotKind: parsed.slotKind, keySlot: parsed.keySlot, argv, now });
  return { fileId: parsed.fileId, fileKey: opened.secret, label: opened.label, bodyKind: parsed.bodyKind };
}
