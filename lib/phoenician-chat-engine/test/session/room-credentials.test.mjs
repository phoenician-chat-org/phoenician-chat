import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOMS_DIR, DB_DIR } from '../../src/session/roomStore.js';
import { createRoomUnlock } from '../../src/session/roomUnlock.js';
import { tempDir } from '../helpers.mjs';
import {
  freshWorld, profilesOver, slotProfileIn,
} from '../helpers/roomProfilesWorld.mjs';
import { branchWorlds, comparable, workSummary } from '../helpers/roomUnlockBranches.mjs';

const bytes = (text) => new TextEncoder().encode(text);
const ROOM_PIN = '4401';
const WIPE_PIN = '4403';
const NEW_PIN = '4404';
const OTHER_ROOM_PIN = '4405';
const SLOT_PIN = '4406';
const SLOT_WIPE_PIN = '4407';

async function roomWithContact(seed, { slot = false } = {}) {
  const w = freshWorld(seed);
  const dataDir = await tempDir();
  if (slot) await slotProfileIn(dataDir, SLOT_PIN, SLOT_WIPE_PIN);
  const opened = await profilesOver(w, { dataDir });
  const session = await opened.profiles.create({ normalPin: bytes(ROOM_PIN), name: 'Room', room: true });
  await session.store.addContact({ id: 'c1', name: 'Kept', replayCache: [] });
  return { w, ...opened, session };
}

async function namesUnder(profiles, pin) {
  const result = await profiles.unlock(bytes(pin));
  if (result.outcome === 'reject') return null;
  const names = (await result.session.store.getContacts()).map((c) => c.name);
  await result.session.lock();
  return names;
}

const change = (session, { current = ROOM_PIN, normal = null, duress } = {}) => session.changeCredentials({
  currentPin: bytes(current),
  normalPin: normal === null ? null : bytes(normal),
  duressPin: duress === undefined || duress === null ? duress : bytes(duress),
});

test('a Wipe PIN set in a session opens an empty room, the Login PIN still opens what was kept, and the session goes on', async () => {
  const { profiles, session } = await roomWithContact('v3c-1');
  assert.equal(await change(session, { duress: WIPE_PIN }), true);
  await session.store.addContact({ id: 'c2', name: 'After', replayCache: [] });
  await session.lock();
  assert.deepEqual(await namesUnder(profiles, ROOM_PIN), ['Kept', 'After']);
  assert.deepEqual(await namesUnder(profiles, WIPE_PIN), []);
  assert.equal(await namesUnder(profiles, ROOM_PIN), null);
  await profiles.close();
});

test('a new Login PIN replaces the old one and keeps the Wipe PIN', async () => {
  const { profiles, session } = await roomWithContact('v3c-2');
  assert.equal(await change(session, { duress: WIPE_PIN }), true);
  assert.equal(await change(session, { normal: NEW_PIN }), true);
  assert.equal(await change(session, { current: ROOM_PIN, normal: '4408' }), false);
  await session.store.addContact({ id: 'c2', name: 'After', replayCache: [] });
  await session.lock();
  assert.equal(await namesUnder(profiles, ROOM_PIN), null);
  assert.deepEqual(await namesUnder(profiles, NEW_PIN), ['Kept', 'After']);
  assert.deepEqual(await namesUnder(profiles, WIPE_PIN), []);
  await profiles.close();
});

test('removing the Wipe PIN leaves it opening nothing', async () => {
  const { profiles, session } = await roomWithContact('v3c-3');
  assert.equal(await change(session, { duress: WIPE_PIN }), true);
  assert.equal(await change(session, { duress: null }), true);
  await session.lock();
  assert.equal(await namesUnder(profiles, WIPE_PIN), null);
  assert.deepEqual(await namesUnder(profiles, ROOM_PIN), ['Kept']);
  await profiles.close();
});

