import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import {
  CONFIRM_FALLBACK_WORDS, DELIVERY_WORDS, DIRECT_ADDRESS_WORDS, FALLBACK_PENDING_WORDS, OFFER_DIRECT_WORDS, OFFER_RELAY_WORDS, ROUTE_POLICY_WORDS, WITHDRAW_OFFER_WORDS, offerDirectWords, offerRelayWords,
  outgoingOfferWords, routeOfferWords, routePolicyChoices, withdrawOfferWords,
} from '../../desktop/renderer/words.js';
import { withCapabilities } from './helpers.mjs';
import {
  BUILDS, bridgedHost, runRenderer, settle, buttons, textNodes,
} from './renderer-helpers.mjs';

const MARKS = { tox: 'Taw', simplex: 'Relays' };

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
  const drivers = [
    withCapabilities(tox.driver, { invite: false, address: false }),
    withCapabilities(simplex.driver, { addById: false, reactions: false }),
  ];
  return { both, drivers, tox };
}

const brandOf = (drivers) => ({
  ...BUILDS['tox-like'].brand,
  drivers: drivers.map((d) => ({ id: d.id, create: () => d })),
  networkMarks: MARKS,
});

const value = async (promise) => {
  const result = await promise;
  assert.equal(result.ok, true, result.error);
  return result.value;
};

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

function contactNamed(root, name) {
  const found = root.querySelectorAll('.contact-item').find((item) => textNodes(item).includes(name));
  assert.ok(found, `no contact ${name}`);
  return found;
}

async function linked(t, primary, options = {}) {
  const nets = twoNets();
  const drivers = primary === 'tox' ? nets.drivers : [nets.drivers[1], nets.drivers[0]];
  const a = await bridgedHost(t, nets.both, drivers[0], { bridgeName: 'alice', drivers, ...options });
  const b = await bridgedHost(t, nets.both, drivers[0], { bridgeName: BUILDS['tox-like'].brand.bridgeName, drivers, ...options });
  await value(a.api.createProfile({ pin: 'alice-pin-1', confirm: 'alice-pin-1' }));
  await value(b.api.createProfile({ pin: 'bob-pin-1', confirm: 'bob-pin-1' }));
  const quiet = () => settle(nets.both, a, b);
  let aId;
  let bId;
  if (primary === 'tox') {
    aId = (await value(a.api.addFriend({ toxId: (await value(b.api.overview())).myToxId, name: 'Bob', transport: 'tox' }))).id;
    await quiet();
    const [request] = (await value(b.api.overview())).requests;
    bId = (await value(b.api.acceptRequest({ publicKey: request.requester, name: 'Alice', transport: 'tox' }))).id;
  } else {
    const { contact, link } = await value(a.api.invite({ name: 'Bob', transport: 'simplex' }));
    aId = contact.id;
    bId = (await value(b.api.connect({ link, name: 'Alice', transport: 'simplex' }))).id;
  }
  await quiet();
  return {
    nets, drivers, a, b, aId, bId, quiet,
  };
}

function inHalf(api, half) {
  if (!half) return api;
  return {
    ...api,
    overview: async (arg) => {
      const result = await api.overview(arg);
      return result.ok ? { ...result, value: { ...result.value, half } } : result;
    },
  };
}

async function show(t, side, users, { half = null } = {}) {
  const recorded = recording(inHalf(side.api, half));
  const { root, doc } = await runRenderer(t, { brand: brandOf(users.drivers), driver: side.driver, api: recorded.api });
  await users.quiet();
  return { root, doc, calls: recorded.calls };
}

const contactIn = async (h, id) => (await value(h.api.overview())).contacts.find((c) => c.id === id);
const sheetOf = (root) => root.querySelector('.route-offer');

