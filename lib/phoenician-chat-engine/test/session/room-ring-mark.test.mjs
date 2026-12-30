import test from 'node:test';
import assert from 'node:assert/strict';
import { RING_MARK_FILE, androidDeadlineDevice, createDeadlineKeys, linuxDeadlineDevice } from '../../src/session/deadlineKeys.js';
import { sealedRingSeen } from '../../src/session/sealedOldRing.js';
import { freshWorld, profilesOver } from '../helpers/roomProfilesWorld.mjs';
import { branchWorlds, comparable, sameDisk } from '../helpers/roomUnlockBranches.mjs';
import { CLOCK } from '../helpers/roomUnlockWorld.mjs';
import { seeded } from '../helpers/roomDriver.mjs';
import { fakeRoomFiles } from '../helpers/roomFakeFs.mjs';
import { recordingFiles } from '../helpers/roomKeys.mjs';
import { MARK_DAMAGE, damageMark } from '../helpers/ringMarkDamage.mjs';

const ROOM_PIN = '4401';
const WRONG_PIN = '9999';
const pin = (text) => new TextEncoder().encode(text);

function deadlinesOver(w, options = {}) {
  const random = seeded(`${w.seed} p${w.processes} deadline os`);
  const device = w.android ? androidDeadlineDevice(w.keystore) : linuxDeadlineDevice(w.files, { random });
  return createDeadlineKeys({ device, files: w.files, ...options });
}

function damagedProcess(w, damage) {
  damageMark(w.disk, damage);
  w.newProcess();
  const { files } = MARK_DAMAGE[damage];
  if (files) w.files = recordingFiles(files(fakeRoomFiles(w.disk)), () => w.log);
}

for (const damage of Object.keys(MARK_DAMAGE)) {
  test(`a room opens and saves with the device's own clock when ring-mark is ${damage}`, async () => {
    const w = freshWorld(`v3w-39 ${damage}`);
    const first = await profilesOver(w, { clock: null, deadlines: deadlinesOver(w) });
    const made = await first.profiles.create({ normalPin: pin(ROOM_PIN), name: 'Room', room: true });
    await made.lock();
    await first.profiles.close();

    damagedProcess(w, damage);
    const damaged = await profilesOver(w, { clock: null, deadlines: deadlinesOver(w) });
    assert.deepEqual(await damaged.profiles.unlock(pin(WRONG_PIN)), { outcome: 'reject' });
    const opened = await damaged.profiles.unlock(pin(ROOM_PIN));
    assert.equal(opened.outcome, 'open');
    await opened.session.store.addContact({ id: 'c1', name: 'Kept', replayCache: [] });
    await opened.session.lock();
    await damaged.profiles.close();

    w.newProcess();
    const after = await profilesOver(w, { clock: null, deadlines: deadlinesOver(w) });
    const again = await after.profiles.unlock(pin(ROOM_PIN));
    assert.deepEqual((await again.session.store.getContacts()).map((c) => c.name), ['Kept']);
    await again.session.lock();
    await after.profiles.close();
  });
}

function recordingDeadlines(w, keys) {
  const recorded = (name) => async (...args) => {
    w.log?.push(['deadlines', name, ...args.filter((arg) => typeof arg !== 'object')]);
    return keys[name](...args);
  };
  return { ...keys, ask: recorded('ask'), tend: recorded('tend'), effective: recorded('effective') };
}

async function observeDamaged(w, pinText, damage) {
  const floors = [];
  const seenFloor = async () => {
    floors.push('asked');
    return sealedRingSeen(w.files);
  };
  const options = { now: () => CLOCK + 0.25, monotonic: () => 0, seenFloor };
  w.newProcess();
  await deadlinesOver(w, options).tend();
  damagedProcess(w, damage);
  const calls = w.keystore?.calls.length;
  floors.length = 0;
  w.log = [];
  const { profiles } = await profilesOver(w, { clock: null, deadlines: recordingDeadlines(w, deadlinesOver(w, options)) });
  const result = await profiles.unlock(pin(pinText));
  const { log } = w;
  w.log = null;
  const keystore = w.keystore?.calls.slice(calls).map(([op]) => op) ?? [];
  await result.session?.lock();
  await profiles.close();
  return { outcome: result.outcome, log, keystore, floors };
}

for (const android of [false, true]) {
  for (const damage of Object.keys(MARK_DAMAGE)) {
    test(`with ring-mark ${damage} on ${android ? 'Android' : 'Linux'}, the Login PIN, the Wipe PIN and a wrong PIN make the same file operations and key asks`, async () => {
      const worlds = await branchWorlds(1, { seed: `v3w-40 ${damage}`, android });
      const wrong = await observeDamaged(worlds.real[0].clone(worlds.real[0].seed), WRONG_PIN, damage);
      const real = await observeDamaged(...worlds.real, damage);
      const duress = await observeDamaged(...worlds.duress, damage);
      const sole = await observeDamaged(...worlds.sole, damage);
      assert.deepEqual([wrong, real, duress, sole].map((seen) => seen.outcome), ['reject', 'open', 'open', 'open']);
      assert.ok(wrong.log.some(([op, name]) => op === 'deadlines' && name === 'tend'));
      const replaced = wrong.log.some(([op, , to]) => op === 'rename' && to === RING_MARK_FILE);
      assert.equal(replaced, MARK_DAMAGE[damage].files === null);
      assert.equal(wrong.floors.length > 0, damage !== 'unreadable');
      assert.deepEqual([duress.floors, sole.floors], [real.floors, real.floors]);
      assert.deepEqual(real.log.slice(0, wrong.log.length), wrong.log, 'wrong and real, up to the refusal');
      assert.deepEqual(real.keystore.slice(0, wrong.keystore.length), wrong.keystore, 'wrong and real, up to the refusal');
      assert.deepEqual(comparable(real.log), comparable(sole.log), 'real and sole');
      assert.deepEqual(sameDisk(duress.log), sameDisk(real.log), 'duress and real');
      assert.deepEqual(real.keystore, sole.keystore, 'real and sole');
      assert.deepEqual(duress.keystore, real.keystore, 'duress and real');
    });
  }
}
