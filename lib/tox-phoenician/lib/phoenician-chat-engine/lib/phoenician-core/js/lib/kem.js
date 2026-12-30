import { ml_kem768, ml_kem1024 } from './vendor/mlkem.js';

export const KEM_SEED_BYTES = 64;
export const KEM_PUBLIC_KEY_BYTES = 1184;
export const KEM_CIPHERTEXT_BYTES = 1088;
export const KEM_SHARED_SECRET_BYTES = 32;
export const KEM_1024_PUBLIC_KEY_BYTES = 1568;
export const KEM_1024_CIPHERTEXT_BYTES = 1568;

const ML_KEM_Q = 3329;
const ENCODED_VECTOR_BYTES = 1152;
const ENCODED_VECTOR_1024_BYTES = 1536;

function requireBytes(value, length, what) {
  if (!(value instanceof Uint8Array) || value.length !== length) {
    throw new Error(`${what} must be ${length} bytes`);
  }
}

function hasReducedCoefficients(publicKey, encodedVectorBytes) {
  for (let i = 0; i < encodedVectorBytes; i += 3) {
    const first = publicKey[i] | ((publicKey[i + 1] & 0x0f) << 8);
    const second = (publicKey[i + 1] >> 4) | (publicKey[i + 2] << 4);
    if (first >= ML_KEM_Q || second >= ML_KEM_Q) return false;
  }
  return true;
}

export function generateKemSeed() {
  return crypto.getRandomValues(new Uint8Array(KEM_SEED_BYTES));
}

export function kemPublicKey(seed) {
  requireBytes(seed, KEM_SEED_BYTES, 'ML-KEM seed');
  return ml_kem768.keygen(seed.slice()).publicKey;
}

export function isValidKemPublicKey(publicKey) {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== KEM_PUBLIC_KEY_BYTES) return false;
  return hasReducedCoefficients(publicKey, ENCODED_VECTOR_BYTES);
}

export function encapsulate(publicKey) {
  if (!isValidKemPublicKey(publicKey)) throw new Error('not a valid ML-KEM-768 encapsulation key');
  const { cipherText, sharedSecret } = ml_kem768.encapsulate(publicKey.slice());
  return { ciphertext: cipherText, sharedSecret };
}

export function decapsulate(ciphertext, seed) {
  requireBytes(ciphertext, KEM_CIPHERTEXT_BYTES, 'ML-KEM ciphertext');
  requireBytes(seed, KEM_SEED_BYTES, 'ML-KEM seed');
  const { secretKey } = ml_kem768.keygen(seed.slice());
  return ml_kem768.decapsulate(ciphertext.slice(), secretKey);
}

export function kem1024PublicKey(seed) {
  requireBytes(seed, KEM_SEED_BYTES, 'ML-KEM-1024 seed');
  return ml_kem1024.keygen(seed.slice()).publicKey;
}

export function isValidKem1024PublicKey(publicKey) {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== KEM_1024_PUBLIC_KEY_BYTES) return false;
  return hasReducedCoefficients(publicKey, ENCODED_VECTOR_1024_BYTES);
}

export function kem1024Encapsulate(publicKey) {
  if (!isValidKem1024PublicKey(publicKey)) throw new Error('not a valid ML-KEM-1024 encapsulation key');
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(publicKey.slice());
  return { ciphertext: cipherText, sharedSecret };
}

export function kem1024Decapsulate(ciphertext, seed) {
  requireBytes(ciphertext, KEM_1024_CIPHERTEXT_BYTES, 'ML-KEM-1024 ciphertext');
  requireBytes(seed, KEM_SEED_BYTES, 'ML-KEM-1024 seed');
  const { secretKey } = ml_kem1024.keygen(seed.slice());
  return ml_kem1024.decapsulate(ciphertext.slice(), secretKey);
}
