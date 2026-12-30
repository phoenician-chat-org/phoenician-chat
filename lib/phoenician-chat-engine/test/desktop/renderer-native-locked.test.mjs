import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILDS, buildDriver, bridgedHost, runRenderer, settle,
} from './renderer-helpers.mjs';

const PIN = 'harbour lantern copper 7';
const BUILD = 'simplex-like';
const { brand } = BUILDS[BUILD];

async function lockedRenderer(t, { nativeCredentials, withProfile }) {
  const net = BUILDS[BUILD].makeNet();
  const driver = buildDriver(net, BUILD);
  const h = await bridgedHost(t, net, driver, { bridgeName: brand.bridgeName, nativeCredentials });
  if (withProfile) {
    assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
    assert.equal((await h.api.lock()).ok, true);
  }
  assert.equal((await h.api.state()).value.unlocked, false);
  const calls = [];
  const api = Object.fromEntries(Object.entries(h.api).map(([name, fn]) => [name, name === 'onEvent' ? fn : async (arg) => {
    calls.push(name);
    return fn(arg);
  }]));
  const { root } = await runRenderer(t, { brand, driver: h.driver, api });
  await settle(net, h);
  return { root, calls };
}

for (const withProfile of [true, false]) {
  const shape = withProfile ? 'a locked profile' : 'no profile yet';
  test(`a native-credentials renderer started with ${shape} shows no form and asks the shell to lock`, async (t) => {
    const { root, calls } = await lockedRenderer(t, { nativeCredentials: true, withProfile });
    assert.equal(root.querySelector('.gate'), null);
    assert.equal(root.querySelector('form'), null);
    assert.ok(calls.includes('lock'));
    assert.equal(calls.includes('unlock'), false);
    assert.equal(calls.includes('createProfile'), false);
  });

  test(`a typed-credentials renderer started with ${shape} still shows its own form`, async (t) => {
    const { root, calls } = await lockedRenderer(t, { nativeCredentials: false, withProfile });
    assert.ok(root.querySelector('.gate form'));
    assert.equal(calls.includes('lock'), false);
  });
}