test('every refusal gives false, writes nothing and leaves both PINs as they were', async () => {
  const { w, profiles, session } = await roomWithContact('v3c-4', { slot: true });
  await session.lock();
  const other = await profiles.create({ normalPin: bytes(OTHER_ROOM_PIN), name: 'Other', room: true });
  await other.lock();
  const opened = await profiles.unlock(bytes(ROOM_PIN));
  assert.equal(await change(opened.session, { duress: WIPE_PIN }), true);
  await opened.session.flush();
  const refusals = {
    wrongCurrent: { current: '9999', normal: NEW_PIN },
    otherRoom: { normal: OTHER_ROOM_PIN },
    oldSlot: { normal: SLOT_PIN },
    oldSlotWipe: { duress: SLOT_WIPE_PIN },
    ownWipe: { normal: WIPE_PIN },
    sameTwice: { normal: NEW_PIN, duress: NEW_PIN },
    currentAsWipe: { duress: ROOM_PIN },
  };
  for (const [name, request] of Object.entries(refusals)) {
    const log = await w.traced(async () => {
      assert.equal(await change(opened.session, request), false, name);
    });
    assert.equal(log.filter(([op]) => ['write', 'createFile', 'unlink', 'rename', 'mkdir'].includes(op)).length, 0, name);
  }
  await opened.session.lock();
  assert.deepEqual(await namesUnder(profiles, ROOM_PIN), ['Kept']);
  assert.deepEqual(await namesUnder(profiles, WIPE_PIN), []);
  assert.equal(await namesUnder(profiles, NEW_PIN), null);
  await profiles.close();
});

test('a wrong current PIN and a taken new PIN do the same work', async () => {
  const { w, profiles, session } = await roomWithContact('v3c-5', { slot: true });
  await session.lock();
  const other = await profiles.create({ normalPin: bytes(OTHER_ROOM_PIN), name: 'Other', room: true });
  await other.lock();
  const opened = await profiles.unlock(bytes(ROOM_PIN));
  await opened.session.flush();
  const work = {};
  for (const [name, request] of Object.entries({
    wrongCurrent: { current: '9999', normal: NEW_PIN },
    otherRoom: { normal: OTHER_ROOM_PIN },
    oldSlot: { normal: SLOT_PIN },
  })) {
    work[name] = workSummary(await w.counted(async () => {
      assert.equal(await change(opened.session, request), false);
    }));
  }
  assert.ok(work.wrongCurrent.length > 0);
  assert.deepEqual(work.otherRoom, work.wrongCurrent);
  assert.deepEqual(work.oldSlot, work.wrongCurrent);
  await opened.session.lock();
  await profiles.close();
});

async function changedBranches(request) {
  const out = {};
  for (const [name, [w, pin]] of Object.entries(await branchWorlds(1, { seed: 'room credentials' }))) {
    const dataDir = await tempDir();
    await slotProfileIn(dataDir, SLOT_PIN, SLOT_WIPE_PIN);
    w.newProcess();
    const { profiles } = await profilesOver(w, { dataDir });
    const opened = await profiles.unlock(bytes(pin));
    assert.equal(opened.outcome, 'open');
    await opened.session.flush();
    const work = [];
    w.count = (kind) => work.push(kind);
    let changed;
    const log = await w.traced(async () => {
      changed = await opened.session.changeCredentials({ currentPin: bytes(pin), ...request() });
    });
    w.count = null;
    const after = await opened.session.store.getContacts();
    await opened.session.lock();
    await profiles.close();
    out[name] = { changed, log, work, contacts: after.length };
  }
  return out;
}

test('the order of the core work and the file writes of a credential change', async () => {
  for (const request of [
    () => ({ normalPin: bytes(NEW_PIN) }),
    () => ({ normalPin: null, duressPin: bytes(WIPE_PIN) }),
    () => ({ normalPin: bytes(NEW_PIN), duressPin: null }),
  ]) {
    const seen = await changedBranches(request);
    assert.deepEqual(Object.values(seen).map((s) => s.changed), [true, true, true]);
    assert.ok(seen.real.work.length > 1000);
    assert.deepEqual(workSummary(seen.sole.work), workSummary(seen.real.work), 'sole and real');
    assert.deepEqual(workSummary(seen.duress.work), workSummary(seen.real.work), 'duress and real');
    assert.deepEqual(comparable(seen.sole.log), comparable(seen.real.log), 'sole and real');
    assert.deepEqual(comparable(seen.duress.log), comparable(seen.real.log), 'duress and real');
  }
});

