import { toBase64, fromBase64 } from './bytes.js';
import { MAX_WIRE_BYTES } from './envelope.js';

export const CHUNK_MARK = '=';

export const COMPACT15_RANGES = Object.freeze([
  Object.freeze([0x3400, 0x4DBF]),
  Object.freeze([0x4E00, 0x9FA5]),
  Object.freeze([0xAC00, 0xC099]),
]);

const BASE64_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const BASE64_TEXT = /^[A-Za-z0-9+/]+$/;

function refuse(name) {
  return new Error(`Not canonical ${name} wire text.`);
}

function byteCountForChars(chars, bitsPerChar) {
  return Math.floor((chars * bitsPerChar) / 8);
}

function charCountForBytes(bytes, bitsPerChar) {
  return Math.ceil((bytes * 8) / bitsPerChar);
}

function checkedByteCount(text, name, bitsPerChar) {
  if (typeof text !== 'string') throw refuse(name);
  if (text.length > charCountForBytes(MAX_WIRE_BYTES, bitsPerChar)) throw refuse(name);
  const bytes = byteCountForChars(text.length, bitsPerChar);
  if (bytes < 1 || charCountForBytes(bytes, bitsPerChar) !== text.length) throw refuse(name);
  return bytes;
}

function encodeCompact64(bytes) {
  return toBase64(bytes).replace(/=+$/, '');
}

function decodeCompact64(text) {
  const bytes = checkedByteCount(text, 'base64', 6);
  if (!BASE64_TEXT.test(text)) throw refuse('base64');
  const unusedBits = text.length * 6 - bytes * 8;
  const lastValue = BASE64_ALPHABET.indexOf(text[text.length - 1]);
  if ((lastValue & ((1 << unusedBits) - 1)) !== 0) throw refuse('base64');
  return fromBase64(text + '='.repeat((4 - (text.length % 4)) % 4));
}

export const COMPACT64 = Object.freeze({
  name: 'base64',
  charBytes: 1,
  encode: encodeCompact64,
  decode: decodeCompact64,
  charsForBytes: (n) => charCountForBytes(n, 6),
});

const COMPACT15_SYMBOLS = (() => {
  const symbols = [];
  for (const [first, last] of COMPACT15_RANGES) {
    for (let codePoint = first; codePoint <= last; codePoint += 1) symbols.push(String.fromCharCode(codePoint));
  }
  return symbols;
})();

function compact15Value(codeUnit) {
  let offset = 0;
  for (const [first, last] of COMPACT15_RANGES) {
    if (codeUnit >= first && codeUnit <= last) return offset + codeUnit - first;
    offset += last - first + 1;
  }
  return -1;
}

function compact15CharsForBytes(bytes) {
  return Math.ceil((bytes * 8 + 1) / 15);
}

function encodeCompact15(bytes) {
  const symbols = [];
  let bits = 0;
  let bitCount = 0;
  for (const byte of bytes) {
    bits = (bits << 8) | byte;
    bitCount += 8;
    if (bitCount >= 15) {
      bitCount -= 15;
      symbols.push(COMPACT15_SYMBOLS[bits >>> bitCount]);
      bits &= (1 << bitCount) - 1;
    }
  }
  bits = (bits << 1) | 1;
  bitCount += 1;
  symbols.push(COMPACT15_SYMBOLS[bits << (15 - bitCount)]);
  return symbols.join('');
}

function compact15Bytes(text) {
  if (typeof text !== 'string' || text.length < 1 || text.length > compact15CharsForBytes(MAX_WIRE_BYTES)) throw refuse('15-bit');
  const out = new Uint8Array(byteCountForChars(text.length, 15));
  let bits = 0;
  let bitCount = 0;
  let written = 0;
  for (let i = 0; i < text.length; i += 1) {
    const value = compact15Value(text.charCodeAt(i));
    if (value < 0) throw refuse('15-bit');
    bits = (bits << 15) | value;
    bitCount += 15;
    while (bitCount >= 8) {
      bitCount -= 8;
      out[written] = bits >>> bitCount;
      written += 1;
      bits &= (1 << bitCount) - 1;
    }
  }
  return { out, leftover: bits, leftoverBits: bitCount };
}

function decodeCompact15(text) {
  const { out, leftover, leftoverBits } = compact15Bytes(text);
  let length;
  if (leftoverBits > 0 && leftover !== 0) {
    if (leftover !== 1 << (leftoverBits - 1)) throw refuse('15-bit');
    length = out.length;
  } else {
    if (out.length < 1 || out[out.length - 1] !== 0x80) throw refuse('15-bit');
    length = out.length - 1;
  }
  if (length < 1 || length > MAX_WIRE_BYTES) throw refuse('15-bit');
  return out.slice(0, length);
}

export const COMPACT15 = Object.freeze({
  name: '15-bit',
  charBytes: 3,
  encode: encodeCompact15,
  decode: decodeCompact15,
  charsForBytes: compact15CharsForBytes,
});
