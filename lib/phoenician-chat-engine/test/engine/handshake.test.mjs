import test from 'node:test';
import assert from 'node:assert/strict';
import {
  regenerateContactIdentity, createContactRecord, applyHandshakePayload, isHandshakeComplete,
} from '../../lib/phoenician-core/js/core/contact.js';
import { encodeMessageWire } from '../../lib/phoenician-core/js/core/message.js';
import { COMPACT64 } from '../../lib/phoenician-core/js/lib/wire-text.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { RECORD_TYPE_CIPHERTEXT } from '../../lib/phoenician-core/js/lib/keyExchange.js';
import { CORRUPT_REPLY_LIMIT, CORRUPT_REPLY_WINDOW_MS, KEY_CHANGE_WAITING_TEXT } from '../../src/engine/engine.js';
import {
  modesFor, makeUser, restart, pair, settle, sentBy, shareFor, befriendRaw, completeRaw, absorb,
} from './helpers.mjs';

function corruptedReply(reply) {
  return [...reply].reverse().flatMap((item) => {
    if (typeof item === 'string') {
      const json = JSON.parse(item);
      if (json.type !== 'ciphertext') return [item];
      const at = 400;
      return [JSON.stringify({ ...json, ct: json.ct.slice(0, at) + (json.ct[at] === 'A' ? 'B' : 'A') + json.ct.slice(at + 1) })];
    }
    if (item[1] !== RECORD_TYPE_CIPHERTEXT) return [item];
    const record = Uint8Array.from(item);
    record[record.length - 1] ^= 1;
    return [record];
  });
}

