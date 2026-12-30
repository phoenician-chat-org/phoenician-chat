import { toBase64, fromBase64, toBase64Url, utf8Bytes } from '../lib/bytes.js';
import { sealBytes, openBytes, importMessageKey, MESSAGE_OVERHEAD_BYTES } from '../lib/crypto.js';
import { MAX_MESSAGE_BYTES, paddedLength, bucketLength, paddingStep, randomBelow } from '../lib/envelope.js';

export const MEDIA_MAX_PIXELS = 2_000_000;
export const MEDIA_MAX_SIDE = 1600;
export const MEDIA_MAX_BYTES = Object.freeze({ tox: 262_144, simplex: 262_144, bluesky: 8192 });
export const MEDIA_TEXT_PIECE_BYTES = 2048;
export const MEDIA_TEXT_PIECE_BYTES_FOR = Object.freeze({ bluesky: 2048, simplex: 3000 });
const PIECE_SIZES = new Set([MEDIA_TEXT_PIECE_BYTES, ...Object.values(MEDIA_TEXT_PIECE_BYTES_FOR)]);
const MEDIA_TEXT_LARGEST_PIECE_BYTES = Math.max(...PIECE_SIZES);
export const MEDIA_TEXT_MAX_BYTES = Object.freeze({ bluesky: 8192, simplex: 65_536 });
const MEDIA_TEXT_LARGEST_BYTES = Math.max(...Object.values(MEDIA_TEXT_MAX_BYTES));
export const MEDIA_TEXT_MAX_PIECES = Math.ceil(MEDIA_TEXT_LARGEST_BYTES / MEDIA_TEXT_PIECE_BYTES);
export const MEDIA_PIECE_TIMEOUT_MS = 600_000;
export const MEDIA_MAX_PENDING_PER_PEER = 4;
export const MEDIA_MIME_TYPES = Object.freeze(['image/jpeg', 'image/png']);
export const MEDIA_AAD = 'phoenician/media/1';
export const MEDIA_FRAME_PREFIX = 'm1';
export const MEDIA_KEY_BYTES = 32;

const MEDIA_BLOB_MAX_BYTES = Math.max(...Object.values(MEDIA_MAX_BYTES));
const MIME_TYPE_BYTE = Object.freeze({ 'image/jpeg': 1, 'image/png': 2 });
const HEADER_BYTES = 5;
const PAD_MARKER = 0x80;
const MAX_SEALED_PLAINTEXT_BYTES = (() => {
  const bucket = bucketLength(HEADER_BYTES + MEDIA_BLOB_MAX_BYTES + 1);
  return bucket + paddingStep(bucket) - 1;
})();
export const MEDIA_SEALED_MAX_BYTES = MESSAGE_OVERHEAD_BYTES + MAX_SEALED_PLAINTEXT_BYTES;
const ID_BYTES = 16;
const ID_PATTERN = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export class MediaError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = 'MediaError';
    this.code = code;
  }
}

export function generateMediaKey() {
  return crypto.getRandomValues(new Uint8Array(MEDIA_KEY_BYTES));
}

const isMediaKey = (value) => value instanceof Uint8Array && value.length === MEDIA_KEY_BYTES;

function importMediaKey(keyBytes, usage) {
  if (!isMediaKey(keyBytes)) throw new MediaError('KEY_INVALID');
  return importMessageKey(keyBytes, usage);
}

export function newMediaId() {
  return toBase64Url(crypto.getRandomValues(new Uint8Array(ID_BYTES)));
}

const isId = (value) => typeof value === 'string' && ID_PATTERN.test(value);
const isIntIn = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const fitsPixelCap = (w, h) => isIntIn(w, 1, MEDIA_MAX_SIDE) && isIntIn(h, 1, MEDIA_MAX_SIDE) && w * h <= MEDIA_MAX_PIXELS;

