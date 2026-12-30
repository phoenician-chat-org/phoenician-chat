import { generateSalt } from '../lib/pin.js';
import {
  checkedKdf, deriveCredential, kdfForNewRecords, stretchSecret, upgradeStoredHash, vaultKeyFromCredential, vaultKeyFromPin,
} from '../lib/kdf.js';

function randomDummySecret() {
  return crypto.getRandomValues(new Uint8Array(32));
}

export async function createSecurityConfig(normalPin, duressPin = null, { kdf = kdfForNewRecords(), stretch = stretchSecret } = {}) {
  const recordKdf = checkedKdf(kdf);
  const salt = generateSalt();
  const normal = await deriveCredential(normalPin, salt, recordKdf, stretch);
  const duress = await deriveCredential(duressPin ?? randomDummySecret(), salt, recordKdf, stretch);
  const vaultSalt = generateSalt();
  const vaultKey = await vaultKeyFromCredential(normal, vaultSalt);
  normal.secret.fill(0);
  duress.secret.fill(0);
  return {
    security: {
      salt, normalHash: normal.hash, duressHash: duress.hash, vaultSalt, kdf: recordKdf,
    },
    vaultKey,
  };
}

async function rotatePbkdf2KeepingNormal(current, normalPin, normalHash, stretch) {
  const vaultSalt = generateSalt();
  return {
    security: {
      salt: current.salt, normalHash, duressHash: current.duressHash, vaultSalt,
    },
    vaultKey: await vaultKeyFromPin(normalPin, vaultSalt, stretch),
  };
}

async function rotateNormalOnly(current, normalPin, { kdf, stretch }) {
  if (current.kdf == null) {
    const unchanged = await deriveCredential(normalPin, current.salt, null, stretch);
    // a kept normal credential must stay in the PBKDF2 form (REFINEMENTS.md §31)
    if (unchanged.hash === current.normalHash) return rotatePbkdf2KeepingNormal(current, normalPin, unchanged.hash, stretch);
  }
  const recordKdf = checkedKdf(current.kdf ?? kdf);
  const normal = await deriveCredential(normalPin, current.salt, recordKdf, stretch);
  const duressHash = current.kdf == null
    ? await upgradeStoredHash(current.duressHash, current.salt, recordKdf, stretch)
    : current.duressHash;
  const vaultSalt = generateSalt();
  const vaultKey = await vaultKeyFromCredential(normal, vaultSalt);
  normal.secret.fill(0);
  return {
    security: {
      salt: current.salt, normalHash: normal.hash, duressHash, vaultSalt, kdf: recordKdf,
    },
    vaultKey,
  };
}

export async function rotateSecurityConfig(current, normalPin, duressPin, { kdf = kdfForNewRecords(), stretch = stretchSecret } = {}) {
  const rotated = duressPin === undefined
    ? await rotateNormalOnly(current, normalPin, { kdf, stretch })
    : await createSecurityConfig(normalPin, duressPin, { kdf, stretch });
  if (rotated.security.normalHash === rotated.security.duressHash) {
    throw Object.assign(
      new Error('That passphrase matches your current duress passphrase. Choose a different one.'),
      { code: 'DURESS_COLLISION' },
    );
  }
  return rotated;
}

async function unlockVaultKey(pin, security, vaultSalt, { credential, stretch }) {
  if (security.kdf == null) return vaultKeyFromPin(pin, vaultSalt, stretch);
  if (credential) return vaultKeyFromCredential(credential, vaultSalt);
  const derived = await deriveCredential(pin, security.salt, security.kdf, stretch);
  const vaultKey = await vaultKeyFromCredential(derived, vaultSalt);
  derived.secret.fill(0);
  return vaultKey;
}

export async function deriveUnlockVaultKey(pin, security, { credential = null, stretch = stretchSecret } = {}) {
  const newVaultSalt = security.vaultSalt ? null : generateSalt();
  const vaultKey = await unlockVaultKey(pin, security, newVaultSalt || security.vaultSalt, { credential, stretch });
  return { vaultKey, newVaultSalt };
}

export function securityToPersist(security, newVaultSalt) {
  return newVaultSalt ? { ...security, vaultSalt: newVaultSalt } : undefined;
}

export async function decideUnlock({ security, pin, stretch = stretchSecret }) {
  const credential = await deriveCredential(pin, security.salt, security.kdf, stretch);
  const isNormal = credential.hash === security.normalHash;
  const isDuress = credential.hash === security.duressHash;

  // identical work on every outcome (duress, REFINEMENTS.md §31)
  const { vaultKey, newVaultSalt } = await deriveUnlockVaultKey(pin, security, { credential, stretch });
  credential.secret?.fill(0);

  if (!isNormal && !isDuress) {
    return { outcome: 'reject' };
  }

  if (isDuress) {
    return { outcome: 'duress', vaultKey };
  }

  return { outcome: 'normal', vaultKey, newVaultSalt };
}
