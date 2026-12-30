import { utf8Bytes, toBase64, fromBase64, fromBase64Url, concatBytes } from './bytes.js';
import { deriveSealKey } from './crypto.js';
import { createSealIdentity, SEAL_VERSION, SEAL_VERSION_V1 } from './seal.js';

export const CONTAINER_BLOCK_BYTES = 65536;
const SALT_BYTES = 16;
const TAG_BYTES = 16;
export const CONTAINER_PAYLOAD_BYTES = CONTAINER_BLOCK_BYTES - SALT_BYTES - TAG_BYTES;
const GIB = 1024 ** 3;
export const CONTAINER_SIZES = Object.freeze([GIB, 4 * GIB, 16 * GIB]);
export const CONTAINER_RECORD_BYTES = 1024;
export const CONTAINER_CURSOR_BYTES = 16;
export const CONTAINER_SPARE_BLOCKS = 256;
export const CONTAINER_CURSOR_EVERY = 256;

const RECORD_VERSION = 1;
const INDEX_VERSION = 1;
const ROOT_BYTES = 32;
export const CONTAINER_HKDF_LABELS = Object.freeze({ block: 'phoenician/container/block/1' });
const BLOCK_LABEL = utf8Bytes(CONTAINER_HKDF_LABELS.block);
const BLOCK_NONCE = new Uint8Array(12);
const DIRECTIONS = Object.freeze(['up', 'down']);
const PAGE_HEADER_BYTES = 8;
const PAGE_BYTES = CONTAINER_PAYLOAD_BYTES - PAGE_HEADER_BYTES;
const LAST_PAGE = 0xffffffff;
const INDEX_PAGES_MAX = 1024;
const INDEX_LISTS = Object.freeze(['files', 'quarantine', 'transfers']);

export class ContainerError extends Error {
  constructor(code, fields = {}) {
    super(code);
    this.name = 'ContainerError';
    this.code = code;
    Object.assign(this, fields);
  }
}

const fail = (code, fields) => { throw new ContainerError(code, fields); };
const isObject = (value) => typeof value === 'object' && value !== null && !Array.isArray(value);
const isCount = (value, max) => Number.isSafeInteger(value) && value >= 0 && value <= max;
const isBlockIndex = (value) => isCount(value, LAST_PAGE - 1);
const isBytes = (value, length) => value instanceof Uint8Array && value.length === length;
const randomBytes = (length) => crypto.getRandomValues(new Uint8Array(length));
const blocksOf = (bytes) => bytes / CONTAINER_BLOCK_BYTES - CONTAINER_SPARE_BLOCKS;

async function blockKey(root, index, salt) {
  if (!isBytes(root, ROOT_BYTES)) fail('BAD_ROOT');
  if (!isBlockIndex(index)) fail('BAD_BLOCK');
  const indexBytes = new Uint8Array(8);
  new DataView(indexBytes.buffer).setBigUint64(0, BigInt(index));
  return deriveSealKey(root, concatBytes(BLOCK_LABEL, salt, indexBytes));
}

export async function sealBlock(root, index, payload) {
  if (!(payload instanceof Uint8Array) || payload.length > CONTAINER_PAYLOAD_BYTES) fail('BAD_BLOCK');
  const salt = randomBytes(SALT_BYTES);
  const key = await blockKey(root, index, salt);
  const plain = new Uint8Array(CONTAINER_PAYLOAD_BYTES);
  plain.set(payload);
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: BLOCK_NONCE }, key, plain));
  return concatBytes(salt, sealed);
}

export async function openBlock(root, index, block) {
  if (!isBytes(block, CONTAINER_BLOCK_BYTES)) fail('BAD_BLOCK');
  const key = await blockKey(root, index, block.subarray(0, SALT_BYTES));
  try {
    return new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: BLOCK_NONCE }, key, block.subarray(SALT_BYTES)));
  } catch {
    return null;
  }
}

export async function rewriteBlock(root, index, block) {
  const opened = await openBlock(root, index, block);
  // identical work whether or not the block opened (duress): REFINEMENTS.md §32
  const cover = randomBytes(CONTAINER_PAYLOAD_BYTES);
  const strayRoot = randomBytes(ROOT_BYTES);
  return sealBlock(opened ? root : strayRoot, index, opened ?? cover);
}

const isFullIdentity = (identity) => isObject(identity) && isObject(identity.publicKey) && isObject(identity.privateKey) && typeof identity.kemSeed === 'string';
const COMPACT_CURVES = Object.freeze({ [SEAL_VERSION_V1]: { crv: 'P-256', bytes: 32 }, [SEAL_VERSION]: { crv: 'P-384', bytes: 48 } });
const KEM_SEED_TEXT = /^[A-Za-z0-9+/]{86}==$/;

function isBase64UrlOf(text, length) {
  try {
    return fromBase64Url(text).length === length;
  } catch {
    return false;
  }
}

