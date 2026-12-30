import { createStore } from '../js/lib/store.js';
import { createHostBackend, applyEntries } from '../js/lib/backends/host.js';
import {
  createSecurityConfig, rotateSecurityConfig, deriveUnlockVaultKey, securityToPersist,
} from '../js/core/security.js';
import { hashPin } from '../js/lib/pin.js';
import { deriveCredential, isSupportedKdf, stretchSecret } from '../js/lib/kdf.js';
import {
  defaultDataDir, ensureDataDir, listSlots, readSlot, createSlot, writeSlot, deleteSlot, acquireLock,
} from './slots.js';

export { defaultDataDir };

function directHost(root) {
  return {
    listSlots: () => listSlots(root),
    createSlot: (doc) => createSlot(root, doc),
    writeSlot: (id, doc) => writeSlot(root, id, doc),
  };
}

export async function openDataDir(dataDir = defaultDataDir()) {
  await ensureDataDir(dataDir);
  const lock = await acquireLock(dataDir);
  return {
    dataDir,
    async close() {
      await lock.release();
    },
  };
}

const SCAN_TIMING_FLOOR_GRANULARITY_MS = 50;

async function withTimingFloor(fn, granularityMs = SCAN_TIMING_FLOOR_GRANULARITY_MS) {
  const start = Date.now();
  const result = await fn();
  const elapsed = Date.now() - start;
  const floor = Math.ceil((elapsed + 1) / granularityMs) * granularityMs;
  const remaining = floor - elapsed;
  if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  return result;
}

export async function scanProfiles(dataDir, pinBytes, { stretch = stretchSecret } = {}) {
  return withTimingFloor(async () => {
    const slots = await listSlots(dataDir);
    const withSecurity = slots.filter((s) => s.doc.security);

    const hashed = await Promise.all(withSecurity.map(async (slot) => {
      const { salt, kdf } = slot.doc.security;
      const readable = kdf == null || isSupportedKdf(kdf);
      return { slot, readable, credential: await deriveCredential(pinBytes, salt, readable ? kdf : null, stretch) };
    }));

    const normalMatches = hashed.filter((h) => h.readable && h.credential.hash === h.slot.doc.security.normalHash);
    const duressMatches = hashed.filter((h) => h.readable && h.credential.hash === h.slot.doc.security.duressHash);

    let winner = null;
    if (normalMatches.length > 0) {
      winner = { ...[...normalMatches].sort((a, b) => a.slot.id.localeCompare(b.slot.id))[0], outcome: 'normal' };
    } else if (duressMatches.length > 0) {
      winner = { ...duressMatches[0], outcome: 'duress' };
    }

    const pbkdf2Slot = withSecurity.find((s) => s.doc.security.kdf == null);
    // identical work on a match and a miss: REFINEMENTS.md §31
    if (pbkdf2Slot && (!winner || winner.slot.doc.security.kdf != null)) {
      const dummySalt = pbkdf2Slot.doc.security.vaultSalt || pbkdf2Slot.doc.security.salt;
      await deriveUnlockVaultKey(pinBytes, { vaultSalt: dummySalt }, { stretch });
    }

    const unlocked = winner
      ? await deriveUnlockVaultKey(pinBytes, winner.slot.doc.security, { credential: winner.credential, stretch })
      : null;
    for (const { credential } of hashed) credential.secret?.fill(0);

    if (!winner) return { outcome: 'reject' };
    return {
      outcome: winner.outcome, slot: winner.slot, vaultKey: unlocked.vaultKey, newVaultSalt: unlocked.newVaultSalt,
    };
  });
}

function bindStore(dataDir, slotId, vaultKey) {
  const store = createStore();
  store.setBackend(createHostBackend(directHost(dataDir), { slotId }));
  store.setVaultKey(vaultKey);
  return store;
}

export async function openSession(dataDir, pinBytes) {
  const decision = await scanProfiles(dataDir, pinBytes);
  if (decision.outcome === 'reject') return { outcome: 'reject' };

  const store = bindStore(dataDir, decision.slot.id, decision.vaultKey);

  if (decision.outcome === 'duress') {
    await store.panicWipe({ resealProfile: true });
    return { outcome: 'duress', store, slotId: decision.slot.id };
  }

  // always writes, changed or not (duress): REFINEMENTS.md §13
  await store.migrateContactsToVault(securityToPersist(decision.slot.doc.security, decision.newVaultSalt), { resealProfile: true });

  return { outcome: 'normal', store, slotId: decision.slot.id };
}

