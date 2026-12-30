import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import {
  ENTER_MANUALLY_WORDS, ONE_TIME_CODE_WORDS, SCAN_QR_WORDS, USE_CODE_WORDS, addByIdOffWords, addNetworkContactWords, myNetworkIdWords, oneTimeLinkHintWords,
} from '../../desktop/renderer/words.js';
import { qrModules, qrSvg } from '../../desktop/renderer/qr.js';
import { MAX_SCAN_LENGTH } from '../../desktop/renderer/scan.js';
import { withCapabilities } from './helpers.mjs';
import {
  BUILDS, bridgedHost, runRenderer, settle, buttons, textNodes, withRequestView, fakeDocument,
} from './renderer-helpers.mjs';
import { STELE_MARK } from '../fixtures/marks.mjs';

const PIN = 'pin-123456';
const MARKS = { tox: STELE_MARK, simplex: 'Relays' };
const DIRECT = addNetworkContactWords('Taw');
const RELAYS = addNetworkContactWords('Relays');
const DIRECT_ID = myNetworkIdWords('Taw');
const RELAYS_ID = myNetworkIdWords('Relays');
const OLD_OPENERS = ['+ Add contact', '+ Invite a contact', 'Use a link I was given'];

function twoNets() {
  const tox = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  const simplex = createFakeDriverNetwork({
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
  });
  const both = {
    settle: async () => {
      await tox.settle();
      await simplex.settle();
    },
  };
  const drivers = () => [
    withRequestView(withCapabilities(tox.driver, { invite: false, address: false }), 'publicKey'),
    withRequestView(withCapabilities(simplex.driver, { addById: false, reactions: false }), 'requestId'),
  ];
  return { both, drivers };
}

function recording(api) {
  const calls = [];
  const wrapped = Object.fromEntries(Object.entries(api).map(([name, fn]) => [name, name === 'onEvent' ? fn : async (arg) => {
    const result = await fn(arg);
    calls.push({ name, arg, result });
    return result;
  }]));
  return { api: wrapped, calls };
}

function buttonNamed(node, label) {
  const found = node.querySelectorAll('button').find((b) => textNodes(b)[0] === label);
  assert.ok(found, `no ${label} button`);
  return found;
}

function labels(node) {
  return node.querySelectorAll('button').map((b) => textNodes(b)[0]);
}

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

async function started(t, switches = { tox: true, simplex: true }, shell = (api) => ({ shell: api, scanner: null })) {
  const nets = twoNets();
  const drivers = nets.drivers();
  const a = await bridgedHost(t, nets.both, drivers[0], { bridgeName: 'toxPhoenician', drivers, switches });
  await value(a.api.createProfile({ pin: PIN, confirm: PIN }));
  const recorded = recording(a.api);
  const { shell: api, scanner } = shell(recorded.api);
  const brand = { ...BUILDS['tox-like'].brand, drivers: drivers.map((d) => ({ id: d.id, create: () => d })), networkMarks: MARKS };
  const { root, doc } = await runRenderer(t, { brand, driver: drivers[0], api });
  const settled = () => settle(nets.both, a);
  await settled();
  return {
    a, root, doc, recorded, settled, scanner,
  };
}

async function choose(s, opener, choice) {
  const opening = buttonNamed(s.root.querySelector('.sidebar'), opener).click();
  await s.settled();
  const dialog = s.doc.body.querySelector('.modal');
  assert.ok(dialog, 'the choice dialog shows');
  assert.deepEqual(buttons(dialog), opener === RELAYS ? [ONE_TIME_CODE_WORDS, RELAYS_ID, USE_CODE_WORDS, 'Cancel'] : [DIRECT_ID, USE_CODE_WORDS, 'Cancel']);
  await buttonNamed(dialog, choice).click();
  await s.settled();
  return { opening };
}

function sameQr(dialog, text) {
  const drawn = dialog.querySelectorAll('svg').filter((svg) => svg.classList.contains('qr'));
  assert.equal(drawn.length, 1);
  const expected = qrSvg(fakeDocument().doc, qrModules(text));
  assert.equal(drawn[0].children.length, expected.children.length);
  assert.ok(dialog.querySelectorAll('.mono').some((node) => node.textContent === text));
  assert.ok(buttons(dialog).includes('Copy'));
}

