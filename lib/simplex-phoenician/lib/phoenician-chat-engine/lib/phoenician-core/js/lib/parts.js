import { PHOENICIAN, SEPARATORS, glyphCountForBytes } from './phoenician.js';
import { bucketLength, paddingStep, PAYLOAD_HEADER_BYTES, MAX_MESSAGE_BYTES } from './envelope.js';
import { MESSAGE_OVERHEAD_BYTES, sha256Bytes } from './crypto.js';
import { fromBase45, toHex } from './bytes.js';
import { encodeQrText, QR_RECORD_PREFIX, OFFER_RECORD_BYTES, CIPHERTEXT_RECORD_BYTES } from './keyExchange.js';
import { MAX_WIRE_BYTES } from './envelope.js';
import { CHUNK_MARK } from './wire-text.js';

const MAX_BUCKET = bucketLength(PAYLOAD_HEADER_BYTES + MAX_MESSAGE_BYTES + 1);
export const MAX_MESSAGE_GLYPHS = glyphCountForBytes(MESSAGE_OVERHEAD_BYTES + MAX_BUCKET + paddingStep(MAX_BUCKET) - 1);

export const PART_PREFIX = 'PH4P:';
export const MAX_PARTS = 9;
export const DEFAULT_PART_TIMEOUT_MS = 10 * 60_000;
export const DEFAULT_MAX_PART_SETS = 16;

const ID_HEX_CHARS = 6;
const PART_HEADER_CHARS = PART_PREFIX.length + ID_HEX_CHARS + 5;
const MAX_RECORD_TEXT = Math.ceil(Math.max(OFFER_RECORD_BYTES, CIPHERTEXT_RECORD_BYTES) / 2) * 3;
const PART_PATTERN = /^PH4P:([0-9a-f]{6})\.([1-9])\.([1-9]):([0-9A-Z $%*+\-./:]+)$/;

const GLYPHS = new Set(PHOENICIAN);
const MARK = SEPARATORS.GLYPH;

async function recordId(record) {
  return toHex((await sha256Bytes(record)).slice(0, ID_HEX_CHARS / 2));
}

export async function splitHandshakeRecord(record, maxChars) {
  const whole = encodeQrText(record);
  if (whole.length <= maxChars) return [whole];

  const text = whole.slice(QR_RECORD_PREFIX.length);
  const bodyMax = maxChars - PART_HEADER_CHARS;
  if (bodyMax < 2) throw Object.assign(new RangeError('splitHandshakeRecord: maxChars too small'), { code: 'PART_SIZE_TOO_SMALL' });

  const bodies = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(start + bodyMax, text.length);
    while (end < text.length && text[end - 1] === ' ') end -= 1;
    bodies.push(text.slice(start, end));
    start = end;
  }
  if (bodies.length > MAX_PARTS) {
    throw Object.assign(new RangeError(`splitHandshakeRecord: needs ${bodies.length} parts, more than ${MAX_PARTS}`), { code: 'TOO_MANY_PARTS' });
  }

  const id = await recordId(record);
  return bodies.map((body, i) => `${PART_PREFIX}${id}.${i + 1}.${bodies.length}:${body}`);
}

function parsePart(text) {
  const match = PART_PATTERN.exec(String(text ?? '').trim());
  if (!match) return null;
  const [, id, i, n, body] = match;
  const index = Number(i);
  const count = Number(n);
  if (index > count || body.length > MAX_RECORD_TEXT) return null;
  return { id, index, count, body };
}

export function isHandshakePart(text) {
  return parsePart(text) !== null;
}