test('a room is deleted by its Login PIN or its Wipe PIN, and a wrong PIN deletes nothing', async () => {
  for (const by of [ROOM_PIN, WIPE_PIN]) {
    const { w, profiles, session } = await roomWithContact(`v3c-7 ${by}`);
    assert.equal(await change(session, { duress: WIPE_PIN }), true);
    assert.deepEqual(await session.destroy(bytes('9999')), { outcome: 'reject' });
    assert.equal(session.locked, false);
    let stopped = 0;
    assert.deepEqual(await session.destroy(bytes(by), { stop: async () => { stopped += 1; } }), { outcome: 'deleted' });
    assert.equal(stopped, 1);
    assert.equal(session.locked, true);
    assert.deepEqual(await w.files.list(ROOMS_DIR), []);
    assert.deepEqual(await w.files.list(DB_DIR), []);
    assert.equal(await namesUnder(profiles, ROOM_PIN), null);
    assert.equal(await namesUnder(profiles, WIPE_PIN), null);
    await profiles.close();
  }
});

test('a Wipe-opened session can set its own Wipe PIN, and the old Login PIN no longer opens anything', async () => {
  const { profiles, session } = await roomWithContact('v3c-8');
  assert.equal(await change(session, { duress: WIPE_PIN }), true);
  await session.lock();
  const wiped = await profiles.unlock(bytes(WIPE_PIN));
  assert.equal(await change(wiped.session, { current: WIPE_PIN, duress: NEW_PIN }), true);
  await wiped.session.lock();
  assert.equal(await namesUnder(profiles, ROOM_PIN), null);
  assert.deepEqual(await namesUnder(profiles, WIPE_PIN), []);
  assert.deepEqual(await namesUnder(profiles, NEW_PIN), []);
  await profiles.close();
});

function unlockWith(overrides) {
  return (options) => {
    const real = createRoomUnlock(options);
    const props = {};
    for (const [name, make] of Object.entries(overrides)) props[name] = { value: make(real) };
    return Object.create(real, props);
  };
}

async function roomOver(seed, createUnlock) {
  const w = freshWorld(seed);
  const opened = await profilesOver(w, { createUnlock });
  const session = await opened.profiles.create({ normalPin: bytes(ROOM_PIN), name: 'Room', room: true });
  await session.store.addContact({ id: 'c1', name: 'Kept', replayCache: [] });
  return { w, ...opened, session };
}

test('a change whose commit landed but then found a damaged cell answers true, locks once and leaves the new PIN in force', async () => {
  const { profiles, session } = await roomOver('v3c-9', unlockWith({
    change: (real) => async (room, request) => {
      const done = await real.change(room, request);
      return done.screen === 'open' ? { screen: 'corrupt', committing: true } : done;
    },
  }));
  const failures = [];
  session.onSaveFailed((failure) => failures.push(failure.code));
  assert.equal(await change(session, { normal: NEW_PIN }), true);
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(session.locked, true);
  assert.equal(failures.length, 1);
  assert.equal(await namesUnder(profiles, ROOM_PIN), null);
  assert.deepEqual(await namesUnder(profiles, NEW_PIN), ['Kept']);
  await profiles.close();
});

test('an error before the change writes anything refuses the change and keeps the session open', async () => {
  let failing = true;
  const { profiles, session } = await roomOver('v3c-10', unlockWith({
    change: (real) => (room, request) => real.change(room, {
      ...request,
      slotTaken: async (pin) => {
        if (failing) throw Object.assign(new Error('injected slot read failure'), { code: 'EIO' });
        return request.slotTaken(pin);
      },
    }),
  }));
  await assert.rejects(change(session, { normal: NEW_PIN }));
  assert.equal(session.locked, false);
  failing = false;
  await session.store.addContact({ id: 'c2', name: 'After', replayCache: [] });
  assert.equal(await change(session, { normal: NEW_PIN }), true);
  await session.lock();
  assert.deepEqual(await namesUnder(profiles, NEW_PIN), ['Kept', 'After']);
  await profiles.close();
});

test('a delete whose PIN was accepted still removes the room when the session locks while the engine stops', async () => {
  const { w, profiles, session } = await roomWithContact('v3c-11');
  assert.deepEqual(await session.destroy(bytes(ROOM_PIN), { stop: () => session.lock() }), { outcome: 'deleted' });
  assert.equal(session.locked, true);
  assert.deepEqual(await w.files.list(ROOMS_DIR), []);
  assert.equal(await namesUnder(profiles, ROOM_PIN), null);
  await profiles.close();
});