test('two drivers: one "+ Add <network> Contact" button per network, in build order, each with its mark, and no old openers', async (t) => {
  const { root } = await started(t);
  const sidebar = root.querySelector('.sidebar');
  const shown = labels(sidebar);
  assert.ok(shown.indexOf(DIRECT) >= 0 && shown.indexOf(DIRECT) < shown.indexOf(RELAYS), shown.join('|'));
  for (const label of OLD_OPENERS) assert.ok(!shown.includes(label), label);
  assert.equal(buttonNamed(sidebar, DIRECT).querySelector('.network').getAttribute('aria-label'), 'Taw');
  assert.equal(buttonNamed(sidebar, RELAYS).querySelector('.network').getAttribute('aria-label'), 'Relays');
  assert.equal(sidebar.querySelector('.switched-off'), null);
});

test('two drivers: My <network> ID on the network that adds by ID shows the own ID as a QR code and text, and creates nothing', async (t) => {
  const s = await started(t);
  const { opening } = await choose(s, DIRECT, DIRECT_ID);
  const dialog = s.doc.body.querySelector('.modal');
  const { myToxId } = await value(s.a.api.overview());
  sameQr(dialog, myToxId);
  assert.ok(textNodes(dialog).includes(DIRECT_ID), 'the dialog is titled like the button');
  await buttonNamed(dialog, 'Close').click();
  await opening;
  assert.ok(!s.recorded.calls.some((c) => ['invite', 'addFriend', 'connect'].includes(c.name)));
  assert.deepEqual((await value(s.a.api.overview())).contacts, []);
});

test('two drivers: One-Time Code on the network with links asks for a name, makes a one-time link on that network and shows it as a QR code and text', async (t) => {
  const s = await started(t);
  const { opening } = await choose(s, RELAYS, ONE_TIME_CODE_WORDS);
  const form = s.doc.body.querySelector('.modal form');
  assert.equal(form.querySelector('select.network-choice'), null, 'the button chose the network');
  s.doc.body.querySelector('[data-keep="invite-name"]').value = 'Bob';
  const submitting = form.dispatch('submit');
  await s.settled();
  const invited = s.recorded.calls.find((c) => c.name === 'invite');
  assert.equal(invited.arg.transport, 'simplex');
  const dialog = s.doc.body.querySelector('.modal');
  sameQr(dialog, invited.result.value.link);
  await buttonNamed(dialog, 'Done').click();
  await submitting;
  await opening;
});

test('two drivers: Use Contact Code opens the add-by-ID form on one network and the link form on the other, each passing its network', async (t) => {
  const s = await started(t);
  const direct = await choose(s, DIRECT, USE_CODE_WORDS);
  assert.ok(s.doc.body.querySelector('[data-keep="add-address"]'), 'the add-by-ID form shows');
  assert.equal(s.doc.body.querySelector('select.network-choice'), null);
  assert.equal(s.root.querySelector('form'), null, 'the form is in the modal, not in the page');
  await buttonNamed(s.doc.body.querySelector('.modal form'), 'Cancel').click();
  await direct.opening;

  const relays = await choose(s, RELAYS, USE_CODE_WORDS);
  assert.ok(s.doc.body.querySelector('[data-keep="connect-link"]'), 'the link form shows');
  assert.equal(s.doc.body.querySelector('select.network-choice'), null);
  s.doc.body.querySelector('[data-keep="connect-link"]').value = 'not a link';
  await s.doc.body.querySelector('.modal form').dispatch('submit');
  await s.settled();
  await buttonNamed(s.doc.body.querySelector('.modal form'), 'Cancel').click();
  await relays.opening;
  assert.equal(s.recorded.calls.find((c) => c.name === 'connect').arg.transport, 'simplex');
});

test('two drivers without a native scanner: Use Contact Code goes straight to the form, with no scan button', async (t) => {
  const s = await started(t);
  for (const opener of [DIRECT, RELAYS]) {
    const { opening } = await choose(s, opener, USE_CODE_WORDS);
    const form = s.doc.body.querySelector('.modal form');
    assert.ok(form, 'the form shows');
    for (const label of [SCAN_QR_WORDS, ENTER_MANUALLY_WORDS, 'Scan a code']) assert.ok(!labels(form).includes(label), label);
    assert.equal(s.doc.body.querySelectorAll('.modal').length, 1);
    await buttonNamed(form, 'Cancel').click();
    await opening;
  }
  assert.ok(!s.recorded.calls.some((c) => c.name === 'openScanner'));
});

const withScanner = (t) => started(t, undefined, nativeScanner);

function nativeScanner(api, { early = null } = {}) {
  const scanner = { opened: 0, listeners: [], asked: [] };
  const shell = {
    ...api,
    state: async (arg) => {
      const result = await api.state(arg);
      return { ...result, value: { ...result.value, scanner: 'native' } };
    },
    openScanner: async (arg) => {
      scanner.opened += 1;
      scanner.asked.push(arg);
      return { ok: true, value: null };
    },
    onEvent: (fn) => {
      scanner.listeners.push(fn);
      const subscribed = api.onEvent(fn);
      if (early) fn(early);
      return subscribed;
    },
  };
  return { shell, scanner };
}

