import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOM_UNLOCK_SCREENS as SCREEN } from '../../src/session/roomUnlock.js';
import { readRoomBinding, writeRoomBinding } from '../../src/session/roomBinding.js';
import { UnlockWorld } from '../helpers/roomUnlockWorld.mjs';
import { TOGGLE_VARIANTS, variantUnlock } from '../helpers/roomUnlockVariants.mjs';

const FIRST = '2468';
const SECOND = '1357';

const bindingKeys = (w) => [...w.keystore.device.keys()].filter((name) => name === 'pin-binding' || name === 'pin-binding-auth' || name.startsWith('bind-')).sort();
const headId = async (w, id) => {
  const read = await w.store.read(id);
  return read.slots[read.current].bindingId;
};

async function twoRooms(seed, createUnlock) {
  const w = new UnlockWorld({ seed, android: true, ...(createUnlock ? { createUnlock } : {}) });
  await w.unlock.start();
  await w.unlock.create({ pin: FIRST, name: 'first', id: 'a1' });
  await w.unlock.create({ pin: SECOND, name: 'second', id: 'b1' });
  return w;
}

async function inNewProcess(w) {
  w.newProcess();
  assert.equal((await w.unlock.start()).screen, SCREEN.ready);
  return w.unlock;
}

async function opens(w, pin) {
  const unlock = await inNewProcess(w);
  assert.equal((await unlock.attempt(pin)).screen, SCREEN.open);
}

async function checkTogglesBack(createUnlock) {
  const w = await twoRooms('v6b-1', createUnlock);
  let unlock = await inNewProcess(w);
  assert.equal((await unlock.toggleBinding({ perUseAuth: true })).bindingId, 1);
  await opens(w, FIRST);
  assert.deepEqual([await headId(w, 'a1'), await headId(w, 'b1')], [1, 0]);

  unlock = await inNewProcess(w);
  const back = await unlock.toggleBinding({ perUseAuth: false });
  assert.deepEqual(back, { screen: SCREEN.ready, bindingId: 0 });
  assert.deepEqual(bindingKeys(w), ['bind-1', 'pin-binding']);
  const binding = await readRoomBinding(w.files);
  assert.equal(binding.target, 0);
  assert.equal(binding.perUseAuth, false);
  assert.deepEqual(await unlock.bindingIds(), [0, 1]);

  await opens(w, FIRST);
  assert.deepEqual([await headId(w, 'a1'), await headId(w, 'b1')], [0, 0]);
  await inNewProcess(w);
  assert.deepEqual(bindingKeys(w), ['pin-binding']);
}

async function checkForwardDeletesUnused(createUnlock) {
  const w = await twoRooms('v6b-4', createUnlock);
  const unlock = await inNewProcess(w);
  assert.equal((await unlock.toggleBinding({ perUseAuth: true })).bindingId, 1);
  assert.equal((await unlock.toggleBinding({ perUseAuth: false })).bindingId, 0);
  const forward = await unlock.toggleBinding({ perUseAuth: true });
  assert.equal(forward.screen, SCREEN.ready);
  assert.equal(bindingKeys(w).length, 2, `binding keys: ${bindingKeys(w)}`);
  assert.equal(w.keystore.device.get(`bind-${forward.bindingId}`).perUseAuth, true);
}

test('a toggle while one is pending goes back to the binding the other rooms still use, makes no key, and the rooms already moved move back at their next unlock', async () => {
  await checkTogglesBack();
});

test('a toggle is refused while rooms name two bindings other than the target, and makes no key', async () => {
  const w = await twoRooms('v6b-2');
  let unlock = await inNewProcess(w);
  await unlock.toggleBinding({ perUseAuth: true });
  await opens(w, FIRST);
  await writeRoomBinding(w.files, { target: 2, perUseAuth: false, made: new Set([1, 2]) });
  unlock = await inNewProcess(w);
  const before = bindingKeys(w);
  assert.deepEqual(await unlock.toggleBinding({ perUseAuth: true }), { screen: SCREEN.pending });
  assert.deepEqual(bindingKeys(w), before);
  assert.equal((await readRoomBinding(w.files)).target, 2);
});

test('an older profile counts as a room on binding 0: with the target elsewhere the toggle goes back to 0, and with the target on 0 it goes forward', async () => {
  const w = await twoRooms('v6b-3');
  let unlock = await inNewProcess(w);
  assert.equal((await unlock.toggleBinding({ perUseAuth: true, oldSlots: true })).bindingId, 1);
  await opens(w, FIRST);
  await opens(w, SECOND);
  unlock = await inNewProcess(w);
  assert.deepEqual(await unlock.bindingState({ oldSlots: true }), {
    screen: SCREEN.ready, target: 1, targetNamed: true, pending: [0], perUseAuth: true,
  });
  assert.deepEqual(await unlock.bindingState({ oldSlots: false }), {
    screen: SCREEN.ready, target: 1, targetNamed: true, pending: [], perUseAuth: true,
  });
  assert.equal((await unlock.toggleBinding({ perUseAuth: false, oldSlots: true })).bindingId, 0);
  assert.equal(bindingKeys(w).length, 2);
});

test('a forward toggle first deletes the key of an earlier toggle that no room names, so at most two binding keys exist', async () => {
  await checkForwardDeletesUnused();
});

const CHECKS = Object.freeze({ toggleForwardWhilePending: checkTogglesBack, toggleKeepsUnusedKeys: checkForwardDeletesUnused });

for (const [name, { rule }] of Object.entries(TOGGLE_VARIANTS)) {
  test(`the toggle checks catch a room unlock that breaks "${rule}" (${name})`, async () => {
    await assert.rejects(CHECKS[name](await variantUnlock(name)), assert.AssertionError);
  });
}
