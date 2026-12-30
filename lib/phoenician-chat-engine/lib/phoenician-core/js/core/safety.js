import { sha256Bytes, rawFromPublicJwk, sha384Bytes, rawFromPublicJwkV6, KEM_KEY_HASH_BYTES_V6 } from '../lib/crypto.js';
import { encodeGlyphs } from '../lib/phoenician.js';
import { toHex, utf8Bytes, concatBytes } from '../lib/bytes.js';

export const SAFETY_NUMBER_LABEL = 'phoenician/safety/v2';
export const SAFETY_NUMBER_BYTES = 16;
export const SAFETY_NUMBER_DIGITS = 40;
export const SAFETY_NUMBER_GLYPHS = 29;

export const SAFETY_NUMBER_LABEL_V3 = 'phoenician/safety/v3';
export const SAFETY_NUMBER_BYTES_V3 = 24;
export const SAFETY_NUMBER_DIGITS_V3 = 60;
export const SAFETY_NUMBER_GLYPHS_V3 = 44;

function chunk(text, size, separator) {
  const chars = [...text];
  const groups = [];
  for (let i = 0; i < chars.length; i += size) groups.push(chars.slice(i, i + size).join(''));
  return groups.join(separator);
}

function compareBytes(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

export async function safetyNumber(mine, theirs) {
  const [first, second] = [mine, theirs]
    .map(({ publicKey, kemKeyHash }) => concatBytes(rawFromPublicJwk(publicKey), kemKeyHash))
    .sort(compareBytes);
  const digest = await sha256Bytes(concatBytes(utf8Bytes(SAFETY_NUMBER_LABEL), first, second));

  const fingerprint = digest.slice(0, SAFETY_NUMBER_BYTES);
  const digits = chunk(BigInt(`0x${toHex(fingerprint)}`).toString().padStart(SAFETY_NUMBER_DIGITS, '0'), 5, ' ');
  const glyphs = chunk(encodeGlyphs(fingerprint, () => 0), 3, ' ');
  return { digits, glyphs };
}

function partyBytesV3({ publicKey, kemKeyHash }) {
  if (!(kemKeyHash instanceof Uint8Array) || kemKeyHash.length !== KEM_KEY_HASH_BYTES_V6) {
    throw new Error('A v3 safety number needs a 48-byte SHA-384 KEM key hash.');
  }
  return concatBytes(rawFromPublicJwkV6(publicKey), kemKeyHash);
}

function twoByteGroups(bytes) {
  const groups = [];
  for (let i = 0; i < bytes.length; i += 2) groups.push(String((bytes[i] << 8) | bytes[i + 1]).padStart(5, '0'));
  return groups.join(' ');
}

export async function safetyNumberV3(mine, theirs) {
  const [first, second] = [partyBytesV3(mine), partyBytesV3(theirs)].sort(compareBytes);
  const digest = await sha384Bytes(concatBytes(utf8Bytes(SAFETY_NUMBER_LABEL_V3), first, second));

  const fingerprint = digest.slice(0, SAFETY_NUMBER_BYTES_V3);
  return { digits: twoByteGroups(fingerprint), glyphs: chunk(encodeGlyphs(fingerprint, () => 0), 3, ' ') };
}

export function isVerified(contact) {
  return !!contact.theirPublicKey && contact.verified === true;
}
