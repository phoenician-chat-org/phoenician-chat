import test from 'node:test';
import assert from 'node:assert/strict';
import {
  capabilitiesOf, createTransport, requestView, HOST_CAPABILITY_NAMES,
} from '../fixtures/other-brand/transport.js';
import { BUILDS, buildDriver, bridgedHost, withRequestView, settle } from './renderer-helpers.mjs';
import { withCapabilities } from './helpers.mjs';

async function transportOn(t, net, driver) {
  const h = await bridgedHost(t, net, driver);
  const transport = createTransport({ api: h.api });
  const events = [];
  transport.onEvent((event) => events.push(event));
  assert.equal((await transport.state()).hasProfiles, false);
  await transport.call('createProfile', { pin: 'pin-123456', confirm: 'pin-123456' });
  return { ...h, transport, events };
}

async function exchange(net, a, b, aliceIdOnB, all) {
  await b.transport.call('send', { contactId: aliceIdOnB, text: 'hello' });
  await settle(net, ...all);
  return a.events.find((e) => e.type === 'message' && e.text === 'hello');
}

test('the fake driver\'s own request view { requester } is one another brand\'s app drops, so the contract fakes use the real drivers\' views', async (t) => {
  const net = BUILDS['tox-like'].makeNet();
  const plain = withRequestView(withCapabilities(net.driver, BUILDS['tox-like'].capabilities), 'requester');
  const a = await transportOn(t, net, plain);
  const b = await transportOn(t, net, plain);
  await b.transport.addById({ id: (await a.transport.overview()).ownId, name: 'Alice' });
  await settle(net, a, b);
  assert.deepEqual((await a.host.handlers['chat:overview']()).value.requests.map((r) => Object.keys(r).sort()), [['receivedAt', 'requester']]);
  assert.deepEqual((await a.transport.overview()).requests, []);
  assert.equal(requestView({ requester: 'ab' }), null);
});

test('tox-like: createTransport keeps working over the engine preload and host', async (t) => {
  const net = BUILDS['tox-like'].makeNet();
  const make = () => transportOn(t, net, buildDriver(net, 'tox-like'));
  const a = await make();
  const b = await make();
  const c = await make();

  const overview = await a.transport.overview();
  const host = a.host.capabilities;
  for (const name of HOST_CAPABILITY_NAMES) assert.equal(a.transport.capabilities[name], host[name], name);
  assert.deepEqual(a.transport.capabilities, capabilitiesOf({ capabilities: host }, { scanner: undefined }));
  assert.match(overview.ownId, /^fake:/);
  assert.equal(overview.ownLookInput, `look:${overview.ownId}`);

  await b.transport.addById({ id: overview.ownId, name: 'Alice' });
  await c.transport.addById({ id: overview.ownId, name: 'Alice' });
  await settle(net, a, b, c);
  const requests = (await a.transport.overview()).requests;
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.kind, 'key');
    assert.deepEqual(Object.keys(request.ref), ['publicKey']);
  }
  const bob = await a.transport.acceptRequest(requests[0], 'Bob');
  assert.equal(bob.name, 'Bob');
  await a.transport.declineRequest(requests[1]);
  await settle(net, a, b, c);
  assert.deepEqual((await a.transport.overview()).requests, []);

  const contacts = (await a.transport.overview()).contacts;
  assert.equal(contacts.length, 1);
  assert.equal(contacts[0].online, true, 'awake follows presence');

  const aliceOnB = (await b.transport.overview()).contacts[0].id;
  assert.ok(await exchange(net, a, b, aliceOnB, [a, b, c]), 'events reach the transport');
  assert.deepEqual((await a.transport.history(bob.id)).map((l) => l.text), ['hello']);

  await assert.rejects(a.transport.invite({ name: 'X' }), /no invitation links/);
  await assert.rejects(a.transport.connect({ link: 'fake-invite:00', name: 'X' }), /no invitation links/);
  await assert.rejects(a.transport.myAddress(), /no long-term address/);

  const group = await a.transport.call('createGroup', { name: 'Village' });
  assert.deepEqual(await a.transport.groupHistory(group.id), []);
});

test('simplex-like: createTransport keeps working over the engine preload and host', async (t) => {
  const net = BUILDS['simplex-like'].makeNet();
  const a = await transportOn(t, net, buildDriver(net, 'simplex-like'));
  const b = await transportOn(t, net, buildDriver(net, 'simplex-like'));
  const asking = { ...BUILDS['simplex-like'].capabilities, addById: true };
  const c = await transportOn(t, net, buildDriver(net, 'simplex-like', asking));
  const d = await transportOn(t, net, buildDriver(net, 'simplex-like', asking));

  const overview = await a.transport.overview();
  for (const name of HOST_CAPABILITY_NAMES) assert.equal(a.transport.capabilities[name], a.host.capabilities[name], name);
  assert.equal(overview.ownId, '');
  assert.equal(overview.ownLookInput, '');

  const { contact, link } = await a.transport.invite({ name: 'Bob' });
  assert.equal(contact.name, 'Bob');
  await b.transport.connect({ link, name: 'Alice' });
  await settle(net, a, b, c, d);
  const bob = (await a.transport.overview()).contacts.find((x) => x.id === contact.id);
  assert.equal(bob.online, true, 'awake follows ready without presence');

  const address = await a.transport.myAddress();
  await c.transport.addById({ id: address, name: 'Alice' });
  await d.transport.addById({ id: address, name: 'Alice' });
  await settle(net, a, b, c, d);
  const requests = (await a.transport.overview()).requests;
  assert.equal(requests.length, 2);
  for (const request of requests) {
    assert.equal(request.kind, 'address');
    assert.deepEqual(Object.keys(request.ref), ['requestId']);
    assert.ok(Number.isSafeInteger(request.receivedAt));
  }
  assert.equal((await a.transport.acceptRequest(requests[0], 'Carol')).name, 'Carol');
  await a.transport.declineRequest(requests[1]);
  await settle(net, a, b, c, d);
  assert.deepEqual((await a.transport.overview()).requests, []);

  const aliceOnB = (await b.transport.overview()).contacts[0].id;
  assert.ok(await exchange(net, a, b, aliceOnB, [a, b, c, d]));
  assert.deepEqual((await a.transport.history(contact.id)).map((l) => l.text), ['hello']);

  await assert.rejects(a.transport.addById({ id: address, name: 'X' }), /cannot add a contact by address/);
  const group = await a.transport.call('createGroup', { name: 'Village' });
  assert.deepEqual(await a.transport.groupHistory(group.id), []);
});
