import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { startEngine, NOT_RUNNING, CROSS_NETWORK } from '../../src/engine/engine.js';
import { encodeMessageWire } from '../../lib/phoenician-core/js/core/message.js';
import { COMPACT64 } from '../../lib/phoenician-core/js/lib/wire-text.js';
import { encodeGroupFrame } from '../../lib/phoenician-core/js/core/group.js';
import { imageMaxBytes } from '../../src/engine/media.js';
import { tempDir, slotPath } from '../helpers.mjs';
import { png, withCapabilities } from '../desktop/helpers.mjs';
import { makeUser, record, restart } from './helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const CALLS = ['address', 'addById', 'acceptRequest', 'declineRequest', 'createInvitation', 'connect', 'remove', 'sendText', 'sendHandshake', 'fileSend', 'fileControl'];

function makeNets({ samePrefix = false } = {}) {
  return {
    tox: createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: samePrefix ? 'fake' : 'tox' }),
    simplex: createFakeDriverNetwork({
      id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: samePrefix ? 'fake' : 'simplex',
    }),
  };
}

function watched(driver, { onOpen = () => {} } = {}) {
  const calls = [];
  const connections = [];
  const wrapped = Object.freeze({
    ...driver,
    open(context) {
      const connection = driver.open(context);
      for (const name of CALLS) {
        const call = connection[name].bind(connection);
        connection[name] = (...given) => {
          calls.push(name);
          return call(...given);
        };
      }
      connections.push(connection);
      onOpen(connection);
      return connection;
    },
  });
  return { driver: wrapped, calls, connections };
}

async function settleAll(nets, engines) {
  const wire = () => nets.reduce((n, net) => n + net.wire.length, 0);
  let quiet = 0;
  for (let round = 0; round < 200 && quiet < 2; round += 1) {
    const before = wire();
    for (const net of nets) await net.settle();
    await Promise.all(engines.map((e) => e.idle()));
    quiet = wire() === before ? quiet + 1 : 0;
  }
  if (quiet < 2) throw new Error('networks did not settle');
}

async function befriendOnTox(run, a, b) {
  const added = await a.engine.addFriend(await b.engine.myToxId('tox'), 'Bob on tox', 'tox');
  await run();
  const request = b.engine.pendingRequests().find((r) => r.transport === 'tox');
  const accepted = await b.engine.acceptRequest(request.requester, 'Alice on tox');
  await run();
  return { aId: added.id, bId: accepted.id };
}

async function befriendOnSimplex(run, a, b) {
  const { contact, link } = await a.engine.createInvitation('Bob on simplex', 'simplex');
  const connected = await b.engine.addContact(link, 'Alice on simplex', 'simplex');
  await run();
  return { aId: contact.id, bId: connected.id };
}

async function twoUsers(t, { order = ['tox', 'simplex'], samePrefix = false, wrap = {} } = {}) {
  const nets = makeNets({ samePrefix });
  const driversFor = (who) => order.map((id) => (wrap[who]?.[id] ?? nets[id].driver));
  const alice = await makeUser(t, nets.tox, { drivers: driversFor('alice') });
  const bob = await makeUser(t, nets.tox, { drivers: driversFor('bob') });
  const run = () => settleAll([nets.tox, nets.simplex], [alice.engine, bob.engine]);
  await run();
  return {
    nets, alice, bob, run,
  };
}

async function linkedTwice(t, options) {
  const users = await twoUsers(t, options);
  const tox = await befriendOnTox(users.run, users.alice, users.bob);
  const simplex = await befriendOnSimplex(users.run, users.alice, users.bob);
  return { ...users, tox, simplex };
}

const viewOf = async (user, id) => (await user.engine.contacts()).find((c) => c.id === id);