async function useCode(s, opener, how) {
  const opening = buttonNamed(s.root.querySelector('.sidebar'), opener).click();
  await s.settled();
  await buttonNamed(s.doc.body.querySelector('.modal'), USE_CODE_WORDS).click();
  await s.settled();
  const dialog = s.doc.body.querySelector('.modal');
  assert.ok(dialog, 'the Use Contact Code dialog shows');
  assert.deepEqual(buttons(dialog), [SCAN_QR_WORDS, ENTER_MANUALLY_WORDS, 'Cancel']);
  await buttonNamed(dialog, how).click();
  await s.settled();
  return { opening };
}

async function scan(s, text) {
  for (const fn of s.scanner.listeners) fn({ type: 'scan', text });
  await s.settled();
}

for (const [opener, field, other, method, transport] of [
  [DIRECT, 'add-address', 'connect-link', 'addFriend', 'tox'],
  [RELAYS, 'connect-link', 'add-address', 'connect', 'simplex'],
]) {
  test(`two drivers with a native scanner: Enter Manually on ${opener} opens its form without a scan`, async (t) => {
    const s = await withScanner(t);
    const { opening } = await useCode(s, opener, ENTER_MANUALLY_WORDS);
    assert.ok(s.doc.body.querySelector(`[data-keep="${field}"]`), 'the form for the chosen network shows');
    assert.equal(s.doc.body.querySelector(`[data-keep="${other}"]`), null);
    assert.equal(s.doc.body.querySelector('select.network-choice'), null);
    assert.ok(!labels(s.doc.body.querySelector('.modal form')).includes('Scan a code'));
    assert.equal(s.scanner.opened, 0);
    await buttonNamed(s.doc.body.querySelector('.modal form'), 'Cancel').click();
    await opening;
  });

  test(`two drivers with a native scanner: Scan QR on ${opener} opens the scanner, fills that network's code field and connects only on submit`, async (t) => {
    const s = await withScanner(t);
    const { opening } = await useCode(s, opener, SCAN_QR_WORDS);
    assert.equal(s.scanner.opened, 1);
    const input = s.doc.body.querySelector(`[data-keep="${field}"]`);
    assert.ok(input, 'the form for the chosen network shows');
    await scan(s, 'scanned-code');
    assert.equal(input.value, 'scanned-code');
    assert.ok(!s.recorded.calls.some((c) => ['addFriend', 'connect'].includes(c.name)), 'nothing connects before submit');
    await s.doc.body.querySelector('.modal form').dispatch('submit');
    await s.settled();
    assert.equal(s.recorded.calls.find((c) => c.name === method).arg.transport, transport);
    const stillOpen = s.doc.body.querySelector('.modal form');
    if (stillOpen) await buttonNamed(stillOpen, 'Cancel').click();
    await opening;
  });
}

test('two drivers with a native scanner: the scanner is told what the scan is for and on which network', async (t) => {
  const s = await withScanner(t);
  const { opening } = await useCode(s, DIRECT, SCAN_QR_WORDS);
  assert.deepEqual(s.scanner.asked, [{ purpose: 'add', network: 'tox' }]);
  await buttonNamed(s.doc.body.querySelector('.modal form'), 'Cancel').click();
  await opening;
  const r = await withScanner(t);
  const relays = await useCode(r, RELAYS, SCAN_QR_WORDS);
  assert.deepEqual(r.scanner.asked, [{ purpose: 'connect', network: 'simplex' }]);
  await buttonNamed(r.doc.body.querySelector('.modal form'), 'Cancel').click();
  await relays.opening;
});

const restartedWithScan = (t, early) => started(t, undefined, (api) => nativeScanner(api, { early }));

for (const [purpose, network, field, nameField, method, transport] of [
  ['add', 'tox', 'add-address', 'add-name', 'addFriend', 'tox'],
  ['connect', 'simplex', 'connect-link', 'connect-name', 'connect', 'simplex'],
]) {
  test(`a page that starts with a ${purpose} scan waiting (the screen was recreated while the scanner ran) reopens that form with the code filled`, async (t) => {
    const s = await restartedWithScan(t, { type: 'scan', text: 'scanned-code', purpose, network });
    const form = s.doc.body.querySelector('.modal form');
    assert.ok(form, 'the form shows again');
    assert.equal(s.doc.body.querySelector(`[data-keep="${field}"]`).value, 'scanned-code');
    assert.ok(!s.recorded.calls.some((c) => ['addFriend', 'connect'].includes(c.name)), 'nothing connects before submit');
    s.doc.body.querySelector(`[data-keep="${nameField}"]`).value = 'Sam';
    await form.dispatch('submit');
    await s.settled();
    assert.equal(s.recorded.calls.find((c) => c.name === method).arg.transport, transport);
  });
}

