import test from 'node:test';
import assert from 'node:assert/strict';
import { listProfileIds } from '../../lib/phoenician-core/node/profiles.js';
import { tempDir } from '../helpers.mjs';
import { MODES, modesFor, makeHost } from './helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const utf8 = (s) => new TextEncoder().encode(s);
const zeroed = (bytes) => bytes.every((b) => b === 0);

async function profileWithDuress(net) {
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers: [net.driver] });
  (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
  await profiles.close();
  return dataDir;
}

async function twoProfiles(net) {
  const dataDir = await profileWithDuress(net);
  const profiles = await openSlotProfiles(dataDir, { drivers: [net.driver] });
  (await profiles.create({ normalPin: 'other-pin-1', duressPin: 'other-duress-1' })).lock();
  await profiles.close();
  return dataDir;
}

const profileIds = async (dataDir) => [...await listProfileIds(dataDir)].sort();

async function afterNewIdentity(t, net, dataDir) {
  const a = await makeHost(t, net, { dataDir });
  await a.value('profile:unlock', { pin: 'normal-pin-1' });
  await a.value('profile:new-identity', { pin: 'normal-pin-1' });
  return a;
}

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: a wrong PIN deletes nothing and keeps the session open`, async (t) => {
    const net = makeNet();
    const a = await makeHost(t, net, { dataDir: await profileWithDuress(net) });
    await a.value('profile:unlock', { pin: 'normal-pin-1' });
    const wrong = utf8('other-pin-9');
    assert.equal(await a.value('profile:new-identity', { pin: wrong }), false);
    assert.ok(zeroed(wrong));
    assert.equal((await a.value('app:state')).unlocked, true);
    await a.value('chat:overview');
    await a.value('session:lock');
    assert.equal(await a.value('profile:unlock', { pin: 'normal-pin-1' }), true);
  });

  test(`${mode}: New Identity while locked is refused and zeroes the PIN`, async (t) => {
    const net = makeNet();
    const a = await makeHost(t, net, { dataDir: await profileWithDuress(net) });
    const given = utf8('normal-pin-1');
    assert.equal(await a.failure('profile:new-identity', { pin: given }), 'locked');
    assert.ok(zeroed(given));
    assert.equal((await a.value('app:state')).hasProfiles, true);
  });

  test(`${mode}: after New Identity a new profile can be made and unlocked`, async (t) => {
    const net = makeNet();
    const a = await makeHost(t, net, { dataDir: await profileWithDuress(net) });
    await a.value('profile:unlock', { pin: 'normal-pin-1' });
    await a.value('profile:new-identity', { pin: 'normal-pin-1' });
    await a.value('profile:create', { pin: 'fresh-pin-1', confirm: 'fresh-pin-1' });
    await a.value('chat:overview');
    await a.value('session:lock');
    assert.equal(await a.value('profile:unlock', { pin: 'fresh-pin-1' }), true);
  });
  test(`${mode}: with a profile on the device and no New Identity, a create is refused, writes nothing and zeroes the PINs`, async (t) => {
    const net = makeNet();
    const dataDir = await profileWithDuress(net);
    const before = await profileIds(dataDir);
    const a = await makeHost(t, net, { dataDir });
    await a.failure('profile:create', { pin: 'fresh-pin-1', confirm: 'fresh-pin-1' });
    for (const taken of ['normal-pin-1', 'duress-pin-1']) {
      const pin = utf8(taken);
      const confirm = utf8(taken);
      await a.failure('profile:create', { pin, confirm });
      assert.ok(zeroed(pin) && zeroed(confirm));
    }
    assert.equal((await a.value('app:state')).create, undefined);
    assert.deepEqual(await profileIds(dataDir), before);
  });

  test(`${mode}: New Identity permits one create; the next is refused`, async (t) => {
    const net = makeNet();
    const a = await afterNewIdentity(t, net, await twoProfiles(net));
    const permitted = await a.value('app:state');
    assert.equal(permitted.hasProfiles, true);
    assert.equal(permitted.create, true);
    assert.equal(permitted.networks, undefined);
    assert.equal(await a.value('profile:create', { pin: 'fresh-pin-1', confirm: 'fresh-pin-1' }), true);
    assert.equal((await a.value('app:state')).create, undefined);
    await a.value('session:lock');
    assert.equal((await a.value('app:state')).create, undefined);
    await a.failure('profile:create', { pin: 'fresh-pin-2', confirm: 'fresh-pin-2' });
  });

  test(`${mode}: the create permit holds across a lock and a mismatched confirm`, async (t) => {
    const net = makeNet();
    const a = await afterNewIdentity(t, net, await twoProfiles(net));
    await a.value('session:lock');
    await a.failure('profile:create', { pin: 'fresh-pin-1', confirm: 'fresh-pin-2' });
    assert.equal((await a.value('app:state')).create, true);
    assert.equal(await a.value('profile:create', { pin: 'fresh-pin-1', confirm: 'fresh-pin-1' }), true);
  });
}

for (const [mode, makeNet] of Object.entries(MODES)) {
  for (const pin of ['normal-pin-1', 'duress-pin-1']) {
    for (const form of ['string', 'bytes']) {
      test(`${mode}: New Identity with the ${pin.split('-')[0]} PIN as ${form} deletes the profile and locks`, async (t) => {
        const net = makeNet();
        const a = await makeHost(t, net, { dataDir: await profileWithDuress(net) });
        assert.equal(await a.value('profile:unlock', { pin }), true);
        const given = form === 'bytes' ? utf8(pin) : pin;
        const reply = await a.value('profile:new-identity', { pin: given });
        assert.notEqual(reply, false);
        if (form === 'bytes') assert.ok(zeroed(given));
        const state = await a.value('app:state');
        assert.equal(state.hasProfiles, false);
        assert.equal(state.unlocked, false);
        assert.equal(await a.failure('chat:overview'), 'locked');
        for (const old of ['normal-pin-1', 'duress-pin-1']) assert.equal(await a.value('profile:unlock', { pin: old }), false);
      });
    }
  }

  test(`${mode}: New Identity gives one answer under either PIN`, async (t) => {
    const replies = [];
    for (const pin of ['normal-pin-1', 'duress-pin-1']) {
      const net = makeNet();
      const a = await makeHost(t, net, { dataDir: await profileWithDuress(net) });
      await a.value('profile:unlock', { pin });
      replies.push(await a.call('profile:new-identity', { pin }), await a.call('app:state'));
    }
    assert.deepEqual(replies.slice(0, 2), replies.slice(2));
  });

  for (const pin of ['other-pin-1', 'other-duress-1']) {
    test(`${mode}: unlocking another profile with its ${pin.split('-')[1]} PIN ends the create permit`, async (t) => {
      const net = makeNet();
      const a = await afterNewIdentity(t, net, await twoProfiles(net));
      assert.equal(await a.value('profile:unlock', { pin: 'wrong-pin-9' }), false);
      assert.equal((await a.value('app:state')).create, true);
      assert.equal(await a.value('profile:unlock', { pin }), true);
      await a.value('session:lock');
      assert.equal((await a.value('app:state')).create, undefined);
      await a.failure('profile:create', { pin: 'fresh-pin-1', confirm: 'fresh-pin-1' });
    });
  }

  test(`${mode}: a create with another profile's PIN answers as a wrong PIN does and writes nothing`, async (t) => {
    const net = makeNet();
    const dataDir = await twoProfiles(net);
    const a = await afterNewIdentity(t, net, dataDir);
    const before = await profileIds(dataDir);
    const replies = [];
    for (const taken of ['other-pin-1', 'other-duress-1']) {
      const pin = utf8(taken);
      const confirm = utf8(taken);
      replies.push(await a.call('profile:create', { pin, confirm }), await a.call('app:state'));
      assert.ok(zeroed(pin) && zeroed(confirm));
    }
    assert.deepEqual(replies[0], { ok: true, value: false });
    assert.deepEqual(replies.slice(0, 2), replies.slice(2));
    assert.equal(replies[1].value.create, true);
    assert.deepEqual(await profileIds(dataDir), before);
    assert.equal(await a.value('profile:create', { pin: 'fresh-pin-1', confirm: 'fresh-pin-1' }), true);
  });
}
