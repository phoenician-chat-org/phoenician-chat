import { argon2id } from './vendor/argon2id.js';
import { fromHex, toHex, utf8Bytes } from './bytes.js';

const PBKDF2_ITERATIONS = 100_000;
const SECRET_BYTES = 32;
const NO_SALT = new Uint8Array(SECRET_BYTES);
export const KDF_HKDF_LABELS = Object.freeze({ verifier: 'phoenician/kdf/verifier', vaultKey: 'phoenician/kdf/vault-key' });
const VERIFIER_INFO = utf8Bytes(KDF_HKDF_LABELS.verifier);
const VAULT_KEY_INFO = utf8Bytes(KDF_HKDF_LABELS.vaultKey);

export const KDF_LIMITS = Object.freeze({ m: 1_048_576, t: 16, p: 16 });
export const DEFAULT_KDF = Object.freeze({ alg: 'argon2id', v: 19, m: 65_536, t: 3, p: 1 });
export const KDF_FLOOR = Object.freeze({ m: 19_456, t: 2 });

function isCount(value, max) {
  return Number.isInteger(value) && value >= 1 && value <= max;
}

export function isSupportedKdf(kdf) {
  return kdf != null && typeof kdf === 'object'
    && kdf.alg === DEFAULT_KDF.alg && kdf.v === DEFAULT_KDF.v
    && isCount(kdf.m, KDF_LIMITS.m) && isCount(kdf.t, KDF_LIMITS.t) && isCount(kdf.p, KDF_LIMITS.p)
    && kdf.m >= 8 * kdf.p;
}

export function checkedKdf(kdf) {
  if (!isSupportedKdf(kdf)) {
    throw Object.assign(new Error('This profile was written with a key derivation this version cannot read.'), { code: 'KDF_UNSUPPORTED' });
  }
  return { alg: kdf.alg, v: kdf.v, m: kdf.m, t: kdf.t, p: kdf.p };
}

let newRecordKdf = DEFAULT_KDF;

export function kdfForNewRecords() {
  return newRecordKdf;
}

export function setKdfForNewRecords(kdf) {
  const checked = checkedKdf(kdf);
  if (checked.m < KDF_FLOOR.m || checked.t < KDF_FLOOR.t) {
    throw Object.assign(new Error('These key derivation parameters are below the floor for new records.'), { code: 'KDF_BELOW_FLOOR' });
  }
  newRecordKdf = Object.freeze(checked);
}

async function pbkdf2(secret, salt) {
  const keyMaterial = await crypto.subtle.importKey('raw', secret, 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    SECRET_BYTES * 8,
  );
  return new Uint8Array(bits);
}

export async function stretchSecret(secret, salt, kdf = null) {
  if (kdf == null) return pbkdf2(secret, salt);
  const { m, t, p } = checkedKdf(kdf);
  return argon2id({
    password: secret, salt, memorySize: m, iterations: t, parallelism: p, hashLength: SECRET_BYTES, outputType: 'binary',
  });
}

async function verifierOf(secret) {
  const key = await crypto.subtle.importKey('raw', secret, 'HKDF', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: NO_SALT, info: VERIFIER_INFO }, key, SECRET_BYTES * 8);
  return toHex(bits);
}

export async function deriveCredential(pin, saltHex, kdf = null, stretch = stretchSecret) {
  const salt = fromHex(saltHex);
  const stretched = await stretch(utf8Bytes(pin), salt, null);
  if (kdf == null) return { hash: toHex(stretched), secret: null };
  const secret = await stretch(stretched, salt, kdf);
  stretched.fill(0);
  return { hash: await verifierOf(secret), secret };
}

export async function upgradeStoredHash(hashHex, saltHex, kdf, stretch = stretchSecret) {
  const secret = await stretch(fromHex(hashHex), fromHex(saltHex), kdf);
  const hash = await verifierOf(secret);
  secret.fill(0);
  return hash;
}

const VAULT_KEY_USAGES = ['encrypt', 'decrypt'];

export async function vaultKeyFromCredential(credential, vaultSaltHex) {
  const key = await crypto.subtle.importKey('raw', credential.secret, 'HKDF', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'HKDF', hash: 'SHA-256', salt: fromHex(vaultSaltHex), info: VAULT_KEY_INFO },
    key,
    { name: 'AES-GCM', length: 256 },
    false,
    VAULT_KEY_USAGES,
  );
}

export async function vaultKeyFromPin(pin, vaultSaltHex, stretch = stretchSecret) {
  const bits = await stretch(utf8Bytes(pin), fromHex(vaultSaltHex), null);
  const key = await crypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, VAULT_KEY_USAGES);
  bits.fill(0);
  return key;
}
