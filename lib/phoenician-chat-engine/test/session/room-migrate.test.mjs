import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { openMedia } from '../../lib/phoenician-core/js/core/media.js';
import { CONTAINER_SIZES } from '../../lib/phoenician-core/js/lib/container.js';
import { RING_FILE } from '../../src/session/ring.js';
import { IMAGE_CELLS } from '../../src/session/imageCells.js';
import { RoomUnlockError } from '../../src/session/roomProfiles.js';
import { MIGRATED_CONTACTS } from '../../src/session/migrate.js';
import { createRoomUnlock } from '../../src/session/roomUnlock.js';
import { stretchSecret } from '../../lib/phoenician-core/js/lib/kdf.js';
import { pbkdf2Profile, tempDir } from '../helpers.mjs';
import {
  DURESS, FIRST_SLOT_OF_HOUR_MS, IMAGE_TEXT, NORMAL, OTHER, VAULT_TEXT, bytesOf, copyDir, listing, oldProfileIn, openWithRooms, unlockWithRooms,
} from '../helpers/roomMigrateWorld.mjs';

const OLD_DB_NAMES = (id) => [`db/${id}_chat.db`, `db/${id}_agent.db`, `db/${id}_chat.db-wal`, `db/${id}-tor_chat.db`];
const decode = (bytes) => new TextDecoder().decode(bytes);

async function readFile(dataDir, rel) {
  return new Uint8Array(await fs.readFile(path.join(dataDir, ...rel.split('/'))));
}

async function oldDatabases(dataDir, id) {
  const out = {};
  for (const name of OLD_DB_NAMES(id)) out[name] = await readFile(dataDir, name);
  return out;
}

async function filesHolding(dataDir, bytes) {
  const held = [];
  for (const rel of await listing(dataDir)) {
    const stat = await fs.stat(path.join(dataDir, rel));
    if (!stat.isFile() || stat.size !== bytes.length) continue;
    if (Buffer.compare(Buffer.from(await readFile(dataDir, rel)), Buffer.from(bytes)) === 0) held.push(rel);
  }
  return held;
}

async function assertOldNamesGone(dataDir, id) {
  const names = await listing(dataDir);
  for (const rel of [`slots/${id}`, `media/${id}`, `vault/${id}`, ...OLD_DB_NAMES(id), RING_FILE]) {
    assert.equal(names.includes(rel), false, `${rel} is still there`);
  }
}

async function contentOf(session) {
  await session.convertCarried();
  const image = session.history.messages.find((m) => m.i);
  const blob = image ? await session.imageCells.read(image.i.cell, image.i.z) : null;
  const [file] = await session.vault.list();
  return {
    texts: session.history.messages.filter((m) => m.w).map((m) => m.w),
    image: blob ? decode((await openMedia(fromBase64(image.i.k), blob)).bytes) : null,
    vault: file ? decode((await session.vault.read(file.id)).bytes) : null,
    contacts: (await session.store.getContacts()).map((c) => [c.id, c.fsSend?.h?.v ?? null, c.fsReceive?.w?.v ?? null]),
  };
}

async function migratedPair({ duressPin = DURESS, ...options } = {}) {
  const dataDir = await tempDir();
  const id = await oldProfileIn(dataDir, { duress: duressPin, ...options });
  return { dataDir, id, copy: await copyDir(dataDir) };
}

test('the normal PIN moves an old profile into a room that opens everything it held: texts, the image, the Vault file, contacts with sealed chains and the SimpleX files', async () => {
  const { dataDir, id } = await migratedPair();
  const databases = await oldDatabases(dataDir, id);
  const { profiles, result } = await unlockWithRooms(dataDir, NORMAL);
  assert.equal(result.outcome, 'open');
  const { session } = result;
  assert.equal(session.slotId, id);
  assert.equal(session.containerState, 'none');
  assert.deepEqual(await contentOf(session), {
    texts: ['sealed text'], image: IMAGE_TEXT, vault: VAULT_TEXT, contacts: [['c0', 2, 2], ['c1', 2, 2]],
  });
  const live = session.forHalf('direct').databaseOf('simplex').dir;
  for (const [name, bytes] of Object.entries(databases)) {
    const held = await filesHolding(dataDir, bytes);
    const stem = name.slice(`db/${id}`.length);
    const want = stem.startsWith('-tor') ? path.join(path.dirname(live), 'tor', stem.slice('-tor'.length)) : path.join(live, stem);
    assert.deepEqual(held, [path.relative(dataDir, want).split(path.sep).join('/')], name);
  }
  await assertOldNamesGone(dataDir, id);
  await session.lock();
  await profiles.close();
});

