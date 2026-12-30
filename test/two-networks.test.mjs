import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DRIVER_SWITCHES_FILE } from '../lib/phoenician-chat-engine/src/session/switches.js';
import { POLICY_FILE } from '../lib/phoenician-chat-engine/src/policy/policy.js';
import { PHOENICIAN_BRAND } from '../src/brand.js';
import {
  fakeNetworks, startHost, quiet, tempDir, TOR_FLAGS,
} from './helpers.mjs';

const PINS = { alice: 'alice-pin-1', bob: 'bob-pin-1' };
const switchesOf = async (dataDir) => JSON.parse(await fs.readFile(path.join(dataDir, DRIVER_SWITCHES_FILE), 'utf8'));
const transportIds = (overview) => overview.transports.map(({ id }) => id);

async function waitFor(nets, hosts, check) {
  for (let round = 0; round < 50; round += 1) {
    await quiet(nets, ...hosts);
    const found = await check();
    if (found) return found;
  }
  throw new Error('never happened');
}

async function chat(nets, from, to, fromContact, toContact, text) {
  await from.value('chat:send', { contactId: fromContact, text });
  const line = await waitFor(nets, [from, to], async () => (await to.value('chat:history', { contactId: toContact }))
    .find((l) => l.kind === 'in' && l.text === text));
  assert.equal(line.text, text);
}

test('a fresh profile starts both networks and writes both networks\' switches', async (t) => {
  const nets = fakeNetworks();
  const dataDir = await tempDir();
  const alice = await startHost(t, nets, dataDir);
  assert.equal(await alice.value('profile:create', { pin: PINS.alice, confirm: PINS.alice }), true);
  await quiet(nets, alice);
  assert.deepEqual(await switchesOf(dataDir), { v: 1, drivers: { simplex: true, tox: true } });
  const overview = await alice.value('chat:overview');
  assert.deepEqual(transportIds(overview), ['simplex', 'tox']);
  assert.deepEqual(overview.policy, PHOENICIAN_BRAND.policy);
  assert.deepEqual(overview.userSettings, PHOENICIAN_BRAND.userSettings);
  assert.equal(overview.capabilities.invite, true);
  assert.equal(overview.capabilities.addById, true);
  assert.deepEqual((await alice.value('drivers:read')).drivers.map(({ id, on, running }) => [id, on, running]), [
    ['simplex', true, true], ['tox', true, true],
  ]);
});

test('a fresh profile created with both networks chosen explicitly starts both and adds a Tox contact with no restart', async (t) => {
  const nets = fakeNetworks();
  const dirs = { alice: await tempDir(), bob: await tempDir() };
  const both = { simplex: true, tox: true };
  const alice = await startHost(t, nets, dirs.alice);
  const bob = await startHost(t, nets, dirs.bob);
  assert.deepEqual((await alice.value('app:state')).networks.map(({ id, on }) => [id, on]), [['simplex', true], ['tox', true]]);
  assert.equal(await alice.value('profile:create', { pin: PINS.alice, confirm: PINS.alice, switches: both }), true);
  assert.equal(await bob.value('profile:create', { pin: PINS.bob, confirm: PINS.bob, switches: both }), true);
  assert.deepEqual(await switchesOf(dirs.alice), { v: 1, drivers: both });
  assert.deepEqual(transportIds(await alice.value('chat:overview')), ['simplex', 'tox']);
  await quiet(nets, alice, bob);

  const added = await alice.value('chat:add', { toxId: (await bob.value('chat:overview')).myToxId, name: 'Bob on Tox' });
  assert.equal(added.transport, 'tox');
  const request = await waitFor(nets, [alice, bob], async () => (await bob.value('chat:overview')).requests.at(-1));
  assert.equal(request.transport, 'tox');
  const accepted = await bob.value('chat:accept', { publicKey: request.publicKey, name: 'Alice on Tox' });
  await quiet(nets, alice, bob);
  await chat(nets, alice, bob, added.id, accepted.id, 'first run over Tox');
});

