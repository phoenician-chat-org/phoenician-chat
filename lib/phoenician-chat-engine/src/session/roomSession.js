import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { createStore } from '../../lib/phoenician-core/js/lib/store.js';
import { ROOM_BLOCK_PAYLOAD_BYTES, ROOM_CELL_STATE } from '../../lib/phoenician-core/js/lib/room.js';
import { fromBase64, toBase64, utf8Bytes } from '../../lib/phoenician-core/js/lib/bytes.js';
import { generateMediaKey, newMediaId, openMedia, sealMedia } from '../../lib/phoenician-core/js/core/media.js';
import { MAX_DEVICE_CARD_CHARS } from '../../lib/phoenician-core/js/lib/seal.js';
import {
  ROOM_SESSION_FORMAT, RoomStateError, openRoomSession, packRoomSession, restoreDuressOf, roomContactRestBytes, roomContactRestLength, roomInboxBytes,
  roomStreamBytes,
} from './roomState.js';
import { createInbox } from '../../lib/phoenician-core/js/lib/inbox.js';
import { CarriedChainError, convertCarriedChains, isCarriedContact } from './carriedChains.js';
import {
  databaseDir, databaseSaltsEqual, liveDatabaseSet, recordDatabaseSalts,
} from './roomDatabases.js';
import { ROOM_UNLOCK_SCREENS } from './roomUnlock.js';
import {
  HALVES, VAULT_DEVICES, VAULT_DEVICE_NAME, fitHistory, recordField,
} from './session.js';

export const ROOM_SAVE_BATCH_MS = 5_000;
export const ROOM_SAVE_FAILED = 'SAVE_FAILED';
export const ROOM_CELL_LENGTH_BYTES = 4;

const CONTACTS_KEY = 'phoenician.contacts';
const LOCKED = 'session is locked';

export class RoomSessionError extends Error {
  constructor(code, detail) {
    super(detail ? `${code}: ${detail}` : code);
    this.name = 'RoomSessionError';
    this.code = code;
  }
}

export function roomCellKinds(cellCount) {
  const images = Math.floor(cellCount / 2);
  return { images, vault: cellCount - images };
}

export function roomCellRoom(layout) {
  return layout.cellBlocks * ROOM_BLOCK_PAYLOAD_BYTES - ROOM_CELL_LENGTH_BYTES;
}

export function roomCellPayloads(blob, layout) {
  const whole = new Uint8Array(layout.cellBlocks * ROOM_BLOCK_PAYLOAD_BYTES);
  new DataView(whole.buffer).setUint32(0, blob.length);
  whole.set(blob, ROOM_CELL_LENGTH_BYTES);
  return Array.from({ length: layout.cellBlocks }, (_, k) => whole.slice(k * ROOM_BLOCK_PAYLOAD_BYTES, (k + 1) * ROOM_BLOCK_PAYLOAD_BYTES));
}

function cellBlob(bytes) {
  if (!bytes || bytes.length < ROOM_CELL_LENGTH_BYTES) return null;
  const length = new DataView(bytes.buffer, bytes.byteOffset, bytes.length).getUint32(0);
  return length <= bytes.length - ROOM_CELL_LENGTH_BYTES ? bytes.slice(ROOM_CELL_LENGTH_BYTES, ROOM_CELL_LENGTH_BYTES + length) : null;
}

function zeroBytesIn(value) {
  if (value instanceof Uint8Array) value.fill(0);
  else if (value && typeof value === 'object') for (const inner of Object.values(value)) if (inner instanceof Uint8Array) inner.fill(0);
}

export function wipeRoom(room) {
  for (const value of Object.values(room)) zeroBytesIn(value);
  for (const entry of room.state?.cells ?? []) zeroBytesIn(entry);
  room.state = null;
}

const jsonLength = (value) => utf8Bytes(JSON.stringify(value)).length;

export function fitRoomHistory(messages, room = roomStreamBytes('history')) {
  const kept = fitHistory({ v: 1, messages }).messages;
  let first = 0;
  let size = jsonLength(kept);
  while (size > room && first < kept.length) {
    size -= jsonLength(kept[first]) + (first < kept.length - 1 ? 1 : 0);
    first += 1;
  }
  return kept.slice(first);
}