for (const order of [['tox', 'simplex'], ['simplex', 'tox']]) {
  test(`two users with both drivers chat on each network (${order.join(' then ')})`, async (t) => {
    const {
      nets, alice, bob, run, tox, simplex,
    } = await linkedTwice(t, { order });
    assert.deepEqual(alice.engine.transports().map((d) => [d.id, d.running]), order.map((id) => [id, true]));
    assert.equal((await viewOf(alice, tox.aId)).transport, 'tox');
    assert.equal((await viewOf(alice, simplex.aId)).transport, 'simplex');
    assert.equal((await viewOf(bob, tox.bId)).transport, 'tox');
    assert.equal((await viewOf(bob, simplex.bId)).transport, 'simplex');
    for (const view of await alice.engine.contacts()) assert.equal(view.handshake, 'complete');
    assert.equal((await viewOf(alice, tox.aId)).online, true);
    assert.equal((await viewOf(alice, simplex.aId)).ready, true);

    const toxWire = nets.tox.wire.length;
    const simplexWire = nets.simplex.wire.length;
    await alice.engine.send(tox.aId, 'over tox');
    await run();
    assert.equal(nets.simplex.wire.length, simplexWire);
    await alice.engine.send(simplex.aId, 'over simplex');
    await bob.engine.send(simplex.bId, 'back over simplex');
    await bob.engine.send(tox.bId, 'back over tox');
    await run();
    assert.ok(nets.tox.wire.length > toxWire);
    assert.ok(nets.simplex.wire.length > simplexWire);
    assert.deepEqual(bob.events.message.map((m) => [m.contactId, m.text]), [[tox.bId, 'over tox'], [simplex.bId, 'over simplex']]);
    assert.deepEqual(new Set(alice.events.message.map((m) => `${m.contactId}:${m.text}`)), new Set([`${simplex.aId}:back over simplex`, `${tox.aId}:back over tox`]));
    assert.equal(alice.events.receipt.filter((r) => r.contactId === tox.aId).length, 1);
    assert.deepEqual(alice.events.warning, []);
    assert.deepEqual(bob.events.warning, []);
  });
}

test('images: each contact gets the cap of its own network, from an honest sender and a hostile peer', async (t) => {
  const {
    nets, alice, bob, run, tox, simplex,
  } = await linkedTwice(t, { order: ['simplex', 'tox'] });
  const toxCap = imageMaxBytes(nets.tox.driver);
  const simplexCap = imageMaxBytes(nets.simplex.driver);
  assert.ok(toxCap > simplexCap);

  await assert.rejects(alice.engine.sendImage(simplex.aId, png(simplexCap + 1)), { code: 'TOO_LARGE' });
  assert.ok((await alice.engine.sendImage(simplex.aId, png(simplexCap))).id);
  assert.ok((await alice.engine.sendImage(tox.aId, png(simplexCap + 1))).id);
  await run();
  assert.deepEqual(bob.events.imageAnnounced.map((e) => [e.contactId, e.bytes]).sort(), [[simplex.bId, simplexCap], [tox.bId, simplexCap + 1]].sort());

  const announce = (id) => `m1${JSON.stringify({
    t: 'a', id, mime: 'image/png', bytes: simplexCap + 1, w: 40, h: 30, k: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
  })}`;
  await bob.engine.send(simplex.bId, announce('A'.repeat(22)));
  await bob.engine.send(tox.bId, announce(`${'Q'.repeat(21)}A`));
  await run();
  assert.deepEqual(alice.events.warning.map((w) => [w.contactId, w.code]), [[simplex.aId, 'OVERSIZE_IMAGE']]);
  assert.deepEqual(alice.events.imageAnnounced.map((e) => [e.contactId, e.bytes]), [[tox.aId, simplexCap + 1]]);
});

test('a request carries its driver and is accepted on that driver only', async (t) => {
  const { alice, bob, run } = await twoUsers(t);
  await alice.engine.addFriend(await bob.engine.myToxId(), 'Bob', 'tox');
  await run();
  const [request] = bob.engine.pendingRequests();
  assert.equal(request.transport, 'tox');
  assert.equal(bob.events.request[0].transport, 'tox');
  await assert.rejects(bob.engine.acceptRequest(request.requester, 'Alice', 'simplex'), /No such pending request/);
  const view = await bob.engine.acceptRequest(request.requester, 'Alice');
  assert.equal(view.transport, 'tox');
});

test('add, invite and connect default to the first switched-on driver with the capability', async (t) => {
  const { alice, bob } = await twoUsers(t, { order: ['simplex', 'tox'] });
  const added = await alice.engine.addFriend(await bob.engine.myAddress('tox'), 'Bob', 'tox');
  assert.equal(added.transport, 'tox');
  const { contact } = await alice.engine.createInvitation('Carol');
  assert.equal(contact.transport, 'simplex');
  await assert.rejects(alice.engine.createInvitation('Dan', 'nowhere'), /No such network/);
  assert.ok((await alice.engine.myAddress()).startsWith('simplex:'));
  assert.ok((await alice.engine.myAddress('tox')).startsWith('tox:'));
});