test('switching Tox on and restarting adds a Tox contact beside the SimpleX one, and both chat', async (t) => {
  const nets = fakeNetworks();
  const dirs = { alice: await tempDir(), bob: await tempDir() };
  let alice = await startHost(t, nets, dirs.alice);
  let bob = await startHost(t, nets, dirs.bob);
  const simplexOnly = { simplex: true, tox: false };
  await alice.value('profile:create', { pin: PINS.alice, confirm: PINS.alice, switches: simplexOnly });
  await bob.value('profile:create', { pin: PINS.bob, confirm: PINS.bob, switches: simplexOnly });
  await quiet(nets, alice, bob);

  const invited = await alice.value('chat:invite', { name: 'Bob' });
  const connected = await bob.value('chat:connect', { link: invited.link, name: 'Alice' });
  const simplexIds = { alice: invited.contact.id, bob: connected.id };
  await quiet(nets, alice, bob);
  await chat(nets, alice, bob, simplexIds.alice, simplexIds.bob, 'over SimpleX');

  for (const h of [alice, bob]) {
    assert.equal(await h.value('drivers:write', { switches: { simplex: true, tox: true } }), true);
    assert.deepEqual(transportIds(await h.value('chat:overview')), ['simplex']);
    await h.value('session:lock');
    await h.host.close();
  }
  assert.deepEqual(await switchesOf(dirs.alice), { v: 1, drivers: { simplex: true, tox: true } });

  alice = await startHost(t, nets, dirs.alice);
  bob = await startHost(t, nets, dirs.bob);
  assert.equal(await alice.value('profile:unlock', { pin: PINS.alice }), true);
  assert.equal(await bob.value('profile:unlock', { pin: PINS.bob }), true);
  assert.deepEqual(transportIds(await alice.value('chat:overview')), ['simplex', 'tox']);
  await quiet(nets, alice, bob);

  const added = await alice.value('chat:add', { toxId: (await bob.value('chat:overview')).myToxId, name: 'Bob on Tox' });
  assert.equal(added.transport, 'tox');
  const request = await waitFor(nets, [alice, bob], async () => (await bob.value('chat:overview')).requests.at(-1));
  assert.equal(request.transport, 'tox');
  const accepted = await bob.value('chat:accept', { publicKey: request.publicKey, name: 'Alice on Tox' });
  const toxIds = { alice: added.id, bob: accepted.id };
  await quiet(nets, alice, bob);

  const contacts = (await alice.value('chat:overview')).contacts.map(({ id, transport }) => [id, transport]).sort();
  assert.deepEqual(contacts, [[simplexIds.alice, 'simplex'], [toxIds.alice, 'tox']].sort());
  assert.equal((await alice.value('chat:overview')).policy.newContactTransport, 'simplex');
  await assert.rejects(fs.access(path.join(dirs.alice, POLICY_FILE)));

  await chat(nets, alice, bob, toxIds.alice, toxIds.bob, 'over Tox');
  await chat(nets, bob, alice, toxIds.bob, toxIds.alice, 'back over Tox');
  await chat(nets, alice, bob, simplexIds.alice, simplexIds.bob, 'still over SimpleX');
  await chat(nets, bob, alice, simplexIds.bob, simplexIds.alice, 'back over SimpleX');
  const toxHistory = (await alice.value('chat:history', { contactId: toxIds.alice })).map((l) => l.text);
  assert.ok(!toxHistory.includes('over SimpleX') && !toxHistory.includes('still over SimpleX'));
});

test('a profile created in the Direct half runs both networks; unlocked into the Tor half it runs both networks, built with the proxy flags', async (t) => {
  const nets = fakeNetworks();
  const dataDir = await tempDir();
  const alice = await startHost(t, nets, dataDir, { halves: true });
  assert.deepEqual((await alice.value('app:state')).halves, ['direct', 'tor']);
  assert.equal(await alice.value('profile:create', { pin: PINS.alice, confirm: PINS.alice, half: 'direct' }), true);
  const direct = await alice.value('chat:overview');
  assert.equal(direct.half, 'direct');
  assert.deepEqual(transportIds(direct), ['simplex', 'tox']);

  await alice.value('session:lock');
  assert.equal(await alice.value('profile:unlock', { pin: PINS.alice, half: 'tor' }), true);
  const tor = await alice.value('chat:overview');
  assert.equal(tor.half, 'tor');
  assert.equal(tor.network.mode, 'tor');
  assert.deepEqual(transportIds(tor), ['simplex', 'tox']);
  assert.deepEqual(alice.built, [
    { id: 'simplex', network: {} }, { id: 'tox', network: {} },
    { id: 'simplex', network: TOR_FLAGS }, { id: 'tox', network: TOR_FLAGS },
  ]);
});

test('a Tox contact that accepts a relay route joins a SimpleX group, and the group chats over SimpleX', async (t) => {
  const nets = fakeNetworks();
  const dirs = { alice: await tempDir(), bob: await tempDir() };
  const both = { simplex: true, tox: true };
  const alice = await startHost(t, nets, dirs.alice);
  const bob = await startHost(t, nets, dirs.bob);
  assert.equal(await alice.value('profile:create', { pin: PINS.alice, confirm: PINS.alice, switches: both }), true);
  assert.equal(await bob.value('profile:create', { pin: PINS.bob, confirm: PINS.bob, switches: both }), true);
  await quiet(nets, alice, bob);
  const added = await alice.value('chat:add', { toxId: (await bob.value('chat:overview')).myToxId, name: 'Bob' });
  const request = await waitFor(nets, [alice, bob], async () => (await bob.value('chat:overview')).requests.at(-1));
  const accepted = await bob.value('chat:accept', { publicKey: request.publicKey, name: 'Alice' });
  await waitFor(nets, [alice, bob], async () => (await alice.value('chat:overview')).contacts
    .find((c) => c.id === added.id && c.handshake === 'complete'));

  await alice.value('chat:offer-route', { contactId: added.id, transport: 'simplex' });
  await waitFor(nets, [alice, bob], async () => (await bob.value('chat:overview')).contacts.find((c) => c.id === accepted.id)?.routeOffer);
  await bob.value('chat:accept-route', { contactId: accepted.id });
  const twoRouted = await waitFor(nets, [alice, bob], async () => (await alice.value('chat:overview')).contacts
    .find((c) => c.id === added.id && c.routes.length === 2));
  assert.equal(twoRouted.transport, 'tox');
  assert.equal(twoRouted.routePolicy, 'auto');

  const group = await alice.value('group:create', { name: 'Relay crew', transport: 'simplex' });
  assert.equal(group.transport, 'simplex');
  await alice.value('group:invite', { groupId: group.id, contactId: added.id });
  const invited = await waitFor(nets, [alice, bob], async () => (await bob.value('chat:overview')).groups.find((g) => g.name === 'Relay crew'));
  assert.equal(invited.transport, 'simplex');
  await bob.value('group:accept', { groupId: invited.id });
  await quiet(nets, alice, bob);
  await alice.value('group:send', { groupId: group.id, text: 'hello crew' });
  const line = await waitFor(nets, [alice, bob], async () => (await bob.value('group:history', { groupId: invited.id }))
    .find((l) => l.kind === 'in' && l.text === 'hello crew'));
  assert.equal(line.text, 'hello crew');
});