export function fitRoomContact(contact, room = roomContactRestBytes()) {
  const length = roomContactRestLength(contact);
  if (length <= room) return contact;
  const cache = Array.isArray(contact.replayCache) ? [...contact.replayCache].sort((a, b) => a.ts - b.ts) : [];
  let over = length - room;
  let drop = 0;
  while (drop < cache.length && over > 0) {
    over -= jsonLength(cache[drop]) + (drop < cache.length - 1 ? 1 : 0);
    drop += 1;
  }
  const trimmed = cache.length > 0 ? { ...contact, replayCache: cache.slice(drop) } : contact;
  if (roomContactRestLength(trimmed) > room) {
    throw Object.assign(new RoomStateError('ROOM_RECORD_TOO_LARGE', `contact ${contact.id}`), {
      contactId: contact.id, heldRouteOffer: !!contact.pendingRouteOffer,
    });
  }
  return trimmed;
}

const fitsStream = (name, value) => jsonLength(value) <= roomStreamBytes(name);

function serialized() {
  let tail = Promise.resolve();
  return (fn) => {
    const result = tail.then(fn);
    tail = result.then(() => {}, () => {});
    return result;
  };
}

export async function makeRoomSession({
  unlock, store: roomStore, files, room, drivers, halves = HALVES, layout, ring = null, dataDir = '',
  batchMs = ROOM_SAVE_BATCH_MS, timers = { set: setTimeout, clear: clearTimeout },
  onFailure = () => {}, random = (n) => new Uint8Array(randomBytes(n)), slotTaken = async () => false,
  deadlines = null, oldRings = async () => [],
}) {
  const format = unlock.format ?? ROOM_SESSION_FORMAT;
  let restore = room.restore ?? null;
  delete room.restore;
  const values = openRoomSession(room.state);
  values.cells = values.cells.map((entry) => ({ ...entry }));
  const kinds = roomCellKinds(layout.cellCount);
  const cellRoom = roomCellRoom(layout);
  let locked = false;
  let dirty = false;
  let timer = null;
  const carried = new Map();
  let converting = null;
  let makingIdentities = null;
  let contacts = takeCarried(values.contacts.filter(Boolean));
  let history = values.history;
  let groups = values.groups;
  let vaultFiles = values.vaultIndex;
  let devices = values.devices;
  let inbox = values.inbox ?? createInbox();
  const staged = new Map();
  const claimed = new Set();
  let committedFree = new Set();
  const noteCommitted = (cells) => {
    committedFree = new Set(cells.flatMap((entry, i) => (entry.state === ROOM_CELL_STATE.free ? [i] : [])));
  };
  noteCommitted(values.cells);

  const identities = new Map();
  const freshFields = new Set();
  const identityEntries = new Map();
  for (const half of halves) {
    for (const driver of drivers) {
      const field = recordField(half, driver.id);
      const entry = values.identities.find((e) => e?.half === half && e?.driver === driver.id)
        ?? { half, driver: driver.id, make: true, dbKey: toBase64(random(32)) };
      let state = null;
      if (!entry.make && entry.identity !== undefined) {
        try {
          state = driver.decodeIdentity(entry.identity) ?? null;
        } catch {
          state = null;
        }
      }
      if (state === null) freshFields.add(field);
      else identities.set(field, state);
      identityEntries.set(field, { half, driver: driver.id, dbKey: entry.dbKey });
    }
  }

  const requireOpen = () => {
    if (locked) throw new Error(LOCKED);
  };
  const queued = serialized();
  const keptIdentities = values.identities.filter((e) => e && !identityEntries.has(recordField(e.half, e.driver)));

  function identityTable(field, state) {
    const entries = [];
    for (const [f, entry] of identityEntries) {
      const driver = drivers.find((d) => d.id === entry.driver);
      const held = f === field ? state : identities.get(f);
      entries.push(held === undefined ? { ...entry, make: true } : { ...entry, make: false, identity: driver.encodeIdentity(held) });
    }
    return [...entries, ...keptIdentities];
  }

  function takeCarried(list) {
    return list.map((contact) => {
      if (!isCarriedContact(contact)) return contact;
      const { carried: sets, ...rest } = contact;
      if (!sets) return { ...rest, pendingSeed: null };
      carried.set(contact.id, sets);
      return rest;
    });
  }

  function keepCarried(list) {
    const kept = list.map((contact) => {
      const { carried: ignored, ...rest } = contact;
      return isCarriedContact(rest) && !carried.has(rest.id) ? { ...rest, pendingSeed: null } : rest;
    });
    const still = new Set(kept.filter(isCarriedContact).map((c) => c.id));
    for (const id of [...carried.keys()]) if (!still.has(id)) carried.delete(id);
    return kept;
  }

  function packed() {
    const entries = identityTable(null, null);
    const contactTable = contacts.map((c) => (isCarriedContact(c) ? { ...c, carried: carried.get(c.id) } : c));
    return packRoomSession({
      ...values,
      contacts: contactTable,
      history,
      groups,
      vaultIndex: vaultFiles,
      devices,
      inbox,
      identities: entries,
    }, format);
  }

  function wipeMemory() {
    contacts = [];
    carried.clear();
    history = [];
    groups = [];
    vaultFiles = [];
    devices = [];
    for (const entry of inbox.entries) entry.bytes.fill(0);
    inbox = createInbox();
    for (const { key, blob } of staged.values()) {
      key.fill(0);
      blob.fill(0);
    }
    staged.clear();
    claimed.clear();
    for (const state of identities.values()) zeroBytesIn(state);
    identities.clear();
    identityEntries.clear();
    freshFields.clear();
    keptIdentities.length = 0;
    for (const entry of values.cells) zeroBytesIn(entry);
    for (const name of Object.keys(values)) values[name] = null;
    dropRestore();
    wipeRoom(room);
  }

  function dropRestore() {
    if (restore) zeroBytesIn(restore);
    restore = null;
  }

  function fail(err) {
    if (locked) return;
    locked = true;
    if (timer !== null) timers.clear(timer);
    timer = null;
    dirty = false;
    wipeMemory();
    onFailure({ code: ROOM_SAVE_FAILED, error: err });
  }

  async function commitInQueue() {
    if (locked || !dirty) return;
    dirty = false;
    try {
      values.databaseSalts = await recordDatabaseSalts({ files, id: room.id, rho: room.rho, salts: values.databaseSalts });
      const state = packed();
      const newCells = [...staged].map(([cell, { id, key, blob }]) => ({ cell, id, key, payloads: roomCellPayloads(blob, layout) }));
      const done = await unlock.save(room, state, { newCells });
      if (done.screen !== ROOM_UNLOCK_SCREENS.open) throw new RoomSessionError(ROOM_SAVE_FAILED, done.screen);
      for (const { cell } of newCells) staged.delete(cell);
      noteCommitted(room.state.cells);
    } catch (err) {
      fail(err);
    }
  }
  const commitNow = () => queued(commitInQueue);

  function adopt(next) {
    const opened = openRoomSession(next.state);
    for (const [name, value] of Object.entries(room)) if (name !== 'state' && next[name] !== value) zeroBytesIn(value);
    for (const entry of room.state?.cells ?? []) zeroBytesIn(entry);
    for (const entry of values.cells) zeroBytesIn(entry);
    for (const entry of inbox.entries) entry.bytes.fill(0);
    Object.assign(room, next);
    Object.assign(values, opened);
    values.cells = values.cells.map((entry) => ({ ...entry }));
    noteCommitted(values.cells);
    const held = new Map(carried);
    carried.clear();
    contacts = takeCarried(values.contacts.filter(Boolean));
    for (const id of carried.keys()) if (held.has(id)) carried.set(id, held.get(id));
    history = values.history;
    groups = values.groups;
    vaultFiles = values.vaultIndex;
    devices = values.devices;
    inbox = values.inbox ?? createInbox();
  }

  function stopTimer() {
    if (timer !== null) timers.clear(timer);
    timer = null;
  }

  async function fullCommitInSession(run) {
    requireOpen();
    return queued(async () => {
      requireOpen();
      stopTimer();
      await commitInQueue();
      requireOpen();
      const done = await run();
      if (done.screen === ROOM_UNLOCK_SCREENS.wrong) return false;
      if (done.screen === ROOM_UNLOCK_SCREENS.open) {
        adopt(done.room);
        return true;
      }
      const err = new RoomSessionError(ROOM_SAVE_FAILED, done.screen);
      if (!done.committing) throw err;
      fail(err);
      if (done.screen === ROOM_UNLOCK_SCREENS.corrupt) return true;
      throw err;
    });
  }

  async function changeCredentials({
    currentPin, normalPin = null, duressPin, bound = null,
  }) {
    const changed = await fullCommitInSession(() => unlock.change(room, {
      currentPin, normalPin, duressPin, slotTaken, bound,
    }));
    if (changed && duressPin !== undefined) dropRestore();
    return changed;
  }

  async function keepDuress({ pin, bound = null }) {
    requireOpen();
    if (!restore) return false;
    const kept = await fullCommitInSession(() => unlock.keepDuress(room, restore, { pin, bound, slotTaken }));
    if (kept) dropRestore();
    return kept;
  }

  async function destroy(pin, { stop = async () => {}, bound = null } = {}) {
    requireOpen();
    const tried = await queued(async () => {
      requireOpen();
      return unlock.opens(room, pin, { bound });
    });
    if (tried.screen === ROOM_UNLOCK_SCREENS.wrong) return { outcome: 'reject' };
    if (tried.screen !== ROOM_UNLOCK_SCREENS.open) throw new RoomSessionError(ROOM_SAVE_FAILED, tried.screen);
    const accepted = { id: room.id };
    await stop();
    return queued(async () => {
      stopTimer();
      dirty = false;
      const removed = await unlock.remove(accepted);
      if (!locked) {
        locked = true;
        wipeMemory();
      }
      if (removed.screen !== ROOM_UNLOCK_SCREENS.ready) throw new RoomSessionError(ROOM_SAVE_FAILED, removed.screen);
      return { outcome: 'deleted' };
    });
  }

  function markDirty() {
    requireOpen();
    dirty = true;
    timer ??= timers.set(() => {
      timer = null;
      commitNow();
    }, batchMs);
  }

  const writableCell = (cell) => committedFree.has(cell) && values.cells[cell].state === ROOM_CELL_STATE.free && !claimed.has(cell);

  function stageCell(cell, blob) {
    if (!claimed.has(cell) && !writableCell(cell)) throw new RoomSessionError('CELL_NOT_CLAIMED');
    if (!(blob instanceof Uint8Array) || blob.length > cellRoom) throw new RoomSessionError('TOO_LARGE');
    const id = random(16);
    const key = random(32);
    values.cells[cell] = { id, current: key, next: random(32), state: ROOM_CELL_STATE.referenced };
    staged.set(cell, { id, key, blob });
    claimed.delete(cell);
    markDirty();
  }

  async function readRoomCell(cell) {
    if (staged.has(cell)) return staged.get(cell).blob.slice();
    const entry = values.cells[cell];
    if (!entry || entry.state !== ROOM_CELL_STATE.referenced) return null;
    const read = await roomStore.read(room.id);
    return cellBlob(await roomStore.readCell(read, {
      rho: room.rho, cell, id: entry.id, key: entry.current,
    }));
  }

  function freeCell(cell) {
    claimed.delete(cell);
    if (staged.delete(cell)) {
      values.cells[cell] = { ...values.cells[cell], state: ROOM_CELL_STATE.free };
      return;
    }
    if (values.cells[cell]?.state === ROOM_CELL_STATE.referenced) {
      values.cells[cell] = { ...values.cells[cell], state: ROOM_CELL_STATE.free };
      markDirty();
    }
  }

  const imageCell = (cell) => {
    if (!Number.isInteger(cell) || cell < 0 || cell >= kinds.images) throw new RangeError('session: no such image cell');
    return cell;
  };
  const vaultCell = (cell) => kinds.images + cell;

  const imageCells = Object.freeze({
    claim: () => {
      if (locked) return null;
      for (let cell = 0; cell < kinds.images; cell += 1) {
        if (writableCell(cell)) {
          claimed.add(cell);
          return cell;
        }
      }
      return null;
    },
    read: (cell, length) => queued(async () => {
      if (locked) return null;
      const blob = await readRoomCell(imageCell(cell));
      return blob && blob.length === length ? blob : null;
    }),
    write: (cell, blob) => queued(async () => {
      requireOpen();
      stageCell(imageCell(cell), blob);
    }),
    wipe: (cell) => queued(async () => {
      requireOpen();
      freeCell(imageCell(cell));
    }),
  });

  const vaultEntry = (id) => {
    const file = vaultFiles.find((f) => f.id === id);
    if (!file) throw Object.assign(new Error('No such Vault file.'), { code: 'NO_SUCH_FILE' });
    return file;
  };
  const vault = Object.freeze({
    list: () => queued(async () => (locked ? [] : vaultFiles.map(({
      id, mime, b, w, h, at, o,
    }) => ({
      id, mime, bytes: b, w, h, at, exportable: o === 1,
    })))),
    devices: () => queued(async () => (locked ? [] : devices.map(({ name, card, at }) => ({ name, card, at })))),
    addDevice: ({
      name, card, at, replace = false,
    }) => queued(async () => {
      requireOpen();
      if (typeof name !== 'string' || !VAULT_DEVICE_NAME.test(name)) throw Object.assign(new Error('A device name is lowercase letters, digits and dashes, up to 32.'), { code: 'BAD_DEVICE_NAME' });
      if (typeof card !== 'string' || card.length > MAX_DEVICE_CARD_CHARS) throw Object.assign(new Error('That is not a device card.'), { code: 'BAD_CARD' });
      const existing = devices.find((d) => d.name === name);
      if (existing && !replace) throw Object.assign(new Error('A device with that name exists.'), { code: 'DEVICE_EXISTS' });
      if (!existing && devices.length >= VAULT_DEVICES) throw Object.assign(new Error(`The Vault holds at most ${VAULT_DEVICES} devices.`), { code: 'DEVICES_FULL' });
      devices = [...devices.filter((d) => d.name !== name), { name, card, at }];
      markDirty();
    }),
    removeDevice: (name) => queued(async () => {
      requireOpen();
      if (!devices.some((d) => d.name === name)) throw Object.assign(new Error('No such device.'), { code: 'NO_SUCH_DEVICE' });
      devices = devices.filter((d) => d.name !== name);
      markDirty();
    }),
    add: ({
      mime, bytes, w, h, at, exportable,
    }) => queued(async () => {
      requireOpen();
      let cell = -1;
      for (let c = 0; c < kinds.vault && cell < 0; c += 1) if (writableCell(vaultCell(c))) cell = c;
      if (cell < 0) throw Object.assign(new Error('The Vault is full.'), { code: 'VAULT_FULL' });
      const fileKey = generateMediaKey();
      const blob = await sealMedia(fileKey, { mime, bytes });
      stageCell(vaultCell(cell), blob);
      const file = {
        id: newMediaId(), mime, b: bytes.length, w, h, k: toBase64(fileKey), cell, z: blob.length, at, ...(exportable === true ? { o: 1 } : {}),
      };
      fileKey.fill(0);
      vaultFiles = [...vaultFiles, file];
      return file.id;
    }),
    read: (id) => queued(async () => {
      requireOpen();
      const file = vaultEntry(id);
      const blob = await readRoomCell(vaultCell(file.cell));
      if (!blob || blob.length !== file.z) throw Object.assign(new Error('The Vault file could not be read.'), { code: 'CORRUPT' });
      return openMedia(fromBase64(file.k), blob);
    }),
    remove: (id) => queued(async () => {
      requireOpen();
      const file = vaultEntry(id);
      vaultFiles = vaultFiles.filter((f) => f !== file);
      freeCell(vaultCell(file.cell));
      markDirty();
    }),
  });

  const backend = {
    supportsWipeByRemoval: false,
    async get(key) {
      requireOpen();
      return key === CONTACTS_KEY ? structuredClone(contacts) : undefined;
    },
    async set(key, value) {
      requireOpen();
      if (key !== CONTACTS_KEY) return;
      if (!Array.isArray(value)) throw new RoomSessionError('BAD_CONTACTS');
      contacts = keepCarried(value).map((contact) => fitRoomContact(contact));
      markDirty();
    },
    async setMany(entries) {
      for (const [key, value] of Object.entries(entries)) await backend.set(key, value);
    },
    async remove() {},
  };
  const coreStore = createStore();
  coreStore.setBackend(backend);
  const store = {};
  for (const [name, method] of Object.entries(coreStore)) {
    store[name] = ['setBackend', 'setVaultKey', 'clearVaultKey'].includes(name)
      ? () => {}
      : (...args) => queued(async () => {
        requireOpen();
        return method(...args);
      });
  }
  store.updateContacts = (updates) => queued(async () => {
    requireOpen();
    const updated = [];
    for (const { id, patch } of updates) updated.push(await coreStore.updateContact(id, patch));
    return updated;
  });
  store.getHistoryKey = () => queued(async () => {
    requireOpen();
    return fromBase64(values.profile.historyKey);
  });
  Object.freeze(store);

  const requireDriver = (id) => {
    if (!drivers.some((driver) => driver.id === id)) throw new Error(`session: no driver ${JSON.stringify(id)}`);
  };
  const identityOf = (half, id) => {
    requireDriver(id);
    return locked ? null : identities.get(recordField(half, id)) ?? null;
  };
  const freshOf = (half, id) => {
    requireDriver(id);
    return freshFields.has(recordField(half, id));
  };
  const databaseOf = (half, id) => {
    requireOpen();
    requireDriver(id);
    const relative = databaseDir(room.id, liveDatabaseSet(room.rho), half);
    return Object.freeze({
      dir: path.join(dataDir, ...relative.split('/')),
      key: fromBase64(identityEntries.get(recordField(half, id)).dbKey),
    });
  };
  async function makeMissingIdentities() {
    const made = new Map();
    const zeroMade = () => { for (const state of made.values()) zeroBytesIn(state); };
    try {
      for (const [field, { driver: id }] of [...identityEntries]) {
        if (!identities.has(field)) made.set(field, await drivers.find((d) => d.id === id).mintIdentity());
      }
    } catch (err) {
      zeroMade();
      throw err;
    }
    if (made.size === 0) return;
    await queued(async () => {
      if (locked) {
        zeroMade();
        return;
      }
      for (const [field, state] of made) {
        if (identities.has(field)) zeroBytesIn(state);
        else identities.set(field, state);
      }
      markDirty();
    });
  }
  function makeIdentities() {
    makingIdentities ??= makeMissingIdentities().finally(() => { makingIdentities = null; });
    return makingIdentities;
  }
  const databaseStarted = () => queued(async () => {
    if (locked) return;
    let next;
    try {
      next = await recordDatabaseSalts({ files, id: room.id, rho: room.rho, salts: values.databaseSalts });
    } catch {
      markDirty();
      return;
    }
    if (!databaseSaltsEqual(next, values.databaseSalts)) markDirty();
  });
  const saveIdentityOf = (half, id, state) => queued(async () => {
    requireOpen();
    requireDriver(id);
    const field = recordField(half, id);
    if (!fitsStream('identities', identityTable(field, state))) throw new RoomSessionError('TOO_LARGE', 'identity');
    identities.set(field, state);
    markDirty();
  });
  async function convertOne(id, sets, rings) {
    const keys = (cls, slot) => deadlines.ask(cls, slot);
    let chains = null;
    try {
      chains = await convertCarriedChains(sets, { rings, keys, effectiveSeconds: await deadlines.effective() });
    } catch (err) {
      if (!(err instanceof CarriedChainError)) return;
    }
    await queued(async () => {
      if (locked || carried.get(id) !== sets) return;
      carried.delete(id);
      const index = contacts.findIndex((c) => c.id === id);
      if (index < 0 || !isCarriedContact(contacts[index])) return;
      contacts[index] = fitRoomContact({ ...contacts[index], pendingSeed: null, ...(chains ?? {}) });
      markDirty();
    });
  }

  async function convertAll() {
    if (!deadlines || carried.size === 0) return;
    let rings;
    try {
      rings = await oldRings();
    } catch {
      return;
    }
    for (const [id, sets] of [...carried]) {
      if (locked) return;
      await convertOne(id, sets, rings);
    }
  }

  function convertCarried() {
    if (locked) return Promise.resolve();
    converting ??= convertAll().catch(() => {}).finally(() => { converting = null; });
    return converting;
  }

  const keptInbox = Object.freeze({
    capacityBytes: roomInboxBytes(format),
    get: () => (locked ? createInbox() : { ...inbox, entries: inbox.entries.map((e) => ({ ...e, bytes: e.bytes.slice() })) }),
    save: (next) => queued(async () => {
      requireOpen();
      inbox = { ...next, entries: next.entries.map((e) => ({ ...e, bytes: e.bytes.slice() })) };
      markDirty();
    }),
  });
  const session = {
    slotId: room.id,
    store,
    dataDir,
    ring,
    identity: (id) => identityOf('direct', id),
    fresh: (id) => freshOf('direct', id),
    saveIdentity: (id, state) => saveIdentityOf('direct', id, state),
    get history() { return { v: 1, messages: locked ? [] : history.map((m) => ({ ...m })) }; },
    get groups() { return locked ? [] : structuredClone(groups); },
    get locked() { return locked; },
    get dirty() { return dirty; },
    imageCells,
    vault,
    inbox: keptInbox,
    deadlines,
    container: null,
    containerState: 'none',
    databaseKey(half, id) {
      requireOpen();
      return identityEntries.get(recordField(half, id))?.dbKey ?? null;
    },
    databaseOf: (id) => databaseOf('direct', id),
    databaseStarted,
    makeIdentities,
    forHalf(name) {
      if (!halves.includes(name)) throw new RangeError(`session: no half ${JSON.stringify(name)}`);
      return Object.freeze({
        half: name,
        identity: (id) => identityOf(name, id),
        fresh: (id) => freshOf(name, id),
        saveIdentity: (id, state) => saveIdentityOf(name, id, state),
        databaseOf: (id) => databaseOf(name, id),
        databaseStarted,
        makeIdentities,
        get history() { return session.history; },
        get groups() { return session.groups; },
        saveHistory: (next) => session.saveHistory(next),
        saveGroups: (next) => session.saveGroups(next),
        imageCells,
        vault,
        inbox: keptInbox,
        get deadlines() { return session.deadlines; },
        container: null,
        containerState: 'none',
        slotId: room.id,
        store,
        dataDir,
        ring,
        lock: () => session.lock(),
        get locked() { return session.locked; },
        convertCarried: () => session.convertCarried(),
      });
    },
    saveHistory: (next) => queued(async () => {
      requireOpen();
      history = fitRoomHistory(next?.messages ?? []);
      markDirty();
      return session.history;
    }),
    saveGroups: (next) => queued(async () => {
      requireOpen();
      if (!Array.isArray(next) || !fitsStream('groups', next)) throw new Error('groups record too large');
      groups = structuredClone(next);
      markDirty();
    }),
    flush: () => commitNow(),
    convertCarried,
    get carriedContacts() { return locked ? 0 : carried.size; },
    changeCredentials,
    keepDuress,
    skipDuress: dropRestore,
    get keepDuressAsked() { return !locked && restore !== null; },
    get keepBindingId() { return !locked && Number.isInteger(restore?.bindingId) ? restore.bindingId : null; },
    get restoreDuress() { return !locked && restoreDuressOf(values.flags) === 1; },
    destroy,
    lock() {
      if (timer !== null) timers.clear(timer);
      timer = null;
      return queued(async () => {
        await commitInQueue();
        if (locked) return;
        locked = true;
        dirty = false;
        wipeMemory();
      });
    },
  };
  return session;
}
