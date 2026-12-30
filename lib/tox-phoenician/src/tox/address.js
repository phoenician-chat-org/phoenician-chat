import { toHex, fromHex } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/bytes.js';

export const PUBLIC_KEY_BYTES = 32;
export const NOSPAM_BYTES = 4;
export const ADDRESS_BYTES = PUBLIC_KEY_BYTES + NOSPAM_BYTES + 2;

function checksum(bytes) {
  const sum = new Uint8Array(2);
  for (let i = 0; i < bytes.length; i += 1) sum[i % 2] ^= bytes[i];
  return sum;
}

export function makeToxAddress(publicKey, nospam) {
  const body = new Uint8Array(PUBLIC_KEY_BYTES + NOSPAM_BYTES);
  body.set(publicKey, 0);
  body.set(nospam, PUBLIC_KEY_BYTES);
  const out = new Uint8Array(ADDRESS_BYTES);
  out.set(body, 0);
  out.set(checksum(body), body.length);
  return toHex(out).toUpperCase();
}

export function parseToxAddress(text) {
  const hex = String(text ?? '').trim().replace(/^tox:/i, '').replace(/\s+/g, '');
  if (!new RegExp(`^[0-9a-fA-F]{${ADDRESS_BYTES * 2}}$`).test(hex)) {
    throw new Error(`A Tox ID is ${ADDRESS_BYTES * 2} hexadecimal characters.`);
  }
  const bytes = fromHex(hex);
  const expected = checksum(bytes.slice(0, PUBLIC_KEY_BYTES + NOSPAM_BYTES));
  if (bytes[ADDRESS_BYTES - 2] !== expected[0] || bytes[ADDRESS_BYTES - 1] !== expected[1]) {
    throw new Error('That Tox ID has a typo in it (checksum mismatch).');
  }
  return { address: hex.toUpperCase(), publicKey: hex.slice(0, PUBLIC_KEY_BYTES * 2).toUpperCase() };
}

export function normalizePublicKey(hex) {
  const clean = String(hex ?? '').trim();
  if (!new RegExp(`^[0-9a-fA-F]{${PUBLIC_KEY_BYTES * 2}}$`).test(clean)) throw new Error('invalid Tox public key');
  return clean.toUpperCase();
}
