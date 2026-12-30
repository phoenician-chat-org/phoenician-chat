import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CONTACT_FORMAT } from '../../lib/phoenician-core/js/core/contact.js';
import { createHash } from 'node:crypto';
import {
  CHAIN_SPECS, CLASSES, HELD_ENTRY_BYTES, heldTableSlots, keyDeletionTime, messageKeyFor, sealedMessageKey, seedClassChains, slotAt, trialOrder,
} from '../../lib/phoenician-core/js/lib/chain.js';
import { DEADLINE_KEY, RING_NOT_READY, decodeRingMark } from '../../lib/phoenician-core/js/lib/deadline.js';
import { createInbox, INBOX_KEEP, INBOX_OPENED } from '../../lib/phoenician-core/js/lib/inbox.js';
import { decodeMessageWire, encodeMessageWire, openKeptMessageWire } from '../../lib/phoenician-core/js/core/message.js';
import { createRing, tendRing } from '../../lib/phoenician-core/js/lib/ring.js';
import { fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { startEngine } from '../../src/engine/engine.js';
import {
  CARRIED_SEED, ROOM_CHAIN_FLAGS, ROOM_ROW_MASKED, carriedClassChains, isCarriedContact,
} from '../../src/session/carriedChains.js';
import { createDeadlineKeys, linuxDeadlineDevice } from '../../src/session/deadlineKeys.js';
import { deadlineWindow, emptyOldProfile } from '../../src/session/migrate.js';
import { RoomUnlockError, linuxRoomDevice } from '../../src/session/roomProfiles.js';
import { ROOM_SESSION_FORMAT, expireHeldKeys, packRoomContact } from '../../src/session/roomState.js';
import { toxLikeDriver, tempDir } from '../helpers.mjs';
import { FakeDisk, fakeRoomFiles } from '../helpers/roomFakeFs.mjs';
import { CLOCK } from '../helpers/roomUnlockWorld.mjs';
import {
  DURESS, MODES, MigrateWorld, NORMAL, OLD_DATABASES, X, deadlineKeyOf, durableBytes, fullOld, oldDisk, oldNamesWhole, placeOldRing, placeOldSlot, sessionContent,
} from '../helpers/roomMigrateFake.mjs';
import { SEALED_RING_FILE, removeDeadSealedRing } from '../../src/session/sealedOldRing.js';
import { oldRingTendDue } from '../../src/session/session.js';
import { openSealedRing, readSealedRing, sealRing } from '../../lib/phoenician-core/js/lib/sealedRing.js';
import { carryVariant } from '../helpers/roomCarryVariants.mjs';

const keysAt = () => async (cls, slot) => ({ status: DEADLINE_KEY, key: deadlineKeyOf(cls, slot) });
const RECEIVE_ROOT = new Uint8Array(32).fill(9);
const SEND_ROOT = new Uint8Array(32).fill(8);
const EC = { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' };
const V6_IDENTITY = {
  myPublicKey: { kty: 'EC', crv: 'P-384', x: 'x', y: 'y' }, myKemSeed: 'seed', myKemPublicKey: 'kem', myKemKeyHash: 'kem hash', format: CONTACT_FORMAT,
};

async function talkingOld(made, ring) {
  const contact = {
    id: 'c0', name: 'peer', createdAt: CLOCK, ...V6_IDENTITY, pseudonym: 'p0', theirPublicKey: EC,
    fsSend: await seedClassChains(SEND_ROOT, CLOCK, ring),
    fsReceive: await seedClassChains(RECEIVE_ROOT, CLOCK, ring),
  };
  const peer = {
    id: 'me', name: 'me', ...V6_IDENTITY, theirPublicKey: EC,
    fsSend: await seedClassChains(RECEIVE_ROOT, CLOCK, null),
    fsReceive: await seedClassChains(SEND_ROOT, CLOCK, null),
  };
  return { old: { ...made.old, contacts: [contact] }, contact, peer };
}

async function movedWorld({ contacts = 2, variant = {}, duress = false } = {}) {
  const made = await oldDisk();
  const { old, ring } = await fullOld(made.old, { contacts });
  placeOldRing(made.disk, ring);
  const w = new MigrateWorld(made.disk, { ring, contacts, ...variant });
  const session = await w.migrate(duress ? DURESS : NORMAL, old, duress);
  return {
    made, old, ring, w, session,
  };
}

function liveSealedCells(disk, now) {
  const header = readSealedRing(durableBytes(disk, SEALED_RING_FILE));
  return header.cells.filter(({ cls, slot }) => keyDeletionTime(slot, CHAIN_SPECS[cls]) > now).length;
}

async function roomState(w, pin) {
  w.newProcess();
  assert.equal((await w.profiles.start()).screen, 'ready');
  const opened = await w.profiles.unlock.attempt(pin);
  await w.profiles.unlock.afterScreen();
  assert.equal(opened.screen, 'open');
  return opened.room.state;
}

const rowsOf = (chain, cls) => {
  const held = fromBase64(chain.held);
  return Array.from({ length: heldTableSlots(CHAIN_SPECS[cls]) }, (_, i) => held.subarray(i * HELD_ENTRY_BYTES, (i + 1) * HELD_ENTRY_BYTES));
};

function checkCarriedInPlace(state, old, ring) {
  old.contacts.forEach((contact, n) => {
    const record = state.contacts[n];
    for (const direction of ['fsSend', 'fsReceive']) {
      for (const cls of CLASSES) {
        const spec = CHAIN_SPECS[cls];
        const legacy = contact[direction][cls];
        const { flag, chain } = record.chains[direction][cls];
        assert.equal(flag, ROOM_CHAIN_FLAGS.carried, `${contact.id} ${direction} ${cls} flag`);
        assert.equal(chain.epoch, legacy.epoch);
        assert.equal(chain.cursor, legacy.epoch + spec.leadSlots);
        assert.equal(chain.nonce, legacy.nonce);
        const masked = fromBase64(legacy.held);
        rowsOf(chain, cls).forEach((row, index) => {
          const slot = chain.epoch - spec.graceSlots + index;
          const at = slot - legacy.first;
          const inHeld = ring && legacy.ringId === ring.id && at >= 0 && at * 32 < masked.length;
          if (inHeld) {
            assert.equal(row[0], ROOM_ROW_MASKED, `${cls} slot ${slot}`);
            assert.deepEqual([...row.subarray(1, 33)], [...masked.subarray(at * 32, at * 32 + 32)]);
          } else {
            assert.equal(row[0], 0, `${cls} slot ${slot} dead`);
          }
        });
      }
    }
  });
}

test('a move leaves each contact\'s old masked rows in place in its record, flagged carried', async () => {
  const normal = await movedWorld();
  const asked = normal.w.deadlines.asks.length;
  await normal.session.lock();
  const state = await roomState(normal.w, NORMAL);
  checkCarriedInPlace(state, normal.old, normal.ring);
  assert.equal(asked, deadlineWindow(CLOCK).length + liveSealedCells(normal.made.disk, CLOCK));

  const duress = await movedWorld({ duress: true });
  await duress.session.lock();
  const fresh = await roomState(duress.w, DURESS);

  const empty = await oldDisk();
  for (const path of Object.keys(OLD_DATABASES)) empty.disk.unlink(path);
  const w = new MigrateWorld(empty.disk, { ring: duress.ring });
  const emptyOld = { ...emptyOldProfile(), hasDuress: true, restore: empty.old.restore };
  await (await w.migrate(NORMAL, emptyOld, false)).lock();
  const plain = await roomState(w, NORMAL);

  const shape = (s) => ({
    contacts: s.contacts.map((r) => [...Object.values(r.chains).flatMap((set) => Object.values(set).map((c) => c.flag)), [...r.rest]].join()),
    pending: s.pending,
    inbox: [...s.inbox],
    streams: Object.fromEntries(['history', 'vaultIndex', 'groups', 'devices'].map((n) => [n, [...s.streams[n]].join()])),
    cells: s.cells.map((c) => c.state),
    restore: s.flags[0] & 1,
    salts: JSON.stringify(Object.values(s.databaseSalts).map((h) => [h.started, Object.values(h.salts).map((v) => v === null)])),
  });
  assert.deepEqual(shape(fresh), shape(plain));
  for (const record of fresh.contacts) {
    for (const set of Object.values(record.chains)) for (const { flag } of Object.values(set)) assert.equal(flag, ROOM_CHAIN_FLAGS.absent);
  }
});

test('teeth: a move that converts the chains before the screen fails the in-place check', async () => {
  const broken = await movedWorld({ variant: await carryVariant('convertsBeforeScreen') });
  broken.w.releaseRing();
  await broken.session.lock();
  const state = await roomState(broken.w, NORMAL);
  assert.throws(() => checkCarriedInPlace(state, broken.old, broken.ring));
});

async function checkCarriedK1a(expire = expireHeldKeys) {
  const ring = tendRing(createRing(), CLOCK).ring;
  const chains = await seedClassChains(RECEIVE_ROOT, CLOCK, ring);
  const sets = carriedClassChains(chains, ring, CLOCK);
  const contact = {
    id: 'c0', pendingSeed: CARRIED_SEED, fsSend: null, fsReceive: null, carried: { fsSend: sets, fsReceive: sets },
  };
  const records = [packRoomContact(contact), ...Array.from({ length: ROOM_SESSION_FORMAT.tables.contacts.count - 1 }, () => packRoomContact(null))];
  const later = CLOCK + 2 * 3600;
  const walked = await expire({ contacts: records }, later);
  const spec = CHAIN_SPECS.h;
  const { chain } = walked.contacts[0].chains.fsReceive.h;
  let killed = 0;
  let kept = 0;
  rowsOf(chain, 'h').forEach((row, index) => {
    const slot = chain.epoch - spec.graceSlots + index;
    const before = rowsOf(sets.h.chain, 'h')[index][0];
    if (before !== ROOM_ROW_MASKED) return;
    if (keyDeletionTime(slot, spec) <= later) {
      assert.equal(row[0], 0, `slot ${slot} past its deadline`);
      killed += 1;
    } else {
      assert.equal(row[0], ROOM_ROW_MASKED);
      kept += 1;
    }
  });
  assert.ok(killed > 0 && kept > 0, `${killed} killed, ${kept} kept`);
}

test('every save tombstones a carried row whose slot passed its deadline and keeps the others', async () => {
  await checkCarriedK1a();
  const { expireHeldKeys: broken } = await carryVariant('carriedSkipsK1a');
  await assert.rejects(checkCarriedK1a(broken));
});

async function checkNotNowRefuses(variant = {}) {
  for (const duress of [false, true]) {
    const made = await oldDisk();
    const { old, ring } = await fullOld(made.old, { contacts: 2 });
    const w = new MigrateWorld(made.disk, { ring, ...variant });
    const image = old.history.messages[0].i;
    w.gate.notNow = (cls, slot) => cls === image.c && slot === image.s;
    await assert.rejects(w.migrate(duress ? DURESS : NORMAL, old, duress), (err) => err instanceof RoomUnlockError && err.code === 'UNLOCK_ERROR');
    assert.equal(oldNamesWhole(made.disk, made.databases), null);
    assert.equal(made.disk.exists(`rooms/${X}`), false);
    w.gate.notNow = () => false;
    const session = await w.migrate(duress ? DURESS : NORMAL, old, duress);
    if (!duress) assert.equal((await sessionContent(session)).imageText, 'an old image');
    await session.lock();
  }
}

test('a deadline key that is not ready at the move refuses it on either PIN with the same error, writes nothing, and the next try moves everything', async () => {
  await checkNotNowRefuses();
  await assert.rejects(checkNotNowRefuses(await carryVariant('notNowAsGone')));
});

async function checkMoveAcrossSlot(variant = {}) {
  const spec = CHAIN_SPECS.h;
  const boundary = (slotAt(CLOCK, spec) + 1) * spec.slotSeconds;
  for (const duress of [false, true]) {
    const made = await oldDisk();
    const w = new MigrateWorld(made.disk, {
      now: boundary - 1,
      ...variant,
      deadlinesOf: (world) => createDeadlineKeys({
        device: linuxDeadlineDevice(world.files), files: world.files, now: () => world.now, monotonic: () => 0,
      }),
    });
    assert.equal((await w.profiles.unlock.start()).screen, 'ready');
    w.now = boundary + 1;
    const session = await w.migrate(duress ? DURESS : NORMAL, made.old, duress);
    assert.equal(made.disk.exists(`rooms/${X}`), true);
    await session.lock();
  }
}

test('a move just after a slot boundary, with the last tend just before it, tends again and moves on either PIN', async () => {
  await checkMoveAcrossSlot();
  await assert.rejects(checkMoveAcrossSlot(await carryVariant('noTendAgain')));
});

async function checkSeenFloor(create = createDeadlineKeys) {
  for (const floor of [CLOCK + 5 * 86_400, CLOCK - 100]) {
    const disk = new FakeDisk();
    const files = fakeRoomFiles(disk);
    let n = 0;
    const random = (length) => new Uint8Array(createHash('sha256').update(`r${n++}`).digest()).subarray(0, length);
    const keys = create({
      device: linuxDeadlineDevice(files, { random }), files, now: () => CLOCK, monotonic: () => 0, seenFloor: async () => floor,
    });
    await keys.tend({ headExists: false });
    assert.equal(await keys.effective(), Math.max(CLOCK, floor));
    assert.equal(decodeRingMark(disk.read('ring-mark')).seen, Math.max(CLOCK, floor));
  }
}

test('the first ring-mark starts at the old ring\'s highest time when that is later than now, and at now otherwise', async () => {
  await checkSeenFloor();
  const { createDeadlineKeys: broken } = await carryVariant('seenFromNow');
  await assert.rejects(checkSeenFloor(broken));
  const later = Math.floor(Date.now() / 1000) + 5 * 86_400;
  const device = linuxRoomDevice(await tempDir(), { oldRing: async () => ({ seen: later }) });
  await device.deadlines.tend({ headExists: false });
  assert.ok(await device.deadlines.effective() >= later);
});

test('until its conversion a carried contact answers not now to a send, a receive and a kept wire; a wire kept during the carry opens after it, and every held key is the old one', async () => {
  const made = await oldDisk();
  const ring = tendRing(createRing(), CLOCK).ring;
  const { old, contact, peer } = await talkingOld(made, ring);
  placeOldRing(made.disk, ring);
  const w = new MigrateWorld(made.disk, { ring });
  const session = await w.migrate(NORMAL, old, false);
  const keys = (cls, slot) => w.deadlines.ask(cls, slot);
  const now = CLOCK * 1000;
  const [carried] = await session.store.getContacts();
  assert.ok(isCarriedContact(carried));
  assert.equal(carried.fsSend, null);
  const { wire } = await encodeMessageWire({ contact: peer, message: 'kept', now });
  const notNow = (err) => err?.code === RING_NOT_READY;
  await assert.rejects(decodeMessageWire({ contact: carried, wire, now, keys }), notNow);
  await assert.rejects(encodeMessageWire({ contact: carried, message: 'out', now, keys }), notNow);
  const order = trialOrder(contact.fsReceive);
  assert.equal((await openKeptMessageWire({ contact: carried, wire, order, now, keys })).status, INBOX_KEEP);
  await session.inbox.save({ ...createInbox(), entries: [{ contact: 'c0', arrival: CLOCK, bytes: wire }] });

  w.releaseRing();
  await session.convertCarried();
  const [converted] = await session.store.getContacts();
  assert.equal(isCarriedContact(converted), false);
  assert.equal(converted.fsReceive.h.v, 2);
  const [kept] = session.inbox.get().entries;
  const opened = await openKeptMessageWire({ contact: converted, wire: kept.bytes, order, now, keys });
  assert.equal(opened.status, INBOX_OPENED);
  assert.equal(opened.message.plaintext, 'kept');
  for (const direction of ['fsSend', 'fsReceive']) {
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      const legacy = contact[direction][cls];
      for (let slot = legacy.first; slot < legacy.epoch + spec.leadSlots; slot += 1) {
        const want = await messageKeyFor(legacy, slot, spec, ring);
        const got = await sealedMessageKey(converted[direction][cls], slot, spec, keysAt());
        assert.deepEqual([...got.key], [...want], `${direction} ${cls} ${slot}`);
      }
    }
  }
  await session.lock();
});

async function checkEngineTend(start = startEngine) {
  const { w, session } = await movedWorld();
  const engine = await start({ session: session.forHalf('direct'), drivers: [toxLikeDriver()], now: () => CLOCK * 1000 });
  try {
    await engine.tendDeadlines();
    assert.ok((await session.store.getContacts()).every(isCarriedContact));
    w.releaseRing();
    await session.convertCarried();
    await engine.tendDeadlines();
    assert.ok((await session.store.getContacts()).every((c) => c.fsSend?.h?.v === 2 && !isCarriedContact(c)));
  } finally {
    await engine.stop();
    await session.lock();
  }
}

test('the engine\'s deadline tend runs beside carried contacts and leaves them to their conversion', async () => {
  await checkEngineTend();
  await assert.rejects(checkEngineTend((await carryVariant('seedsCarried')).startEngine));
});

async function checkCarryCas(variant = {}) {
  const moved = await movedWorld({ contacts: 3, variant });
  const { w, session } = moved;
  let changed = null;
  let asks = 0;
  const sealedAsks = liveSealedCells(w.disk, CLOCK);
  w.gate.notNow = () => {
    asks += 1;
    if (asks <= sealedAsks) return false;
    changed ??= (async () => {
      await session.store.deleteContact('c0');
      await session.store.updateContact('c1', {
        pendingSeed: null, fsSend: null, fsReceive: null, theirPublicKey: null,
      });
    })();
    return false;
  };
  w.releaseRing();
  await session.convertCarried();
  await changed;
  const list = await session.store.getContacts();
  assert.deepEqual(list.map((c) => c.id), ['c1', 'c2']);
  assert.equal(list[0].fsSend, null);
  assert.equal(list[0].pendingSeed, null);
  assert.equal(list[1].fsSend.h.v, 2);
  await session.flush();
  await session.lock();
  const state = await roomState(w, NORMAL);
  const flags = (record) => Object.values(record.chains).flatMap((set) => Object.values(set).map((c) => c.flag));
  assert.ok(state.contacts.every((record) => !flags(record).includes(ROOM_CHAIN_FLAGS.carried)));
  assert.deepEqual(flags(state.contacts[0]), Array(6).fill(ROOM_CHAIN_FLAGS.absent));
  assert.deepEqual(flags(state.contacts[1]), Array(6).fill(ROOM_CHAIN_FLAGS.sealed));
}

test('a contact deleted or reset while its chains are being converted drops them: the conversion lands only on a contact that still carries what it converted', async () => {
  await checkCarryCas();
  await assert.rejects(checkCarryCas(await carryVariant('noCompareAndSet')));
});

async function keysKept(session, old, ring, now) {
  await session.convertCarried();
  const contacts = await session.store.getContacts();
  assert.equal(contacts.length, old.contacts.length);
  for (const [n, contact] of old.contacts.entries()) {
    const moved = contacts.find((c) => c.id === contact.id);
    assert.equal(isCarriedContact(moved), false, contact.id);
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      const legacy = contact.fsReceive[cls];
      for (let slot = legacy.first; slot < legacy.epoch + spec.leadSlots; slot += 1) {
        const got = await sealedMessageKey(moved.fsReceive[cls], slot, spec, keysAt());
        if (keyDeletionTime(slot, spec) <= now) {
          assert.notEqual(got.status, DEADLINE_KEY, `${n} ${cls} ${slot} past its deadline`);
        } else {
          assert.deepEqual([...got.key], [...await messageKeyFor(legacy, slot, spec, ring)], `${n} ${cls} ${slot}`);
        }
      }
    }
  }
}

