import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { ROUTE_CHANNELS, makeHost, withCapabilities } from './helpers.mjs';
import { createDesktopHost } from '../fast-kdf.mjs';

function makeNets() {
  const tox = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  const simplex = createFakeDriverNetwork({
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
  });
  return {
    tox,
    simplex,
    drivers: [
      withCapabilities(tox.driver, { invite: false, address: false }),
      withCapabilities(simplex.driver, { addById: false, reactions: false }),
    ],
  };
}

async function quietAll(nets, ...hosts) {
  const wire = () => nets.tox.wire.length + nets.simplex.wire.length;
  let still = 0;
  for (let round = 0; round < 200 && still < 2; round += 1) {
    const before = wire();
    await nets.tox.settle();
    await nets.simplex.settle();
    await Promise.all(hosts.map((h) => h.host.idle()));
    still = wire() === before ? still + 1 : 0;
  }
  if (still < 2) throw new Error('networks did not settle');
}

async function onTox(t, options = {}) {
  const nets = makeNets();
  const a = await makeHost(t, nets.tox, { drivers: nets.drivers, ...options });
  const b = await makeHost(t, nets.tox, { drivers: nets.drivers, ...options });
  await a.value('profile:create', { pin: 'alice-pin-1', confirm: 'alice-pin-1' });
  await b.value('profile:create', { pin: 'bob-pin-1', confirm: 'bob-pin-1' });
  const added = await a.value('chat:add', { toxId: (await b.value('chat:overview')).myToxId, name: 'Bob', transport: 'tox' });
  await quietAll(nets, a, b);
  const [request] = (await b.value('chat:overview')).requests;
  const accepted = await b.value('chat:accept', { publicKey: request.requester, name: 'Alice', transport: 'tox' });
  await quietAll(nets, a, b);
  return {
    nets, a, b, aId: added.id, bId: accepted.id, quiet: () => quietAll(nets, a, b),
  };
}

const contactIn = async (h, contactId) => (await h.value('chat:overview')).contacts.find((c) => c.id === contactId);

test('the route channels are host channels in every build', () => {
  const nets = makeNets();
  for (const drivers of [[nets.drivers[0]], [nets.drivers[1]], nets.drivers]) {
    const host = createDesktopHost({ dataDir: '/nonexistent', drivers, send: () => {} });
    for (const channel of ROUTE_CHANNELS) assert.ok(host.channels.includes(channel), channel);
  }
});

test('the route channels need an unlocked profile', async (t) => {
  const nets = makeNets();
  const h = await makeHost(t, nets.tox, { drivers: nets.drivers });
  for (const channel of ROUTE_CHANNELS) {
    assert.equal(await h.failure(channel, { contactId: 'abc', transport: 'simplex', policy: 'auto' }), 'locked', channel);
  }
});