test('a scan waiting at start without a known purpose or network opens nothing', async (t) => {
  for (const early of [
    { type: 'scan', text: 'scanned-code' },
    { type: 'scan', text: 'scanned-code', purpose: 'unlock' },
    { type: 'scan', text: 'scanned-code', purpose: 'add', network: 'elsewhere' },
    { type: 'scan', text: 'A'.repeat(MAX_SCAN_LENGTH + 1), purpose: 'add', network: 'tox' },
  ]) {
    const s = await restartedWithScan(t, early);
    assert.equal(s.doc.body.querySelector('.modal form'), null, JSON.stringify(early).slice(0, 80));
  }
});

test('two drivers with a native scanner: a scan after start with a purpose but no open form still opens nothing', async (t) => {
  const s = await withScanner(t);
  for (const fn of s.scanner.listeners) fn({ type: 'scan', text: 'scanned-code', purpose: 'add', network: 'tox' });
  await s.settled();
  assert.equal(s.doc.body.querySelector('.modal form'), null);
});

test('two drivers with a native scanner: a scan over the length limit fills nothing', async (t) => {
  const s = await withScanner(t);
  const { opening } = await useCode(s, RELAYS, SCAN_QR_WORDS);
  await scan(s, 'A'.repeat(MAX_SCAN_LENGTH + 1));
  assert.equal(s.doc.body.querySelector('[data-keep="connect-link"]').value, '');
  await buttonNamed(s.doc.body.querySelector('.modal form'), 'Cancel').click();
  await opening;
});

test('two drivers with a native scanner: a scan after the form is closed sets nothing and opens no form', async (t) => {
  const s = await withScanner(t);
  const { opening } = await useCode(s, DIRECT, SCAN_QR_WORDS);
  await buttonNamed(s.doc.body.querySelector('.modal form'), 'Cancel').click();
  await opening;
  await scan(s, 'scanned-code');
  assert.equal(s.doc.body.querySelector('.modal form'), null);
  assert.ok(!s.recorded.calls.some((c) => ['addFriend', 'connect'].includes(c.name)));
});

test('two drivers with a native scanner: Cancel in the Use Contact Code dialog opens no form and no scanner', async (t) => {
  const s = await withScanner(t);
  const { opening } = await useCode(s, DIRECT, 'Cancel');
  await opening;
  assert.equal(s.doc.body.querySelector('.modal form'), null);
  assert.equal(s.scanner.opened, 0);
});

test('two drivers: the My <network> ID choice shows that network\'s address and points one-time invitations to its add button', async (t) => {
  const s = await started(t);
  const opening = buttonNamed(s.root.querySelector('.sidebar'), RELAYS).click();
  await s.settled();
  await buttonNamed(s.doc.body.querySelector('.modal'), RELAYS_ID).click();
  await s.settled();
  const dialog = s.doc.body.querySelector('.modal');
  assert.ok(textNodes(dialog).includes(RELAYS_ID), 'the dialog is titled like the button');
  assert.ok(textNodes(dialog).includes(oneTimeLinkHintWords('Relays')), textNodes(dialog).join('|'));
  const asked = s.recorded.calls.filter((c) => c.name === 'myAddress');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].arg.transport, 'simplex');
  await buttonNamed(dialog, 'Close').click();
  await opening;
});

test('two drivers: Cancel in the choice dialog opens no form', async (t) => {
  const s = await started(t);
  const { opening } = await choose(s, RELAYS, 'Cancel');
  await opening;
  assert.equal(s.doc.body.querySelector('.modal form'), null);
});

test('two drivers: a switched-off network keeps the muted line pointing to Networks in place of its button', async (t) => {
  const { root } = await started(t, { tox: false, simplex: true });
  const sidebar = root.querySelector('.sidebar');
  const shown = labels(sidebar);
  assert.ok(!shown.includes(DIRECT));
  assert.ok(shown.includes(RELAYS));
  for (const label of OLD_OPENERS) assert.ok(!shown.includes(label), label);
  const lines = sidebar.querySelectorAll('.switched-off');
  assert.equal(lines.length, 1);
  assert.deepEqual(textNodes(lines[0]), [addByIdOffWords({ label: 'Taw', ownId: BUILDS['tox-like'].brand.words.ownId })]);
});
