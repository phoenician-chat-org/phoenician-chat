import test from 'node:test';
import assert from 'node:assert/strict';
import { ENGINE_EVENT } from '../../desktop/host.js';
import {
  BUILDS, buildDriver, bridgedHost, byAction, runRenderer, settle, textNodes,
} from './renderer-helpers.mjs';
import { heldStarts } from './helpers.mjs';

const PIN = 'harbour lantern copper 7';
const BUILD = 'simplex-like';
const { brand } = BUILDS[BUILD];

async function unlockedWhileStarting(t) {
  const net = BUILDS[BUILD].makeNet();
  const held = heldStarts(buildDriver(net, BUILD), { skipped: 1 });
  t.after(() => held.release());
  const h = await bridgedHost(t, net, held.driver, { bridgeName: brand.bridgeName, waitForStart: false });
  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  await h.host.idle();
  assert.equal((await h.api.invite({ name: 'Carol' })).ok, true);
  assert.equal((await h.api.lock()).ok, true);
  const calls = [];
  const api = Object.fromEntries(Object.entries(h.api).map(([name, fn]) => [name, name === 'onEvent' ? fn : (arg) => {
    calls.push(name);
    return fn(arg);
  }]));
  const { root } = await runRenderer(t, { brand, driver: held.driver, api });
  for (let turn = 0; turn < 500 && !root.querySelector('.pin-input'); turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
  root.querySelector('.pin-input').value = PIN;
  await root.querySelector('form').dispatch('submit');
  await held.starting;
  return {
    net, h, held, root, calls,
  };
}

test('while the networks start the page says Connecting and not that there are no contacts', async (t) => {
  const { root } = await unlockedWhileStarting(t);
  const shown = textNodes(root);
  assert.ok(byAction(root, 'lock'));
  assert.ok(shown.some((text) => /^Connecting.*…$/.test(text)), shown.join(' | '));
  for (const words of ['No contacts yet.', 'No groups yet.', 'No network is switched on.']) assert.equal(shown.includes(words), false, words);
});

test('stored contacts appear when the engine is up, also when online came first', async (t) => {
  const {
    net, h, held, root,
  } = await unlockedWhileStarting(t);
  h.emit({ type: 'online', online: true });
  assert.equal(textNodes(root).includes('Carol'), false);
  held.release();
  await settle(net, h);
  assert.ok(textNodes(root).includes('Carol'));
});

test('an engine event that says the start failed makes the page lock', async (t) => {
  const { h, calls } = await unlockedWhileStarting(t);
  assert.equal(calls.includes('lock'), false);
  h.emit({ type: ENGINE_EVENT, ok: false });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(calls.filter((name) => name === 'lock').length, 1);
});
