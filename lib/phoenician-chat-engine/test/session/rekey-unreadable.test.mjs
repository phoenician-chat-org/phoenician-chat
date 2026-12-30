import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { tempDir, DRIVER_BUILDS, slotPath } from '../helpers.mjs';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import { holdSlotFiles } from '../helpers/slotHolds.mjs';
import { openProfiles } from '../fast-kdf.mjs';
import { PIN_BINDING_FILE, REKEY_JOURNAL_FILE } from '../../src/session/rekey.js';

const utf8 = (s) => new TextEncoder().encode(s);
const makeDrivers = Object.values(DRIVER_BUILDS)[0];

const oldKey = (pin) => `old-binding:${pin}`;
const newKey = (pin) => `new-binding:${pin}`;
const rekeyEntry = (pin) => ({ currentPin: utf8(oldKey(pin)), normalPin: utf8(newKey(pin)), duressPin: null });

async function setUpRekey(t, normals) {
  const drivers = makeDrivers();
  const dataDir = await tempDir(t);
  const hardware = createFakeHardware();
  const profiles = await openProfiles(dataDir, { drivers, hardware });
  const slotIds = [];
  for (const normal of normals) {
    const session = await profiles.create({ normalPin: utf8(oldKey(normal)), duressPin: utf8(oldKey(`${normal}-duress`)) });
    slotIds.push(session.slotId);
    session.lock();
  }
  t.after(() => profiles.close().catch(() => {}));
  return {
    dataDir, hardware, profiles, slotIds, holds: holdSlotFiles(t, dataDir),
  };
}

function filesOf(dataDir) {
  const out = {};
  const walk = (dir) => {
    for (const item of readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, item.name);
      if (item.isDirectory()) walk(full);
      else out[path.relative(dataDir, full)] = createHash('sha256').update(readFileSync(full)).digest('hex');
    }
  };
  walk(dataDir);
  return out;
}

async function assertRefusedWithNoChange(env, run) {
  const files = await filesOf(env.dataDir);
  const keys = [...env.hardware.keys.keys()].sort();
  const counts = env.hardware.counts();
  await assert.rejects(run(), { code: 'PROFILES_UNREADABLE' });
  assert.deepEqual(await filesOf(env.dataDir), files);
  assert.deepEqual([...env.hardware.keys.keys()].sort(), keys);
  assert.deepEqual(env.hardware.counts(), counts);
  await assert.rejects(fs.access(path.join(env.dataDir, REKEY_JOURNAL_FILE)));
}

const UNREADABLE = {
  'invalid contents': async (env, slotId) => { await fs.writeFile(slotPath(env.dataDir, slotId), '{not json'); },
  'a read error': async (env, slotId) => { env.holds.hold('readFile', slotPath(env.dataDir, slotId), { fail: true }); },
};

for (const [kind, makeUnreadable] of Object.entries(UNREADABLE)) {
  test(`rekey with another profile's file unreadable (${kind}) is refused before any PIN check, the same for every PIN`, async (t) => {
    const env = await setUpRekey(t, ['a', 'b']);
    const original = await fs.readFile(slotPath(env.dataDir, env.slotIds[1]));
    for (const pin of ['a', 'a-duress', 'wrong']) {
      await makeUnreadable(env, env.slotIds[1]);
      await assertRefusedWithNoChange(env, () => env.profiles.rekey([rekeyEntry(pin)], { screenLock: true }));
    }
    await fs.writeFile(slotPath(env.dataDir, env.slotIds[1]), original);
    const b = await env.profiles.unlock(utf8(oldKey('b')));
    assert.equal(b.outcome, 'normal');
    b.session.lock();
  });

  test(`rekey with no readable profile and an unreadable file (${kind}) is refused, both directions`, async (t) => {
    const env = await setUpRekey(t, ['a']);
    for (const screenLock of [true, false]) {
      await makeUnreadable(env, env.slotIds[0]);
      await assertRefusedWithNoChange(env, () => env.profiles.rekey([], { screenLock }));
    }
  });
}

test('rekey is refused when the profile directory can\'t be listed', async (t) => {
  const env = await setUpRekey(t, ['a']);
  env.holds.hold('readdir', env.holds.slotsRoot, { fail: true });
  await assertRefusedWithNoChange(env, () => env.profiles.rekey([rekeyEntry('a')], { screenLock: true }));
});

test('rekey with a file that turns unreadable after the check changes nothing', async (t) => {
  const env = await setUpRekey(t, ['a', 'b']);
  const files = await filesOf(env.dataDir);
  const firstRead = env.holds.hold('readFile', slotPath(env.dataDir, env.slotIds[1]), { after: true });
  firstRead.reached.then(async () => {
    await fs.writeFile(slotPath(env.dataDir, env.slotIds[1]), '{not json');
    firstRead.release();
  });
  const changed = await env.profiles.rekey([rekeyEntry('a'), rekeyEntry('b')], { screenLock: true }).catch((error) => error);
  assert.equal(changed, false);
  delete files[path.join('slots', env.slotIds[1])];
  const after = filesOf(env.dataDir);
  delete after[path.join('slots', env.slotIds[1])];
  assert.deepEqual(after, files);
});

test("rekey whose journal can't read a profile that passed the check changes nothing, even when a later profile fails", async (t) => {
  const env = await setUpRekey(t, ['a', 'b', 'c']);
  let laterFailure;
  const beforeWrite = async () => {
    env.holds.hold('readFile', slotPath(env.dataDir, env.slotIds[1]), { fail: true, skip: 1 });
    laterFailure = env.holds.hold('rename', slotPath(env.dataDir, env.slotIds[2]), { fail: true });
  };
  const error = await env.profiles.rekey(['a', 'b', 'c'].map(rekeyEntry), { screenLock: true, beforeWrite }).then(() => null, (e) => e);
  laterFailure.cancel();
  assert.ok(error instanceof Error);
  assert.notEqual(error.code, 'PROFILES_UNREADABLE');
  assert.equal(await env.profiles.screenLockAtUnlock(), false);
  await assert.rejects(fs.access(path.join(env.dataDir, REKEY_JOURNAL_FILE)));
  for (const pin of ['a', 'b', 'c']) {
    const opened = await env.profiles.unlock(utf8(oldKey(pin)));
    assert.equal(opened.outcome, 'normal', pin);
    opened.session.lock();
  }
});

test('control: rekey with every file readable changes every profile and the setting', async (t) => {
  const env = await setUpRekey(t, ['a', 'b']);
  assert.equal(await env.profiles.rekey([rekeyEntry('a'), rekeyEntry('b')], { screenLock: true }), true);
  assert.equal(JSON.parse(await fs.readFile(path.join(env.dataDir, PIN_BINDING_FILE), 'utf8')).screenLock, true);
  for (const pin of ['a', 'b']) {
    const opened = await env.profiles.unlock(utf8(newKey(pin)));
    assert.equal(opened.outcome, 'normal');
    opened.session.lock();
  }
});