for (const [mode, makeNet] of modesFor('handshake')) {
  const records = makeNet().driver.capabilities.handshake === 'records';
  const badCode = records ? 'BAD_KEY_PACKET' : 'BAD_KEY_MESSAGE';

  test(`${mode}: a handshake cut short by a restart resumes`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    assert.equal(peer.raw.handshakes.length, 1);
    peer.raw.handshakes.length = 0;
    const again = await restart(t, net, bob);
    await peer.run();
    assert.equal((await again.engine.contacts())[0].handshake, 'pending');
    assert.equal(peer.raw.handshakes.length, 1, 'the offer went out again');
    await completeRaw(net, peer);
    assert.equal((await again.engine.contacts())[0].handshake, 'complete');
    assert.deepEqual(again.events.handshake, [{ contactId: peer.contactId }]);
    assert.deepEqual(again.events.warning, []);
  });

  test(`${mode}: the last transfer goes again at each start until the peer's first message, then no more`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    await absorb(peer.raw);
    const reply = await shareFor(net, peer.raw.contact);
    await peer.send(reply);
    assert.equal((await bob.engine.contacts())[0].handshake, 'complete');
    assert.equal(peer.raw.handshakes.length, 2, 'the offer and the ciphertext went out');
    const resent = [];
    let user = bob;
    for (let start = 0; start < 2; start += 1) {
      peer.raw.handshakes.length = 0;
      user = await restart(t, net, user);
      await settle(net, [user.engine]);
      assert.equal(peer.raw.handshakes.length, 2, 'the last transfer went again');
      resent.push(peer.raw.handshakes.map((h) => h.payload));
    }
    assert.deepEqual(resent[1], resent[0]);
    await absorb(peer.raw);
    assert.ok(isHandshakeComplete(peer.raw.contact));
    const { wire } = await encodeMessageWire({ contact: peer.raw.contact, message: 'first', now: Date.now() });
    await peer.raw.conn.sendText(peer.bobRef, COMPACT64.encode(wire));
    await settle(net, [user.engine]);
    assert.equal(user.events.message.at(-1).text, 'first');
    assert.equal((await user.session.store.getContact(peer.contactId)).peerConfirmed, true);
    peer.raw.handshakes.length = 0;
    user = await restart(t, net, user);
    await settle(net, [user.engine]);
    assert.equal(peer.raw.handshakes.length, 0, 'nothing goes again once the peer has spoken');
    assert.deepEqual(user.events.warning, []);
  });

  test(`${mode}: the handshake with a peer that speaks only core completes`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    assert.equal(peer.raw.handshakes.length, 1, 'the offer went out when they became reachable');
    await completeRaw(net, peer);
    const [view] = await bob.engine.contacts();
    assert.equal(view.handshake, 'complete');
    assert.deepEqual(bob.events.handshake, [{ contactId: peer.contactId }]);
    assert.deepEqual(bob.events.warning, []);
  });

  test(`${mode}: handshake payloads that do not apply warn ${badCode} and change nothing`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    const before = await bob.session.store.getContact(peer.contactId);
    const junk = records
      ? [new Uint8Array(0), new Uint8Array(1252).fill(3), Uint8Array.of(6, 1, 2, 3)]
      : ['', 'PH4:', '{"phoenician":6,"type":"public-key","key":"AAAA"}', '{'.repeat(5000), 'not a key at all'];
    const ownOffer = (await shareFor(net, before)).at(-1);
    for (const item of [...junk, ownOffer]) await peer.send([item]);
    assert.deepEqual(bob.events.warning, Array.from({ length: junk.length + 1 }, () => ({ code: badCode, contactId: peer.contactId })));
    assert.deepEqual(await bob.session.store.getContact(peer.contactId), before);
    assert.deepEqual(bob.events.handshake, []);
  });

  test(`${mode}: after ${CORRUPT_REPLY_LIMIT} corrupt replies in a window, replies are dropped until it has room, and offers still apply`, async (t) => {
    const clock = { t: Date.now() };
    const net = makeNet();
    const bob = await makeUser(t, net, { now: () => clock.t });
    const peer = await befriendRaw(t, net, bob);
    await absorb(peer.raw);
    const reply = await shareFor(net, peer.raw.contact);
    const corrupt = corruptedReply(reply);
    for (let i = 0; i < CORRUPT_REPLY_LIMIT + 2; i += 1) await peer.send(corrupt);
    assert.deepEqual(bob.events.warning, Array.from({ length: CORRUPT_REPLY_LIMIT }, () => ({ code: badCode, contactId: peer.contactId })));

    await peer.send(reply);
    const [held] = await bob.engine.contacts();
    assert.equal(held.handshake, 'pending');
    assert.ok((await bob.session.store.getContact(peer.contactId)).theirPublicKey, 'the offer applied');
    assert.equal(bob.events.warning.length, CORRUPT_REPLY_LIMIT);

    clock.t += CORRUPT_REPLY_WINDOW_MS + 1;
    await peer.send(reply);
    assert.equal((await bob.engine.contacts())[0].handshake, 'complete');
    assert.deepEqual(bob.events.handshake, [{ contactId: peer.contactId }]);
  });

  test(`${mode}: while replies are dropped, a new key from the contact still raises a key change`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    await absorb(peer.raw);
    const reply = await shareFor(net, peer.raw.contact);
    for (let i = 0; i < CORRUPT_REPLY_LIMIT; i += 1) await peer.send(corruptedReply(reply));
    await peer.send(reply);
    assert.equal((await bob.engine.contacts())[0].handshake, 'pending');

    const bobsKey = (await shareFor(net, await bob.session.store.getContact(peer.contactId))).at(-1);
    const fresh = await createContactRecord('Bob');
    const rotated = { ...fresh, ...(await applyHandshakePayload(fresh, bobsKey)).patch };
    await peer.send(await shareFor(net, rotated));
    assert.deepEqual(bob.events.keyChanged, [{ contactId: peer.contactId }]);
  });

  test(`${mode}: a key from an older or a newer version warns OLDER_APP or NEWER_APP, never ${badCode}, and changes nothing`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    const before = await bob.session.store.getContact(peer.contactId);
    const current = (await shareFor(net, peer.raw.contact)).at(-1);
    const versioned = (version) => {
      if (typeof current === 'string') return JSON.stringify({ ...JSON.parse(current), phoenician: version });
      const record = Uint8Array.from(current);
      record[0] = version;
      return record;
    };
    await peer.send([versioned(5)]);
    await peer.send([versioned(7)]);
    assert.deepEqual(bob.events.warning, [
      { code: 'OLDER_APP', contactId: peer.contactId },
      { code: 'NEWER_APP', contactId: peer.contactId },
    ]);
    assert.deepEqual(await bob.session.store.getContact(peer.contactId), before);
    assert.deepEqual(bob.events.handshake, []);
  });

  test(`${mode}: a different key on a settled contact waits as a key change, never applied`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    await completeRaw(net, peer);
    const settled = await bob.session.store.getContact(peer.contactId);
    const safety = await bob.engine.safetyNumber(peer.contactId);
    await bob.engine.verify(peer.contactId);

    const rotated = { ...peer.raw.contact, ...(await regenerateContactIdentity()) };
    await peer.send(await shareFor(net, rotated));
    assert.deepEqual(bob.events.warning, []);
    assert.deepEqual(bob.events.keyChanged, [{ contactId: peer.contactId }]);
    const after = await bob.session.store.getContact(peer.contactId);
    assert.deepEqual(after.theirPublicKey, settled.theirPublicKey);
    assert.equal(after.theirKemKeyHash, settled.theirKemKeyHash);
    assert.equal(after.theirKemSecret, settled.theirKemSecret);
    assert.notEqual(after.pendingTheirOffer, null);
    assert.equal(after.verified, true);
    await assert.rejects(bob.engine.safetyNumber(peer.contactId), { message: KEY_CHANGE_WAITING_TEXT });
    assert.equal(safety.pending, false);
    const [view] = await bob.engine.contacts();
    assert.equal(view.keyChangePending, true);
    assert.equal(view.handshake, 'complete');
  });

  test(`${mode}: a key change an app profile already holds stays pending when the settled key returns`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    await completeRaw(net, peer);
    const settledSafety = await bob.engine.safetyNumber(peer.contactId);
    const rotated = { ...peer.raw.contact, ...(await regenerateContactIdentity()) };
    const [newOffer] = await shareFor(net, rotated);
    await bob.session.store.updateContact(peer.contactId, { pendingTheirOffer: records ? toBase64(newOffer) : newOffer });

    const [view] = await bob.engine.contacts();
    assert.equal(view.keyChangePending, true);
    await assert.rejects(bob.engine.safetyNumber(peer.contactId), { message: KEY_CHANGE_WAITING_TEXT });
    await assert.rejects(bob.engine.verify(peer.contactId), /no settled key/);

    await peer.send(await shareFor(net, peer.raw.contact));
    assert.equal((await bob.engine.contacts())[0].keyChangePending, true);
    await assert.rejects(bob.engine.safetyNumber(peer.contactId), { message: KEY_CHANGE_WAITING_TEXT });
    await bob.engine.rejectKeyChange(peer.contactId);
    assert.deepEqual(await bob.engine.safetyNumber(peer.contactId), settledSafety);
    assert.deepEqual(bob.events.warning, []);
  });

  test(`${mode}: a handshake from a peer with no contact is ignored`, async (t) => {
    const net = makeNet();
    const bob = await makeUser(t, net);
    const peer = await befriendRaw(t, net, bob);
    await bob.session.store.deleteContact(peer.contactId);
    await peer.send(await shareFor(net, peer.raw.contact));
    assert.deepEqual(bob.events.warning, []);
    assert.deepEqual(bob.events.handshake, []);
    assert.deepEqual(await bob.engine.contacts(), []);
  });
}
