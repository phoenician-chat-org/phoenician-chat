import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOM_UNLOCK_SCREENS as SCREEN } from '../../src/session/roomUnlock.js';
import { restoreDuressOf } from '../../src/session/roomState.js';
import { ROOM_BINDING_FILE, readRoomBinding } from '../../src/session/roomBinding.js';
import { UnlockWorld } from '../helpers/roomUnlockWorld.mjs';
import {
  DURESS, REAL, SOLE, TARGET, branchWorlds, comparable, sameDisk, workSummary,
} from '../helpers/roomUnlockBranches.mjs';
import { profilesOver } from '../helpers/roomProfilesWorld.mjs';

const OTHER = '6661';
const WRONG = '9999';
const WRITES = ['write', 'createFile', 'unlink', 'rename', 'mkdir'];
const bytes = (text) => new TextEncoder().encode(text);

const headOf = async (w, id = TARGET) => {
  const read = await w.store.read(id);
  const head = read.slots[read.current];
  return { bindingId: head.bindingId, salt: head.salt.slice() };
};

async function androidRoom(seed, { duress = false, others = [] } = {}) {
  const w = new UnlockWorld({ seed, android: true });
  await w.unlock.start();
  for (const [id, pin] of others) await w.unlock.create({ pin, name: id, id });
  await w.unlock.create({ pin: REAL, name: 'target', id: TARGET });
  const { room } = await w.unlock.attempt(REAL);
  await w.addContacts(room, 2);
  if (duress) await w.addDuress(room, DURESS);
  return { w, room };
}

async function freshProcess(w) {
  w.newProcess();
  assert.equal((await w.unlock.start()).screen, SCREEN.ready);
  return w.unlock;
}

async function toggled(w, perUseAuth = true) {
  const unlock = await freshProcess(w);
  const done = await unlock.toggleBinding({ perUseAuth });
  assert.equal(done.screen, SCREEN.ready);
  return done.bindingId;
}

async function opened(w, pin) {
  const unlock = await freshProcess(w);
  const result = await unlock.attempt(pin);
  return result.screen === SCREEN.open ? result.room : null;
}

test('a toggle with none pending makes a fresh binding key with the asked authentication and records it as the target', async () => {
  const { w } = await androidRoom('v3b-1');
  assert.equal(await toggled(w, true), 1);
  assert.deepEqual(w.keystore.device.get('bind-1').perUseAuth, true);
  assert.ok(await opened(w, REAL));
  assert.equal(await toggled(w, false), 2);
  assert.deepEqual(w.keystore.device.get('bind-2').perUseAuth, false);
  const binding = await readRoomBinding(w.files);
  assert.equal(binding.target, 2);
  assert.equal(binding.perUseAuth, false);
  const unlock = await freshProcess(w);
  assert.equal(unlock.screenLock(), false);
  assert.deepEqual(await unlock.bindingIds(), [1, 2]);
  assert.equal((await headOf(w)).bindingId, 1);
});

test('a toggle needs binding keys, so a Linux device refuses it', async () => {
  const w = new UnlockWorld({ seed: 'v3b-2' });
  await w.unlock.start();
  assert.throws(() => w.unlock.toggleBinding({ perUseAuth: true }), TypeError);
  assert.equal(await w.files.exists(ROOM_BINDING_FILE), false);
});

test('the next unlock moves the room to the target binding with a new salt and keeps what it held', async () => {
  const { w } = await androidRoom('v3b-3');
  const before = await headOf(w);
  const target = await toggled(w);
  const room = await opened(w, REAL);
  assert.ok(room);
  assert.equal(w.values(room).contacts.filter(Boolean).length, 2);
  const after = await headOf(w);
  assert.equal(after.bindingId, target);
  assert.notDeepEqual(after.salt, before.salt);
  assert.equal(room.bindingId, target);
  assert.ok(await opened(w, REAL));
  assert.deepEqual((await headOf(w)).salt, after.salt);
  assert.equal(await opened(w, WRONG), null);
});

