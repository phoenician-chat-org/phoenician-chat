import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { hostCapabilities } from '../../desktop/host.js';
import { makeHost, png, withCapabilities } from './helpers.mjs';
import { imageMaxBytes } from '../../src/engine/media.js';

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

async function twoHosts(t, drivers) {
  const nets = makeNets();
  const a = await makeHost(t, nets.tox, { drivers: drivers ?? nets.drivers });
  const b = await makeHost(t, nets.tox, { drivers: drivers ?? nets.drivers });
  await a.value('profile:create', { pin: 'alice-pin-1', confirm: 'alice-pin-1' });
  await b.value('profile:create', { pin: 'bob-pin-1', confirm: 'bob-pin-1' });
  return { nets, a, b };
}

test('a two-driver host lists each driver and names the network of every contact and request', async (t) => {
  const { nets, a, b } = await twoHosts(t);
  const overview = await a.value('chat:overview');
  assert.deepEqual(overview.transports.map((d) => [d.id, Object.keys(d).sort()]), [
    ['tox', ['capabilities', 'delivery', 'failed', 'id', 'imageMaxBytes', 'online']], ['simplex', ['capabilities', 'delivery', 'failed', 'id', 'imageMaxBytes', 'online']],
  ]);
  assert.deepEqual(overview.transports.map((d) => d.imageMaxBytes), nets.drivers.map(imageMaxBytes));
  assert.deepEqual(overview.transports[0].capabilities, hostCapabilities(nets.drivers[0]));
  assert.deepEqual(overview.transports[1].capabilities, hostCapabilities(nets.drivers[1]));
  assert.equal(overview.capabilities.addById, true);
  assert.equal(overview.capabilities.invite, true);

  const bobId = (await b.value('chat:overview')).myToxId;
  assert.ok(bobId.startsWith('tox:'));
  const toxContact = await a.value('chat:add', { toxId: bobId, name: 'Bob', transport: 'tox' });
  assert.equal(toxContact.transport, 'tox');
  await quietAll(nets, a, b);
  const [request] = (await b.value('chat:overview')).requests;
  assert.equal(request.transport, 'tox');
  assert.equal(b.events.find((e) => e.type === 'request').transport, 'tox');
  await b.value('chat:accept', { publicKey: request.requester, name: 'Alice', transport: 'tox' });

  const { contact, link } = await a.value('chat:invite', { name: 'Bob on simplex' });
  assert.equal(contact.transport, 'simplex');
  const connected = await b.value('chat:connect', { link, name: 'Alice on simplex', transport: 'simplex' });
  assert.equal(connected.transport, 'simplex');
  await quietAll(nets, a, b);
  const contacts = (await a.value('chat:overview')).contacts;
  assert.deepEqual(contacts.map((c) => c.transport).sort(), ['simplex', 'tox']);
  await a.value('chat:send', { contactId: contact.id, text: 'over simplex' });
  await a.value('chat:send', { contactId: toxContact.id, text: 'over tox' });
  await quietAll(nets, a, b);
  assert.deepEqual(b.events.filter((e) => e.type === 'message').map((e) => e.text).sort(), ['over simplex', 'over tox']);
});

test('the transport argument is checked and gates the channel by that driver', async (t) => {
  const { a } = await twoHosts(t);
  assert.equal(await a.failure('chat:add', { toxId: 'tox:00', name: 'x', transport: 'simplex' }), 'This network cannot add a contact by address.');
  assert.equal(await a.failure('chat:invite', { name: 'x', transport: 'tox' }), 'This network has no invitation links.');
  assert.equal(await a.failure('chat:address', { transport: 'tox' }), 'This network has no long-term address.');
  for (const transport of ['nowhere', 7, null, '']) {
    assert.equal(await a.failure('chat:invite', { name: 'x', transport }), 'invalid network');
  }
  assert.ok((await a.value('chat:address')).startsWith('simplex:'));
});

