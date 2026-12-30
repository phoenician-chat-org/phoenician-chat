import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { readDriverSwitches } from '../../src/session/switches.js';
import {
  CHANGE_LATER_WORDS, DELIVERY_WORDS, ONE_TIME_CODE_WORDS, NEXT_UNLOCK_WORDS, SWITCH_STATE_WORDS, addByIdOffWords, addNetworkContactWords,
} from '../../desktop/renderer/words.js';
import { SVG_NS } from '../../desktop/marks.js';
import { tempDir } from '../helpers.mjs';
import { withCapabilities } from './helpers.mjs';
import {
  BUILDS, bridgedHost, runRenderer, settle, buttons, textNodes, withRequestView, buildDriver, submitCreate,
} from './renderer-helpers.mjs';
import { STELE_MARK } from '../fixtures/marks.mjs';

const PIN = 'pin-123456';
const MARKS = { tox: STELE_MARK, simplex: 'Relays' };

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
    withRequestView(withCapabilities(tox.driver, { address: false }), 'publicKey'),
    withRequestView(withCapabilities(simplex.driver, { addById: false, reactions: false }), 'requestId'),
  ];
  return { both, drivers };
}

const brandOf = (drivers, networkMarks) => ({
  ...BUILDS['tox-like'].brand,
  drivers: drivers.map((d) => ({ id: d.id, create: () => d })),
  networkMarks,
});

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

async function invite(root, doc, settled, name, label) {
  const choosing = buttonNamed(root, addNetworkContactWords(label)).click();
  await settled();
  await buttonNamed(doc.body.querySelector('.modal'), ONE_TIME_CODE_WORDS).click();
  await settled();
  assert.equal(doc.body.querySelector('select.network-choice'), null, 'the button chose the network');
  doc.body.querySelector('[data-keep="invite-name"]').value = name;
  const submitting = doc.body.querySelector('.modal form').dispatch('submit');
  await settled();
  await buttonNamed(doc.body.querySelector('.modal'), 'Done').click();
  await submitting;
  await choosing;
  await settled();
}

test('two drivers: the locked screen shows no network; unlocked, every contact and chat carries its network\'s mark', async (t) => {
  const nets = twoNets();
  const drivers = nets.drivers();
  const dataDir = await tempDir();
  const a = await bridgedHost(t, nets.both, drivers[0], { bridgeName: 'toxPhoenician', drivers, dataDir });
  await a.api.createProfile({ pin: PIN, confirm: PIN });
  await a.api.lock();
  const recorded = recording(a.api);
  const { root, doc } = await runRenderer(t, { brand: brandOf(drivers, MARKS), driver: drivers[0], api: recorded.api });
  const settled = () => settle(nets.both, a);
  await settled();

  const locked = textNodes(doc.body).join('\n');
  assert.ok(root.querySelector('.pin-input'), 'the PIN screen shows');
  assert.equal(root.querySelector('.network'), null);
  assert.doesNotMatch(locked, /Taw|Relays|Networks|relay|peer-to-peer|direct/i);
  assert.ok(!recorded.calls.some((c) => c.name === 'driverSwitches'));

  root.querySelector('.pin-input').value = PIN;
  await root.querySelector('form').dispatch('submit');
  await settled();
  assert.ok(buttons(root).includes('Networks'));

  await a.api.invite({ name: 'Bob direct', transport: 'tox' });
  await invite(root, doc, settled, 'Bob relays', 'Relays');
  assert.equal(recorded.calls.filter((c) => c.name === 'invite').at(-1).arg.transport, 'simplex');

  const item = (name) => root.querySelectorAll('.contact-item').find((i) => textNodes(i).includes(name));
  const direct = item('Bob direct').querySelector('.network');
  assert.equal(direct.getAttribute('aria-label'), 'Taw, waiting for their key');
assert.ok(!direct.children.some((n) => n.namespaceURI === SVG_NS), 'a label, no symbol');
  assert.deepEqual(textNodes(direct), ['Taw']);
  const relays = item('Bob relays').querySelector('.network');
  assert.deepEqual(textNodes(relays), ['Relays']);

  await item('Bob relays').click();
  await settled();
  assert.deepEqual(textNodes(root.querySelector('.conv-head .network')), ['Relays']);
  await item('Bob direct').click();
  await settled();
  assert.equal(root.querySelector('.conv-head .network').getAttribute('title'), 'Taw');
});