async function carriedBase(variant = {}) {
  const moved = await movedWorld({ variant });
  await moved.session.lock();
  return moved;
}

async function reopened(disk, ring, variant, now = CLOCK) {
  const w = new MigrateWorld(disk, { ring, now, ...variant });
  assert.equal((await w.profiles.start()).screen, 'ready');
  const opened = await w.profiles.attempt(NORMAL);
  assert.ok(opened.session, opened.screen);
  w.releaseRing();
  return { w, session: opened.session };
}

async function checkCommitStops(variant = {}) {
  const base = await carriedBase(variant);
  const probe = base.made.disk.clone();
  const first = await reopened(probe, base.ring, variant);
  await first.session.convertCarried();
  const from = probe.opCount;
  await first.session.flush();
  const ops = probe.opCount - from;
  await first.session.lock();
  assert.ok(ops > 10, `${ops} operations in the conversion's commit`);
  const failures = [];
  for (let at = 0; at < ops; at += 1) {
    const disk = base.made.disk.clone();
    const run = await reopened(disk, base.ring, variant);
    await run.session.convertCarried();
    disk.control = { stopAt: disk.opCount + at };
    await run.session.flush().catch(() => {});
    disk.control = null;
    disk.crash(MODES[at % MODES.length], at);
    try {
      const next = await reopened(disk, base.ring, variant);
      await keysKept(next.session, base.old, base.ring, CLOCK);
      await next.session.lock();
    } catch (err) {
      failures.push(`op ${at}: ${err.message.split('\n')[0]}`);
    }
  }
  return failures;
}

