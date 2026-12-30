import { toHex } from './bytes.js';
import { deriveCredential } from './kdf.js';

export const MIN_PIN_LENGTH = 4;

export function generateSalt() {
  return toHex(crypto.getRandomValues(new Uint8Array(16)));
}

export async function hashPin(pin, saltHex, kdf = null) {
  const { hash, secret } = await deriveCredential(pin, saltHex, kdf);
  secret?.fill(0);
  return hash;
}
