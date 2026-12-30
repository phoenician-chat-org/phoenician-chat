import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOM_SAVE_FAILED } from '../../src/session/roomSession.js';
import { ROOMS_DIR } from '../../src/session/roomStore.js';
import { CONTAINER_SIZES } from '../../lib/phoenician-core/js/lib/container.js';
import { RoomUnlockError } from '../../src/session/roomProfiles.js';
import { tempDir } from '../helpers.mjs';
import { builds, freshWorld, profilesOver } from '../helpers/roomProfilesWorld.mjs';
import { UNLOCK_ORDER_VARIANTS, checkUnlockOrder } from '../helpers/roomProfilesVariants.mjs';

const ROOM_PIN = new TextEncoder().encode('4401');
const SLOT_PIN = new TextEncoder().encode('4402');
const pin = (bytes) => Uint8Array.from(bytes);

async function withRoom(seed) {
  const w = freshWorld(seed);
  const opened = await profilesOver(w);
  const session = await opened.profiles.create({ normalPin: pin(ROOM_PIN), name: 'Room', room: true });
  return { w, ...opened, session };
}

test('a room made through openProfiles opens with its PIN, keeps what was saved, and names no branch', async () => {
  const { w, profiles, timers, session } = await withRoom('v3w-1');
  await session.store.addContact({ id: 'c1', name: 'Kept', replayCache: [] });
  await timers.fire();
  await session.lock();
  w.newProcess();
  const again = await profilesOver(w);
  const result = await again.profiles.unlock(pin(ROOM_PIN));
  assert.equal(result.outcome, 'open');
  assert.deepEqual((await result.session.store.getContacts()).map((c) => c.name), ['Kept']);
  await result.session.lock();
  await profiles.close();
  await again.profiles.close();
});

test('a wrong PIN is refused and writes nothing to the rooms', async () => {
  const { w, profiles, session } = await withRoom('v3w-2');
  await session.lock();
  const log = await w.traced(async () => {
    assert.deepEqual(await profiles.unlock(pin(new TextEncoder().encode('9999'))), { outcome: 'reject' });
  });
  assert.equal(log.filter(([op]) => ['write', 'createFile', 'unlink', 'rename', 'mkdir'].includes(op)).length, 0);
  await profiles.close();
});

test('an old-format profile beside a room opens with its own PIN, and neither format takes the other\'s PIN', async () => {
  const { w, profiles, dataDir, session } = await withRoom('v3w-3');
  await session.lock();
  const slot = await profiles.create({ normalPin: pin(SLOT_PIN), name: 'Slot', room: false });
  await slot.lock();
  await assert.rejects(profiles.create({ normalPin: pin(ROOM_PIN), name: 'Twin' }), { code: 'PROFILE_COLLISION' });
  await assert.rejects(profiles.create({ normalPin: pin(SLOT_PIN), name: 'Twin', room: true }), { code: 'PROFILE_COLLISION' });
  await profiles.close();
  w.newProcess();
  const again = await profilesOver(w, { dataDir });
  const bySlot = await again.profiles.unlock(pin(SLOT_PIN));
  assert.notEqual(bySlot.outcome, 'reject');
  await bySlot.session.lock();
  const byRoom = await again.profiles.unlock(pin(ROOM_PIN));
  assert.equal(byRoom.outcome, 'open');
  assert.equal(byRoom.session.containerState, 'none');
  await byRoom.session.lock();
  await again.profiles.close();
});

test('a session that fails to save tells its listener once, locks, and the next unlock opens the last commit', async () => {
  const { w, profiles, timers, session } = await withRoom('v3w-4');
  const heard = [];
  session.onSaveFailed((failure) => heard.push(failure.code));
  await session.store.addContact({ id: 'c1', name: 'Kept', replayCache: [] });
  await timers.fire();
  await session.flush();
  await session.store.addContact({ id: 'c2', name: 'Lost', replayCache: [] });
  w.disk.control = { failAt: w.disk.opCount + 3 };
  await timers.fire();
  await session.flush();
  w.disk.control = null;
  assert.deepEqual(heard, [ROOM_SAVE_FAILED]);
  assert.equal(session.locked, true);
  const again = await profiles.unlock(pin(ROOM_PIN));
  assert.equal(again.outcome, 'open');
  assert.deepEqual((await again.session.store.getContacts()).map((c) => c.name), ['Kept']);
  await again.session.lock();
  await profiles.close();
});