test('per-contact capabilities: a reaction to a contact on a driver without reactions is refused', async (t) => {
  const { nets, a, b } = await twoHosts(t);
  const { contact, link } = await a.value('chat:invite', { name: 'Bob' });
  await b.value('chat:connect', { link, name: 'Alice' });
  await quietAll(nets, a, b);
  assert.equal(await a.failure('chat:react', { contactId: contact.id, target: 'A'.repeat(22), gesture: null }), 'This network has no reactions.');
});

test('images: the host takes the largest cap, and each contact still gets the cap of its own network', async (t) => {
  const { nets, a, b } = await twoHosts(t);
  const [toxCap, simplexCap] = nets.drivers.map(imageMaxBytes);
  assert.ok(toxCap > simplexCap);
  const bobId = (await b.value('chat:overview')).myToxId;
  const toxContact = await a.value('chat:add', { toxId: bobId, name: 'Bob', transport: 'tox' });
  await quietAll(nets, a, b);
  const [request] = (await b.value('chat:overview')).requests;
  await b.value('chat:accept', { publicKey: request.requester, name: 'Alice', transport: 'tox' });
  const { contact: simplexContact, link } = await a.value('chat:invite', { name: 'Bob on simplex' });
  await b.value('chat:connect', { link, name: 'Alice on simplex', transport: 'simplex' });
  await quietAll(nets, a, b);

  const betweenCaps = png(simplexCap + 1);
  assert.ok((await a.value('image:send', { contactId: toxContact.id, bytes: betweenCaps })).id);
  assert.equal(await a.failure('image:send', { contactId: simplexContact.id, bytes: betweenCaps }), 'The image is too large for this contact.');
  assert.ok((await a.value('image:send', { contactId: simplexContact.id, bytes: png(simplexCap) })).id);
  assert.equal(await a.failure('image:send', { contactId: toxContact.id, bytes: png(toxCap + 1) }), 'The image is too large for this contact.');
  await quietAll(nets, a, b);
});

test('a driver that fails to start is a warning after unlock and the other network runs', async (t) => {
  const nets = makeNets();
  const broken = Object.freeze({
    ...nets.drivers[1],
    open(context) {
      const connection = nets.drivers[1].open(context);
      connection.start = async () => { throw new Error('libsimplex missing /secret/path'); };
      return connection;
    },
  });
  const a = await makeHost(t, nets.tox, { drivers: [nets.drivers[0], broken] });
  await a.value('profile:create', { pin: 'alice-pin-1', confirm: 'alice-pin-1' });
  await nets.tox.settle();
  await a.host.idle();
  const warnings = a.events.filter((e) => e.type === 'warning');
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0].contactId, null);
  assert.ok(!warnings[0].text.includes('secret'));
  const overview = await a.value('chat:overview');
  assert.deepEqual(overview.transports.map((d) => [d.id, d.online]), [['tox', true], ['simplex', false]]);
  assert.ok(overview.myToxId.startsWith('tox:'));
});

test('with the addById network failed, the overview has no myToxId and the address is still shown', async (t) => {
  const nets = makeNets();
  const broken = Object.freeze({
    ...nets.drivers[0],
    open(context) {
      const connection = nets.drivers[0].open(context);
      connection.start = async () => { throw new Error('toxcore missing'); };
      return connection;
    },
  });
  const a = await makeHost(t, nets.tox, { drivers: [broken, nets.drivers[1]] });
  await a.value('profile:create', { pin: 'alice-pin-1', confirm: 'alice-pin-1' });
  await nets.simplex.settle();
  await a.host.idle();
  const overview = await a.value('chat:overview');
  assert.equal('myToxId' in overview, false);
  assert.equal(overview.capabilities.addById, true);
  assert.ok((await a.value('chat:address')).startsWith('simplex:'));
});

test('with the simplex network listed first, myToxId is still the Tox ID', async (t) => {
  const nets = makeNets();
  const a = await makeHost(t, nets.tox, { drivers: [nets.drivers[1], nets.drivers[0]] });
  await a.value('profile:create', { pin: 'alice-pin-1', confirm: 'alice-pin-1' });
  assert.ok((await a.value('chat:overview')).myToxId.startsWith('tox:'));
});
