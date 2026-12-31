import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { resolvePolicy } from '../../src/policy/policy.js';
import { NETWORK_STATE_WORDS, NETWORK_STATUS_WORDS, ROUTE_WORDS, TOR_LINE_WORDS, USE_CODE_WORDS, lookingForWords } from '../../desktop/renderer/words.js';
import { withCapabilities, withConnection } from './helpers.mjs';
import {
  BUILDS, bridgedHost, buildDriver, runRenderer, settle, withRequestView,
} from './renderer-helpers.mjs';

const PIN = 'pin-123456';

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

function onlineLater(driver) {
  const held = [];
  const wrapped = withConnection(driver, (conn) => {
    const emit = conn.emit.bind(conn);
    conn.emit = (name, ...rest) => (name === 'online' ? held.push(() => emit(name, ...rest)) > 0 : emit(name, ...rest));
    return conn;
  });
  return { driver: wrapped, connect: () => held.splice(0).forEach((fire) => fire()) };
}

const statusOf = (root) => root.querySelector('.topbar .net').textContent;
const waitNoteOf = (root) => root.querySelector('.net-wait');
const statesOf = (root) => Object.fromEntries(root.querySelectorAll('.topbar [data-network-state]').map((n) => [n.getAttribute('data-network-state'), n.getAttribute('data-state')]));
const stateWordsOf = (root, id) => root.querySelector(`.topbar [data-network-state="${id}"] .net-state-words`).textContent;

function twoNetworkUser(t, both, tox, simplex) {
  const lanes = [
    onlineLater(withRequestView(withCapabilities(tox.driver, { address: false }), 'publicKey')),
    onlineLater(withRequestView(withCapabilities(simplex.driver, { addById: false }), 'requestId')),
  ];
  const drivers = lanes.map((l) => l.driver);
  return bridgedHost(t, both, drivers[0], {
    bridgeName: BUILDS['tox-like'].brand.bridgeName, drivers, policy: resolvePolicy({ drivers: drivers.map((d) => ({ id: d.id })), policy: {} }),
  }).then((h) => ({ h, drivers, lanes }));
}

async function twoNetworks(t, { withOverview = (read) => read } = {}) {
  const tox = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  const simplex = createFakeDriverNetwork({ id: 'simplex', recordBytes: 1024, storeAndForward: true, handshake: 'text', prefix: 'simplex' });
  const both = { settle: async () => { await tox.settle(); await simplex.settle(); } };
  const { h, drivers, lanes: [toxLane, simplexLane] } = await twoNetworkUser(t, both, tox, simplex);
  const peer = await twoNetworkUser(t, both, tox, simplex);
  await value(h.api.createProfile({ pin: PIN, confirm: PIN }));
  await value(peer.h.api.createProfile({ pin: PIN, confirm: PIN }));
  peer.lanes.forEach((l) => l.connect());
  await h.api.lock();
  const brand = { ...BUILDS['tox-like'].brand, drivers: drivers.map((d) => ({ id: d.id, create: () => d })) };
  const api = { ...h.api, overview: async () => withOverview(await h.api.overview()) };
  const { root, doc, intervals } = await runRenderer(t, { brand, driver: drivers[0], api });
  const step = () => settle(both, h, peer.h);
  await step();
  root.querySelector('.pin-input').value = PIN;
  await root.querySelector('form').dispatch('submit');
  await step();
  const befriendOn = async (transport) => {
    const { link } = await value(h.api.invite({ name: 'Bob', transport }));
    await value(peer.h.api.connect({ link, name: 'Alice', transport }));
    await step();
  };
  return {
    root, doc, intervals, step, h, peer, toxLane, simplexLane, befriendOn,
  };
}

