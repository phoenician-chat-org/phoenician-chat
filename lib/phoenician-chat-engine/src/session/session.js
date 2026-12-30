import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import {
  openDataDir, scanProfiles, createProfile, listProfileIds, changeCredentials, deleteProfile,
} from '../../lib/phoenician-core/node/profiles.js';
import {
  readSlot, writeSlot, listSlots, createSlot,
} from '../../lib/phoenician-core/node/slots.js';
import { createStore } from '../../lib/phoenician-core/js/lib/store.js';
import { createHostBackend } from '../../lib/phoenician-core/js/lib/backends/host.js';
import { deriveUnlockVaultKey, securityToPersist } from '../../lib/phoenician-core/js/core/security.js';
import { encryptVault, decryptVault } from '../../lib/phoenician-core/js/lib/crypto.js';
import { fromBase64, toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { GROUPS_RECORD_BYTES, groupsFitRecord } from '../../lib/phoenician-core/js/core/group.js';
import { GESTURES } from '../../lib/phoenician-core/js/core/reaction.js';
import {
  MEDIA_MIME_TYPES, generateMediaKey, newMediaId, openMedia, sealMedia,
} from '../../lib/phoenician-core/js/core/media.js';
import { CLASSES } from '../../lib/phoenician-core/js/lib/chain.js';
import { MAX_DEVICE_CARD_CHARS } from '../../lib/phoenician-core/js/lib/seal.js';
import {
  createEnvelope, ENVELOPE_BLOB_BYTES, KEY_STORE_NO_ANSWER, keyStoreNoAnswer, unwrapDataKey,
} from './envelope.js';
import { openRing, RING_FILE } from './ring.js';
import {
  ROOM_UNLOCK_REFUSALS, RoomUnlockError, androidRoomDevice, createRoomProfiles, linuxRoomDevice, refusalOf, unlockBoth,
} from './roomProfiles.js';
import { oldRestore } from './migrate.js';
import {
  beginRekey, commitRekey, rollBackRekey, readScreenLockAtUnlock, writeScreenLockAtUnlock, readableProfileIds,
} from './rekey.js';
import {
  IMAGE_CELLS, VAULT_CELLS_DIR, ensureImageCells, isBlobLength, openImageCells, removeImageCells,
} from './imageCells.js';
import {
  CONTAINER_SIZES, ContainerError, newContainerRecord, sealContainerRecord, openContainerRecord,
} from '../../lib/phoenician-core/js/lib/container.js';
import {
  CONTAINER_DIR, createContainer, openContainer, removeContainer,
} from './container.js';

export { RING_FILE, CONTAINER_DIR };
export const RING_TEND_INTERVAL_MS = 60_000;

const HISTORY_TYPE = 'encrypted-history';
export const HISTORY_RECORD_BYTES = 256 * 1024;

const GROUPS_TYPE = 'encrypted-groups';
const VAULT_TYPE = 'encrypted-vault';
const CONTAINER_TYPE = 'encrypted-container';
export const VAULT_RECORD_BYTES = 32 * 1024;
export const VAULT_FILES = IMAGE_CELLS;
export const VAULT_DEVICES = 4;
export const VAULT_DEVICE_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;
export { GROUPS_RECORD_BYTES };

export const HARDWARE_BLOB_BYTES = ENVELOPE_BLOB_BYTES;

const RESERVED_SLOT_FIELDS = new Set(['v', 'seq', 'security', 'meta', 'contacts', 'profile', 'duress', 'historyKey', 'history', 'groups', 'vault', 'container', 'envelope']);
const DRIVER_ID_RE = /^[a-z][a-z0-9]*$/;
const MAX_REACTION_TARGET_CHARS = 32;

export const HALVES = Object.freeze(['direct', 'tor']);

export function recordField(half, id) {
  if (half === 'direct') return id;
  if (half === 'tor') return `tor:${id}`;
  throw new RangeError(`recordField: no half ${JSON.stringify(half)}`);
}

function checkHalves(halves) {
  const valid = Array.isArray(halves) && halves[0] === 'direct'
    && (halves.length === 1 || (halves.length === 2 && halves[1] === 'tor'));
  if (!valid) throw new RangeError(`openProfiles: halves must be ['direct'] or ['direct', 'tor'], not ${JSON.stringify(halves)}`);
  return Object.freeze([...halves]);
}

const recordSlots = (halves, drivers) => halves.flatMap((half) => drivers.map((driver) => ({
  half, driver, field: recordField(half, driver.id),
})));

export function containerStateOf({ has, usable, held }) {
  if (!has) return 'none';
  if (!usable) return 'unusable';
  return held ? 'open' : 'closed';
}

export function emptyHistory() {
  return { v: 1, messages: [] };
}

export function defaultDataDir(name) {
  if (typeof name !== 'string' || name === '') throw new Error('defaultDataDir: the app name is required');
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, name);
}

function padExactly(text, bytes, what) {
  const size = new TextEncoder().encode(text).byteLength;
  if (size > bytes) throw new Error(`${what} record too large (${size} > ${bytes} bytes)`);
  return text + ' '.repeat(bytes - size);
}

function checkDrivers(drivers) {
  if (!Array.isArray(drivers) || drivers.length === 0) throw new Error('openProfiles: drivers is required');
  const ids = new Set();
  for (const driver of drivers) {
    const id = driver?.id;
    if (typeof id !== 'string' || !DRIVER_ID_RE.test(id) || RESERVED_SLOT_FIELDS.has(id) || ids.has(id)) {
      throw new Error(`openProfiles: bad driver id ${JSON.stringify(id)}`);
    }
    if (!Number.isInteger(driver.recordBytes) || driver.recordBytes <= 0) throw new Error(`openProfiles: ${id} has no recordBytes`);
    if (typeof driver.recordType !== 'string' || driver.recordType === '') throw new Error(`openProfiles: ${id} has no recordType`);
    for (const name of ['mintIdentity', 'encodeIdentity', 'decodeIdentity']) {
      if (typeof driver[name] !== 'function') throw new Error(`openProfiles: ${id} has no ${name}`);
    }
    ids.add(id);
  }
  return Object.freeze([...drivers]);
}

