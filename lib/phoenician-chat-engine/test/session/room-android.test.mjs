import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { KEY_OPS, KH_ALIAS, androidRoomKeys } from '../../src/session/deviceKeys.js';
import { sealOldRing, SEALED_RING_FILE } from '../../src/session/sealedOldRing.js';
import { nodeRoomFiles } from '../../src/session/roomStore.js';
import { createDeadlineKeys, androidDeadlineDevice } from '../../src/session/deadlineKeys.js';
import { encodeRoomBinding, ROOM_BINDING_FILE } from '../../src/session/roomBinding.js';
import { OLD_RING_FILES } from '../../src/session/migrate.js';
import { PIN_BINDING_FILE } from '../../src/session/rekey.js';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import { fakeKeystoreBridge, bindingAliasOf } from '../helpers/roomKeys.mjs';
import { FAST_KDF, openProfiles } from '../fast-kdf.mjs';
import { manualTimers } from '../helpers/roomSessionWorld.mjs';
import { seeded } from '../helpers/roomDriver.mjs';
import { tempDir } from '../helpers.mjs';
import {
  DURESS as OLD_DURESS, FIRST_SLOT_OF_HOUR_MS, NORMAL as OLD_NORMAL, SLOT_MS, VAULT_TEXT, builds, bytesOf, oldProfileIn,
} from '../helpers/roomMigrateWorld.mjs';
import {
  DURESS, FRESH_CONTENT, MigrateWorld, NORMAL, NORMAL_CONTENT, OLD_ENVELOPE_ALIAS, OLD_RING_ALIAS, X,
  checkCopiesSynced, checkMigrateParity, checkOldAliasOrder, checkRingAliasOrder, checkStopAfter, databaseHolders, firstOpAt, liveNameOf,
  migrationOps, oldDisk, oldNamesGone, refusingLinks, sessionContent, stopAndJudge,
} from '../helpers/roomMigrateFake.mjs';
import { migrateVariant } from '../helpers/roomMigrateVariants.mjs';

const KOTLIN = fileURLToPath(new URL('../../android/app/src/main/kotlin/chat/phoenician/engine/DeviceKeys.kt', import.meta.url));

function androidDevice() {
  const hardware = createFakeHardware();
  hardware.prepare();
  const keystore = fakeKeystoreBridge(null, {
    seed: 'android device', device: [[bindingAliasOf(0, false), { key: new Uint8Array(32).fill(9) }]], shared: hardware.keys,
  });
  return { hardware, keystore };
}

const roomsFor = (seed) => ({
  bootId: async () => new Uint8Array(16).fill(3), minFree: 0, timers: manualTimers(),
  random: seeded(`${seed} unlock`), storeRandom: seeded(`${seed} store`), sessionRandom: seeded(`${seed} session`),
});

const openAndroid = (dataDir, device, seed = 'android', open = openProfiles) => open(dataDir, {
  drivers: builds(), hardware: device.hardware, keystore: device.keystore, rooms: roomsFor(seed),
});

const SESSION_VARIANTS = Object.freeze({
  oldOpenWithoutEnvelope: ["  const duress = decision.outcome === 'duress';\n  const envelope = createEnvelope(hardware);\n", "  const duress = decision.outcome === 'duress';\n  const envelope = createEnvelope(null);\n"],
  keystorePerHeldEntry: ['  const contacts = await store.getContacts();\n', '  const contacts = await store.getContacts();\n  if (!duress) for (const c of contacts) hardware?.ring.unwrap(new Uint8Array(84));\n'],
  sealsFromFile: ['    ...(onAndroid ? { sealSource: oldRing } : {}),\n', ''],
});

