import {
  encryptBackup, decryptBackup, encryptVault, decryptVault, deriveVaultKey, generateHistoryKey, HISTORY_KEY_BYTES,
} from './crypto.js';
import { toBase64, fromBase64 } from './bytes.js';
import { generateSalt, hashPin } from './pin.js';
import { safeLine } from './text.js';
import {
  rebindClassChains, chainMode, assertChainMode, advanceSealedClassChains, unsealClassChains, convertLegacyClassChains,
} from './chain.js';
import { RING_NOT_READY } from './deadline.js';
import {
  newContactId, regenerateContactIdentity, upgradeLegacyContact, mintContactIdentity, advanceContactChains, isSeeded,
} from '../core/contact.js';
import { rotateSecurityConfig } from '../core/security.js';

export { newContactId };

const CONTACTS_KEY = 'phoenician.contacts';
const SECURITY_KEY = 'phoenician.security';
const ONBOARDED_KEY = 'phoenician.onboarded';
const SEPARATOR_KEY = 'phoenician.separator';
const PROFILE_KEY = 'phoenician.profile';
const DURESS_KEY = 'phoenician.duress';
const AUTOLOCK_KEY = 'phoenician.autolock';
const HISTORY_KEY_KEY = 'phoenician.historyKey';
const SEPARATOR_VALUES = ['glyph', 'space', 'none'];

export const AUTO_LOCK_MINUTES_OPTIONS = [1, 5, 15, 30];
export const DEFAULT_AUTO_LOCK_MINUTES = 5;

const VAULT_PAD_BLOCK_BYTES = 65536;
const PROFILE_NAME_PAD_BLOCK_BYTES = 64;
const DURESS_PAD_BLOCK_BYTES = 64;
const AUTOLOCK_PAD_BLOCK_BYTES = 64;
const HISTORY_KEY_PAD_BLOCK_BYTES = 64;
export const MAX_CONTACTS = 64;
export const CONTACTS_RECORD_BYTES = 17 * VAULT_PAD_BLOCK_BYTES;

export class ContactsFullError extends Error {
  constructor() {
    super(`a profile holds at most ${MAX_CONTACTS} contacts`);
    this.name = 'ContactsFullError';
    this.code = 'CONTACTS_FULL';
  }
}

const CONTACTS_TYPE = 'encrypted-contacts';
const PROFILE_TYPE = 'encrypted-profile';
const DURESS_TYPE = 'encrypted-duress-meta';
const AUTOLOCK_TYPE = 'encrypted-autolock';
const HISTORY_KEY_TYPE = 'encrypted-history-key';

function padTo(plaintext, blockBytes, minBytes = 0) {
  const byteLength = new TextEncoder().encode(plaintext).byteLength;
  const blocks = Math.max(1, Math.ceil(Math.max(byteLength, minBytes) / blockBytes));
  const targetBytes = blocks * blockBytes;
  return plaintext + ' '.repeat(targetBytes - byteLength);
}

async function sealVaultRecord(key, type, value, padBlockBytes, minBytes = 0) {
  const { iv, ciphertext } = await encryptVault(key, padTo(JSON.stringify(value), padBlockBytes, minBytes));
  return { phoenician: 1, type, iv, ciphertext };
}

const GCM_TAG_BYTES = 16;

function sealedPlainBytes(raw) {
  if (raw?.type !== CONTACTS_TYPE || typeof raw.ciphertext !== 'string') return 0;
  try {
    return Math.max(0, fromBase64(raw.ciphertext).length - GCM_TAG_BYTES);
  } catch {
    return 0;
  }
}

async function openVaultRecord(key, raw, type, fallback) {
  if (!raw || raw.type !== type || !key) return fallback;
  try {
    return JSON.parse(await decryptVault(key, raw));
  } catch {
    return fallback;
  }
}

