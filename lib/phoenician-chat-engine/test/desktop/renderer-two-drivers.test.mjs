import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { tempDir } from '../helpers.mjs';
import { withCapabilities } from './helpers.mjs';
import {
  ONE_TIME_CODE_WORDS, myNetworkIdWords, groupNetworkWords, newNetworkGroupTitle, newNetworkGroupWords,
} from '../../desktop/renderer/words.js';
import { resolvePolicy } from '../../src/policy/policy.js';
import {
  BUILDS, actions, bridgedHost, runRenderer, settle, buttons, textNodes, withRequestView,
} from './renderer-helpers.mjs';

const BRAND = BUILDS['tox-like'].brand;
const PIN = 'pin-123456';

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
    withRequestView(withCapabilities(tox.driver, {
      invite: false, address: false, history: false, retention: false, images: false,
    }), 'publicKey'),
    withRequestView(withCapabilities(simplex.driver, { addById: false, reactions: false }), 'requestId'),
  ];
  return { both, drivers };
}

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

async function host(t, nets, options = {}) {
  const drivers = nets.drivers();
  return bridgedHost(t, nets.both, drivers[0], { bridgeName: BRAND.bridgeName, drivers, ...options });
}

function buttonNamed(node, label) {
  const found = node.querySelectorAll('button').find((b) => textNodes(b)[0] === label);
  assert.ok(found, `no ${label} button`);
  return found;
}

function addContactOpeners(root) {
  return root.querySelector('.sidebar').querySelectorAll('button').filter((b) => textNodes(b)[0]?.startsWith('+ Add '));
}

function contactNamed(root, name) {
  const found = root.querySelectorAll('.contact-item').find((item) => textNodes(item).includes(name));
  assert.ok(found, `no contact ${name}`);
  return found;
}

async function linkedTwice(t, nets) {
  const dataDir = await tempDir();
  const a = await host(t, nets, { dataDir });
  const b = await host(t, nets);
  await value(a.api.createProfile({ pin: PIN, confirm: PIN }));
  await value(b.api.createProfile({ pin: 'pin-654321', confirm: 'pin-654321' }));
  const recorded = recording(a.api);
  const { root, doc } = await runRenderer(t, { brand: BRAND, driver: a.driver, api: recorded.api });
  await settle(nets.both, a, b);

  assert.ok(root.querySelector('button.danger[data-action="clear-messages"]'));
  const [byId, byLink] = addContactOpeners(root);
  assert.ok(byId.querySelector('.network') && byLink.querySelector('.network'), 'each opener carries its network');

  await value(b.api.addFriend({ toxId: (await value(a.api.overview())).myToxId, name: 'Alice', transport: 'tox' }));
  await settle(nets.both, a, b);
  const card = root.querySelector('.request');
  assert.ok(card, 'the request shows');
  card.querySelector('input').value = 'Bob on tox';
  await buttonNamed(card, 'Accept').click();
  await settle(nets.both, a, b);
  const accepted = recorded.calls.find((c) => c.name === 'acceptRequest');
  assert.equal(accepted.arg.transport, 'tox');
  assert.equal(typeof accepted.arg.publicKey, 'string');

  const choosing = addContactOpeners(root)[1].click();
  await settle(nets.both, a, b);
  await buttonNamed(doc.body.querySelector('.modal'), ONE_TIME_CODE_WORDS).click();
  await settle(nets.both, a, b);
  doc.body.querySelector('[data-keep="invite-name"]').value = 'Bob on relays';
  const submitting = doc.body.querySelector('.modal form').dispatch('submit');
  await settle(nets.both, a, b);
  const invited = recorded.calls.find((c) => c.name === 'invite');
  assert.equal(invited.arg.transport, 'simplex');
  await buttonNamed(doc.body.querySelector('.modal'), 'Done').click();
  await submitting;
  await choosing;
  await value(b.api.connect({ link: invited.result.value.link, name: 'Alice on relays', transport: 'simplex' }));
  await settle(nets.both, a, b);

  const contacts = (await value(a.api.overview())).contacts;
  assert.deepEqual(contacts.map((c) => [c.name, c.transport]).sort(), [['Bob on relays', 'simplex'], ['Bob on tox', 'tox']]);
  return {
    a, b, root, doc, dataDir, recorded, contacts,
  };
}