async function sessionVariant(name) {
  const [find, replace] = SESSION_VARIANTS[name];
  const source = (await fs.readFile(fileURLToPath(new URL('../../src/session/session.js', import.meta.url)), 'utf8')).replace(/\r\n/g, '\n');
  if (!source.includes(find)) throw new Error(`variant ${name} no longer matches session.js`);
  const dir = await tempDir();
  const file = path.join(dir, `${name}.mjs`);
  await fs.writeFile(file, source.replace(find, replace)
    .replaceAll("'../../lib/phoenician-core/", `'${new URL('../../lib/phoenician-core/', import.meta.url).href}`)
    .replaceAll("from './", `from '${new URL('../../src/session/', import.meta.url).href}`));
  const mod = await import(pathToFileURL(file).href);
  return (dataDir, options) => mod.openProfiles(dataDir, { kdf: FAST_KDF, ...options });
}

async function exists(dataDir, name) {
  return fs.access(path.join(dataDir, name)).then(() => true, () => false);
}

async function androidOldProfile() {
  const dataDir = await tempDir();
  const device = androidDevice();
  const id = await oldProfileIn(dataDir, { hardware: device.hardware });
  const slot = JSON.parse(await fs.readFile(path.join(dataDir, 'slots', id), 'utf8'));
  return { dataDir, device, id, envelopeAlias: Buffer.from(slot.envelope.blob, 'base64').subarray(0, 24).toString('ascii') };
}

test('every Keystore op the Node layer sends has its case in DeviceKeys.kt, and the Kotlin side has no other', async () => {
  const kotlin = await fs.readFile(KOTLIN, 'utf8');
  const cases = [...kotlin.matchAll(/^ {8}"([a-z]+\.[a-z]+)" ->/gm)].map((m) => m[1]).sort();
  assert.deepEqual(cases, Object.values(KEY_OPS).sort());
  const ring = kotlin.slice(kotlin.indexOf('"ring.delete" ->'), kotlin.indexOf('else -> throw'));
  assert.match(ring, /alias\.startsWith\(RING_PREFIX\)/);
  assert.match(kotlin, /RING_PREFIX = "ringkey-"/);
});

test('binding id 0 names the alias the device\'s old screen-lock setting chose; every other id ignores it', async () => {
  for (const legacy of [false, true]) {
    const sent = [];
    const keys = androidRoomKeys({ hwKey: async (op, input) => { sent.push(Array.from(input)); return Uint8Array.of(0, 1); } }, { legacyAuth: async () => legacy });
    await keys.bindingKeyPresent(0);
    await keys.makeBindingKey(0, { perUseAuth: true });
    await keys.bindingKeyPresent(2);
    assert.deepEqual(sent, [[0, Number(legacy), 0], [0, Number(legacy), 1], [2, 0, 0]], `legacy ${legacy}`);
  }
});

test('an Android move deletes the old slot\'s envelope alias and the ringkey- aliases, and keeps every other alias', async () => {
  for (const duress of [false, true]) {
    const made = await oldDisk(undefined, { android: true });
    const w = new MigrateWorld(made.disk, { keystore: made.keystore });
    const session = await w.migrate(duress ? DURESS : NORMAL, made.old, duress);
    assert.deepEqual(await sessionContent(session), duress ? FRESH_CONTENT : NORMAL_CONTENT);
    await session.lock();
    assert.deepEqual([...made.keystore.shared.keys()], ['history-aaaaaaaaaaaaaaaa'], duress ? 'duress' : 'normal');
    assert.equal(oldNamesGone(made.disk), null);
  }
  const logs = await checkMigrateParity({ android: true });
  assert.ok(logs.normal.some(([kind, name]) => kind === 'keys' && name === 'deleteRingAliases'));
});

test('the old envelope alias goes after the old names and before their directories are synced and the slot is unlinked; the ringkey- aliases go before the old ring files, ring.json last', async () => {
  await checkOldAliasOrder();
  await checkRingAliasOrder();
});

test('teeth: each seeded broken order fails its check', async () => {
  await assert.rejects(checkOldAliasOrder(await migrateVariant('oldAliasAfterSlot')), assert.AssertionError);
  await assert.rejects(checkRingAliasOrder(await migrateVariant('ringAliasesLast')), assert.AssertionError);
});