async function checkCredentialCollisions(dataDir, normalPin, duressPin, { exceptSlotId = null } = {}) {
  const slots = await listSlots(dataDir);
  for (const slot of slots) {
    if (!slot.doc.security || slot.id === exceptSlotId) continue;
    const { salt, normalHash, duressHash, kdf } = slot.doc.security;
    const collides = [];
    if (normalPin != null) {
      const candidateNormal = await hashPin(normalPin, salt, kdf);
      collides.push(candidateNormal === normalHash, candidateNormal === duressHash);
    }
    if (duressPin != null) {
      const candidateDuress = await hashPin(duressPin, salt, kdf);
      collides.push(candidateDuress === normalHash, candidateDuress === duressHash);
    }
    if (collides.some(Boolean)) {
      throw Object.assign(
        new Error("This credential collides with an existing profile's. Choose different PINs."),
        { code: 'PROFILE_COLLISION' },
      );
    }
  }
}

export async function createProfile(dataDir, { normalPin, duressPin, name, kdf }) {
  await checkCredentialCollisions(dataDir, normalPin, duressPin);

  const { security, vaultKey } = await createSecurityConfig(normalPin, duressPin, { kdf });
  const host = directHost(dataDir);
  const { id } = await host.createSlot({ security, meta: { onboarded: true } });

  const store = bindStore(dataDir, id, vaultKey);
  // every profile has a contacts record from creation on: REFINEMENTS.md §13
  await store.migrateContactsToVault();
  await store.saveDuressState(!!duressPin);
  await store.ensureHistoryKey();
  if (name) await store.saveProfileName(name);

  return { slotId: id, store };
}

const noExtras = async () => ({ fields: {} });

const directSlotIo = (dataDir) => ({
  readSlot: (id) => readSlot(dataDir, id),
  writeSlot: (id, doc) => writeSlot(dataDir, id, doc),
});

export async function changeCredentials(dataDir, {
  slotId, store, currentPin, normalPin = null, duressPin, sealExtras = noExtras, slotIo = directSlotIo(dataDir), kdf,
}) {
  const settled = await withTimingFloor(async () => {
    try {
      const doc = await slotIo.readSlot(slotId);
      const credential = await deriveCredential(currentPin, doc.security.salt, doc.security.kdf);
      const isNormal = credential.hash === doc.security.normalHash;
      const isDuress = !isNormal && credential.hash === doc.security.duressHash;
      // identical work whichever credential was typed (duress, REFINEMENTS.md §19)
      const typed = await deriveUnlockVaultKey(currentPin, doc.security, { credential });
      credential.secret?.fill(0);
      const openedThisSession = (isNormal || isDuress) && await store.opensUnder(typed.vaultKey);
      if (!openedThisSession) return { value: { outcome: 'reject' } };
      const nextDuressPin = isDuress && duressPin === undefined ? null : duressPin;

      await checkCredentialCollisions(dataDir, normalPin, duressPin, { exceptSlotId: slotId });
      const { security, vaultKey } = await rotateSecurityConfig(doc.security, normalPin ?? currentPin, nextDuressPin, { kdf });
      const hasDuress = duressPin === undefined ? await store.getDuressState() : duressPin !== null;
      const records = await store.resealedRecords(vaultKey, { hasDuress });
      const extras = await sealExtras(vaultKey);

      await slotIo.writeSlot(slotId, applyEntries({ ...doc, ...extras.fields, security }, records));
      store.setVaultKey(vaultKey);
      try {
        extras.commit?.();
      } catch {
        // ignored on purpose: the slot is already written (REFINEMENTS.md §19)
      }
      return { value: { outcome: 'changed', vaultKey } };
    } catch (error) {
      return { error };
    }
  });
  if (settled.error) throw settled.error;
  return settled.value;
}

async function readSlotIfPresent(dataDir, slotId) {
  try {
    return await readSlot(dataDir, slotId);
  } catch (error) {
    if (error?.code === 'ENOENT') return null;
    throw error;
  }
}

export async function deleteProfile(dataDir, { slotId, pin, beforeDelete = async () => {} }) {
  const settled = await withTimingFloor(async () => {
    try {
      const doc = await readSlotIfPresent(dataDir, slotId);
      const security = doc?.security;
      if (!security) return { value: { outcome: 'reject' } };
      const candidate = await hashPin(pin, security.salt, security.kdf);
      const matches = [security.normalHash, security.duressHash].filter((h) => typeof h === 'string' && h === candidate);
      if (matches.length === 0) return { value: { outcome: 'reject' } };
      await beforeDelete();
      await deleteSlot(dataDir, slotId);
      return { value: { outcome: 'deleted' } };
    } catch (error) {
      return { error };
    }
  });
  if (settled.error) throw settled.error;
  return settled.value;
}

export async function listProfileIds(dataDir) {
  const slots = await listSlots(dataDir);
  return slots.map((s) => s.id);
}
