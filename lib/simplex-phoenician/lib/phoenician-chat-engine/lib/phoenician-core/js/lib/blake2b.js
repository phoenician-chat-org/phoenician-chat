import { blake2b } from './vendor/noblesig.js';

export const BLAKE2B_512_BYTES = 64;

export function blake2b512(bytes) {
  if (!(bytes instanceof Uint8Array)) throw new TypeError('blake2b512 takes bytes');
  return blake2b(bytes, { dkLen: BLAKE2B_512_BYTES });
}