const isKeystoreStep = (name) => ({ op, path: p }) => op.startsWith('keys:') && p === name;

test('a stop right after each Keystore step new to an Android move (kh made, the old envelope alias, the ringkey- aliases), normal or duress, leaves a device every start and PIN judges whole', async () => {
  for (const name of [KEY_OPS.khMake, KEY_OPS.deleteRing]) {
    await checkStopAfter(isKeystoreStep(name), { android: true }, { branches: [false, true], modes: ['lost'] });
  }
  const rename = await firstOpAt(({ op, path: p }) => op === 'rename' && p.endsWith(`-> rooms/${X}`), { android: true });
  await checkStopAfter((e) => e.at > rename && isKeystoreStep(KEY_OPS.deleteHistory)(e), { android: true }, { branches: [false, true], modes: ['lost'] });
});

test('a ringkey- delete that fails keeps ring.json and the start goes on; the next start removes the old ring', async () => {
  const made = await oldDisk(undefined, { android: true });
  made.keystore.force = (op) => (op === KEY_OPS.deleteRing ? 3 : undefined);
  const w = new MigrateWorld(made.disk, { keystore: made.keystore });
  const session = await w.migrate(NORMAL, made.old, false);
  await session.lock();
  assert.equal(made.disk.exists(OLD_RING_FILES.at(-1)), true);
  assert.equal(made.disk.exists(OLD_RING_FILES[0]), true);
  made.keystore.force = null;
  w.newProcess();
  assert.equal((await w.profiles.start()).screen, 'ready');
  assert.equal(made.disk.exists(OLD_RING_FILES.at(-1)), false);
  assert.equal(made.keystore.shared.has(OLD_RING_ALIAS), false);
});

test('an old-alias delete that fails after the rename ends the unlock; the next start finishes the old names and the room opens', async () => {
  const made = await oldDisk(undefined, { android: true });
  let refused = false;
  made.keystore.force = (op, input) => {
    if (op !== KEY_OPS.deleteHistory || refused || String.fromCharCode(...input) !== OLD_ENVELOPE_ALIAS) return undefined;
    refused = true;
    return 3;
  };
  const w = new MigrateWorld(made.disk, { keystore: made.keystore });
  await assert.rejects(w.migrate(NORMAL, made.old, false));
  assert.equal(made.disk.exists(`rooms/${X}`), true);
  assert.equal(made.disk.exists(`slots/${X}`), true);
  w.newProcess();
  assert.equal((await w.profiles.start()).screen, 'ready');
  assert.equal(oldNamesGone(made.disk), null);
  assert.equal(made.keystore.shared.has(OLD_ENVELOPE_ALIAS), false);
  const opened = await w.profiles.attempt(NORMAL, { restore: made.old.restore });
  assert.deepEqual(await sessionContent(opened.session), NORMAL_CONTENT);
  await opened.session.lock();
});

test('where link is refused the move copies each database file in its place, and the live set holds the old bytes', async () => {
  const logs = await checkMigrateParity({ wrapFiles: refusingLinks() });
  assert.ok(logs.normal.some(([op, p]) => op === 'createFile' && p.startsWith(`db/${X}/`)));
  assert.equal(logs.normal.some(([op]) => op === 'link'), true);
  const made = await oldDisk();
  const w = new MigrateWorld(made.disk, { wrapFiles: refusingLinks('EXDEV') });
  const session = await w.migrate(NORMAL, made.old, false);
  await session.lock();
  for (const [oldPath, held] of Object.entries(databaseHolders(made.disk, made.databases))) {
    assert.ok(held.some((p) => p.endsWith(liveNameOf(oldPath))), `${oldPath} copied into the live set`);
  }
  await checkCopiesSynced();
});

test('teeth: a copy that is not synced before the rename fails the check', async () => {
  await assert.rejects(checkCopiesSynced(await migrateVariant('copyUnsynced')), assert.AssertionError);
});

