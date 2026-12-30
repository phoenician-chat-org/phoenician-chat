import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILDS, actions, buildDriver, bridgedHost, byAction, runRenderer, settle, textNodes,
} from './renderer-helpers.mjs';
import { CREDENTIAL_CHANGE_NOTE, credentialWords } from '../../src/text/credentials.js';

const NORMAL = 'harbour lantern copper 7';
const DURESS = 'orchard falcon marble 3';
const NEXT = 'meadow kettle signal 9';
const BUILD = 'simplex-like';
const { brand } = BUILDS[BUILD];

async function renderer(t, { create = true, changeGate = null, ...options } = {}) {
  const net = BUILDS[BUILD].makeNet();
  const driver = buildDriver(net, BUILD);
  const h = await bridgedHost(t, net, driver, { bridgeName: brand.bridgeName, ...options });
  if (create) assert.equal((await h.api.createProfile({ pin: NORMAL, confirm: NORMAL })).ok, true);
  const calls = [];
  const api = Object.fromEntries(Object.entries(h.api).map(([name, fn]) => [name, name === 'onEvent' ? fn : async (arg) => {
    calls.push(name);
    if (name === 'changeCredentials' && changeGate) await changeGate(arg);
    return fn(arg);
  }]));
  const { root, doc } = await runRenderer(t, { brand, driver: h.driver, api });
  const step = () => settle(net, h);
  await step();
  const contacts = async () => (await h.api.overview()).value.contacts.length;
  const addContact = async () => assert.equal((await h.api.invite({ name: 'Bob' })).ok, true);
  const opensWith = async (pin) => {
    await h.api.lock();
    const opened = (await h.api.unlock({ pin })).value;
    return opened;
  };
  return {
    h, root, doc, calls, step, contacts, addContact, opensWith,
  };
}

const dialog = (doc) => doc.body.querySelector('.modal');
const field = (doc, action) => dialog(doc).querySelector(`input[data-action="${action}"]`);
const press = async (r, action) => {
  byAction(dialog(r.doc), action).click();
  await r.step();
};

async function openDuressFromChange(r) {
  byAction(r.root.querySelector('header'), 'change-passphrase').click();
  await r.step();
  await press(r, 'duress');
}

test('Change Passphrase has a Wipe Passphrase section with the notice above its settings button', async (t) => {
  const r = await renderer(t);
  byAction(r.root.querySelector('header'), 'change-passphrase').click();
  await r.step();
  const section = dialog(r.doc).querySelector('.duress-section');
  assert.ok(section);
  assert.ok(textNodes(section).includes(credentialWords('typed').duressNotice));
  assert.ok(byAction(section, 'duress'));
});

async function saveDuress(r, mode, { current = NORMAL, duress = DURESS, confirm = duress } = {}) {
  if (mode === 'remove') {
    byAction(dialog(r.doc), 'duress-mode', 'set').checked = false;
    byAction(dialog(r.doc), 'duress-mode', 'remove').checked = true;
    await byAction(dialog(r.doc), 'duress-mode', 'remove').dispatch('change');
  } else {
    field(r.doc, 'pin-duress').value = duress;
    field(r.doc, 'pin-duress-confirm').value = confirm;
  }
  await press(r, 'save');
  if (mode === 'remove') await press(r, 'confirm');
  field(r.doc, 'pin-current').value = current;
  await press(r, 'confirm-current');
}

test('the Wipe Passphrase screen asks for the new one first, then for the current passphrase on a screen of its own', async (t) => {
  const r = await renderer(t);
  const words = credentialWords('typed');
  await openDuressFromChange(r);
  assert.equal(field(r.doc, 'pin-current'), null);
  field(r.doc, 'pin-duress').value = DURESS;
  field(r.doc, 'pin-duress-confirm').value = DURESS;
  await press(r, 'save');
  assert.ok(textNodes(dialog(r.doc)).includes(words.confirmCurrentTitle));
  assert.equal(textNodes(dialog(r.doc)).includes(words.duressRemoveNote), false);
  assert.equal(field(r.doc, 'pin-duress'), null);
  assert.ok(field(r.doc, 'pin-current'));
  assert.equal(r.calls.includes('changeCredentials'), false);
});

