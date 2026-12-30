import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { resolvePolicy } from '../../src/policy/policy.js';
import { NETWORK_STATE_WORDS, NETWORK_STATUS_WORDS, lookingForWords } from '../../desktop/renderer/words.js';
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
  const { root } = await runRenderer(t, { brand, driver: drivers[0], api });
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
  return { root, step, h, peer, toxLane, simplexLane, befriendOn };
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