test('the duress PIN moves the same profile into a fresh room: nothing it held is reachable', async () => {
  const { dataDir, id } = await migratedPair();
  const databases = await oldDatabases(dataDir, id);
  const { profiles, result } = await unlockWithRooms(dataDir, DURESS);
  assert.equal(result.outcome, 'open');
  assert.deepEqual(await contentOf(result.session), {
    texts: [], image: null, vault: null, contacts: [],
  });
  for (const [name, bytes] of Object.entries(databases)) assert.deepEqual(await filesHolding(dataDir, bytes), [], name);
  await assertOldNamesGone(dataDir, id);
  await result.session.lock();
  await profiles.close();
});

test('an old PBKDF2 profile moves on either PIN: the normal one keeps its contact, the duress one opens a fresh room', async () => {
  for (const [which, contacts] of [['normalPin', ['Zed']], ['duressPin', []]]) {
    const fixture = await pbkdf2Profile();
    const { profiles, result } = await unlockWithRooms(fixture.dataDir, fixture[which]);
    assert.equal(result.outcome, 'open', which);
    assert.deepEqual((await result.session.store.getContacts()).map((c) => c.name), contacts, which);
    assert.equal((await listing(fixture.dataDir)).includes(`slots/${fixture.slotId}`), false, which);
    await result.session.lock();
    await profiles.close();
  }
});

test('the one-time screen after a normal move keeps the old duress PIN when it is typed again; the normal PIN and a wrong PIN are refused', async () => {
  const { dataDir } = await migratedPair();
  const { profiles, result } = await unlockWithRooms(dataDir, NORMAL);
  const { session } = result;
  assert.equal(session.keepDuressAsked, true);
  assert.equal(session.restoreDuress, true);
  assert.equal(await session.keepDuress({ pin: bytesOf('9999') }), false);
  assert.equal(await session.keepDuress({ pin: bytesOf(NORMAL) }), false);
  assert.equal(session.keepDuressAsked, true);
  assert.equal(await session.keepDuress({ pin: bytesOf(DURESS) }), true);
  assert.equal(session.keepDuressAsked, false);
  assert.equal(session.restoreDuress, false);
  await session.lock();
  const byDuress = await profiles.unlock(bytesOf(DURESS));
  assert.equal(byDuress.outcome, 'open');
  assert.deepEqual((await contentOf(byDuress.session)).texts, []);
  await byDuress.session.lock();
  assert.equal((await profiles.unlock(bytesOf(NORMAL))).outcome, 'reject');
  await profiles.close();
});

test('the old duress PIN typed at the one-time screen is checked through the unlock\'s stretch: PBKDF2 on the PIN, then the old slot\'s kdf', async () => {
  const { dataDir } = await migratedPair();
  const calls = [];
  const recording = async (secret, salt, kdf = null) => {
    calls.push({ secret: Buffer.from(secret).toString('hex'), salt: Buffer.from(salt).toString('hex'), kdf });
    return stretchSecret(secret, salt, kdf);
  };
  const createUnlock = (options) => createRoomUnlock({ ...options, stretchSecret: recording });
  const { profiles, result } = await unlockWithRooms(dataDir, NORMAL, { createUnlock });
  const { session } = result;
  calls.length = 0;
  assert.equal(await session.keepDuress({ pin: bytesOf(DURESS) }), true);
  const onPin = calls.findIndex((c) => c.kdf === null);
  assert.ok(onPin >= 0);
  assert.equal(calls[onPin].secret, Buffer.from(bytesOf(DURESS)).toString('hex'));
  assert.equal(calls[onPin + 1].salt, calls[onPin].salt);
  assert.equal(calls[onPin + 1].kdf?.alg, 'argon2id');
  assert.equal(calls.filter((c) => c.kdf === null).length, 1);
  await session.lock();
  await profiles.close();
});