function asBytes(value) {
  if (!(value instanceof Uint8Array)) throw new MediaError('NOT_BYTES');
  return value;
}

function readU16(bytes, at) {
  return (bytes[at] << 8) | bytes[at + 1];
}

function readU32(bytes, at) {
  return ((bytes[at] << 24) >>> 0) + (bytes[at + 1] << 16) + (bytes[at + 2] << 8) + bytes[at + 3];
}

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const PNG_ANIMATION_CHUNKS = new Set(['acTL', 'fcTL', 'fdAT']);

function chunkType(bytes, at) {
  return String.fromCharCode(bytes[at], bytes[at + 1], bytes[at + 2], bytes[at + 3]);
}

function readPngHeader(bytes) {
  let pos = PNG_SIGNATURE.length;
  let size = null;
  let sawData = false;
  while (pos + 12 <= bytes.length) {
    const length = readU32(bytes, pos);
    const type = chunkType(bytes, pos + 4);
    const end = pos + 12 + length;
    if (length > 0x7fffffff || end > bytes.length) throw new MediaError('TRUNCATED');
    if (size === null && type !== 'IHDR') throw new MediaError('FORMAT');
    if (PNG_ANIMATION_CHUNKS.has(type)) throw new MediaError('ANIMATED');
    if (type === 'IHDR') {
      if (size !== null || length !== 13) throw new MediaError('FORMAT');
      size = { width: readU32(bytes, pos + 8), height: readU32(bytes, pos + 12) };
    } else if (type === 'IDAT') {
      sawData = true;
    } else if (type === 'IEND') {
      if (length !== 0 || !sawData) throw new MediaError('FORMAT');
      if (end !== bytes.length) throw new MediaError('TRAILING_BYTES');
      return { mime: 'image/png', ...size };
    }
    pos = end;
  }
  throw new MediaError('TRUNCATED');
}

const isJpegFrameMarker = (m) => m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc;
const isJpegRestartMarker = (m) => m >= 0xd0 && m <= 0xd7;
const JPEG_SOS = 0xda;
const JPEG_EOI = 0xd9;

function skipJpegScan(bytes, pos) {
  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) {
      pos += 1;
    } else if (bytes[pos + 1] === 0x00 || isJpegRestartMarker(bytes[pos + 1])) {
      pos += 2;
    } else {
      return pos;
    }
  }
  throw new MediaError('TRUNCATED');
}

function readJpegHeader(bytes) {
  let pos = 2;
  let size = null;
  let sawScan = false;
  while (pos + 1 < bytes.length) {
    if (bytes[pos] !== 0xff) throw new MediaError('FORMAT');
    while (pos + 1 < bytes.length && bytes[pos + 1] === 0xff) pos += 1;
    if (pos + 1 >= bytes.length) break;
    const marker = bytes[pos + 1];
    if (marker === JPEG_EOI) {
      if (!size || !sawScan) throw new MediaError('FORMAT');
      if (pos + 2 !== bytes.length) throw new MediaError('TRAILING_BYTES');
      return { mime: 'image/jpeg', ...size };
    }
    if (isJpegRestartMarker(marker) || marker === 0x01) {
      pos += 2;
      continue;
    }
    if (pos + 4 > bytes.length) break;
    const length = readU16(bytes, pos + 2);
    const end = pos + 2 + length;
    if (length < 2 || end > bytes.length) throw new MediaError('TRUNCATED');
    if (isJpegFrameMarker(marker)) {
      if (size || length < 8) throw new MediaError('FORMAT');
      size = { height: readU16(bytes, pos + 5), width: readU16(bytes, pos + 7) };
    }
    pos = end;
    if (marker === JPEG_SOS) {
      if (!size) throw new MediaError('FORMAT');
      sawScan = true;
      pos = skipJpegScan(bytes, pos);
    }
  }
  throw new MediaError('TRUNCATED');
}

function startsWith(bytes, prefix) {
  return bytes.length >= prefix.length && prefix.every((b, i) => bytes[i] === b);
}