test('two drivers: each contact is gated by its own network and the forms pass the network that has the capability', async (t) => {
  const nets = twoNets();
  const { a, b, root } = await linkedTwice(t, nets);

  await contactNamed(root, 'Bob on tox').click();
  await settle(nets.both, a, b);
  let shown = buttons(root);
  assert.ok(!shown.includes('Clear'), 'no Clear on a network that keeps nothing');
  assert.ok(!shown.includes('Image'), 'no picker on a network without images');
  assert.equal(root.querySelector('.retention'), null);
  assert.equal(buttonNamed(root, 'Send').disabled, false);
  assert.ok(root.querySelector('.conv-head .dot.on'), 'the dot follows presence');

  await contactNamed(root, 'Bob on relays').click();
  await settle(nets.both, a, b);
  shown = buttons(root);
  assert.ok(shown.includes('Clear'));
  assert.ok(shown.includes('Image'));
  assert.ok(root.querySelector('.retention'));
  assert.equal(buttonNamed(root, 'Send').disabled, false);
  assert.equal(root.querySelector('.banner'), null);
});

test('two drivers: Contacts comes before Groups, and a contact row and head carry one network badge per route', async (t) => {
  const nets = twoNets();
  const a = await host(t, nets);
  const b = await host(t, nets);
  const c = await host(t, nets);
  await value(a.api.createProfile({ pin: PIN, confirm: PIN }));
  await value(b.api.createProfile({ pin: 'pin-654321', confirm: 'pin-654321' }));
  await value(c.api.createProfile({ pin: 'pin-777777', confirm: 'pin-777777' }));
  const settled = () => settle(nets.both, a, b, c);

  const { contact: relayed, link } = await value(a.api.invite({ name: 'Bob one', transport: 'simplex' }));
  await value(b.api.connect({ link, name: 'Alice', transport: 'simplex' }));
  await settled();
  await value(c.api.addFriend({ toxId: (await value(a.api.overview())).myToxId, name: 'Alice', transport: 'tox' }));
  await settled();
  const [request] = (await value(a.api.overview())).requests;
  const two = await value(a.api.acceptRequest({ publicKey: request.publicKey, name: 'Carol two', transport: 'tox' }));
  await settled();
  await value(a.api.offerRoute({ contactId: two.id, transport: 'simplex' }));
  await settled();
  const carolsAlice = (await value(c.api.overview())).contacts.find((x) => x.name === 'Alice');
  await value(c.api.acceptRoute({ contactId: carolsAlice.id }));
  await settled();
  const contacts = (await value(a.api.overview())).contacts;
  assert.deepEqual(contacts.find((x) => x.id === two.id).routes, ['tox', 'simplex']);
  assert.deepEqual(contacts.find((x) => x.id === relayed.id).routes, ['simplex']);

  const { root } = await runRenderer(t, { brand: BRAND, driver: a.driver, api: a.api });
  await settled();
  const headings = textNodes(root.querySelector('.sidebar'));
  assert.ok(headings.indexOf('Contacts') >= 0, 'a Contacts heading');
  assert.ok(headings.indexOf('Contacts') < headings.indexOf('Groups'), `Contacts before Groups: ${headings}`);

  const labels = (node) => node.querySelectorAll('.network').map((badge) => badge.getAttribute('aria-label').split(',')[0]);
  const labelOf = (id) => BRAND.networks?.find((n) => n.id === id)?.label ?? id;
  assert.deepEqual(labels(contactNamed(root, 'Carol two')), [labelOf('tox'), labelOf('simplex')]);
  assert.deepEqual(labels(contactNamed(root, 'Bob one')), [labelOf('simplex')]);

  await contactNamed(root, 'Carol two').click();
  await settled();
  assert.deepEqual(labels(root.querySelector('.conv-head')), [labelOf('tox'), labelOf('simplex')]);
});

