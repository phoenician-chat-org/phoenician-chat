import { createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync } from 'node:crypto';

const asBytes = (part) => (typeof part === 'string' ? Buffer.from(part, 'utf8') : typeof part === 'number' ? Buffer.of(part) : Buffer.from(part));
export const cat = (...parts) => new Uint8Array(Buffer.concat(parts.map(asBytes)));
export const sha = (...parts) => new Uint8Array(createHash('sha256').update(cat(...parts)).digest());
export const mac = (key, ...parts) => new Uint8Array(createHmac('sha256', key).update(cat(...parts)).digest());
export const kdf = (ikm, info, length = 32) => new Uint8Array(hkdfSync('sha256', ikm, new Uint8Array(32), cat(info), length));

export function expand(prk, info, length) {
  const out = [];
  let previous = Buffer.alloc(0);
  for (let i = 1; out.length * 32 < length; i += 1) {
    previous = Buffer.from(mac(prk, previous, info, i));
    out.push(previous);
  }
  return new Uint8Array(Buffer.concat(out).subarray(0, length));
}

export function gcmSeal(key, plain, nonce = new Uint8Array(12)) {
  const c = createCipheriv('aes-256-gcm', key, nonce);
  return cat(c.update(plain), c.final(), c.getAuthTag());
}

export function gcmOpen(key, sealed, nonce = new Uint8Array(12)) {
  const d = createDecipheriv('aes-256-gcm', key, nonce);
  d.setAuthTag(sealed.subarray(sealed.length - 16));
  return cat(d.update(sealed.subarray(0, sealed.length - 16)), d.final());
}

export const u32 = (n) => { const b = Buffer.alloc(4); b.writeUInt32BE(n); return new Uint8Array(b); };
export const u64 = (n) => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return new Uint8Array(b); };

export function bytesFrom(seed, length) {
  const out = [];
  for (let i = 0; out.length * 32 < length; i += 1) out.push(Buffer.from(sha(`${seed}:${i}`)));
  return new Uint8Array(Buffer.concat(out).subarray(0, length));
}

export function counter() {
  const counts = {};
  const count = (kind, n = 1) => { counts[kind] = (counts[kind] ?? 0) + n; };
  return { count, counts };
}