test('a stop in the middle of a copy and right after it leaves a device every start and PIN judges whole', async () => {
  const copies = { wrapFiles: refusingLinks() };
  const isCopyWrite = ({ op, path: p }) => op === 'write' && p.startsWith(`db/${X}/`) && !p.endsWith('.v1-touch');
  await checkStopAfter(isCopyWrite, copies, { branches: [false, true], modes: ['lost'] });
  const total = await migrationOps({ duress: false, copies: true });
  const copied = await firstOpAt(isCopyWrite, copies);
  assert.ok(copied > 0 && copied < total);
  assert.equal(await stopAndJudge({ at: copied, mode: 'torn', duress: false, copies: true }), null);
});

async function checkAndroidMove(open = openProfiles) {
  for (const pin of [OLD_NORMAL, OLD_DURESS]) {
    const { dataDir, device, envelopeAlias } = await androidOldProfile();
    assert.ok(device.hardware.ringAliases().length > 0);
    assert.ok(device.hardware.keys.has(envelopeAlias));
    const files = nodeRoomFiles(dataDir);
    const deadlines = createDeadlineKeys({ device: androidDeadlineDevice(device.keystore), files });
    assert.equal(await sealOldRing(files, deadlines), false, 'the file alone seals nothing on Android');
    const profiles = await openAndroid(dataDir, device, 'android', open);
    const result = await profiles.unlock(bytesOf(pin));
    assert.equal(result.outcome, 'open');
    const history = result.session.history.messages;
    if (pin === OLD_NORMAL) {
      assert.ok(history.length > 0);
      const files = await result.session.vault.list();
      assert.equal(new TextDecoder().decode((await result.session.vault.read(files[0].id)).bytes), VAULT_TEXT);
    } else {
      assert.equal(history.length, 0);
    }
    await result.session.lock();
    await profiles.close();
    assert.equal(await exists(dataDir, SEALED_RING_FILE), true, `${pin}: ring-sealed`);
    for (const name of OLD_RING_FILES) assert.equal(await exists(dataDir, name), false, `${pin}: ${name}`);
    assert.deepEqual(device.hardware.ringAliases(), [], `${pin}: ringkey- aliases`);
    assert.equal(device.hardware.keys.has(envelopeAlias), false, `${pin}: the old envelope alias`);
  }
}

test('the move opens an enveloped old profile through the hardware and seals the old ring as opened, though ring.json is sealed under a Keystore key', async () => {
  await checkAndroidMove();
});

function keystoreCalls(device) {
  return [...device.hardware.ops.map((op) => `hw ${op}`), ...device.hardware.ringOps.map((op) => `hw ${op}`), ...device.keystore.calls.map(([op]) => op)];
}

async function callsUpToScreen(pin, { contacts, open, atUnlock = () => {} }) {
  const dataDir = await tempDir();
  const device = androidDevice();
  await oldProfileIn(dataDir, { hardware: device.hardware, contacts });
  const profiles = await openAndroid(dataDir, device, 'android', open);
  device.hardware.ops.length = 0;
  device.hardware.ringOps.length = 0;
  device.keystore.calls.length = 0;
  const kinds = [];
  atUnlock(device);
  const result = await profiles.unlock(bytesOf(pin));
  kinds.push(...keystoreCalls(device));
  assert.equal(result.outcome, 'open');
  await result.session.lock();
  await profiles.close();
  return kinds;
}

const tally = (calls) => calls.reduce((out, op) => ({ ...out, [op]: (out[op] ?? 0) + 1 }), {});

async function checkMoveKeystore(open = openProfiles) {
  const counts = {};
  for (const contacts of [1, 3]) {
    for (const pin of [OLD_NORMAL, OLD_DURESS]) counts[`${contacts} ${pin}`] = tally(await callsUpToScreen(pin, { contacts, open }));
  }
  const first = counts[`1 ${OLD_NORMAL}`];
  assert.equal(first['hw unwrap'], 1, 'the old slot opened through one envelope unwrap');
  assert.equal(first['hw ringUnwrap'], undefined, 'the old ring is opened before the PIN, not at the move');
  for (const [name, seen] of Object.entries(counts)) assert.deepEqual(seen, first, name);
}

