import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import {
  startEngine, NO_SUCH_NETWORK, ROUTE_POLICIES, CROSS_NETWORK, RECEIPT_FALLBACK_MS,
} from '../../src/engine/engine.js';
import { encodeGroupFrame } from '../../lib/phoenician-core/js/core/group.js';
import { encodeMessageWire } from '../../lib/phoenician-core/js/core/message.js';
import { COMPACT64 } from '../../lib/phoenician-core/js/lib/wire-text.js';
import { encodeRouteOffer, ROUTE_FRAME_PREFIX } from '../../lib/phoenician-core/js/core/route.js';
import { tempDir, slotPath } from '../helpers.mjs';
import {
  makeUser, restart, rawPeer, holdTimers, advance,
} from './helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

function makeNets() {
  return {
    tox: createFakeDriverNetwork({
      id: 'tox', recordBytes: 4096, prefix: 'tox', invite: false,
    }),
    simplex: createFakeDriverNetwork({
      id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
    }),
  };
}

function captured(driver) {
  const connections = [];
  const sends = [];
  const wrapped = Object.freeze({
    ...driver,
    open(context) {
      const connection = driver.open(context);
      const sendText = connection.sendText.bind(connection);
      connection.sendText = async (ref, text) => {
        const result = await sendText(ref, text);
        sends.push({ ref, receiptId: result?.receiptId });
        return result;
      };
      connections.push(connection);
      return connection;
    },
  });
  return { driver: wrapped, connections, sends };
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

const pubOf = (address) => address.slice(address.indexOf(':') + 1);
const viewOf = async (user, id) => (await user.engine.contacts()).find((c) => c.id === id);

async function onTox(t, { nets = makeNets(), drivers = {}, options = {} } = {}) {
  const driversOf = (who) => [drivers[who]?.tox ?? nets.tox.driver, drivers[who]?.simplex ?? nets.simplex.driver];
  const alice = await makeUser(t, nets.tox, { drivers: driversOf('alice'), ...options });
  const bob = await makeUser(t, nets.tox, { drivers: driversOf('bob'), ...options });
  const run = () => settleAll([nets.tox, nets.simplex], [alice.engine, bob.engine]);
  await run();
  const added = await alice.engine.addFriend(await bob.engine.myToxId('tox'), 'Bob', 'tox');
  await run();
  const request = bob.engine.pendingRequests().find((r) => r.transport === 'tox');
  const accepted = await bob.engine.acceptRequest(request.requester, 'Alice', 'tox');
  await run();
  for (const user of [alice, bob]) {
    user.events.routeOffered = [];
    user.events.routeAdded = [];
    user.engine.on('routeOffered', (e) => user.events.routeOffered.push(e));
    user.engine.on('routeAdded', (e) => user.events.routeAdded.push(e));
  }
  const pubs = {
    alice: pubOf(await alice.engine.myToxId('tox')),
    bob: pubOf(await bob.engine.myToxId('tox')),
  };
  return {
    nets, alice, bob, run, aId: added.id, bId: accepted.id, pubs,
  };
}

async function onSimplex(t, { nets = makeNets(), options = {} } = {}) {
  const drivers = [nets.simplex.driver, nets.tox.driver];
  const alice = await makeUser(t, nets.simplex, { drivers, ...options });
  const bob = await makeUser(t, nets.simplex, { drivers, ...options });
  const run = () => settleAll([nets.tox, nets.simplex], [alice.engine, bob.engine]);
  await run();
  const added = await alice.engine.addFriend(await bob.engine.myToxId('simplex'), 'Bob', 'simplex');
  await run();
  const request = bob.engine.pendingRequests().find((r) => r.transport === 'simplex');
  const accepted = await bob.engine.acceptRequest(request.requester, 'Alice', 'simplex');
  await run();
  for (const user of [alice, bob]) {
    for (const seen of Object.values(user.events)) seen.length = 0;
    user.events.routeOffered = [];
    user.events.routeAdded = [];
    user.engine.on('routeOffered', (e) => user.events.routeOffered.push(e));
    user.engine.on('routeAdded', (e) => user.events.routeAdded.push(e));
  }
  const addresses = {
    alice: { tox: await alice.engine.myToxId('tox'), simplex: await alice.engine.myToxId('simplex') },
    bob: { tox: await bob.engine.myToxId('tox'), simplex: await bob.engine.myToxId('simplex') },
  };
  return {
    nets, alice, bob, run, aId: added.id, bId: accepted.id, addresses,
  };
}

async function bothRoutes(t, options) {
  const users = await onTox(t, options);
  await users.alice.engine.offerRoute(users.aId, 'simplex');
  await users.run();
  await users.bob.engine.acceptRouteOffer(users.bId);
  await users.run();
  for (const { events } of [users.alice, users.bob]) for (const seen of Object.values(events)) seen.length = 0;
  return users;
}

async function sealAs(user, contactId, message) {
  const contact = await user.session.store.getContact(contactId);
  const { wire } = await encodeMessageWire({
    contact, message, now: Date.now(), ring: user.session.ring.get(),
  });
  return COMPACT64.encode(wire);
}

const routesOf = (messages) => messages.map((m) => [m.text, m.route]);

test('a route offer is held until the user accepts it, then both routes carry messages', async (t) => {
  const {
    nets, alice, bob, run, aId, bId,
  } = await onTox(t);
  const simplexBefore = nets.simplex.wire.length;
  const offered = await alice.engine.offerRoute(aId, 'simplex');
  assert.deepEqual(offered.routes, ['tox']);
  assert.deepEqual(offered.outgoingRouteOffer, { transport: 'simplex' });
  await run();

  assert.deepEqual(bob.events.routeOffered, [{ contactId: bId, transport: 'simplex' }]);
  const held = await viewOf(bob, bId);
  assert.deepEqual(held.routes, ['tox']);
  assert.deepEqual(held.routeOffer, { transport: 'simplex' });
  assert.equal(nets.simplex.wire.length, simplexBefore);
  assert.deepEqual(bob.events.message, []);
  assert.deepEqual(bob.events.routeAdded, []);

  await bob.engine.acceptRouteOffer(bId);
  await run();
  assert.deepEqual(alice.events.routeAdded, [{ contactId: aId, transport: 'simplex' }]);
  assert.deepEqual(bob.events.routeAdded, [{ contactId: bId, transport: 'simplex' }]);
  assert.deepEqual((await viewOf(alice, aId)).routes, ['tox', 'simplex']);
  assert.equal((await viewOf(alice, aId)).outgoingRouteOffer, null);
  const added = await viewOf(bob, bId);
  assert.deepEqual(added.routes, ['tox', 'simplex']);
  assert.equal(added.routeOffer, null);
  assert.equal(added.transport, 'tox');
  assert.equal(added.routePolicy, 'simplex');

  await alice.engine.setRoutePolicy(aId, 'tox');
  await alice.engine.send(aId, 'direct');
  await run();
  await alice.engine.setRoutePolicy(aId, 'simplex');
  const sent = await alice.engine.send(aId, 'relayed');
  await bob.engine.send(bId, 'back');
  await run();
  assert.equal(sent.route, 'simplex');
  assert.deepEqual(routesOf(bob.events.message), [['direct', 'tox'], ['relayed', 'simplex']]);
  assert.deepEqual(routesOf(alice.events.message), [['back', 'simplex']]);
  assert.deepEqual(alice.events.sent.slice(-2).map((s) => s.route), ['tox', 'simplex']);
  assert.deepEqual(alice.events.warning, []);
  assert.deepEqual(bob.events.warning, []);
});

test('a declined offer is dropped and nothing is sent back', async (t) => {
  const {
    nets, alice, bob, run, aId, bId,
  } = await onTox(t);
  await alice.engine.offerRoute(aId, 'simplex');
  await run();
  const toxBefore = nets.tox.wire.length;
  const view = await bob.engine.declineRouteOffer(bId);
  await run();
  assert.equal(view.routeOffer, null);
  assert.deepEqual(view.routes, ['tox']);
  assert.equal(nets.tox.wire.length, toxBefore);
  await assert.rejects(bob.engine.acceptRouteOffer(bId), /no route offer/);
});

test('with acceptSimplexOffer auto a SimpleX offer is accepted without being held; a Tox offer is still held', async (t) => {
  const relayed = await onTox(t, { options: { acceptSimplexOffer: 'auto' } });
  await relayed.alice.engine.offerRoute(relayed.aId, 'simplex');
  await relayed.run();
  assert.deepEqual(relayed.bob.events.routeOffered, []);
  const added = await viewOf(relayed.bob, relayed.bId);
  assert.deepEqual(added.routes, ['tox', 'simplex']);
  assert.equal(added.routeOffer, null);
  assert.deepEqual(relayed.alice.events.routeAdded, [{ contactId: relayed.aId, transport: 'simplex' }]);
  assert.deepEqual(relayed.bob.events.routeAdded, [{ contactId: relayed.bId, transport: 'simplex' }]);

  const direct = await onSimplex(t, { options: { acceptSimplexOffer: 'auto' } });
  await direct.alice.engine.offerRoute(direct.aId, 'tox');
  await direct.run();
  assert.deepEqual(direct.bob.events.routeOffered, [{ contactId: direct.bId, transport: 'tox' }]);
  const held = await viewOf(direct.bob, direct.bId);
  assert.deepEqual(held.routes, ['simplex']);
  assert.deepEqual(held.routeOffer, { transport: 'tox' });
});

test('the engine checks acceptSimplexOffer', async (t) => {
  await assert.rejects(makeUser(t, makeNets().tox, { acceptSimplexOffer: 'always' }), /acceptSimplexOffer is ask or auto/);
});

test('auto sends over Tox while the contact is reachable there, else over SimpleX', async (t) => {
  const {
    nets, alice, bob, run, aId, pubs,
  } = await bothRoutes(t);
  await alice.engine.setRoutePolicy(aId, 'auto');
  await alice.engine.send(aId, 'while online');
  await run();
  nets.tox.setOnline(pubs.bob, false);
  await run();
  await alice.engine.send(aId, 'while away');
  await run();
  nets.tox.setOnline(pubs.bob, true);
  await run();
  await alice.engine.send(aId, 'back again');
  await run();
  assert.deepEqual(routesOf(bob.events.message), [['while online', 'tox'], ['while away', 'simplex'], ['back again', 'tox']]);
  assert.equal(alice.events.receipt.length, 3);
});

test('under firstFallback ask, auto without consent sends through the relay even while the contact is reachable directly', async (t) => {
  const {
    alice, bob, run, aId,
  } = await bothRoutes(t, { options: { firstFallback: 'ask' } });
  await alice.engine.setRoutePolicy(aId, 'simplex');
  const view = await alice.engine.setRoutePolicy(aId, 'auto');
  assert.equal(view.fallbackConsent, false);
  assert.equal(view.fallbackPending, true);
  const sent = await alice.engine.send(aId, 'not yet agreed');
  await run();
  assert.equal(sent.route, 'simplex');
  assert.deepEqual(routesOf(bob.events.message), [['not yet agreed', 'simplex']]);
});

test('under firstFallback ask, auto with consent sends directly and falls back to the relay', async (t) => {
  const {
    nets, alice, bob, run, aId, pubs,
  } = await bothRoutes(t, { options: { firstFallback: 'ask' } });
  const view = await alice.engine.setRoutePolicy(aId, 'auto', { consent: true });
  assert.equal(view.fallbackConsent, true);
  assert.equal(view.fallbackPending, false);
  await alice.engine.send(aId, 'while online');
  await run();
  nets.tox.setOnline(pubs.bob, false);
  await run();
  await alice.engine.send(aId, 'while away');
  await run();
  assert.deepEqual(routesOf(bob.events.message), [['while online', 'tox'], ['while away', 'simplex']]);
});

test('under firstFallback silent, auto needs no consent and nothing is pending', async (t) => {
  const {
    alice, bob, run, aId,
  } = await bothRoutes(t, { options: { firstFallback: 'silent' } });
  const view = await alice.engine.setRoutePolicy(aId, 'auto');
  assert.equal(view.fallbackPending, false);
  await alice.engine.send(aId, 'direct');
  await run();
  assert.deepEqual(routesOf(bob.events.message), [['direct', 'tox']]);
});

test('choosing one route clears the fall-back consent, and consent is kept only for auto', async (t) => {
  const { alice, aId } = await bothRoutes(t, { options: { firstFallback: 'ask' } });
  await alice.engine.setRoutePolicy(aId, 'auto', { consent: true });
  const direct = await alice.engine.setRoutePolicy(aId, 'tox');
  assert.equal(direct.fallbackConsent, false);
  assert.equal((await alice.session.store.getContact(aId)).fallbackConsent, false);
  const relayed = await alice.engine.setRoutePolicy(aId, 'simplex', { consent: true });
  assert.equal(relayed.fallbackConsent, false);
  const again = await alice.engine.setRoutePolicy(aId, 'auto');
  assert.equal(again.fallbackPending, true);
  await assert.rejects(alice.engine.setRoutePolicy(aId, 'auto', { consent: 'yes' }), /consent/);
});

test('a contact on auto from the default without a recorded consent is pending until confirmed', async (t) => {
  const {
    alice, bob, run, aId,
  } = await bothRoutes(t, { options: { firstFallback: 'ask', routePolicyDefault: 'auto' } });
  await alice.session.store.updateContact(aId, { fallbackConsent: undefined });
  const view = await viewOf(alice, aId);
  assert.equal(view.routePolicy, 'auto');
  assert.equal(view.fallbackPending, true);
  await alice.engine.send(aId, 'before confirm');
  await run();
  const confirmed = await alice.engine.setRoutePolicy(aId, 'auto', { consent: true });
  assert.equal(confirmed.fallbackPending, false);
  await alice.engine.send(aId, 'after confirm');
  await run();
  assert.deepEqual(routesOf(bob.events.message), [['before confirm', 'simplex'], ['after confirm', 'tox']]);
});

test('adding a relay route records the fall-back consent on both sides, so auto from the default sends directly', async (t) => {
  const {
    nets, alice, bob, run, aId, bId, pubs,
  } = await bothRoutes(t, { options: { firstFallback: 'ask', routePolicyDefault: 'auto' } });
  for (const [user, id] of [[alice, aId], [bob, bId]]) {
    const view = await viewOf(user, id);
    assert.equal(view.routePolicy, 'auto');
    assert.equal(view.fallbackConsent, true);
    assert.equal(view.fallbackPending, false);
  }
  const sent = await alice.engine.send(aId, 'direct');
  await run();
  nets.tox.setOnline(pubs.bob, false);
  await run();
  await alice.engine.send(aId, 'relayed');
  await run();
  assert.equal(sent.route, 'tox');
  assert.deepEqual(routesOf(bob.events.message), [['direct', 'tox'], ['relayed', 'simplex']]);
});

test('adding a Tox route by address records the fall-back consent on both sides', async (t) => {
  const {
    alice, bob, run, aId, bId,
  } = await simplexContactWithTox(t, { options: { firstFallback: 'ask', routePolicyDefault: 'auto' } });
  for (const [user, id] of [[alice, aId], [bob, bId]]) {
    const view = await viewOf(user, id);
    assert.equal(view.routePolicy, 'auto');
    assert.equal(view.fallbackConsent, true);
    assert.equal(view.fallbackPending, false);
  }
  await alice.engine.send(aId, 'direct');
  await run();
  assert.deepEqual(routesOf(bob.events.message), [['direct', 'tox']]);
});

test('a waiting link offer can be cleared and offered again, and the new offer is the one that links', async (t) => {
  const {
    alice, bob, run, aId, bId,
  } = await onTox(t);
  await alice.engine.offerRoute(aId, 'simplex');
  await run();
  const cleared = await alice.engine.withdrawRouteOffer(aId);
  assert.equal(cleared.outgoingRouteOffer, null);
  assert.deepEqual(cleared.routes, ['tox']);

  await alice.engine.offerRoute(aId, 'simplex');
  await run();
  await bob.engine.acceptRouteOffer(bId);
  await run();
  assert.deepEqual((await viewOf(alice, aId)).routes, ['tox', 'simplex']);
  assert.deepEqual((await viewOf(bob, bId)).routes, ['tox', 'simplex']);
  assert.equal((await viewOf(alice, aId)).outgoingRouteOffer, null);
  assert.deepEqual(alice.events.warning, []);
});

test('an offer from the peer replaces our unanswered link offer on that network', async (t) => {
  const {
    alice, bob, run, aId, bId,
  } = await onTox(t);
  await alice.engine.offerRoute(aId, 'simplex');
  await run();
  await bob.engine.offerRoute(bId, 'simplex');
  await run();

  const mine = await viewOf(alice, aId);
  assert.equal(mine.outgoingRouteOffer, null);
  assert.deepEqual(mine.routes, ['tox']);
  assert.deepEqual(mine.routeOffer, { transport: 'simplex' });
  assert.deepEqual(alice.events.warning, []);

  await alice.engine.acceptRouteOffer(aId);
  await run();
  assert.deepEqual((await viewOf(alice, aId)).routes, ['tox', 'simplex']);
  assert.deepEqual((await viewOf(bob, bId)).routes, ['tox', 'simplex']);
  assert.equal((await viewOf(bob, bId)).outgoingRouteOffer, null);
  assert.equal((await viewOf(bob, bId)).routeOffer, null);
});

test('a stored route choice is kept when a route is added, and choosing auto again still needs the consent', async (t) => {
  const {
    alice, bob, run, aId, bId,
  } = await onTox(t, { options: { firstFallback: 'ask', routePolicyDefault: 'auto' } });
  await alice.engine.setRoutePolicy(aId, 'tox');
  await alice.engine.offerRoute(aId, 'simplex');
  await run();
  const kept = await viewOf(alice, aId);
  assert.equal(kept.routePolicy, 'tox');
  assert.deepEqual(kept.routes, ['tox']);
  await bob.engine.acceptRouteOffer(bId);
  await run();
  assert.deepEqual((await viewOf(alice, aId)).routes, ['tox', 'simplex']);
  await alice.engine.setRoutePolicy(aId, 'simplex');
  assert.equal((await alice.engine.setRoutePolicy(aId, 'auto')).fallbackPending, true);
  assert.deepEqual(bob.events.warning, []);
});

test('a declined or withdrawn Tox offer records no fall-back consent', async (t) => {
  const {
    alice, bob, run, aId, bId,
  } = await onSimplex(t, { options: { firstFallback: 'ask', routePolicyDefault: 'auto' } });
  await alice.engine.offerRoute(aId, 'tox');
  await run();
  await bob.engine.declineRouteOffer(bId);
  await run();
  await alice.engine.withdrawRouteOffer(aId);
  await run();
  assert.equal((await viewOf(alice, aId)).fallbackConsent, false);
  assert.equal((await viewOf(bob, bId)).fallbackConsent, false);
});

test('with a consent recorded by a route add engine start adds no slot write to an unlock', async (t) => {
  const users = await bothRoutes(t, { options: { firstFallback: 'ask', routePolicyDefault: 'auto' } });
  assert.equal((await users.alice.session.store.getContact(users.aId)).fallbackConsent, true);
  await assertUnlockParity(users, [users.nets.tox.driver, users.nets.simplex.driver]);
});

test('the fall-back consent survives a restart and no unlock writes it', async (t) => {
  const users = await bothRoutes(t, { options: { firstFallback: 'ask' } });
  const { nets } = users;
  await users.alice.engine.setRoutePolicy(users.aId, 'auto', { consent: true });
  const drivers = [nets.tox.driver, nets.simplex.driver];
  const alice = await restart(t, nets.tox, users.alice, users.alice.pin, { drivers, firstFallback: 'ask' });
  const view = await viewOf(alice, users.aId);
  assert.equal(view.fallbackConsent, true);
  assert.equal(view.fallbackPending, false);
  await assertUnlockParity({ ...users, alice }, drivers);
});

test('the engine checks firstFallback', async (t) => {
  await assert.rejects(makeUser(t, makeNets().tox, { firstFallback: 'never' }), /firstFallback is ask or silent/);
});

test('a policy for a route the contact lacks sends on the route it has', async (t) => {
  const { alice, bob, run, aId } = await onTox(t);
  await alice.engine.setRoutePolicy(aId, 'simplex');
  await alice.engine.send(aId, 'only tox');
  await run();
  assert.deepEqual(routesOf(bob.events.message), [['only tox', 'tox']]);
});

test('the route policy is checked and defaults to the engine option', async (t) => {
  assert.deepEqual(ROUTE_POLICIES, ['tox', 'simplex', 'auto']);
  const { alice, aId } = await onTox(t, { options: {} });
  assert.equal((await viewOf(alice, aId)).routePolicy, 'simplex');
  await assert.rejects(alice.engine.setRoutePolicy(aId, 'fastest'), /tox, simplex or auto/);
  const updated = await alice.engine.setRoutePolicy(aId, 'auto');
  assert.equal(updated.routePolicy, 'auto');
  await assert.rejects(startEngine({ session: alice.session, drivers: [makeNets().tox.driver], routePolicyDefault: 'fastest' }), /routePolicyDefault/);
});

test('auto resends on SimpleX when Tox shows the contact reachable but no receipt comes within RECEIPT_FALLBACK_MS', async (t) => {
  const {
    nets, alice, bob, run, aId, pubs,
  } = await bothRoutes(t);
  await alice.engine.setRoutePolicy(aId, 'auto');
  nets.tox.lose(pubs.bob, 'messages');
  holdTimers(t);
  await alice.engine.send(aId, 'stuck on tox');
  await run();
  assert.deepEqual(routesOf(bob.events.message), []);
  await advance(t, RECEIPT_FALLBACK_MS - 1, alice, bob);
  await run();
  assert.deepEqual(alice.events.sent.map((s) => s.route), ['tox'], 'nothing moves before the timeout');
  await advance(t, 1, alice, bob);
  await run();
  assert.deepEqual(routesOf(bob.events.message), [['stuck on tox', 'simplex']]);
  assert.deepEqual(alice.events.sent.map((s) => s.route), ['tox', 'simplex']);
  assert.equal(alice.events.receipt.length, 1);
  nets.tox.lose(pubs.bob, null);
  await alice.engine.send(aId, 'tox again');
  await run();
  assert.deepEqual(routesOf(bob.events.message), [['stuck on tox', 'simplex'], ['tox again', 'tox']], 'new sends still try Tox');
});

test('a Tox receipt in time cancels the fallback, and a fixed tox policy never falls back', async (t) => {
  for (const policy of ['auto', 'tox']) {
    const {
      nets, alice, bob, run, aId, pubs,
    } = await bothRoutes(t);
    await alice.engine.setRoutePolicy(aId, policy);
    if (policy === 'tox') nets.tox.lose(pubs.bob, 'messages');
    holdTimers(t);
    await alice.engine.send(aId, policy);
    await run();
    await advance(t, RECEIPT_FALLBACK_MS * 2, alice, bob);
    await run();
    assert.deepEqual(alice.events.sent.map((s) => s.route), ['tox'], policy);
    t.mock.timers.reset();
  }
});

test('a message resent on the other route is shown once and raises no REPLAY', async (t) => {
  const {
    nets, alice, bob, run, aId, pubs,
  } = await bothRoutes(t);
  await alice.engine.setRoutePolicy(aId, 'auto');
  nets.tox.lose(pubs.bob, 'receipts');
  await alice.engine.send(aId, 'once');
  await run();
  nets.tox.lose(pubs.bob, null);
  nets.tox.setOnline(pubs.bob, false);
  await run();
  assert.deepEqual(routesOf(bob.events.message), [['once', 'tox']]);
  assert.deepEqual(bob.events.warning, []);
  assert.deepEqual(alice.events.sent.map((s) => s.route), ['tox', 'simplex']);
  assert.equal(alice.events.receipt.length, 1);
});

test('a receipt on the other route is ignored; one on the route the message took counts', async (t) => {
  const nets = makeNets();
  const tox = captured(nets.tox.driver);
  const simplex = captured(nets.simplex.driver);
  const {
    alice, run, aId, pubs,
  } = await bothRoutes(t, { nets, drivers: { alice: { tox: tox.driver, simplex: simplex.driver } } });
  nets.tox.lose(pubs.bob, 'receipts');
  await alice.engine.setRoutePolicy(aId, 'tox');
  await alice.engine.send(aId, 'direct');
  await run();
  const { receiptId } = tox.sends.at(-1);
  const [simplexConnection] = simplex.connections;
  const [toxConnection] = tox.connections;
  const { simplexRef } = await alice.session.store.getContact(aId);
  assert.equal(typeof simplexRef, 'string');
  simplexConnection.emit('receipt', { ref: simplexRef, receiptId });
  await run();
  assert.equal(alice.events.receipt.length, 0);
  toxConnection.emit('receipt', { ref: tox.sends.at(-1).ref, receiptId });
  await run();
  assert.equal(alice.events.receipt.length, 1);
});

test('hostile offers: unsealed, sealed under another key, malformed or for a route that cannot be taken are never held', async (t) => {
  const {
    nets, alice, bob, run, aId, bId, pubs,
  } = await onTox(t);
  const link = 'simplex-invite:00112233445566778899aabbccddeeff';
  nets.tox.inject(pubs.alice, pubs.bob, encodeRouteOffer({ transport: 'simplex', address: link }));
  const forged = [...await sealAs(alice, aId, encodeRouteOffer({ transport: 'simplex', address: link }))];
  forged[12] = forged[12] === forged[13] ? forged[14] : forged[13];
  nets.tox.inject(pubs.alice, pubs.bob, forged.join(''));
  nets.tox.inject(pubs.alice, pubs.bob, await sealAs(alice, aId, `${ROUTE_FRAME_PREFIX}{"t":"simplex"}`));
  nets.tox.inject(pubs.alice, pubs.bob, await sealAs(alice, aId, `${ROUTE_FRAME_PREFIX}{"t":"mail","a":"x"}`));
  nets.tox.inject(pubs.alice, pubs.bob, await sealAs(alice, aId, encodeRouteOffer({ transport: 'tox', address: link })));
  await run();
  assert.deepEqual(bob.events.routeOffered, []);
  assert.equal((await viewOf(bob, bId)).routeOffer, null);
  assert.deepEqual(bob.events.message, []);
  assert.deepEqual(bob.events.warning.map((w) => w.code), ['UNSEALED_MESSAGE', 'UNDECRYPTABLE', 'BAD_ROUTE_OFFER', 'BAD_ROUTE_OFFER', 'ROUTE_OFFER_REFUSED']);
  assert.ok(bob.events.warning.every((w) => w.contactId === bId && w.text === undefined));
});

test('an offer from a contact whose handshake is not complete warns and is not held', async (t) => {
  const {
    nets, alice, bob, run, aId, bId, pubs,
  } = await onTox(t);
  const sealed = await sealAs(alice, aId, encodeRouteOffer({ transport: 'simplex', address: 'simplex-invite:00112233445566778899aabbccddeeff' }));
  await bob.session.store.updateContact(bId, { fsReceive: null });
  nets.tox.inject(pubs.alice, pubs.bob, sealed);
  await run();
  assert.deepEqual(bob.events.routeOffered, []);
  assert.deepEqual(bob.events.warning.map((w) => [w.code, w.contactId]), [['UNDECRYPTABLE', bId]]);
  assert.equal((await bob.session.store.getContact(bId)).pendingRouteOffer ?? null, null);
});

test('offering is refused before the handshake, for an unknown network, a route held already, or typed as a message', async (t) => {
  const { alice, run, aId } = await onTox(t);
  await assert.rejects(alice.engine.offerRoute(aId, 'mail'), new RegExp(NO_SUCH_NETWORK));
  await assert.rejects(alice.engine.offerRoute(aId, 'tox'), /already has that route/);
  await assert.rejects(alice.engine.send(aId, encodeRouteOffer({ transport: 'simplex', address: 'simplex-invite:00' })), /cannot be sent/);
  const waiting = await alice.engine.addFriend(`tox:${'ab'.repeat(16)}`, 'Not yet', 'tox');
  await run();
  await assert.rejects(alice.engine.offerRoute(waiting.id, 'simplex'), /handshake/);
  await alice.engine.offerRoute(aId, 'simplex');
  await assert.rejects(alice.engine.offerRoute(aId, 'simplex'), /already has that route/);
});

test('a two-route contact survives a restart, and removing it removes both routes', async (t) => {
  const users = await bothRoutes(t);
  const { nets } = users;
  const alice = await restart(t, nets.tox, users.alice, users.alice.pin, { drivers: [nets.tox.driver, nets.simplex.driver] });
  const run = () => settleAll([nets.tox, nets.simplex], [alice.engine, users.bob.engine]);
  await run();
  const view = await viewOf(alice, users.aId);
  assert.deepEqual(view.routes, ['tox', 'simplex']);
  await alice.engine.setRoutePolicy(users.aId, 'simplex');
  await alice.engine.send(users.aId, 'after restart');
  await run();
  assert.deepEqual(routesOf(users.bob.events.message), [['after restart', 'simplex']]);
  await alice.engine.removeContact(users.aId);
  await run();
  assert.deepEqual(await alice.engine.contacts(), []);
});

test('history lines carry the route each message took, and keep it after a restart', async (t) => {
  const users = await bothRoutes(t);
  const {
    nets, alice, bob, run, aId, bId,
  } = users;
  await alice.engine.setRoutePolicy(aId, 'tox');
  await alice.engine.send(aId, 'direct');
  await run();
  await alice.engine.setRoutePolicy(aId, 'simplex');
  await alice.engine.send(aId, 'relayed');
  await run();
  const routes = (lines) => lines.map((l) => [l.kind, l.text, l.route]);
  assert.deepEqual(routes(await alice.engine.history(aId)), [['out', 'direct', 'tox'], ['out', 'relayed', 'simplex']]);
  assert.deepEqual(routes(await bob.engine.history(bId)), [['in', 'direct', 'tox'], ['in', 'relayed', 'simplex']]);
  const again = await restart(t, nets.tox, alice, alice.pin, { drivers: [nets.tox.driver, nets.simplex.driver] });
  assert.deepEqual(routes(await again.engine.history(aId)), [['out', 'direct', 'tox'], ['out', 'relayed', 'simplex']]);
  const bobAgain = await restart(t, nets.tox, bob, bob.pin, { drivers: [nets.tox.driver, nets.simplex.driver] });
  assert.deepEqual(routes(await bobAgain.engine.history(bId)), [['in', 'direct', 'tox'], ['in', 'relayed', 'simplex']]);
});
async function assertUnlockParity(users, drivers) {
  const { nets, alice } = users;
  const { dataDir } = alice;
  const { slotId } = alice.session;
  await alice.shutdown();
  const profiles = await openSlotProfiles(dataDir, { drivers });
  const seen = {};
  for (const pin of [alice.pin, alice.duressPin]) {
    const { session } = await profiles.unlock(pin);
    const afterUnlock = await fs.readFile(slotPath(dataDir, slotId), 'utf8');
    const engine = await startEngine({ session, drivers });
    await engine.idle();
    await settleAll([nets.tox, nets.simplex], [engine, users.bob.engine]);
    const afterStart = await fs.readFile(slotPath(dataDir, slotId), 'utf8');
    assert.equal(afterStart, afterUnlock, pin);
    seen[pin] = { fields: Object.keys(JSON.parse(afterUnlock)).sort(), size: afterUnlock.length };
    await engine.stop();
    session.lock();
  }
  await profiles.close();
  const [normal, duress] = Object.values(seen);
  assert.deepEqual(normal.fields, duress.fields);
  assert.equal(normal.size, duress.size);
}

test('with a two-route contact engine start adds no slot write to an unlock', async (t) => {
  const users = await bothRoutes(t);
  await assertUnlockParity(users, [users.nets.tox.driver, users.nets.simplex.driver]);
});

test('a SimpleX contact offered Tox holds the offer until accepted, then both sides link with no friend request', async (t) => {
  const {
    nets, alice, bob, run, aId, bId,
  } = await onSimplex(t);
  const toxBefore = nets.tox.wire.length;
  const offered = await alice.engine.offerRoute(aId, 'tox');
  assert.deepEqual(offered.routes, ['simplex']);
  assert.deepEqual(offered.outgoingRouteOffer, { transport: 'tox' });
  await run();

  assert.deepEqual(bob.events.routeOffered, [{ contactId: bId, transport: 'tox' }]);
  const held = await viewOf(bob, bId);
  assert.deepEqual(held.routeOffer, { transport: 'tox' });
  assert.deepEqual(held.routes, ['simplex']);
  assert.equal(JSON.stringify(held).includes(pubOf(await alice.engine.myToxId('tox'))), false);
  assert.equal(nets.tox.wire.length, toxBefore);
  assert.equal((await bob.session.store.getContact(bId)).toxRef ?? null, null);
  assert.deepEqual(bob.events.routeAdded, []);

  const accepted = await bob.engine.acceptRouteOffer(bId);
  assert.deepEqual(accepted.routes, ['simplex', 'tox']);
  await run();
  for (const [user, id] of [[alice, aId], [bob, bId]]) {
    const view = await viewOf(user, id);
    assert.deepEqual(view.routes, ['simplex', 'tox']);
    assert.equal(view.routeOffer, null);
    assert.equal(view.outgoingRouteOffer, null);
    assert.deepEqual(user.events.routeAdded, [{ contactId: id, transport: 'tox' }]);
    assert.deepEqual(user.events.request, []);
    assert.deepEqual(user.engine.pendingRequests(), []);
    assert.deepEqual(user.events.warning, []);
  }

  await alice.engine.setRoutePolicy(aId, 'tox');
  await alice.engine.send(aId, 'direct');
  await run();
  assert.deepEqual(routesOf(bob.events.message), [['direct', 'tox']]);
});

test('a stranger who adds the offerer\'s Tox address stays an ordinary request and is never bound to the contact', async (t) => {
  const {
    nets, alice, bob, run, aId, bId, addresses,
  } = await onSimplex(t);
  await alice.engine.offerRoute(aId, 'tox');
  await run();
  const stranger = await rawPeer(t, nets.tox);
  await stranger.conn.addById(addresses.alice.tox);
  await run();
  const strangerPub = pubOf(stranger.address);
  assert.deepEqual(alice.events.request.map((r) => r.requester), [strangerPub]);

  await bob.engine.acceptRouteOffer(bId);
  await run();
  assert.deepEqual(alice.engine.pendingRequests().map((r) => r.requester), [strangerPub]);
  const contact = await alice.session.store.getContact(aId);
  assert.equal(contact.toxRef, pubOf(addresses.bob.tox));
  assert.deepEqual((await viewOf(alice, aId)).routes, ['simplex', 'tox']);
  assert.equal(alice.events.request.length, 1);
});

test('an answer naming a Tox key another contact holds is refused and the offer stays out', async (t) => {
  const {
    nets, alice, bob, run, aId, bId, addresses,
  } = await onSimplex(t);
  const other = `tox:${'ab'.repeat(16)}`;
  await alice.engine.addFriend(other, 'Carol', 'tox');
  await alice.engine.offerRoute(aId, 'tox');
  await run();
  alice.events.warning.length = 0;
  nets.simplex.inject(pubOf(addresses.bob.simplex), pubOf(addresses.alice.simplex), await sealAs(bob, bId, encodeRouteOffer({ transport: 'tox', address: other })));
  await run();
  assert.deepEqual(alice.events.warning.map((w) => [w.code, w.contactId]), [['ROUTE_OFFER_REFUSED', aId]]);
  const view = await viewOf(alice, aId);
  assert.deepEqual(view.outgoingRouteOffer, { transport: 'tox' });
  assert.deepEqual(view.routes, ['simplex']);
  assert.deepEqual(alice.events.routeAdded, []);
});

test('an address answer with no offer out, or after withdrawing it, is held as an ordinary offer', async (t) => {
  const {
    nets, alice, bob, run, aId, bId, addresses,
  } = await onSimplex(t);
  await assert.rejects(alice.engine.withdrawRouteOffer(aId), /no route offer out/);
  nets.simplex.inject(pubOf(addresses.bob.simplex), pubOf(addresses.alice.simplex), await sealAs(bob, bId, encodeRouteOffer({ transport: 'tox', address: addresses.bob.tox })));
  await run();
  assert.deepEqual(alice.events.routeOffered, [{ contactId: aId, transport: 'tox' }]);
  assert.deepEqual((await viewOf(alice, aId)).routes, ['simplex']);
  await alice.engine.declineRouteOffer(aId);

  await alice.engine.offerRoute(aId, 'tox');
  await run();
  const withdrawn = await alice.engine.withdrawRouteOffer(aId);
  assert.equal(withdrawn.outgoingRouteOffer, null);
  const simplexBefore = nets.simplex.wire.length;
  await run();
  assert.equal(nets.simplex.wire.length, simplexBefore);
  alice.events.routeOffered.length = 0;
  await bob.engine.acceptRouteOffer(bId);
  await run();
  assert.deepEqual(alice.events.routeOffered, [{ contactId: aId, transport: 'tox' }]);
  const view = await viewOf(alice, aId);
  assert.deepEqual(view.routes, ['simplex']);
  assert.deepEqual(view.routeOffer, { transport: 'tox' });
  assert.deepEqual(alice.events.routeAdded, []);
});

test('a replayed answer adds the route once', async (t) => {
  const {
    nets, alice, bob, run, aId, bId, addresses,
  } = await onSimplex(t);
  await alice.engine.offerRoute(aId, 'tox');
  await run();
  const answer = await sealAs(bob, bId, encodeRouteOffer({ transport: 'tox', address: addresses.bob.tox }));
  nets.simplex.inject(pubOf(addresses.bob.simplex), pubOf(addresses.alice.simplex), answer);
  await run();
  nets.simplex.inject(pubOf(addresses.bob.simplex), pubOf(addresses.alice.simplex), answer);
  await run();
  assert.deepEqual(alice.events.routeAdded, [{ contactId: aId, transport: 'tox' }]);
  assert.deepEqual(alice.events.routeOffered, []);
  const view = await viewOf(alice, aId);
  assert.deepEqual(view.routes, ['simplex', 'tox']);
  assert.equal(view.outgoingRouteOffer, null);
  assert.deepEqual(alice.events.warning.filter((w) => w.code.startsWith('ROUTE') || w.code === 'BAD_ROUTE_OFFER'), []);
});

test('crossed Tox offers link both sides once and leave nothing held', async (t) => {
  const {
    nets, alice, bob, run, aId, bId, addresses,
  } = await onSimplex(t);
  const both = [pubOf(addresses.alice.simplex), pubOf(addresses.bob.simplex)];
  for (const pub of both) nets.simplex.setOnline(pub, false);
  await run();
  await alice.engine.offerRoute(aId, 'tox');
  await bob.engine.offerRoute(bId, 'tox');
  for (const pub of both) nets.simplex.setOnline(pub, true);
  await run();
  for (const [user, id] of [[alice, aId], [bob, bId]]) {
    const view = await viewOf(user, id);
    assert.deepEqual(view.routes, ['simplex', 'tox']);
    assert.equal(view.routeOffer, null);
    assert.equal(view.outgoingRouteOffer, null);
    assert.deepEqual(user.events.routeAdded, [{ contactId: id, transport: 'tox' }]);
    assert.deepEqual(user.events.routeOffered, []);
    assert.deepEqual(user.engine.pendingRequests(), []);
  }
  await alice.engine.setRoutePolicy(aId, 'tox');
  await alice.engine.send(aId, 'crossed');
  await run();
  assert.deepEqual(routesOf(bob.events.message), [['crossed', 'tox']]);
});

test('the answer leaves on the primary route even when the acceptor\'s policy is tox', async (t) => {
  const {
    nets, alice, bob, run, aId, bId, addresses,
  } = await onSimplex(t);
  await alice.engine.offerRoute(aId, 'tox');
  await run();
  await bob.engine.setRoutePolicy(bId, 'tox');
  const simplexBefore = nets.simplex.wire.length;
  await bob.engine.acceptRouteOffer(bId);
  await run();
  assert.ok(nets.simplex.wire.slice(simplexBefore).some((w) => w.from === pubOf(addresses.bob.simplex)));
  assert.deepEqual((await viewOf(alice, aId)).routes, ['simplex', 'tox']);
  assert.deepEqual(alice.events.routeAdded, [{ contactId: aId, transport: 'tox' }]);
});

test('with a Tox offer out engine start adds no slot write to an unlock', async (t) => {
  const users = await onSimplex(t);
  await users.alice.engine.offerRoute(users.aId, 'tox');
  await users.run();
  assert.deepEqual((await users.alice.session.store.getContact(users.aId)).outgoingRouteOffer, { transport: 'tox' });
  await assertUnlockParity(users, [users.nets.simplex.driver, users.nets.tox.driver]);
});

async function simplexContactWithTox(t, options) {
  const users = await onSimplex(t, options);
  await users.alice.engine.offerRoute(users.aId, 'tox');
  await users.run();
  await users.bob.engine.acceptRouteOffer(users.bId);
  await users.run();
  for (const { events } of [users.alice, users.bob]) for (const seen of Object.values(events)) seen.length = 0;
  return users;
}

async function inToxGroup(t) {
  const users = await simplexContactWithTox(t);
  const { alice, bob, run, aId } = users;
  const group = await alice.engine.createGroup('Tox crew', undefined, 'tox');
  await alice.engine.inviteToGroup(group.id, aId);
  await run();
  await bob.engine.acceptGroupInvite(group.id);
  await run();
  for (const { events } of [alice, bob]) for (const seen of Object.values(events)) seen.length = 0;
  return { ...users, groupId: group.id };
}

test('a SimpleX contact with a Tox route joins a Tox group: group frames leave on Tox, 1:1 stays on SimpleX', async (t) => {
  const {
    alice, bob, run, aId, groupId,
  } = await inToxGroup(t);
  assert.equal((await viewOf(alice, aId)).routePolicy, 'simplex');
  await alice.engine.sendGroup(groupId, 'to the crew');
  await run();
  await alice.engine.send(aId, 'just us');
  await run();
  assert.deepEqual(bob.events.groupMessage.map((m) => m.text), ['to the crew']);
  assert.deepEqual(routesOf(bob.events.message), [['just us', 'simplex']]);
  assert.deepEqual(alice.events.sent.map((s) => s.route), ['tox', 'simplex']);
  const [view] = await alice.engine.groups();
  assert.equal(view.transport, 'tox');
  assert.equal(view.members.find((m) => !m.self).online, true);
  assert.deepEqual(alice.events.warning, []);
  assert.deepEqual(bob.events.warning, []);
});

test('an invitation that arrives on a contact\'s second route stores that network, and a second one on the other route changes nothing', async (t) => {
  const users = await simplexContactWithTox(t);
  const {
    alice, bob, run, aId, bId,
  } = users;
  const group = await alice.engine.createGroup('Tox crew', undefined, 'tox');
  await alice.engine.inviteToGroup(group.id, aId);
  await run();
  assert.equal((await viewOf(bob, bId)).transport, 'simplex');
  const invited = bob.events.group.filter((e) => e.invitation);
  assert.equal(invited.length, 1);
  assert.equal(invited[0].group.transport, 'tox');
  assert.equal(bob.events.group.length, 1);
  assert.equal(bob.session.groups.find((g) => g.id === group.id).transport, 'tox');

  const [held] = await alice.engine.groups();
  const again = encodeGroupFrame({
    k: 'invite', g: group.id, h: 'Tox crew', p: held.invitePolicy, r: held.rev, y: held.members.find((m) => !m.self).id,
    m: held.members.map((m) => ({ i: m.id, d: m.name })),
  });
  await alice.engine.send(aId, again);
  await run();
  assert.equal(bob.session.groups.find((g) => g.id === group.id).transport, 'tox');
  assert.equal(bob.events.group.filter((e) => e.invitation).length, 1);
  assert.equal((await bob.engine.groups())[0].transport, 'tox');
});

test('a group frame for a route that is not connected stays queued for it and is not moved to the other route', async (t) => {
  const {
    nets, alice, bob, run, groupId, addresses,
  } = await inToxGroup(t);
  const bobTox = pubOf(addresses.bob.tox);
  nets.tox.setOnline(bobTox, false);
  await run();
  const simplexBefore = nets.simplex.wire.length;
  const result = await alice.engine.sendGroup(groupId, 'while Tox is down');
  await run();
  assert.equal(result.failed, 0);
  assert.deepEqual(bob.events.groupMessage, []);
  assert.deepEqual(alice.events.sent, []);
  assert.equal(nets.simplex.wire.slice(simplexBefore).filter((w) => w.from === pubOf(addresses.alice.simplex)).length, 0);
  nets.tox.setOnline(bobTox, true);
  await run();
  assert.deepEqual(bob.events.groupMessage.map((m) => m.text), ['while Tox is down']);
  assert.deepEqual(alice.events.sent.map((s) => s.route), ['tox']);
});

test('a contact with no route on the group\'s network is refused with CROSS_NETWORK', async (t) => {
  const { alice, aId } = await onSimplex(t);
  const group = await alice.engine.createGroup('Tox crew', undefined, 'tox');
  assert.equal(group.transport, 'tox');
  await assert.rejects(alice.engine.inviteToGroup(group.id, aId), new RegExp(CROSS_NETWORK));
  await assert.rejects(alice.engine.proposeToGroup(group.id, { contactId: aId }), new RegExp(CROSS_NETWORK));
  assert.deepEqual((await alice.engine.groups())[0].members.map((m) => m.self), [true]);
});

test('a group on a network that is switched off, or that the build lacks, is refused and none is made', async (t) => {
  const nets = makeNets();
  const user = await makeUser(t, nets.simplex, { drivers: [nets.simplex.driver, nets.tox.driver] });
  await user.shutdown();
  const profiles = await openSlotProfiles(user.dataDir, { drivers: [nets.simplex.driver, nets.tox.driver] });
  const { session } = await profiles.unlock(user.pin);
  const engine = await startEngine({ session, drivers: [nets.simplex.driver], switchedOff: [nets.tox.driver] });
  t.after(async () => {
    await engine.stop().catch(() => {});
    session.lock();
    await profiles.close();
  });
  await assert.rejects(engine.createGroup('Tox crew', undefined, 'tox'), new RegExp(NO_SUCH_NETWORK));
  await assert.rejects(engine.createGroup('Nowhere', undefined, 'carrier-pigeon'), new RegExp(NO_SUCH_NETWORK));
  assert.deepEqual(await engine.groups(), []);
  const made = await engine.createGroup('Relay crew');
  assert.equal(made.transport, 'simplex');
});
