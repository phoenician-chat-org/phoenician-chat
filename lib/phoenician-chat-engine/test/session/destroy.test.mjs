import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { tempDir, DRIVER_BUILDS, slotPath } from '../helpers.mjs';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';
import { CONTAINER_DIR, containerCursorPath, containerPath } from '../../src/session/container.js';
import * as container from '../helpers/containerFiles.mjs';

const NORMAL = 'normal pin 1';
const DURESS = 'duress pin 2';
const exists = (file) => fs.access(file).then(() => true, () => false);

function recording(drivers, calls) {
  return drivers.map((driver) => ({
    ...driver,
    deleteData: async (context) => { calls.push({ id: driver.id, ...context }); },
  }));
}

for (const [buildName, makeDrivers] of Object.entries(DRIVER_BUILDS)) {
  async function setUp(t, { hardware = null, drivers = makeDrivers() } = {}) {
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers, hardware });
    const created = await profiles.create({ normalPin: NORMAL, duressPin: DURESS });
    const { slotId } = created;
    created.lock();
    return { dataDir, profiles, slotId };
  }

  for (const [pinName, pin] of [['normal', NORMAL], ['duress', DURESS]]) {
    test(`${buildName}: destroy with the ${pinName} PIN deletes the profile, after stop, and locks the session`, async (t) => {
      const order = [];
      const drivers = recording(makeDrivers(), order);
      const { dataDir, profiles, slotId } = await setUp(t, { drivers });
      const { session } = await profiles.unlock(pin);
      const result = await session.destroy(pin, { stop: async () => { order.push('stop'); } });
      assert.equal(result.outcome, 'deleted');
      assert.equal(await exists(slotPath(dataDir, slotId)), false);
      assert.deepEqual(await profiles.listProfileIds(), []);
      assert.equal(session.locked, true);
      assert.equal(order[0], 'stop');
      assert.deepEqual(order.slice(1).map((call) => call.id), drivers.map((driver) => driver.id));
      for (const call of order.slice(1)) assert.deepEqual({ dataDir: call.dataDir, slotId: call.slotId }, { dataDir, slotId });
    });
  }

  test(`${buildName}: a wrong PIN deletes nothing, does not stop, and keeps the session`, async (t) => {
    const calls = [];
    const { dataDir, profiles, slotId } = await setUp(t, { drivers: recording(makeDrivers(), calls) });
    const { session } = await profiles.unlock(NORMAL);
    let stopped = false;
    const result = await session.destroy('wrong pin 3', { stop: async () => { stopped = true; } });
    assert.equal(result.outcome, 'reject');
    assert.equal(stopped, false);
    assert.deepEqual(calls, []);
    assert.equal(session.locked, false);
    assert.equal(await exists(slotPath(dataDir, slotId)), true);
  });

  test(`${buildName}: a failing driver delete keeps the profile`, async (t) => {
    const drivers = makeDrivers().map((driver) => ({ ...driver, deleteData: async () => { throw new Error('busy'); } }));
    const { dataDir, profiles, slotId } = await setUp(t, { drivers });
    const { session } = await profiles.unlock(NORMAL);
    await assert.rejects(session.destroy(NORMAL));
    assert.equal(await exists(slotPath(dataDir, slotId)), true);
  });

  test(`${buildName}: destroy on a locked session is refused`, async (t) => {
    const { profiles } = await setUp(t);
    const { session } = await profiles.unlock(NORMAL);
    session.lock();
    await assert.rejects(session.destroy(NORMAL), /locked/);
  });

  test(`${buildName}: with hardware, destroy deletes the slot's Keystore key and no other profile's`, async (t) => {
    const hardware = createFakeHardware();
    hardware.prepare();
    const { profiles } = await setUp(t, { hardware });
    const other = await profiles.create({ normalPin: 'other pin 4', duressPin: null });
    other.lock();
    const { session } = await profiles.unlock(NORMAL);
    const before = hardware.historyAliases();
    assert.equal(before.length, 2);
    await session.destroy(NORMAL);
    const after = hardware.historyAliases();
    assert.equal(after.length, 1);
    const { session: survivor } = await profiles.unlock('other pin 4');
    assert.equal(survivor.locked, false);
  });
}

for (const [pinName, pin] of [['normal', container.NORMAL], ['duress', container.DURESS]]) {
  test(`destroy with the ${pinName} PIN removes the container and its cursor, and a wrong PIN keeps both`, async (t) => {
    const profile = await container.makeContainerProfile(t, { files: [{ bytes: container.patterned(100_000) }] });
    const files = [containerPath(profile.dataDir, profile.slotId), containerCursorPath(profile.dataDir, profile.slotId)];
    const { session } = await container.unlocked(t, profile, pin);
    assert.equal((await session.destroy('wrong pin 3')).outcome, 'reject');
    for (const file of files) assert.equal(await exists(file), true);
    assert.equal((await session.destroy(pin)).outcome, 'deleted');
    for (const file of files) assert.equal(await exists(file), false);
    assert.deepEqual(Object.keys(await container.treeOf(profile.dataDir)).filter((file) => file.startsWith(CONTAINER_DIR)), []);
    assert.equal(await exists(slotPath(profile.dataDir, profile.slotId)), false);
  });
}
