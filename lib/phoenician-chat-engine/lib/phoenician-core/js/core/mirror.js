import { toHex, fromHex, toBase64, fromBase64 } from '../lib/bytes.js';
import { MAX_MESSAGE_BYTES } from '../lib/envelope.js';
import {
  sha256Bytes, sealBytes, openBytes, importMessageKey, MESSAGE_OVERHEAD_BYTES,
} from '../lib/crypto.js';
import { VAULT_MIME_TYPES, VAULT_CHUNKED_BODY_MAX_BYTES } from '../lib/vault.js';

export const MIRROR_FRAME_PREFIX = 'mr1';
export const MIRROR_VERSION = 1;
export const MIRROR_FRAME_MAX_BYTES = MAX_MESSAGE_BYTES;
export const MIRROR_KINDS = Object.freeze(['hello', 'manifest', 'add', 'answer']);
export const MIRROR_ROLES = Object.freeze(['vault', 'source']);
export const MIRROR_ANSWER_CODES = Object.freeze(['ok', 'type', 'size', 'unsupported']);
export const MIRROR_DEVICE_KINDS = Object.freeze(['vault', 'messenger']);
export const MIRROR_REMOVED_MAX = 4096;
export const MIRROR_LIST_MAX_BYTES = 16_777_216;
export const MIRROR_TITLE_MAX_CHARS = 80;
const MIRROR_LIST_AAD = 'phoenician/mirror/list/1';

const VERSION_MAX = 65_535;
const ID_BYTES = 16;
const HASH_BYTES = 32;
const KEY_BYTES = 32;
const COUNTS_BYTES = 8;
const LIVE_ENTRY_BYTES = ID_BYTES + HASH_BYTES;
const LIST_PLAIN_MAX_BYTES = MIRROR_LIST_MAX_BYTES - MESSAGE_OVERHEAD_BYTES;
const LIST_SEALED_MIN_BYTES = COUNTS_BYTES + MESSAGE_OVERHEAD_BYTES;
const ID_PATTERN = /^[0-9a-f]{32}$/;
const HASH_PATTERN = /^[0-9a-f]{64}$/;
const KEY_PATTERN = /^[A-Za-z0-9+/]{42}[AEIMQUYcgkosw048]=$/;

export class MirrorFrameError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'MirrorFrameError';
    this.code = code;
  }
}

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const byteLength = (text) => new TextEncoder().encode(text).length;
const isId = (value) => typeof value === 'string' && ID_PATTERN.test(value);
const isHash = (value) => typeof value === 'string' && HASH_PATTERN.test(value);
const isKey = (value) => typeof value === 'string' && KEY_PATTERN.test(value);
const isVersion = (value) => Number.isInteger(value) && value >= 1 && value <= VERSION_MAX;
const isLength = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const isTitle = (value) => typeof value === 'string' && value.length > 0 && [...value].length <= MIRROR_TITLE_MAX_CHARS;

function hasExactly(object, required, optional = []) {
  const keys = Object.keys(object);
  return required.every((key) => Object.hasOwn(object, key))
    && keys.every((key) => required.includes(key) || optional.includes(key));
}

function validListRef(list) {
  return isPlainObject(list)
    && hasExactly(list, ['id', 'h', 'n', 'key'])
    && isId(list.id) && isHash(list.h) && isKey(list.key)
    && isLength(list.n, LIST_SEALED_MIN_BYTES, MIRROR_LIST_MAX_BYTES);
}

const SHAPES = {
  hello: (f) => hasExactly(f, ['k', 'v', 'role']) && isVersion(f.v) && MIRROR_ROLES.includes(f.role),
  manifest: (f) => hasExactly(f, ['k', 'digest', 'list']) && isHash(f.digest) && validListRef(f.list),
  add: (f) => hasExactly(f, ['k', 'id', 'h', 'n', 'mime', 'key'], ['title', 'o'])
    && isId(f.id) && isHash(f.h) && isKey(f.key)
    && isLength(f.n, 1, VAULT_CHUNKED_BODY_MAX_BYTES)
    && VAULT_MIME_TYPES.includes(f.mime)
    && (f.title === undefined || isTitle(f.title))
    && (f.o === undefined || f.o === 1),
  answer: (f) => hasExactly(f, ['k', 'id', 'code', 'kind'])
    && isId(f.id) && MIRROR_ANSWER_CODES.includes(f.code) && MIRROR_DEVICE_KINDS.includes(f.kind),
};