test('a route offer crosses the host: held for the user, accepted, then each message and history line names its route', async (t) => {
  const {
    a, b, aId, bId, quiet,
  } = await onTox(t);
  const offered = await a.value('chat:offer-route', { contactId: aId, transport: 'simplex' });
  assert.deepEqual(offered.routes, ['tox']);
  assert.deepEqual(offered.outgoingRouteOffer, { transport: 'simplex' });
  await quiet();
  const held = await contactIn(b, bId);
  assert.deepEqual(held.routes, ['tox']);
  assert.deepEqual(held.routeOffer, { transport: 'simplex' });
  assert.equal(held.routePolicy, 'simplex');
  assert.equal(held.outgoingRouteOffer, null);
  assert.deepEqual(b.events.filter((e) => e.type === 'routeOffered'), [{
    type: 'routeOffered', contactId: bId, name: 'Alice', transport: 'simplex',
  }]);

  const accepted = await b.value('chat:accept-route', { contactId: bId });
  assert.equal(accepted.routeOffer, null);
  await quiet();
  assert.deepEqual((await contactIn(b, bId)).routes, ['tox', 'simplex']);
  for (const [h, id] of [[a, aId], [b, bId]]) {
    assert.deepEqual(h.events.filter((e) => e.type === 'routeAdded').map((e) => [e.contactId, e.transport]), [[id, 'simplex']]);
  }

  assert.equal((await a.value('chat:route-policy', { contactId: aId, policy: 'tox' })).routePolicy, 'tox');
  await a.value('chat:send', { contactId: aId, text: 'direct' });
  await quiet();
  await a.value('chat:route-policy', { contactId: aId, policy: 'simplex' });
  await a.value('chat:send', { contactId: aId, text: 'relayed' });
  await quiet();
  assert.deepEqual(b.events.filter((e) => e.type === 'message').map((e) => [e.text, e.route]), [['direct', 'tox'], ['relayed', 'simplex']]);
  assert.deepEqual(a.events.filter((e) => e.type === 'sent').slice(-2).map((e) => e.route), ['tox', 'simplex']);
  const lines = (h, id) => h.value('chat:history', { contactId: id }).then((all) => all.map((l) => [l.text, l.route]));
  assert.deepEqual(await lines(a, aId), [['direct', 'tox'], ['relayed', 'simplex']]);
  assert.deepEqual(await lines(b, bId), [['direct', 'tox'], ['relayed', 'simplex']]);
  for (const [h, pin] of [[a, 'alice-pin-1'], [b, 'bob-pin-1']]) {
    await h.value('session:lock');
    assert.equal(await h.value('profile:unlock', { pin }), true);
  }
  assert.deepEqual(await lines(a, aId), [['direct', 'tox'], ['relayed', 'simplex']], 'kept after a relock');
  assert.deepEqual(await lines(b, bId), [['direct', 'tox'], ['relayed', 'simplex']], 'kept after a relock');
});

test('declining clears the held offer, and withdrawing clears an offer by address that is out', async (t) => {
  const nets = makeNets();
  const drivers = [nets.drivers[1], nets.drivers[0]];
  const a = await makeHost(t, nets.simplex, { drivers });
  const b = await makeHost(t, nets.simplex, { drivers });
  await a.value('profile:create', { pin: 'alice-pin-1', confirm: 'alice-pin-1' });
  await b.value('profile:create', { pin: 'bob-pin-1', confirm: 'bob-pin-1' });
  const { contact, link } = await a.value('chat:invite', { name: 'Bob', transport: 'simplex' });
  const connected = await b.value('chat:connect', { link, name: 'Alice', transport: 'simplex' });
  await quietAll(nets, a, b);

  const out = await a.value('chat:offer-route', { contactId: contact.id, transport: 'tox' });
  assert.deepEqual(out.outgoingRouteOffer, { transport: 'tox' });
  assert.deepEqual(out.routes, ['simplex']);
  await quietAll(nets, a, b);
  assert.equal((await a.value('chat:withdraw-route', { contactId: contact.id })).outgoingRouteOffer, null);
  assert.equal(await a.failure('chat:withdraw-route', { contactId: contact.id }), 'This contact has no route offer out.');

  assert.deepEqual((await contactIn(b, connected.id)).routeOffer, { transport: 'tox' });
  const declined = await b.value('chat:decline-route', { contactId: connected.id });
  assert.equal(declined.routeOffer, null);
  assert.deepEqual(declined.routes, ['simplex']);
  assert.equal(await b.failure('chat:decline-route', { contactId: connected.id }), 'This contact has no route offer waiting.');
  assert.equal(await b.failure('chat:accept-route', { contactId: connected.id }), 'This contact has no route offer waiting.');
});