test('on the Login PIN a moved pair keeps no Wipe PIN, sets the restore flag and asks to keep it', async () => {
  const { w } = await androidRoom('v3b-4', { duress: true });
  await toggled(w);
  const room = await opened(w, REAL);
  assert.equal(room.keepOther, 0);
  assert.equal(restoreDuressOf(room.state.flags), 1);
  assert.ok(room.restore);
  assert.equal(await opened(w.clone('v3b-4 wipe'), DURESS), null);
  const again = await opened(w, REAL);
  assert.equal(restoreDuressOf(again.state.flags), 1);
  assert.equal(again.restore, undefined);
});

test('on the Wipe PIN the moved room is fresh', async () => {
  const { w } = await androidRoom('v3b-5', { duress: true });
  const target = await toggled(w);
  const room = await opened(w, DURESS);
  assert.equal(w.values(room).contacts.filter(Boolean).length, 0);
  assert.equal(room.keepOther, 0);
  assert.equal(restoreDuressOf(room.state.flags), 1);
  assert.ok(room.restore);
  assert.equal((await headOf(w)).bindingId, target);
  assert.equal(await opened(w, REAL), null);
});

test('a sole room moved by its PIN has no restore flag and is asked too', async () => {
  const { w } = await androidRoom('v3b-6');
  await toggled(w);
  const room = await opened(w, REAL);
  assert.equal(restoreDuressOf(room.state.flags), 0);
  assert.ok(room.restore);
});

test('the old Wipe PIN typed on the screen keeps it under the new binding; a wrong or taken PIN does not', async () => {
  const { w } = await androidRoom('v3b-7', { duress: true, others: [['p0', OTHER]] });
  await toggled(w);
  const room = await opened(w, REAL);
  const { restore } = room;
  for (const pin of [WRONG, REAL, OTHER]) {
    const log = await w.traced(async () => {
      assert.equal((await w.unlock.keepDuress(room, restore, { pin })).screen, SCREEN.wrong, pin);
    });
    assert.equal(log.filter(([op]) => WRITES.includes(op)).length, 0, pin);
  }
  const kept = await w.unlock.keepDuress(room, restore, { pin: DURESS });
  assert.equal(kept.screen, SCREEN.open);
  assert.equal(kept.room.keepOther, 1);
  assert.equal(restoreDuressOf(kept.room.state.flags), 0);
  const wiped = await opened(w.clone('v3b-7 wipe'), DURESS);
  assert.equal(w.values(wiped).contacts.filter(Boolean).length, 0);
  const real = await opened(w, REAL);
  assert.equal(w.values(real).contacts.filter(Boolean).length, 2);
  assert.equal(restoreDuressOf(real.state.flags), 0);
});

test('a refused entry on the keep screen keeps no Wipe PIN', async () => {
  const { w } = await androidRoom('v3b-8', { duress: true });
  await toggled(w);
  const room = await opened(w, DURESS);
  for (const pin of [DURESS, WRONG, OTHER]) {
    assert.equal((await w.unlock.keepDuress(room, room.restore, { pin })).screen, SCREEN.wrong, pin);
  }
});

test('while a room waits to move, an unlock derives twice per room', async () => {
  const worlds = await branchWorlds(2, { seed: 'v3b-9', android: true });
  const logs = {};
  const work = {};
  const screens = {};
  for (const [name, [w, pin]] of Object.entries(worlds)) {
    await toggled(w);
    const unlock = await freshProcess(w);
    work[name] = await w.counted(async () => {
      logs[name] = await w.traced(async () => {
        const result = await unlock.attempt(pin);
        screens[name] = result.screen;
      });
    });
  }
  assert.deepEqual(screens, { sole: SCREEN.open, real: SCREEN.open, duress: SCREEN.open });
  for (const name of Object.keys(work)) assert.equal(work[name].filter((k) => k === 'derive').length, 4, name);
  assert.deepEqual(comparable(logs.real), comparable(logs.sole), 'real and sole');
  assert.deepEqual(sameDisk(logs.duress), sameDisk(logs.real), 'duress and real');
  assert.deepEqual(workSummary(work.real), workSummary(work.sole), 'real and sole');
  assert.deepEqual(workSummary(work.duress), workSummary(work.real), 'duress and real');
});

