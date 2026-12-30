import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  startEngine, MAX_PENDING_REQUESTS, RETENTION_MS, DEFAULT_RETENTION,
} from '../../src/engine/engine.js';
import { safeLine } from '../../lib/phoenician-core/js/lib/text.js';
import { tempDir } from '../helpers.mjs';
import {
  MODES, modesFor, WAYS, makeUser, restart, pair, settle, rawPeer, sentBy, pubOf,
} from './helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';
import { createContactRecord } from '../../lib/phoenician-core/js/core/contact.js';
import { MAX_CONTACTS } from '../../lib/phoenician-core/js/lib/store.js';
import { OWN_DEVICES_MAX } from '../../src/engine/mirror.js';

test('the exported constants are the ones both apps use', () => {
  assert.equal(MAX_PENDING_REQUESTS, 100);
  assert.equal(DEFAULT_RETENTION, '1d');
  assert.deepEqual(Object.keys(RETENTION_MS), ['off', '1h', '1d', '1w', 'forever']);
  assert.equal(RETENTION_MS['1d'], 24 * 60 * 60 * 1000);
});

test('startEngine needs a switched-on driver and one id per driver', async () => {
  const net = MODES['tox-like']();
  const session = { store: {} };
  await assert.rejects(startEngine({ session, drivers: [] }), /at least one switched-on driver/);
  await assert.rejects(startEngine({ session, drivers: [net.driver, MODES['tox-like']().driver] }), /its own id/);
  await assert.rejects(startEngine({ session, drivers: [net.driver], switchedOff: [MODES['tox-like']().driver] }), /its own id/);
  await assert.rejects(startEngine({ drivers: [net.driver] }), /session is required/);
});

