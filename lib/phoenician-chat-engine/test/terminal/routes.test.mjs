import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { createController } from '../../terminal/controller.js';
import { helpText } from '../../terminal/format.js';
import { terminalCapabilities } from '../../terminal/run.js';
import {
  DELIVERY_WORDS, DIRECT_ADDRESS_WORDS, FALLBACK_PENDING_WORDS, OFFER_DIRECT_WORDS, OFFER_RELAY_WORDS, offerDirectWords, offerRelayWords, outgoingOfferWords, routeOfferWords, routePolicyChoices,
  withdrawOfferWords,
} from '../../desktop/renderer/words.js';
import { makeUser, settle } from '../engine/helpers.mjs';
import { withCapabilities } from '../desktop/helpers.mjs';

const NETWORKS = [
  { id: 'tox', label: 'Taw', delivery: 'direct' },
  { id: 'simplex', label: 'Relays', delivery: 'relays' },
];

function twoNets() {
  const tox = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  const simplex = createFakeDriverNetwork({
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
  });
  const both = {
    get wire() { return { length: tox.wire.length + simplex.wire.length }; },
    settle: async () => {
      await tox.settle();
      await simplex.settle();
    },
  };
  const drivers = [
    withCapabilities(tox.driver, { invite: false, address: false }),
    withCapabilities(simplex.driver, { addById: false, reactions: false }),
  ];
  return { both, drivers };
}

function attach(engine, running, policy = {}, half = null) {
  const out = [];
  const asked = [];
  const answers = [];
  const controller = createController({
    engine,
    capabilities: terminalCapabilities(running),
    write: (line) => out.push(line),
    confirm: async (question) => {
      asked.push(question);
      return answers.shift() ?? 'yes';
    },
    networks: NETWORKS,
    policy,
    half,
  });
  const lines = async (line) => {
    const before = out.length;
    await controller.handleLine(line);
    await controller.flush();
    return out.slice(before);
  };
  return {
    controller, lines, out, asked, answers,
  };
}

async function linked(t, primary, { policy, half, ...options } = {}) {
  const nets = twoNets();
  const drivers = primary === 'tox' ? nets.drivers : [nets.drivers[1], nets.drivers[0]];
  const alice = await makeUser(t, nets.both, { drivers, ...options });
  const bob = await makeUser(t, nets.both, { drivers, ...options });
  const a = attach(alice.engine, drivers, policy, half);
  const b = attach(bob.engine, drivers, policy, half);
  const quiet = async () => {
    for (let i = 0; i < 2; i += 1) await settle(nets.both, [alice.engine, bob.engine]);
    await a.controller.flush();
    await b.controller.flush();
  };
  let aId;
  let bId;
  if (primary === 'tox') {
    aId = (await alice.engine.addFriend(await bob.engine.myAddress('tox'), 'Bob', 'tox')).id;
    await quiet();
    const request = bob.engine.pendingRequests()[0];
    bId = (await bob.engine.acceptRequest(request.requester, 'Alice', 'tox')).id;
  } else {
    const { contact, link } = await alice.engine.createInvitation('Bob', 'simplex');
    aId = contact.id;
    bId = (await bob.engine.addContact(link, 'Alice', 'simplex')).id;
  }
  await quiet();
  return {
    alice, bob, a, b, aId, bId, quiet,
  };
}

const viewOf = async (user, id) => (await user.engine.contacts()).find((c) => c.id === id);

test('/offer-relay asks with what the contact gets, then offers the relay route', async (t) => {
  const users = await linked(t, 'tox');
  users.a.answers.push('no');
  assert.deepEqual(await users.a.lines('/offer-relay Bob'), ['Not offered.']);
  assert.equal((await viewOf(users.bob, users.bId)).routeOffer, null);

  assert.deepEqual(await users.a.lines('/offer-relay Bob'), ['Offered Bob a Relays route.']);
  assert.deepEqual(users.a.asked.at(-1), `${OFFER_RELAY_WORDS} to Bob? ${offerRelayWords({ name: 'Bob', label: 'Relays' })} (yes/no) `);
  assert.ok(users.a.asked.at(-1).includes(DELIVERY_WORDS.relays));
  assert.deepEqual((await viewOf(users.alice, users.aId)).routes, ['tox']);
  await users.quiet();
  assert.deepEqual((await viewOf(users.bob, users.bId)).routeOffer, { transport: 'simplex' });
  assert.match((await users.a.lines('/offer-relay Bob'))[0], /Bob cannot be offered a relay route now\./);
});