export function createPartJoiner({
  now = Date.now, timeoutMs = DEFAULT_PART_TIMEOUT_MS, maxSets = DEFAULT_MAX_PART_SETS,
} = {}) {
  const sets = new Map();

  function expire(at) {
    let dropped = false;
    for (const [key, set] of sets) {
      if (at - set.lastAt > timeoutMs) {
        sets.delete(key);
        if (!set.refused) dropped = true;
      }
    }
    return dropped;
  }

  function evictOldest() {
    let oldest = null;
    for (const [key, set] of sets) {
      if (!oldest || set.lastAt < sets.get(oldest).lastAt) oldest = key;
    }
    const { refused } = sets.get(oldest);
    sets.delete(oldest);
    return !refused;
  }

  async function joinedText(id, set) {
    const text = Array.from({ length: set.count }, (_, i) => set.bodies.get(i + 1)).join('');
    if (text.length > MAX_RECORD_TEXT) return null;
    let record;
    try {
      record = fromBase45(text);
    } catch {
      return null;
    }
    return (await recordId(record)) === id ? QR_RECORD_PREFIX + text : null;
  }

  async function add(text) {
    const part = parsePart(text);
    if (!part) return { text: null, have: 0, need: 0, dropped: false };

    const at = now();
    let dropped = expire(at);
    const key = `${part.id}.${part.count}`;
    let set = sets.get(key);
    if (!set) {
      if (sets.size >= maxSets && evictOldest()) dropped = true;
      set = { count: part.count, bodies: new Map(), lastAt: at, delivered: false, refused: false };
      sets.set(key, set);
    }

    set.bodies.set(part.index, part.body);
    set.lastAt = at;
    if (set.bodies.size < set.count) return { text: null, have: set.bodies.size, need: set.count, dropped };

    const joined = await joinedText(part.id, set);
    if (joined === null) {
      const alreadyReported = set.refused;
      set.refused = true;
      return { text: null, have: set.count, need: set.count, dropped: dropped || !alreadyReported };
    }

    const alreadyDelivered = set.delivered;
    set.delivered = true;
    if (sets.get(key) === set) sets.delete(key);
    return { text: alreadyDelivered ? null : joined, have: set.count, need: set.count, dropped };
  }

  return { add, get pending() { return sets.size; } };
}

export function splitGlyphRun(glyphText, maxChars) {
  if (maxChars < 3) throw new RangeError('splitGlyphRun: maxChars too small');
  const glyphs = [...glyphText];
  if (glyphs.length === 0) throw new Error('splitGlyphRun: nothing to send');
  if (!glyphs.every((g) => GLYPHS.has(g))) throw new Error('splitGlyphRun: input must be bare Phoenician glyphs');
  if (glyphs.length <= maxChars) return [glyphs.join('')];

  const chunkGlyphs = maxChars - 2;
  const chunks = [];
  for (let i = 0; i < glyphs.length; i += chunkGlyphs) {
    const body = glyphs.slice(i, i + chunkGlyphs).join('');
    const first = i === 0;
    const last = i + chunkGlyphs >= glyphs.length;
    chunks.push((first ? '' : MARK) + body + (last ? '' : MARK));
  }
  return chunks;
}

function parseChunk(text) {
  const chars = [...String(text ?? '').trim()];
  const continues = chars[0] === MARK;
  const more = chars.length > 1 && chars[chars.length - 1] === MARK;
  const body = chars.slice(continues ? 1 : 0, more ? -1 : chars.length);
  if (body.length === 0 || !body.every((g) => GLYPHS.has(g))) return null;
  return { continues, more, body: body.join(''), length: body.length };
}

export function createGlyphJoiner({
  now = Date.now, timeoutMs = DEFAULT_PART_TIMEOUT_MS, maxGlyphs = MAX_MESSAGE_GLYPHS,
} = {}) {
  let parts = null;
  let count = 0;
  let lastAt = 0;

  function reset() {
    parts = null;
    count = 0;
  }

  function add(text) {
    const chunk = parseChunk(text);
    if (!chunk) return { status: 'invalid', dropped: false };

    const at = now();
    let dropped = false;
    if (parts && at - lastAt > timeoutMs) {
      reset();
      dropped = true;
    }

    if (chunk.continues) {
      if (!parts) return { status: 'orphan', dropped };
    } else {
      if (parts) dropped = true;
      parts = [];
      count = 0;
    }

    parts.push(chunk.body);
    count += chunk.length;
    lastAt = at;

    if (count > maxGlyphs) {
      reset();
      return { status: 'oversize', dropped };
    }
    if (chunk.more) return { status: 'partial', dropped };

    const glyphs = parts.join('');
    reset();
    return { status: 'complete', glyphs, dropped };
  }

  return { add, reset, get pending() { return parts !== null; } };
}

