import * as nodeCrypto from 'node:crypto';
import { promisify } from 'node:util';
import { checkedKdf, stretchSecret } from '../../lib/phoenician-core/js/lib/kdf.js';

const {
  createCipheriv, createDecipheriv, createHash, createHmac, hkdfSync,
} = nodeCrypto;

const GCM_TAG_BYTES = 16;
const HKDF_ZERO_SALT = new Uint8Array(32);
const GCM_ZERO_NONCE = new Uint8Array(12);
const CTR_ZERO_COUNTER = new Uint8Array(16);
const STRETCH_BYTES = 32;

const viewOf = (buffer) => new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength);

function joined(...parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.byteLength, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.byteLength;
  }
  return out;
}

export const nodeRoomCrypto = Object.freeze({
  hmacSha256(key, data) {
    return viewOf(createHmac('sha256', key).update(data).digest());
  },
  hkdfSha256(ikm, info, length) {
    return new Uint8Array(hkdfSync('sha256', ikm, HKDF_ZERO_SALT, info, length));
  },
  sha256(data) {
    return viewOf(createHash('sha256').update(data).digest());
  },
  aesGcmSeal(key, plain, nonce = GCM_ZERO_NONCE) {
    const cipher = createCipheriv('aes-256-gcm', key, nonce);
    return joined(cipher.update(plain), cipher.final(), cipher.getAuthTag());
  },
  aesGcmOpen(key, sealed, nonce = GCM_ZERO_NONCE) {
    let plain = null;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, nonce, { authTagLength: GCM_TAG_BYTES });
      decipher.setAuthTag(sealed.subarray(sealed.length - GCM_TAG_BYTES));
      plain = decipher.update(sealed.subarray(0, sealed.length - GCM_TAG_BYTES));
      const rest = decipher.final();
      if (rest.byteLength === 0) return viewOf(plain);
      const out = joined(plain, rest);
      plain.fill(0);
      rest.fill(0);
      return out;
    } catch {
      plain?.fill(0);
      return null;
    }
  },
});

export const ROOM_CRYPTO = Object.freeze({ crypto: nodeRoomCrypto });

export function aesCtrZeroCounter(key, plain) {
  const cipher = createCipheriv('aes-256-ctr', key, CTR_ZERO_COUNTER);
  return joined(cipher.update(plain), cipher.final());
}

export const nativeArgon2 = typeof nodeCrypto.argon2 === 'function' ? promisify(nodeCrypto.argon2) : null;

const ARGON2_PROBE = Object.freeze({
  secret: new Uint8Array(32).fill(0x01),
  salt: new Uint8Array(16).fill(0x02),
  kdf: Object.freeze({ alg: 'argon2id', v: 19, m: 8, t: 1, p: 1 }),
});

export async function argon2Matches(argon2) {
  if (typeof argon2 !== 'function') return false;
  const { secret, salt, kdf } = ARGON2_PROBE;
  try {
    const [tag, reference] = await Promise.all([
      argon2('argon2id', {
        message: secret, nonce: salt, parallelism: kdf.p, tagLength: STRETCH_BYTES, memory: kdf.m, passes: kdf.t,
      }),
      stretchSecret(secret, salt, kdf),
    ]);
    return ArrayBuffer.isView(tag) && Buffer.compare(Buffer.from(tag.buffer, tag.byteOffset, tag.byteLength), Buffer.from(reference)) === 0;
  } catch {
    return false;
  }
}

export function stretchUnder(argon2 = nativeArgon2) {
  if (typeof argon2 !== 'function') return stretchSecret;
  let usable = null;
  return async (secret, salt, kdf = null) => {
    if (kdf == null) return stretchSecret(secret, salt, null);
    const { m, t, p } = checkedKdf(kdf);
    usable ??= argon2Matches(argon2);
    if (!(await usable)) return stretchSecret(secret, salt, kdf);
    const tag = await argon2('argon2id', {
      message: secret, nonce: salt, parallelism: p, tagLength: STRETCH_BYTES, memory: m, passes: t,
    });
    return viewOf(tag);
  };
}

export const nodeStretch = stretchUnder();

export const stretchFor = (kdf, stretch = nodeStretch) => (secret, salt) => stretch(secret, salt, kdf);