async function checkSaveWhileCarried(variant = {}) {
  const base = await carriedBase(variant);
  const w = new MigrateWorld(base.made.disk, { ring: base.ring, ...variant });
  await w.profiles.start();
  const { session } = await w.profiles.attempt(NORMAL);
  await session.saveGroups([]);
  await session.flush();
  assert.equal(session.locked, false, 'the save failed');
  assert.equal(session.carriedContacts, base.old.contacts.length);
  await session.lock();
  const next = await reopened(base.made.disk, base.ring, variant);
  await keysKept(next.session, base.old, base.ring, CLOCK);
  await next.session.lock();
}

test('a stop at any operation of the conversion\'s commit leaves either the carried chains or the converted ones, and the next unlock converts again with every key kept', async () => {
  assert.deepEqual(await checkCommitStops(), []);
});

test('a save before the conversion keeps the carried chains in place', async () => {
  await checkSaveWhileCarried();
  await assert.rejects(checkSaveWhileCarried(await carryVariant('packsWithoutCarried')));
});

test('a deadline that passes between a stop before the conversion\'s commit and the next unlock kills that slot\'s carried row; the rest converts with its old keys', async () => {
  const base = await carriedBase();
  const killed = await reopened(base.made.disk, base.ring, {});
  await killed.session.convertCarried();
  base.made.disk.crash('lost');
  const later = CLOCK + 2 * 3600;
  const next = await reopened(base.made.disk, base.ring, {}, later);
  await keysKept(next.session, base.old, base.ring, later);
  await next.session.lock();
  const state = await roomState(new MigrateWorld(base.made.disk, { ring: base.ring, now: later }), NORMAL);
  for (const record of state.contacts) {
    const { chain } = record.chains.fsReceive.h;
    rowsOf(chain, 'h').forEach((row, index) => {
      const slot = chain.epoch - CHAIN_SPECS.h.graceSlots + index;
      if (keyDeletionTime(slot, CHAIN_SPECS.h) <= later) assert.equal(row[0], 0, `slot ${slot}`);
    });
  }
});