export function createStore() {
  let backend = null;

  let vaultKey = null;

  function setBackend(newBackend) {
    backend = newBackend;
  }

  function setVaultKey(key) {
    vaultKey = key;
  }

  function clearVaultKey() {
    vaultKey = null;
  }

  async function readContactsRecord() {
    const raw = await backend.get(CONTACTS_KEY);
    if (Array.isArray(raw)) return { raw, contacts: raw };
    return { raw, contacts: await openVaultRecord(vaultKey, raw, CONTACTS_TYPE, []) };
  }

  async function getContacts() {
    return (await readContactsRecord()).contacts;
  }

  async function getContact(id) {
    return (await getContacts()).find((c) => c.id === id) || null;
  }

  function hasFixedSizeContacts() {
    return !backend.supportsWipeByRemoval;
  }

  async function encryptedContactsEnvelope(contacts, key = vaultKey, { minBytes = 0 } = {}) {
    const padBlockBytes = hasFixedSizeContacts() ? CONTACTS_RECORD_BYTES : VAULT_PAD_BLOCK_BYTES;
    return sealVaultRecord(key, CONTACTS_TYPE, contacts, padBlockBytes, minBytes);
  }

  async function saveContacts(contacts) {
    if (vaultKey) {
      await backend.set(CONTACTS_KEY, await encryptedContactsEnvelope(contacts));
    } else {
      await backend.set(CONTACTS_KEY, contacts);
    }
  }

  // one write on every normal unlock, changed or not (duress): REFINEMENTS.md §13
  async function migrateContactsToVault(newSecurityConfig, { resealProfile = false } = {}) {
    const contacts = await getContacts();
    const upgraded = await Promise.all(contacts.map(upgradeLegacyContact));

    const entries = { [CONTACTS_KEY]: await encryptedContactsEnvelope(upgraded) };
    if (newSecurityConfig) entries[SECURITY_KEY] = newSecurityConfig;
    if (resealProfile) Object.assign(entries, await profileRecordEntries());
    if (Object.keys(entries).length > 1) {
      await backend.setMany(entries);
    } else {
      await backend.set(CONTACTS_KEY, entries[CONTACTS_KEY]);
    }
  }

  function sameChains(a, b) {
    return JSON.stringify([a.fsSend, a.fsReceive]) === JSON.stringify([b.fsSend, b.fsReceive]);
  }

  async function advanceStoredChains(now = Date.now(), { ring = null, keys = null } = {}) {
    chainMode({ ring, keys });
    const nowSeconds = Math.floor(now / 1000);
    const contacts = await getContacts();
    const advanced = [];
    for (const contact of contacts) {
      try {
        advanced.push(await advanceContactChains(contact, nowSeconds, ring, { keys }));
      } catch (error) {
        if (error?.code !== RING_NOT_READY || !error.state) throw error;
        advanced.push(sameChains(error.state, contact) ? contact : error.state);
      }
    }
    const moved = advanced.some((contact, i) => contact !== contacts[i]);
    if (moved) await saveContacts(advanced);
    return moved;
  }

  async function hasRoomForContact() {
    if (!hasFixedSizeContacts()) return true;
    return (await getContacts()).length < MAX_CONTACTS;
  }

  async function addContact(contact) {
    const contacts = await getContacts();
    if (hasFixedSizeContacts() && contacts.length >= MAX_CONTACTS) throw new ContactsFullError();
    contacts.push(contact);
    await saveContacts(contacts);
    return contact;
  }

  async function updateContact(id, updates) {
    const contacts = await getContacts();
    const idx = contacts.findIndex((c) => c.id === id);
    if (idx === -1) return null;
    contacts[idx] = { ...contacts[idx], ...updates };
    await saveContacts(contacts);
    return contacts[idx];
  }

  async function deleteContact(id) {
    await saveContacts((await getContacts()).filter((c) => c.id !== id));
  }

  async function checkAndRecordReplay(id, cacheKey, windowSeconds, now = Math.floor(Date.now() / 1000)) {
    const contact = await getContact(id);
    if (!contact) return false;

    const existing = (contact.replayCache || []).filter((entry) => now - entry.ts <= windowSeconds);
    const isReplay = existing.some((entry) => entry.key === cacheKey);
    const updated = isReplay ? existing : [...existing, { key: cacheKey, ts: now }];

    await updateContact(id, { replayCache: updated });
    return isReplay;
  }

  async function getSecurityConfig() {
    const raw = await backend.get(SECURITY_KEY);
    return raw ?? null;
  }

  async function saveSecurityConfig(config) {
    await backend.set(SECURITY_KEY, config);
  }

  async function changePins(normalPin, duressPin, { kdf } = {}) {
    const contacts = await getContacts();
    const { security, vaultKey: newVaultKey } = await rotateSecurityConfig(await getSecurityConfig(), normalPin, duressPin, { kdf });

    await backend.setMany({
      [CONTACTS_KEY]: await encryptedContactsEnvelope(contacts, newVaultKey),
      [SECURITY_KEY]: security,
    });

    // only after the write succeeds: REFINEMENTS.md §11
    vaultKey = newVaultKey;
    return security;
  }

  async function getProfileName() {
    return openVaultRecord(vaultKey, await backend.get(PROFILE_KEY), PROFILE_TYPE, null);
  }

  async function saveProfileName(name) {
    if (!vaultKey) throw new Error('cannot save a profile name without an unlocked vault key');
    await backend.set(PROFILE_KEY, await sealVaultRecord(vaultKey, PROFILE_TYPE, name, PROFILE_NAME_PAD_BLOCK_BYTES));
  }

  async function getDuressState() {
    const meta = await openVaultRecord(vaultKey, await backend.get(DURESS_KEY), DURESS_TYPE, null);
    return meta?.hasDuress === true;
  }

  async function opensUnder(candidateKey) {
    return (await openVaultRecord(candidateKey, await backend.get(DURESS_KEY), DURESS_TYPE, null)) !== null;
  }

  async function saveDuressState(hasDuress) {
    if (!vaultKey) throw new Error('cannot save duress state without an unlocked vault key');
    await backend.set(DURESS_KEY, await sealVaultRecord(vaultKey, DURESS_TYPE, { hasDuress: !!hasDuress }, DURESS_PAD_BLOCK_BYTES));
  }

  async function readHistoryKey() {
    const stored = await openVaultRecord(vaultKey, await backend.get(HISTORY_KEY_KEY), HISTORY_KEY_TYPE, null);
    if (typeof stored?.key !== 'string') return null;
    try {
      const bytes = fromBase64(stored.key);
      return bytes.length === HISTORY_KEY_BYTES ? bytes : null;
    } catch {
      return null;
    }
  }

  async function getHistoryKey() {
    return readHistoryKey();
  }

  async function historyKeyRecord(sealKey) {
    // identical work on both branches (duress): REFINEMENTS.md §26, "History key"
    const fresh = generateHistoryKey();
    const stored = await readHistoryKey();
    return sealVaultRecord(sealKey, HISTORY_KEY_TYPE, { key: toBase64(stored ?? fresh) }, HISTORY_KEY_PAD_BLOCK_BYTES);
  }

  async function ensureHistoryKey() {
    if (!vaultKey) throw new Error('cannot save a history key without an unlocked vault key');
    if (backend.supportsWipeByRemoval) return;
    await backend.set(HISTORY_KEY_KEY, await historyKeyRecord(vaultKey));
  }

  async function profileRecordEntries(sealKey = vaultKey, { hasDuress } = {}) {
    if (!vaultKey) throw new Error('cannot reseal profile records without an unlocked vault key');
    // rewritten if present, never added or removed: REFINEMENTS.md §17
    const onlyExisting = !!backend.supportsWipeByRemoval;
    const entries = {};
    if (!onlyExisting || (await backend.get(PROFILE_KEY)) != null) {
      entries[PROFILE_KEY] = await sealVaultRecord(sealKey, PROFILE_TYPE, await getProfileName(), PROFILE_NAME_PAD_BLOCK_BYTES);
    }
    if (!onlyExisting || (await backend.get(DURESS_KEY)) != null) {
      entries[DURESS_KEY] = await sealVaultRecord(sealKey, DURESS_TYPE, { hasDuress: hasDuress ?? await getDuressState() }, DURESS_PAD_BLOCK_BYTES);
    }
    if (!onlyExisting) entries[HISTORY_KEY_KEY] = await historyKeyRecord(sealKey);
    if (onlyExisting && (await backend.get(AUTOLOCK_KEY)) != null) {
      entries[AUTOLOCK_KEY] = await sealVaultRecord(sealKey, AUTOLOCK_TYPE, { minutes: await getAutoLockMinutes() }, AUTOLOCK_PAD_BLOCK_BYTES);
    }
    return entries;
  }

  async function resealedRecords(newVaultKey, { hasDuress }) {
    return {
      [CONTACTS_KEY]: await encryptedContactsEnvelope(await getContacts(), newVaultKey),
      ...await profileRecordEntries(newVaultKey, { hasDuress: !!hasDuress }),
    };
  }

  async function getAutoLockMinutes() {
    if (!backend.supportsWipeByRemoval) return DEFAULT_AUTO_LOCK_MINUTES;
    const record = await openVaultRecord(vaultKey, await backend.get(AUTOLOCK_KEY), AUTOLOCK_TYPE, null);
    return AUTO_LOCK_MINUTES_OPTIONS.includes(record?.minutes) ? record.minutes : DEFAULT_AUTO_LOCK_MINUTES;
  }

  async function saveAutoLockMinutes(minutes) {
    if (!backend.supportsWipeByRemoval) throw new Error('the auto-lock setting is only stored by the web app');
    if (!AUTO_LOCK_MINUTES_OPTIONS.includes(minutes)) throw new Error(`auto-lock must be one of ${AUTO_LOCK_MINUTES_OPTIONS.join(', ')} minutes`);
    if (!vaultKey) throw new Error('cannot save the auto-lock setting without an unlocked vault key');
    await backend.set(AUTOLOCK_KEY, await sealVaultRecord(vaultKey, AUTOLOCK_TYPE, { minutes }, AUTOLOCK_PAD_BLOCK_BYTES));
  }

  async function isOnboarded() {
    return (await backend.get(ONBOARDED_KEY)) === true;
  }

  async function setOnboarded() {
    await backend.set(ONBOARDED_KEY, true);
  }

  async function getSeparatorPreference() {
    const value = await backend.get(SEPARATOR_KEY);
    return SEPARATOR_VALUES.includes(value) ? value : 'glyph';
  }

  async function saveSeparatorPreference(value) {
    await backend.set(SEPARATOR_KEY, value);
  }

  async function panicWipe({ resealProfile = false } = {}) {
    // the unused decrypt is identical work on both branches (duress): REFINEMENTS.md §13
    const { raw } = await readContactsRecord();
    if (backend.supportsWipeByRemoval) {
      const entries = resealProfile ? await profileRecordEntries() : {};
      if (Object.keys(entries).length) await backend.setMany(entries);
      await backend.remove(CONTACTS_KEY);
    } else if (resealProfile) {
      const empty = await encryptedContactsEnvelope([], vaultKey, { minBytes: sealedPlainBytes(raw) });
      await backend.setMany({ [CONTACTS_KEY]: empty, ...await profileRecordEntries() });
    } else {
      await saveContacts([]);
    }
  }

  async function nuclearWipe() {
    await backend.remove(CONTACTS_KEY);
  }

  async function factoryReset() {
    await backend.remove([CONTACTS_KEY, SECURITY_KEY, ONBOARDED_KEY]);
  }

  async function rebirth() {
    for (const c of await getContacts()) {
      await updateContact(c.id, await regenerateContactIdentity());
    }
  }

  async function rebindContactChains(contact, fromRing, toRing) {
    if (!isSeeded(contact)) return contact;
    assertChainMode(contact.fsSend, false);
    assertChainMode(contact.fsReceive, false);
    return {
      ...contact,
      fsSend: await rebindClassChains(contact.fsSend, fromRing, toRing),
      fsReceive: await rebindClassChains(contact.fsReceive, fromRing, toRing),
    };
  }

  async function sealContactChains(contact, keys, nowSeconds) {
    if (!isSeeded(contact)) return contact;
    return {
      ...contact,
      fsSend: await convertLegacyClassChains(contact.fsSend, null, keys, nowSeconds),
      fsReceive: await convertLegacyClassChains(contact.fsReceive, null, keys, nowSeconds),
    };
  }

  async function unsealContactChains(contact, keys, nowSeconds) {
    if (!isSeeded(contact)) return contact;
    assertChainMode(contact.fsSend, true);
    assertChainMode(contact.fsReceive, true);
    return {
      ...contact,
      fsSend: await unsealClassChains((await advanceSealedClassChains(contact.fsSend, nowSeconds, keys)).chains, keys),
      fsReceive: await unsealClassChains((await advanceSealedClassChains(contact.fsReceive, nowSeconds, keys)).chains, keys, { legacy: true }),
    };
  }

  async function importBackupContacts(contacts, { now = Date.now(), ring = null, keys = null } = {}) {
    chainMode({ ring, keys });
    const nowSeconds = Math.floor(now / 1000);
    const room = hasFixedSizeContacts() ? MAX_CONTACTS - (await getContacts()).length : Infinity;
    const prepared = [];
    for (const c of contacts) {
      if (prepared.length >= room) break;
      if (!c || !c.pseudonym || !(c.myPublicKey || c.needsIdentity === true)) continue;
      const upgraded = await upgradeLegacyContact(c);
      const advanced = await advanceContactChains({ ...upgraded, ...(await mintContactIdentity(upgraded)) }, nowSeconds);
      if (keys) prepared.push(await sealContactChains(advanced, keys, nowSeconds));
      else prepared.push(ring ? await rebindContactChains(advanced, null, ring) : advanced);
    }
    let count = 0;
    for (const upgraded of prepared) {
      if (!(await hasRoomForContact())) break;
      const verified = upgraded.verified === true && !!upgraded.theirPublicKey;
      await addContact({ ...upgraded, name: safeLine(upgraded.name), verified, id: newContactId() });
      count += 1;
    }
    return count;
  }

  async function exportEncryptedBackup(passphrase, { ring = null, keys = null, now = Date.now() } = {}) {
    chainMode({ ring, keys });
    const contacts = [];
    for (const { replayCache, ...rest } of await getContacts()) {
      contacts.push(keys ? await unsealContactChains(rest, keys, Math.floor(now / 1000)) : await rebindContactChains(rest, ring, null));
    }
    const plaintext = JSON.stringify({ phoenician: 1, type: 'full-backup', contacts });
    return { phoenician: 1, type: 'encrypted-backup', ...(await encryptBackup(passphrase, plaintext)) };
  }

  async function importEncryptedBackup(passphrase, envelope, { now = Date.now(), ring = null, keys = null } = {}) {
    const data = JSON.parse(await decryptBackup(passphrase, envelope));
    const incoming = Array.isArray(data) ? data : data?.contacts;
    if (!Array.isArray(incoming)) throw new Error('Not a Phoenician backup file.');
    return importBackupContacts(incoming, { now, ring, keys });
  }

  return {
    setBackend, setVaultKey, clearVaultKey,
    getContacts, getContact, migrateContactsToVault, advanceStoredChains,
    addContact, hasRoomForContact, updateContact, deleteContact, checkAndRecordReplay,
    getHistoryKey, ensureHistoryKey,
    getSecurityConfig, saveSecurityConfig, changePins, resealedRecords,
    getProfileName, saveProfileName,
    getDuressState, saveDuressState, opensUnder,
    getAutoLockMinutes, saveAutoLockMinutes,
    isOnboarded, setOnboarded,
    getSeparatorPreference, saveSeparatorPreference,
    panicWipe, nuclearWipe, factoryReset, rebirth,
    importBackupContacts, exportEncryptedBackup, importEncryptedBackup,
  };
}