export function readImageHeader(bytes, announced) {
  asBytes(bytes);
  let header;
  if (startsWith(bytes, PNG_SIGNATURE)) header = readPngHeader(bytes);
  else if (startsWith(bytes, [0xff, 0xd8, 0xff])) header = readJpegHeader(bytes);
  else throw new MediaError('FORMAT');
  if (!fitsPixelCap(header.width, header.height)) throw new MediaError('TOO_LARGE');
  if (announced !== undefined && (
    announced.mime !== header.mime
    || announced.w !== header.width
    || announced.h !== header.height
    || announced.bytes !== bytes.length
  )) {
    throw new MediaError('MISMATCH');
  }
  return header;
}

export async function sealMedia(keyBytes, { mime, bytes }, rand = randomBelow) {
  const key = await importMediaKey(keyBytes, 'encrypt');
  const type = MIME_TYPE_BYTE[mime];
  if (!type) throw new MediaError('FORMAT');
  asBytes(bytes);
  if (bytes.length < 1 || bytes.length > MEDIA_BLOB_MAX_BYTES) throw new MediaError('TOO_LARGE');
  const plaintext = new Uint8Array(paddedLength(HEADER_BYTES + bytes.length + 1, rand));
  plaintext[0] = type;
  new DataView(plaintext.buffer).setUint32(1, bytes.length, false);
  plaintext.set(bytes, HEADER_BYTES);
  plaintext[HEADER_BYTES + bytes.length] = PAD_MARKER;
  return sealBytes(key, plaintext, utf8Bytes(MEDIA_AAD));
}

export async function openMedia(keyBytes, wire) {
  const key = await importMediaKey(keyBytes, 'decrypt');
  asBytes(wire);
  if (wire.length > MEDIA_SEALED_MAX_BYTES) throw new MediaError('TOO_LARGE');
  let plaintext;
  try {
    plaintext = await openBytes(key, wire, utf8Bytes(MEDIA_AAD));
  } catch {
    throw new MediaError('SEALED_INVALID');
  }
  const mime = Object.keys(MIME_TYPE_BYTE).find((key) => MIME_TYPE_BYTE[key] === plaintext[0]);
  const length = plaintext.length >= HEADER_BYTES ? readU32(plaintext, 1) : 0;
  const markerAt = HEADER_BYTES + length;
  if (!mime || length < 1 || length > MEDIA_BLOB_MAX_BYTES || markerAt >= plaintext.length
    || plaintext[markerAt] !== PAD_MARKER || plaintext.subarray(markerAt + 1).some((b) => b !== 0)) {
    throw new MediaError('SEALED_INVALID');
  }
  return { mime, bytes: plaintext.slice(HEADER_BYTES, markerAt) };
}

function validPieceData(data, i, n) {
  if (!(data instanceof Uint8Array) || data.length < 1 || data.length > MEDIA_TEXT_LARGEST_PIECE_BYTES) return false;
  return i === n - 1 || PIECE_SIZES.has(data.length);
}

function checkPieceBytes(pieceBytes) {
  if (!PIECE_SIZES.has(pieceBytes)) throw new MediaError('NOT_CONFIGURED');
  return pieceBytes;
}

const FRAMES = {
  announce: {
    t: 'a',
    keys: ['t', 'id', 'mime', 'bytes', 'w', 'h', 'k'],
    valid: (f) => isId(f.id) && MEDIA_MIME_TYPES.includes(f.mime)
      && isIntIn(f.bytes, 1, MEDIA_BLOB_MAX_BYTES) && fitsPixelCap(f.w, f.h) && isMediaKey(f.k),
  },
  fetch: {
    t: 'g',
    keys: ['t', 'id'],
    valid: (f) => isId(f.id),
  },
  piece: {
    t: 'p',
    keys: ['t', 'id', 'i', 'n', 'data'],
    valid: (f) => isId(f.id) && isIntIn(f.n, 1, MEDIA_TEXT_MAX_PIECES) && isIntIn(f.i, 0, f.n - 1)
      && validPieceData(f.data, f.i, f.n),
  },
  export: {
    t: 'x',
    keys: ['t', 'id'],
    valid: (f) => isId(f.id),
  },
  request: {
    t: 'q',
    keys: ['t', 'id'],
    valid: (f) => isId(f.id),
  },
};

