import { sha256Bytes } from './crypto.js';
import { randomBelow } from './envelope.js';
import { toHex, fromHex } from './bytes.js';

export const PHOENICIAN = [
  '𐤀', '𐤁', '𐤂', '𐤃', '𐤄', '𐤅', '𐤆', '𐤇', '𐤈', '𐤉', '𐤊',
  '𐤋', '𐤌', '𐤍', '𐤎', '𐤏', '𐤐', '𐤑', '𐤒', '𐤓', '𐤔', '𐤕',
];

const PHOENICIAN_INDEX = new Map(PHOENICIAN.map((ch, i) => [ch, i]));

export const SEPARATORS = {
  GLYPH: '\u{1091F}',
  SPACE: ' ',
  NONE: '',
};

export function addNaturalSpacing(phoenicianText, separator = SEPARATORS.GLYPH) {
  if (!separator) return phoenicianText;

  const chars = [...phoenicianText];
  let out = '';
  let i = 0;
  while (i < chars.length) {
    const wordLen = 2 + Math.floor(Math.random() * 3);
    out += chars.slice(i, i + wordLen).join('');
    i += wordLen;
    if (i < chars.length) out += separator;
  }
  return out;
}

function filterPhoenicianChars(text) {
  return [...text].filter((ch) => PHOENICIAN_INDEX.has(ch));
}

export function countPhoenicianGlyphs(text) {
  return filterPhoenicianChars(text).length;
}

const BASE = 22n;
// 22^11 < 2^53: with more digits a chunk is not exact in a Number
const CHUNK_DIGITS = 11;

function bitLength(v) {
  return v.toString(2).length;
}

export function glyphCountForBytes(n) {
  if (!Number.isInteger(n) || n < 1) throw new RangeError(`glyphCountForBytes: n must be a positive integer, got ${n}`);
  const target = 1n << BigInt(8 * n);
  // log_22(256) is about 1.7939, so 1.79n is a safe lower bound to count up from.
  let k = Math.floor((n * 179) / 100);
  let power = BASE ** BigInt(k);
  while (power < target) {
    power *= BASE;
    k += 1;
  }
  return k;
}

export function byteCountForGlyphs(k) {
  if (!Number.isInteger(k) || k < 1) return 0;
  return Math.floor((bitLength(BASE ** BigInt(k)) - 1) / 8);
}

function bytesToBigInt(bytes) {
  return BigInt('0x' + toHex(bytes));
}

function bigIntToBytes(v, n) {
  return fromHex(v.toString(16).padStart(n * 2, '0'));
}

export function encodeGlyphs(bytes, rand = randomBelow) {
  const n = bytes.length;
  if (n === 0) throw new Error('Nothing to encode.');
  const k = glyphCountForBytes(n);
  const span = 1n << BigInt(8 * n);
  const multiples = (BASE ** BigInt(k)) / span;
  let v = bytesToBigInt(bytes) + BigInt(rand(Number(multiples))) * span;

  const digits = new Array(k);
  let i = k;
  while (i > 0) {
    const take = Math.min(CHUNK_DIGITS, i);
    const divisor = BASE ** BigInt(take);
    let r = Number(v % divisor);
    v /= divisor;
    for (let j = 0; j < take; j += 1) {
      digits[--i] = PHOENICIAN[r % 22];
      r = Math.floor(r / 22);
    }
  }
  return digits.join('');
}

export function decodeGlyphs(text) {
  const chars = filterPhoenicianChars(text);
  if (chars.length === 0) {
    throw new Error('No Phoenician glyphs found in input.');
  }

  const k = chars.length;
  const n = byteCountForGlyphs(k);
  if (n < 1 || glyphCountForBytes(n) !== k) {
    throw new Error(`Malformed Phoenician ciphertext (${k} glyphs is not a valid message length - check you copied the entire block).`);
  }

  let v = 0n;
  for (let i = 0; i < k; i += CHUNK_DIGITS) {
    const take = Math.min(CHUNK_DIGITS, k - i);
    let chunk = 0;
    for (let j = i; j < i + take; j += 1) chunk = chunk * 22 + PHOENICIAN_INDEX.get(chars[j]);
    v = v * (BASE ** BigInt(take)) + BigInt(chunk);
  }
  return bigIntToBytes(v % (1n << BigInt(8 * n)), n);
}

export async function derivePseudonym(publicKeyJwk) {
  const bytes = (await sha256Bytes(publicKeyJwk.x + publicKeyJwk.y)).slice(0, 5);
  return Array.from(bytes, (b) => PHOENICIAN[b % 22]).join('');
}
