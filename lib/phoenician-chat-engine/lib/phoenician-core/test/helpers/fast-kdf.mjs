import { DEFAULT_KDF } from '../../js/lib/kdf.js';
import * as security from '../../js/core/security.js';

export const FAST_KDF = Object.freeze({ ...DEFAULT_KDF, m: 8, t: 1 });

export function createSecurityConfig(normalPin, duressPin = null, options = {}) {
  return security.createSecurityConfig(normalPin, duressPin, { kdf: FAST_KDF, ...options });
}

export function rotateSecurityConfig(current, normalPin, duressPin, options = {}) {
  return security.rotateSecurityConfig(current, normalPin, duressPin, { kdf: FAST_KDF, ...options });
}