test('two drivers: the main page shows no own Tox ID, and only the SimpleX add flow offers the address, from its own network', async (t) => {
  const nets = twoNets();
  const a = await host(t, nets);
  await value(a.api.createProfile({ pin: PIN, confirm: PIN }));
  const recorded = recording(a.api);
  const { root, doc } = await runRenderer(t, { brand: BRAND, driver: a.driver, api: recorded.api });
  await settle(nets.both, a);
  const { myToxId } = await value(a.api.overview());
  assert.ok(myToxId.startsWith('tox:'));

  assert.ok(!buttons(root.querySelector('header')).some((label) => label.includes(BRAND.words.ownId)), 'no own ID button');
  assert.equal(root.querySelector('header [data-action="my-address"]'), null);
  const pane = root.querySelector('.conversation');
  assert.ok(pane.querySelector('.empty'), 'the empty pane shows');
  assert.ok(!textNodes(pane).some((text) => text.startsWith(`Your ${BRAND.words.ownId}`) || text.includes(myToxId)), 'no own ID in the empty pane');

  const [toxOpener, simplexOpener] = addContactOpeners(root);
  const choosingTox = toxOpener.click();
  await settle(nets.both, a);
  const toxChoice = doc.body.querySelector('.modal');
  assert.ok(!buttons(toxChoice).includes(myNetworkIdWords(labelOf('simplex'))), 'the network that adds by ID offers no address');
  await buttonNamed(toxChoice, myNetworkIdWords(labelOf('tox'))).click();
  await choosingTox;
  await settle(nets.both, a);
  const ownId = doc.body.querySelector('.modal');
  assert.ok(ownId.querySelectorAll('.mono').some((node) => node.textContent === myToxId), 'My ID still shows the own ID');
  await buttonNamed(ownId, 'Close').click();
  await settle(nets.both, a);

  const choosingSimplex = simplexOpener.click();
  await settle(nets.both, a);
  await buttonNamed(doc.body.querySelector('.modal'), myNetworkIdWords(labelOf('simplex'))).click();
  await settle(nets.both, a);
  const dialog = doc.body.querySelector('.modal');
  const asked = recorded.calls.filter((c) => c.name === 'myAddress');
  assert.equal(asked.length, 1);
  assert.equal(asked[0].arg.transport, 'simplex');
  assert.ok(asked[0].result.value.startsWith('simplex:'));
  assert.ok(dialog.querySelectorAll('.mono').some((node) => node.textContent === asked[0].result.value));
  await buttonNamed(dialog, 'Close').click();
  await choosingSimplex;
});

test('two drivers: the top bar buttons run Networks, Settings, Change Passphrase, Clear Messages, New Identity, Lock', async (t) => {
  const nets = twoNets();
  const userSettings = ['retentionDefault'];
  const a = await host(t, nets, { policy: resolvePolicy({ drivers: [{ id: 'tox' }, { id: 'simplex' }], policy: {}, userSettings }), userSettings });
  await value(a.api.createProfile({ pin: PIN, confirm: PIN }));
  const { root } = await runRenderer(t, { brand: BRAND, driver: a.driver, api: a.api });
  await settle(nets.both, a);
  assert.deepEqual(actions(root.querySelector('header')), ['networks', 'settings', 'change-passphrase', 'vault', 'clear-messages', 'new-identity', 'lock']);
});