async function sealIdentity(vaultKey, driver, state) {
  const plaintext = padExactly(JSON.stringify(driver.encodeIdentity(state)), driver.recordBytes, driver.id);
  return { phoenician: 1, type: driver.recordType, ...(await encryptVault(vaultKey, plaintext)) };
}

async function openIdentity(vaultKey, driver, raw) {
  if (!raw || raw.type !== driver.recordType || !vaultKey) return null;
  let plain;
  try {
    plain = JSON.parse(await decryptVault(vaultKey, raw));
  } catch {
    return null;
  }
  try {
    return driver.decodeIdentity(plain) ?? null;
  } catch {
    return null;
  }
}

async function sealGroups(vaultKey, groups) {
  if (!groupsFitRecord(groups)) throw new Error('groups record too large');
  const plaintext = padExactly(JSON.stringify({ v: 1, groups }), GROUPS_RECORD_BYTES, 'groups');
  return { phoenician: 1, type: GROUPS_TYPE, ...(await encryptVault(vaultKey, plaintext)) };
}

async function openGroups(vaultKey, raw) {
  if (!raw || raw.type !== GROUPS_TYPE || !vaultKey) return null;
  try {
    const parsed = JSON.parse(await decryptVault(vaultKey, raw));
    return Array.isArray(parsed?.groups) ? parsed.groups : null;
  } catch {
    return null;
  }
}

const isKeptReaction = (r) => r !== null && typeof r === 'object' && typeof r.target === 'string'
  && r.target.length <= MAX_REACTION_TARGET_CHARS && GESTURES.includes(r.gesture);

const isSealedCopy = (k) => k !== null && typeof k === 'object' && k.v === 1 && typeof k.data === 'string';
const isOptionalExpiry = (x) => x === undefined || Number.isFinite(x);

const MEDIA_ID_RE = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const IMAGE_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;
const MASK_NONCE_RE = /^[A-Za-z0-9+/]{21}[AQgw]==$/;
const MASK_FIELDS = ['n', 'c', 's', 'e'];
const isSafeCount = (n) => Number.isSafeInteger(n) && n >= 0;

function hasMaskOrNone(i) {
  const present = MASK_FIELDS.filter((field) => i[field] !== undefined).length;
  if (present === 0) return true;
  return present === MASK_FIELDS.length && typeof i.n === 'string' && MASK_NONCE_RE.test(i.n)
    && CLASSES.includes(i.c) && isSafeCount(i.s) && isSafeCount(i.e);
}
const isCount = (n) => Number.isSafeInteger(n) && n > 0;
const isCell = (cell) => Number.isInteger(cell) && cell >= 0 && cell < IMAGE_CELLS;

const isKeptImage = (i) => i !== null && typeof i === 'object'
  && typeof i.id === 'string' && MEDIA_ID_RE.test(i.id)
  && MEDIA_MIME_TYPES.includes(i.mime)
  && isCount(i.b) && isCount(i.w) && isCount(i.h)
  && typeof i.k === 'string' && IMAGE_KEY_RE.test(i.k)
  && (i.cell === undefined || isCell(i.cell))
  && (i.z === undefined || isBlobLength(i.z))
  && (i.o === undefined || i.o === 1)
  && hasMaskOrNone(i);

function isEntryBody(m) {
  const kinds = [m.w !== undefined, m.k !== undefined, m.r !== undefined, m.i !== undefined].filter(Boolean).length;
  if (kinds !== 1) return false;
  if (m.w !== undefined) return typeof m.w === 'string' && Number.isFinite(m.x);
  if (m.k !== undefined) return isSealedCopy(m.k) && isOptionalExpiry(m.x);
  if (m.i !== undefined) return isKeptImage(m.i) && isOptionalExpiry(m.x);
  return isKeptReaction(m.r) && isOptionalExpiry(m.x);
}

const keptImageOf = ({
  id, mime, b, w, h, k, cell, z, n, c, s, e, o,
}) => ({
  id, mime, b, w, h, k, ...(cell === undefined || z === undefined ? {} : { cell, z }), ...(n === undefined ? {} : {
    n, c, s, e,
  }),
  ...(o === 1 ? { o } : {}),
});

const isEntry = (m) => m && typeof m.c === 'string' && (m.d === 'in' || m.d === 'out')
  && isEntryBody(m) && Number.isFinite(m.at)
  && (m.s === undefined || m.s === 'sent' || m.s === 'delivered')
  && (m.g === undefined || typeof m.g === 'string');

const isKeptTarget = (t) => typeof t === 'string' && t.length > 0 && t.length <= MAX_REACTION_TARGET_CHARS;

const isRouteMark = (o) => typeof o === 'string' && /^[a-z0-9-]{1,16}$/.test(o);

export function fitHistory(history) {
  const messages = (history?.messages ?? []).filter(isEntry).map(({
    c, d, w, k, r, i, at, x, s, g, o, t,
  }) => ({
    c,
    d,
    ...(r ? { r: { target: r.target, gesture: r.gesture } } : {}),
    ...(i ? { i: keptImageOf(i) } : {}),
    ...(w !== undefined ? { w } : {}),
    ...(k ? { k: { v: 1, data: k.data }, ...(isKeptTarget(t) ? { t } : {}) } : {}),
    at,
    ...(x === undefined ? {} : { x }),
    ...(s ? { s } : {}),
    ...(g ? { g } : {}),
    ...(isRouteMark(o) ? { o } : {}),
  }));
  const budget = HISTORY_RECORD_BYTES - JSON.stringify(emptyHistory()).length;
  let used = 0;
  let first = messages.length;
  while (first > 0) {
    const size = JSON.stringify(messages[first - 1]).length + 1;
    if (used + size > budget) break;
    used += size;
    first -= 1;
  }
  return { v: 1, messages: messages.slice(first) };
}

const aesKey = (bytes, usage) => crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [usage]);

async function sealHistory(vaultKey, history) {
  const plaintext = padExactly(JSON.stringify(fitHistory(history)), HISTORY_RECORD_BYTES, 'history');
  return { phoenician: 1, type: HISTORY_TYPE, ...(await encryptVault(vaultKey, plaintext)) };
}