test('a skip at the one-time screen leaves the profile sole and the notice set, also after the next unlock; the old duress PIN then opens nothing', async () => {
  const { dataDir } = await migratedPair();
  const { profiles, result } = await unlockWithRooms(dataDir, NORMAL);
  result.session.skipDuress();
  assert.equal(result.session.keepDuressAsked, false);
  assert.equal(result.session.restoreDuress, true);
  await result.session.lock();
  const again = await profiles.unlock(bytesOf(NORMAL));
  assert.equal(again.session.keepDuressAsked, false);
  assert.equal(again.session.restoreDuress, true);
  await again.session.lock();
  assert.equal((await profiles.unlock(bytesOf(DURESS))).outcome, 'reject');
  await profiles.close();
});

test('a refused entry at the one-time screen after a move leaves the screen asked', async () => {
  const { dataDir } = await migratedPair();
  const { profiles, result } = await unlockWithRooms(dataDir, DURESS);
  const { session } = result;
  assert.equal(session.keepDuressAsked, true);
  assert.equal(session.restoreDuress, true);
  for (const pin of [DURESS, NORMAL, '9999']) assert.equal(await session.keepDuress({ pin: bytesOf(pin) }), false, pin);
  assert.equal(session.keepDuressAsked, true);
  await session.lock();
  await profiles.close();
});

test('a kill at the one-time screen keeps the moved room and the notice; the screen is not asked again', async () => {
  const { dataDir } = await migratedPair();
  const killed = await unlockWithRooms(dataDir, NORMAL);
  assert.equal(killed.result.session.keepDuressAsked, true);
  await killed.profiles.close();
  const { profiles, result } = await unlockWithRooms(dataDir, NORMAL, { seed: 'after kill' });
  assert.equal(result.outcome, 'open');
  assert.equal(result.session.keepDuressAsked, false);
  assert.equal(result.session.restoreDuress, true);
  assert.equal((await contentOf(result.session)).vault, VAULT_TEXT);
  await result.session.lock();
  await profiles.close();
});

test('a profile with a container stays in the old format on both PINs, and the old ring stays with it', async () => {
  for (const pin of [NORMAL, DURESS]) {
    const dataDir = await tempDir();
    const id = await oldProfileIn(dataDir, { container: CONTAINER_SIZES[0], databases: false });
    const { profiles, result } = await unlockWithRooms(dataDir, pin);
    assert.equal(result.outcome, pin === NORMAL ? 'normal' : 'duress');
    const names = await listing(dataDir);
    assert.ok(names.includes(`slots/${id}`));
    assert.ok(names.includes(RING_FILE));
    assert.equal(names.some((n) => n.startsWith('rooms/')), false);
    await result.session.lock();
    await profiles.close();
  }
});

test('moving one of two old profiles leaves the other opening as before and keeps the old ring; moving the last removes the ring', async () => {
  const dataDir = await tempDir();
  const a = await oldProfileIn(dataDir, { normal: NORMAL, duress: DURESS, databases: false });
  const b = await oldProfileIn(dataDir, {
    normal: OTHER, duress: null, image: false, vault: false, contacts: 0, databases: false,
  });
  const profiles = await openWithRooms(dataDir);
  const first = await profiles.unlock(bytesOf(NORMAL));
  assert.equal(first.session.slotId, a);
  await first.session.lock();
  let names = await listing(dataDir);
  assert.ok(names.includes(`slots/${b}`));
  assert.ok(names.includes(RING_FILE));
  const second = await profiles.unlock(bytesOf(OTHER));
  assert.equal(second.outcome, 'open');
  assert.equal(second.session.slotId, b);
  await second.session.lock();
  names = await listing(dataDir);
  assert.equal(names.includes(RING_FILE), false);
  assert.deepEqual(names.filter((n) => n.startsWith('slots/')), []);
  await profiles.close();
});

