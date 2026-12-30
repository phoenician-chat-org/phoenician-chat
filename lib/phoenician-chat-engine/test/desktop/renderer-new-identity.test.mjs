import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePolicy } from '../../src/policy/policy.js';
import { CREDENTIAL_WORDS } from '../../src/text/credentials.js';
import {
  BUILDS, buildDriver, bridgedHost, runRenderer, settle, textNodes,
} from './renderer-helpers.mjs';

const PIN = 'pin-123456';
const BUILD = 'simplex-like';
const { brand } = BUILDS[BUILD];

async function unlockedRenderer(t, { answers = {}, ...options } = {}) {
  const net = BUILDS[BUILD].makeNet();
  const driver = buildDriver(net, BUILD);
  const h = await bridgedHost(t, net, driver, { bridgeName: brand.bridgeName, ...options });
  const created = await h.api.createProfile({ pin: PIN, confirm: PIN });
  assert.equal(created.ok, true, created.error);
  const calls = [];
  const api = Object.fromEntries(Object.entries(h.api).map(([name, fn]) => [name, name === 'onEvent' ? fn : async (arg) => {
    calls.push(name);
    return name in answers ? answers[name] : fn(arg);
  }]));
  api.openNewIdentity = async () => {
    calls.push('openNewIdentity');
    return { ok: true, value: true };
  };
  const { root, doc } = await runRenderer(t, { brand, driver: h.driver, api });
  await settle(net, h);
  const step = () => settle(net, h);
  return {
    h, root, doc, calls, step,
  };
}

const modalButton = (doc, kind) => doc.body.querySelector(`.modal button.${kind}`);
const modalCancel = (doc) => doc.body.querySelector('.modal button.ghost');
const newIdentityButton = (root) => root.querySelector('button.danger[data-action="new-identity"]');

test('New Identity: confirm, then the PIN, deletes the profile once and shows the create screen', async (t) => {
  const { h, root, doc, calls, step } = await unlockedRenderer(t);
  newIdentityButton(root).click();
  await step();
  modalButton(doc, 'danger').click();
  await step();
  doc.body.querySelector('.modal input').value = PIN;
  modalButton(doc, 'danger').click();
  await step();
  assert.equal(calls.filter((name) => name === 'newIdentity').length, 1);
  assert.equal(root.querySelectorAll('.gate input').length, 2);
  const state = await h.api.state();
  assert.equal(state.value.hasProfiles, false);
  assert.equal(state.value.unlocked, false);
});

test('a create the host answers false to keeps the create form and does not enter', async (t) => {
  const { root, doc, calls, step } = await unlockedRenderer(t, { answers: { createProfile: { ok: true, value: false } } });
  newIdentityButton(root).click();
  await step();
  modalButton(doc, 'danger').click();
  await step();
  doc.body.querySelector('.modal input').value = PIN;
  modalButton(doc, 'danger').click();
  await step();
  calls.length = 0;
  const pins = root.querySelectorAll('.pin-input');
  pins[0].value = 'taken-pin-1';
  pins[1].value = 'taken-pin-1';
  await root.querySelector('form').dispatch('submit');
  assert.deepEqual(calls.filter((c) => c !== 'unlockProgress'), ['createProfile']);
  await step();
  assert.equal(root.querySelectorAll('.gate input').length, 2);
});

test('New Identity: cancelling the confirm or the PIN step deletes nothing', async (t) => {
  const { h, root, doc, calls, step } = await unlockedRenderer(t);
  newIdentityButton(root).click();
  await step();
  modalCancel(doc).click();
  await step();
  newIdentityButton(root).click();
  await step();
  modalButton(doc, 'danger').click();
  await step();
  doc.body.querySelector('.modal input').value = PIN;
  modalCancel(doc).click();
  await step();
  assert.equal(calls.includes('newIdentity'), false);
  assert.equal((await h.api.state()).value.unlocked, true);
});