const validFrame = (frame) => isPlainObject(frame)
  && Object.hasOwn(SHAPES, frame.k)
  && SHAPES[frame.k](frame);

const CANONICAL = {
  hello: (f) => ({ k: f.k, v: f.v, role: f.role }),
  manifest: (f) => ({ k: f.k, digest: f.digest, list: { id: f.list.id, h: f.list.h, n: f.list.n, key: f.list.key } }),
  add: (f) => ({
    k: f.k,
    id: f.id,
    h: f.h,
    n: f.n,
    mime: f.mime,
    key: f.key,
    ...(f.title === undefined ? {} : { title: f.title }),
    ...(f.o === undefined ? {} : { o: f.o }),
  }),
  answer: (f) => ({ k: f.k, id: f.id, code: f.code, kind: f.kind }),
};

export function isMirrorFrame(text) {
  return typeof text === 'string' && text.startsWith(MIRROR_FRAME_PREFIX);
}

export function encodeMirrorFrame(frame) {
  if (!validFrame(frame)) throw new MirrorFrameError('FRAME_INVALID');
  const text = MIRROR_FRAME_PREFIX + JSON.stringify(CANONICAL[frame.k](frame));
  if (byteLength(text) > MIRROR_FRAME_MAX_BYTES) throw new MirrorFrameError('FRAME_TOO_LARGE');
  return text;
}

export function decodeMirrorFrame(text) {
  if (!isMirrorFrame(text)) throw new MirrorFrameError('FRAME_INVALID');
  if (text.length > MIRROR_FRAME_MAX_BYTES || byteLength(text) > MIRROR_FRAME_MAX_BYTES) throw new MirrorFrameError('FRAME_TOO_LARGE');
  let frame;
  try {
    frame = JSON.parse(text.slice(MIRROR_FRAME_PREFIX.length));
  } catch {
    throw new MirrorFrameError('FRAME_INVALID');
  }
  if (!validFrame(frame)) throw new MirrorFrameError('FRAME_INVALID');
  return CANONICAL[frame.k](frame);
}

function checkedList({ live, removed } = {}) {
  if (!Array.isArray(live) || !Array.isArray(removed)) throw new MirrorFrameError('LIST_INVALID');
  if (removed.length > MIRROR_REMOVED_MAX) throw new MirrorFrameError('LIST_INVALID');
  if (!live.every((entry) => isPlainObject(entry) && hasExactly(entry, ['id', 'h']) && isId(entry.id) && isHash(entry.h))) {
    throw new MirrorFrameError('LIST_INVALID');
  }
  if (!removed.every(isId)) throw new MirrorFrameError('LIST_INVALID');
  const ids = new Set([...live.map((entry) => entry.id), ...removed]);
  if (ids.size !== live.length + removed.length) throw new MirrorFrameError('LIST_INVALID');
  if (COUNTS_BYTES + live.length * LIVE_ENTRY_BYTES + removed.length * ID_BYTES > LIST_PLAIN_MAX_BYTES) {
    throw new MirrorFrameError('LIST_TOO_LARGE');
  }
  const byId = (a, b) => (a < b ? -1 : 1);
  return {
    live: [...live].sort((a, b) => byId(a.id, b.id)),
    removed: [...removed].sort(byId),
  };
}