const DB_SET = /(db\/[0-9a-f]{16}\/)[ab]\//g;
const LIVE_ENTRY = /^db\/[0-9a-f]{16}\/[ab]\/(direct|tor)\/(?!\.v1-touch$).+$/;
const withoutListedUnlinks = (log) => log
  .filter(([op, p]) => !(op === 'unlink' && LIVE_ENTRY.test(p)))
  .map((entry) => entry.map((part) => (typeof part === 'string' ? part.replace(DB_SET, '$1S/') : part)));
const isEntryOp = ([op, p]) => ['openFile', 'stat', 'read', 'close'].includes(op) && /^db\/[0-9a-f]{16}\/S\/(direct|tor)\/(?!\.v1-touch$)/.test(p);
const withoutEntryOps = (log) => withoutListedUnlinks(log).filter((entry) => !isEntryOp(entry));
const entryOps = (log) => withoutListedUnlinks(log).filter(isEntryOp).map((entry) => JSON.stringify(entry)).sort();
const liveSetOf = (log) => log.find(([op]) => op === 'link')?.[2]?.split('/')[2];

async function migrationLog(dataDir, pin) {
  const log = [];
  let recording = false;
  const profiles = await openWithRooms(dataDir, { log: () => (recording ? log : null) });
  recording = true;
  const result = await profiles.unlock(bytesOf(pin));
  recording = false;
  await result.session.lock();
  await profiles.close();
  return log;
}

test('the order of the reads, writes, syncs and key calls of a move and its commit, with all 64 old cells read', async (t) => {
  t.mock.method(Date, 'now', () => FIRST_SLOT_OF_HOUR_MS);
  const { dataDir, copy, id } = await migratedPair();
  const normal = await migrationLog(dataDir, NORMAL);
  const duress = await migrationLog(copy, DURESS);
  assert.equal(liveSetOf(normal) !== undefined && liveSetOf(duress) !== undefined, true);
  if (liveSetOf(normal) === liveSetOf(duress)) assert.deepEqual(withoutListedUnlinks(duress), withoutListedUnlinks(normal));
  else assert.deepEqual(withoutEntryOps(duress), withoutEntryOps(normal));
  assert.deepEqual(entryOps(duress), entryOps(normal));
  assert.ok(entryOps(normal).length > 0);
  const unlinked = (log) => log.filter(([op, p]) => op === 'unlink' && LIVE_ENTRY.test(p)).map(([, p]) => p.split('/').slice(-2).join('/'));
  assert.deepEqual(unlinked(normal), []);
  assert.deepEqual(unlinked(duress).sort(), ['direct/_agent.db', 'direct/_chat.db', 'direct/_chat.db-wal', 'tor/_chat.db']);
  for (const log of [normal, duress]) {
    for (const dir of ['media', 'vault']) {
      assert.equal(log.filter(([op, p]) => op === 'read' && p === `${dir}/${id}`).length, IMAGE_CELLS, dir);
    }
  }
});

function failingOnce(match) {
  let failed = false;
  return (files) => ({
    ...files,
    async unlink(p) {
      if (!failed && match(p)) {
        failed = true;
        throw Object.assign(new Error('injected unlink failure'), { code: 'EIO' });
      }
      return files.unlink(p);
    },
  });
}

async function openWithFiles(dataDir, wrap) {
  const { roomsOn } = await import('../helpers/roomMigrateWorld.mjs');
  const { openProfiles } = await import('../fast-kdf.mjs');
  const { simplexLikeDriver, toxLikeDriver } = await import('../helpers.mjs');
  const rooms = roomsOn(dataDir);
  return openProfiles(dataDir, { drivers: [toxLikeDriver(), simplexLikeDriver()], rooms: { ...rooms, files: wrap(rooms.files) } });
}

const isUnlockError = (err) => err instanceof RoomUnlockError && err.code === 'UNLOCK_ERROR';