for (const [mode, makeNet] of modesFor('storeAndForward', 'presence')) {
  const presence = !makeNet().driver.capabilities.storeAndForward;
  const reachableIn = (view) => (presence ? view.online : view.ready);

  for (const how of WAYS) {
    test(`${mode}, by ${how}: connecting runs the key handshake on its own`, async (t) => {
      const net = makeNet();
      const {
        alice, bob, aId, bId,
      } = await pair(t, net, how);

      const [aView] = await alice.engine.contacts();
      const [bView] = await bob.engine.contacts();
      for (const view of [aView, bView]) {
        assert.equal(view.handshake, 'complete');
        assert.equal(view.verified, false);
        assert.equal(view.keyChangePending, false);
        assert.equal(view.retention, DEFAULT_RETENTION);
        assert.equal(view.myPrivateKey, undefined, 'views never expose keys');
        assert.equal(view.fakePending, undefined, 'only the driver view fields');
        if (presence) {
          assert.equal(view.online, true);
          assert.equal(view.connected, undefined);
        } else {
          assert.equal(view.connected, true);
          assert.equal(view.ready, true);
          assert.equal(view.online, undefined);
        }
      }
      assert.equal(aView.id, aId);
      assert.equal(bView.id, bId);
      assert.equal(aView.fakeRef, pubOf(await bob.engine.myAddress()));
      assert.equal(bob.events.request.length, how === 'request' ? 1 : 0);
      assert.equal(alice.events.handshake.length, 1);
      assert.equal(bob.events.handshake.length, 1);
      assert.equal(alice.events.connected.length, how === 'invitation' ? 1 : 0);
      if (presence) {
        assert.deepEqual(alice.events.presence, [{ contactId: aId, online: true }]);
        assert.deepEqual(alice.events.ready, []);
      } else {
        assert.deepEqual(alice.events.ready, [{ contactId: aId }]);
        assert.deepEqual(alice.events.presence, []);
      }
      assert.deepEqual(alice.events.warning, []);
      assert.equal(alice.engine.online, true);

      const aSafety = await alice.engine.safetyNumber(aId);
      assert.deepEqual(await bob.engine.safetyNumber(bId), aSafety);
      assert.match(aSafety.digits, /^(\d{5} ){11}\d{5}$/);
      assert.equal(aSafety.pending, false);

      const verified = await alice.engine.verify(aId);
      assert.equal(verified.verified, true);
      assert.equal((await alice.engine.contacts())[0].verified, true);
    });
  }

  test(`${mode}: an address works like a contact request: accept, then handshake`, async (t) => {
    const net = makeNet();
    const alice = await makeUser(t, net);
    const bob = await makeUser(t, net);
    const run = () => settle(net, [alice.engine, bob.engine]);

    const address = await alice.engine.myAddress();
    assert.equal(await alice.engine.myAddress(), address);
    assert.equal(await alice.engine.myToxId(), address);
    const bContact = await bob.engine.addFriend(address, 'Alice');
    assert.equal(reachableIn(bContact), false);
    assert.equal(bContact.handshake, 'pending');
    await run();
    assert.equal(alice.events.request.length, 1);
    const [request] = alice.engine.pendingRequests();
    assert.equal(request.requester, alice.events.request[0].requester);
    assert.equal(request.requester, pubOf(await bob.engine.myAddress()));
    assert.equal(typeof request.receivedAt, 'number');

    const aContact = await alice.engine.acceptRequest(request.requester, 'Bob');
    assert.equal(aContact.name, 'Bob');
    assert.deepEqual(alice.engine.pendingRequests(), []);
    await run();
    for (const user of [alice, bob]) {
      const [view] = await user.engine.contacts();
      assert.equal(reachableIn(view), true);
      assert.equal(view.handshake, 'complete');
    }
  });

  test(`${mode}: a declined request leaves no contact and tells the requester nothing`, async (t) => {
    const net = makeNet();
    const alice = await makeUser(t, net);
    const bob = await makeUser(t, net);
    const run = () => settle(net, [alice.engine, bob.engine]);
    await bob.engine.addFriend(await alice.engine.myAddress(), 'Alice');
    await run();
    const [request] = alice.engine.pendingRequests();
    await alice.engine.declineRequest(request.requester);
    await run();
    assert.deepEqual(alice.engine.pendingRequests(), []);
    assert.deepEqual(await alice.engine.contacts(), []);
    const [view] = await bob.engine.contacts();
    assert.equal(reachableIn(view), false);
    assert.equal(view.handshake, 'pending');
    assert.deepEqual(bob.events.handshake, []);
    assert.deepEqual(bob.events.connected, []);
  });

  test(`${mode}: a flood of requests keeps only the newest MAX_PENDING_REQUESTS`, async (t) => {
    const net = makeNet();
    const alice = await makeUser(t, net);
    const address = await alice.engine.myAddress();
    const extra = 5;
    for (let i = 0; i < MAX_PENDING_REQUESTS + extra; i += 1) {
      const flooder = await rawPeer(t, net);
      await flooder.conn.addById(address);
      await settle(net, [alice.engine]);
    }

    const received = alice.events.request.map((r) => r.requester);
    assert.equal(received.length, MAX_PENDING_REQUESTS + extra);
    const pending = alice.engine.pendingRequests().map((r) => r.requester);
    assert.deepEqual(pending, received.slice(extra));

    await assert.rejects(alice.engine.acceptRequest(received[0], 'Dropped'), /No such pending request/);
    await assert.rejects(alice.engine.declineRequest(received[1]), /No such pending request/);
    const contact = await alice.engine.acceptRequest(received[extra], 'Oldest kept');
    assert.equal(contact.name, 'Oldest kept');
    await alice.engine.declineRequest(received.at(-1));
    assert.equal(alice.engine.pendingRequests().length, MAX_PENDING_REQUESTS - 2);
  });

  test(`${mode}: adding each other at the same time makes one friendship`, async (t) => {
    const net = makeNet();
    const alice = await makeUser(t, net);
    const bob = await makeUser(t, net);
    const run = () => settle(net, [alice.engine, bob.engine]);
    await alice.engine.addFriend(await bob.engine.myAddress(), 'Bob');
    await run();
    await bob.engine.addFriend(await alice.engine.myAddress(), 'Alice');
    await run();
    assert.deepEqual(bob.engine.pendingRequests(), []);
    for (const user of [alice, bob]) {
      const contacts = await user.engine.contacts();
      assert.equal(contacts.length, 1);
      assert.equal(contacts[0].handshake, 'complete');
    }
  });

  test(`${mode}: contacts, keys and the identity survive a restart`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId,
    } = await pair(t, net);
    const address = await alice.engine.myAddress();
    const before = await alice.engine.safetyNumber(aId);
    await alice.shutdown();
    await settle(net, [bob.engine]);
    if (presence) assert.equal((await bob.engine.contacts())[0].online, false);

    const again = await restart(t, net, alice);
    assert.equal(await again.engine.myAddress(), address);
    await settle(net, [again.engine, bob.engine]);
    const [view] = await again.engine.contacts();
    assert.equal(view.id, aId);
    assert.equal(view.handshake, 'complete');
    assert.equal(reachableIn(view), true);
    assert.equal(reachableIn((await bob.engine.contacts())[0]), true);
    assert.deepEqual(await again.engine.safetyNumber(aId), before);
    assert.deepEqual(again.events.warning, []);
  });

  test(`${mode}: a request left unanswered across a restart still completes, and the pending handle is cleared`, async (t) => {
    const net = makeNet();
    const alice = await makeUser(t, net);
    const bob = await makeUser(t, net);
    await alice.engine.addFriend(await bob.engine.myAddress(), 'Bob');
    await settle(net, [alice.engine, bob.engine]);
    const [waiting] = await alice.session.store.getContacts();
    assert.equal(waiting.fakePending, await bob.engine.myAddress());

    const again = await restart(t, net, alice);
    await settle(net, [again.engine, bob.engine]);
    const [request] = bob.engine.pendingRequests();
    assert.equal(request?.requester, pubOf(await again.engine.myAddress()));
    const bContact = await bob.engine.acceptRequest(request.requester, 'Alice');
    await settle(net, [again.engine, bob.engine]);
    assert.equal((await again.engine.contacts())[0].handshake, 'complete');
    assert.equal((await bob.engine.contacts()).find((c) => c.id === bContact.id).handshake, 'complete');
    const [stored] = await again.session.store.getContacts();
    assert.equal(stored.fakePending, null, 'cleared once they connected');
  });

  test(`${mode}: after a duress unlock the profile holds no contact and no request`, async (t) => {
    const net = makeNet();
    const { alice, bob } = await pair(t, net);
    const oldAddress = await alice.engine.myAddress();
    const again = await restart(t, net, alice, alice.duressPin);
    assert.notEqual(await again.engine.myAddress(), oldAddress);
    assert.deepEqual(await again.engine.contacts(), []);
    assert.deepEqual(again.engine.pendingRequests(), []);
    await settle(net, [again.engine, bob.engine]);
    if (presence) assert.equal((await bob.engine.contacts())[0].online, false);
    assert.deepEqual(again.events.request, []);
    assert.deepEqual(again.events.handshake, []);
    assert.deepEqual(again.events.warning, []);
    assert.deepEqual(sentBy(net, await again.engine.myAddress()), []);
  });

  test(`${mode}: a peer the vault does not know is dropped at start and never answered`, async (t) => {
    const net = makeNet();
    const { alice, bob } = await pair(t, net);
    const [stored] = await alice.session.store.getContacts();
    await alice.session.store.deleteContact(stored.id);
    const again = await restart(t, net, alice);
    const sentBefore = sentBy(net, await again.engine.myAddress()).length;
    await settle(net, [again.engine, bob.engine]);
    assert.deepEqual(await again.engine.contacts(), []);
    assert.equal(sentBy(net, await again.engine.myAddress()).length, sentBefore);
    if (presence) assert.equal((await bob.engine.contacts())[0].online, false);
    assert.deepEqual(again.events.presence, []);
    assert.deepEqual(again.events.ready, []);
  });

  test(`${mode}: a connection the vault no longer knows is removed when it links, never kept or answered`, async (t) => {
    const net = makeNet();
    const alice = await makeUser(t, net);
    const bob = await makeUser(t, net);
    const { contact, link } = await alice.engine.createInvitation('Bob');
    assert.equal(reachableIn(contact), false);
    await alice.session.store.deleteContact(contact.id);
    await bob.engine.addContact(link, 'Alice');
    await settle(net, [alice.engine, bob.engine]);
    assert.deepEqual(await alice.engine.contacts(), []);
    assert.deepEqual(alice.events.connected, []);
    assert.deepEqual(alice.events.ready, []);
    assert.deepEqual(alice.events.presence, []);
    assert.deepEqual(sentBy(net, await alice.engine.myAddress()), []);
    assert.equal((await bob.engine.contacts())[0].handshake, 'pending');
  });

  test(`${mode}: input validation`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId,
    } = await pair(t, net);
    await assert.rejects(alice.engine.addFriend(await alice.engine.myAddress(), 'me'), /own address/);
    await assert.rejects(alice.engine.addFriend(await bob.engine.myAddress(), 'Bob again'), /already have/);
    await assert.rejects(alice.engine.addFriend('nope', 'x'), /not an address/);
    const carol = await makeUser(t, net);
    await assert.rejects(alice.engine.addFriend(await carol.engine.myAddress(), '  '), /name/);
    await assert.rejects(alice.engine.addFriend(await carol.engine.myAddress(), 'x'.repeat(65)), /64/);
    const { link } = await bob.engine.createInvitation('x');
    await assert.rejects(alice.engine.addContact(link, '  '), /name/);
    await assert.rejects(alice.engine.addContact('', 'Bob'), /link is needed/);
    await assert.rejects(alice.engine.addContact('not a link at all', 'Bob'), /not a link/);
    await assert.rejects(alice.engine.addContact('fake-invite:nope', 'Bob'), /unknown/);
    await assert.rejects(alice.engine.createInvitation('x'.repeat(65)), /64/);
    await assert.rejects(alice.engine.acceptRequest(42, 'x'), /No such pending request/);
    await assert.rejects(alice.engine.acceptRequest('ab'.repeat(16), 'x'), /No such pending request/);
    await assert.rejects(alice.engine.declineRequest(42), /No such pending request/);
    await assert.rejects(alice.engine.verify('no-such-id'), /No such contact/);
    await assert.rejects(alice.engine.safetyNumber('no-such-id'), /No such contact/);
    await assert.rejects(alice.engine.removeContact('no-such-id'), /No such contact/);
    const waiting = await alice.engine.addFriend(await carol.engine.myAddress(), 'Carol');
    await assert.rejects(alice.engine.safetyNumber(waiting.id), /not complete/);
    await assert.rejects(alice.engine.verify(waiting.id), /no settled key/);
    assert.equal((await alice.engine.verify(aId)).verified, true);
  });

  test(`${mode}: removing a contact drops the connection`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, run,
    } = await pair(t, net);
    await alice.engine.removeContact(aId);
    await run();
    assert.deepEqual(await alice.engine.contacts(), []);
    if (presence) assert.equal((await bob.engine.contacts())[0].online, false);
    await assert.rejects(alice.engine.verify(aId), /No such contact/);
  });

  test(`${mode}: a stopped engine refuses further work`, async (t) => {
    const net = makeNet();
    const alice = await makeUser(t, net);
    await alice.engine.stop();
    await assert.rejects(alice.engine.contacts(), /stopped/);
    await assert.rejects(alice.engine.myAddress(), /stopped/);
    await assert.rejects(alice.engine.stop(), /stopped/);
  });

  test(`${mode}: stop saves the connection's snapshot, and only when it has one`, async (t) => {
    const net = makeNet();
    const saved = [];
    const alice = await makeUser(t, net, {
      wrapSession: (session) => ({
        ...session,
        saveIdentity: async (id, state) => {
          saved.push(id);
          return session.saveIdentity(id, state);
        },
      }),
    });
    await alice.engine.stop();
    assert.deepEqual(saved, presence ? [net.driver.id] : []);
  });

  test(`${mode}: a connection that fails to start is stopped and the engine is not returned`, async (t) => {
    const net = makeNet();
    let stopped = 0;
    const failing = {
      ...net.driver,
      open(context) {
        const conn = net.driver.open(context);
        conn.start = async () => { throw new Error('boom'); };
        const stop = conn.stop.bind(conn);
        conn.stop = async () => { stopped += 1; return stop(); };
        return conn;
      },
    };
    const profiles = await openSlotProfiles(await tempDir(), { drivers: [failing] });
    t.after(() => profiles.close());
    const session = await profiles.create({ normalPin: 'normal-pin-1', name: 'Me' });
    await assert.rejects(startEngine({ session, drivers: [failing] }), /boom/);
    assert.equal(stopped, 1);
    session.lock();
  });

  test(`${mode}: driver fields shown to a front end pass through safeLine`, async (t) => {
    const net = makeNet();
    const hostile = 'evil‮name\nline\u0007';
    const marked = {
      ...net.driver,
      contactView: (contact) => ({ ...net.driver.contactView(contact), label: hostile }),
      open(context) {
        const conn = net.driver.open(context);
        const emit = conn.emit.bind(conn);
        conn.emit = (name, event) => emit(name, name === 'request' ? { ...event, view: { ...event.view, label: hostile } } : event);
        return conn;
      },
    };
    const alice = await makeUser(t, net, { drivers: [marked] });
    const bob = await makeUser(t, net);
    await bob.engine.addFriend(await alice.engine.myAddress(), 'Alice');
    await settle(net, [alice.engine, bob.engine]);
    assert.equal(alice.events.request[0].label, safeLine(hostile));
    assert.equal(alice.engine.pendingRequests()[0].label, safeLine(hostile));
    const view = await alice.engine.acceptRequest(alice.events.request[0].requester, 'Bob');
    assert.equal(view.label, safeLine(hostile));
    assert.doesNotMatch(view.label, /[‮\n\u0007]/);
  });
}