test('with two networks, the top bar keeps one status line and lists each network on a second line', async (t) => {
  const { root, step, toxLane, simplexLane } = await twoNetworks(t);
  assert.match(statusOf(root), /^Connecting/);
  assert.deepEqual(statesOf(root), { tox: 'connecting', simplex: 'connecting' });
  simplexLane.connect();
  await step();
  assert.match(statusOf(root), /^Connected/);
  assert.deepEqual(statesOf(root), { tox: 'connecting', simplex: 'connected' });
  assert.equal(stateWordsOf(root, 'tox'), NETWORK_STATE_WORDS.connecting);
  assert.equal(stateWordsOf(root, 'simplex'), NETWORK_STATE_WORDS.connected);
  assert.ok(root.querySelector('.topbar [data-network-state="simplex"] .dot').classList.contains('on'));
  assert.ok(!root.querySelector('.topbar [data-network-state="tox"] .dot').classList.contains('on'));
  toxLane.connect();
  await step();
  assert.deepEqual(statesOf(root), { tox: 'connected', simplex: 'connected' });
});

test('a network that failed to start shows as failed, and a switched-off one as disabled', async (t) => {
  const withOverview = (read) => ({ ...read, value: { ...read.value, switchedOff: [{ id: 'later', capabilities: {} }] } });
  const { root, step, h, simplexLane } = await twoNetworks(t, { withOverview });
  simplexLane.connect();
  await step();
  h.emit({ type: 'online', online: true, transports: [{ id: 'tox', online: false, failed: true }, { id: 'simplex', online: true }] });
  await step();
  assert.deepEqual(statesOf(root), { tox: 'failed', simplex: 'connected', later: 'disabled' });
  assert.equal(stateWordsOf(root, 'tox'), NETWORK_STATE_WORDS.failed);
  assert.equal(stateWordsOf(root, 'later'), NETWORK_STATE_WORDS.disabled);
  assert.ok(root.querySelector('.topbar [data-network-state="tox"]').classList.contains('failed'));
});

test('a chat on a network still connecting says so, and the note goes once it connects', async (t) => {
  const { root, step, toxLane, simplexLane, befriendOn } = await twoNetworks(t);
  simplexLane.connect();
  await step();
  await befriendOn('tox');
  await root.querySelector('.contact-item').click();
  await step();
  assert.equal(waitNoteOf(root)?.textContent, NETWORK_STATUS_WORDS.connecting('tox'));
  assert.equal(waitNoteOf(root).getAttribute('data-network-wait'), 'tox');
  toxLane.connect();
  await step();
  assert.equal(waitNoteOf(root), null);
});

test('a chat on a connected network shows no note while another network still connects', async (t) => {
  const { root, step, simplexLane, befriendOn } = await twoNetworks(t);
  simplexLane.connect();
  await step();
  await befriendOn('simplex');
  await root.querySelector('.contact-item').click();
  await step();
  assert.equal(waitNoteOf(root), null);
});

test('with one network, a chat shows the connecting note while offline and drops it when back online', async (t) => {
  const net = BUILDS['simplex-like'].makeNet();
  const users = [];
  for (let i = 0; i < 2; i += 1) {
    const h = await bridgedHost(t, net, buildDriver(net, 'simplex-like'), { bridgeName: BUILDS['simplex-like'].brand.bridgeName });
    await value(h.api.createProfile({ pin: PIN, confirm: PIN }));
    users.push(h);
  }
  const [a, b] = users;
  const { root } = await runRenderer(t, { brand: BUILDS['simplex-like'].brand, driver: a.driver, api: a.api });
  const { link } = await value(a.api.invite({ name: 'Bob' }));
  await value(b.api.connect({ link, name: 'Alice' }));
  const quiet = () => settle(net, a, b);
  await quiet();
  await root.querySelector('.contact-item').click();
  await quiet();
  assert.equal(waitNoteOf(root), null);
  a.emit({ type: 'online', online: false });
  await quiet();
  assert.equal(waitNoteOf(root)?.getAttribute('data-network-wait'), 'all');
  assert.match(waitNoteOf(root).textContent, /^Connecting/);
  a.emit({ type: 'online', online: true });
  await quiet();
  assert.equal(waitNoteOf(root), null);
});