test('an unlink that fails at the move ends the unlock with the error line on either PIN; the same process finishes the old names before it takes the next PIN, and the next start does too', async () => {
  for (const [pin, retyped, outcome] of [[NORMAL, NORMAL, 'open'], [DURESS, NORMAL, 'reject'], [DURESS, DURESS, 'open']]) {
    const { dataDir, id } = await migratedPair();
    const profiles = await openWithFiles(dataDir, failingOnce((p) => p === `media/${id}`));
    await assert.rejects(profiles.unlock(bytesOf(pin)), isUnlockError, pin);
    let names = await listing(dataDir);
    assert.ok(names.includes(`slots/${id}`), pin);
    assert.ok(names.includes(`media/${id}`), pin);
    assert.ok(names.includes(`rooms/${id}`), pin);
    const again = await profiles.unlock(bytesOf(retyped));
    await assertOldNamesGone(dataDir, id);
    assert.equal(again.outcome, outcome, `${pin} then ${retyped}`);
    if (pin === NORMAL) assert.equal((await contentOf(again.session)).vault, VAULT_TEXT);
    if (pin === DURESS && again.session) assert.deepEqual((await contentOf(again.session)).texts, []);
    await again.session?.lock();
    await profiles.close();
  }
  const { dataDir, id } = await migratedPair();
  const killed = await openWithFiles(dataDir, failingOnce((p) => p === `media/${id}`));
  await assert.rejects(killed.unlock(bytesOf(NORMAL)), isUnlockError);
  await killed.close();
  const next = await openWithRooms(dataDir, { seed: 'next start' });
  await assertOldNamesGone(dataDir, id);
  const again = await next.unlock(bytesOf(NORMAL));
  assert.equal((await contentOf(again.session)).vault, VAULT_TEXT);
  await again.session.lock();
  await next.close();
});

test('the old ring\'s removal repeats at every start until it succeeds, and a failed removal does not end the start', async () => {
  const { dataDir } = await migratedPair();
  const profiles = await openWithFiles(dataDir, failingOnce((p) => p === RING_FILE));
  const result = await profiles.unlock(bytesOf(NORMAL));
  assert.equal(result.outcome, 'open');
  await result.session.lock();
  await profiles.close();
  assert.ok((await listing(dataDir)).includes(RING_FILE));
  const next = await openWithRooms(dataDir, { seed: 'ring retry' });
  assert.equal((await listing(dataDir)).includes(RING_FILE), false);
  await next.close();
});

test('an image of the largest kept size moves whole into a room cell', async () => {
  const dataDir = await tempDir();
  await oldProfileIn(dataDir, { bigCell: true, vault: false, contacts: 0, databases: false });
  const { profiles, result } = await unlockWithRooms(dataDir, NORMAL);
  const image = result.session.history.messages.find((m) => m.i);
  assert.ok(image.i.z > 200_000);
  const blob = await result.session.imageCells.read(image.i.cell, image.i.z);
  assert.equal((await openMedia(fromBase64(image.i.k), blob)).bytes.length, 200_000);
  await result.session.lock();
  await profiles.close();
});

test('a SimpleX main file shorter than its salt moves with its half started and survives the next unlock', async () => {
  const dataDir = await tempDir();
  const id = await oldProfileIn(dataDir, { image: false, vault: false, contacts: 0, databases: false });
  await fs.mkdir(path.join(dataDir, 'db'), { recursive: true });
  const short = new Uint8Array(8).fill(9);
  await fs.writeFile(path.join(dataDir, 'db', `${id}_chat.db`), short);
  const first = await unlockWithRooms(dataDir, NORMAL);
  await first.result.session.lock();
  await first.profiles.close();
  const second = await unlockWithRooms(dataDir, NORMAL, { seed: 'second' });
  const live = second.result.session.forHalf('direct').databaseOf('simplex').dir;
  assert.deepEqual(new Uint8Array(await fs.readFile(path.join(live, '_chat.db'))), short);
  await second.result.session.lock();
  await second.profiles.close();
});

test('an old-format profile made beside rooms, with no other old profile, writes its ring before the session uses it', async () => {
  const dataDir = await tempDir();
  const profiles = await openWithRooms(dataDir);
  assert.equal((await listing(dataDir)).includes(RING_FILE), false);
  const session = await profiles.create({ normalPin: bytesOf(NORMAL), containerBytes: CONTAINER_SIZES[0] });
  assert.ok((await listing(dataDir)).includes(RING_FILE));
  const onDisk = JSON.parse(await fs.readFile(path.join(dataDir, RING_FILE), 'utf8'));
  assert.equal(onDisk.id, session.ring.get().id);
  await session.lock();
  await profiles.close();
});