async function checkStaleListSave() {
  const { w, session } = await movedWorld({ contacts: 3 });
  w.gate.notNow = () => session.carriedContacts < 3;
  w.releaseRing();
  await session.convertCarried();
  assert.equal(session.carriedContacts, 2);
  let asked;
  const askedFirst = new Promise((resolve) => { asked = resolve; });
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  const advancing = session.store.advanceStoredChains((CLOCK + 3 * 86_400) * 1000, {
    keys: async (cls, slot) => {
      asked();
      await released;
      return keysAt()(cls, slot);
    },
  });
  await askedFirst;
  w.gate.notNow = () => false;
  const converting = session.convertCarried();
  release();
  await Promise.all([advancing, converting]);
  assert.equal(session.carriedContacts, 0);
  const list = await session.store.getContacts();
  assert.deepEqual(list.map((c) => [c.id, c.fsSend?.h?.v ?? null, c.fsReceive?.w?.v ?? null]), [['c0', 2, 2], ['c1', 2, 2], ['c2', 2, 2]]);
  await session.lock();
}

test('a store call that reads the contact list holds the session queue until it saves, so a conversion lands after it and keeps its chains', async () => {
  await checkStaleListSave();
});

test('a conversion that fails on anything but a malformed carried chain leaves the contact carried, and the next conversion moves it with its keys', async () => {
  const { w, session } = await movedWorld({ contacts: 2 });
  const { effective } = w.deadlines;
  w.deadlines.effective = async () => { throw Object.assign(new Error('clock unreadable'), { code: 'EIO' }); };
  w.releaseRing();
  await session.convertCarried();
  assert.equal(session.carriedContacts, 2);
  assert.deepEqual((await session.store.getContacts()).map((c) => c.pendingSeed !== null), [true, true]);
  w.deadlines.effective = effective;
  await session.convertCarried();
  assert.equal(session.carriedContacts, 0);
  const list = await session.store.getContacts();
  assert.deepEqual(list.map((c) => [c.id, c.fsSend?.h?.v ?? null, c.fsReceive?.w?.v ?? null]), [['c0', 2, 2], ['c1', 2, 2]]);
  await session.lock();
});