test('a wrong current passphrase keeps the confirm screen with an error; Back returns to the new Wipe Passphrase', async (t) => {
  const r = await renderer(t);
  await openDuressFromChange(r);
  await saveDuress(r, 'set', { current: 'not the passphrase 1' });
  assert.ok(dialog(r.doc).querySelector('.alert.error'));
  assert.ok(field(r.doc, 'pin-current'));
  field(r.doc, 'pin-current').value = NORMAL;
  await press(r, 'confirm-current');
  await press(r, 'confirm');
  assert.equal(dialog(r.doc), null);
  assert.equal(await r.opensWith(DURESS), true);

  const again = await renderer(t);
  await openDuressFromChange(again);
  field(again.doc, 'pin-duress').value = DURESS;
  field(again.doc, 'pin-duress-confirm').value = DURESS;
  await press(again, 'save');
  await press(again, 'back');
  assert.ok(field(again.doc, 'pin-duress'));
  assert.equal(field(again.doc, 'pin-current'), null);
  assert.equal(again.calls.includes('changeCredentials'), false);
});

test('the typed build shows Change Passphrase in the top bar and the native build shows Change PINs instead', async (t) => {
  const typed = await renderer(t);
  const typedBar = actions(typed.root.querySelector('header'));
  assert.ok(typedBar.includes('change-passphrase'));
  assert.ok(!typedBar.includes('change-pins'));
  const native = await renderer(t, { nativeCredentials: true });
  const nativeBar = actions(native.root.querySelector('header'));
  assert.ok(nativeBar.includes('change-pins'));
  assert.ok(!nativeBar.includes('change-passphrase'));
});

async function openNormalFromChange(r) {
  byAction(r.root.querySelector('header'), 'change-passphrase').click();
  await r.step();
  await press(r, 'normal');
}

test('Change Passphrase is a hub: a Normal Passphrase section and a Wipe Passphrase section, no fields', async (t) => {
  const r = await renderer(t);
  const words = credentialWords('typed');
  byAction(r.root.querySelector('header'), 'change-passphrase').click();
  await r.step();
  const normal = dialog(r.doc).querySelector('.normal-section');
  assert.ok(textNodes(normal).includes(words.normalHeading));
  assert.ok(byAction(normal, 'normal'));
  assert.ok(dialog(r.doc).querySelector('.duress-section'));
  assert.equal(dialog(r.doc).querySelector('input'), null);
});

test('Change Normal Passphrase asks for the new one first, then for the current passphrase on a screen of its own', async (t) => {
  const r = await renderer(t);
  const words = credentialWords('typed');
  await openNormalFromChange(r);
  assert.equal(field(r.doc, 'pin-current'), null);
  field(r.doc, 'pin-new').value = NEXT;
  field(r.doc, 'pin-confirm').value = NEXT;
  await press(r, 'save');
  assert.ok(textNodes(dialog(r.doc)).includes(words.confirmCurrentTitle));
  assert.equal(field(r.doc, 'pin-new'), null);
  assert.equal(r.calls.includes('changeCredentials'), false);
  await press(r, 'back');
  assert.ok(field(r.doc, 'pin-new'));
});

test('Change Passphrase saves the new passphrase, which then opens the same profile', async (t) => {
  const r = await renderer(t);
  await r.addContact();
  await openNormalFromChange(r);
  field(r.doc, 'pin-new').value = NEXT;
  field(r.doc, 'pin-confirm').value = NEXT;
  await press(r, 'save');
  field(r.doc, 'pin-current').value = NORMAL;
  await press(r, 'confirm-current');
  assert.deepEqual(r.calls.filter((name) => name === 'changeCredentials'), ['changeCredentials']);
  await press(r, 'confirm');
  assert.equal(dialog(r.doc), null);
  assert.equal(await r.opensWith(NORMAL), false);
  assert.equal((await r.h.api.unlock({ pin: NEXT })).value, true);
  assert.equal(await r.contacts(), 1);
});