test('with rooms on, a create that brings a duress PIN and no container is refused and writes nothing; a container profile may still bring one', async () => {
  const dataDir = await tempDir();
  const profiles = await openWithRooms(dataDir);
  const before = await listing(dataDir);
  await assert.rejects(profiles.create({ normalPin: bytesOf(NORMAL), duressPin: bytesOf(DURESS) }), { code: 'CREATE_WITH_DURESS' });
  await assert.rejects(profiles.create({ normalPin: bytesOf(NORMAL), duressPin: bytesOf(DURESS), room: false }), { code: 'CREATE_WITH_DURESS' });
  assert.deepEqual(await listing(dataDir), before);
  const session = await profiles.create({ normalPin: bytesOf(NORMAL), duressPin: bytesOf(DURESS), containerBytes: CONTAINER_SIZES[0] });
  await session.lock();
  const byDuress = await profiles.unlock(bytesOf(DURESS));
  assert.equal(byDuress.outcome, 'duress');
  await byDuress.session.lock();
  await profiles.close();
});

test('two unlocks of one old profile at once in one process move it once: one opens the room, the other gets the error line, and the room holds everything', async () => {
  const { dataDir, id } = await migratedPair();
  const profiles = await openWithRooms(dataDir);
  const both = await Promise.allSettled([profiles.unlock(bytesOf(NORMAL)), profiles.unlock(bytesOf(NORMAL))]);
  const opened = both.filter((r) => r.status === 'fulfilled');
  assert.equal(opened.length, 1, JSON.stringify(both.map((r) => r.reason?.message ?? r.value?.outcome)));
  assert.equal(opened[0].value.outcome, 'open');
  assert.ok(isUnlockError(both.find((r) => r.status === 'rejected').reason));
  await opened[0].value.session.lock();
  await assertOldNamesGone(dataDir, id);
  const again = await profiles.unlock(bytesOf(NORMAL));
  assert.deepEqual(await contentOf(again.session), {
    texts: ['sealed text'], image: IMAGE_TEXT, vault: VAULT_TEXT, contacts: [['c0', 2, 2], ['c1', 2, 2]],
  });
  await again.session.lock();
  await profiles.close();
});

test('64 contacts at their caps move whole with the normal PIN, chains sealed', async () => {
  const { dataDir, copy } = await migratedPair({
    contacts: MIGRATED_CONTACTS, replay: 200, image: false, vault: false, databases: false,
  });
  const normal = await unlockWithRooms(dataDir, NORMAL);
  await normal.result.session.convertCarried();
  const contacts = await normal.result.session.store.getContacts();
  assert.equal(contacts.length, MIGRATED_CONTACTS);
  assert.ok(contacts.every((c) => c.fsSend?.h?.v === 2 && c.fsReceive?.w?.v === 2));
  await normal.result.session.lock();
  await normal.profiles.close();
  const duress = await unlockWithRooms(copy, DURESS);
  assert.deepEqual(await duress.result.session.store.getContacts(), []);
  await duress.result.session.lock();
  await duress.profiles.close();
});

test('an Argon2id profile without a duress PIN moves on its PIN; the one-time screen is still asked, nothing is marked lost, and no PIN is kept on it', async () => {
  const { dataDir } = await migratedPair({ duressPin: null });
  const { profiles, result } = await unlockWithRooms(dataDir, NORMAL);
  const { session } = result;
  assert.equal(result.outcome, 'open');
  assert.equal(session.keepDuressAsked, true);
  assert.equal(session.restoreDuress, false);
  for (const pin of [DURESS, NORMAL, '9999']) assert.equal(await session.keepDuress({ pin: bytesOf(pin) }), false, pin);
  assert.deepEqual((await contentOf(session)).texts, ['sealed text']);
  await session.lock();
  await profiles.close();
});

function liveSetDirOf(dataDir, session) {
  return path.relative(dataDir, path.dirname(session.forHalf('direct').databaseOf('simplex').dir)).split(path.sep).join('/');
}