test('the keep check does one fixed amount of work for every refusal', async () => {
  const worlds = await branchWorlds(2, { seed: 'v3b-10', android: true });
  const opens = {};
  for (const [name, [w, pin]] of Object.entries(worlds)) {
    await toggled(w);
    opens[name] = { w, room: await opened(w, pin) };
  }
  const tries = {
    realWrong: ['real', WRONG],
    realTaken: ['real', REAL],
    duressOld: ['duress', DURESS],
    soleWrong: ['sole', WRONG],
  };
  const work = {};
  for (const [name, [branch, pin]] of Object.entries(tries)) {
    const { w, room } = opens[branch];
    work[name] = workSummary(await w.counted(async () => {
      assert.equal((await w.unlock.keepDuress(room, room.restore, { pin })).screen, SCREEN.wrong, name);
    }));
  }
  for (const name of Object.keys(work)) assert.deepEqual(work[name], work.realWrong, name);
});

test('an old binding key is deleted at the start after the last room has left it, and the first one stays', async () => {
  const { w } = await androidRoom('v3b-11', { others: [['p0', OTHER]] });
  await toggled(w);
  assert.ok(await opened(w, REAL));
  assert.ok(await opened(w, OTHER));
  await toggled(w, false);
  assert.ok(await opened(w, REAL));
  await freshProcess(w);
  assert.ok(w.keystore.device.has('bind-1'));
  assert.ok(await opened(w, OTHER));
  await freshProcess(w);
  assert.equal(w.keystore.device.has('bind-1'), false);
  assert.ok(w.keystore.device.has('bind-2'));
  assert.ok(w.keystore.device.has('pin-binding'));
  assert.deepEqual([...(await readRoomBinding(w.files)).made], [2]);
  assert.ok(await opened(w, REAL));
});

test('a room made after a toggle is bound to the target', async () => {
  const { w } = await androidRoom('v3b-12');
  const target = await toggled(w);
  assert.equal((await w.unlock.create({ pin: OTHER, name: 'new', id: 'p9' })).screen, SCREEN.created);
  assert.equal((await headOf(w, 'p9')).bindingId, target);
  assert.ok(await opened(w, OTHER));
});

test('a damaged binding file reads as no toggle and every room still opens', async () => {
  const { w } = await androidRoom('v3b-13');
  await toggled(w);
  const h = await w.files.openFile(ROOM_BINDING_FILE, { write: true });
  await w.files.write(h, 0, new Uint8Array([9]));
  await w.files.close(h);
  assert.equal(await readRoomBinding(w.files), null);
  const room = await opened(w, REAL);
  assert.ok(room);
  assert.equal(room.restore, undefined);
  assert.equal((await headOf(w)).bindingId, 0);
});

test('a session asks once, keeps the flag until the Wipe PIN is set or removed, and the flag survives a restart', async () => {
  const { w } = await androidRoom('v3b-14', { duress: true });
  await toggled(w);
  w.newProcess();
  const { profiles } = await profilesOver(w);
  const first = await profiles.unlock(bytes(REAL));
  assert.equal(first.session.keepDuressAsked, true);
  assert.equal(first.session.restoreDuress, true);
  first.session.skipDuress();
  assert.equal(first.session.keepDuressAsked, false);
  await first.session.lock();
  const second = await profiles.unlock(bytes(REAL));
  assert.equal(second.session.keepDuressAsked, false);
  assert.equal(second.session.restoreDuress, true);
  assert.equal(await second.session.changeCredentials({ currentPin: bytes(REAL), duressPin: null }), true);
  assert.equal(second.session.restoreDuress, false);
  await second.session.lock();
  const third = await profiles.unlock(bytes(REAL));
  assert.equal(third.session.restoreDuress, false);
  await third.session.lock();
  await profiles.close();
});