const BYTE_FIELDS = ['data', 'k'];
const KIND_BY_TAG = new Map(Object.entries(FRAMES).map(([kind, spec]) => [spec.t, kind]));

function encodeFrame(kind, fields) {
  const spec = FRAMES[kind];
  const frame = { ...fields, t: spec.t };
  if (!isPlainObject(fields) || !spec.valid(frame)) throw new MediaError('FRAME_INVALID');
  const wire = Object.fromEntries(spec.keys.map((key) => [key, BYTE_FIELDS.includes(key) ? toBase64(frame[key]) : frame[key]]));
  return MEDIA_FRAME_PREFIX + JSON.stringify(wire);
}

function parseFrame(text) {
  if (utf8Bytes(text).length > MAX_MESSAGE_BYTES) throw new MediaError('FRAME_INVALID');
  let raw;
  try {
    raw = JSON.parse(text.slice(MEDIA_FRAME_PREFIX.length));
  } catch {
    throw new MediaError('FRAME_INVALID');
  }
  if (!isPlainObject(raw)) throw new MediaError('FRAME_INVALID');
  const kind = KIND_BY_TAG.get(raw.t);
  if (!kind) throw new MediaError('FRAME_INVALID');
  const spec = FRAMES[kind];
  const keys = Object.keys(raw);
  if (keys.length !== spec.keys.length || !keys.every((key) => spec.keys.includes(key))) {
    throw new MediaError('FRAME_INVALID');
  }
  const frame = { ...raw };
  for (const field of BYTE_FIELDS.filter((name) => spec.keys.includes(name))) {
    if (typeof raw[field] !== 'string' || !BASE64_PATTERN.test(raw[field])) throw new MediaError('FRAME_INVALID');
    frame[field] = fromBase64(raw[field]);
    if (toBase64(frame[field]) !== raw[field]) throw new MediaError('FRAME_INVALID');
  }
  if (!spec.valid(frame)) throw new MediaError('FRAME_INVALID');
  delete frame.t;
  return { kind, frame };
}

const isFrameText = (text) => typeof text === 'string' && text.startsWith(`${MEDIA_FRAME_PREFIX}{`);

function decodeFrame(kind, text) {
  if (!isFrameText(text)) throw new MediaError('FRAME_INVALID');
  const parsed = parseFrame(text);
  if (parsed.kind !== kind) throw new MediaError('FRAME_INVALID');
  return parsed.frame;
}

export function mediaFrameKind(text) {
  return isFrameText(text) ? parseFrame(text).kind : null;
}

export const encodeAnnounce = (fields) => encodeFrame('announce', fields);
export const decodeAnnounce = (text) => decodeFrame('announce', text);
export const encodeFetch = (fields) => encodeFrame('fetch', fields);
export const decodeFetch = (text) => decodeFrame('fetch', text);
export const encodePiece = (fields) => encodeFrame('piece', fields);
export const decodePiece = (text) => decodeFrame('piece', text);
export const encodeExport = (fields) => encodeFrame('export', fields);
export const decodeExport = (text) => decodeFrame('export', text);
export const encodeExportRequest = (fields) => encodeFrame('request', fields);
export const decodeExportRequest = (text) => decodeFrame('request', text);