test('the count of the Keystore calls of a move, with one contact and with three', async (t) => {
  t.mock.method(Date, 'now', () => FIRST_SLOT_OF_HOUR_MS);
  await checkMoveKeystore();
});

test('a slot boundary crossed during a move makes one new deadline key', async (t) => {
  let now = () => FIRST_SLOT_OF_HOUR_MS;
  t.mock.method(Date, 'now', () => now());
  const made = (device) => device.keystore.calls.filter(([op]) => op === 'rk.make').length;
  const seen = async (pin, atUnlock) => {
    now = () => FIRST_SLOT_OF_HOUR_MS;
    return tally(await callsUpToScreen(pin, { contacts: 1, atUnlock }));
  };
  const still = await seen(OLD_NORMAL);
  const cross = (device) => { now = () => (made(device) >= still['rk.make'] ? FIRST_SLOT_OF_HOUR_MS + SLOT_MS : FIRST_SLOT_OF_HOUR_MS); };
  const normal = await seen(OLD_NORMAL, cross);
  const duress = await seen(OLD_DURESS, cross);
  assert.equal(normal['rk.make'], still['rk.make'] + 1);
  assert.deepEqual(duress, normal);
});

test('teeth: each seeded broken copy of the session fails its check', async (t) => {
  t.mock.method(Date, 'now', () => FIRST_SLOT_OF_HOUR_MS);
  await assert.rejects(checkMoveKeystore(await sessionVariant('oldOpenWithoutEnvelope')), assert.AssertionError);
  await assert.rejects(checkMoveKeystore(await sessionVariant('keystorePerHeldEntry')), assert.AssertionError);
  await assert.rejects(checkAndroidMove(await sessionVariant('sealsFromFile')), assert.AssertionError);
});

test('rooms are on for Android only with the Keystore channel: hardware alone keeps the older slots', async () => {
  const dataDir = await tempDir();
  const device = androidDevice();
  const slotsOnly = await openProfiles(dataDir, { drivers: builds(), hardware: device.hardware });
  assert.equal(slotsOnly.rooms, null);
  await slotsOnly.close();
  const withRooms = await openAndroid(dataDir, device);
  assert.ok(withRooms.rooms);
  assert.equal(withRooms.rooms.unlock.store !== undefined || withRooms.rooms.store !== undefined, true);
  await withRooms.close();
});

const boundOf = (pin, ids) => new Map(ids.map((id) => [id, bytesOf(`bound ${id} ${pin}`)]));

test('a PIN bound once per binding id: the binding ids listed before the PIN, a toggle\'s target moves the room at its next unlock, and afterwards only that id\'s bound value opens it', async () => {
  const dataDir = await tempDir();
  const device = androidDevice();
  const pin = '7171';
  let profiles = await openAndroid(dataDir, device, 'bound a');
  assert.deepEqual(await profiles.bindingIds(), [0]);
  const created = await profiles.create({ normalPin: boundOf(pin, [0]).get(0), bound: boundOf(pin, [0]) });
  const id = created.slotId ?? (await profiles.listProfileIds())[0];
  await created.lock();
  const target = await profiles.rooms.toggleBinding({ perUseAuth: false });
  await profiles.close();

  profiles = await openAndroid(dataDir, device, 'bound b');
  assert.deepEqual(await profiles.bindingIds(), [0, target]);
  const both = boundOf(pin, [0, target]);
  const moved = await profiles.unlock(both.get(0), { bound: both });
  assert.equal(moved.outcome, 'open');
  await moved.session.lock();
  const read = await profiles.rooms.store.read(id);
  assert.equal(read.slots[read.current].bindingId, target);
  await profiles.close();

  profiles = await openAndroid(dataDir, device, 'bound c');
  assert.deepEqual(await profiles.bindingIds(), [target]);
  const old = boundOf(pin, [0]);
  assert.equal((await profiles.unlock(old.get(0), { bound: old })).outcome, 'reject');
  const now = boundOf(pin, [target]);
  const opened = await profiles.unlock(now.get(target), { bound: now });
  assert.equal(opened.outcome, 'open');
  await opened.session.lock();
  await profiles.close();
});