test('Change Passphrase with a wrong current passphrase changes nothing and keeps the confirm screen open with an error', async (t) => {
  const r = await renderer(t);
  await openNormalFromChange(r);
  field(r.doc, 'pin-new').value = NEXT;
  field(r.doc, 'pin-confirm').value = NEXT;
  await press(r, 'save');
  field(r.doc, 'pin-current').value = 'not the passphrase 1';
  await press(r, 'confirm-current');
  assert.ok(dialog(r.doc).querySelector('.alert.error'));
  assert.equal(field(r.doc, 'pin-current').value, '');
  assert.equal(await r.opensWith(NEXT), false);
  assert.equal((await r.h.api.unlock({ pin: NORMAL })).value, true);
});

test('the Duress passphrase button leads to the duress screen, whose Set makes a passphrase that opens the duress branch', async (t) => {
  const r = await renderer(t);
  await r.addContact();
  await openDuressFromChange(r);
  assert.ok(field(r.doc, 'pin-duress'));
  assert.equal(field(r.doc, 'pin-new'), null);
  await saveDuress(r, 'set');
  await press(r, 'confirm');
  assert.equal(dialog(r.doc), null);
  assert.equal(await r.opensWith(DURESS), true);
  assert.equal(await r.contacts(), 0);
});

test('the duress screen\'s Remove asks first, then stops the duress passphrase opening anything', async (t) => {
  const r = await renderer(t);
  await r.addContact();
  await openDuressFromChange(r);
  await saveDuress(r, 'set');
  await press(r, 'confirm');
  await openDuressFromChange(r);
  await saveDuress(r, 'remove');
  await press(r, 'confirm');
  assert.equal(await r.opensWith(DURESS), false);
  assert.equal((await r.h.api.unlock({ pin: NORMAL })).value, true);
  assert.equal(await r.contacts(), 1);
});

test('the duress screen\'s Remove, cancelled at the question, sends nothing', async (t) => {
  const r = await renderer(t);
  await openDuressFromChange(r);
  byAction(dialog(r.doc), 'duress-mode', 'set').checked = false;
  byAction(dialog(r.doc), 'duress-mode', 'remove').checked = true;
  await byAction(dialog(r.doc), 'duress-mode', 'remove').dispatch('change');
  await press(r, 'save');
  await press(r, 'cancel');
  assert.ok(byAction(dialog(r.doc), 'duress-mode', 'remove'), 'the duress screen is shown again');
  assert.equal(r.calls.includes('changeCredentials'), false);
});

test('the duress screen looks the same whether or not a duress passphrase is set', async (t) => {
  const r = await renderer(t);
  const shown = () => ({ text: textNodes(dialog(r.doc)), controls: actions(dialog(r.doc)) });
  await openDuressFromChange(r);
  const without = shown();
  await saveDuress(r, 'set');
  await press(r, 'confirm');
  await openDuressFromChange(r);
  assert.deepEqual(shown(), without);
});

test('a refused duress passphrase keeps the duress screen open with the host\'s message', async (t) => {
  const r = await renderer(t);
  await openDuressFromChange(r);
  await saveDuress(r, 'set', { duress: DURESS, confirm: `${DURESS}x` });
  assert.ok(dialog(r.doc).querySelector('.alert.error'));
  assert.ok(field(r.doc, 'pin-duress'));
  assert.equal(await r.opensWith(DURESS), false);
});