export function splitIntoPieces(bytes, maxBytes = MEDIA_TEXT_LARGEST_BYTES, pieceBytes = MEDIA_TEXT_PIECE_BYTES) {
  checkPieceBytes(pieceBytes);
  asBytes(bytes);
  if (bytes.length < 1 || bytes.length > maxBytes) throw new MediaError('TOO_LARGE');
  const count = Math.ceil(bytes.length / pieceBytes);
  return Array.from({ length: count }, (_, i) => bytes.slice(i * pieceBytes, (i + 1) * pieceBytes));
}

export function createPieceCollector({
  now = Date.now, timeoutMs = MEDIA_PIECE_TIMEOUT_MS, maxPending = MEDIA_MAX_PENDING_PER_PEER, maxBytes,
  pieceBytes = MEDIA_TEXT_PIECE_BYTES,
} = {}) {
  if (!isIntIn(maxBytes, 1, MEDIA_TEXT_LARGEST_BYTES)) throw new MediaError('NOT_CONFIGURED');
  checkPieceBytes(pieceBytes);
  const pending = new Map();

  const keyOf = (peer, id) => `${peer}\n${id}`;

  function expire() {
    const at = now();
    const dropped = [];
    for (const [key, set] of pending) {
      if (at - set.lastAt > timeoutMs) {
        pending.delete(key);
        dropped.push({ peer: set.peer, id: set.id });
      }
    }
    return dropped;
  }

  function announce(peer, frame) {
    expire();
    if (frame.bytes > maxBytes) return { accepted: false, dropped: null };
    const key = keyOf(peer, frame.id);
    if (pending.has(key)) return { accepted: false, dropped: null };
    let dropped = null;
    const mine = [...pending.values()].filter((set) => set.peer === peer);
    if (mine.length >= maxPending) {
      const oldest = mine.reduce((a, b) => (b.lastAt < a.lastAt ? b : a));
      pending.delete(keyOf(peer, oldest.id));
      dropped = oldest.id;
    }
    pending.set(key, {
      peer, id: frame.id, announce: { ...frame }, total: Math.ceil(frame.bytes / pieceBytes), pieces: new Map(), lastAt: now(), complete: null,
    });
    return { accepted: true, dropped };
  }

  function add(peer, frame) {
    expire();
    const key = keyOf(peer, frame.id);
    const set = pending.get(key);
    if (!set) return { status: 'unknown', received: 0, total: 0 };
    const invalid = () => {
      pending.delete(key);
      return { status: 'invalid', received: 0, total: set.total };
    };
    if (set.complete || set.pieces.has(frame.i)) return { status: 'duplicate', received: set.pieces.size, total: set.total };
    if (frame.n !== set.total || frame.i >= set.total) return invalid();
    const isLast = frame.i === set.total - 1;
    if (isLast ? frame.data.length > pieceBytes : frame.data.length !== pieceBytes) return invalid();
    set.pieces.set(frame.i, frame.data);
    set.lastAt = now();
    if (set.pieces.size < set.total) return { status: 'partial', received: set.pieces.size, total: set.total };
    const bytes = new Uint8Array(set.announce.bytes);
    let at = 0;
    for (let i = 0; i < set.total; i += 1) {
      const piece = set.pieces.get(i);
      if (at + piece.length > bytes.length) return invalid();
      bytes.set(piece, at);
      at += piece.length;
    }
    try {
      if (at !== bytes.length) throw new MediaError('MISMATCH');
      readImageHeader(bytes, set.announce);
    } catch {
      return invalid();
    }
    set.complete = bytes;
    return { status: 'complete', received: set.total, total: set.total };
  }

  function take(peer, id) {
    expire();
    const key = keyOf(peer, id);
    const set = pending.get(key);
    if (!set?.complete) return null;
    pending.delete(key);
    return { mime: set.announce.mime, bytes: set.complete, announce: set.announce };
  }

  function drop(peer) {
    for (const [key, set] of pending) if (set.peer === peer) pending.delete(key);
  }

  return { announce, add, take, drop, expire, clear: () => pending.clear() };
}