test('an incoming relay offer is printed with what the contact holds; /accept-route adds the route', async (t) => {
  const users = await linked(t, 'tox');
  await users.alice.engine.offerRoute(users.aId, 'simplex');
  await users.quiet();
  const words = routeOfferWords({
    name: 'Alice', label: 'Relays', delivery: 'relays', byAddress: false,
  });
  const at = users.b.out.indexOf(words[0]);
  assert.ok(at >= 0, users.b.out.join('\n'));
  assert.deepEqual(users.b.out.slice(at, at + 4), [...words, '  Accept with /accept-route Alice, or /decline-route Alice.']);

  users.b.answers.push('no');
  assert.deepEqual(await users.b.lines('/accept-route Alice'), [...words, 'Not accepted yet.']);
  assert.deepEqual(await users.b.lines('/accept-route Alice'), [...words, 'Accepted the route Alice offered.']);
  await users.quiet();
  assert.deepEqual((await viewOf(users.bob, users.bId)).routes, ['tox', 'simplex']);
  assert.ok(users.b.out.includes('Relays route added for Alice.'));
  assert.match((await users.b.lines('/accept-route Alice'))[0], /Alice has no route offer waiting\./);
});

test('/decline-route clears the offer', async (t) => {
  const users = await linked(t, 'tox');
  await users.alice.engine.offerRoute(users.aId, 'simplex');
  await users.quiet();
  assert.deepEqual(await users.b.lines('/decline-route Alice'), ['Declined the route Alice offered.']);
  const after = await viewOf(users.bob, users.bId);
  assert.equal(after.routeOffer, null);
  assert.deepEqual(after.routes, ['tox']);
});

test('a Tox offer to a SimpleX contact prints the direct words with the IP address sentence', async (t) => {
  const users = await linked(t, 'simplex');
  assert.match((await users.b.lines('/offer-relay Alice'))[0], /cannot be offered a relay route now/);
  await users.alice.engine.offerRoute(users.aId, 'tox');
  await users.quiet();
  const words = routeOfferWords({
    name: 'Alice', label: 'Taw', delivery: 'direct', byAddress: true,
  });
  assert.deepEqual(words, [
    'Alice offered Taw as a second route to each other.',
    'If you accept, Alice gets your Taw address, the same one your other Taw contacts have.',
    `${DELIVERY_WORDS.direct} ${DIRECT_ADDRESS_WORDS}`,
  ]);
  assert.ok(users.b.out.includes(`${DELIVERY_WORDS.direct} ${DIRECT_ADDRESS_WORDS}`));
  assert.deepEqual(await users.b.lines('/accept-route Alice'), [...words, 'Accepted the route Alice offered.', 'Taw route added for Alice.']);
  await users.quiet();
  assert.deepEqual((await viewOf(users.bob, users.bId)).routes, ['simplex', 'tox']);
});

for (const [half, last] of [['direct', `${DELIVERY_WORDS.direct} ${DIRECT_ADDRESS_WORDS}`], ['tor', DELIVERY_WORDS.direct]]) {
  test(`with --tor ${half === 'tor' ? 'on' : 'off'} the Tox route offer and /offer-direct ${half === 'tor' ? 'leave out' : 'print'} the IP address sentence`, async (t) => {
    const offered = await linked(t, 'simplex', { half });
    await offered.alice.engine.offerRoute(offered.aId, 'tox');
    await offered.quiet();
    assert.ok(offered.b.out.includes(last));
    assert.equal(offered.b.out.some((line) => line.includes(DIRECT_ADDRESS_WORDS)), half === 'direct');

    const offering = await linked(t, 'simplex', { policy: { offerTox: 'offer' }, half });
    await offering.b.lines('/offer-direct Alice');
    assert.ok(offering.b.asked.at(-1).endsWith(`${last} (yes/no) `));
    assert.equal(offering.b.asked.at(-1).includes(DIRECT_ADDRESS_WORDS), half === 'direct');
  });
}

test('with acceptSimplexOffer auto a relay offer is taken without a prompt', async (t) => {
  const users = await linked(t, 'tox', { acceptSimplexOffer: 'auto' });
  await users.alice.engine.offerRoute(users.aId, 'simplex');
  await users.quiet();
  assert.ok(!users.b.out.some((l) => l.includes('/accept-route')));
  assert.deepEqual((await viewOf(users.bob, users.bId)).routes, ['tox', 'simplex']);
});