test('two drivers: the add form says what each network does, and the switches screen writes every network', async (t) => {
  const nets = twoNets();
  const drivers = nets.drivers();
  const dataDir = await tempDir();
  const a = await bridgedHost(t, nets.both, drivers[0], {
    bridgeName: 'toxPhoenician', drivers, dataDir, switches: { tox: true, simplex: true },
  });
  await a.api.createProfile({ pin: PIN, confirm: PIN });
  const recorded = recording(a.api);
  const { root, doc } = await runRenderer(t, { brand: brandOf(drivers, MARKS), driver: drivers[0], api: recorded.api });
  const settled = () => settle(nets.both, a);
  await settled();

  for (const [label, delivery] of [['Taw', 'direct'], ['Relays', 'relays']]) {
    const choosing = buttonNamed(root, addNetworkContactWords(label)).click();
    await settled();
    const choice = doc.body.querySelector('.modal');
    assert.deepEqual(textNodes(choice.querySelector('p')), [`${label}. ${DELIVERY_WORDS[delivery]}`]);
    await buttonNamed(choice, 'Cancel').click();
    await choosing;
  }

  const opening = buttonNamed(root, 'Networks').click();
  await settled();
  const dialog = doc.body.querySelector('.modal');
  const words = textNodes(dialog).join('\n');
  for (const expected of [DELIVERY_WORDS.direct, DELIVERY_WORDS.relays, NEXT_UNLOCK_WORDS, 'Taw', 'Relays']) assert.ok(words.includes(expected), expected);
  assert.ok(!words.includes('A contact\'s device can see the IP address'), 'the Networks screen leaves the IP address to the Tor choice');
  assert.equal(dialog.querySelectorAll('.network-card').length, 2);
  assert.deepEqual(dialog.querySelectorAll('.switch-state').map((s) => s.textContent), [SWITCH_STATE_WORDS.on, SWITCH_STATE_WORDS.on]);
  assert.ok(!words.includes('On.'), 'a running network shows no status line beside On');
  const boxes = dialog.querySelectorAll('input');
  assert.deepEqual(boxes.map((b) => b.checked), [true, true]);
  boxes[0].checked = false;
  await boxes[0].dispatch('change');
  assert.equal(dialog.querySelectorAll('.switch-state')[0].textContent, SWITCH_STATE_WORDS.off);
  await buttonNamed(dialog, 'Save').click();
  await settled();
  await buttonNamed(doc.body.querySelector('.modal'), 'OK').click();
  await opening;
  assert.deepEqual(recorded.calls.find((c) => c.name === 'setDriverSwitches').arg, { switches: { tox: false, simplex: true } });
  assert.deepEqual(await readDriverSwitches(dataDir, { drivers }), { tox: false, simplex: true });

  const again = buttonNamed(root, 'Networks').click();
  await settled();
  assert.ok(textNodes(doc.body.querySelector('.modal')).includes('Stops the next time you unlock.'));
  await buttonNamed(doc.body.querySelector('.modal'), 'Cancel').click();
  await again;
});

async function sidebarWith(t, switches) {
  const nets = twoNets();
  const drivers = nets.drivers();
  const a = await bridgedHost(t, nets.both, drivers[0], { bridgeName: 'toxPhoenician', drivers, switches });
  await a.api.createProfile({ pin: PIN, confirm: PIN });
  const { root } = await runRenderer(t, { brand: brandOf(drivers, MARKS), driver: drivers[0], api: a.api });
  await settle(nets.both, a);
  return root.querySelector('.sidebar');
}

