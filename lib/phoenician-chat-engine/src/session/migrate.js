import { randomBytes } from 'node:crypto';
import {
  CHAIN_SPECS, CLASSES, seedClassChains, slotAt,
} from '../../lib/phoenician-core/js/lib/chain.js';
import { createRing, tendRing } from '../../lib/phoenician-core/js/lib/ring.js';
import {
  DEADLINE_GONE, DEADLINE_KEY, DEADLINE_NOT_NOW, askDeadlineKey,
} from '../../lib/phoenician-core/js/lib/deadline.js';
import { ROOM_CELL_STATE } from '../../lib/phoenician-core/js/lib/room.js';
import { VAULT_NONCE_BYTES, maskKey, remaskKey } from '../../lib/phoenician-core/js/lib/vault.js';
import { openMedia } from '../../lib/phoenician-core/js/core/media.js';
import { upgradeLegacyContact } from '../../lib/phoenician-core/js/core/contact.js';
import {
  fromBase64, fromHex, toBase64, utf8Bytes,
} from '../../lib/phoenician-core/js/lib/bytes.js';
import { IMAGE_CELLS, IMAGE_CELL_BYTES, IMAGE_CELLS_DIR, VAULT_CELLS_DIR } from './imageCells.js';
import { RING_FILE as OLD_RING_FILE } from './ring.js';
import { REKEY_JOURNAL_FILE } from './rekey.js';
import { DB_DIR, DB_HALVES, ROOMS_DIR, RoomStoreError } from './roomStore.js';
import { ENVELOPE_BLOB_BYTES } from './envelope.js';
import {
  ROOM_DATABASE_FILES, ROOM_DATABASE_SALT_BYTES, ROOM_SESSION_FORMAT, databaseKey, roomStreamBytes,
} from './roomState.js';
import { liveDatabaseSet } from './roomDatabases.js';
import {
  fitRoomContact, fitRoomHistory, roomCellKinds, roomCellPayloads, roomCellRoom,
} from './roomSession.js';
import { packRoomContact } from './roomState.js';
import {
  CARRIED_DIRECTIONS, CARRIED_SEED, allSealed, carriedClassChains, isCarriedContact,
} from './carriedChains.js';

export const OLD_SLOTS_DIR = 'slots';
export const OLD_CELL_DIRS = Object.freeze([IMAGE_CELLS_DIR, VAULT_CELLS_DIR]);
export const OLD_DATABASE_SIDES = Object.freeze(['', '-wal', '-shm', '-journal']);
export const OLD_HALF_STEMS = Object.freeze({ direct: '', tor: '-tor' });
export const OLD_RING_FILES = Object.freeze([REKEY_JOURNAL_FILE, OLD_RING_FILE]);
export const MIGRATED_CONTACTS = ROOM_SESSION_FORMAT.tables.contacts.count;
export const MIGRATION_WORK = Object.freeze({
  draw: 'migrate draw', mask: 'migrate mask', open: 'migrate open', remask: 'migrate remask', carry: 'migrate carry', contact: 'migrate contact', upgrade: 'migrate upgrade',
});
const ROOT_BYTES = 32;
const W = MIGRATION_WORK;

export const emptyOldProfile = () => ({
  identities: [], history: { v: 1, messages: [] }, groups: [], vault: { files: [], devices: [] }, contacts: [], name: '', historyKey: null,
});

const GONE = Object.freeze({ status: DEADLINE_GONE });
const isIoError = (err) => typeof err?.code === 'string' && !(err instanceof RoomStoreError);

async function io(run) {
  try {
    return await run();
  } catch (err) {
    if (!isIoError(err)) throw err;
    throw new RoomStoreError('STORAGE', err);
  }
}

const jsonFits = (name, value) => utf8Bytes(JSON.stringify(value)).length <= roomStreamBytes(name);

export function oldDatabaseNames(id) {
  const out = [];
  for (const half of DB_HALVES) {
    for (const file of ROOM_DATABASE_FILES) {
      for (const side of OLD_DATABASE_SIDES) {
        out.push({ path: `${DB_DIR}/${id}${OLD_HALF_STEMS[half]}${file}${side}`, half, name: `${file}${side}` });
      }
    }
  }
  return out;
}