function isCompactIdentity(identity) {
  if (!isObject(identity) || !isObject(identity.publicKey) || !Number.isSafeInteger(identity.version)
    || !Object.hasOwn(COMPACT_CURVES, identity.version)) return false;
  const { crv, bytes } = COMPACT_CURVES[identity.version];
  const { kty, crv: keyCurve, x, y } = identity.publicKey;
  return kty === 'EC' && keyCurve === crv && [x, y, identity.d].every((field) => isBase64UrlOf(field, bytes))
    && typeof identity.kemSeed === 'string' && KEM_SEED_TEXT.test(identity.kemSeed);
}

function fullIdentity(identity) {
  if (isFullIdentity(identity)) return identity;
  if (!isCompactIdentity(identity)) fail('BAD_RECORD');
  const { kty, crv, x, y } = identity.publicKey;
  return { version: identity.version, publicKey: { kty, crv, x, y }, privateKey: { kty, crv, x, y, d: identity.d }, kemSeed: identity.kemSeed };
}

function compactIdentity({ version, publicKey: { kty, crv, x, y }, privateKey: { d }, kemSeed }) {
  return { version, publicKey: { kty, crv, x, y }, d, kemSeed };
}

const isV1Identity = (identity) => identity.version === SEAL_VERSION_V1;

function checkedRecord({ v, bytes, rewrite, root, head, identity, priorIdentity = null }) {
  if (!Number.isSafeInteger(v) || v < 1) fail('BAD_RECORD');
  if (v > RECORD_VERSION) fail('NEWER_VERSION');
  if (!CONTAINER_SIZES.includes(bytes)) fail('BAD_RECORD');
  const blocks = blocksOf(bytes);
  if (!isCount(rewrite, blocks) || rewrite === 0) fail('BAD_RECORD');
  if (rewrite !== blocks) fail('NEWER_VERSION');
  if (!isBytes(root, ROOT_BYTES)) fail('BAD_RECORD');
  if (head !== null && !isCount(head, blocks - 1)) fail('BAD_RECORD');
  const current = fullIdentity(identity);
  const prior = priorIdentity === null ? null : fullIdentity(priorIdentity);
  if (prior !== null && (isV1Identity(current) || !isV1Identity(prior))) fail('BAD_RECORD');
  return { v, bytes, blocks, rewrite, root, head, identity: current, priorIdentity: prior };
}

export async function newContainerRecord({ bytes } = {}) {
  if (!CONTAINER_SIZES.includes(bytes)) fail('BAD_SIZE');
  const blocks = blocksOf(bytes);
  return {
    v: RECORD_VERSION, bytes, blocks, rewrite: blocks, root: randomBytes(ROOT_BYTES), head: null, identity: await createSealIdentity(), priorIdentity: null,
  };
}

export async function upgradeIdentity(record) {
  if (!isObject(record)) fail('BAD_RECORD');
  const checked = checkedRecord(record);
  const minted = await createSealIdentity();
  if (!isV1Identity(checked.identity)) return checked;
  return { ...checked, identity: minted, priorIdentity: checked.identity };
}

function storedIdentities(identity, priorIdentity) {
  if (priorIdentity !== null) return { identity: compactIdentity(identity), priorIdentity: compactIdentity(priorIdentity) };
  return { identity: isV1Identity(identity) ? identity : compactIdentity(identity) };
}

export function sealContainerRecord(record) {
  if (!isObject(record)) fail('BAD_RECORD');
  const { v, bytes, blocks, rewrite, root, head, identity, priorIdentity } = checkedRecord(record);
  if (record.blocks !== blocks) fail('BAD_RECORD');
  const text = JSON.stringify({ v, bytes, rewrite, root: toBase64(root), head, ...storedIdentities(identity, priorIdentity) });
  if (utf8Bytes(text).length > CONTAINER_RECORD_BYTES) fail('BAD_RECORD');
  return text + ' '.repeat(CONTAINER_RECORD_BYTES - utf8Bytes(text).length);
}

export function openContainerRecord(text) {
  if (typeof text !== 'string' || utf8Bytes(text).length !== CONTAINER_RECORD_BYTES) fail('BAD_RECORD');
  let stored;
  let root;
  try {
    stored = JSON.parse(text);
    root = fromBase64(stored.root);
  } catch {
    fail('BAD_RECORD');
  }
  if (!isObject(stored)) fail('BAD_RECORD');
  return checkedRecord({ ...stored, root });
}

function checkedCursor(cursor) {
  if (!isObject(cursor) || !DIRECTIONS.includes(cursor.direction) || !isCount(cursor.next, Number.MAX_SAFE_INTEGER)) fail('BAD_CURSOR');
  return cursor;
}

