import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILDS, buildDriver, bridgedHost, runRenderer, settle, textNodes,
} from './renderer-helpers.mjs';
import { SAVE_FAILED_WORDS, START_FAILED_WORDS } from '../../desktop/renderer/words.js';
import { SAVE_FAILED_TEXT, START_FAILED_TEXT } from '../../src/text/warnings.js';

const PIN = 'harbour lantern copper 7';
const BUILD = 'simplex-like';
const { brand } = BUILDS[BUILD];

async function lockedRenderer(t, { saveFailed }) {
  const net = BUILDS[BUILD].makeNet();
  const driver = buildDriver(net, BUILD);
  const h = await bridgedHost(t, net, driver, { bridgeName: brand.bridgeName });
  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  assert.equal((await h.api.lock()).ok, true);
  const calls = [];
  const api = Object.fromEntries(Object.entries(h.api).map(([name, fn]) => [name, name === 'onEvent' ? fn : async (arg) => {
    calls.push(name);
    const result = await fn(arg);
    return name === 'state' && saveFailed ? { ...result, value: { ...result.value, saveFailed: true } } : result;
  }]));
  const { root } = await runRenderer(t, { brand, driver: h.driver, api });
  await settle(net, h);
  return { h, root, calls };
}

test('the unlock screen shows the save-failed line only when the host says the last session ended on a failed save', async (t) => {
  const failed = await lockedRenderer(t, { saveFailed: true });
  assert.ok(textNodes(failed.root).includes(SAVE_FAILED_WORDS));
  const plain = await lockedRenderer(t, { saveFailed: false });
  assert.ok(!textNodes(plain.root).includes(SAVE_FAILED_WORDS));
});

async function rendererAfterFailedStart(t, { saveFailed }) {
  const net = BUILDS[BUILD].makeNet();
  const driver = buildDriver(net, BUILD);
  const failing = Object.freeze({
    ...driver,
    open: (context) => Object.assign(driver.open(context), { start: async () => { throw new Error('network down'); } }),
  });
  const h = await bridgedHost(t, net, failing, { bridgeName: brand.bridgeName, waitForStart: false });
  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  await h.host.idle();
  const state = async (arg) => {
    const result = await h.api.state(arg);
    return saveFailed ? { ...result, value: { ...result.value, saveFailed: true } } : result;
  };
  const { root } = await runRenderer(t, { brand, driver: h.driver, api: { ...h.api, state } });
  await settle(net, h);
  return textNodes(root);
}

test('the unlock screen and the terminal say a failed save and a failed start in the same words', () => {
  assert.equal(SAVE_FAILED_WORDS, SAVE_FAILED_TEXT);
  assert.equal(START_FAILED_WORDS, START_FAILED_TEXT);
});

test('the unlock screen shows the fixed start-failed line after a failed start, and the save-failed line instead when both hold', async (t) => {
  assert.equal(START_FAILED_WORDS, 'A network could not start. Unlock to try again.');
  const started = await rendererAfterFailedStart(t, { saveFailed: false });
  assert.ok(started.includes(START_FAILED_WORDS));
  assert.ok(!started.some((text) => text.includes('network down')));
  const both = await rendererAfterFailedStart(t, { saveFailed: true });
  assert.ok(both.includes(SAVE_FAILED_WORDS));
  assert.ok(!both.includes(START_FAILED_WORDS));
});

test('a saveFailed event makes the renderer lock', async (t) => {
  const { h, calls } = await lockedRenderer(t, { saveFailed: false });
  const before = calls.filter((c) => c === 'lock').length;
  h.emit({ type: 'saveFailed' });
  await new Promise((resolve) => { setImmediate(resolve); });
  assert.equal(calls.filter((c) => c === 'lock').length, before + 1);
});