export function oldNamesOf(id) {
  return {
    unlinks: [...OLD_CELL_DIRS.map((dir) => `${dir}/${id}`), ...oldDatabaseNames(id).map((n) => n.path)],
    syncs: [...OLD_CELL_DIRS, DB_DIR],
    last: `${OLD_SLOTS_DIR}/${id}`,
  };
}

export const OLD_SLOT_MAX_BYTES = 64 << 20;

export async function readOldEnvelope(files, id) {
  const path = `${OLD_SLOTS_DIR}/${id}`;
  const { size } = await io(() => files.stat(path));
  if (size > OLD_SLOT_MAX_BYTES) return null;
  const h = await io(() => files.openFile(path, { write: false }));
  let bytes;
  try {
    bytes = await io(() => files.read(h, 0, size));
  } finally {
    await files.close(h).catch(() => {});
  }
  try {
    const blob = fromBase64(JSON.parse(new TextDecoder().decode(bytes))?.envelope?.blob);
    return blob.length === ENVELOPE_BLOB_BYTES ? blob : null;
  } catch {
    return null;
  }
}

export async function finishMigration(store, files, id, { strict, keys = null }) {
  const envs = typeof keys?.deleteEnvAlias === 'function' && await io(() => files.exists(`${OLD_SLOTS_DIR}/${id}`))
    ? [await readOldEnvelope(files, id) ?? new Uint8Array(0)]
    : [];
  return store.removeOld({ ...oldNamesOf(id), envs, strict });
}

export async function oldSlotsPresent(files) {
  return (await files.exists(OLD_SLOTS_DIR)) && (await files.list(OLD_SLOTS_DIR)).length > 0;
}

async function deleteRingAliases(keys) {
  if (typeof keys?.deleteRingAliases !== 'function') return true;
  try {
    await keys.deleteRingAliases();
    return true;
  } catch (err) {
    if (typeof err?.code !== 'string') throw err;
    return false;
  }
}

export async function removeOldRing(store, files, { seal = null, keys = null } = {}) {
  let entries;
  let present;
  try {
    entries = (await files.exists(OLD_SLOTS_DIR)) ? await files.list(OLD_SLOTS_DIR) : [];
    present = [];
    for (const name of OLD_RING_FILES) if (await files.exists(name)) present.push(name);
  } catch (err) {
    if (!isIoError(err)) throw err;
    return false;
  }
  if (entries.length > 0 || present.length === 0) return false;
  if (seal && present.includes(OLD_RING_FILES.at(-1))) {
    try {
      await seal();
    } catch (err) {
      if (typeof err?.code !== 'string') throw err;
      return false;
    }
  }
  if (!(await deleteRingAliases(keys))) return false;
  try {
    return await store.removeOld({ unlinks: OLD_RING_FILES.slice(0, -1), last: OLD_RING_FILES.at(-1), strict: false });
  } catch (err) {
    if (store.failed() || !(err instanceof RoomStoreError)) throw err;
    return false;
  }
}

export async function finishOnStart(store, files, { seal = null, keys = null } = {}) {
  const rooms = await io(async () => ((await files.exists(ROOMS_DIR)) ? files.list(ROOMS_DIR) : []));
  for (const id of rooms.filter((name) => !name.endsWith('.tmp'))) {
    if (await io(() => files.exists(`${OLD_SLOTS_DIR}/${id}`))) await finishMigration(store, files, id, { strict: true, keys });
  }
  await removeOldRing(store, files, { seal, keys });
}

export async function oldDatabaseLinks(files, id) {
  const links = [];
  for (const { path, half, name } of oldDatabaseNames(id)) if (await io(() => files.exists(path))) links.push({ from: path, half, name });
  return links;
}