test('two drivers: each network\'s add button carries its mark, and no line points to Networks', async (t) => {
  const sidebar = await sidebarWith(t, { tox: true, simplex: true });
  const mark = buttonNamed(sidebar, addNetworkContactWords('Taw')).querySelector('.network');
  assert.equal(mark.getAttribute('aria-label'), 'Taw');
assert.ok(!mark.children.some((n) => n.namespaceURI === SVG_NS), 'a label, no symbol');
  assert.equal(buttonNamed(sidebar, addNetworkContactWords('Relays')).querySelector('.network').getAttribute('aria-label'), 'Relays');
  assert.equal(sidebar.querySelector('.switched-off'), null);
});

test('two drivers: while the network that adds by ID is off, one muted line points to Networks', async (t) => {
  const sidebar = await sidebarWith(t, { tox: false, simplex: true });
  assert.ok(!buttons(sidebar).some((label) => label.startsWith(addNetworkContactWords('Taw'))));
  const lines = sidebar.querySelectorAll('.switched-off');
  assert.equal(lines.length, 1);
  assert.ok(lines[0].className.split(' ').includes('muted'));
  const expected = addByIdOffWords({ label: 'Taw', ownId: BUILDS['tox-like'].brand.words.ownId });
  assert.deepEqual(textNodes(lines[0]), [expected]);
  assert.equal(expected, 'To add a contact by their Fake ID, switch Taw on in Networks. A change takes effect the next time you unlock.');
  assert.ok(buttons(sidebar).some((label) => label.startsWith(addNetworkContactWords('Relays'))));
});

test('two drivers, every network off: the line still points to Networks', async (t) => {
  const sidebar = await sidebarWith(t, { tox: false, simplex: false });
  assert.equal(sidebar.querySelectorAll('.switched-off').length, 1);
});

test('two drivers, no profile: the create gate lists the networks, pre-set from the defaults, and passes the choice', async (t) => {
  const nets = twoNets();
  const drivers = nets.drivers();
  const dataDir = await tempDir();
  const a = await bridgedHost(t, nets.both, drivers[0], {
    bridgeName: 'toxPhoenician', drivers, dataDir, switches: { tox: false, simplex: true },
  });
  const recorded = recording(a.api);
  const { root, doc } = await runRenderer(t, { brand: brandOf(drivers, MARKS), driver: drivers[0], api: recorded.api });
  const settled = () => settle(nets.both, a);
  await settled();

  const gate = root.querySelector('.gate');
  assert.deepEqual(gate.querySelectorAll('input').filter((i) => i.getAttribute('type') === 'checkbox'), [], 'the create screen holds no network switch');
  assert.ok(textNodes(gate).includes(CHANGE_LATER_WORDS));
  const opening = buttonNamed(gate, 'Networks').click();
  await settled();
  const dialog = doc.body.querySelector('.modal');
  const words = textNodes(dialog).join('\n');
  for (const expected of [DELIVERY_WORDS.direct, DELIVERY_WORDS.relays, 'Taw', 'Relays']) assert.ok(words.includes(expected), expected);
  const boxes = dialog.querySelectorAll('input');
  assert.deepEqual(boxes.map((b) => b.checked), [false, true]);
  boxes[0].checked = true;
  await buttonNamed(dialog, 'Save').click();
  await opening;
  const pins = root.querySelectorAll('.pin-input');
  pins[0].value = PIN;
  pins[1].value = PIN;
  await submitCreate(root.querySelector('form'));
  await settled();

  assert.deepEqual(recorded.calls.find((c) => c.name === 'createProfile').arg, { pin: PIN, confirm: PIN, switches: { tox: true, simplex: true } });
  assert.deepEqual(await readDriverSwitches(dataDir, { drivers }), { tox: true, simplex: true });
  assert.ok(buttons(root).includes('Networks'));
});