for (const samePrefix of [false, true]) {
  const label = samePrefix ? ' (both drivers read the same contact fields)' : '';
  test(`a Tox contact and a SimpleX contact of one user cannot be told to be the same person${label}`, async (t) => {
    const {
      nets, alice, bob, run, tox, simplex,
    } = await linkedTwice(t, { samePrefix });
    const aliceTox = nets.tox.pubOf({ identity: alice.session.identity('tox') });
    const aliceSimplex = nets.simplex.pubOf({ identity: alice.session.identity('simplex') });
    const bobTox = nets.tox.pubOf({ identity: bob.session.identity('tox') });
    const bobSimplex = nets.simplex.pubOf({ identity: bob.session.identity('simplex') });
    assert.equal(new Set([aliceTox, aliceSimplex, bobTox, bobSimplex]).size, 4);

    const toxView = await viewOf(alice, tox.aId);
    const simplexView = await viewOf(alice, simplex.aId);
    assert.notEqual(toxView.pseudonym, simplexView.pseudonym);
    assert.ok(!JSON.stringify(toxView).includes(bobSimplex));
    assert.ok(!JSON.stringify(simplexView).includes(bobTox));

    const seen = [];
    for (const name of Object.keys(alice.events)) alice.engine.on(name, (event) => seen.push(JSON.stringify(event)));
    const simplexWire = nets.simplex.wire.length;
    await bob.engine.send(tox.bId, 'tox only');
    const group = await alice.engine.createGroup('Tox group');
    await alice.engine.inviteToGroup(group.id, tox.aId);
    await run();
    await bob.engine.acceptGroupInvite(bob.events.group.at(-1).group.id);
    await run();
    await bob.engine.sendGroup(group.id, 'group on tox');
    await alice.engine.sendReaction(tox.aId, alice.events.message.at(-1).target, 'heart');
    await run();
    assert.equal(nets.simplex.wire.length, simplexWire, 'nothing crossed the SimpleX network');
    assert.ok(seen.length > 0);
    for (const event of seen) {
      for (const other of [simplex.aId, bobSimplex, aliceSimplex]) assert.ok(!event.includes(other), event);
    }

    const toxWire = nets.tox.wire.length;
    seen.length = 0;
    await bob.engine.send(simplex.bId, 'simplex only');
    await alice.engine.send(simplex.aId, 'answer on simplex');
    await run();
    assert.equal(nets.tox.wire.length, toxWire, 'nothing crossed the Tox network');
    for (const event of seen) {
      for (const other of [tox.aId, bobTox, aliceTox]) assert.ok(!event.includes(other), event);
    }
  });

  test(`a hostile peer on one network cannot reach a contact or a call on the other${label}`, async (t) => {
    const nets = makeNets({ samePrefix });
    const simplexWatch = watched(nets.simplex.driver);
    const alice = await makeUser(t, nets.tox, { drivers: [nets.tox.driver, simplexWatch.driver] });
    const bob = await makeUser(t, nets.tox, { drivers: [nets.tox.driver, nets.simplex.driver] });
    const run = () => settleAll([nets.tox, nets.simplex], [alice.engine, bob.engine]);
    const simplex = await befriendOnSimplex(run, alice, bob);
    const bobSimplex = nets.simplex.pubOf({ identity: bob.session.identity('simplex') });
    const aliceTox = nets.tox.pubOf({ identity: alice.session.identity('tox') });
    const { wire } = await encodeMessageWire({
      contact: await bob.session.store.getContact(simplex.bId), message: 'sealed for simplex', now: Date.now(), ring: bob.session.ring.get(),
    });
    const callsBefore = simplexWatch.calls.length;
    const warningsBefore = alice.events.warning.length;
    nets.tox.inject(bobSimplex, aliceTox, COMPACT64.encode(wire));
    nets.tox.inject(bobSimplex, aliceTox, 'not even sealed');
    await run();
    assert.deepEqual(alice.events.message, []);
    assert.equal(alice.events.warning.length, warningsBefore);
    assert.deepEqual(simplexWatch.calls.slice(callsBefore), []);
    assert.equal((await alice.session.store.getContact(simplex.aId)).transport, 'simplex');
  });
}