test('an offer from a contact whose key changed is not printed and cannot be accepted', async (t) => {
  const users = await linked(t, 'tox');
  await users.alice.engine.offerRoute(users.aId, 'simplex');
  await users.alice.engine.rotateKey(users.aId);
  await users.quiet();
  const held = await viewOf(users.bob, users.bId);
  assert.equal(held.keyChangePending, true);
  assert.deepEqual(held.routeOffer, { transport: 'simplex' });
  assert.match((await users.b.lines('/accept-route Alice'))[0], /Alice has no route offer waiting\./);
  assert.match((await users.b.lines('/offer-relay Alice'))[0], /Finish the handshake/);
});

async function twoRouted(t, options) {
  const users = await linked(t, 'tox', options);
  await users.alice.engine.offerRoute(users.aId, 'simplex');
  await users.quiet();
  await users.bob.engine.acceptRouteOffer(users.bId);
  await users.quiet();
  assert.deepEqual((await viewOf(users.bob, users.bId)).routes, ['tox', 'simplex']);
  return users;
}

const CHOICES = routePolicyChoices(NETWORKS);

test('/route shows the contact\'s route policy and the choices by what each network does', async (t) => {
  const users = await twoRouted(t);
  assert.deepEqual(await users.b.lines('/route Alice'), [
    `Messages to Alice: ${CHOICES[1][1]}.`,
    `  /route Alice tox      ${CHOICES[0][1]}`,
    `  /route Alice simplex  ${CHOICES[1][1]}`,
    `  /route Alice auto     ${CHOICES[2][1]}`,
  ]);
});

test('/route sets the policy by network name, label or auto', async (t) => {
  const users = await twoRouted(t);
  assert.deepEqual(await users.b.lines('/route Alice auto'), [`Messages to Alice: ${CHOICES[2][1]}.`]);
  assert.equal((await viewOf(users.bob, users.bId)).routePolicy, 'auto');
  assert.deepEqual(await users.b.lines('/route Alice taw'), [`Messages to Alice: ${CHOICES[0][1]}.`]);
  assert.equal((await viewOf(users.bob, users.bId)).routePolicy, 'tox');
  await users.b.lines('/chat Alice');
  assert.deepEqual(await users.b.lines('/route simplex'), [`Messages to Alice: ${CHOICES[1][1]}.`]);
  assert.equal((await viewOf(users.bob, users.bId)).routePolicy, 'simplex');
});

test('under firstFallback ask, /route auto asks with the Either words and records the consent; no keeps the policy', async (t) => {
  const asking = { policy: { firstFallback: 'ask' }, firstFallback: 'ask' };
  const users = await twoRouted(t, asking);
  users.b.answers.push('no');
  assert.deepEqual(await users.b.lines('/route Alice auto'), ['Not changed.']);
  assert.deepEqual(users.b.asked, [`Messages to Alice: ${CHOICES[2][1]}? (yes/no) `]);
  assert.equal((await viewOf(users.bob, users.bId)).routePolicy, 'simplex');
  assert.deepEqual(await users.b.lines('/route Alice auto'), [`Messages to Alice: ${CHOICES[2][1]}.`]);
  const view = await viewOf(users.bob, users.bId);
  assert.equal(view.fallbackConsent, true);
  assert.equal(view.fallbackPending, false);
});

test('/route shows a contact on auto without consent as going through a relay until confirmed', async (t) => {
  const users = await twoRouted(t, { policy: { firstFallback: 'ask' }, firstFallback: 'ask', routePolicyDefault: 'auto' });
  await users.bob.engine.setRoutePolicy(users.bId, 'simplex');
  await users.bob.engine.setRoutePolicy(users.bId, 'auto');
  assert.deepEqual((await users.b.lines('/route Alice')).slice(0, 2), [
    `Messages to Alice: ${CHOICES[2][1]}.`,
    `${FALLBACK_PENDING_WORDS} Confirm with /route Alice auto.`,
  ]);
});

test('under firstFallback silent, /route auto asks nothing', async (t) => {
  const users = await twoRouted(t, { policy: { firstFallback: 'silent' } });
  assert.deepEqual(await users.b.lines('/route Alice auto'), [`Messages to Alice: ${CHOICES[2][1]}.`]);
  assert.deepEqual(users.b.asked, []);
});

test('/route refuses a contact with one route', async (t) => {
  const users = await linked(t, 'tox');
  assert.match((await users.b.lines('/route Alice auto'))[0], /Alice has one route\./);
  assert.equal((await viewOf(users.bob, users.bId)).routePolicy, 'simplex');
});