async function readHead(files, path) {
  const { size } = await io(() => files.stat(path));
  const h = await io(() => files.openFile(path, { write: false }));
  try {
    const bytes = await io(() => files.read(h, 0, Math.min(size, ROOM_DATABASE_SALT_BYTES)));
    return bytes.length === ROOM_DATABASE_SALT_BYTES ? bytes : null;
  } finally {
    await files.close(h).catch(() => {});
  }
}

export async function readOldSalts(files, id) {
  const out = {};
  for (const half of DB_HALVES) {
    const salts = {};
    let started = 0;
    for (const file of ROOM_DATABASE_FILES) {
      const path = `${DB_DIR}/${id}${OLD_HALF_STEMS[half]}${file}`;
      const exists = await io(() => files.exists(path));
      started |= exists ? 1 : 0;
      salts[file] = exists ? await readHead(files, path) : null;
    }
    out[half] = { started, salts };
  }
  return out;
}

export function deadlineWindow(effective) {
  const slots = [];
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const last = slotAt(effective, spec) + spec.leadSlots;
    for (let slot = last - spec.graceSlots - spec.leadSlots; slot <= last; slot += 1) slots.push({ cls, slot });
  }
  return slots;
}

export async function askDeadlineWindow(ask, effective) {
  const answers = new Map();
  let ready = true;
  for (const { cls, slot } of deadlineWindow(effective)) {
    const answer = await askDeadlineKey(ask, cls, slot);
    if (answer.status === DEADLINE_NOT_NOW) ready = false;
    answers.set(`${cls} ${slot}`, answer.status === DEADLINE_KEY ? answer : GONE);
  }
  return { answers, ready };
}

export const answeredKeys = (answers) => async (cls, slot) => answers.get(`${cls} ${slot}`) ?? GONE;

export function oldRestore(security, duress, random = (n) => new Uint8Array(randomBytes(n))) {
  const duressHash = fromHex(security.duressHash);
  return {
    old: true, salt: security.salt, kdf: security.kdf ?? null, hash: duress ? random(duressHash.length) : duressHash,
  };
}

export async function migrationDummies(effective, random) {
  const ring = tendRing(createRing(), effective).ring;
  const cls = CLASSES[0];
  const chains = await seedClassChains(random(ROOT_BYTES), effective, ring);
  return {
    ring, cls, slot: slotAt(effective, CHAIN_SPECS[cls]), chains, sets: carriedClassChains(chains, ring, effective),
  };
}

function counted(count, kind, run) {
  count?.(kind);
  return run();
}

function drawn(random, count, length) {
  count?.(W.draw);
  return random(length);
}

const listOf = (value) => (Array.isArray(value) ? value : []);
const inCells = (cell) => Number.isInteger(cell) && cell >= 0 && cell < IMAGE_CELLS;

function imageOwners(messages) {
  const owners = new Map();
  for (const m of messages) {
    const i = m?.i;
    if (inCells(i?.cell) && i.z !== undefined && !owners.has(i.cell)) owners.set(i.cell, m);
  }
  return owners;
}

async function maskedOrNull(run) {
  try {
    return await run();
  } catch {
    return null;
  }
}

export async function oldCellReferences(old, ring, { dummies, random, count }) {
  const owners = imageOwners(listOf(old?.history?.messages));
  const images = new Map();
  for (let cell = 0; cell < IMAGE_CELLS; cell += 1) {
    const i = owners.get(cell)?.i;
    const nonce = drawn(random, count, VAULT_NONCE_BYTES);
    const filler = drawn(random, count, 32);
    if (i?.n !== undefined && ring) {
      images.set(cell, { key: await maskedOrNull(() => counted(count, W.mask, () => maskKey(ring, i.c, i.s, fromBase64(i.n), fromBase64(i.k)))), length: i.z });
    } else {
      await counted(count, W.mask, () => maskKey(dummies.ring, dummies.cls, dummies.slot, nonce, filler));
      if (i) images.set(cell, { key: i.n === undefined ? await maskedOrNull(() => fromBase64(i.k)) : null, length: i.z });
    }
  }
  const vault = new Map();
  for (const f of listOf(old?.vault?.files)) {
    if (!inCells(f?.cell) || vault.has(f.cell)) continue;
    vault.set(f.cell, { key: await maskedOrNull(() => fromBase64(f.k)), length: f.z });
  }
  return { images, vault };
}