test('a contact\'s transport is never changed by a peer or by driver fields', async (t) => {
  const nets = makeNets();
  const toxWatch = watched(nets.tox.driver);
  const alice = await makeUser(t, nets.tox, { drivers: [toxWatch.driver, nets.simplex.driver] });
  const bob = await makeUser(t, nets.tox, { drivers: [nets.tox.driver, nets.simplex.driver] });
  const run = () => settleAll([nets.tox, nets.simplex], [alice.engine, bob.engine]);
  const tox = await befriendOnTox(run, alice, bob);
  const ref = (await alice.session.store.getContact(tox.aId)).toxRef;
  const [connection] = toxWatch.connections;
  connection.emit('reachable', { ref, reachable: true, fields: { transport: 'simplex', toxPending: null } });
  connection.emit('linked', { pending: null, ref, fields: { transport: 'simplex' } });
  connection.emit('request', { request: 'f'.repeat(32), view: { requester: 'f'.repeat(32), transport: 'simplex' } });
  await bob.engine.send(tox.bId, 'hello');
  nets.tox.inject(nets.tox.pubOf({ identity: bob.session.identity('tox') }), nets.tox.pubOf({ identity: alice.session.identity('tox') }), '\u{10900}garbage');
  await run();
  assert.equal((await alice.session.store.getContact(tox.aId)).transport, 'tox');
  assert.equal((await viewOf(alice, tox.aId)).transport, 'tox');
  assert.deepEqual(alice.engine.pendingRequests().map((r) => r.transport), ['tox']);
});

test('a contact stored without transport is the driver whose fields it has, and keeps no new write until it changes', async (t) => {
  const { alice, bob, run } = await twoUsers(t);
  const tox = await befriendOnTox(run, alice, bob);
  const simplex = await befriendOnSimplex(run, alice, bob);
  for (const id of [tox.aId, simplex.aId]) {
    const { transport, ...rest } = await alice.session.store.getContact(id);
    await alice.session.store.deleteContact(id);
    await alice.session.store.addContact(rest);
  }
  assert.equal((await viewOf(alice, tox.aId)).transport, 'tox');
  assert.equal((await viewOf(alice, simplex.aId)).transport, 'simplex');
  assert.equal((await alice.session.store.getContact(tox.aId)).transport, undefined);
  await alice.engine.setRetention(tox.aId, 'forever');
  assert.equal((await alice.session.store.getContact(tox.aId)).transport, 'tox');
  assert.equal((await alice.session.store.getContact(simplex.aId)).transport, undefined);
});

test('a driver that throws at start leaves the other network working', async (t) => {
  const nets = makeNets();
  const broken = Object.freeze({
    ...nets.simplex.driver,
    open(context) {
      const connection = nets.simplex.driver.open(context);
      connection.start = async () => { throw new Error('libsimplex missing'); };
      return connection;
    },
  });
  const alice = await makeUser(t, nets.tox, { drivers: [nets.tox.driver, broken] });
  const bob = await makeUser(t, nets.tox, { drivers: [nets.tox.driver] });
  const run = () => settleAll([nets.tox, nets.simplex], [alice.engine, bob.engine]);
  assert.deepEqual(alice.engine.transports().map((d) => [d.id, d.running, d.online]), [['tox', true, true], ['simplex', false, false]]);
  const tox = await befriendOnTox(run, alice, bob);
  await bob.engine.send(tox.bId, 'still here');
  await run();
  assert.deepEqual(alice.events.message.map((m) => m.text), ['still here']);
  await assert.rejects(alice.engine.createInvitation('Carol', 'simplex'), new RegExp(NOT_RUNNING));
  assert.equal(alice.engine.online, true);
});

test('the own Tox ID comes from a running addById network, never from another network', async (t) => {
  const nets = makeNets();
  const simplex = withCapabilities(nets.simplex.driver, { addById: false });
  const broken = Object.freeze({
    ...nets.tox.driver,
    open(context) {
      const connection = nets.tox.driver.open(context);
      connection.start = async () => { throw new Error('toxcore missing'); };
      return connection;
    },
  });
  const both = await makeUser(t, nets.tox, { drivers: [simplex, nets.tox.driver] });
  assert.ok((await both.engine.myToxId()).startsWith('tox:'));
  const toxFailed = await makeUser(t, nets.tox, { drivers: [broken, simplex] });
  await assert.rejects(toxFailed.engine.myToxId(), new RegExp(NOT_RUNNING));
  assert.ok((await toxFailed.engine.myAddress()).startsWith('simplex:'));
});

test('startEngine fails when every driver fails to start, as one driver always did', async () => {
  const nets = makeNets();
  const failing = (driver) => Object.freeze({
    ...driver,
    open(context) {
      const connection = driver.open(context);
      connection.start = async () => { throw new Error('cannot start'); };
      return connection;
    },
  });
  const drivers = [failing(nets.tox.driver), failing(nets.simplex.driver)];
  const profiles = await openSlotProfiles(await tempDir(), { drivers });
  const session = await profiles.create({ normalPin: 'normal-pin-1', duressPin: null, name: 'Me' });
  await assert.rejects(startEngine({ session, drivers }), /cannot start/);
  session.lock();
  await profiles.close();
});