test('two drivers: with the Tox-like network failed there is no own Tox ID, and the address still shows', async (t) => {
  const nets = twoNets();
  const [tox, simplex] = nets.drivers();
  const broken = Object.freeze({
    ...tox,
    open(context) {
      const connection = tox.open(context);
      connection.start = async () => { throw new Error('toxcore missing'); };
      return connection;
    },
  });
  const a = await bridgedHost(t, nets.both, broken, { bridgeName: BRAND.bridgeName, drivers: [broken, simplex] });
  await value(a.api.createProfile({ pin: PIN, confirm: PIN }));
  const { root, doc } = await runRenderer(t, { brand: BRAND, driver: a.driver, api: a.api });
  await settle(nets.both, a);
  assert.ok(!buttons(root.querySelector('header')).some((label) => label.includes(BRAND.words.ownId)), 'no own ID button');
  assert.ok(!textNodes(root).some((text) => text.startsWith(`Your ${BRAND.words.ownId}`)), 'no own ID paragraph');
  const choosing = addContactOpeners(root).at(-1).click();
  await settle(nets.both, a);
  const dialog = doc.body.querySelector('.modal');
  assert.ok(buttons(dialog).includes(myNetworkIdWords(labelOf('simplex'))), 'the address is still offered');
  await buttonNamed(dialog, 'Cancel').click();
  await choosing;
});