const lookingOf = (root) => root.querySelector('[data-note="looking"]');

test('a Tox chat says it is looking for the contact while this side is connected and the contact is not', async (t) => {
  const { root, step, peer, toxLane, simplexLane, befriendOn } = await twoNetworks(t);
  simplexLane.connect();
  toxLane.connect();
  await step();
  await befriendOn('tox');
  await root.querySelector('.contact-item').click();
  await step();
  assert.equal(lookingOf(root), null);
  await peer.h.api.lock();
  await step();
  assert.equal(lookingOf(root)?.textContent, lookingForWords('Bob', 0));
  assert.equal(waitNoteOf(root)?.getAttribute('data-note'), 'looking');
});

test('a SimpleX chat never says it is looking for the contact', async (t) => {
  const { root, step, peer, toxLane, simplexLane, befriendOn } = await twoNetworks(t);
  simplexLane.connect();
  toxLane.connect();
  await step();
  await befriendOn('simplex');
  await root.querySelector('.contact-item').click();
  await peer.h.api.lock();
  await step();
  assert.equal(lookingOf(root), null);
});

test('the looking words add the minutes once a minute has passed', () => {
  assert.equal(lookingForWords('Bob', 0), 'Looking for Bob…');
  assert.equal(lookingForWords('Bob', 2), 'Looking for Bob… (2 min)');
});

test('a network with nothing to connect to is ready while the other still connects', async (t) => {
  const { root, step, h } = await twoNetworks(t);
  h.emit({ type: 'online', online: false, transports: [{ id: 'tox', online: false }, { id: 'simplex', online: false, idle: true }] });
  await step();
  assert.deepEqual(statesOf(root), { tox: 'connecting', simplex: 'ready' });
  assert.equal(stateWordsOf(root, 'simplex'), 'Ready');
  assert.ok(root.querySelector('.topbar [data-network-state="simplex"] .dot').classList.contains('on'));
  assert.ok(!root.querySelector('.topbar [data-network-state="tox"] .dot').classList.contains('on'));
  assert.match(statusOf(root), /^Connecting/);
  h.emit({ type: 'online', online: true, transports: [{ id: 'tox', online: true }, { id: 'simplex', online: false, idle: true }] });
  await step();
  assert.match(statusOf(root), /^Connected/);
  assert.deepEqual(statesOf(root), { tox: 'connected', simplex: 'ready' });
  h.emit({ type: 'online', online: true, transports: [{ id: 'tox', online: true }, { id: 'simplex', online: false }] });
  await step();
  assert.deepEqual(statesOf(root), { tox: 'connected', simplex: 'connecting' });
});

test('with every running network idle, the first line says ready', async (t) => {
  const { root, step, h } = await twoNetworks(t);
  const transports = [{ id: 'tox', online: false, failed: true }, { id: 'simplex', online: false, idle: true }];
  h.emit({ type: 'online', online: false, idle: true, transports });
  await step();
  assert.match(statusOf(root), /^Ready/);
  assert.equal(lineDotOn(root), true);
  assert.deepEqual(statesOf(root), { tox: 'failed', simplex: 'ready' });
});

for (const [name, network] of [
  ['tor is still starting', { mode: 'tor', torRunning: true, bootstrap: 40, reachable: true }],
  ['tor stopped', { mode: 'tor', torRunning: false, bootstrap: 100, reachable: true }],
  ['nothing answers at the proxy', { mode: 'tor', proxy: '127.0.0.1:9050', reachable: false }],
]) {
  test(`an idle network is not ready while ${name}`, async (t) => {
    const withOverview = (read) => ({ ...read, value: { ...read.value, network } });
    const { root, step, h } = await twoNetworks(t, { withOverview });
    h.emit({ type: 'online', online: false, idle: true, transports: [{ id: 'tox', online: false, idle: true }, { id: 'simplex', online: false, idle: true }] });
    await step();
    assert.match(statusOf(root), /^Connecting/);
    assert.deepEqual(statesOf(root), { tox: 'connecting', simplex: 'connecting' });
  });
}