async function openHistory(vaultKey, raw, hardware) {
  if (!raw || raw.type !== HISTORY_TYPE || !vaultKey) return null;
  try {
    let plaintext;
    if (hardware && raw.hw) {
      let blob = null;
      try {
        blob = fromBase64(await decryptVault(vaultKey, raw.hk));
      } catch {
        // same work as a normal unlock: unwrap a dummy blob below (duress)
      }
      const dataKey = unwrapDataKey(hardware, blob?.length === HARDWARE_BLOB_BYTES ? blob : new Uint8Array(HARDWARE_BLOB_BYTES))
        ?? crypto.getRandomValues(new Uint8Array(32));
      try {
        plaintext = new TextDecoder().decode(await crypto.subtle.decrypt(
          { name: 'AES-GCM', iv: fromBase64(raw.iv ?? '') }, await aesKey(dataKey, 'decrypt'), fromBase64(raw.ciphertext ?? ''),
        ));
      } finally {
        dataKey.fill(0);
      }
    } else {
      if (raw.hw) return null;
      plaintext = await decryptVault(vaultKey, raw);
    }
    const parsed = JSON.parse(plaintext);
    return { v: 1, messages: Array.isArray(parsed?.messages) ? parsed.messages.filter(isEntry) : [] };
  } catch (err) {
    if (err?.code === KEY_STORE_NO_ANSWER) throw err;
    return null;
  }
}

export const emptyVault = () => ({ v: 1, files: [], devices: [] });

const isVaultFile = (f) => f && typeof f.id === 'string' && MEDIA_MIME_TYPES.includes(f.mime)
  && [f.b, f.w, f.h, f.at].every((n) => Number.isSafeInteger(n) && n >= 0)
  && isCell(f.cell) && isBlobLength(f.z) && typeof f.k === 'string'
  && (f.o === undefined || f.o === 1);

const isVaultDevice = (d) => d && typeof d.name === 'string' && VAULT_DEVICE_NAME.test(d.name)
  && typeof d.card === 'string' && d.card.length <= MAX_DEVICE_CARD_CHARS && Number.isSafeInteger(d.at) && d.at >= 0;

function fitVault(vault) {
  const files = (vault?.files ?? []).filter(isVaultFile).slice(0, VAULT_FILES).map(({
    id, mime, b, w, h, k, cell, z, at, o,
  }) => ({
    id, mime, b, w, h, k, cell, z, at, ...(o === 1 ? { o } : {}),
  }));
  const devices = (vault?.devices ?? []).filter(isVaultDevice).slice(0, VAULT_DEVICES).map(({ name, card, at }) => ({ name, card, at }));
  return { v: 1, files, devices };
}

async function sealVault(vaultKey, vault) {
  const plaintext = padExactly(JSON.stringify(fitVault(vault)), VAULT_RECORD_BYTES, 'vault');
  return { phoenician: 1, type: VAULT_TYPE, ...(await encryptVault(vaultKey, plaintext)) };
}

async function openVault(vaultKey, raw) {
  if (!raw || raw.type !== VAULT_TYPE || !vaultKey) return null;
  try {
    return fitVault(JSON.parse(await decryptVault(vaultKey, raw)));
  } catch {
    return null;
  }
}

async function sealContainer(vaultKey, record) {
  return { phoenician: 1, type: CONTAINER_TYPE, ...(await encryptVault(vaultKey, sealContainerRecord(record))) };
}

async function openContainerField(vaultKey, raw) {
  if (!raw || raw.type !== CONTAINER_TYPE || !vaultKey) return null;
  try {
    return openContainerRecord(await decryptVault(vaultKey, raw));
  } catch {
    return null;
  }
}

async function sealExtraFields(vaultKey, records, identities, history, groups, vault, container) {
  const fields = {};
  for (const { driver, field } of records) fields[field] = await sealIdentity(vaultKey, driver, identities.get(field));
  fields.history = await sealHistory(vaultKey, history);
  fields.groups = await sealGroups(vaultKey, groups);
  fields.vault = await sealVault(vaultKey, vault);
  if (container) fields.container = await sealContainer(vaultKey, container);
  return { fields };
}

async function writeEnveloped(dataDir, slotId, doc, envelope) {
  const sealed = await envelope.seal(doc);
  const written = await writeSlot(dataDir, slotId, sealed.doc);
  sealed.commit();
  return written;
}

async function writeExtras(dataDir, slotId, vaultKey, records, identities, history, groups, vault, container, envelope) {
  const { fields } = await sealExtraFields(vaultKey, records, identities, history, groups, vault, container);
  const doc = await envelope.open(await readSlot(dataDir, slotId));
  await writeEnveloped(dataDir, slotId, { ...doc, ...fields }, envelope);
}

const slotGates = new Map();

function inSlotGate(dataDir, slotId, task) {
  const name = `${path.resolve(dataDir)}\n${slotId}`;
  const result = (slotGates.get(name) ?? Promise.resolve()).then(task);
  const tail = result.then(() => {}, () => {});
  slotGates.set(name, tail);
  tail.then(() => {
    if (slotGates.get(name) === tail) slotGates.delete(name);
  });
  return result;
}

const STORE_SETTERS = ['setBackend', 'setVaultKey', 'clearVaultKey'];

function gatedStore(rawStore, inGate, isLocked) {
  const gated = {};
  for (const [name, method] of Object.entries(rawStore)) {
    gated[name] = STORE_SETTERS.includes(name) ? method : (...args) => (isLocked()
      ? Promise.reject(new Error('session is locked'))
      : inGate(() => method(...args)));
  }
  return gated;
}

function bindStore(dataDir, slotId, vaultKey, envelope) {
  let held = null;
  const host = {
    listSlots: async () => (held ? [held] : Promise.all((await listSlots(dataDir)).map(async (slot) => (
      slot.id === slotId ? { ...slot, doc: await envelope.open(slot.doc) } : slot
    )))),
    createSlot: (doc) => createSlot(dataDir, doc),
    writeSlot: async (id, doc) => {
      if (held && id === slotId) {
        held = { id, doc };
        return doc;
      }
      return id === slotId ? writeEnveloped(dataDir, id, doc, envelope) : writeSlot(dataDir, id, doc);
    },
  };
  const store = createStore();
  store.setBackend(createHostBackend(host, { slotId }));
  store.setVaultKey(vaultKey);
  const inOneWrite = async (fn) => {
    held = { id: slotId, doc: await envelope.open(await readSlot(dataDir, slotId)) };
    try {
      const result = await fn();
      await writeEnveloped(dataDir, slotId, held.doc, envelope);
      return result;
    } finally {
      held = null;
    }
  };
  const updateContacts = async (updates) => {
    if (updates.length === 0) return [];
    return inOneWrite(async () => {
      const updated = [];
      for (const { id, patch } of updates) updated.push(await store.updateContact(id, patch));
      return updated;
    });
  };
  return { ...store, updateContacts };
}