test('two drivers: a group is introduced by its own network, and a contact whose network is off renders with its actions disabled', async (t) => {
  const nets = twoNets();
  const {
    a, b, doc, dataDir, contacts,
  } = await linkedTwice(t, nets);
  assert.equal(contacts.length, 2);
  await value(a.api.createGroup({ name: 'Tox crew', transport: 'tox' }));
  await value(a.api.createGroup({ name: 'Relay crew', transport: 'simplex' }));
  await settle(nets.both, a, b);
  const groups = (await value(a.api.overview())).groups;
  assert.deepEqual(groups.map((g) => [g.name, g.transport]).sort(), [['Relay crew', 'simplex'], ['Tox crew', 'tox']]);

  const wordsOfInvite = async (root, name) => {
    await root.querySelectorAll('.contact-item').find((item) => textNodes(item).includes(name)).click();
    await settle(nets.both, a, b);
    const opening = buttonNamed(root, 'Invite').click();
    await settle(nets.both, a, b);
    const dialog = doc.body.querySelector('.modal');
    const text = textNodes(dialog).join('\n');
    await buttonNamed(dialog, 'Cancel').click();
    await opening;
    return text;
  };
  const root = doc.getElementById('root');
  assert.match(await wordsOfInvite(root, 'Tox crew'), /be offered a connection/);
  assert.match(await wordsOfInvite(root, 'Relay crew'), /one-time link/);

  await a.host.close();
  const again = await host(t, nets, { dataDir, switches: { tox: true, simplex: false } });
  assert.equal(await value(again.api.unlock({ pin: PIN })), true);
  const overview = await value(again.api.overview());
  assert.deepEqual(overview.transports.map((d) => d.id), ['tox']);
  assert.deepEqual(overview.contacts.map((c) => c.transport).sort(), ['simplex', 'tox']);
  const shown = await runRenderer(t, { brand: BRAND, driver: again.driver, api: again.api });
  await settle(nets.both, again, b);

  await contactNamed(shown.root, 'Bob on relays').click();
  await settle(nets.both, again, b);
  const banner = shown.root.querySelector('.banner');
  assert.ok(banner, 'the off network is said');
  assert.match(textNodes(banner).join(''), /^That contact's network is not running\. Nothing can be sent to Bob on relays/);
  assert.equal(buttonNamed(shown.root, 'Send').disabled, true);
  assert.equal(buttonNamed(shown.root, 'New key').disabled, true);
  assert.ok(!buttons(shown.root).includes('Image'));
  assert.ok(!buttons(shown.root).includes('Clear'));
  assert.ok(buttons(shown.root).includes('Remove'));
  assert.equal(shown.root.querySelector('.conv-head .dot.on'), null);

  await contactNamed(shown.root, 'Bob on tox').click();
  await settle(nets.both, again, b);
  assert.equal(buttonNamed(shown.root, 'Send').disabled, false);
  assert.equal(buttonNamed(shown.root, 'New key').disabled, false);
});

async function threeByNetwork(t, nets) {
  const a = await host(t, nets);
  const b = await host(t, nets);
  const c = await host(t, nets);
  const d = await host(t, nets);
  await value(a.api.createProfile({ pin: PIN, confirm: PIN }));
  await value(b.api.createProfile({ pin: 'pin-654321', confirm: 'pin-654321' }));
  await value(c.api.createProfile({ pin: 'pin-777777', confirm: 'pin-777777' }));
  await value(d.api.createProfile({ pin: 'pin-888888', confirm: 'pin-888888' }));
  const settled = () => settle(nets.both, a, b, c, d);
  const myToxId = (await value(a.api.overview())).myToxId;

  const { link } = await value(a.api.invite({ name: 'Bob relays', transport: 'simplex' }));
  await value(b.api.connect({ link, name: 'Alice', transport: 'simplex' }));
  await settled();
  await value(c.api.addFriend({ toxId: myToxId, name: 'Alice', transport: 'tox' }));
  await settled();
  const [carols] = (await value(a.api.overview())).requests;
  const two = await value(a.api.acceptRequest({ publicKey: carols.publicKey, name: 'Carol two', transport: 'tox' }));
  await settled();
  await value(a.api.offerRoute({ contactId: two.id, transport: 'simplex' }));
  await settled();
  await value(c.api.acceptRoute({ contactId: (await value(c.api.overview())).contacts.find((x) => x.name === 'Alice').id }));
  await settled();
  await value(d.api.addFriend({ toxId: myToxId, name: 'Alice', transport: 'tox' }));
  await settled();
  const [dans] = (await value(a.api.overview())).requests;
  await value(a.api.acceptRequest({ publicKey: dans.publicKey, name: 'Dan tox', transport: 'tox' }));
  await settled();
  const contacts = (await value(a.api.overview())).contacts;
  assert.deepEqual(contacts.map((x) => [x.name, x.handshake]).sort(), [['Bob relays', 'complete'], ['Carol two', 'complete'], ['Dan tox', 'complete']]);
  return { a, settled };
}

const labelOf = (id) => BRAND.networks?.find((n) => n.id === id)?.label ?? id;

function newGroupOpeners(root) {
  return root.querySelector('.sidebar').querySelectorAll('button').filter((b) => textNodes(b)[0]?.startsWith('+ New '));
}

async function openInvite(root, doc, settled) {
  const opening = buttonNamed(root, 'Invite').click();
  await settled();
  return { dialog: doc.body.querySelector('.modal'), opening };
}

test('two drivers: one New Group button per network makes a group on it, and its invite list holds only contacts with a route there', async (t) => {
  const nets = twoNets();
  const { a, settled } = await threeByNetwork(t, nets);
  assert.equal((await value(a.api.createGroup({ name: 'Unset crew' }))).transport, null);
  const recorded = recording(a.api);
  const { root, doc } = await runRenderer(t, { brand: BRAND, driver: a.driver, api: recorded.api });
  await settled();

  const openers = newGroupOpeners(root);
  assert.deepEqual(openers.map((b) => textNodes(b)[0]).sort(), [newNetworkGroupWords(labelOf('simplex')), newNetworkGroupWords(labelOf('tox'))].sort());
  assert.ok(openers.every((b) => b.querySelector('.network')), 'each button carries its network');
  assert.ok(!buttons(root).includes('+ New group'));

  const toxOpener = openers.find((b) => textNodes(b)[0] === newNetworkGroupWords(labelOf('tox')));
  const creating = toxOpener.click();
  await settled();
  const form = doc.body.querySelector('.modal');
  assert.equal(textNodes(form)[0], newNetworkGroupTitle(labelOf('tox')));
  form.querySelector('input').value = 'Tox crew';
  await buttonNamed(form, 'Create group').click();
  await creating;
  await settled();
  assert.equal(recorded.calls.find((c) => c.name === 'createGroup').arg.transport, 'tox');
  const made = (await value(a.api.overview())).groups.find((g) => g.name === 'Tox crew');
  assert.equal(made.transport, 'tox');

  let { dialog, opening } = await openInvite(root, doc, settled);
  assert.ok(textNodes(dialog).includes(groupNetworkWords(labelOf('tox'))));
  const options = dialog.querySelectorAll('option').map((o) => [o.getAttribute('value'), textNodes(o)[0]]);
  assert.deepEqual(options.map(([, name]) => name).sort(), ['Carol two', 'Dan tox']);
  await buttonNamed(dialog, 'Cancel').click();
  await opening;

  for (const [contactId, name] of options) {
    ({ dialog, opening } = await openInvite(root, doc, settled));
    dialog.querySelector('select').value = contactId;
    await buttonNamed(dialog, 'Invite').click();
    await opening;
    await settled();
    const invited = recorded.calls.filter((c) => c.name === 'inviteToGroup').at(-1);
    assert.equal(invited.result.ok, true, `${name}: ${invited.result.error}`);
    assert.doesNotMatch(invited.result.error ?? '', /network/);
  }

  ({ dialog, opening } = await openInvite(root, doc, settled));
  assert.equal(textNodes(dialog)[0], 'Nobody to invite');
  const label = labelOf('tox');
  assert.ok(textNodes(dialog).includes(`Nobody to invite over ${label}. Only contacts with a ${label} connection whose keys are exchanged can join this group, and they must not be in it already.`));
  await buttonNamed(dialog, 'Close').click();
  await opening;

  await root.querySelectorAll('.contact-item').find((item) => textNodes(item).includes('Unset crew')).click();
  await settled();
  ({ dialog, opening } = await openInvite(root, doc, settled));
  assert.ok(!textNodes(dialog).some((text) => text.startsWith('Group messages go over')));
  assert.deepEqual(dialog.querySelectorAll('option').map((o) => textNodes(o)[0]).sort(), [
    `Bob relays (${labelOf('simplex')})`, `Carol two (${labelOf('tox')}, ${labelOf('simplex')})`, `Dan tox (${labelOf('tox')})`,
  ]);
  await buttonNamed(dialog, 'Cancel').click();
  await opening;
});

test('two drivers: the create screen after New Identity offers the network switches again', async (t) => {
  const nets = twoNets();
  const a = await host(t, nets);
  await value(a.api.createProfile({ pin: PIN, confirm: PIN, switches: { tox: true, simplex: false } }));
  const api = { ...a.api, openNewIdentity: async () => ({ ok: true, value: true }) };
  const { root, doc } = await runRenderer(t, { brand: BRAND, driver: a.driver, api });
  await settle(nets.both, a);
  const switchStates = () => root.querySelectorAll('input').filter((i) => i.getAttribute('role') === 'switch').map((i) => i.checked);
  assert.deepEqual(switchStates(), []);

  root.querySelector('button.danger[data-action="new-identity"]').click();
  await settle(nets.both, a);
  doc.body.querySelector('.modal button.danger').click();
  await settle(nets.both, a);
  doc.body.querySelector('.modal input').value = PIN;
  doc.body.querySelector('.modal button.danger').click();
  await settle(nets.both, a);
  assert.deepEqual(switchStates(), []);
  const opening = root.querySelector('.gate button[data-action="networks"]').click();
  await settle(nets.both, a);
  assert.deepEqual(doc.body.querySelectorAll('.modal input').filter((i) => i.getAttribute('role') === 'switch').map((i) => i.checked), [true, false]);
  doc.body.querySelector('.modal button[data-action="cancel"]')?.click();
  await opening;
});