test('a driver that throws on every send, or never reaches anyone, leaves the other network working', async (t) => {
  const deaf = (driver) => Object.freeze({
    ...driver,
    open(context) {
      const connection = driver.open(context);
      const emit = connection.emit.bind(connection);
      connection.emit = (name, event) => (name === 'reachable' ? false : emit(name, event));
      return connection;
    },
  });
  const nets = makeNets();
  const alice = await makeUser(t, nets.tox, { drivers: [deaf(nets.tox.driver), nets.simplex.driver] });
  const bob = await makeUser(t, nets.tox, { drivers: [nets.tox.driver, nets.simplex.driver] });
  const run = () => settleAll([nets.tox, nets.simplex], [alice.engine, bob.engine]);
  const added = await alice.engine.addFriend(await bob.engine.myToxId('tox'), 'Bob', 'tox');
  await run();
  await bob.engine.acceptRequest(bob.engine.pendingRequests()[0].requester, 'Alice');
  const simplex = await befriendOnSimplex(run, alice, bob);
  await assert.rejects(alice.engine.send(added.id, 'waits'), /handshake/);
  await alice.engine.send(simplex.aId, 'goes');
  await run();
  assert.deepEqual(bob.events.message.map((m) => m.text), ['goes']);

  nets.simplex.refuse({ identity: alice.session.identity('simplex') }, true);
  await alice.engine.send(simplex.aId, 'refused');
  await run();
  assert.equal(alice.events.warning.filter((w) => w.code === 'SEND_FAILED').length, 1);
  assert.equal((await viewOf(alice, added.id)).online, false);
});

test('a driver that crashes leaves the other network working and says so once', async (t) => {
  const { nets, alice, bob, run, tox, simplex } = await linkedTwice(t);
  nets.tox.crash({ identity: alice.session.identity('tox') });
  await run();
  assert.deepEqual(alice.events.warning.map((w) => w.code), ['DRIVER_FAILED']);
  assert.deepEqual(Object.keys(alice.events.warning[0]), ['code']);
  assert.deepEqual(alice.engine.transports().map((d) => [d.id, d.running]), [['tox', false], ['simplex', true]]);
  assert.equal((await viewOf(alice, tox.aId)).online, false);
  assert.ok(alice.events.presence.some((p) => p.contactId === tox.aId && p.online === false));
  await bob.engine.send(simplex.bId, 'after the crash');
  await run();
  assert.equal(alice.events.message.at(-1).text, 'after the crash');
  await assert.rejects(alice.engine.myAddress('tox'), new RegExp(NOT_RUNNING));
  assert.equal((await alice.engine.send(tox.aId, 'kept')).status, 'queued');
  assert.equal(alice.engine.online, true);
});

test('a driver that is switched off leaves its contacts shown and the other network working', async (t) => {
  const { nets, alice, bob, run, tox } = await linkedTwice(t);
  const dataDir = alice.dataDir;
  await alice.shutdown();
  const profiles = await openSlotProfiles(dataDir, { drivers: [nets.tox.driver, nets.simplex.driver] });
  const { session } = await profiles.unlock(alice.pin);
  const engine = await startEngine({ session, drivers: [nets.simplex.driver], switchedOff: [nets.tox.driver] });
  t.after(async () => {
    await engine.stop().catch(() => {});
    session.lock();
    await profiles.close();
  });
  const events = record(engine);
  const views = await engine.contacts();
  assert.deepEqual(views.map((v) => v.transport).sort(), ['simplex', 'tox']);
  assert.equal(views.find((v) => v.id === tox.aId).online, false);
  assert.deepEqual(engine.transports().map((d) => d.id), ['simplex']);
  await assert.rejects(engine.myAddress('tox'), /No such network/);
  const simplexId = views.find((v) => v.transport === 'simplex').id;
  await settleAll([nets.simplex], [engine, bob.engine]);
  await bob.engine.send((await bob.engine.contacts()).find((c) => c.transport === 'simplex').id, 'tox is off');
  await run();
  await settleAll([nets.simplex], [engine, bob.engine]);
  assert.deepEqual(events.message.map((m) => [m.contactId, m.text]), [[simplexId, 'tox is off']]);
});