async function tryOpen(key, blob) {
  try {
    await openMedia(key, blob);
    return true;
  } catch {
    return false;
  }
}

export async function openOldCells(files, id, references, {
  cellBytes = IMAGE_CELL_BYTES, random = (n) => new Uint8Array(randomBytes(n)), count = null,
} = {}) {
  const out = { images: new Map(), vault: new Map(), wrongSize: [] };
  const fileBytes = IMAGE_CELLS * cellBytes;
  const absent = new Uint8Array(cellBytes);
  for (const [dir, refs, kept] of [[IMAGE_CELLS_DIR, references.images, out.images], [VAULT_CELLS_DIR, references.vault, out.vault]]) {
    const path = `${dir}/${id}`;
    const present = await io(() => files.exists(path));
    const whole = present && (await io(() => files.stat(path))).size === fileBytes;
    if (present && !whole) out.wrongSize.push(dir);
    const h = whole ? await io(() => files.openFile(path, { write: false })) : null;
    try {
      for (let cell = 0; cell < IMAGE_CELLS; cell += 1) {
        const bytes = h ? await io(() => files.read(h, cell * cellBytes, cellBytes)) : absent;
        const ref = refs.get(cell);
        const dummy = drawn(random, count, 32);
        await counted(count, `${W.open} ${bytes.length}`, () => tryOpen(ref?.key ?? dummy, bytes));
        if (ref && h) kept.set(cell, bytes.slice(0, Math.min(ref.length, cellBytes)));
      }
    } finally {
      if (h) await files.close(h).catch(() => {});
    }
  }
  return out;
}

function checkPendingSeed(contact) {
  const seed = contact?.pendingSeed;
  if (!seed || isCarriedContact(contact)) return;
  const fits = fromBase64(seed.send).length === ROOT_BYTES && fromBase64(seed.receive).length === ROOT_BYTES
    && Number.isSafeInteger(seed.at) && seed.at >= 0;
  if (!fits) throw new RangeError('pending seed');
}

function withCarried(contact, sets) {
  if (!allSealed(sets)) {
    return {
      ...contact, fsSend: null, fsReceive: null, pendingSeed: CARRIED_SEED, carried: sets,
    };
  }
  const sealed = (direction) => Object.fromEntries(CLASSES.map((cls) => [cls, sets[direction][cls].chain]));
  return { ...contact, fsSend: sealed('fsSend'), fsReceive: sealed('fsReceive') };
}

const DUMMY_LEGACY_CONTACT = Object.freeze({ format: 5 });

async function carriedContact(contact, {
  ring, effective, dummies, count,
}) {
  const present = contact !== null && typeof contact === 'object';
  // identical work for a real and an empty slot (duress): docs/DESIGN.md "Migration of an old profile"
  count?.(W.upgrade);
  const upgraded = await upgradeLegacyContact(present ? contact : DUMMY_LEGACY_CONTACT);
  const next = present ? { ...upgraded } : null;
  const sets = {};
  let carried = next !== null;
  for (const direction of CARRIED_DIRECTIONS) {
    const real = next?.[direction];
    try {
      sets[direction] = counted(count, W.carry, () => carriedClassChains(real ?? dummies.chains, real ? ring : dummies.ring, effective));
    } catch {
      carried = false;
    }
    if (!real) carried = false;
  }
  if (next) {
    delete next.fsSend;
    delete next.fsReceive;
  }
  const moved = next && carried ? withCarried(next, sets) : next;
  count?.(W.contact);
  try {
    const fitted = fitRoomContact(moved ?? withCarried({}, { fsSend: dummies.sets, fsReceive: dummies.sets }));
    packRoomContact(fitted);
    checkPendingSeed(fitted);
    return moved ? fitted : null;
  } catch {
    return null;
  }
}

function placeCell(kinds, kind, cell) {
  if (kind === 'images') return cell < kinds.images ? cell : -1;
  return cell < kinds.vault ? kinds.images + cell : -1;
}