test('New Identity: a wrong PIN keeps the profile and asks again', async (t) => {
  const { h, root, doc, calls, step } = await unlockedRenderer(t);
  newIdentityButton(root).click();
  await step();
  modalButton(doc, 'danger').click();
  await step();
  doc.body.querySelector('.modal input').value = 'not-the-pin-1';
  modalButton(doc, 'danger').click();
  await step();
  assert.equal(calls.filter((name) => name === 'newIdentity').length, 1);
  assert.ok(doc.body.querySelector('.modal input'), 'the PIN step is shown again');
  assert.equal((await h.api.state()).value.unlocked, true);
});

test('New Identity with native credentials opens the native PIN step and sends no PIN from the page', async (t) => {
  const { root, doc, calls, step } = await unlockedRenderer(t, { nativeCredentials: true });
  newIdentityButton(root).click();
  await step();
  modalButton(doc, 'danger').click();
  await step();
  assert.deepEqual(calls.filter((name) => name === 'openNewIdentity' || name === 'newIdentity'), ['openNewIdentity']);
  assert.equal(doc.body.querySelector('.modal input'), null);
});

for (const [nativeCredentials, words] of [[false, CREDENTIAL_WORDS.typed], [true, CREDENTIAL_WORDS.native]]) {
  test(`New Identity's confirm names the ${nativeCredentials ? 'native' : 'typed'} credentials`, async (t) => {
    const { doc, root, calls, step } = await unlockedRenderer(t, { nativeCredentials });
    newIdentityButton(root).click();
    await step();
    const confirm = textNodes(doc.body.querySelector('.modal')).join('\n');
    assert.ok(confirm.includes(` ${words.plural}.`), confirm);
    modalCancel(doc).click();
    await step();
    assert.ok(!calls.includes('newIdentity'));
  });
}

test('a desktop gate asks for a passphrase, in the field and on a wrong entry', async (t) => {
  const net = BUILDS[BUILD].makeNet();
  const h = await bridgedHost(t, net, buildDriver(net, BUILD), { bridgeName: brand.bridgeName });
  const creating = await runRenderer(t, { brand, driver: h.driver, api: h.api });
  await settle(net, h);
  assert.deepEqual(creating.root.querySelectorAll('.gate input').map((i) => i.getAttribute('placeholder')), [CREDENTIAL_WORDS.typed.field, CREDENTIAL_WORDS.typed.confirm]);

  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  await h.api.lock();
  const unlocking = await runRenderer(t, { brand, driver: h.driver, api: h.api });
  await settle(net, h);
  const field = unlocking.root.querySelector('.gate input');
  assert.equal(field.getAttribute('placeholder'), CREDENTIAL_WORDS.typed.field);
  field.value = 'wrong-pin-1';
  await unlocking.root.querySelector('form').dispatch('submit');
  await settle(net, h);
  assert.ok(textNodes(unlocking.root).includes(CREDENTIAL_WORDS.typed.incorrect));
});

test('Clear Messages still clears every kept message after its confirm', async (t) => {
  const { root, doc, calls, step } = await unlockedRenderer(t);
  root.querySelector('button.danger[data-action="clear-messages"]').click();
  await step();
  modalButton(doc, 'danger').click();
  await step();
  assert.equal(calls.filter((name) => name === 'clearAllHistory').length, 1);
});

test('the legal notice opens from Settings, and the top bar has no About', async (t) => {
  const net = BUILDS[BUILD].makeNet();
  const userSettings = ['retentionDefault'];
  const options = { policy: resolvePolicy({ drivers: [{ id: net.driver.id }], policy: {}, userSettings }), userSettings };
  const { root, doc, step } = await unlockedRenderer(t, options);
  assert.equal(root.querySelector('[data-action="about"]'), null);
  root.querySelector('button[data-action="settings"]').click();
  await step();
  assert.ok(doc.body.querySelector('.modal [data-action="about"]'));
});