test('/help lists the route commands only with two networks', () => {
  for (const command of ['/offer-relay ', '/accept-route ', '/decline-route ', '/withdraw-route ', '/route ']) {
    assert.ok(helpText({}, '', { networks: true }).includes(`  ${command}`), command);
    assert.ok(!helpText({}, '', { networks: false }).includes(`  ${command}`), command);
  }
  assert.ok(helpText({}, '', { networks: true, directOffer: true }).includes('  /offer-direct '));
  assert.ok(!helpText({}, '', { networks: true }).includes('/offer-direct'));
  assert.ok(!helpText({}, '', { networks: false, directOffer: true }).includes('/offer-direct'));
});

const OFFERING = { policy: { offerTox: 'offer' } };

test('/offer-direct asks with the direct words, offers Tox to a SimpleX contact, and the answer adds the route without a prompt', async (t) => {
  const users = await linked(t, 'simplex', OFFERING);
  users.b.answers.push('no');
  assert.deepEqual(await users.b.lines('/offer-direct Alice'), ['Not offered.']);
  assert.equal((await viewOf(users.alice, users.aId)).routeOffer, null);

  assert.deepEqual(await users.b.lines('/offer-direct Alice'), [outgoingOfferWords({ name: 'Alice', label: 'Taw' })]);
  assert.equal(users.b.asked.at(-1), `${OFFER_DIRECT_WORDS} to Alice? ${offerDirectWords({ name: 'Alice', label: 'Taw' })} (yes/no) `);
  assert.ok(users.b.asked.at(-1).includes(DELIVERY_WORDS.direct));
  assert.deepEqual((await viewOf(users.bob, users.bId)).outgoingRouteOffer, { transport: 'tox' });
  assert.ok((await users.b.lines('/chat Alice')).includes(
    `${outgoingOfferWords({ name: 'Alice', label: 'Taw' })} Withdraw it with /withdraw-route Alice.`,
  ));
  assert.match((await users.b.lines('/offer-direct Alice'))[0], /Alice cannot be offered a direct route now\./);
  await users.quiet();
  assert.deepEqual((await viewOf(users.alice, users.aId)).routeOffer, { transport: 'tox' });

  const asked = users.b.asked.length;
  await users.a.lines('/accept-route Bob');
  await users.quiet();
  assert.equal(users.b.asked.length, asked, 'no second tap on the offerer');
  assert.deepEqual((await viewOf(users.bob, users.bId)).routes, ['simplex', 'tox']);
  assert.ok(users.b.out.includes('Taw route added for Alice.'));
});

test('/offer-direct is refused while offerTox is off and for a Tox contact', async (t) => {
  const off = await linked(t, 'simplex');
  assert.match((await off.b.lines('/offer-direct Alice'))[0], /Offering a direct route is off in this app\./);
  assert.equal((await viewOf(off.bob, off.bId)).outgoingRouteOffer, null);
  const onTox = await linked(t, 'tox', OFFERING);
  assert.match((await onTox.b.lines('/offer-direct Alice'))[0], /Alice cannot be offered a direct route now\./);
});

test('/withdraw-route asks, clears the open offer, and a later answer is held as an offer', async (t) => {
  const users = await linked(t, 'simplex', OFFERING);
  assert.match((await users.b.lines('/withdraw-route Alice'))[0], /You have no route offer out to Alice\./);
  await users.b.lines('/offer-direct Alice');
  await users.quiet();
  users.b.answers.push('no');
  assert.deepEqual(await users.b.lines('/withdraw-route Alice'), ['Not withdrawn.']);
  assert.deepEqual((await viewOf(users.bob, users.bId)).outgoingRouteOffer, { transport: 'tox' });

  assert.deepEqual(await users.b.lines('/withdraw-route Alice'), ['Withdrew the Taw route offer to Alice.']);
  assert.equal(users.b.asked.at(-1), `Withdraw the Taw route offer to Alice? ${withdrawOfferWords({ name: 'Alice', label: 'Taw' })} (yes/no) `);
  assert.equal((await viewOf(users.bob, users.bId)).outgoingRouteOffer, null);

  await users.alice.engine.acceptRouteOffer(users.aId);
  await users.quiet();
  const after = await viewOf(users.bob, users.bId);
  assert.deepEqual(after.routes, ['simplex']);
  assert.deepEqual(after.routeOffer, { transport: 'tox' });
  assert.ok(users.b.out.some((l) => l === '  Accept with /accept-route Alice, or /decline-route Alice.'));
});