async function createFromGate(r) {
  const pins = r.root.querySelectorAll('.gate .pin-input');
  pins[0].value = NORMAL;
  pins[1].value = NORMAL;
  r.root.querySelector('form').dispatch('submit');
  await r.step();
}

test('after create the duress question shows; No enters the app', async (t) => {
  const r = await renderer(t, { create: false });
  await createFromGate(r);
  assert.ok(byAction(dialog(r.doc), 'duress-yes'));
  assert.ok(textNodes(dialog(r.doc)).includes(credentialWords('typed').duressNotice));
  assert.equal(r.root.querySelector('header'), null);
  await press(r, 'duress-no');
  assert.equal(dialog(r.doc), null);
  assert.ok(byAction(r.root.querySelector('header'), 'lock'));
  assert.equal(r.calls.includes('changeCredentials'), false);
});

test('after create Yes opens the duress screen; a set duress passphrase then opens the duress branch and the app is entered', async (t) => {
  const r = await renderer(t, { create: false });
  await createFromGate(r);
  await press(r, 'duress-yes');
  assert.ok(field(r.doc, 'pin-duress'));
  assert.equal(textNodes(dialog(r.doc)).includes(credentialWords('typed').duressNotice), false);
  await saveDuress(r, 'set');
  await press(r, 'confirm');
  assert.ok(byAction(r.root.querySelector('header'), 'lock'));
  await r.addContact();
  assert.equal(await r.opensWith(DURESS), true);
  assert.equal(await r.contacts(), 0);
});

test('after create Yes then Cancel on the duress screen enters the app with no duress passphrase', async (t) => {
  const r = await renderer(t, { create: false });
  await createFromGate(r);
  await press(r, 'duress-yes');
  await press(r, 'cancel');
  assert.equal(dialog(r.doc), null);
  assert.ok(byAction(r.root.querySelector('header'), 'lock'));
  assert.equal(r.calls.includes('changeCredentials'), false);
});

test('a native create asks no duress question from the page', async (t) => {
  const r = await renderer(t, { nativeCredentials: true });
  assert.ok(byAction(r.root.querySelector('header'), 'lock'));
  assert.equal(r.doc.body.querySelector('[data-action="duress-yes"]'), null);
  const blank = await renderer(t, { create: false, nativeCredentials: true });
  assert.equal(blank.root.querySelector('form'), null);
  assert.equal(blank.doc.body.querySelector('[data-action="duress-yes"]'), null);
  assert.equal(blank.calls.includes('createProfile'), false);
});

function gate() {
  let open;
  const opened = new Promise((resolve) => { open = resolve; });
  return { wait: () => opened, open };
}

const blocking = (doc) => doc.body.querySelector('[data-modal="blocking-progress"]');

test('while the passphrases change a spinner with plain words covers the app, which is inert until the change ends', async (t) => {
  const held = gate();
  const r = await renderer(t, { changeGate: held.wait });
  const words = credentialWords('typed');
  await openDuressFromChange(r);
  const saving = saveDuress(r, 'set');
  await r.step();
  const shown = blocking(r.doc);
  assert.ok(shown, 'the spinner shows');
  assert.ok(textNodes(shown).includes(words.changing));
  assert.ok(textNodes(shown).includes(CREDENTIAL_CHANGE_NOTE));
  assert.ok(shown.querySelector('.unlock-spinner'));
  assert.equal(r.root.getAttribute('inert'), '');
  held.open();
  await saving;
  await r.step();
  assert.equal(blocking(r.doc), null);
  assert.equal(r.root.getAttribute('inert'), null);
});

test('a change that fails takes the spinner down and gives the app back', async (t) => {
  const r = await renderer(t, { changeGate: async () => { throw new Error('disk full'); } });
  await openDuressFromChange(r);
  await saveDuress(r, 'set');
  await r.step();
  assert.equal(blocking(r.doc), null);
  assert.equal(r.root.getAttribute('inert'), null);
  assert.ok(dialog(r.doc).querySelector('.alert.error'));
});