const OLD_RING = 'ring.json';
const fakeKeys = (cls, slot) => ({ status: DEADLINE_KEY, key: deadlineKeyOf(cls, slot) });
const liveKeys = (ring, now) => Object.fromEntries(CLASSES.map((cls) => [cls, Object.fromEntries(
  Object.entries(ring.keys[cls]).filter(([slot]) => keyDeletionTime(Number(slot), CHAIN_SPECS[cls]) > now),
)]));

async function sealedMove(duress) {
  const made = await oldDisk();
  const { old, ring } = await fullOld(made.old, { contacts: 2 });
  placeOldRing(made.disk, ring);
  const w = new MigrateWorld(made.disk, { ring, contacts: 2 });
  let session;
  const log = await w.traced(async () => {
    session = await w.migrate(duress ? DURESS : NORMAL, old, duress);
  });
  await session.lock();
  return { made, ring, log };
}

test('the move that removes the old ring seals its live keys first, synced before ring.json is unlinked', async () => {
  const traces = {};
  for (const duress of [false, true]) {
    const { made, ring, log } = await sealedMove(duress);
    const at = (op, path) => log.findIndex(([o, p]) => o === op && p === path);
    const renamed = at('rename', `${SEALED_RING_FILE}.tmp`);
    const unlinked = at('unlink', OLD_RING);
    const synced = at('sync', `${SEALED_RING_FILE}.tmp`);
    assert.ok(synced >= 0 && synced < renamed, 'the sealed file is synced before its rename');
    assert.ok(renamed >= 0 && unlinked > renamed, `rename at ${renamed}, ring.json unlinked at ${unlinked}`);
    assert.ok(log.slice(renamed, unlinked).some(([o, p]) => o === 'syncDir' && p === ''), 'the directory is synced between them');
    assert.equal(made.disk.exists(OLD_RING), false);
    const opened = await openSealedRing(durableBytes(made.disk, SEALED_RING_FILE), fakeKeys, CLOCK);
    assert.equal(opened.id, ring.id);
    assert.deepEqual(opened.keys, liveKeys(ring, CLOCK));
    traces[duress ? 'duress' : 'normal'] = log.filter(([, p]) => typeof p === 'string' && p.startsWith('ring'));
  }
  assert.deepEqual(traces.duress, traces.normal);
});

