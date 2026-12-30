import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  tempDir, DRIVER_BUILDS, readSlotFile, identitiesOf,
} from '../helpers.mjs';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import { openProfiles } from '../fast-kdf.mjs';
import { REKEY_JOURNAL_FILE, beginRekey, readableProfileIds } from '../../src/session/rekey.js';

const utf8 = (s) => new TextEncoder().encode(s);
const oldKey = (pin) => utf8(`old-binding:${pin}`);
const newKey = (pin) => utf8(`new-binding:${pin}`);
const entry = (i) => ({
  c: 'contact-1', d: 'in', w: Buffer.alloc(80, i).toString('base64'), at: 1_700_000_000_000 + i, x: 1_900_000_000_000,
});
const rekeyEntry = (pin, duress = null) => ({ currentPin: oldKey(pin), normalPin: newKey(pin), duressPin: duress && newKey(duress) });
const shapeOf = (text) => Object.fromEntries(Object.entries(JSON.parse(text)).map(([field, value]) => [field, JSON.stringify(value).length]));

for (const [buildName, makeDrivers] of Object.entries(DRIVER_BUILDS)) {
  async function setUp(t, pins, { hardware = createFakeHardware() } = {}) {
    const drivers = makeDrivers();
    const dataDir = await tempDir(t);
    const profiles = await openProfiles(dataDir, { drivers, hardware });
    const env = {
      drivers, dataDir, hardware, profiles, slotIds: [], identities: [],
    };
    for (const [i, { normal, duress = null }] of pins.entries()) {
      const session = await profiles.create({ normalPin: oldKey(normal), duressPin: duress && oldKey(duress) });
      await session.saveHistory({ v: 1, messages: [entry(i + 1)] });
      env.slotIds.push(session.slotId);
      env.identities.push(identitiesOf(session, drivers));
      session.lock();
    }
    t.after(() => env.profiles.close().catch(() => {}));
    return env;
  }

  async function outcomeOf(env, pin) {
    const result = await env.profiles.unlock(pin);
    const seen = result.session && { slotId: result.session.slotId, messages: result.session.history.messages };
    result.session?.lock();
    return { outcome: result.outcome, ...seen };
  }

  const slotFiles = (env) => Promise.all(env.slotIds.map((id) => readSlotFile(env.dataDir, id)));
  const historyAliases = (env) => env.hardware.historyAliases().sort();
  const journalGone = (env) => assert.rejects(fs.access(path.join(env.dataDir, REKEY_JOURNAL_FILE)));

  test(`${buildName}: a re-key moves every profile to the new binding with its history and identities, and records the setting`, async (t) => {
    const env = await setUp(t, [{ normal: '111111', duress: '999999' }, { normal: '222222' }]);
    assert.equal(await env.profiles.screenLockAtUnlock(), false);

    assert.equal(await env.profiles.rekey([rekeyEntry('222222'), rekeyEntry('111111', '888888')], { screenLock: true }), true);

    assert.equal(await env.profiles.screenLockAtUnlock(), true);
    for (const stale of [oldKey('111111'), oldKey('222222'), oldKey('999999'), newKey('999999')]) {
      assert.equal((await outcomeOf(env, stale)).outcome, 'reject');
    }
    for (const [i, pin] of ['111111', '222222'].entries()) {
      const { session } = await env.profiles.unlock(newKey(pin));
      assert.equal(session.slotId, env.slotIds[i]);
      assert.deepEqual(session.history.messages, [entry(i + 1)]);
      assert.deepEqual(identitiesOf(session, env.drivers), env.identities[i]);
      session.lock();
    }
    assert.equal(historyAliases(env).length, 2, 'one Keystore key per profile is left');
    assert.equal((await outcomeOf(env, newKey('888888'))).outcome, 'duress');
    await journalGone(env);
  });

  test(`${buildName}: a wrong PIN for one profile changes no profile, no Keystore key and not the setting`, async (t) => {
    const env = await setUp(t, [{ normal: '111111' }, { normal: '222222' }]);
    const before = { files: await slotFiles(env), aliases: historyAliases(env) };

    for (const entries of [
      [rekeyEntry('111111'), rekeyEntry('333333')],
      [rekeyEntry('111111')],
      [rekeyEntry('111111'), rekeyEntry('111111')],
      [rekeyEntry('111111'), rekeyEntry('222222'), rekeyEntry('222222')],
    ]) {
      assert.equal(await env.profiles.rekey(entries, { screenLock: true }), false);
    }

    assert.deepEqual({ files: await slotFiles(env), aliases: historyAliases(env) }, before);
    assert.equal(await env.profiles.screenLockAtUnlock(), false);
  });

  test(`${buildName}: the PIN that opened the session is accepted by the re-key and by Change PINs`, async (t) => {
    for (const opener of ['111111', '999999']) {
      const env = await setUp(t, [{ normal: '111111', duress: '999999' }]);
      const { session } = await env.profiles.unlock(oldKey(opener));
      const changed = await session.changeCredentials({ currentPin: oldKey(opener), normalPin: oldKey('555555'), duressPin: undefined });
      session.lock();
      assert.equal(changed, true, `Change PINs after opening with ${opener}`);
      (await env.profiles.unlock(oldKey('555555'))).session.lock();
      assert.equal(await env.profiles.rekey([rekeyEntry('555555')], { screenLock: true }), true, `re-key after opening with ${opener}`);
      assert.equal((await outcomeOf(env, newKey('555555'))).outcome, 'normal');
    }
  });

  test(`${buildName}: the re-key needs a right PIN for every profile`, async (t) => {
    const env = await setUp(t, [{ normal: '111111', duress: '999999' }, { normal: '222222' }]);
    (await env.profiles.unlock(oldKey('999999'))).session.lock();
    assert.equal(await env.profiles.rekey([rekeyEntry('999999'), rekeyEntry('333333')], { screenLock: true }), false);
    assert.equal(await env.profiles.rekey([rekeyEntry('999999'), rekeyEntry('222222')], { screenLock: true }), true);
    assert.equal((await outcomeOf(env, newKey('999999'))).outcome, 'normal');
    assert.equal((await outcomeOf(env, newKey('222222'))).outcome, 'normal');
    for (const stale of [oldKey('111111'), newKey('111111')]) assert.equal((await outcomeOf(env, stale)).outcome, 'reject');
  });

  test(`${buildName}: a refused re-key changes nothing and locks nothing`, async (t) => {
    const env = await setUp(t, [{ normal: '111111', duress: '999999' }]);
    const before = { files: await slotFiles(env), aliases: historyAliases(env) };
    let locked = 0;
    const answers = [];
    for (const typed of ['999999', '333333']) {
      answers.push(await env.profiles.rekey([rekeyEntry(typed)], { screenLock: true, beforeWrite: async () => { locked += 1; } }));
      assert.deepEqual({ files: await slotFiles(env), aliases: historyAliases(env) }, before, typed);
    }
    assert.deepEqual(answers, [false, false]);
    assert.equal(locked, 0, 'nothing is locked for a refused re-key');
    assert.deepEqual((await outcomeOf(env, oldKey('111111'))).messages, [entry(1)]);
  });

  test(`${buildName}: an empty duress field leaves a profile that had a duress PIN and one that had none with records of the same shape`, async (t) => {
    const shapes = [];
    for (const duress of ['999999', null]) {
      const env = await setUp(t, [{ normal: '111111', ...(duress ? { duress } : {}) }]);
      assert.equal(await env.profiles.rekey([rekeyEntry('111111')], { screenLock: true }), true);
      const [file] = await slotFiles(env);
      shapes.push(shapeOf(file));
      assert.equal(typeof JSON.parse(file).security.duressHash, 'string');
      if (duress) for (const stale of [oldKey(duress), newKey(duress)]) assert.equal((await outcomeOf(env, stale)).outcome, 'reject');
      assert.equal((await outcomeOf(env, newKey('111111'))).outcome, 'normal');
    }
    assert.deepEqual(shapes[0], shapes[1]);
  });

  test(`${buildName}: a write that fails part-way puts every profile, the setting and the Keystore keys back`, async (t) => {
    const hardware = createFakeHardware();
    const env = await setUp(t, [{ normal: '111111', duress: '999999' }, { normal: '222222' }], { hardware });
    const aliases = historyAliases(env);
    await env.profiles.close();

    const realWrap = hardware.wrap;
    let wraps = 0;
    hardware.wrap = (dataKey) => {
      wraps += 1;
      if (wraps === 5) throw new Error('the key store stopped');
      return realWrap(dataKey);
    };
    env.profiles = await openProfiles(env.dataDir, { drivers: env.drivers, hardware });
    await assert.rejects(env.profiles.rekey([rekeyEntry('111111'), rekeyEntry('222222')], { screenLock: true }), /the key store stopped/);
    hardware.wrap = realWrap;

    assert.equal(wraps, 5, 'the first profile was already rewritten');
    assert.deepEqual(historyAliases(env), aliases);
    assert.equal(await env.profiles.screenLockAtUnlock(), false);
    assert.deepEqual((await outcomeOf(env, oldKey('111111'))).messages, [entry(1)]);
    assert.deepEqual((await outcomeOf(env, oldKey('222222'))).messages, [entry(2)]);
    assert.equal((await outcomeOf(env, newKey('111111'))).outcome, 'reject');
    assert.equal((await outcomeOf(env, oldKey('999999'))).outcome, 'duress');
    await journalGone(env);
  });

  test(`${buildName}: a re-key cut off before it finished is undone the next time the profiles are opened`, async (t) => {
    const env = await setUp(t, [{ normal: '111111' }, { normal: '222222' }]);
    await beginRekey(env.dataDir, await readableProfileIds(env.dataDir));
    const { session } = await env.profiles.unlock(oldKey('111111'));
    assert.equal(await session.changeCredentials({ currentPin: oldKey('111111'), normalPin: newKey('111111'), duressPin: null }), true);
    session.lock();
    await env.profiles.close();

    env.profiles = await openProfiles(env.dataDir, { drivers: env.drivers, hardware: env.hardware });
    assert.equal((await outcomeOf(env, newKey('111111'))).outcome, 'reject');
    assert.equal((await outcomeOf(env, oldKey('222222'))).outcome, 'normal');
    await journalGone(env);
  });

  test(`${buildName}: what the open session saved between the PIN check and its lock is in the re-keyed profile`, async (t) => {
    const env = await setUp(t, [{ normal: '111111' }]);
    const { session } = await env.profiles.unlock(oldKey('111111'));
    const lateSave = async () => {
      await session.saveHistory({ v: 1, messages: [entry(1), entry(7)] });
      session.lock();
    };
    assert.equal(await env.profiles.rekey([rekeyEntry('111111')], { screenLock: true, beforeWrite: lateSave }), true);
    assert.deepEqual((await outcomeOf(env, newKey('111111'))).messages, [entry(1), entry(7)]);
  });

  test(`${buildName}: no old Keystore key is deleted until the journal is gone and the data directory was synced after that`, async (t) => {
    const env = await setUp(t, [{ normal: '111111' }, { normal: '222222' }]);
    const journal = path.join(env.dataDir, REKEY_JOURNAL_FILE);
    const journalThere = () => fs.access(journal).then(() => true, () => false);
    const events = [];
    const realOpen = fs.open;
    const realCommit = env.hardware.commit;
    t.after(() => {
      fs.open = realOpen;
      env.hardware.commit = realCommit;
    });
    let pending = Promise.resolve();
    fs.open = (target, ...rest) => {
      if (path.resolve(String(target)) === path.resolve(env.dataDir)) {
        pending = pending.then(async () => { events.push(await journalThere() ? 'sync, journal there' : 'sync, journal gone'); });
      }
      return realOpen(target, ...rest);
    };
    env.hardware.commit = (...blobs) => {
      events.push('key delete');
      return realCommit(...blobs);
    };

    assert.equal(await env.profiles.rekey([rekeyEntry('111111'), rekeyEntry('222222')], { screenLock: true }), true);
    await pending;

    const firstDelete = events.indexOf('key delete');
    assert.ok(firstDelete > 0, 'old keys are deleted in the end');
    assert.ok(events.slice(0, firstDelete).includes('sync, journal gone'), events.join(' | '));
    assert.equal(events[0], 'sync, journal there', 'the journal is synced before the first slot write');
  });

  test(`${buildName}: two profiles never end up with the same new credential`, async (t) => {
    const env = await setUp(t, [{ normal: '111111' }, { normal: '222222' }]);
    const before = await slotFiles(env);
    await assert.rejects(
      env.profiles.rekey([rekeyEntry('111111', '222222'), rekeyEntry('222222')], { screenLock: true }),
      (err) => err.code === 'PROFILE_COLLISION',
    );
    assert.deepEqual(await slotFiles(env), before);
  });

  test(`${buildName}: an install with no profile just records the setting`, async (t) => {
    const env = await setUp(t, []);
    assert.equal(await env.profiles.rekey([], { screenLock: true }), true);
    assert.equal(await env.profiles.screenLockAtUnlock(), true);
    assert.equal(await env.profiles.rekey([], { screenLock: false }), true);
    assert.equal(await env.profiles.screenLockAtUnlock(), false);
  });
}