test('the host passes a driver\'s idle state to the renderer, in the overview and in the event', async (t) => {
  const net = createFakeDriverNetwork({ id: 'simplex', recordBytes: 1024, storeAndForward: true, handshake: 'text', prefix: 'simplex' });
  const conns = [];
  const quiet = withConnection(net.driver, (conn) => {
    const emit = conn.emit.bind(conn);
    conn.emit = (name, ...rest) => (name === 'online' ? false : emit(name, ...rest));
    conns.push((event) => emit('online', event));
    return conn;
  });
  const h = await bridgedHost(t, net, quiet, { bridgeName: BUILDS['simplex-like'].brand.bridgeName });
  await value(h.api.createProfile({ pin: PIN, confirm: PIN }));
  await settle(net, h);
  assert.equal((await value(h.api.overview())).idle, undefined);
  conns.at(-1)({ online: false, idle: true });
  await settle(net, h);
  assert.equal((await value(h.api.overview())).idle, true);
  conns.at(-1)({ online: true });
  await settle(net, h);
  const overview = await value(h.api.overview());
  assert.deepEqual([overview.online, overview.idle], [true, undefined]);
});

const STARTING = { mode: 'tor', torRunning: true, bootstrap: 40, reachable: true };
const UP = { mode: 'tor', torRunning: true, bootstrap: 100, reachable: true };
const DIRECT_ROUTE = { mode: 'direct', reachable: null };
const openersOf = (root) => root.querySelectorAll('.sidebar [data-action="add-contact"]');
const disabledOf = (root) => openersOf(root).map((b) => b.disabled === true);

async function networksOver(t, network, more = () => ({})) {
  const route = { network };
  const withOverview = (read) => ({ ...read, value: { ...read.value, network: route.network, ...more(read.value) } });
  return { ...await twoNetworks(t, { withOverview }), route };
}

for (const [name, network] of [
  ['tor is still starting', STARTING],
  ['tor stopped', { ...UP, torRunning: false }],
  ['nothing answers at the proxy', { mode: 'tor', proxy: '127.0.0.1:9050', reachable: false }],
]) {
  test(`the add-contact buttons are disabled while ${name}`, async (t) => {
    const { root, doc, step } = await networksOver(t, network);
    assert.deepEqual(disabledOf(root), [true, true]);
    await openersOf(root)[1].click();
    await step();
    assert.equal(doc.body.querySelector('.modal'), null);
  });
}

test('the add-contact buttons work on a direct route before anything connects', async (t) => {
  const { root } = await networksOver(t, DIRECT_ROUTE);
  assert.deepEqual(disabledOf(root), [false, false]);
});

test('the poll enables the add-contact buttons once tor is up, with both networks idle', async (t) => {
  const { root, step, h, route, intervals } = await networksOver(t, STARTING);
  h.emit({ type: 'online', online: false, idle: true, transports: [{ id: 'tox', online: false, idle: true }, { id: 'simplex', online: false, idle: true }] });
  await step();
  assert.deepEqual(disabledOf(root), [true, true]);
  route.network = UP;
  intervals.forEach((tick) => tick());
  await step();
  assert.deepEqual(disabledOf(root), [false, false]);
});

test('a network that connects enables the add-contact buttons before the next poll', async (t) => {
  const { root, step, h } = await networksOver(t, STARTING);
  h.emit({ type: 'online', online: true, transports: [{ id: 'tox', online: true }, { id: 'simplex', online: false }] });
  await step();
  assert.deepEqual(disabledOf(root), [false, false]);
});

