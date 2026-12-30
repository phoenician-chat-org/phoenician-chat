import crypto from 'node:crypto';
import { blake2b512 } from '../../lib/phoenician-core/js/lib/blake2b.js';

const UNTRUSTED_PREFIX = 'untrusted comment: ';
const TRUSTED_PREFIX = 'trusted comment: ';
const KEY_ALGORITHM = 'Ed';
const PREHASHED_ALGORITHM = 'ED';
const KEY_ID_BYTES = 8;
const PUBLIC_KEY_BYTES = 2 + KEY_ID_BYTES + 32;
const SIGNATURE_BYTES = 2 + KEY_ID_BYTES + 64;
const GLOBAL_SIGNATURE_BYTES = 64;

function refuse(what) {
  throw new Error(`minisign: ${what}`);
}

function strictBase64(text, length, what) {
  const bytes = Buffer.from(text, 'base64');
  if (bytes.length !== length || bytes.toString('base64') !== text) refuse(`bad ${what}`);
  return bytes;
}

function linesOf(text) {
  if (typeof text !== 'string') refuse('not text');
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

export function parsePublicKey(text) {
  const lines = linesOf(text);
  const keyLine = lines.length === 2 && lines[0].startsWith(UNTRUSTED_PREFIX) ? lines[1]
    : lines.length === 1 ? lines[0] : refuse('not a public key file');
  const bytes = strictBase64(keyLine, PUBLIC_KEY_BYTES, 'public key');
  if (bytes.subarray(0, 2).toString('latin1') !== KEY_ALGORITHM) refuse('unknown key algorithm');
  return Object.freeze({ keyId: bytes.subarray(2, 2 + KEY_ID_BYTES), key: bytes.subarray(2 + KEY_ID_BYTES) });
}

function ed25519Key(raw) {
  return crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: raw.toString('base64url') }, format: 'jwk' });
}

export function verifyMinisign(message, sigText, publicKey) {
  const { keyId, key } = typeof publicKey === 'string' ? parsePublicKey(publicKey) : publicKey;
  const lines = linesOf(sigText);
  if (lines.length !== 4 || !lines[0].startsWith(UNTRUSTED_PREFIX) || !lines[2].startsWith(TRUSTED_PREFIX)) refuse('not a signature file');
  const signature = strictBase64(lines[1], SIGNATURE_BYTES, 'signature');
  if (signature.subarray(0, 2).toString('latin1') !== PREHASHED_ALGORITHM) refuse('not a prehashed signature');
  if (!signature.subarray(2, 2 + KEY_ID_BYTES).equals(keyId)) refuse('signed with another key');
  const trustedComment = lines[2].slice(TRUSTED_PREFIX.length);
  const globalSignature = strictBase64(lines[3], GLOBAL_SIGNATURE_BYTES, 'global signature');
  const verifier = ed25519Key(key);
  const signatureBytes = signature.subarray(2 + KEY_ID_BYTES);
  const digest = blake2b512(message);
  if (!crypto.verify(null, digest, verifier, signatureBytes)) refuse('signature does not verify');
  const covered = Buffer.concat([signatureBytes, Buffer.from(trustedComment, 'utf8')]);
  if (!crypto.verify(null, covered, verifier, globalSignature)) refuse('trusted comment does not verify');
  return Object.freeze({ trustedComment });
}
