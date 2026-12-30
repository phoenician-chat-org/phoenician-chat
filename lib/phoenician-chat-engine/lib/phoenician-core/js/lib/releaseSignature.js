import { sha256, slh_dsa_sha2_128s } from './vendor/noblesig.js';
import { utf8Bytes, toHex, toBase64, fromBase64, concatBytes, equalBytes } from './bytes.js';

export const RELEASE_SIGNATURE_CONTEXT = 'phoenician release signature v1';
export const RELEASE_SIGNATURE_ALGORITHM = 'slh-dsa-sha2-128s';
export const RELEASE_SIGNATURE_SUFFIX = '.slhsig';

const PUBLIC_KEY_BYTES = 32;
const SIGNATURE_BYTES = 7856;
const KEY_ID_BYTES = 8;
const MAX_RELEASE_KEYS = 2;
const KEY_ID_PATTERN = /^[0-9a-f]{16}$/;
const BASE64_PATTERN = /^[A-Za-z0-9+/]*={0,2}$/;
const LINE_FEED = '\n';

const base64Length = (byteCount) => Math.ceil(byteCount / 3) * 4;
const SIGNATURE_FILE_CHARS = RELEASE_SIGNATURE_ALGORITHM.length + 1 + 2 * KEY_ID_BYTES + 1
  + base64Length(SIGNATURE_BYTES) + 1;

function refuse(reason) {
  throw new Error(`release signature: ${reason}`);
}

function requireBytes(value, name, length) {
  if (!(value instanceof Uint8Array)) throw new TypeError(`${name} must be bytes`);
  if (length !== undefined && value.length !== length) refuse(`${name} must be ${length} bytes`);
  return value;
}

function canonicalBase64(text, byteCount, name) {
  if (text.length !== base64Length(byteCount) || !BASE64_PATTERN.test(text)) refuse(`${name} is not base64 of ${byteCount} bytes`);
  const bytes = fromBase64(text);
  if (bytes.length !== byteCount || toBase64(bytes) !== text) refuse(`${name} is not canonical base64 of ${byteCount} bytes`);
  return bytes;
}

function terminatedLines(text, name) {
  if (typeof text !== 'string') throw new TypeError(`${name} must be text`);
  const lines = text.split(LINE_FEED);
  if (lines.pop() !== '') refuse(`${name} does not end with a line feed`);
  return lines;
}

function algorithmFields(line, fieldCount, name) {
  const fields = line.split(' ');
  if (fields.length !== fieldCount || fields[0] !== RELEASE_SIGNATURE_ALGORITHM) refuse(`${name} has an unknown line`);
  if (!KEY_ID_PATTERN.test(fields[1])) refuse(`${name} has a malformed key id`);
  return fields;
}

function asciiText(bytes) {
  requireBytes(bytes, 'signature file', SIGNATURE_FILE_CHARS);
  let text = '';
  for (const byte of bytes) {
    if (byte > 0x7f) refuse('signature file is not ASCII');
    text += String.fromCharCode(byte);
  }
  return text;
}

export function releaseSignatureMessage(file, minisig) {
  requireBytes(file, 'file');
  requireBytes(minisig, 'minisig');
  return concatBytes(
    utf8Bytes(`${RELEASE_SIGNATURE_CONTEXT}${LINE_FEED}${file.length}${LINE_FEED}`),
    file,
    utf8Bytes(`${minisig.length}${LINE_FEED}`),
    minisig,
  );
}

export function releaseKeyId(publicKey) {
  requireBytes(publicKey, 'public key', PUBLIC_KEY_BYTES);
  const digest = sha256(concatBytes(utf8Bytes(RELEASE_SIGNATURE_ALGORITHM), publicKey));
  return toHex(digest.subarray(0, KEY_ID_BYTES));
}

function requireKeyCount(count) {
  if (count < 1 || count > MAX_RELEASE_KEYS) refuse(`a key set holds one or ${MAX_RELEASE_KEYS} keys`);
}

export function parseReleaseKeys(text) {
  const lines = terminatedLines(text, 'key file');
  requireKeyCount(lines.length);
  const keys = [];
  for (const line of lines) {
    const [, keyId, encodedKey] = algorithmFields(line, 3, 'key file');
    const publicKey = canonicalBase64(encodedKey, PUBLIC_KEY_BYTES, 'public key');
    if (releaseKeyId(publicKey) !== keyId) refuse('a key id does not match its key');
    if (keys.some((key) => key.keyId === keyId)) refuse('a key is listed twice');
    keys.push({ keyId, publicKey });
  }
  return keys;
}

export function formatReleaseKeys(publicKeys) {
  if (!Array.isArray(publicKeys)) throw new TypeError('public keys must be an array');
  requireKeyCount(publicKeys.length);
  const lines = [];
  for (const [index, publicKey] of publicKeys.entries()) {
    const keyId = releaseKeyId(publicKey);
    if (publicKeys.slice(0, index).some((earlier) => equalBytes(earlier, publicKey))) refuse('a key is listed twice');
    lines.push(`${RELEASE_SIGNATURE_ALGORITHM} ${keyId} ${toBase64(publicKey)}${LINE_FEED}`);
  }
  return lines.join('');
}

export function parseReleaseSignature(text) {
  if (typeof text === 'string' && text.length !== SIGNATURE_FILE_CHARS) refuse('signature file has the wrong length');
  const lines = terminatedLines(text, 'signature file');
  if (lines.length !== 2) refuse('signature file must be two lines');
  const [, keyId] = algorithmFields(lines[0], 2, 'signature file');
  return { keyId, signature: canonicalBase64(lines[1], SIGNATURE_BYTES, 'signature') };
}

export function formatReleaseSignature(keyId, signature) {
  if (typeof keyId !== 'string' || !KEY_ID_PATTERN.test(keyId)) refuse('malformed key id');
  requireBytes(signature, 'signature', SIGNATURE_BYTES);
  return `${RELEASE_SIGNATURE_ALGORITHM} ${keyId}${LINE_FEED}${toBase64(signature)}${LINE_FEED}`;
}

function pinnedKey(keys, keyId) {
  if (!Array.isArray(keys)) throw new TypeError('keys must be an array');
  requireKeyCount(keys.length);
  for (const key of keys) {
    if (releaseKeyId(key.publicKey) !== key.keyId) refuse('a key id does not match its key');
  }
  return keys.find((key) => key.keyId === keyId) ?? null;
}

export function verifyReleaseSignature(input) {
  try {
    const { file, minisig, signature, keys } = input;
    const message = releaseSignatureMessage(file, minisig);
    const parsed = parseReleaseSignature(asciiText(signature));
    const key = pinnedKey(keys, parsed.keyId);
    if (!key) return false;
    return slh_dsa_sha2_128s.verify(parsed.signature, message, key.publicKey, {
      context: utf8Bytes(RELEASE_SIGNATURE_CONTEXT),
    }) === true;
  } catch {
    return false;
  }
}