async function checkNewerRing(variant = {}) {
  const base = await carriedBase(variant);
  const { disk } = base.made;
  assert.equal(disk.exists(OLD_RING), false);
  const newer = tendRing(createRing(), CLOCK).ring;
  placeOldSlot(disk, 'container');
  placeOldRing(disk, newer);
  const next = await reopened(disk, newer, variant);
  assert.equal(disk.exists(OLD_RING), true);
  await keysKept(next.session, base.old, base.ring, CLOCK);
  await next.session.lock();
}

async function checkNewerRingKept(variant = {}) {
  const base = await carriedBase(variant);
  const { disk } = base.made;
  const newer = tendRing(createRing(), CLOCK).ring;
  placeOldRing(disk, newer);
  const next = await reopened(disk, newer, variant);
  assert.equal(disk.exists(OLD_RING), true);
  assert.equal(readSealedRing(durableBytes(disk, SEALED_RING_FILE)).id, base.ring.id);
  await keysKept(next.session, base.old, base.ring, CLOCK);
  await next.session.lock();
  const header = readSealedRing(durableBytes(disk, SEALED_RING_FILE));
  const last = Math.max(...header.cells.map(({ cls, slot }) => keyDeletionTime(slot, CHAIN_SPECS[cls])));
  const after = new MigrateWorld(disk, { ring: newer, now: last, ...variant });
  assert.equal((await after.profiles.start()).screen, 'ready');
  await after.profiles.tend();
  assert.equal(disk.exists(OLD_RING), false);
  assert.equal(disk.exists(SEALED_RING_FILE), false);
}

