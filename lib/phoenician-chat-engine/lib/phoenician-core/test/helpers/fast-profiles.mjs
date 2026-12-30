import * as profiles from '../../node/profiles.js';
import { FAST_KDF } from './fast-kdf.mjs';

export function createProfile(dataDir, options) {
  return profiles.createProfile(dataDir, { kdf: FAST_KDF, ...options });
}

export function changeCredentials(dataDir, options) {
  return profiles.changeCredentials(dataDir, { kdf: FAST_KDF, ...options });
}