function zeroState(state) {
  for (const value of Object.values(state ?? {})) if (value instanceof Uint8Array) value.fill(0);
}

function cellReferences(history) {
  const references = new Map();
  for (const m of history.messages) {
    if (m.i?.cell === undefined) continue;
    const held = references.get(m.i.cell);
    if (held === undefined || m.at < held.at) references.set(m.i.cell, { at: m.at, conversation: m.c });
  }
  return references;
}

function createCellClaims(now, initialHistory) {
  let saved = cellReferences(initialHistory);
  const claimedSinceSave = new Map();
  const holder = (cell) => claimedSinceSave.get(cell) ?? saved.get(cell);
  return {
    claim(conversation) {
      let cell = -1;
      for (let candidate = 0; candidate < IMAGE_CELLS && cell < 0; candidate += 1) {
        if (!holder(candidate)) cell = candidate;
      }
      if (cell < 0) {
        let oldest = Infinity;
        for (let candidate = 0; candidate < IMAGE_CELLS; candidate += 1) {
          const held = holder(candidate);
          if (held.conversation === conversation && held.at < oldest) {
            oldest = held.at;
            cell = candidate;
          }
        }
      }
      if (cell < 0) return null;
      claimedSinceSave.set(cell, { at: now(), conversation });
      return cell;
    },
    saved(history) {
      saved = cellReferences(history);
      for (const cell of saved.keys()) claimedSinceSave.delete(cell);
    },
    release: (cell) => claimedSinceSave.delete(cell),
  };
}