test('carried rows convert under the ring that masked them: a newer ring.json made after the move takes none of them, and stays until the sealed ring has no live cell', async () => {
  await checkNewerRing();
  await assert.rejects(checkNewerRing(await carryVariant('rowRingIgnored')), assert.AssertionError);
  await checkNewerRingKept();
  await assert.rejects(checkNewerRingKept(await carryVariant('sealOverwrites')), assert.AssertionError);
});

async function checkSealRefused(variant = {}) {
  const made = await oldDisk();
  const { old, ring } = await fullOld(made.old, { contacts: 2 });
  placeOldRing(made.disk, ring);
  const w = new MigrateWorld(made.disk, { ring, contacts: 2, ...variant });
  const window = deadlineWindow(CLOCK).length;
  let asks = 0;
  w.gate.notNow = () => {
    asks += 1;
    return asks === window + 1;
  };
  const session = await w.migrate(NORMAL, old, false);
  await session.lock();
  assert.equal(made.disk.exists(OLD_RING), true);
  assert.equal(made.disk.exists(SEALED_RING_FILE), false);
  const next = await reopened(made.disk, ring, variant);
  assert.equal(made.disk.exists(OLD_RING), false);
  await keysKept(next.session, old, ring, CLOCK);
  await next.session.lock();
}

test('a seal refused "not now" at the move keeps ring.json; the next start seals it and then removes it, and every carried key converts', async () => {
  await checkSealRefused();
  await assert.rejects(checkSealRefused(await carryVariant('unsealedRemoval')), assert.AssertionError);
});

test('the sealed ring stays while any of its deadlines is ahead and goes at the first tend after the last one', async () => {
  const base = await carriedBase();
  const header = readSealedRing(durableBytes(base.made.disk, SEALED_RING_FILE));
  const last = Math.max(...header.cells.map(({ cls, slot }) => keyDeletionTime(slot, CHAIN_SPECS[cls])));
  for (const [now, kept] of [[last - 1, true], [last, false]]) {
    const disk = base.made.disk.clone();
    const w = new MigrateWorld(disk, { ring: base.ring, now });
    assert.equal((await w.profiles.start()).screen, 'ready');
    await w.profiles.tend();
    assert.equal(disk.exists(SEALED_RING_FILE), kept, `at ${now}`);
  }
});

test('after ring.json is gone the first ring-mark starts at the sealed ring\'s highest time', async () => {
  const later = Math.floor(Date.now() / 1000) + 5 * 86_400;
  const dir = await tempDir();
  const ring = { ...tendRing(createRing(), CLOCK).ring, seen: later };
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  await fs.writeFile(path.join(dir, SEALED_RING_FILE), await sealRing(ring, fakeKeys, CLOCK));
  const device = linuxRoomDevice(dir);
  await device.deadlines.tend({ headExists: false });
  assert.ok(await device.deadlines.effective() >= later);
});