test('an open add-contact form can be sent only while tor is up', async (t) => {
  const { root, doc, step, route, intervals } = await networksOver(t, UP);
  const opening = openersOf(root)[1].click();
  await step();
  const choice = doc.body.querySelectorAll('.modal button').find((b) => b.textContent === USE_CODE_WORDS);
  await choice.click();
  await step();
  const submit = () => doc.body.querySelector('.modal [data-action="submit"]');
  assert.equal(submit().disabled === true, false);
  for (const [network, disabled] of [[STARTING, true], [UP, false]]) {
    route.network = network;
    intervals.forEach((tick) => tick());
    await step();
    assert.equal(submit().disabled, disabled);
  }
  await doc.body.querySelector('.modal [data-action="cancel"]').click();
  await opening;
});

test('a waiting request can be accepted only once tor is up, and declined before that', async (t) => {
  const requests = () => ({ requests: [{ requestId: 7, transport: 'simplex', receivedAt: 1 }] });
  const { root, step, route, intervals } = await networksOver(t, STARTING, requests);
  const button = (action) => root.querySelector(`[data-action="${action}"]`);
  assert.equal(button('request-accept').disabled, true);
  assert.equal(button('request-decline').disabled === true, false);
  route.network = UP;
  intervals.forEach((tick) => tick());
  await step();
  assert.equal(button('request-accept').disabled === true, false);
});

const TOR_HALF = () => ({ half: 'tor' });
const lineDotOn = (root) => root.querySelector('.topbar .net .dot').classList.contains('on');
const noNetworkOnline = { type: 'online', online: false, transports: [{ id: 'tox', online: false }, { id: 'simplex', online: false, idle: true }] };

for (const [name, network, more, words, on] of [
  ['tor is still starting', STARTING, {}, TOR_LINE_WORDS.starting, false],
  ['tor restarts', { ...UP, torRunning: false, reachable: null, bootstrap: 0 }, {}, TOR_LINE_WORDS.starting, false],
  ['tor is up', UP, {}, TOR_LINE_WORDS.up, true],
  ['tor is up through a bridge', { ...UP, torBridge: 'snowflake' }, {}, TOR_LINE_WORDS.bridge, true],
  ['a bridge is still starting', { ...STARTING, torBridge: 'snowflake' }, {}, TOR_LINE_WORDS.starting, false],
  ['tor stopped', { ...UP, torRunning: false, reachable: false }, {}, TOR_LINE_WORDS.down, false],
  ['tor failed to start', { ...UP, torRunning: false, reachable: false }, { torFailed: true }, TOR_LINE_WORDS.down, false],
  ['your own tor answers', { mode: 'tor', proxy: '127.0.0.1:9050', reachable: true }, {}, TOR_LINE_WORDS.up, true],
  ['your own tor does not answer', { mode: 'tor', proxy: '127.0.0.1:9050', reachable: false }, {}, TOR_LINE_WORDS.down, false],
]) {
  test(`with no network online, the top line, its dot and the add-contact buttons agree while ${name}`, async (t) => {
    const { root, step, h } = await networksOver(t, network, () => ({ ...TOR_HALF(), ...more }));
    h.emit(noNetworkOnline);
    await step();
    assert.equal(statusOf(root), words);
    assert.equal(lineDotOn(root), on);
    assert.deepEqual(disabledOf(root), [!on, !on]);
  });
}

test('tor is up while a network still connects, and each network keeps its own state', async (t) => {
  const { root, step, h } = await networksOver(t, UP, TOR_HALF);
  h.emit(noNetworkOnline);
  await step();
  assert.equal(statusOf(root), TOR_LINE_WORDS.up);
  assert.deepEqual(statesOf(root), { tox: 'connecting', simplex: 'ready' });
});