test('a group stays on one network: a member from another is refused', async (t) => {
  const {
    nets, alice, bob, run, tox, simplex,
  } = await linkedTwice(t);
  const group = await alice.engine.createGroup('Tox friends');
  await alice.engine.inviteToGroup(group.id, tox.aId);
  await assert.rejects(alice.engine.inviteToGroup(group.id, simplex.aId), new RegExp(CROSS_NETWORK));
  await assert.rejects(alice.engine.proposeToGroup(group.id, { contactId: simplex.aId }), new RegExp(CROSS_NETWORK));
  await run();
  const invitation = bob.events.group.at(-1).group;
  await bob.engine.acceptGroupInvite(invitation.id);
  await run();

  const frame = encodeGroupFrame({
    k: 'msg', g: group.id, n: 99, t: 'sent over the other network',
  });
  const { wire } = await encodeMessageWire({
    contact: await bob.session.store.getContact(simplex.bId), message: frame, now: Date.now(), ring: bob.session.ring.get(),
  });
  const groupMessages = alice.events.groupMessage.length;
  nets.simplex.inject({ identity: bob.session.identity('simplex') }, { identity: alice.session.identity('simplex') }, COMPACT64.encode(wire));
  await run();
  assert.equal(alice.events.groupMessage.length, groupMessages);
  const refused = alice.events.warning.filter((w) => w.code === 'CROSS_NETWORK');
  assert.equal(refused.length, 1);
  assert.equal(refused[0].groupId, group.id);
  assert.equal(refused[0].contactId, simplex.aId);
});

test('a group stays in one half: the other half\'s groups and contacts are unknown to it', async (t) => {
  const nets = makeNets();
  const drivers = [nets.tox.driver, nets.simplex.driver];
  const alice = await makeUser(t, nets.tox, { drivers, half: 'direct' });
  const bob = await makeUser(t, nets.tox, { drivers });
  const run = () => settleAll([nets.tox, nets.simplex], [alice.engine, bob.engine]);
  await run();
  const { aId } = await befriendOnTox(run, alice, bob);
  const directGroup = await alice.engine.createGroup('Direct friends');

  const tor = await restart(t, nets.tox, alice, alice.pin, { drivers, half: 'tor' });
  assert.deepEqual(await tor.engine.groups(), []);
  await assert.rejects(tor.engine.inviteToGroup(directGroup.id, aId), /No such group/);
  await assert.rejects(tor.engine.groupHistory(directGroup.id), /No such group/);
  const torGroup = await tor.engine.createGroup('Tor friends');
  await assert.rejects(tor.engine.inviteToGroup(torGroup.id, aId), /No such contact/);
  assert.deepEqual(tor.session.groups.map((g) => [g.id, g.half]).sort(), [[directGroup.id, 'direct'], [torGroup.id, 'tor']].sort());

  const direct = await restart(t, nets.tox, tor, tor.pin, { drivers, half: 'direct' });
  assert.deepEqual((await direct.engine.groups()).map((g) => g.id), [directGroup.id]);
});

test('with two drivers engine start adds no slot write to an unlock', async (t) => {
  const nets = makeNets();
  const drivers = [nets.tox.driver, nets.simplex.driver];
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers });
  const created = await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1', name: 'Me' });
  const slotId = created.slotId;
  created.lock();
  const seen = {};
  for (const pin of ['normal-pin-1', 'duress-pin-1']) {
    const { session } = await profiles.unlock(pin);
    const afterUnlock = await fs.readFile(slotPath(dataDir, slotId), 'utf8');
    const engine = await startEngine({ session, drivers });
    await engine.idle();
    const afterStart = await fs.readFile(slotPath(dataDir, slotId), 'utf8');
    assert.equal(afterStart, afterUnlock, pin);
    seen[pin] = {
      transports: engine.transports().map((d) => [d.id, d.running]),
      contacts: await engine.contacts(),
      requests: engine.pendingRequests(),
      fields: Object.keys(JSON.parse(afterUnlock)).sort(),
      size: afterUnlock.length - String(JSON.parse(afterUnlock).seq).length,
    };
    await engine.stop();
    session.lock();
  }
  await profiles.close();
  const [normal, duress] = Object.values(seen);
  assert.deepEqual(normal.transports, duress.transports);
  assert.deepEqual(normal.contacts, duress.contacts);
  assert.deepEqual(normal.requests, duress.requests);
  assert.deepEqual(normal.fields, duress.fields);
  assert.equal(normal.size, duress.size);
});