test('one driver, no profile: the create gate lists no network and passes no choice', async (t) => {
  const net = BUILDS['simplex-like'].makeNet();
  const driver = buildDriver(net, 'simplex-like');
  const a = await bridgedHost(t, net, driver, { bridgeName: 'toxPhoenician' });
  const recorded = recording(a.api);
  const { root } = await runRenderer(t, { brand: brandOf([driver], { [driver.id]: 'Relays' }), driver, api: recorded.api });
  await settle(net, a);
  const gate = root.querySelector('.gate');
  const terms = gate.querySelector('[data-note="network-terms"]');
  terms?.remove();
  assert.doesNotMatch(textNodes(gate).join('\n'), /Networks|Relays|relay|peer-to-peer/);
  assert.equal(gate.querySelectorAll('input').filter((i) => i.getAttribute('type') === 'checkbox').length, 0);
  const pins = root.querySelectorAll('.pin-input');
  pins[0].value = PIN;
  pins[1].value = PIN;
  await submitCreate(root.querySelector('form'));
  await settle(net, a);
  assert.deepEqual(recorded.calls.find((c) => c.name === 'createProfile').arg, { pin: PIN, confirm: PIN });
});

const ROW_CONTACTS = [
  { id: 'c-keyed', name: 'Keyed', transport: 'tox', status: 'accepted', handshake: 'complete', verified: false },
  { id: 'c-checked', name: 'Checked', transport: 'tox', status: 'accepted', handshake: 'complete', verified: true },
  { id: 'c-waiting', name: 'Waiting', transport: 'simplex', status: 'accepted', handshake: 'pending', verified: true },
  { id: 'c-newkey', name: 'New key', transport: 'tox', status: 'accepted', handshake: 'complete', verified: true, keyChangePending: true },
];

function withContacts(api, contacts) {
  return { ...api, overview: async () => { const o = await api.overview(); return o.ok ? { ...o, value: { ...o.value, contacts } } : o; } };
}

function rowNamed(root, name) {
  const row = root.querySelectorAll('.contact-item').find((i) => textNodes(i).includes(name));
  assert.ok(row, `no row for ${name}`);
  return row;
}

test('two drivers: a contact row names its network, turns gold once keys are exchanged and shows a check when verified', async (t) => {
  const nets = twoNets();
  const drivers = nets.drivers();
  const a = await bridgedHost(t, nets.both, drivers[0], { bridgeName: 'toxPhoenician', drivers, dataDir: await tempDir() });
  await a.api.createProfile({ pin: PIN, confirm: PIN });
  const { root } = await runRenderer(t, { brand: brandOf(drivers, MARKS), driver: drivers[0], api: withContacts(a.api, ROW_CONTACTS) });
  await settle(nets.both, a);

  const keyed = rowNamed(root, 'Keyed').querySelector('.network');
  assert.equal(keyed.className, 'network keyed');
  assert.equal(keyed.getAttribute('aria-label'), 'Taw, keys exchanged');
  assert.equal(keyed.getAttribute('title'), 'Taw, keys exchanged');
assert.ok(!keyed.children.some((n) => n.namespaceURI === SVG_NS), 'a label, no symbol');
  assert.deepEqual(textNodes(keyed), ['Taw']);
  assert.equal(rowNamed(root, 'Keyed').querySelector('.verified-check'), null, 'not verified, no check');

  const checked = rowNamed(root, 'Checked');
  const check = checked.querySelector('.verified-check');
  assert.ok(check, 'verified shows the check');
  assert.equal(check.getAttribute('role'), 'img');
  assert.equal(check.getAttribute('aria-label'), 'Safety number verified');
  assert.equal(check.children[0].namespaceURI, SVG_NS);
  const top = checked.querySelector('.contact-top').children;
  assert.equal(top.indexOf(check), top.indexOf(checked.querySelector('.name')) + 1, 'the check follows the name');
  assert.ok(checked.querySelector('.contact-sub .network'), 'the network sits on the line under the name');

  const waiting = rowNamed(root, 'Waiting');
  const pending = waiting.querySelector('.network');
  assert.equal(pending.className, 'network');
  assert.equal(pending.getAttribute('aria-label'), 'Relays, waiting for their key');
  assert.deepEqual(textNodes(pending), ['Relays']);
  assert.equal(waiting.querySelector('.verified-check'), null, 'a pending handshake shows no check');

  assert.equal(rowNamed(root, 'New key').querySelector('.verified-check'), null, 'a pending key change shows no check');
});