export function encodeManifestList(list) {
  const { live, removed } = checkedList(list);
  const out = new Uint8Array(COUNTS_BYTES + live.length * LIVE_ENTRY_BYTES + removed.length * ID_BYTES);
  const view = new DataView(out.buffer);
  view.setUint32(0, live.length, false);
  view.setUint32(4, removed.length, false);
  let at = COUNTS_BYTES;
  for (const entry of live) {
    out.set(fromHex(entry.id), at);
    out.set(fromHex(entry.h), at + ID_BYTES);
    at += LIVE_ENTRY_BYTES;
  }
  for (const id of removed) {
    out.set(fromHex(id), at);
    at += ID_BYTES;
  }
  return out;
}

function ascending(previous, current) {
  for (let i = 0; i < current.length; i += 1) {
    if (previous[i] !== current[i]) return previous[i] < current[i];
  }
  return false;
}

export function decodeManifestList(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length < COUNTS_BYTES) throw new MirrorFrameError('LIST_INVALID');
  if (bytes.length > LIST_PLAIN_MAX_BYTES) throw new MirrorFrameError('LIST_TOO_LARGE');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const liveCount = view.getUint32(0, false);
  const removedCount = view.getUint32(4, false);
  if (removedCount > MIRROR_REMOVED_MAX) throw new MirrorFrameError('LIST_INVALID');
  if (bytes.length !== COUNTS_BYTES + liveCount * LIVE_ENTRY_BYTES + removedCount * ID_BYTES) {
    throw new MirrorFrameError('LIST_INVALID');
  }
  const seen = new Set();
  const live = [];
  let previous = null;
  let at = COUNTS_BYTES;
  for (let i = 0; i < liveCount; i += 1, at += LIVE_ENTRY_BYTES) {
    const id = bytes.subarray(at, at + ID_BYTES);
    if (previous && !ascending(previous, id)) throw new MirrorFrameError('LIST_INVALID');
    previous = id;
    const hex = toHex(id);
    seen.add(hex);
    live.push({ id: hex, h: toHex(bytes.subarray(at + ID_BYTES, at + LIVE_ENTRY_BYTES)) });
  }
  const removed = [];
  previous = null;
  for (let i = 0; i < removedCount; i += 1, at += ID_BYTES) {
    const id = bytes.subarray(at, at + ID_BYTES);
    if (previous && !ascending(previous, id)) throw new MirrorFrameError('LIST_INVALID');
    previous = id;
    const hex = toHex(id);
    if (seen.has(hex)) throw new MirrorFrameError('LIST_INVALID');
    removed.push(hex);
  }
  return { live, removed };
}

export async function manifestDigest(list) {
  return toHex(await sha256Bytes(encodeManifestList(list)));
}

export async function sealManifestList(list) {
  const plain = encodeManifestList(list);
  const keyBytes = crypto.getRandomValues(new Uint8Array(KEY_BYTES));
  const bytes = await sealBytes(await importMessageKey(keyBytes, 'encrypt'), plain, MIRROR_LIST_AAD);
  return {
    bytes,
    list: {
      id: toHex(crypto.getRandomValues(new Uint8Array(ID_BYTES))),
      h: toHex(await sha256Bytes(bytes)),
      n: bytes.length,
      key: toBase64(keyBytes),
    },
  };
}

export async function openManifestList({ bytes, list } = {}) {
  if (!(bytes instanceof Uint8Array)) throw new MirrorFrameError('LIST_INVALID');
  if (bytes.length > MIRROR_LIST_MAX_BYTES) throw new MirrorFrameError('LIST_TOO_LARGE');
  if (!validListRef(list)) throw new MirrorFrameError('LIST_INVALID');
  if (bytes.length !== list.n) throw new MirrorFrameError('LIST_MISMATCH');
  if (toHex(await sha256Bytes(bytes)) !== list.h) throw new MirrorFrameError('LIST_MISMATCH');
  let plain;
  try {
    plain = await openBytes(await importMessageKey(fromBase64(list.key), 'decrypt'), bytes, MIRROR_LIST_AAD);
  } catch {
    throw new MirrorFrameError('LIST_UNREADABLE');
  }
  return decodeManifestList(plain);
}