test('while old slots remain binding id 0 is listed, and a move whose bind under the target is missing builds the room under id 0', async () => {
  const made = await oldDisk(undefined, { android: true });
  made.disk.create(ROOM_BINDING_FILE, { exclusive: false });
  made.disk.write(ROOM_BINDING_FILE, 0, encodeRoomBinding({ target: 1, perUseAuth: false, made: [1] }));
  made.disk.fdatasync(ROOM_BINDING_FILE);
  made.disk.dirsync('');
  made.keystore.device.set(bindingAliasOf(1, false), { key: new Uint8Array(32).fill(4) });
  const w = new MigrateWorld(made.disk, { keystore: made.keystore });
  assert.deepEqual(await w.profiles.bindingIds(), [0, 1]);
  const bound = new Map([[0, bytesOf(NORMAL)]]);
  const session = await w.profiles.migrate({
    pin: NORMAL, id: X, duress: false, old: made.old, ring: null, bound,
  });
  assert.deepEqual(await sessionContent(session), NORMAL_CONTENT);
  await session.lock();
  const read = await w.profiles.store.read(X);
  assert.equal(read.slots[read.current].bindingId, 0);
});

test('binding id 0 keeps the old screen-lock setting\'s alias after the last old profile moves: pin-binding.json stays', async () => {
  const { dataDir, device } = await androidOldProfile();
  await fs.writeFile(path.join(dataDir, PIN_BINDING_FILE), JSON.stringify({ v: 1, screenLock: false }));
  const profiles = await openAndroid(dataDir, device);
  const result = await profiles.unlock(bytesOf(OLD_NORMAL));
  await result.session.lock();
  await profiles.close();
  assert.equal(await exists(dataDir, PIN_BINDING_FILE), true);
});

test('on Android a PIN that comes without a map stands for binding id 0 only: it opens a room under id 0 and never one under another id', async () => {
  const dataDir = await tempDir();
  const device = androidDevice();
  const pin = '8181';
  let profiles = await openAndroid(dataDir, device, 'unbound a');
  const created = await profiles.create({ normalPin: bytesOf(pin) });
  await created.lock();
  const target = await profiles.rooms.toggleBinding({ perUseAuth: false });
  await profiles.close();

  profiles = await openAndroid(dataDir, device, 'unbound b');
  const stays = await profiles.unlock(bytesOf(pin));
  assert.equal(stays.outcome, 'open');
  await stays.session.lock();
  const id = (await profiles.listProfileIds())[0];
  const read = await profiles.rooms.store.read(id);
  assert.equal(read.slots[read.current].bindingId, 0);
  await profiles.close();

  const fresh = await tempDir();
  profiles = await openAndroid(fresh, device, 'unbound c');
  await profiles.rooms.toggleBinding({ perUseAuth: false });
  await assert.rejects(profiles.create({ normalPin: bytesOf(pin) }));
  await profiles.close();
  assert.ok(target > 0);
});

test('the binding ids before the PIN never throw and never come back empty: a start that fails lists the toggle\'s target', async () => {
  const dataDir = await tempDir();
  const device = androidDevice();
  let profiles = await openAndroid(dataDir, device, 'ids a');
  const created = await profiles.create({ normalPin: bytesOf('9191') });
  await created.lock();
  await profiles.close();
  device.keystore.invalidate(KH_ALIAS);
  profiles = await openAndroid(dataDir, device, 'ids b');
  assert.deepEqual(await profiles.bindingIds(), [0]);
  await profiles.close();
});