async function databaseShape(dataDir, session) {
  const [, id, set] = liveSetDirOf(dataDir, session).split('/');
  const out = [];
  for (const rel of await listing(dataDir)) {
    if (!rel.startsWith('db/')) continue;
    const stat = await fs.stat(path.join(dataDir, rel));
    const named = rel.replace(`db/${id}`, 'db/ID').replace(/^db\/ID\/([ab])/, (_, s) => `db/ID/${s === set ? 'live' : 'other'}`);
    out.push(`${named} ${stat.isFile() ? stat.size : 'dir'}`);
  }
  return out.sort();
}

async function shapesOverTwoUnlocks(dataDir, pin, databases = {}) {
  const shapes = [];
  for (let round = 0; round < 2; round += 1) {
    const { profiles, result } = await unlockWithRooms(dataDir, pin);
    shapes.push(await databaseShape(dataDir, result.session));
    for (const [name, bytes] of Object.entries(databases)) {
      const held = await filesHolding(dataDir, bytes);
      const live = `${liveSetDirOf(dataDir, result.session)}/`;
      shapes.push(`${name}: ${held.map((rel) => (rel.startsWith(live) ? `live/${rel.slice(live.length)}` : rel)).join(',')}`);
    }
    await result.session.lock();
    await profiles.close();
  }
  return shapes;
}

test('the database sets of a room over a move and the next unlock', async () => {
  const { dataDir, id, copy } = await migratedPair();
  const databases = await oldDatabases(dataDir, id);
  const empty = await tempDir();
  await oldProfileIn(empty, {
    image: false, vault: false, contacts: 0, databases: false,
  });
  const normal = await shapesOverTwoUnlocks(dataDir, NORMAL, databases);
  const duress = await shapesOverTwoUnlocks(copy, DURESS, databases);
  const reference = await shapesOverTwoUnlocks(empty, NORMAL);
  const heldNowhere = Object.keys(databases).map((name) => `${name}: `);
  assert.deepEqual(duress, [reference[0], ...heldNowhere, reference[1], ...heldNowhere]);
  for (const line of normal.filter((entry) => typeof entry === 'string')) assert.match(line, /: live\/(direct|tor)\/[^,]+$/);
  assert.ok(normal[0].some((entry) => entry.startsWith('db/ID/live/direct/_chat.db ')));
  assert.equal(duress[0].some((entry) => entry.startsWith('db/ID/live/') && !entry.endsWith(' dir')), false);
});

async function terminalAskAfterMove(dataDir, pin) {
  const { askKeepWipePin } = await import('../../terminal/run.js');
  const { profiles, result } = await unlockWithRooms(dataDir, pin);
  const lines = [];
  const secrets = ['9999', ''];
  await askKeepWipePin(result.session, {
    readSecret: async (prompt) => { lines.push(`? ${prompt}`); return bytesOf(secrets.shift()); },
    info: (line) => lines.push(line),
    fail: (line) => lines.push(`! ${line}`),
  }, { delayMs: 0 });
  const after = [result.session.keepDuressAsked, result.session.restoreDuress];
  await result.session.lock();
  await profiles.close();
  return { lines, after };
}

test('the terminal\'s one-time ask after a move has one text, and a skip leaves the notice set', async () => {
  const { dataDir, copy } = await migratedPair();
  const normal = await terminalAskAfterMove(dataDir, NORMAL);
  const duress = await terminalAskAfterMove(copy, DURESS);
  assert.deepEqual(duress, normal);
  assert.equal(normal.lines.length, 4);
  assert.deepEqual(normal.after, [false, true]);
});

test('a cell file of the wrong size is listed as not moved', async () => {
  const { dataDir, id, copy } = await migratedPair();
  for (const dir of [dataDir, copy]) await fs.writeFile(path.join(dir, 'media', id), new Uint8Array(10));
  const notMovedOn = async (dir, pin) => {
    const { profiles, result } = await unlockWithRooms(dir, pin);
    const left = result.session.notMoved;
    await result.session.lock();
    await profiles.close();
    return left;
  };
  const normal = await notMovedOn(dataDir, NORMAL);
  const duress = await notMovedOn(copy, DURESS);
  assert.deepEqual(normal.cellFiles, ['media']);
  assert.deepEqual(duress, {
    contacts: [], identities: 0, images: 0, vaultFiles: 0, groups: 0, devices: 0, name: false, cellFiles: ['media'],
  });
});