test('one driver: a verified contact still shows the check, with no network badge', async (t) => {
  const net = BUILDS['simplex-like'].makeNet();
  const driver = buildDriver(net, 'simplex-like');
  const a = await bridgedHost(t, net, driver, { bridgeName: 'toxPhoenician' });
  await a.api.createProfile({ pin: PIN, confirm: PIN });
  const contacts = ROW_CONTACTS.map((c) => ({ ...c, transport: driver.id }));
  const { root } = await runRenderer(t, { brand: brandOf([driver], { [driver.id]: 'Relays' }), driver, api: withContacts(a.api, contacts) });
  await settle(net, a);
  assert.equal(root.querySelector('.network'), null);
  assert.ok(rowNamed(root, 'Checked').querySelector('.verified-check'));
  assert.equal(rowNamed(root, 'Keyed').querySelector('.verified-check'), null);
  assert.equal(rowNamed(root, 'Waiting').querySelector('.verified-check'), null);
});

test('one driver: no network mark, no network choice and no switches screen, even with a brand mark', async (t) => {
  const net = BUILDS['simplex-like'].makeNet();
  const driver = buildDriver(net, 'simplex-like');
  const a = await bridgedHost(t, net, driver, { bridgeName: 'toxPhoenician' });
  await a.api.createProfile({ pin: PIN, confirm: PIN });
  const { root } = await runRenderer(t, { brand: brandOf([driver], { [driver.id]: 'Relays' }), driver, api: a.api });
  await settle(net, a);
  const opening = buttonNamed(root, '+ Invite a contact').click();
  await settle(net, a);
  const body = root.ownerDocument.body;
  assert.equal(body.querySelector('select.network-choice'), null);
  body.querySelector('[data-keep="invite-name"]').value = 'Bob';
  const submitting = body.querySelector('.modal form').dispatch('submit');
  await settle(net, a);
  await buttonNamed(body.querySelector('.modal'), 'Done').click();
  await submitting;
  await opening;
  await settle(net, a);
  assert.ok(root.querySelector('.contact-item'));
  assert.equal(root.querySelector('.network'), null);
  assert.equal(root.querySelector('.switched-off'), null);
  assert.ok(!buttons(root).includes('Networks'));
  assert.equal((await a.api.driverSwitches()).ok, false);
});