test('the route channels check their arguments', async (t) => {
  const { a, aId } = await onTox(t);
  for (const [channel, arg, error] of [
    ['chat:offer-route', { contactId: aId }, 'invalid network'],
    ['chat:offer-route', { contactId: aId, transport: 'nowhere' }, 'invalid network'],
    ['chat:offer-route', { contactId: '../x', transport: 'simplex' }, 'invalid contact id'],
    ['chat:accept-route', { contactId: 7 }, 'invalid contact id'],
    ['chat:decline-route', null, 'invalid contact id'],
    ['chat:withdraw-route', { contactId: '' }, 'invalid contact id'],
    ['chat:route-policy', { contactId: aId, policy: 'fastest' }, 'invalid route policy'],
    ['chat:route-policy', { contactId: aId }, 'invalid route policy'],
    ['chat:route-policy', { contactId: '../x', policy: 'auto' }, 'invalid contact id'],
    ['chat:route-policy', { contactId: aId, policy: 'auto', consent: 'yes' }, 'invalid fall-back consent'],
    ['chat:route-policy', { contactId: aId, policy: 'auto', consent: 1 }, 'invalid fall-back consent'],
  ]) assert.equal(await a.failure(channel, arg), error, `${channel} ${JSON.stringify(arg)}`);
});

test('the host starts the engine with the brand\'s routePolicyDefault', async (t) => {
  const strict = await onTox(t);
  assert.equal((await contactIn(strict.a, strict.aId)).routePolicy, 'simplex');
  const friendly = await onTox(t, { policy: { routePolicyDefault: 'auto' } });
  assert.equal((await contactIn(friendly.a, friendly.aId)).routePolicy, 'auto');
});

async function twoRouted(t, options) {
  const users = await onTox(t, options);
  await users.a.value('chat:offer-route', { contactId: users.aId, transport: 'simplex' });
  await users.quiet();
  await users.b.value('chat:accept-route', { contactId: users.bId });
  await users.quiet();
  return users;
}

test('under the brand\'s firstFallback ask, auto sends through the relay until the choice carries consent', async (t) => {
  const {
    a, b, aId, quiet,
  } = await twoRouted(t, { policy: { firstFallback: 'ask' } });
  await a.value('chat:route-policy', { contactId: aId, policy: 'simplex' });
  const pending = await a.value('chat:route-policy', { contactId: aId, policy: 'auto' });
  assert.equal(pending.fallbackPending, true);
  await a.value('chat:send', { contactId: aId, text: 'relayed' });
  await quiet();
  const agreed = await a.value('chat:route-policy', { contactId: aId, policy: 'auto', consent: true });
  assert.equal(agreed.fallbackConsent, true);
  assert.equal(agreed.fallbackPending, false);
  await a.value('chat:send', { contactId: aId, text: 'direct' });
  await quiet();
  assert.deepEqual(b.events.filter((e) => e.type === 'message').map((e) => [e.text, e.route]), [['relayed', 'simplex'], ['direct', 'tox']]);
  assert.equal((await a.value('chat:route-policy', { contactId: aId, policy: 'tox' })).fallbackConsent, false);
});

test('under the brand\'s firstFallback silent, auto needs no consent', async (t) => {
  const { a, aId } = await twoRouted(t, { policy: { firstFallback: 'silent' } });
  const view = await a.value('chat:route-policy', { contactId: aId, policy: 'auto' });
  assert.equal(view.fallbackPending, false);
});

test('a one-driver host keeps its message, sent and history payloads without a route', async (t) => {
  const nets = makeNets();
  const a = await makeHost(t, nets.simplex, { drivers: [nets.drivers[1]] });
  const b = await makeHost(t, nets.simplex, { drivers: [nets.drivers[1]] });
  await a.value('profile:create', { pin: 'alice-pin-1', confirm: 'alice-pin-1' });
  await b.value('profile:create', { pin: 'bob-pin-1', confirm: 'bob-pin-1' });
  const { contact, link } = await a.value('chat:invite', { name: 'Bob' });
  const connected = await b.value('chat:connect', { link, name: 'Alice' });
  await quietAll(nets, a, b);
  await a.value('chat:send', { contactId: contact.id, text: 'hi' });
  await quietAll(nets, a, b);
  for (const event of [...a.events, ...b.events].filter((e) => e.type === 'message' || e.type === 'sent')) assert.equal('route' in event, false);
  for (const line of await b.value('chat:history', { contactId: connected.id })) assert.equal('route' in line, false);
  assert.deepEqual((await contactIn(a, contact.id)).routes, ['simplex']);
});
