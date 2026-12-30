import test from 'node:test';
import assert from 'node:assert/strict';
import { resolvePolicy } from '../../src/policy/policy.js';
import {
  NEXT_START_WORDS, NOT_VERIFIED_WORDS, SETTING_WORDS, keepMessagesWords,
} from '../../desktop/renderer/words.js';
import {
  BUILDS, assertSafetyGrid, buildDriver, bridgedHost, runRenderer, settle, buttons, textNodes,
} from './renderer-helpers.mjs';

const PIN = 'pin-123456';
const BUILD = 'simplex-like';
const { brand } = BUILDS[BUILD];

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

async function unlocked(t, net, options = {}) {
  const driver = buildDriver(net, BUILD);
  const h = await bridgedHost(t, net, driver, { bridgeName: brand.bridgeName, ...options });
  await value(h.api.createProfile({ pin: PIN, confirm: PIN }));
  return h;
}

function buttonNamed(node, label) {
  const found = node.querySelectorAll('button').find((b) => b.textContent === label);
  assert.ok(found, `no ${label} button`);
  return found;
}

const policyOf = (driver, policy, userSettings = []) => ({
  policy: resolvePolicy({ drivers: [{ id: driver.id }], policy, userSettings }),
  userSettings,
});

async function befriended(t, prominent) {
  const net = BUILDS[BUILD].makeNet();
  const options = policyOf(net.driver, { verificationProminent: prominent });
  const a = await unlocked(t, net, options);
  const b = await unlocked(t, net, options);
  const { root, doc } = await runRenderer(t, { brand, driver: a.driver, api: a.api });
  const { link } = await value(a.api.invite({ name: 'Bob' }));
  await value(b.api.connect({ link, name: 'Alice' }));
  await settle(net, a, b);
  await root.querySelector('.contact-item').click();
  await settle(net, a, b);
  return {
    net, a, b, root, doc,
  };
}

async function safetyDialogShowsTheNumber(a, root, doc, net, b) {
  buttonNamed(root.querySelector('.conv-head'), 'Safety number').click();
  await settle(net, a, b);
  const dialog = doc.body.querySelector('.modal');
  assert.ok(dialog, 'one tap opens the safety number');
  const contactId = (await value(a.api.overview())).contacts[0].id;
  const { digits } = await value(a.api.safetyNumber({ contactId }));
  assertSafetyGrid(dialog.querySelector('.safety-digits'), digits);
  assert.match(dialog.textContent, /If they are exactly the same, no one has replaced the keys between you\./);
  assert.doesNotMatch(dialog.textContent, /nobody is in between/);
  return dialog;
}

function assertNoSafetyPanel(root) {
  assert.equal(root.querySelector('.safety-panel'), null);
  assert.equal(root.querySelector('.safety-digits'), null, 'no safety number on the contact screen');
}

test('verificationProminent: an unchecked contact is marked in the row and the head, the safety number is one tap away, and no panel takes the screen', async (t) => {
  const { net, a, b, root, doc } = await befriended(t, true);
  assert.ok(textNodes(root.querySelector('.contact-item')).includes(NOT_VERIFIED_WORDS), 'the row is marked');
  assert.ok(textNodes(root.querySelector('.conv-head')).includes(NOT_VERIFIED_WORDS), 'the head is marked');
  assertNoSafetyPanel(root);

  const dialog = await safetyDialogShowsTheNumber(a, root, doc, net, b);
  await buttonNamed(dialog, 'They match - mark verified').click();
  await settle(net, a, b);
  assert.equal((await value(a.api.overview())).contacts[0].verified, true);
  assert.ok(!textNodes(root.querySelector('.contact-item')).includes(NOT_VERIFIED_WORDS), 'a verified row is not marked');
  assert.ok(!textNodes(root.querySelector('.conv-head')).includes(NOT_VERIFIED_WORDS), 'a verified head is not marked');
  assert.ok(root.querySelector('.contact-item .verified-check'), 'a verified contact keeps the check');
  assertNoSafetyPanel(root);
});

test('verificationProminent false: the safety number stays behind its button, no contact is marked and no panel shows', async (t) => {
  const { net, a, b, root, doc } = await befriended(t, false);
  assert.ok(root.querySelector('.composer textarea'), 'the contact screen is open');
  assertNoSafetyPanel(root);
  assert.ok(!textNodes(root).includes(NOT_VERIFIED_WORDS));
  const dialog = await safetyDialogShowsTheNumber(a, root, doc, net, b);
  await buttonNamed(dialog, 'They match - mark verified').click();
  await settle(net, a, b);
  assertNoSafetyPanel(root);
});

test('no Settings button when the brand lets the user change nothing', async (t) => {
  const net = BUILDS[BUILD].makeNet();
  const a = await unlocked(t, net);
  const { root } = await runRenderer(t, { brand, driver: a.driver, api: a.api });
  await settle(net, a);
  assert.ok(!buttons(root).includes('Settings'));
});

test('the empty conversation names the brand\'s default keep time', async (t) => {
  const net = BUILDS[BUILD].makeNet();
  const a = await unlocked(t, net, policyOf(net.driver, { retentionDefault: '1w' }));
  const { root } = await runRenderer(t, { brand, driver: a.driver, api: a.api });
  await settle(net, a);
  const pane = textNodes(root.querySelector('.conversation .empty')).join('\n');
  assert.ok(pane.includes(keepMessagesWords('1w')), pane);
  assert.ok(!pane.includes(keepMessagesWords('1d')), pane);
});

test('the Settings screen shows exactly the brand\'s user settings and saves the choice only on Save', async (t) => {
  const net = BUILDS[BUILD].makeNet();
  const userSettings = ['retentionDefault', 'verificationProminent'];
  const a = await unlocked(t, net, policyOf(net.driver, { retentionDefault: '1h' }, userSettings));
  const { root, doc } = await runRenderer(t, { brand, driver: a.driver, api: a.api });
  await settle(net, a);

  buttonNamed(root, 'Settings').click();
  await settle(net, a);
  let dialog = doc.body.querySelector('.modal');
  const rows = dialog.querySelectorAll('.setting-row');
  assert.deepEqual(rows.map((r) => textNodes(r)[0]), userSettings.map((key) => SETTING_WORDS[key].label));
  assert.ok(textNodes(dialog).includes(NEXT_START_WORDS));
  const [retention, safety] = dialog.querySelectorAll('select.setting-choice');
  assert.equal(retention.value, '1h');
  assert.deepEqual(textNodes(retention), ['Disappearing', 'Keep 1 hour', 'Keep 1 day', 'Keep 1 week', 'Keep until cleared']);
  retention.value = 'forever';
  await buttonNamed(dialog, 'Cancel').click();
  await settle(net, a);
  assert.equal((await value(a.api.settings())).settings[0].value, '1h', 'Cancel saves nothing');

  buttonNamed(root, 'Settings').click();
  await settle(net, a);
  dialog = doc.body.querySelector('.modal');
  const [again, safetyAgain] = dialog.querySelectorAll('select.setting-choice');
  assert.equal(safety.value, 'true');
  again.value = 'forever';
  safetyAgain.value = 'false';
  await buttonNamed(dialog, 'Save').click();
  await settle(net, a);
  assert.ok(textNodes(doc.body.querySelector('.modal')).includes(NEXT_START_WORDS));
  await buttonNamed(doc.body.querySelector('.modal'), 'OK').click();
  assert.deepEqual((await value(a.api.settings())).settings.map(({ key, value: v }) => [key, v]), [
    ['retentionDefault', 'forever'], ['verificationProminent', false],
  ]);
});