function makeSession({
  dataDir, slotId, store: rawStore, vaultKey, drivers, halves, identities: initialIdentities, freshFields, history: initialHistory, groups: initialGroups, vault: initialVault, containerRecord: initialContainerRecord = null, containerFile = null, containerState = 'none', envelope, ring, now, kdf,
}) {
  const records = recordSlots(halves, drivers);
  let key = vaultKey;
  let identities = new Map(initialIdentities);
  let history = fitHistory(initialHistory);
  let groups = structuredClone(initialGroups);
  let vault = fitVault(initialVault);
  let containerRecord = initialContainerRecord;
  const inGate = (task) => inSlotGate(dataDir, slotId, task);
  const store = gatedStore(rawStore, inGate, () => key === null);
  let writes = Promise.resolve();
  const queued = (fn) => {
    const result = writes.then(fn);
    writes = result.catch(() => {});
    return result;
  };
  const writesSettled = async () => {
    for (let tail = null; tail !== writes;) {
      tail = writes;
      await tail;
    }
  };
  const requireKey = () => {
    if (!key) throw new Error('session is locked');
  };
  const requireDriver = (id) => {
    if (!drivers.some((driver) => driver.id === id)) throw new Error(`session: no driver ${JSON.stringify(id)}`);
  };
  const write = (nextIdentities, nextVault = vault, nextContainer = containerRecord) => {
    const sealing = [key, records, nextIdentities, history, groups, nextVault, nextContainer];
    return inGate(() => writeExtras(dataDir, slotId, ...sealing, envelope));
  };
  const claims = createCellClaims(now, history);
  let cellFile = null;
  const openCells = () => {
    cellFile ??= openImageCells(dataDir, slotId).catch((error) => {
      cellFile = null;
      throw error;
    });
    return cellFile;
  };
  const whileUnlocked = (fn, locked = undefined) => queued(async () => (key ? fn(await openCells()) : locked));
  const imageCells = Object.freeze({
    claim: (conversation) => claims.claim(conversation),
    read: (cell, length) => whileUnlocked((cells) => cells.read(cell, length), null),
    write: (cell, blob) => whileUnlocked((cells) => cells.write(cell, blob)),
    wipe: (cell) => whileUnlocked(async (cells) => {
      await cells.wipe(cell);
      claims.release(cell);
    }),
  });
  const closeCells = () => {
    const closing = cellFile;
    cellFile = null;
    return closing ? closing.then((cells) => cells.close()).catch(() => {}) : Promise.resolve();
  };
  let vaultFile = null;
  const openVaultCells = () => {
    vaultFile ??= openImageCells(dataDir, slotId, VAULT_CELLS_DIR).catch((error) => {
      vaultFile = null;
      throw error;
    });
    return vaultFile;
  };
  const closeVaultCells = () => {
    const closing = vaultFile;
    vaultFile = null;
    return closing ? closing.then((cells) => cells.close()).catch(() => {}) : Promise.resolve();
  };
  const vaultEntry = (id) => {
    const file = vault.files.find((f) => f.id === id);
    if (!file) throw Object.assign(new Error('No such Vault file.'), { code: 'NO_SUCH_FILE' });
    return file;
  };
  const vaultView = ({
    id, mime, b, w, h, at, o,
  }) => ({
    id, mime, bytes: b, w, h, at, exportable: o === 1,
  });
  const vaultStore = Object.freeze({
    list: () => queued(async () => (key ? vault.files.map(vaultView) : [])),
    devices: () => queued(async () => (key ? vault.devices.map(({ name, card, at }) => ({ name, card, at })) : [])),
    addDevice: ({
      name, card, at, replace = false,
    }) => queued(async () => {
      requireKey();
      if (typeof name !== 'string' || !VAULT_DEVICE_NAME.test(name)) throw Object.assign(new Error('A device name is lowercase letters, digits and dashes, up to 32.'), { code: 'BAD_DEVICE_NAME' });
      if (typeof card !== 'string' || card.length > MAX_DEVICE_CARD_CHARS) throw Object.assign(new Error('That is not a device card.'), { code: 'BAD_CARD' });
      const existing = vault.devices.find((d) => d.name === name);
      if (existing && !replace) throw Object.assign(new Error('A device with that name exists.'), { code: 'DEVICE_EXISTS' });
      if (!existing && vault.devices.length >= VAULT_DEVICES) throw Object.assign(new Error(`The Vault holds at most ${VAULT_DEVICES} devices.`), { code: 'DEVICES_FULL' });
      const others = vault.devices.filter((d) => d.name !== name);
      const next = { ...vault, devices: [...others, { name, card, at }] };
      await write(identities, next);
      vault = next;
    }),
    removeDevice: (name) => queued(async () => {
      requireKey();
      if (!vault.devices.some((d) => d.name === name)) throw Object.assign(new Error('No such device.'), { code: 'NO_SUCH_DEVICE' });
      const next = { ...vault, devices: vault.devices.filter((d) => d.name !== name) };
      await write(identities, next);
      vault = next;
    }),
    add: ({
      mime, bytes, w, h, at, exportable,
    }) => queued(async () => {
      requireKey();
      if (vault.files.length >= VAULT_FILES) throw Object.assign(new Error('The Vault is full.'), { code: 'VAULT_FULL' });
      const used = new Set(vault.files.map((f) => f.cell));
      let cell = 0;
      while (used.has(cell)) cell += 1;
      const fileKey = generateMediaKey();
      const blob = await sealMedia(fileKey, { mime, bytes });
      await (await openVaultCells()).write(cell, blob);
      const file = {
        id: newMediaId(), mime, b: bytes.length, w, h, k: toBase64(fileKey), cell, z: blob.length, at, ...(exportable === true ? { o: 1 } : {}),
      };
      fileKey.fill(0);
      const next = { ...vault, files: [...vault.files, file] };
      await write(identities, next);
      vault = next;
      return file.id;
    }),
    read: (id) => queued(async () => {
      requireKey();
      const file = vaultEntry(id);
      const blob = await (await openVaultCells()).read(file.cell, file.z);
      if (!blob) throw Object.assign(new Error('The Vault file could not be read.'), { code: 'CORRUPT' });
      return openMedia(fromBase64(file.k), blob);
    }),
    remove: (id) => queued(async () => {
      requireKey();
      const file = vaultEntry(id);
      const next = { ...vault, files: vault.files.filter((f) => f !== file) };
      await write(identities, next);
      vault = next;
      await (await openVaultCells()).wipe(file.cell);
    }),
  });
  let containerWork = Promise.resolve();
  const containerQueued = (fn) => {
    const result = containerWork.then(fn);
    containerWork = result.catch(() => {});
    return result;
  };
  const containerFiles = containerFile?.store({
    record: containerRecord,
    now,
    saveRecord: (next) => queued(async () => {
      requireKey();
      await write(identities, vault, next);
      containerRecord = next;
    }),
  });
  const inContainer = (name, locked) => (...args) => containerQueued(async () => {
    if (!key && locked !== undefined) return locked;
    requireKey();
    return containerFiles[name](...args);
  });
  const containerStore = containerFiles ? Object.freeze({
    size: inContainer('size'),
    free: inContainer('free'),
    list: inContainer('list', []),
    add: inContainer('add'),
    addSealed: inContainer('addSealed'),
    read: inContainer('read'),
    body: inContainer('body'),
    identity: inContainer('identity'),
    openingIdentities: inContainer('openingIdentities'),
    upgradeIdentity: inContainer('upgradeIdentity'),
    remove: inContainer('remove'),
    index: inContainer('index'),
    saveIndex: inContainer('saveIndex'),
    beginTransfer: inContainer('beginTransfer'),
    writeTransfer: inContainer('writeTransfer'),
    saveTransfer: inContainer('saveTransfer'),
    finishTransfer: inContainer('finishTransfer'),
    dropTransfer: inContainer('dropTransfer'),
  }) : null;
  const closeContainer = () => containerQueued(() => containerFile?.close());
  const historySnapshot = () => ({ v: 1, messages: history.messages.map((m) => ({ ...m })) });
  const identityOf = (half, id) => {
    requireDriver(id);
    return key ? identities.get(recordField(half, id)) : null;
  };
  const freshOf = (half, id) => {
    requireDriver(id);
    return freshFields.has(recordField(half, id));
  };
  const saveIdentityOf = (half, id, state) => queued(async () => {
    requireKey();
    requireDriver(id);
    const next = new Map(identities).set(recordField(half, id), state);
    await write(next);
    identities = next;
  });
  const session = {
    slotId,
    store,
    dataDir,
    ring,
    identity: (id) => identityOf('direct', id),
    fresh: (id) => freshOf('direct', id),
    get history() { return historySnapshot(); },
    get groups() { return structuredClone(groups); },
    get locked() { return key === null; },
    imageCells,
    vault: vaultStore,
    container: containerStore,
    containerState,
    saveIdentity: (id, state) => saveIdentityOf('direct', id, state),
    forHalf(name) {
      if (!halves.includes(name)) throw new RangeError(`session: no half ${JSON.stringify(name)}`);
      return Object.freeze({
        half: name,
        identity: (id) => identityOf(name, id),
        fresh: (id) => freshOf(name, id),
        saveIdentity: (id, state) => saveIdentityOf(name, id, state),
        get history() { return session.history; },
        get groups() { return session.groups; },
        saveHistory: (next) => session.saveHistory(next),
        saveGroups: (next) => session.saveGroups(next),
        imageCells,
        vault: vaultStore,
        container: containerStore,
        containerState,
        slotId,
        store,
        dataDir,
        ring,
        lock: () => session.lock(),
        get locked() { return session.locked; },
      });
    },
    saveHistory: (next) => queued(async () => {
      requireKey();
      history = fitHistory(next);
      await write(identities);
      claims.saved(history);
      return historySnapshot();
    }),
    saveGroups: (next) => queued(async () => {
      requireKey();
      if (!groupsFitRecord(next)) throw new Error('groups record too large');
      groups = structuredClone(next);
      await write(identities);
    }),
    changeCredentials: ({ currentPin, normalPin = null, duressPin }) => queued(async () => {
      requireKey();
      return inGate(async () => {
        requireKey();
        const result = await changeCredentials(dataDir, {
          slotId,
          store: rawStore,
          currentPin,
          normalPin,
          duressPin,
          kdf,
          sealExtras: (newKey) => {
            requireKey();
            return sealExtraFields(newKey, records, identities, history, groups, vault, containerRecord);
          },
          slotIo: {
            readSlot: async (id) => envelope.open(await readSlot(dataDir, id)),
            writeSlot: (id, doc) => writeEnveloped(dataDir, id, doc, envelope),
          },
        });
        if (result.outcome !== 'changed') return false;
        requireKey();
        key = result.vaultKey;
        return true;
      });
    }),
    async destroy(pin, { stop = async () => {} } = {}) {
      requireKey();
      const result = await deleteProfile(dataDir, {
        slotId,
        pin,
        beforeDelete: async () => {
          await stop();
          await closeContainer();
          await writesSettled();
          await removeContainer(dataDir, slotId);
          await closeCells();
          await closeVaultCells();
          await removeImageCells(dataDir, slotId);
          await removeImageCells(dataDir, slotId, VAULT_CELLS_DIR);
          for (const driver of drivers) await driver.deleteData?.({ dataDir, slotId });
          await inGate(() => {
            envelope.discard();
            key = null;
          });
        },
      });
      if (result.outcome === 'deleted') await session.lock();
      return result;
    },
    lock() {
      const retired = identities;
      key = null;
      identities = new Map();
      history = emptyHistory();
      groups = [];
      vault = emptyVault();
      containerRecord = null;
      closeContainer();
      queued(closeCells);
      queued(closeVaultCells);
      return inGate(() => {
        rawStore.clearVaultKey();
        for (const state of retired.values()) zeroState(state);
        envelope.forget();
      });
    },
  };
  return session;
}

