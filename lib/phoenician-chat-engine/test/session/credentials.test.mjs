import test from 'node:test';
import assert from 'node:assert/strict';
import { createGroup } from '../../lib/phoenician-core/js/core/group.js';
import {
  tempDir, DRIVER_BUILDS, readSlotFile, identitiesOf,
} from '../helpers.mjs';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import { openProfiles } from '../fast-kdf.mjs';

const utf8 = (s) => new TextEncoder().encode(s);
const NORMAL = 'normal-pin-1';
const entry = (i) => ({
  c: 'contact-1', d: 'in', w: Buffer.alloc(80, i).toString('base64'), at: 1_700_000_000_000 + i, x: 1_900_000_000_000,
});
const historyKeys = (hardware) => [...hardware.keys.keys()].filter((alias) => alias.startsWith('history-'));

for (const [buildName, makeDrivers] of Object.entries(DRIVER_BUILDS)) {
  async function setUp(t, { hardware = createFakeHardware(), duressPin = null } = {}) {
    const drivers = makeDrivers();
    const dataDir = await tempDir(t);
    const env = {
      drivers, dataDir, hardware, profiles: await openProfiles(dataDir, { drivers, hardware }),
    };
    env.session = await env.profiles.create({ normalPin: utf8(NORMAL), duressPin: duressPin && utf8(duressPin) });
    env.identities = identitiesOf(env.session, drivers);
    t.after(async () => {
      env.session.lock();
      await env.profiles.close().catch(() => {});
    });
    return env;
  }

  async function reopen(env, pin) {
    env.session.lock();
    await env.profiles.close();
    env.profiles = await openProfiles(env.dataDir, { drivers: env.drivers, hardware: env.hardware });
    const result = await env.profiles.unlock(utf8(pin));
    if (result.session) env.session = result.session;
    return result;
  }

  test(`${buildName}: a normal-PIN change keeps identities, settings, groups, history and contacts, with one Keystore key`, async (t) => {
    const env = await setUp(t);
    await env.session.store.addContact({ id: 'contact-1', name: 'Bob' });
    for (const driver of env.drivers) {
      await env.session.saveIdentity(driver.id, { ...env.session.identity(driver.id), settings: { theme: 'dark' } });
    }
    await env.session.saveGroups([createGroup({ name: 'Crew' })]);
    await env.session.saveHistory({ v: 1, messages: [entry(1), entry(2)] });

    assert.equal(await env.session.changeCredentials({ currentPin: utf8(NORMAL), normalPin: utf8('new-normal-2'), duressPin: undefined }), true);
    assert.equal(historyKeys(env.hardware).length, 1);

    assert.equal((await reopen(env, NORMAL)).outcome, 'reject');
    const { outcome, session } = await reopen(env, 'new-normal-2');
    assert.equal(outcome, 'normal');
    assert.deepEqual(identitiesOf(session, env.drivers), env.identities);
    for (const driver of env.drivers) {
      assert.equal(session.fresh(driver.id), false);
      assert.deepEqual(session.identity(driver.id).settings, { theme: 'dark' });
    }
    assert.deepEqual(session.groups.map((g) => g.name), ['Crew']);
    assert.deepEqual(session.history.messages, [entry(1), entry(2)]);
    assert.equal((await session.store.getContacts()).length, 1);
  });

  test(`${buildName}: a duress PIN set later wipes contacts, identities and history on a duress unlock`, async (t) => {
    const env = await setUp(t);
    await env.session.store.addContact({ id: 'contact-1', name: 'Bob' });
    await env.session.saveHistory({ v: 1, messages: [entry(1)] });
    assert.equal(await env.session.changeCredentials({ currentPin: utf8(NORMAL), duressPin: utf8('duress-pin-9') }), true);
    const [keptKey] = historyKeys(env.hardware);

    const { outcome, session } = await reopen(env, 'duress-pin-9');
    assert.equal(outcome, 'duress');
    for (const driver of env.drivers) {
      assert.notEqual(identitiesOf(session, env.drivers)[driver.id], env.identities[driver.id]);
      assert.equal(session.fresh(driver.id), true);
    }
    assert.deepEqual(session.history.messages, []);
    assert.equal((await session.store.getContacts()).length, 0);
    assert.equal(env.hardware.keys.has(keptKey), false);
  });

  test(`${buildName}: a wrong current PIN writes nothing`, async (t) => {
    const env = await setUp(t, { duressPin: 'duress-pin-1' });
    const before = await readSlotFile(env.dataDir, env.session.slotId);
    const ops = env.hardware.ops.length;
    for (const pin of ['wrong-pin-1', 'duress-pin-1']) {
      assert.equal(await env.session.changeCredentials({ currentPin: utf8(pin), duressPin: null }), false);
    }
    assert.equal(await readSlotFile(env.dataDir, env.session.slotId), before);
    assert.equal(env.hardware.ops.length, ops);
    assert.equal((await reopen(env, 'duress-pin-1')).outcome, 'duress');
  });

  test(`${buildName}: a Keystore failure during the change writes nothing and the old PIN still opens the history`, async (t) => {
    const hardware = createFakeHardware();
    const env = await setUp(t, { hardware });
    await env.session.saveHistory({ v: 1, messages: [entry(1)] });
    const realWrap = hardware.wrap;
    hardware.wrap = () => { throw new Error('keystore refused'); };
    await assert.rejects(env.session.changeCredentials({ currentPin: utf8(NORMAL), normalPin: utf8('new-normal-2'), duressPin: undefined }), /keystore refused/);
    hardware.wrap = realWrap;

    const { outcome, session } = await reopen(env, NORMAL);
    assert.equal(outcome, 'normal');
    assert.deepEqual(session.history.messages, [entry(1)]);
    assert.deepEqual(identitiesOf(session, env.drivers), env.identities);
  });

  test(`${buildName}: saves racing the change land under the new key without a seq conflict`, async (t) => {
    const env = await setUp(t);
    const [first] = env.drivers;
    await Promise.all([
      env.session.saveHistory({ v: 1, messages: [entry(1)] }),
      env.session.saveIdentity(first.id, { ...env.session.identity(first.id), settings: { theme: 'light' } }),
      env.session.changeCredentials({ currentPin: utf8(NORMAL), normalPin: utf8('new-normal-2'), duressPin: undefined }),
      env.session.saveHistory({ v: 1, messages: [entry(1), entry(2)] }),
      env.session.saveIdentity(first.id, { ...env.session.identity(first.id), settings: { theme: 'dark' } }),
      env.session.saveGroups([createGroup({ name: 'Crew' })]),
    ]);
    const { outcome, session } = await reopen(env, 'new-normal-2');
    assert.equal(outcome, 'normal');
    assert.deepEqual(session.history.messages, [entry(1), entry(2)]);
    assert.deepEqual(session.identity(first.id).settings, { theme: 'dark' });
    assert.deepEqual(session.groups.map((g) => g.name), ['Crew']);
  });
}