test('the tend removes only a sealed file it read past every deadline: a seal that lands between its read and its unlink stays', async () => {
  const disk = new FakeDisk();
  disk.dirsync('');
  const ring = tendRing(createRing(), CLOCK).ring;
  const live = await sealRing(ring, fakeKeys, CLOCK);
  const base = fakeRoomFiles(disk);
  let landed = false;
  const files = {
    ...base,
    async exists(p) {
      const out = await base.exists(p);
      if (p === SEALED_RING_FILE && !out && !landed) {
        landed = true;
        const h = await base.createFile(SEALED_RING_FILE, { exclusive: false });
        await base.write(h, 0, live);
        await base.close(h);
      }
      return out;
    },
  };
  assert.equal(await removeDeadSealedRing(files, CLOCK), false);
  assert.equal(landed, true);
  assert.equal(disk.exists(SEALED_RING_FILE), true);
  const lastDeadline = Math.max(...readSealedRing(live).cells.map(({ cls, slot }) => keyDeletionTime(slot, CHAIN_SPECS[cls])));
  assert.equal(await removeDeadSealedRing(base, lastDeadline - 1), false);
  assert.equal(await removeDeadSealedRing(base, lastDeadline), true);
  assert.equal(disk.exists(SEALED_RING_FILE), false);
});

test('with real deadline keys the start can\'t seal (no key answers before the first tend), so ring.json stays; the first tend seals it and removes it', async () => {
  const made = await oldDisk();
  const { old, ring } = await fullOld(made.old, { contacts: 2 });
  placeOldRing(made.disk, ring);
  const real = (world) => createDeadlineKeys({ device: linuxDeadlineDevice(world.files), files: world.files, now: () => world.now, monotonic: () => 0 });
  let refuse = false;
  const gated = (world) => {
    const keys = real(world);
    return { ...keys, ask: async (cls, slot) => (refuse ? { status: 'not-now' } : keys.ask(cls, slot)) };
  };
  const w = new MigrateWorld(made.disk, { ring, contacts: 2, deadlinesOf: gated });
  assert.equal((await w.profiles.start()).screen, 'ready');
  const moving = w.migrate(NORMAL, old, false);
  const window = deadlineWindow(CLOCK).length;
  let asks = 0;
  const { ask } = w.deadlines;
  w.deadlines.ask = async (cls, slot) => {
    asks += 1;
    refuse = asks > window;
    return ask(cls, slot);
  };
  await (await moving).lock();
  assert.equal(made.disk.exists(OLD_RING), true);
  const next = new MigrateWorld(made.disk, { ring, deadlinesOf: real });
  assert.equal((await next.profiles.start()).screen, 'ready');
  assert.equal(made.disk.exists(OLD_RING), true);
  assert.equal(made.disk.exists(SEALED_RING_FILE), false);
  await next.profiles.tend();
  assert.equal(made.disk.exists(OLD_RING), false);
  const opened = await openSealedRing(durableBytes(made.disk, SEALED_RING_FILE), (cls, slot) => next.deadlines.ask(cls, slot), CLOCK);
  assert.deepEqual(opened.keys, liveKeys(ring, CLOCK));
});

test('with rooms on the old ring is tended while slots/ has an entry or ring.json is still there, and never made again', () => {
  assert.equal(oldRingTendDue({ rooms: false, slotEntries: false, ringPresent: false }), true);
  assert.equal(oldRingTendDue({ rooms: true, slotEntries: true, ringPresent: false }), true);
  assert.equal(oldRingTendDue({ rooms: true, slotEntries: false, ringPresent: true }), true);
  assert.equal(oldRingTendDue({ rooms: true, slotEntries: false, ringPresent: false }), false);
});

async function movedWithTheRingOut(duress) {
  const made = await oldDisk();
  const { old, ring } = await fullOld(made.old, { contacts: 2 });
  placeOldRing(made.disk, ring);
  const w = new MigrateWorld(made.disk, { ring, contacts: 2 });
  w.releaseRing();
  const session = await w.migrate(duress ? DURESS : NORMAL, old, duress);
  const atReturn = { carried: session.carriedContacts, asks: w.deadlines.asks.length };
  for (let turn = 0; turn < 200; turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
  const later = { carried: session.carriedContacts, asks: w.deadlines.asks.length };
  await session.lock();
  return { atReturn, later };
}

test('a moved profile starts no conversion of its own once the move returns the session, on either PIN', async () => {
  const normal = await movedWithTheRingOut(false);
  const duress = await movedWithTheRingOut(true);
  assert.equal(normal.atReturn.carried, 2);
  assert.deepEqual(normal.later, normal.atReturn);
  assert.deepEqual(duress.later, duress.atReturn);
  assert.equal(normal.atReturn.asks, duress.atReturn.asks);
});
