import test from 'node:test';
import assert from 'node:assert/strict';
import { UNLOCK_PROGRESS_WORDS } from '../../desktop/renderer/words.js';
import { CREDENTIAL_WORDS } from '../../src/text/credentials.js';
import {
  BUILDS, buildDriver, bridgedHost, runRenderer, settle, textNodes,
} from './renderer-helpers.mjs';

const PIN = 'pin-123456';
const BUILD = 'simplex-like';
const { brand } = BUILDS[BUILD];

const turns = async (n = 20) => {
  for (let i = 0; i < n; i += 1) await new Promise((resolve) => { setImmediate(resolve); });
};

async function lockedRenderer(t, progress) {
  const net = BUILDS[BUILD].makeNet();
  const driver = buildDriver(net, BUILD);
  const h = await bridgedHost(t, net, driver, { bridgeName: brand.bridgeName });
  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  assert.equal((await h.api.lock()).ok, true);
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let polled;
  const firstPoll = new Promise((resolve) => { polled = resolve; });
  const api = {
    ...h.api,
    unlock: async (arg) => {
      await held;
      return h.api.unlock(arg);
    },
    unlockProgress: async () => {
      polled();
      return { ok: true, value: progress };
    },
  };
  const { root, doc } = await runRenderer(t, { brand, driver: h.driver, api });
  await settle(net, h);
  const submit = (pin) => {
    root.querySelector('.pin-input').value = pin;
    return root.querySelector('form').dispatch('submit');
  };
  return {
    root, doc, release, firstPoll, submit, step: () => settle(net, h),
  };
}

const progressModal = (doc) => doc.body.querySelector('[data-modal="unlock-progress"]');
const note = (doc, name) => doc.body.querySelector(`[data-note="${name}"]`);

test('while the unlock runs a modal shows tor\'s stage and percent, and it closes when the chat screen opens', async (t) => {
  const r = await lockedRenderer(t, { stage: 'tor', bootstrap: 45, slow: false });
  const submitted = r.submit(PIN);
  await r.firstPoll;
  await turns();
  const shown = progressModal(r.doc);
  assert.ok(shown);
  assert.equal(note(r.doc, 'unlock-stage').textContent, UNLOCK_PROGRESS_WORDS.tor(45));
  assert.equal(note(r.doc, 'unlock-bar').getAttribute('value'), '45');
  assert.equal(note(r.doc, 'unlock-bar').hasAttribute('hidden'), false);
  assert.equal(note(r.doc, 'unlock-slow').hasAttribute('hidden'), true);
  r.release();
  await submitted;
  await r.step();
  assert.equal(progressModal(r.doc), null);
  assert.equal(r.root.querySelector('.gate'), null);
});

test('the slow hint shows when the host says tor is slow', async (t) => {
  const r = await lockedRenderer(t, { stage: 'tor', bootstrap: 10, slow: true });
  const submitted = r.submit(PIN);
  await r.firstPoll;
  await turns();
  assert.equal(note(r.doc, 'unlock-slow').hasAttribute('hidden'), false);
  assert.ok(textNodes(progressModal(r.doc)).includes(UNLOCK_PROGRESS_WORDS.slow));
  r.release();
  await submitted;
});

test('the profile stage shows its words without a bar', async (t) => {
  for (const [progress, words] of [
    [{ stage: 'profile' }, UNLOCK_PROGRESS_WORDS.profile.unlock],
    [{ stage: null }, UNLOCK_PROGRESS_WORDS.profile.unlock],
  ]) {
    const r = await lockedRenderer(t, progress);
    const submitted = r.submit(PIN);
    await r.firstPoll;
    await turns();
    assert.equal(note(r.doc, 'unlock-stage').textContent, words);
    assert.equal(note(r.doc, 'unlock-bar').hasAttribute('hidden'), true);
    r.release();
    await submitted;
  }
});

test('a wrong PIN closes the modal and shows the error on the unlock form', async (t) => {
  const r = await lockedRenderer(t, { stage: 'profile' });
  const submitted = r.submit('wrong-pin-1');
  await r.firstPoll;
  await turns();
  assert.ok(progressModal(r.doc));
  r.release();
  await submitted;
  assert.equal(progressModal(r.doc), null);
  assert.ok(r.root.querySelector('.gate'));
  assert.ok(textNodes(r.root).includes(CREDENTIAL_WORDS.typed.incorrect));
});