export function encodeCursor(cursor) {
  const { direction, next } = checkedCursor(cursor);
  if (next % CONTAINER_CURSOR_EVERY !== 0) fail('BAD_CURSOR');
  const bytes = new Uint8Array(CONTAINER_CURSOR_BYTES);
  bytes[0] = DIRECTIONS.indexOf(direction);
  new DataView(bytes.buffer).setBigUint64(1, BigInt(next));
  return bytes;
}

export function decodeCursor(bytes) {
  if (!isBytes(bytes, CONTAINER_CURSOR_BYTES)) fail('BAD_CURSOR');
  const next = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getBigUint64(1);
  if (bytes[0] >= DIRECTIONS.length || next > BigInt(Number.MAX_SAFE_INTEGER) || bytes.subarray(9).some((byte) => byte !== 0)) fail('BAD_CURSOR');
  if (next % BigInt(CONTAINER_CURSOR_EVERY) !== 0n) fail('BAD_CURSOR');
  return { direction: DIRECTIONS[bytes[0]], next: Number(next) };
}

function checkedPass(blocks, cursor) {
  if (!isCount(blocks, LAST_PAGE) || blocks === 0) fail('BAD_CURSOR');
  const { direction, next } = checkedCursor(cursor);
  if (next > blocks) fail('BAD_CURSOR');
  return { up: direction === 'up', next };
}

export function blockPositions(blocks, cursor, index) {
  const { up, next } = checkedPass(blocks, cursor);
  if (!isCount(index, blocks - 1)) fail('BAD_BLOCK');
  const step = up ? blocks - 1 - index : index;
  const high = up === (step < next);
  return [high ? index + CONTAINER_SPARE_BLOCKS : index];
}

export function sparePositions(blocks, cursor) {
  const { up, next } = checkedPass(blocks, cursor);
  const first = up ? blocks - next : next;
  return Array.from({ length: CONTAINER_SPARE_BLOCKS }, (_, i) => first + i);
}

function checkedIndex(index) {
  if (!isObject(index) || index.v !== INDEX_VERSION) fail('BAD_INDEX');
  for (const list of INDEX_LISTS) {
    if (!Array.isArray(index[list]) || !index[list].every(isObject)) fail('BAD_INDEX');
  }
  return index;
}

export function encodeIndex(index, at = null) {
  const text = utf8Bytes(JSON.stringify(checkedIndex(index)));
  const count = Math.ceil(text.length / PAGE_BYTES);
  if (count > INDEX_PAGES_MAX) fail('BAD_INDEX');
  const blocks = at ?? Array.from({ length: count }, (_, i) => i);
  if (!Array.isArray(blocks) || blocks.length < count) fail('BAD_INDEX');
  const used = blocks.slice(0, count);
  if (!used.every(isBlockIndex) || new Set(used).size !== count) fail('BAD_INDEX');
  return used.map((_, i) => {
    const bytes = text.subarray(i * PAGE_BYTES, (i + 1) * PAGE_BYTES);
    const payload = new Uint8Array(CONTAINER_PAYLOAD_BYTES);
    const view = new DataView(payload.buffer);
    view.setUint32(0, i + 1 < count ? used[i + 1] : LAST_PAGE);
    view.setUint32(4, bytes.length);
    payload.set(bytes, PAGE_HEADER_BYTES);
    return payload;
  });
}

export function decodeIndex(payloads, at = null) {
  if (!Array.isArray(payloads) || payloads.length === 0 || payloads.length > INDEX_PAGES_MAX) fail('BAD_INDEX');
  if (at !== null && (!Array.isArray(at) || at.length !== payloads.length)) fail('BAD_INDEX');
  const parts = [];
  const seen = new Set();
  let next = null;
  for (const [i, payload] of payloads.entries()) {
    if (!isBytes(payload, CONTAINER_PAYLOAD_BYTES) || next === LAST_PAGE) fail('BAD_INDEX');
    if (at !== null && i > 0 && at[i] !== next) fail('BAD_INDEX');
    const view = new DataView(payload.buffer, payload.byteOffset, payload.length);
    next = view.getUint32(0);
    const used = view.getUint32(4);
    if (used === 0 || used > PAGE_BYTES || seen.has(next)) fail('BAD_INDEX');
    if (used < PAGE_BYTES && (next !== LAST_PAGE || i !== payloads.length - 1)) fail('BAD_INDEX');
    seen.add(next);
    if (payload.subarray(PAGE_HEADER_BYTES + used).some((byte) => byte !== 0)) fail('BAD_INDEX');
    parts.push(payload.subarray(PAGE_HEADER_BYTES, PAGE_HEADER_BYTES + used));
  }
  if (next !== LAST_PAGE) {
    if (payloads.length === INDEX_PAGES_MAX) fail('BAD_INDEX');
    fail('INDEX_MORE', { next });
  }
  let index;
  try {
    index = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(concatBytes(...parts)));
  } catch {
    fail('BAD_INDEX');
  }
  return checkedIndex(index);
}