test('keeping the Wipe PIN from a session clears the flag and the Wipe PIN opens a fresh room', async () => {
  const { w } = await androidRoom('v3b-15', { duress: true });
  await toggled(w);
  w.newProcess();
  const { profiles } = await profilesOver(w);
  const { session } = await profiles.unlock(bytes(REAL));
  assert.equal(await session.keepDuress({ pin: bytes(WRONG) }), false);
  assert.equal(session.keepDuressAsked, true);
  assert.equal(await session.keepDuress({ pin: bytes(DURESS) }), true);
  assert.equal(session.keepDuressAsked, false);
  assert.equal(session.restoreDuress, false);
  await session.store.addContact({ id: 'c9', name: 'After', replayCache: [] });
  await session.lock();
  const wiped = await profiles.unlock(bytes(DURESS));
  assert.deepEqual(await wiped.session.store.getContacts(), []);
  await wiped.session.lock();
  await profiles.close();
});

test('a Wipe PIN set through the PINs form also clears the flag', async () => {
  const { w } = await androidRoom('v3b-16', { duress: true });
  await toggled(w);
  w.newProcess();
  const { profiles } = await profilesOver(w);
  const { session } = await profiles.unlock(bytes(REAL));
  session.skipDuress();
  assert.equal(await session.changeCredentials({ currentPin: bytes(REAL), duressPin: bytes(SOLE) }), true);
  assert.equal(session.restoreDuress, false);
  assert.equal(await session.changeCredentials({ currentPin: bytes(REAL), normalPin: bytes('4321') }), true);
  assert.equal(session.restoreDuress, false);
  await session.lock();
  await profiles.close();
});

test('the room side toggles through openProfiles and reads the setting back', async () => {
  const { w } = await androidRoom('v3b-17');
  w.newProcess();
  const { profiles } = await profilesOver(w);
  assert.equal(await profiles.rooms.toggleBinding({ perUseAuth: true }), 1);
  assert.equal(profiles.rooms.screenLock(), true);
  await profiles.close();
});

test('a Wipe PIN removed before the move cannot be kept on the screen', async () => {
  const { w, room } = await androidRoom('v3b-18', { duress: true });
  const removed = await w.unlock.change(room, { currentPin: REAL, duressPin: null });
  assert.equal(removed.screen, SCREEN.open);
  await toggled(w);
  const moved = await opened(w, REAL);
  assert.equal(restoreDuressOf(moved.state.flags), 0);
  assert.equal((await w.unlock.keepDuress(moved, moved.restore, { pin: DURESS })).screen, SCREEN.wrong);
});

test('an unlock whose bound secrets lack the target opens the room on its old binding and does not move it', async () => {
  const { w } = await androidRoom('v3b-19');
  await toggled(w);
  const unlock = await freshProcess(w);
  const before = await headOf(w);
  const bound = new Map([[0, bytes(REAL)]]);
  const result = await unlock.attempt(REAL, { bound });
  assert.equal(result.screen, SCREEN.open);
  assert.equal(result.room.restore, undefined);
  assert.deepEqual(await headOf(w), before);
  const otherBound = new Map([[0, bytes(OTHER)]]);
  assert.equal((await unlock.create({ pin: OTHER, name: 'new', id: 'p9', bound: otherBound })).screen, SCREEN.error);
});

test('setting or removing the Wipe PIN in the session after a move ends the ask', async () => {
  const { w } = await androidRoom('v3b-20', { duress: true });
  await toggled(w);
  w.newProcess();
  const { profiles } = await profilesOver(w);
  const { session } = await profiles.unlock(bytes(REAL));
  assert.equal(await session.changeCredentials({ currentPin: bytes(REAL), duressPin: bytes(SOLE) }), true);
  assert.equal(session.keepDuressAsked, false);
  assert.equal(await session.keepDuress({ pin: bytes(DURESS) }), false);
  await session.lock();
  await profiles.close();
});

test('a restart of the unlock inside the process does not delete the old binding key the ask still needs', async () => {
  const { w } = await androidRoom('v3b-21');
  await toggled(w, true);
  assert.ok(await opened(w, REAL));
  await toggled(w, false);
  const room = await opened(w, REAL);
  assert.equal(room.restore.bindingId, 1);
  w.unlock.abandon();
  assert.equal((await w.unlock.start()).screen, SCREEN.ready);
  assert.ok(w.keystore.device.has('bind-1'));
});