function identityEntry(gen, old, notMoved) {
  const found = listOf(old.identities).find((e) => e.half === gen.half && e.driver?.id === gen.driver);
  if (!found?.state) return { entry: gen, moved: false };
  try {
    const plain = found.driver.encodeIdentity(found.state);
    const dbKey = typeof plain?.dbKey === 'string' && fromBase64(plain.dbKey).length === 32 ? plain.dbKey : gen.dbKey;
    return {
      entry: {
        half: gen.half, driver: gen.driver, make: false, identity: plain, dbKey,
      },
      moved: true,
    };
  } catch {
    notMoved.identities += 1;
    return { entry: gen, moved: false };
  }
}

function fittedIdentities(gen, old, notMoved) {
  const picked = gen.identities.map((entry) => identityEntry(entry, old, notMoved));
  const list = () => picked.map((p) => p.entry);
  const bySize = picked.map((p, i) => ({ i, size: jsonLength(p.entry) })).sort((a, b) => b.size - a.size);
  for (const { i } of bySize) {
    if (jsonFits('identities', list())) break;
    if (!picked[i].moved) continue;
    picked[i] = { entry: gen.identities[i], moved: false };
    notMoved.identities += 1;
  }
  return list();
}

const jsonLength = (value) => utf8Bytes(JSON.stringify(value)).length;

function fittedList(name, items) {
  const sizes = items.map(jsonLength);
  let n = items.length;
  let total = 2 + sizes.reduce((sum, size) => sum + size, 0) + Math.max(0, n - 1);
  while (n > 0 && total > roomStreamBytes(name)) {
    n -= 1;
    total -= sizes[n] + (n > 0 ? 1 : 0);
  }
  return items.slice(0, n);
}

function remaskOrder(messages, movable) {
  const masked = messages.filter((m) => m.i?.n !== undefined);
  const owning = masked.filter((m) => movable.has(m));
  const rest = masked.filter((m) => !movable.has(m)).reverse();
  return [...owning, ...rest];
}

export function publicNotMoved(notMoved) {
  return {
    contacts: [], identities: 0, images: 0, vaultFiles: 0, groups: 0, devices: 0, name: false, cellFiles: [...notMoved.cellFiles],
  };
}

export function notMovedIsEmpty(notMoved) {
  return notMoved.contacts.length === 0 && notMoved.cellFiles.length === 0 && !notMoved.name
    && ['identities', 'images', 'vaultFiles', 'groups', 'devices'].every((key) => notMoved[key] === 0);
}