function sameSecret(a, b) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  return diff === 0;
}

async function ensureProfileCells(dataDir, slotId) {
  await ensureImageCells(dataDir, slotId);
  await ensureImageCells(dataDir, slotId, VAULT_CELLS_DIR);
}

async function ringFileExists(dataDir) {
  try {
    await fs.access(path.join(dataDir, RING_FILE));
    return true;
  } catch {
    return false;
  }
}

export const oldRingTendDue = ({ rooms, slotEntries, ringPresent }) => !rooms || slotEntries || ringPresent;

async function hasSlotEntries(dataDir) {
  try {
    return (await fs.readdir(path.join(dataDir, 'slots'))).length > 0;
  } catch {
    return false;
  }
}

const tryAgainWhenNotAnswered = (err) => (err?.code === KEY_STORE_NO_ANSWER ? new RoomUnlockError(ROOM_UNLOCK_REFUSALS.error) : err);

function memoryHost(slot) {
  let doc = structuredClone(slot.doc);
  return {
    listSlots: async () => [{ id: slot.id, doc }],
    createSlot: async () => { throw new Error('migration: no slot is created'); },
    writeSlot: async (id, next) => {
      doc = { ...next, seq: doc.seq + 1 };
      return doc;
    },
  };
}

async function openOldInMemory(decision, records, hardware) {
  const { slot, vaultKey } = decision;
  const duress = decision.outcome === 'duress';
  const envelope = createEnvelope(hardware);
  // the unlock skips an unreadable field as before (duress): docs/DESIGN.md "Hardware envelope"
  const doc = await envelope.skipUnreadableDuring(() => envelope.open(slot.doc));
  envelope.forget();
  const identities = [];
  for (const { driver, field, half } of records) {
    identities.push({ half, driver, state: await openIdentity(vaultKey, driver, doc[field]) });
  }
  const history = await openHistory(vaultKey, doc.history, hardware);
  const groups = await openGroups(vaultKey, doc.groups);
  const vault = await openVault(vaultKey, doc.vault);
  const store = createStore();
  store.setBackend(createHostBackend(memoryHost({ id: slot.id, doc }), { slotId: slot.id }));
  store.setVaultKey(vaultKey);
  // identical work on both branches (duress): docs/DESIGN.md "Migration of an old profile"
  if (duress) {
    await store.panicWipe({ resealProfile: true });
  } else {
    await store.migrateContactsToVault(securityToPersist(slot.doc.security, decision.newVaultSalt), { resealProfile: true });
  }
  const contacts = await store.getContacts();
  const name = await store.getProfileName();
  const historyKey = await store.getHistoryKey();
  const hasDuress = await store.getDuressState();
  const restore = oldRestore(slot.doc.security, duress);
  if (duress) return { restore };
  return {
    identities, history, groups, vault, contacts, name, historyKey, hasDuress, restore,
  };
}

function roomsByDefault({ hardware, keystore }) {
  if (hardware !== null) return keystore !== null;
  return process.platform === 'linux';
}

function roomSideFor(rooms, {
  dataDir, hardware, keystore, drivers, halves, kdf, oldRing,
}) {
  if (rooms === false || rooms === null) return null;
  if (rooms === undefined && !roomsByDefault({ hardware, keystore })) return null;
  const onAndroid = hardware !== null && keystore !== null;
  const device = rooms?.files ? {} : (onAndroid ? androidRoomDevice(dataDir, { keystore, oldRing }) : linuxRoomDevice(dataDir, { oldRing }));
  return createRoomProfiles({
    oldRing,
    ...(onAndroid ? { sealSource: oldRing } : {}),
    ...device,
    ...(rooms ?? {}),
    dataDir,
    drivers,
    halves,
    ...(kdf ? { kdf } : {}),
    slotTaken: async (pin) => (await scanProfiles(dataDir, pin)).outcome !== 'reject',
  });
}