test('after a failed sync the PIN gets the error line, then every PIN of either format gets the restart refusal', async () => {
  const { w, profiles, dataDir, session } = await withRoom('v3w-5');
  await session.lock();
  const slot = await profiles.create({ normalPin: pin(SLOT_PIN), name: 'Slot', room: false });
  await slot.lock();
  await profiles.close();
  w.newProcess();
  let syncsFail = false;
  const files = {
    ...w.files,
    async sync(h) {
      if (syncsFail) throw Object.assign(new Error('injected sync failure'), { code: 'EIO' });
      return w.files.sync(h);
    },
  };
  const again = await profilesOver(w, { dataDir, files });
  syncsFail = true;
  await assert.rejects(again.profiles.unlock(pin(ROOM_PIN)), (err) => err instanceof RoomUnlockError && err.code === 'UNLOCK_ERROR');
  syncsFail = false;
  for (const typed of [ROOM_PIN, SLOT_PIN, new TextEncoder().encode('9999')]) {
    await assert.rejects(again.profiles.unlock(pin(typed)), (err) => err instanceof RoomUnlockError && err.code === 'STORAGE_RESTART');
  }
  await again.profiles.close();
});

test('a device without rooms runs no room work before a PIN, and an old-format PIN then moves its profile into a room', async () => {
  const w = freshWorld('v3w-6');
  const dataDir = await tempDir();
  const { profiles } = await profilesOver(w, { dataDir });
  const log = await w.traced(async () => {
    const slot = await profiles.create({ normalPin: pin(SLOT_PIN), name: 'Slot', room: false });
    await slot.lock();
    await profiles.close();
    w.newProcess();
  });
  assert.equal(await w.files.exists(ROOMS_DIR), false);
  assert.deepEqual(log.filter(([op]) => op !== 'exists'), []);
  const again = await profilesOver(w, { dataDir });
  const result = await again.profiles.unlock(pin(SLOT_PIN));
  assert.equal(result.outcome, 'open');
  assert.equal(await w.files.exists(ROOMS_DIR), true);
  await result.session.lock();
  await again.profiles.close();
});

test('a room PIN through openProfiles gives the room the deadline keys and no masking ring', async () => {
  const { profiles, session } = await withRoom('v3w-7');
  assert.equal(session.ring, null);
  assert.equal(session.forHalf('direct').ring, null);
  assert.equal(session.deadlines, null);
  await session.lock();
  await profiles.close();
});

test('every attempt runs the old-format scan, then the room attempt; a room match or refusal wins over an old-format match', () => checkUnlockOrder());

test('teeth: each broken order of the two scans fails the order check', async () => {
  for (const [name, variant] of Object.entries(UNLOCK_ORDER_VARIANTS)) {
    await assert.rejects(checkUnlockOrder(variant), assert.AssertionError, name);
  }
});

function deadlineRecorder() {
  const tends = [];
  return {
    tends,
    async tend(args) { tends.push(args); },
    async effective() { return Math.floor(Date.now() / 1000); },
  };
}

async function roomDeviceWithoutSpace(seed) {
  const { w, profiles, dataDir, session } = await withRoom(seed);
  await session.lock();
  await profiles.close();
  w.newProcess();
  w.disk.free = 0;
  const deadlines = deadlineRecorder();
  const again = await profilesOver(w, { dataDir, minFree: 1, deadlines });
  return { w, deadlines, ...again };
}

test('the room session carries the device\'s deadline keys', async () => {
  const w = freshWorld('v3w-7b');
  const deadlines = deadlineRecorder();
  const { profiles } = await profilesOver(w, { deadlines });
  const session = await profiles.create({ normalPin: pin(ROOM_PIN), name: 'Room', room: true });
  assert.equal(session.deadlines, deadlines);
  await session.lock();
  await profiles.close();
});

test('a save failure before anyone listens reaches the first listener', async () => {
  const { w, profiles, timers, session } = await withRoom('v3w-20');
  await session.store.addContact({ id: 'c1', name: 'Lost', replayCache: [] });
  w.disk.control = { failAt: w.disk.opCount + 3 };
  await timers.fire();
  await session.flush();
  w.disk.control = null;
  const heard = await new Promise((resolve) => { session.onSaveFailed((failure) => resolve(failure.code)); });
  assert.equal(heard, ROOM_SAVE_FAILED);
  await profiles.close();
});