test('a network that connects over tor shows tor as up before the next poll', async (t) => {
  const { root, step, h } = await networksOver(t, STARTING, TOR_HALF);
  assert.equal(statusOf(root), TOR_LINE_WORDS.starting);
  h.emit({ type: 'online', online: true, transports: [{ id: 'tox', online: true }, { id: 'simplex', online: false }] });
  await step();
  assert.equal(statusOf(root), TOR_LINE_WORDS.up);
});

test('without tor the top line still waits for a network', async (t) => {
  const { root, step, h } = await networksOver(t, DIRECT_ROUTE, () => ({ half: 'direct' }));
  h.emit({ type: 'online', online: false, transports: [{ id: 'tox', online: false }, { id: 'simplex', online: false }] });
  await step();
  assert.equal(statusOf(root), `Connecting ${ROUTE_WORDS.direct}…`);
  assert.equal(lineDotOn(root), false);
});

test('losing the device\'s connection takes tor off connected at the next poll, and getting it back restores it', async (t) => {
  const { root, step, h, intervals } = await networksOver(t, UP, TOR_HALF);
  h.emit(noNetworkOnline);
  await step();
  for (const [onLine, words] of [[false, TOR_LINE_WORDS.starting], [true, TOR_LINE_WORDS.up]]) {
    navigator.onLine = onLine;
    intervals.forEach((tick) => tick());
    await step();
    assert.equal(statusOf(root), words);
    assert.deepEqual(disabledOf(root), [!onLine, !onLine]);
  }
});

test('a network that is online outweighs a device that reports no connection', async (t) => {
  const { root, step, h } = await networksOver(t, UP, TOR_HALF);
  navigator.onLine = false;
  h.emit({ type: 'online', online: true, transports: [{ id: 'tox', online: true }, { id: 'simplex', online: false }] });
  await step();
  assert.equal(statusOf(root), TOR_LINE_WORDS.up);
  assert.deepEqual(disabledOf(root), [false, false]);
});

test('without tor, a device that reports no connection leaves the add-contact buttons enabled', async (t) => {
  const { root, step, h } = await networksOver(t, DIRECT_ROUTE, () => ({ half: 'direct' }));
  navigator.onLine = false;
  h.emit(noNetworkOnline);
  await step();
  assert.deepEqual(disabledOf(root), [false, false]);
});

test('on Android the connection the web view reports is not read', async (t) => {
  const { root, step, h } = await networksOver(t, UP, TOR_HALF);
  Object.assign(navigator, { onLine: false, userAgent: 'Mozilla/5.0 (Linux; Android 16) AppleWebKit/537.36' });
  h.emit(noNetworkOnline);
  await step();
  assert.equal(statusOf(root), TOR_LINE_WORDS.up);
  assert.deepEqual(disabledOf(root), [false, false]);
});

const contactDotOn = (root) => root.querySelector('.contact-item .dot').classList.contains('on');

test('a SimpleX contact\'s dot is grey until a message arrives from them', async (t) => {
  const { root, step, h, peer, toxLane, simplexLane, befriendOn } = await twoNetworks(t);
  simplexLane.connect();
  toxLane.connect();
  await step();
  await befriendOn('simplex');
  assert.equal(contactDotOn(root), false);
  const [alice] = (await value(peer.h.api.overview())).contacts;
  await value(peer.h.api.send({ contactId: alice.id, text: 'hello' }));
  await step();
  assert.equal(contactDotOn(root), true);
  assert.equal((await value(h.api.overview())).contacts[0].heard, true);
});

test('a Tox contact\'s dot follows whether they are online, not whether they wrote', async (t) => {
  const { root, step, peer, toxLane, befriendOn } = await twoNetworks(t);
  toxLane.connect();
  await step();
  await befriendOn('tox');
  assert.equal(contactDotOn(root), true);
  const [alice] = (await value(peer.h.api.overview())).contacts;
  await value(peer.h.api.send({ contactId: alice.id, text: 'hello' }));
  await step();
  await peer.h.api.lock();
  await step();
  assert.equal(contactDotOn(root), false);
});