export async function openProfiles(dataDir, {
  drivers, hardware = null, keystore = null, halves = ['direct'], now = Date.now, kdf, containerBlocks = null, rooms,
} = {}) {
  if (typeof dataDir !== 'string' || dataDir === '') throw new Error('openProfiles: dataDir is required');
  const builds = checkDrivers(drivers);
  const openHalves = checkHalves(halves);
  const records = recordSlots(openHalves, builds);
  const dir = await openDataDir(dataDir);
  await rollBackRekey(dataDir);
  const ring = await openRing(dataDir, hardware);
  const answeredRing = () => {
    if (!ring.answered) throw keyStoreNoAnswer();
    return ring.get();
  };
  const liveOldRing = async () => ((await ringFileExists(dataDir)) ? answeredRing() : null);
  const roomSide = roomSideFor(rooms, {
    dataDir, hardware, keystore, drivers: builds, halves: openHalves, kdf, oldRing: liveOldRing,
  });
  await roomSide?.start().catch(() => null);
  const tendOldRing = async () => {
    if (roomSide && !oldRingTendDue({ rooms: true, slotEntries: await hasSlotEntries(dataDir), ringPresent: await ringFileExists(dataDir) })) return false;
    return ring.tend(now());
  };
  const tendRing = () => Promise.all([
    tendOldRing().catch(() => false),
    roomSide?.tend().catch(() => false),
  ]);
  await tendRing();
  const ringTimer = setInterval(tendRing, RING_TEND_INTERVAL_MS);
  ringTimer.unref?.();

  let lastOpened = null;
  const collision = () => Object.assign(new Error('Choose different PINs.'), { code: 'PROFILE_COLLISION' });

  async function roomsTake(pins) {
    let taken = false;
    for (const pin of pins) if (await roomSide.taken(pin)) taken = true;
    return taken;
  }

  async function createRoom({
    normalPin, duressPin, name, containerBytes, bound,
  }) {
    if (!roomSide || duressPin !== null || containerBytes !== undefined) throw new Error('create: a room takes one PIN and no container');
    const slotTaken = (await scanProfiles(dataDir, normalPin)).outcome !== 'reject';
    const roomTaken = await roomSide.taken(normalPin, { bound });
    if (slotTaken || roomTaken) throw collision();
    lastOpened = null;
    await roomSide.create({ pin: normalPin, name: name ?? '', bound });
    const opened = await roomSide.attempt(normalPin, { bound });
    if (!opened.session) throw refusalOf(opened.screen) ?? new Error('create: the new room did not open');
    return opened.session;
  }

  async function openDecided(decision, keyStore, { rewriteContainer = true, unlocking = false } = {}) {
    const { slot } = decision;
    const hasContainer = Object.hasOwn(slot.doc, 'container');
    let recordBytes = CONTAINER_SIZES[0];
    const containerFile = hasContainer ? await openContainer(dataDir, slot.id, { blocks: containerBlocks }).catch((error) => {
      if (CONTAINER_SIZES.includes(error?.bytes)) recordBytes = error.bytes;
      return null;
    }) : null;
    if (containerFile) recordBytes = containerFile.bytes;
    try {
      return await openWithContainer(decision, keyStore, {
        hasContainer, containerFile, recordBytes, rewriteContainer, unlocking,
      });
    } catch (error) {
      containerFile?.close();
      throw error;
    }
  }

  async function openWithContainer(decision, keyStore, {
    hasContainer, containerFile, recordBytes, rewriteContainer, unlocking,
  }) {
    const { slot, vaultKey } = decision;
    const envelope = createEnvelope(keyStore);
    const store = bindStore(dataDir, slot.id, vaultKey, envelope);
    const openSlotFields = async () => {
      const current = await readSlot(dataDir, slot.id);
      if (JSON.stringify(current.security) !== JSON.stringify(slot.doc.security)) throw new Error('unlock: a profile changed under the check');
      const doc = await envelope.open(current);

      // identical work on both branches (duress): docs/DESIGN.md "Session"
      const candidates = [];
      for (const { driver, field } of records) {
        const fresh = await driver.mintIdentity();
        const stored = await openIdentity(vaultKey, driver, doc[field]);
        candidates.push({ field, fresh, stored });
      }
      const freshHistory = emptyHistory();
      const storedHistory = await openHistory(vaultKey, doc.history, keyStore);
      const freshGroups = [];
      const storedGroups = await openGroups(vaultKey, doc.groups);
      const freshVault = emptyVault();
      const storedVault = await openVault(vaultKey, doc.vault);
      const freshContainer = hasContainer ? await newContainerRecord({ bytes: recordBytes }) : null;
      const storedContainer = hasContainer ? await openContainerField(vaultKey, doc.container) : null;

      await ensureProfileCells(dataDir, slot.id);
      const duress = decision.outcome === 'duress';
      if (duress) {
        await store.panicWipe({ resealProfile: true });
      } else {
        await store.migrateContactsToVault(securityToPersist(slot.doc.security, decision.newVaultSalt), { resealProfile: true });
      }
      const identities = new Map();
      const freshFields = new Set();
      for (const { field, fresh, stored } of candidates) {
        const state = duress ? fresh : stored ?? fresh;
        identities.set(field, state);
        if (state === fresh) freshFields.add(field);
      }
      const history = duress ? freshHistory : storedHistory ?? freshHistory;
      const groups = duress ? freshGroups : storedGroups ?? freshGroups;
      const vault = duress ? freshVault : storedVault ?? freshVault;
      const containerRecord = duress ? freshContainer : storedContainer ?? freshContainer;
      await writeExtras(dataDir, slot.id, vaultKey, records, identities, history, groups, vault, containerRecord, envelope);
      return {
        identities, freshFields, history, groups, vault, containerRecord,
      };
    };
    // the unlock skips an unreadable field as before (duress): docs/DESIGN.md "Hardware envelope"
    const opened = await inSlotGate(dataDir, slot.id, () => (unlocking ? envelope.skipUnreadableDuring(openSlotFields) : openSlotFields()));
    const {
      identities, freshFields, history, groups, vault, containerRecord,
    } = opened;
    if (rewriteContainer) await containerFile?.rewrite(containerRecord.root);
    else containerFile?.close();

    return {
      outcome: decision.outcome,
      session: makeSession({
        dataDir, slotId: slot.id, store, vaultKey, drivers: builds, halves: openHalves, identities, freshFields, history, groups, vault, containerRecord, containerFile: rewriteContainer ? containerFile : null, containerState: containerStateOf({ has: hasContainer, usable: containerFile !== null, held: rewriteContainer }), envelope, ring, now, kdf,
      }),
    };
  }

  return {
    dataDir,

    async listProfileIds() {
      const slots = await listProfileIds(dataDir);
      const roomIds = roomSide ? await roomSide.listed() : [];
      return [...slots, ...roomIds];
    },

    rooms: roomSide,

    bindingIds: () => (roomSide ? roomSide.bindingIds() : Promise.resolve([0])),

    async unlock(pin, { bound = null } = {}) {
      const result = await unlockBoth(pin, {
        bound,
        startRooms: roomSide && (() => roomSide.ready()),
        scanSlots: (typed) => scanProfiles(dataDir, typed),
        attemptRoom: roomSide && ((typed, options) => roomSide.attempt(typed, options)),
        async openSlot(decision) {
          if (roomSide && !Object.hasOwn(decision.slot.doc, 'container')) {
            const oldRing = answeredRing();
            const session = await roomSide.migrate({
              pin, id: decision.slot.id, duress: decision.outcome === 'duress', old: await openOldInMemory(decision, records, hardware), ring: oldRing, bound,
            });
            return { outcome: 'open', session, room: true };
          }
          const opened = await openDecided(decision, hardware, { unlocking: true });
          lastOpened = { slotId: decision.slot.id, outcome: decision.outcome };
          return opened;
        },
      }).catch((err) => { throw tryAgainWhenNotAnswered(err); });
      if (!result.room) return result;
      lastOpened = null;
      return { outcome: result.outcome, session: result.session };
    },

    screenLockAtUnlock: () => readScreenLockAtUnlock(dataDir),

    async rekey(entries, { screenLock, beforeWrite = async () => {} }) {
      const ids = await readableProfileIds(dataDir);
      const decisions = [];
      for (const entry of entries) decisions.push(await scanProfiles(dataDir, entry.currentPin));
      const opensItsProfile = (d) => d.outcome === 'normal'
        || (d.outcome === 'duress' && lastOpened?.outcome === 'duress' && lastOpened.slotId === d.slot.id);
      const matched = new Set(decisions.filter(opensItsProfile).map((d) => d.slot.id));
      if (entries.length !== ids.length || matched.size !== ids.length) return false;
      const fresh = entries.flatMap((entry) => (entry.duressPin ? [entry.normalPin, entry.duressPin] : [entry.normalPin]));
      const repeated = fresh.some((pin, i) => fresh.some((other, j) => j < i && sameSecret(pin, other)));
      const roomTaken = roomSide ? await roomsTake(fresh) : false;
      if (repeated || roomTaken) throw collision();

      await beforeWrite();
      for (const decision of decisions) {
        const doc = await readSlot(dataDir, decision.slot.id);
        if (JSON.stringify(doc.security) !== JSON.stringify(decision.slot.doc.security)) throw new Error('rekey: a profile changed under the check');
        decision.slot = { ...decision.slot, doc };
      }
      const heldCommits = [];
      const keyStore = hardware && {
        ...hardware,
        commit: (newBlob, previousBlob = null) => { heldCommits.push([Uint8Array.from(newBlob), previousBlob && Uint8Array.from(previousBlob)]); },
      };
      const journaled = ids.length > 0;
      if (journaled) await beginRekey(dataDir, ids);
      try {
        for (const [i, entry] of entries.entries()) {
          const { session } = await openDecided(decisions[i], keyStore, { rewriteContainer: false });
          try {
            const changed = await session.changeCredentials({
              currentPin: entry.currentPin, normalPin: entry.normalPin, duressPin: entry.duressPin ?? null,
            });
            if (!changed) throw new Error('rekey: a profile kept its credentials');
          } finally {
            await session.lock();
          }
        }
        await writeScreenLockAtUnlock(dataDir, screenLock);
        if (journaled) await commitRekey(dataDir);
      } catch (err) {
        if (journaled) await rollBackRekey(dataDir);
        if (hardware) for (const [made] of heldCommits) hardware.commit(new Uint8Array(ENVELOPE_BLOB_BYTES), made);
        throw tryAgainWhenNotAnswered(err);
      }
      if (hardware) for (const [made, previous] of heldCommits) hardware.commit(made, previous);
      return true;
    },

    async create({
      normalPin, duressPin = null, name, containerBytes, room = roomSide !== null && duressPin === null && containerBytes === undefined, bound = null,
    }) {
      if (containerBytes !== undefined && !CONTAINER_SIZES.includes(containerBytes)) throw new ContainerError('BAD_SIZE');
      if (roomSide && duressPin !== null && containerBytes === undefined) {
        throw Object.assign(new Error('create: with rooms on, the duress PIN is set after the profile is made'), { code: 'CREATE_WITH_DURESS' });
      }
      if (room) return createRoom({ normalPin, duressPin, name, containerBytes, bound });
      const pins = duressPin === null ? [normalPin] : [normalPin, duressPin];
      if (roomSide && await roomsTake(pins)) {
        for (const pin of pins) await scanProfiles(dataDir, pin);
        throw collision();
      }
      const { slotId } = await createProfile(dataDir, {
        normalPin, duressPin, name, kdf,
      });
      await ensureProfileCells(dataDir, slotId);
      await tendOldRing().catch(() => false);
      const { security } = await readSlot(dataDir, slotId);
      const { vaultKey } = await deriveUnlockVaultKey(normalPin, security);
      const envelope = createEnvelope(hardware);
      const store = bindStore(dataDir, slotId, vaultKey, envelope);
      const identities = new Map();
      for (const { driver, field } of records) identities.set(field, await driver.mintIdentity());
      const history = emptyHistory();
      const groups = [];
      const vault = emptyVault();
      const containerRecord = containerBytes === undefined ? null : await newContainerRecord({ bytes: containerBytes });
      if (containerRecord) {
        try {
          await createContainer(dataDir, slotId, containerBytes, { blocks: containerBlocks });
        } catch (error) {
          try {
            await removeImageCells(dataDir, slotId);
            await removeImageCells(dataDir, slotId, VAULT_CELLS_DIR);
            await deleteProfile(dataDir, { slotId, pin: normalPin });
          } catch (cleanupError) {
            error.cleanupError = cleanupError;
          }
          throw error;
        }
      }
      await writeExtras(dataDir, slotId, vaultKey, records, identities, history, groups, vault, containerRecord, envelope);
      const containerFile = containerRecord ? await openContainer(dataDir, slotId, { blocks: containerBlocks }) : null;
      lastOpened = { slotId, outcome: 'normal' };
      return makeSession({
        dataDir, slotId, store, vaultKey, drivers: builds, halves: openHalves, identities, freshFields: new Set(identities.keys()), history, groups, vault, containerRecord, containerFile, containerState: containerStateOf({ has: containerFile !== null, usable: true, held: true }), envelope, ring, now, kdf,
      });
    },

    close: () => {
      clearInterval(ringTimer);
      ring.close();
      return dir.close();
    },
  };
}