test('while the room start is refused the deadline keys are not tended', async () => {
  const { deadlines, profiles } = await roomDeviceWithoutSpace('v3w-21');
  await profiles.rooms.tend();
  assert.deepEqual(deadlines.tends, []);
  await assert.rejects(profiles.unlock(pin(ROOM_PIN)), (err) => err instanceof RoomUnlockError && err.code === 'STORAGE_UNWRITABLE');
  await profiles.close();
});

test('a device whose rooms are refused at start still lists them, so no front end offers a first profile', async () => {
  const { profiles } = await roomDeviceWithoutSpace('v3w-22');
  assert.equal((await profiles.listProfileIds()).length, 1);
  await profiles.close();
});

test('an old-format create whose duress PIN is a room\'s PIN is refused', async () => {
  const { profiles, session } = await withRoom('v3w-23');
  await session.lock();
  await assert.rejects(profiles.create({
    normalPin: pin(SLOT_PIN), duressPin: pin(ROOM_PIN), name: 'Twin', containerBytes: CONTAINER_SIZES[0],
  }), { code: 'PROFILE_COLLISION' });
  assert.deepEqual(await profiles.unlock(pin(SLOT_PIN)), { outcome: 'reject' });
  await profiles.close();
});

test('a refused room create runs the room check whichever format holds the PIN', async () => {
  const { w, profiles, session } = await withRoom('v3w-24');
  await session.lock();
  const slot = await profiles.create({ normalPin: pin(SLOT_PIN), name: 'Slot', room: false });
  await slot.lock();
  const roomWork = async (typed) => {
    const seen = [];
    w.count = (kind) => seen.push(kind);
    try {
      await assert.rejects(profiles.create({ normalPin: pin(typed), name: 'Twin', room: true }), { code: 'PROFILE_COLLISION' });
    } finally {
      w.count = null;
    }
    return seen.length;
  };
  const bySlot = await roomWork(SLOT_PIN);
  assert.ok(bySlot > 0);
  assert.equal(bySlot, await roomWork(ROOM_PIN));
  await profiles.close();
});

test('an old-format PIN change to a room\'s PIN is refused and changes nothing', async () => {
  const { profiles, session } = await withRoom('v3w-25');
  await session.lock();
  const slot = await profiles.create({ normalPin: pin(SLOT_PIN), name: 'Slot', room: false });
  await slot.lock();
  await assert.rejects(
    profiles.rekey([{ currentPin: pin(SLOT_PIN), normalPin: pin(ROOM_PIN) }], { screenLock: false }),
    { code: 'PROFILE_COLLISION' },
  );
  const bySlot = await profiles.unlock(pin(SLOT_PIN));
  assert.notEqual(bySlot.outcome, 'reject');
  await bySlot.session.lock();
  await profiles.close();
});

test('a room that opens but cannot start its session gives the error refusal, and the next try opens it', async () => {
  const w = freshWorld('v3w-26');
  await w.unlock.start();
  await w.unlock.create({ pin: '4401', name: 'Room', id: 'r1' });
  w.newProcess();
  let startFails = false;
  const drivers = builds().map((driver) => Object.defineProperty({ ...driver }, 'id', {
    enumerable: true,
    get() {
      if (startFails) throw new Error('injected session failure');
      return driver.id;
    },
  }));
  const { profiles } = await profilesOver(w, { drivers });
  startFails = true;
  await assert.rejects(profiles.unlock(pin(ROOM_PIN)), (err) => err instanceof RoomUnlockError && err.code === 'UNLOCK_ERROR');
  startFails = false;
  const again = await profiles.unlock(pin(ROOM_PIN));
  assert.equal(again.outcome, 'open');
  await again.session.lock();
  await profiles.close();
});

test('with rooms on, a plain create makes a room; a container with a duress PIN still makes an old-format profile', async () => {
  const w = freshWorld('v3m-13');
  const { profiles } = await profilesOver(w);
  const room = await profiles.create({ normalPin: pin(ROOM_PIN), name: 'Room' });
  assert.equal(room.ring, null);
  assert.ok(room.inbox);
  await room.lock();
  assert.equal(await w.files.exists(ROOMS_DIR), true);
  const slot = await profiles.create({
    normalPin: pin(SLOT_PIN), duressPin: new TextEncoder().encode('4403'), name: 'Slot', containerBytes: CONTAINER_SIZES[0],
  });
  assert.notEqual(slot.ring, null);
  assert.equal(slot.inbox, undefined);
  await slot.lock();
  await profiles.close();
});
