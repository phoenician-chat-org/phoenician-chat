import test from 'node:test';
import assert from 'node:assert/strict';
import { EXPIRY_INTERVAL_MS, RETENTION_MS } from '../../src/engine/engine.js';
import {
  modesFor, makeUser, restart, connect, settle,
} from './helpers.mjs';

function watched(driver) {
  const contexts = [];
  const wrapped = Object.freeze({
    ...driver,
    open(context) {
      contexts.push(context);
      return driver.open(context);
    },
  });
  return { driver: wrapped, contexts };
}

const entriesOf = (user, contactId) => user.session.history.messages.filter((m) => m.c === contactId);

for (const [mode, makeNet] of modesFor()) {
  async function directPair(t, options = {}) {
    const net = makeNet();
    const watch = watched(net.driver);
    const aliceOptions = { half: 'direct', drivers: [watch.driver], ...options };
    const alice = await makeUser(t, net, aliceOptions);
    const bob = await makeUser(t, net, options);
    const { aId, bId } = await connect(net, alice, bob, 'request');
    await alice.engine.send(aId, 'over direct');
    await settle(net, [alice.engine, bob.engine]);
    const toTor = () => restart(t, net, alice, alice.pin, { ...aliceOptions, half: 'tor' });
    return {
      net, watch, alice, bob, aId, bId, aliceOptions, toTor,
    };
  }

  test(`${mode}: a Direct contact is unknown in the Tor half, and the same peer key there is a new Tor contact`, async (t) => {
    const {
      net, watch, alice, bob, aId, toTor,
    } = await directPair(t);
    assert.equal((await alice.session.store.getContact(aId)).half, 'direct');
    const tor = await toTor();
    assert.deepEqual(watch.contexts.map((c) => c.half), ['direct', 'tor']);
    assert.deepEqual(await tor.engine.contacts(), []);
    await assert.rejects(tor.engine.history(aId), /No such contact/);
    await assert.rejects(tor.engine.send(aId, 'across'), /No such contact/);
    const directBefore = await tor.session.store.getContact(aId);

    await bob.engine.addFriend(await tor.engine.myAddress(), 'Alice over Tor');
    await settle(net, [tor.engine, bob.engine]);
    const [request] = tor.engine.pendingRequests();
    assert.ok(request, 'the Direct contact does not swallow the Tor request');
    const accepted = await tor.engine.acceptRequest(request.requester, 'Bob over Tor');
    await settle(net, [tor.engine, bob.engine]);

    assert.notEqual(accepted.id, aId);
    assert.deepEqual((await tor.engine.contacts()).map((c) => c.id), [accepted.id]);
    assert.equal((await tor.session.store.getContact(accepted.id)).half, 'tor');
    assert.deepEqual(await tor.session.store.getContact(aId), directBefore);
  });

  test(`${mode}: clearing all conversations in the Tor half leaves the Direct half's`, async (t) => {
    const {
      net, bob, aId, toTor,
    } = await directPair(t);
    const tor = await toTor();
    const directEntries = entriesOf(tor, aId);
    assert.equal(directEntries.length, 1);
    await bob.engine.addFriend(await tor.engine.myAddress(), 'Alice over Tor');
    await settle(net, [tor.engine, bob.engine]);
    const torContact = await tor.engine.acceptRequest(tor.engine.pendingRequests()[0].requester, 'Bob over Tor');
    await settle(net, [tor.engine, bob.engine]);
    await tor.engine.send(torContact.id, 'over tor');
    await settle(net, [tor.engine, bob.engine]);
    assert.equal((await tor.engine.history(torContact.id)).length, 1);
    await tor.engine.clearAllHistory();

    assert.deepEqual(entriesOf(tor, torContact.id), []);
    assert.deepEqual(entriesOf(tor, aId).map(({ w, at }) => ({ w, at })), directEntries.map(({ w, at }) => ({ w, at })));
    const direct = await restart(t, net, tor, tor.pin, { drivers: [net.driver], half: 'direct' });
    assert.deepEqual((await direct.engine.history(aId)).map((l) => l.text), ['over direct']);
  });

  test(`${mode}: a Tor-half expiry tick drops an expired Direct entry and nothing else`, async (t) => {
    const clock = { t: Date.UTC(2027, 0, 1) };
    const now = () => clock.t;
    const net = makeNet();
    const alice = await makeUser(t, net, { half: 'direct', now });
    const bob = await makeUser(t, net, { now });
    const carol = await makeUser(t, net, { now });
    const { aId: bobId } = await connect(net, alice, bob, 'request');
    const { aId: carolId } = await connect(net, alice, carol, 'request', { aName: 'Carol' });
    await alice.engine.setRetention(bobId, '1h');
    await alice.engine.send(bobId, 'short lived');
    await alice.engine.send(carolId, 'kept a day');
    await settle(net, [alice.engine, bob.engine, carol.engine]);

    t.mock.timers.enable({ apis: ['setInterval'] });
    const tor = await restart(t, net, alice, alice.pin, { half: 'tor', now });
    assert.equal(entriesOf(tor, bobId).length, 1, 'nothing has expired at the start');
    const carolEntries = entriesOf(tor, carolId).map(({ w, at }) => ({ w, at }));
    assert.equal(carolEntries.length, 1);
    clock.t += RETENTION_MS['1h'] + 1;
    t.mock.timers.tick(EXPIRY_INTERVAL_MS);
    await tor.engine.idle();

    assert.deepEqual(entriesOf(tor, bobId), []);
    assert.deepEqual(entriesOf(tor, carolId).map(({ w, at }) => ({ w, at })), carolEntries);
  });

  test(`${mode}: a contact stored without a half lists in Direct only and gains half 'direct' on its next patch`, async (t) => {
    const {
      net, alice, aId, toTor,
    } = await directPair(t);
    await alice.engine.idle();
    await alice.session.store.updateContact(aId, { half: undefined });
    assert.equal(Object.hasOwn(await alice.session.store.getContact(aId), 'half'), false);

    const tor = await toTor();
    assert.deepEqual(await tor.engine.contacts(), []);
    const direct = await restart(t, net, tor, tor.pin, { drivers: [net.driver], half: 'direct' });
    assert.deepEqual((await direct.engine.contacts()).map((c) => c.id), [aId]);
    assert.equal(Object.hasOwn(await direct.session.store.getContact(aId), 'half'), false);
    await direct.engine.setRetention(aId, '1h');
    assert.equal((await direct.session.store.getContact(aId)).half, 'direct');
  });

  test(`${mode}: an engine on the bare session is the Direct half`, async (t) => {
    const net = makeNet();
    const watch = watched(net.driver);
    const alice = await makeUser(t, net, { drivers: [watch.driver] });
    const bob = await makeUser(t, net);
    const { aId } = await connect(net, alice, bob, 'request');
    assert.deepEqual(watch.contexts.map((c) => c.half), ['direct']);
    assert.equal((await alice.session.store.getContact(aId)).half, 'direct');
  });
}