test('64 contacts of the largest size, 4 of them paired devices with a kind, keep the contacts record at one size', async (t) => {
  const net = MODES['tox-like']();
  const user = await makeUser(t, net);
  const slotSize = async () => {
    const dir = path.join(user.dataDir, 'slots');
    const [name] = await fs.readdir(dir);
    const text = await fs.readFile(path.join(dir, name), 'utf8');
    return text.length - String(JSON.parse(text).seq).length;
  };
  const empty = await slotSize();
  for (let i = 0; i < MAX_CONTACTS; i += 1) {
    await user.session.store.addContact({
      ...(await createContactRecord(`Device ${i}`)), transport: 'tox', half: 'direct', driverFields: 'd'.repeat(2048), bulk: 'k'.repeat(10_000),
    });
  }
  const plain = await slotSize();
  const contacts = await user.session.store.getContacts();
  for (const contact of contacts.slice(0, OWN_DEVICES_MAX)) {
    await user.session.store.updateContact(contact.id, { ownDevice: true, verified: true, ownKind: 'messenger' });
  }
  assert.equal((await user.engine.ownDevices()).length, OWN_DEVICES_MAX);
  assert.deepEqual((await user.session.store.getContacts()).filter((c) => c.ownKind === 'messenger').length, OWN_DEVICES_MAX);
  assert.equal(plain, empty);
  assert.equal(await slotSize(), empty);
});