const TEXT_UNITS = new Set(['bytes', 'graphemes']);
const MARK_COST = 1;

function isTextSymbol(symbol) {
  return symbol !== CHUNK_MARK && symbol.trim() === symbol;
}

function symbolCost(codec, unit) {
  if (!TEXT_UNITS.has(unit)) throw new RangeError('splitTextRun: unit must be bytes or graphemes');
  return unit === 'bytes' ? codec.charBytes : 1;
}

export function splitTextRun(text, { codec, limit, unit }) {
  const cost = symbolCost(codec, unit);
  const perPiece = Math.floor((limit - 2 * MARK_COST) / cost);
  if (!(perPiece >= 1)) throw new RangeError('splitTextRun: limit too small');
  const symbols = [...String(text ?? '')];
  if (symbols.length === 0) throw new Error('splitTextRun: nothing to send');
  if (symbols.length > codec.charsForBytes(MAX_WIRE_BYTES)) throw new Error('splitTextRun: text longer than any wire');
  if (!symbols.every(isTextSymbol)) throw new Error('splitTextRun: input must be bare codec text');
  if (symbols.length * cost <= limit) return [symbols.join('')];

  const pieces = [];
  for (let i = 0; i < symbols.length; i += perPiece) {
    const first = i === 0;
    const last = i + perPiece >= symbols.length;
    pieces.push((first ? '' : CHUNK_MARK) + symbols.slice(i, i + perPiece).join('') + (last ? '' : CHUNK_MARK));
  }
  return pieces;
}

function parseTextPiece(text, maxSymbols) {
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (trimmed.length > 2 * (maxSymbols + 2 * MARK_COST)) return { tooLong: true };
  const symbols = [...trimmed];
  const continues = symbols[0] === CHUNK_MARK;
  const more = symbols.length > 1 && symbols[symbols.length - 1] === CHUNK_MARK;
  const body = symbols.slice(continues ? 1 : 0, more ? -1 : symbols.length);
  if (body.length === 0 || !body.every(isTextSymbol)) return null;
  if (body.length > maxSymbols) return { tooLong: true };
  return { continues, more, body: body.join(''), length: body.length };
}

export function createTextJoiner({ codec, now = Date.now, timeoutMs = DEFAULT_PART_TIMEOUT_MS } = {}) {
  const maxSymbols = codec.charsForBytes(MAX_WIRE_BYTES);
  let parts = null;
  let count = 0;
  let lastAt = 0;

  function reset() {
    parts = null;
    count = 0;
  }

  function add(text) {
    const piece = parseTextPiece(text, maxSymbols);
    if (!piece) return { status: 'invalid', dropped: false };

    const at = now();
    let dropped = false;
    if (parts && at - lastAt > timeoutMs) {
      reset();
      dropped = true;
    }

    if (piece.tooLong) {
      reset();
      return { status: 'oversize', dropped };
    }
    if (piece.continues) {
      if (!parts) return { status: 'orphan', dropped };
    } else {
      if (parts) dropped = true;
      parts = [];
      count = 0;
    }

    parts.push(piece.body);
    count += piece.length;
    lastAt = at;

    if (count > maxSymbols) {
      reset();
      return { status: 'oversize', dropped };
    }
    if (piece.more) return { status: 'partial', dropped };

    const joined = parts.join('');
    reset();
    return { status: 'complete', text: joined, dropped };
  }

  return { add, reset, get pending() { return parts !== null; } };
}