test('two drivers: every message of a two-route contact carries the mark of the route it took, kept across a relock; a one-route contact shows none', async (t) => {
  const nets = twoNets();
  const drivers = nets.drivers();
  const a = await bridgedHost(t, nets.both, drivers[0], { bridgeName: 'toxPhoenician', drivers });
  const b = await bridgedHost(t, nets.both, drivers[0], { bridgeName: 'toxPhoenician', drivers: nets.drivers() });
  const c = await bridgedHost(t, nets.both, drivers[0], { bridgeName: 'toxPhoenician', drivers: nets.drivers() });
  await a.api.createProfile({ pin: PIN, confirm: PIN });
  await b.api.createProfile({ pin: 'pin-654321', confirm: 'pin-654321' });
  await c.api.createProfile({ pin: 'pin-777777', confirm: 'pin-777777' });
  const settled = () => settle(nets.both, a, b, c);
  const linked = async (peer, name, transport) => {
    const { value: { contact, link } } = await a.api.invite({ name, transport });
    const { value: theirs } = await peer.api.connect({ link, name: 'Alice', transport });
    await settled();
    return { mine: contact.id, theirs: theirs.id };
  };
  const two = await linked(b, 'Bob two', 'tox');
  const one = await linked(c, 'Carol one', 'simplex');
  await a.api.offerRoute({ contactId: two.mine, transport: 'simplex' });
  await settled();
  await b.api.acceptRoute({ contactId: two.theirs });
  await settled();
  await b.api.setRoutePolicy({ contactId: two.theirs, policy: 'tox' });
  await b.api.send({ contactId: two.theirs, text: 'kept direct' });
  await settled();
  await b.api.setRoutePolicy({ contactId: two.theirs, policy: 'simplex' });
  await b.api.send({ contactId: two.theirs, text: 'kept relayed' });
  await c.api.send({ contactId: one.theirs, text: 'one route' });
  await settled();
  await a.api.lock();
  assert.equal((await a.api.unlock({ pin: PIN })).value, true);
  await settled();

  const { root } = await runRenderer(t, { brand: brandOf(drivers, MARKS), driver: drivers[0], api: a.api });
  await settled();
  const item = (name) => root.querySelectorAll('.contact-item').find((i) => textNodes(i).includes(name));
  const routeMarks = () => root.querySelectorAll('.msg').map((m) => {
    const mark = m.querySelector('.route');
    return [textNodes(m.querySelector('.text'))[0], mark ? mark.getAttribute('aria-label') : null];
  });

  await item('Carol one').click();
  await settled();
  assert.deepEqual(routeMarks(), [['one route', null]]);

  await item('Bob two').click();
  await settled();
  await b.api.send({ contactId: two.theirs, text: 'live relayed' });
  await settled();
  await a.api.setRoutePolicy({ contactId: two.mine, policy: 'tox' });
  root.querySelector('.composer textarea').value = 'sent direct';
  await buttonNamed(root, 'Send').click();
  await settled();
  assert.deepEqual(routeMarks(), [['kept direct', 'Taw'], ['kept relayed', 'Relays'], ['live relayed', 'Relays'], ['sent direct', 'Taw']]);
  const direct = root.querySelectorAll('.msg')[0].querySelector('.route');
  assert.ok(!direct.children.some((n) => n.namespaceURI === SVG_NS), 'a label, no symbol');
  assert.deepEqual(textNodes(root.querySelectorAll('.msg')[1].querySelector('.route')), ['Relays']);
  assert.doesNotMatch(textNodes(root).join('\n'), /faster|safer|better|recommended/i);
});

async function brandMarksShown(t, wordmark) {
  const nets = twoNets();
  const drivers = nets.drivers();
  const a = await bridgedHost(t, nets.both, drivers[0], { bridgeName: 'toxPhoenician', drivers, dataDir: await tempDir() });
  await a.api.createProfile({ pin: PIN, confirm: PIN });
  await a.api.lock();
  const brand = { ...brandOf(drivers, MARKS), ...(wordmark === undefined ? {} : { wordmark }) };
  const { root } = await runRenderer(t, { brand, driver: drivers[0], api: a.api });
  const settled = () => settle(nets.both, a);
  await settled();
  const gate = root.querySelector('.glyphs');
  root.querySelector('.pin-input').value = PIN;
  await root.querySelector('form').dispatch('submit');
  await settled();
  return { brand, gate, top: root.querySelector('.brand') };
}

test('a brand wordmark replaces the glyph text on the PIN card and in the top bar, hidden from screen readers', async (t) => {
  const { gate, top } = await brandMarksShown(t, STELE_MARK);
  for (const node of [gate, top]) {
    assert.equal(node.children.length, 1);
    assert.equal(node.children[0].namespaceURI, SVG_NS);
    assert.equal(node.children[0].getAttribute('aria-hidden'), 'true');
    assert.doesNotMatch(textNodes(node).join(''), /[\u{10900}-\u{1091F}]/u);
  }
});

test('without a wordmark the PIN card and the top bar show the brand glyphs as text', async (t) => {
  const { brand, gate, top } = await brandMarksShown(t);
  assert.deepEqual(textNodes(gate), [brand.glyphs]);
  assert.deepEqual(textNodes(top), [brand.glyphs]);
});