export async function migratedState(gen, old, {
  layout, cells, salts, rho, ring, keys, effective, dummies, random, count = null, contactSlots = MIGRATED_CONTACTS,
}) {
  const kinds = roomCellKinds(layout.cellCount);
  const room = roomCellRoom(layout);
  const table = gen.cells.map((entry) => ({ ...entry }));
  const notMoved = {
    contacts: [], identities: 0, images: 0, vaultFiles: 0, groups: 0, devices: 0, name: false, cellFiles: [...cells.wrongSize],
  };
  const moves = new Map();
  const placeable = (kind, oldCell) => {
    const blob = cells[kind].get(oldCell);
    const cell = placeCell(kinds, kind, oldCell);
    return blob && cell >= 0 && blob.length <= room ? { cell, blob } : null;
  };

  const oldMessages = listOf(old.history?.messages);
  const fitted = fitRoomHistory(oldMessages);
  const kept = (list) => list.filter((m) => m.i?.cell !== undefined).length;
  notMoved.images += kept(oldMessages.filter((m) => m?.i)) - kept(fitted);
  const owners = imageOwners(fitted);
  const movable = new Set([...owners].filter(([oldCell]) => placeable('images', oldCell)).map(([, m]) => m));
  const order = remaskOrder(fitted, movable);
  const remasked = new Map();
  for (let n = 0; n < kinds.images; n += 1) {
    const m = order[n];
    const nonce = drawn(random, count, VAULT_NONCE_BYTES);
    const filler = drawn(random, count, 32);
    if (m) {
      const answer = await maskedOrNull(() => counted(count, W.remask, () => remaskKey(ring, keys, m.i.c, m.i.s, fromBase64(m.i.n), fromBase64(m.i.k))));
      remasked.set(m, answer?.status === DEADLINE_KEY ? answer.key : null);
    } else {
      await counted(count, W.remask, () => remaskKey(dummies.ring, keys, dummies.cls, dummies.slot, nonce, filler));
    }
  }
  const messages = fitted.map((m) => {
    if (!m.i) return m;
    const i = { ...m.i };
    const masked = i.n !== undefined;
    const keyKept = !masked || (remasked.has(m) && remasked.get(m) !== null);
    if (masked && remasked.get(m)) i.k = toBase64(remasked.get(m));
    const hadCell = i.cell !== undefined;
    const moved = hadCell && movable.has(m) && keyKept;
    if (moved) moves.set(placeCell(kinds, 'images', i.cell), placeable('images', i.cell).blob);
    if (hadCell && !moved) {
      delete i.cell;
      delete i.z;
      if (!masked || !remasked.has(m) || remasked.get(m) !== null) notMoved.images += 1;
    } else if (masked && !remasked.has(m)) notMoved.images += 1;
    return { ...m, i };
  });

  const oldFiles = listOf(old.vault?.files);
  const fittingFiles = fittedList('vaultIndex', oldFiles);
  const vaultIndex = [];
  const vaultCells = new Set();
  for (const f of fittingFiles) {
    const place = inCells(f?.cell) && !vaultCells.has(f.cell) ? placeable('vault', f.cell) : null;
    if (!place) continue;
    vaultCells.add(f.cell);
    moves.set(place.cell, place.blob);
    vaultIndex.push(f);
  }
  notMoved.vaultFiles += oldFiles.length - vaultIndex.length;

  const cellPlan = [];
  for (const [cell, blob] of [...moves].sort(([a], [b]) => a - b)) {
    table[cell] = { ...table[cell], state: ROOM_CELL_STATE.referenced };
    cellPlan.push({
      cell, id: table[cell].id, key: table[cell].current, payloads: roomCellPayloads(blob, layout),
    });
  }

  const oldContacts = listOf(old.contacts);
  const contacts = [];
  for (let n = 0; n < contactSlots; n += 1) {
    const contact = oldContacts[n];
    const moved = await carriedContact(contact ?? null, {
      ring, effective, dummies, count,
    });
    if (moved) contacts.push(moved);
    else if (contact) notMoved.contacts.push(contactName(contact));
  }
  for (const contact of oldContacts.slice(contactSlots)) notMoved.contacts.push(contactName(contact));

  const groups = fittedList('groups', listOf(old.groups));
  notMoved.groups = listOf(old.groups).length - groups.length;
  const devices = fittedList('devices', listOf(old.vault?.devices));
  notMoved.devices = listOf(old.vault?.devices).length - devices.length;

  const live = liveDatabaseSet(rho);
  const databaseSalts = structuredClone(gen.databaseSalts);
  for (const half of DB_HALVES) {
    databaseSalts[databaseKey(live, half)] = { started: salts[half].started, salts: { ...salts[half].salts } };
  }

  const historyKey = old.historyKey instanceof Uint8Array && old.historyKey.length === 32 ? toBase64(old.historyKey) : gen.profile.historyKey;
  let profile = { ...gen.profile, name: typeof old.name === 'string' ? old.name : '', historyKey };
  if (!jsonFits('profile', profile)) {
    profile = { ...profile, name: '' };
    notMoved.name = true;
  }
  const state = {
    ...gen,
    cells: table,
    contacts,
    history: fitRoomHistory(messages),
    vaultIndex,
    groups,
    identities: fittedIdentities(gen, old, notMoved),
    devices,
    profile,
    databaseSalts,
  };
  return { state, cells: cellPlan, notMoved };
}

const contactName = (contact) => (typeof contact?.name === 'string' ? contact.name : '');