test('a Tox contact is offered a relay route from the conversation after a confirm that says what the contact gets', async (t) => {
  const users = await linked(t, 'tox');
  const { root, doc, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();

  const opening = buttonNamed(root, OFFER_RELAY_WORDS).click();
  await users.quiet();
  const dialog = doc.body.querySelector('.modal');
  assert.deepEqual(textNodes(dialog).slice(0, 2), [`${OFFER_RELAY_WORDS} to Alice?`, offerRelayWords({ name: 'Alice', label: 'Relays' })]);
  assert.ok(textNodes(dialog)[1].endsWith(DELIVERY_WORDS.relays));
  await buttonNamed(dialog, 'Offer').click();
  await opening;
  await users.quiet();

  assert.deepEqual(calls.filter((c) => c.name === 'offerRoute').map((c) => c.arg), [{ contactId: users.bId, transport: 'simplex' }]);
  assert.ok(!buttons(root).includes(OFFER_RELAY_WORDS), 'no second offer while the route is held');
  assert.ok(textNodes(root).includes('You offered Alice a Relays route.'));
  assert.deepEqual((await contactIn(users.a, users.aId)).routeOffer, { transport: 'simplex' });
});

test('a relay offer waiting for an answer shows as offered, not as a route, and Withdraw clears it so it can be offered again', async (t) => {
  const users = await linked(t, 'tox');
  const { root, doc, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  const opening = buttonNamed(root, OFFER_RELAY_WORDS).click();
  await users.quiet();
  await buttonNamed(doc.body.querySelector('.modal'), 'Offer').click();
  await opening;
  await users.quiet();

  const waiting = root.querySelector('.route-offer-out');
  assert.ok(waiting, 'the waiting offer is shown');
  assert.deepEqual(textNodes(waiting).slice(0, 1), [outgoingOfferWords({ name: 'Alice', label: 'Relays' })]);
  assert.equal(root.querySelector('.route-policy'), null);

  const asking = buttonNamed(waiting, WITHDRAW_OFFER_WORDS).click();
  await users.quiet();
  const dialog = doc.body.querySelector('.modal');
  assert.deepEqual(textNodes(dialog).slice(0, 2), ['Withdraw the Relays route offer to Alice?', withdrawOfferWords({ name: 'Alice', label: 'Relays', byAddress: false })]);
  await buttonNamed(dialog, WITHDRAW_OFFER_WORDS).click();
  await asking;
  await users.quiet();

  assert.equal(root.querySelector('.route-offer-out'), null);
  assert.deepEqual((await contactIn(users.b, users.bId)).routes, ['tox']);
  assert.ok(buttons(root).includes(OFFER_RELAY_WORDS), 'a new offer can be made');
  assert.equal(calls.filter((c) => c.name === 'withdrawRoute').length, 1);
});

test('cancelling the confirm sends nothing', async (t) => {
  const users = await linked(t, 'tox');
  const { root, doc, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  const opening = buttonNamed(root, OFFER_RELAY_WORDS).click();
  await users.quiet();
  await buttonNamed(doc.body.querySelector('.modal'), 'Cancel').click();
  await opening;
  await users.quiet();
  assert.deepEqual(calls.filter((c) => c.name === 'offerRoute'), []);
  assert.equal((await contactIn(users.a, users.aId)).routeOffer, null);
});

test('the offer entry is not shown for a SimpleX contact', async (t) => {
  const onRelays = await linked(t, 'simplex');
  const shown = await show(t, onRelays.b, onRelays);
  await contactNamed(shown.root, 'Alice').click();
  await onRelays.quiet();
  assert.ok(!buttons(shown.root).includes(OFFER_RELAY_WORDS));
});

test('the offer entry is not shown before keys are exchanged', async (t) => {
  const nets = twoNets();
  const a = await bridgedHost(t, nets.both, nets.drivers[0], { bridgeName: 'alice', drivers: nets.drivers });
  const b = await bridgedHost(t, nets.both, nets.drivers[0], { bridgeName: BUILDS['tox-like'].brand.bridgeName, drivers: nets.drivers });
  await value(a.api.createProfile({ pin: 'alice-pin-1', confirm: 'alice-pin-1' }));
  await value(b.api.createProfile({ pin: 'bob-pin-1', confirm: 'bob-pin-1' }));
  await value(b.api.addFriend({ toxId: (await value(a.api.overview())).myToxId, name: 'Alice', transport: 'tox' }));
  const { root } = await show(t, b, { drivers: nets.drivers, quiet: () => settle(nets.both, a, b) });
  await contactNamed(root, 'Alice').click();
  await settle(nets.both, a, b);
  assert.notEqual((await value(b.api.overview())).contacts[0].handshake, 'complete');
  assert.ok(!buttons(root).includes(OFFER_RELAY_WORDS));
});

test('the accept sheet for a relay offer says what the contact holds, and Accept adds the route', async (t) => {
  const users = await linked(t, 'tox');
  await value(users.a.api.offerRoute({ contactId: users.aId, transport: 'simplex' }));
  await users.quiet();
  const { root, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();

  const expected = routeOfferWords({
    name: 'Alice', label: 'Relays', delivery: 'relays', byAddress: false,
  });
  assert.deepEqual(expected, [
    'Alice offered Relays as a second route to each other.',
    'If you accept, Alice gets a Relays connection to you that no other contact has.',
    DELIVERY_WORDS.relays,
  ]);
  assert.deepEqual(textNodes(sheetOf(root)), [...expected, 'Accept', 'Decline']);

  await buttonNamed(sheetOf(root), 'Accept').click();
  await users.quiet();
  assert.deepEqual(calls.filter((c) => c.name === 'acceptRoute').map((c) => c.arg), [{ contactId: users.bId }]);
  assert.equal(sheetOf(root), null);
  assert.deepEqual((await contactIn(users.b, users.bId)).routes, ['tox', 'simplex']);
  assert.ok(textNodes(root).includes('Relays route added for Alice.'));
});

test('tapping Accept twice before the first answer sends one acceptRoute and opens no error dialog', async (t) => {
  const users = await linked(t, 'tox');
  await value(users.a.api.offerRoute({ contactId: users.aId, transport: 'simplex' }));
  await users.quiet();
  const { root, doc, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();

  const accept = buttonNamed(sheetOf(root), 'Accept');
  accept.click();
  accept.click();
  accept.click();
  await users.quiet();
  await settle(users.nets.both, users.b);
  assert.equal(calls.filter((c) => c.name === 'acceptRoute').length, 1);
  assert.equal(doc.body.querySelector('.modal'), null);
  assert.deepEqual((await contactIn(users.b, users.bId)).routes, ['tox', 'simplex']);
});

test('Decline clears the offer and adds no route', async (t) => {
  const users = await linked(t, 'tox');
  await value(users.a.api.offerRoute({ contactId: users.aId, transport: 'simplex' }));
  await users.quiet();
  const { root, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  await buttonNamed(sheetOf(root), 'Decline').click();
  await users.quiet();
  assert.deepEqual(calls.filter((c) => c.name === 'declineRoute').map((c) => c.arg), [{ contactId: users.bId }]);
  assert.equal(sheetOf(root), null);
  const after = await contactIn(users.b, users.bId);
  assert.deepEqual(after.routes, ['tox']);
  assert.equal(after.routeOffer, null);
});

test('a Tox offer to a SimpleX contact shows the direct words, including the IP address sentence', async (t) => {
  const users = await linked(t, 'simplex');
  await value(users.a.api.offerRoute({ contactId: users.aId, transport: 'tox' }));
  await users.quiet();
  const { root } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  const expected = [
    'Alice offered Taw as a second route to each other.',
    'If you accept, Alice gets your Taw address, the same one your other Taw contacts have.',
    `${DELIVERY_WORDS.direct} ${DIRECT_ADDRESS_WORDS}`,
  ];
  assert.deepEqual(textNodes(sheetOf(root)), [...expected, 'Accept', 'Decline']);
  await buttonNamed(sheetOf(root), 'Accept').click();
  await users.quiet();
  assert.deepEqual((await contactIn(users.b, users.bId)).routes, ['simplex', 'tox']);
});

test('with acceptSimplexOffer auto a relay offer is taken without the sheet; a Tox offer still shows it', async (t) => {
  const relayed = await linked(t, 'tox', { policy: { acceptSimplexOffer: 'auto' } });
  await value(relayed.a.api.offerRoute({ contactId: relayed.aId, transport: 'simplex' }));
  await relayed.quiet();
  const { root } = await show(t, relayed.b, relayed);
  await contactNamed(root, 'Alice').click();
  await relayed.quiet();
  assert.equal(sheetOf(root), null);
  assert.deepEqual((await contactIn(relayed.b, relayed.bId)).routes, ['tox', 'simplex']);

  const direct = await linked(t, 'simplex', { policy: { acceptSimplexOffer: 'auto' } });
  await value(direct.a.api.offerRoute({ contactId: direct.aId, transport: 'tox' }));
  await direct.quiet();
  assert.deepEqual((await contactIn(direct.b, direct.bId)).routeOffer, { transport: 'tox' });
  assert.deepEqual((await contactIn(direct.b, direct.bId)).routes, ['simplex']);
});

const OFFERING = { policy: { offerTox: 'offer' } };
const waitingOf = (root) => root.querySelector('.route-offer-out');

async function openOn(t, users, side = users.b) {
  const shown = await show(t, side, users);
  await contactNamed(shown.root, 'Alice').click();
  await users.quiet();
  return shown;
}

async function offerDirect(users, { root, doc }) {
  const opening = buttonNamed(root, OFFER_DIRECT_WORDS).click();
  await users.quiet();
  const dialog = doc.body.querySelector('.modal');
  const words = textNodes(dialog).slice(0, 2);
  await buttonNamed(dialog, 'Offer').click();
  await opening;
  await users.quiet();
  return words;
}

for (const [half, last] of [['direct', `${DELIVERY_WORDS.direct} ${DIRECT_ADDRESS_WORDS}`], ['tor', DELIVERY_WORDS.direct]]) {
  test(`in the ${half} half the Tox offer sheet and the offer-direct confirm end with ${half === 'tor' ? 'no' : 'the'} IP address sentence`, async (t) => {
    const offered = await linked(t, 'simplex');
    await value(offered.a.api.offerRoute({ contactId: offered.aId, transport: 'tox' }));
    await offered.quiet();
    const { root } = await show(t, offered.b, offered, { half });
    await contactNamed(root, 'Alice').click();
    await offered.quiet();
    assert.deepEqual(textNodes(sheetOf(root)).slice(-3), [last, 'Accept', 'Decline']);

    const offering = await linked(t, 'simplex', OFFERING);
    const shown = await show(t, offering.b, offering, { half });
    await contactNamed(shown.root, 'Alice').click();
    await offering.quiet();
    const [, words] = await offerDirect(offering, shown);
    assert.ok(words.endsWith(last));
    assert.equal(words.includes(DIRECT_ADDRESS_WORDS), half === 'direct');
  });
}

test('with offerTox offer, a SimpleX contact is offered a direct route after a confirm with the direct words, and the answer adds it without a tap', async (t) => {
  const users = await linked(t, 'simplex', OFFERING);
  const shown = await openOn(t, users);
  assert.deepEqual(await offerDirect(users, shown), [`${OFFER_DIRECT_WORDS} to Alice?`, offerDirectWords({ name: 'Alice', label: 'Taw' })]);
  assert.ok(offerDirectWords({ name: 'Alice', label: 'Taw' }).endsWith(`${DELIVERY_WORDS.direct} ${DIRECT_ADDRESS_WORDS}`));

  assert.deepEqual(shown.calls.filter((c) => c.name === 'offerRoute').map((c) => c.arg), [{ contactId: users.bId, transport: 'tox' }]);
  assert.deepEqual(textNodes(waitingOf(shown.root)), [outgoingOfferWords({ name: 'Alice', label: 'Taw' }), WITHDRAW_OFFER_WORDS]);
  assert.ok(!buttons(shown.root).includes(OFFER_DIRECT_WORDS), 'no second offer while one is open');
  assert.deepEqual((await contactIn(users.a, users.aId)).routeOffer, { transport: 'tox' });

  await value(users.a.api.acceptRoute({ contactId: users.aId }));
  await users.quiet();
  assert.deepEqual((await contactIn(users.b, users.bId)).routes, ['simplex', 'tox']);
  assert.equal(waitingOf(shown.root), null);
  assert.equal(sheetOf(shown.root), null);
  assert.ok(textNodes(shown.root).includes('Taw route added for Alice.'));
  assert.ok(!buttons(shown.root).includes(OFFER_DIRECT_WORDS));
});

test('cancelling the direct route confirm sends nothing', async (t) => {
  const users = await linked(t, 'simplex', OFFERING);
  const { root, doc, calls } = await openOn(t, users);
  const opening = buttonNamed(root, OFFER_DIRECT_WORDS).click();
  await users.quiet();
  await buttonNamed(doc.body.querySelector('.modal'), 'Cancel').click();
  await opening;
  await users.quiet();
  assert.deepEqual(calls.filter((c) => c.name === 'offerRoute'), []);
  assert.equal(waitingOf(root), null);
  assert.equal((await contactIn(users.a, users.aId)).routeOffer, null);
});

test('the direct route entry is hidden while offerTox is off', async (t) => {
  for (const options of [{}, { policy: { offerTox: 'off' } }]) {
    const users = await linked(t, 'simplex', options);
    const { root } = await openOn(t, users);
    assert.ok(!buttons(root).includes(OFFER_DIRECT_WORDS), JSON.stringify(options));
  }
});

test('the direct route entry is not shown for a Tox contact, before keys are exchanged, or while an offer is held', async (t) => {
  const onTox = await linked(t, 'tox', OFFERING);
  assert.ok(!buttons((await openOn(t, onTox)).root).includes(OFFER_DIRECT_WORDS));

  const offered = await linked(t, 'simplex', OFFERING);
  await value(offered.a.api.offerRoute({ contactId: offered.aId, transport: 'tox' }));
  await offered.quiet();
  const held = await openOn(t, offered);
  assert.ok(sheetOf(held.root));
  assert.ok(!buttons(held.root).includes(OFFER_DIRECT_WORDS));

  const nets = twoNets();
  const drivers = [nets.drivers[1], nets.drivers[0]];
  const a = await bridgedHost(t, nets.both, drivers[0], { bridgeName: 'alice', drivers, ...OFFERING });
  const b = await bridgedHost(t, nets.both, drivers[0], { bridgeName: BUILDS['tox-like'].brand.bridgeName, drivers, ...OFFERING });
  await value(a.api.createProfile({ pin: 'alice-pin-1', confirm: 'alice-pin-1' }));
  await value(b.api.createProfile({ pin: 'bob-pin-1', confirm: 'bob-pin-1' }));
  await value(b.api.invite({ name: 'Alice', transport: 'simplex' }));
  const early = await openOn(t, { drivers, quiet: () => settle(nets.both, a, b) }, b);
  assert.notEqual((await value(b.api.overview())).contacts[0].handshake, 'complete');
  assert.ok(!buttons(early.root).includes(OFFER_DIRECT_WORDS));
});

test('Withdraw asks, clears the open offer, and a later answer is held as an offer to accept or decline', async (t) => {
  const users = await linked(t, 'simplex', OFFERING);
  const shown = await openOn(t, users);
  await offerDirect(users, shown);

  const asking = buttonNamed(waitingOf(shown.root), WITHDRAW_OFFER_WORDS).click();
  await users.quiet();
  const dialog = shown.doc.body.querySelector('.modal');
  assert.deepEqual(textNodes(dialog).slice(0, 2), ['Withdraw the Taw route offer to Alice?', withdrawOfferWords({ name: 'Alice', label: 'Taw' })]);
  await buttonNamed(dialog, WITHDRAW_OFFER_WORDS).click();
  await asking;
  await users.quiet();

  assert.deepEqual(shown.calls.filter((c) => c.name === 'withdrawRoute').map((c) => c.arg), [{ contactId: users.bId }]);
  assert.equal(waitingOf(shown.root), null);
  assert.equal((await contactIn(users.b, users.bId)).outgoingRouteOffer, null);
  assert.ok(buttons(shown.root).includes(OFFER_DIRECT_WORDS), 'the entry is back once nothing is open');

  await value(users.a.api.acceptRoute({ contactId: users.aId }));
  await users.quiet();
  const after = await contactIn(users.b, users.bId);
  assert.deepEqual(after.routes, ['simplex']);
  assert.deepEqual(after.routeOffer, { transport: 'tox' });
  assert.deepEqual(textNodes(sheetOf(shown.root)).slice(-2), ['Accept', 'Decline']);
});

test('cancelling Withdraw keeps the offer open', async (t) => {
  const users = await linked(t, 'simplex', OFFERING);
  const shown = await openOn(t, users);
  await offerDirect(users, shown);
  const asking = buttonNamed(waitingOf(shown.root), WITHDRAW_OFFER_WORDS).click();
  await users.quiet();
  await buttonNamed(shown.doc.body.querySelector('.modal'), 'Cancel').click();
  await asking;
  await users.quiet();
  assert.deepEqual(shown.calls.filter((c) => c.name === 'withdrawRoute'), []);
  assert.deepEqual((await contactIn(users.b, users.bId)).outgoingRouteOffer, { transport: 'tox' });
  assert.ok(waitingOf(shown.root));
});

const policyPicker = (root) => root.querySelector('.route-policy');
const optionsOf = (group) => group.querySelectorAll('button').map((b) => [b.getAttribute('data-value'), textNodes(b)[0]]);
const pickedIn = (group) => group.querySelectorAll('button').find((b) => b.getAttribute('aria-checked') === 'true')?.getAttribute('data-value');
const choose = (group, value) => group.querySelectorAll('button').find((b) => b.getAttribute('data-value') === value).click();

async function twoRouted(t, options) {
  const users = await linked(t, 'tox', options);
  await value(users.a.api.offerRoute({ contactId: users.aId, transport: 'simplex' }));
  await users.quiet();
  await value(users.b.api.acceptRoute({ contactId: users.bId }));
  await users.quiet();
  assert.deepEqual((await contactIn(users.b, users.bId)).routes, ['tox', 'simplex']);
  return users;
}

test('a contact with two routes has the route policy picker, each choice named by what the network does', async (t) => {
  const users = await twoRouted(t);
  const { root, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  const picker = policyPicker(root);
  assert.ok(picker, 'no route policy picker');
  assert.equal(picker.getAttribute('aria-label'), ROUTE_POLICY_WORDS);
  assert.deepEqual(optionsOf(picker), routePolicyChoices([
    { id: 'tox', label: 'Taw', delivery: 'direct' }, { id: 'simplex', label: 'Relays', delivery: 'relays' },
  ]));
  assert.equal(pickedIn(picker), 'simplex');

  await choose(picker, 'tox');
  await users.quiet();
  assert.deepEqual(calls.filter((c) => c.name === 'setRoutePolicy').map((c) => c.arg), [{ contactId: users.bId, policy: 'tox' }]);
  assert.equal((await contactIn(users.b, users.bId)).routePolicy, 'tox');
  assert.equal(pickedIn(policyPicker(root)), 'tox');
});

const menuOf = (root) => root.querySelector('.conv-head .head-menu-items');
const outsideMenu = (root) => root.querySelector('.conv-head').children.filter((n) => !n.classList.contains('head-menu'));

test('the route actions sit in the conversation menu, per route state, and the network mark stays in the head', async (t) => {
  const users = await linked(t, 'simplex', OFFERING);
  const shown = await openOn(t, users);
  assert.deepEqual(outsideMenu(shown.root).filter((n) => n.tagName === 'BUTTON').map((b) => b.textContent), ['‹ Contacts', '×']);
  assert.ok(outsideMenu(shown.root).some((n) => n.classList.contains('network')), 'the network mark is outside the menu');
  const oneRoute = buttons(menuOf(shown.root));
  assert.deepEqual(oneRoute.filter((label) => [OFFER_DIRECT_WORDS, OFFER_RELAY_WORDS, WITHDRAW_OFFER_WORDS, 'Safety number'].includes(label)), ['Safety number', OFFER_DIRECT_WORDS]);
  assert.equal(menuOf(shown.root).querySelector('.route-policy'), null);

  await offerDirect(users, shown);
  const offered = buttons(menuOf(shown.root));
  assert.ok(offered.includes(WITHDRAW_OFFER_WORDS) && !offered.includes(OFFER_DIRECT_WORDS), 'Withdraw takes the offer\'s place');
  assert.ok(waitingOf(shown.root), 'the waiting banner stays in the conversation');

  const routed = await twoRouted(t);
  const two = await openOn(t, routed);
  assert.ok(menuOf(two.root).querySelector('.route-policy'), 'Send over is in the menu');
  assert.ok(!buttons(menuOf(two.root)).includes(OFFER_RELAY_WORDS), 'no offer once both routes are held');
});

const EITHER = routePolicyChoices([
  { id: 'tox', label: 'Taw', delivery: 'direct' }, { id: 'simplex', label: 'Relays', delivery: 'relays' },
])[2][1];

async function pickEither(users, root, doc) {
  const changing = choose(policyPicker(root), 'auto');
  await users.quiet();
  return { changing, dialog: doc.body.querySelector('.modal') };
}

test('a contact on auto from the default after a route add shows no relay banner', async (t) => {
  const users = await twoRouted(t, { policy: { firstFallback: 'ask', routePolicyDefault: 'auto' } });
  const { root } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  assert.equal(pickedIn(policyPicker(root)), 'auto');
  assert.equal(root.querySelector('.fallback-pending'), null);
});

test('under firstFallback ask, choosing Either confirms with the label\'s words and records the consent', async (t) => {
  const users = await twoRouted(t, { policy: { firstFallback: 'ask' } });
  const { root, doc, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  const { changing, dialog } = await pickEither(users, root, doc);
  assert.ok(dialog, 'no confirm');
  assert.deepEqual(textNodes(dialog).slice(0, 2), [ROUTE_POLICY_WORDS, EITHER]);
  await buttonNamed(dialog, CONFIRM_FALLBACK_WORDS).click();
  await changing;
  await users.quiet();
  assert.deepEqual(calls.filter((c) => c.name === 'setRoutePolicy').map((c) => c.arg), [{ contactId: users.bId, policy: 'auto', consent: true }]);
  const view = await contactIn(users.b, users.bId);
  assert.equal(view.fallbackConsent, true);
  assert.equal(view.fallbackPending, false);
  assert.equal(root.querySelector('.fallback-pending'), null);
});

test('cancelling the Either confirm changes nothing', async (t) => {
  const users = await twoRouted(t, { policy: { firstFallback: 'ask' } });
  const { root, doc, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  const { changing, dialog } = await pickEither(users, root, doc);
  await buttonNamed(dialog, 'Cancel').click();
  await changing;
  await users.quiet();
  assert.deepEqual(calls.filter((c) => c.name === 'setRoutePolicy'), []);
  assert.equal((await contactIn(users.b, users.bId)).routePolicy, 'simplex');
});

test('under firstFallback silent, choosing Either asks nothing', async (t) => {
  const users = await twoRouted(t, { policy: { firstFallback: 'silent' } });
  const { root, doc, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  const { changing, dialog } = await pickEither(users, root, doc);
  await changing;
  assert.equal(dialog, null);
  assert.deepEqual(calls.filter((c) => c.name === 'setRoutePolicy').map((c) => c.arg), [{ contactId: users.bId, policy: 'auto' }]);
});

test('a contact on auto without consent shows the relay banner until Confirm records the consent', async (t) => {
  const users = await twoRouted(t, { policy: { firstFallback: 'ask', routePolicyDefault: 'auto' } });
  await value(users.b.api.setRoutePolicy({ contactId: users.bId, policy: 'simplex' }));
  await value(users.b.api.setRoutePolicy({ contactId: users.bId, policy: 'auto' }));
  const { root, doc, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  const banner = root.querySelector('.fallback-pending');
  assert.ok(banner, 'no banner');
  assert.equal(textNodes(banner)[0], FALLBACK_PENDING_WORDS);
  const confirming = buttonNamed(banner, CONFIRM_FALLBACK_WORDS).click();
  await users.quiet();
  const dialog = doc.body.querySelector('.modal');
  assert.deepEqual(textNodes(dialog).slice(0, 2), [ROUTE_POLICY_WORDS, EITHER]);
  await buttonNamed(dialog, CONFIRM_FALLBACK_WORDS).click();
  await confirming;
  await users.quiet();
  assert.deepEqual(calls.filter((c) => c.name === 'setRoutePolicy').map((c) => c.arg), [{ contactId: users.bId, policy: 'auto', consent: true }]);
  assert.equal(root.querySelector('.fallback-pending'), null);
});

test('choosing the policy already set calls nothing', async (t) => {
  const users = await twoRouted(t);
  const { root, calls } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  const picker = policyPicker(root);
  picker.value = 'simplex';
  await picker.dispatch('change');
  await users.quiet();
  assert.deepEqual(calls.filter((c) => c.name === 'setRoutePolicy'), []);
});

test('a contact with one route has no route policy picker', async (t) => {
  const users = await linked(t, 'tox');
  const { root } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  assert.equal(policyPicker(root), null);
});

test('no sheet for an offer from a contact whose key changed', async (t) => {
  const users = await linked(t, 'tox');
  await value(users.a.api.offerRoute({ contactId: users.aId, transport: 'simplex' }));
  await users.quiet();
  await value(users.a.api.rotateKey({ contactId: users.aId }));
  await users.quiet();
  const held = await contactIn(users.b, users.bId);
  assert.equal(held.keyChangePending, true);
  assert.deepEqual(held.routeOffer, { transport: 'simplex' });
  const { root } = await show(t, users.b, users);
  await contactNamed(root, 'Alice').click();
  await users.quiet();
  assert.equal(sheetOf(root), null);
  assert.ok(!buttons(root).includes(OFFER_RELAY_WORDS));
});

for (const primary of ['tox', 'simplex']) {
  test(`a contact on both routes, first added on ${primary}, is green while online on Tox or once heard over SimpleX`, async (t) => {
    const users = await linked(t, primary);
    const second = primary === 'tox' ? 'simplex' : 'tox';
    await value(users.a.api.offerRoute({ contactId: users.aId, transport: second }));
    await users.quiet();
    await value(users.b.api.acceptRoute({ contactId: users.bId }));
    await users.quiet();
    assert.deepEqual((await contactIn(users.b, users.bId)).routes, [primary, second]);
    const { root } = await show(t, users.b, users);
    const green = () => contactNamed(root, 'Alice').querySelector('.dot').classList.contains('on');
    const aliceTox = (await value(users.a.api.overview())).myToxId.split(':')[1];
    const aliceOnTox = async (online) => {
      users.nets.tox.setOnline(aliceTox, online);
      await users.quiet();
    };
    const aliceWritesOn = async (policy) => {
      await value(users.a.api.setRoutePolicy({ contactId: users.aId, policy }));
      await value(users.a.api.send({ contactId: users.aId, text: `over ${policy}` }));
      await users.quiet();
    };

    assert.equal(green(), true, 'online on Tox, nothing written');
    await aliceWritesOn('tox');
    await aliceOnTox(false);
    assert.equal(green(), false, 'offline on Tox, heard over Tox only');
    await aliceWritesOn('simplex');
    assert.equal(green(), true, 'offline on Tox, heard over SimpleX');
    await users.b.api.lock();
    await value(users.b.api.unlock({ pin: 'bob-pin-1' }));
    await users.quiet();
    assert.equal(green(), false, 'offline on Tox, not heard since the lock');
    await aliceOnTox(true);
    assert.equal(green(), true, 'back online on Tox');
  });
}
