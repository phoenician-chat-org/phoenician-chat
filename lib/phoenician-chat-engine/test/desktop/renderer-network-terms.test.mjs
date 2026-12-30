import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { NETWORK_TERMS } from '../../src/text/networkTerms.js';
import { tempDir } from '../helpers.mjs';
import {
  BUILDS, bridgedHost, buildDriver, byAction, runRenderer, settle, submitCreate,
} from './renderer-helpers.mjs';

const PIN = 'pin-123456';
const SIMPLEX_TERMS = NETWORK_TERMS.simplex.address;

function twoNets() {
  const tox = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  const simplex = createFakeDriverNetwork({
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
  });
  const both = { settle: async () => { await tox.settle(); await simplex.settle(); } };
  return { both, drivers: [tox.driver, simplex.driver] };
}

const brandOf = (drivers) => ({
  ...BUILDS['tox-like'].brand,
  drivers: drivers.map((d) => ({ id: d.id, create: () => d })),
  networkMarks: Object.fromEntries(Object.entries({ tox: 'Taw', simplex: 'Relays' }).filter(([id]) => drivers.some((d) => d.id === id))),
});

function noteOf(node, id) {
  return node.querySelectorAll('[data-note="network-terms"]').find((n) => n.getAttribute('data-id') === id) ?? null;
}

const shown = (note) => note !== null && note.hidden !== true;
const top = (doc) => doc.body.querySelectorAll('.modal').at(-1);

async function opensOutsideTheWindow(doc, note, step) {
  const link = byAction(note, 'network-terms', 'simplex');
  assert.equal(link.tagName.toLowerCase(), 'button', 'a button, not an anchor the window could follow');
  assert.equal(link.getAttribute('href'), null);
  link.click();
  await step();
  const dialog = top(doc);
  assert.equal(dialog.querySelector('.selectable').textContent, SIMPLEX_TERMS);
  assert.ok(byAction(dialog, 'copy'), 'the address is there to copy and open in a browser');
  assert.equal(dialog.querySelectorAll('a').length, 0);
  assert.equal(dialog.querySelectorAll('iframe').length, 0);
}

test('two drivers, creating: the notice shows while SimpleX is picked, follows its switch, and its link opens outside the window', async (t) => {
  const nets = twoNets();
  const dataDir = await tempDir();
  const a = await bridgedHost(t, nets.both, nets.drivers[0], {
    bridgeName: 'toxPhoenician', drivers: nets.drivers, dataDir, switches: { tox: true, simplex: true },
  });
  const { root, doc } = await runRenderer(t, { brand: brandOf(nets.drivers), driver: nets.drivers[0], api: a.api });
  const step = () => settle(nets.both, a);
  await step();

  const gate = root.querySelector('.gate');
  assert.ok(shown(noteOf(gate, 'simplex')), 'shown on the create screen');
  assert.equal(noteOf(gate, 'tox'), null, 'a network without conditions shows none');
  await opensOutsideTheWindow(doc, noteOf(gate, 'simplex'), step);
  doc.body.querySelectorAll('.modal').at(-1).querySelectorAll('button').find((b) => b.textContent === 'Close').click();
  await step();

  const choosing = byAction(gate, 'networks').click();
  await step();
  const dialog = top(doc);
  const box = byAction(dialog, 'network-switch', 'simplex');
  assert.ok(shown(noteOf(dialog, 'simplex')));
  box.checked = false;
  await box.dispatch('change');
  assert.ok(!shown(noteOf(dialog, 'simplex')), 'switched off, no notice');
  dialog.querySelectorAll('button').find((b) => b.textContent === 'Save').click();
  await choosing;
  assert.ok(!shown(noteOf(gate, 'simplex')), 'the create screen follows the choice');

  const again = byAction(gate, 'networks').click();
  await step();
  const reopened = top(doc);
  const turnedOn = byAction(reopened, 'network-switch', 'simplex');
  assert.ok(!shown(noteOf(reopened, 'simplex')));
  turnedOn.checked = true;
  await turnedOn.dispatch('change');
  assert.ok(shown(noteOf(reopened, 'simplex')), 'turned on, the notice shows');
  reopened.querySelectorAll('button').find((b) => b.textContent === 'Save').click();
  await again;
  assert.ok(shown(noteOf(gate, 'simplex')));
});

test('two drivers, unlocked: the Networks screen shows the notice when the SimpleX switch is turned on', async (t) => {
  const nets = twoNets();
  const dataDir = await tempDir();
  const a = await bridgedHost(t, nets.both, nets.drivers[0], {
    bridgeName: 'toxPhoenician', drivers: nets.drivers, dataDir, switches: { tox: true, simplex: false },
  });
  await a.api.createProfile({ pin: PIN, confirm: PIN });
  const { root, doc } = await runRenderer(t, { brand: brandOf(nets.drivers), driver: nets.drivers[0], api: a.api });
  const step = () => settle(nets.both, a);
  await step();

  const opening = byAction(root, 'networks').click();
  await step();
  const dialog = top(doc);
  assert.ok(!shown(noteOf(dialog, 'simplex')), 'off, no notice');
  const box = byAction(dialog, 'network-switch', 'simplex');
  box.checked = true;
  await box.dispatch('change');
  const note = noteOf(dialog, 'simplex');
  assert.ok(shown(note), 'turned on, the notice shows');
  await opensOutsideTheWindow(doc, note, step);
  top(doc).querySelectorAll('button').find((b) => b.textContent === 'Close').click();
  await step();
  dialog.querySelectorAll('button').find((b) => b.textContent === 'Cancel').click();
  await opening;
});

test('one SimpleX driver: the create screen shows the notice without a network choice', async (t) => {
  const net = BUILDS['simplex-like'].makeNet();
  const driver = buildDriver(net, 'simplex-like');
  const a = await bridgedHost(t, net, driver, { bridgeName: 'toxPhoenician' });
  const { root } = await runRenderer(t, { brand: brandOf([driver]), driver, api: a.api });
  await settle(net, a);
  const gate = root.querySelector('.gate');
  assert.equal(byAction(gate, 'networks'), null);
  assert.ok(shown(noteOf(gate, 'simplex')));
  const pins = root.querySelectorAll('.pin-input');
  pins[0].value = PIN;
  pins[1].value = PIN;
  await submitCreate(root.querySelector('form'));
  await settle(net, a);
});

test('one network without conditions: no notice on the create screen', async (t) => {
  const net = BUILDS['tox-like'].makeNet();
  const driver = buildDriver(net, 'tox-like');
  const a = await bridgedHost(t, net, driver, { bridgeName: 'toxPhoenician' });
  const { root } = await runRenderer(t, { brand: brandOf([driver]), driver, api: a.api });
  await settle(net, a);
  assert.equal(root.querySelectorAll('[data-note="network-terms"]').length, 0);
});
