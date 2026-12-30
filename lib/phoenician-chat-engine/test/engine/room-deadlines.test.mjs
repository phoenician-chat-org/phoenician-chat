import test from 'node:test';
import assert from 'node:assert/strict';
import { modesFor, settle } from './helpers.mjs';
import {
  makeRoomUser, restartRoomUser, roomClock, roomPair,
} from '../helpers/roomEngine.mjs';
import {
  NOT_NOW, PENDING_SEED_LIMIT_SECONDS, REPLACED_BY, lifetimeFor, replacedPeerKeyOf,
} from '../../src/engine/engine.js';
import { fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { packRoomContact } from '../../src/session/roomState.js';
import { CHAIN_SPECS, chainsAreSealed, slotAt } from '../../lib/phoenician-core/js/lib/chain.js';
import { DEADLINE_EXPIRED } from '../../lib/phoenician-core/js/lib/deadline.js';

const DAY = 86400;
const texts = (lines) => lines.filter((l) => !l.r && !l.image).map((l) => [l.kind, l.text]);
const keptInbox = (user) => user.session.inbox.get();
const storedContact = async (user) => (await user.session.store.getContacts())[0];
const keyFlags = ({ keyChangeAccepted, keysKeepChanging }) => ({ keyChangeAccepted, keysKeepChanging });
const raiseKeyFlags = async (user) => user.session.store.updateContact((await storedContact(user)).id, { keyChangeAccepted: true, keysKeepChanging: true });
const imageLines = async (user, contactId) => (await user.engine.history(contactId)).filter((line) => line.image);

function png(totalBytes, { w = 40, h = 30, seed = 0 } = {}) {
  const chunk = (type, data) => {
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    out.write(type, 4, 'latin1');
    data.copy(out, 8);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 2;
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const data = Buffer.alloc(totalBytes - signature.length - 25 - 12 - 12);
  for (let i = 0; i < data.length; i += 1) data[i] = (i * 7 + seed) % 251;
  return new Uint8Array(Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', data), chunk('IEND', Buffer.alloc(0))]));
}

async function later(pair, seconds) {
  pair.clock.s += seconds;
  pair.clock.mono += seconds;
  for (const user of [pair.alice, pair.bob]) await user.engine.tendDeadlines();
  await pair.run();
}

for (const [mode, makeNet] of modesFor('storeAndForward')) {
  test(`${mode}: two room profiles finish the handshake and talk under every lifetime, and the chains stay in the chain block`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, bId, run,
    } = await roomPair(t, net, `v3m-4 ${mode}`);
    for (const user of [alice, bob]) assert.equal((await user.engine.contacts())[0].handshake, 'complete');
    await bob.engine.setRetention(bId, 'forever');
    for (const retention of ['1h', '1d', '1w', 'forever']) {
      await alice.engine.setRetention(aId, retention);
      await alice.engine.send(aId, `kept ${retention} ${lifetimeFor(retention)}`);
      await run();
    }
    assert.deepEqual(texts(await bob.engine.history(bId)), ['1h', '1d', '1w', 'forever'].map((r) => ['in', `kept ${r} ${lifetimeFor(r)}`]));
    await bob.engine.send(bId, 'and back');
    await run();
    assert.deepEqual(texts(await alice.engine.history(aId)).at(-1), ['in', 'and back']);
    for (const user of [alice, bob]) {
      const contact = await storedContact(user);
      assert.equal(chainsAreSealed(contact.fsSend), true);
      assert.equal(chainsAreSealed(contact.fsReceive), true);
      const { chains, rest } = packRoomContact(contact);
      for (const direction of Object.values(chains)) for (const entry of Object.values(direction)) assert.equal(entry.flag, 1);
      const restText = Buffer.from(rest).toString('latin1');
      for (const name of ['chainKey', 'held', 'nonce']) assert.ok(!restText.includes(name), name);
    }
  });

  test(`${mode}: a text whose key is past its deadline is refused, never kept`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-5 ${mode}`);
    const { alice, bob, aId, bId } = pair;
    await alice.engine.setRetention(aId, '1h');
    const slot = slotAt(pair.clock.s, CHAIN_SPECS.h);
    await alice.engine.send(aId, 'short lived');
    await pair.run();
    const sent = net.wire.filter((w) => w.kind === 'text').at(-1);
    assert.deepEqual(texts(await bob.engine.history(bId)), [['in', 'short lived']]);

    await later(pair, 2 * DAY);
    assert.equal((await bob.deadlines.ask('h', slot)).status, DEADLINE_EXPIRED);
    net.inject(sent.from, sent.to, sent.text);
    await pair.run();
    assert.deepEqual(texts(await bob.engine.history(bId)), []);
    assert.equal(keptInbox(bob).entries.length, 0);
  });

  test(`${mode}: a text no key opens "not now" waits in the kept inbox, shows nothing, and opens at the tend`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-6 ${mode}`);
    const { alice, bob, aId, bId } = pair;
    await bob.engine.setRetention(bId, 'forever');
    bob.gate.closed = true;
    await alice.engine.send(aId, 'wait for me');
    await pair.run();
    assert.deepEqual(texts(await bob.engine.history(bId)), []);
    assert.equal(bob.events.message.length, 0);
    assert.equal(keptInbox(bob).entries.length, 1);
    assert.ok(!Buffer.from(keptInbox(bob).entries[0].bytes).toString('latin1').includes('wait for me'));

    bob.gate.closed = false;
    await bob.engine.tendDeadlines();
    await pair.run();
    assert.deepEqual(texts(await bob.engine.history(bId)), [['in', 'wait for me']]);
    assert.deepEqual(bob.events.message.map((m) => m.text), ['wait for me']);
    assert.equal(keptInbox(bob).entries.length, 0);
  });

  test(`${mode}: a send refused "not now" is NOT_NOW and sends nothing; it goes once the keys answer`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-7 ${mode}`);
    const { alice, bob, aId, bId } = pair;
    const before = net.wire.length;
    alice.gate.closed = true;
    await assert.rejects(alice.engine.send(aId, 'not yet'), (err) => err.code === NOT_NOW);
    await pair.run();
    assert.equal(net.wire.slice(before).filter((w) => w.kind === 'text').length, 0);
    assert.deepEqual(texts(await alice.engine.history(aId)), [], 'a refused send leaves no line');
    alice.gate.closed = false;
    await alice.engine.tendDeadlines();
    await pair.run();
    assert.equal(net.wire.slice(before).filter((w) => w.kind === 'text').length, 0, 'nothing was queued to go later');
    await alice.engine.send(aId, 'now');
    await pair.run();
    assert.deepEqual(texts(await alice.engine.history(aId)), [['out', 'now']]);
    assert.deepEqual(texts(await bob.engine.history(bId)), [['in', 'now']]);
  });

  test(`${mode}: a kept entry no key opens now is a "not now" line, and reads again once the keys answer`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-8 ${mode}`);
    const { alice, bob, aId, bId } = pair;
    await bob.engine.setRetention(bId, 'forever');
    await alice.engine.send(aId, 'kept sealed');
    await pair.run();
    bob.gate.closed = true;
    const [line] = await bob.engine.history(bId);
    assert.equal(line.notNow, true);
    assert.equal(line.kind, 'in');
    assert.notEqual(line.text, 'kept sealed');
    bob.gate.closed = false;
    assert.deepEqual(texts(await bob.engine.history(bId)), [['in', 'kept sealed']]);
  });

  test(`${mode}: a handshake refused "not now" leaves a pending seed that survives a reset and seeds at the tend`, async (t) => {
    const net = makeNet();
    const clock = roomClock();
    const alice = await makeRoomUser(t, net, `v3m-9 ${mode} alice`, clock);
    const bob = await makeRoomUser(t, net, `v3m-9 ${mode} bob`, clock);
    const run = () => settle(net, [alice.engine, bob.engine]);
    bob.gate.closed = true;
    const { id: aId } = await alice.engine.addFriend(await bob.engine.myAddress(), 'Bob');
    await run();
    const { id: bId } = await bob.engine.acceptRequest(bob.engine.pendingRequests()[0].requester, 'Alice');
    await run();
    const pending = await storedContact(bob);
    assert.ok(pending.pendingSeed);
    assert.equal(pending.myKemSecret, null);
    assert.equal((await bob.engine.contacts())[0].handshake, 'pending');

    await bob.engine.resetExpiringKeys();
    assert.ok((await storedContact(bob)).pendingSeed, 'kept across the reset');
    const restarted = await restartRoomUser(t, net, bob);
    assert.ok((await storedContact(restarted)).pendingSeed, 'kept across a lock');

    await raiseKeyFlags(restarted);
    restarted.gate.closed = false;
    await restarted.engine.tendDeadlines();
    await settle(net, [alice.engine, restarted.engine]);
    assert.equal((await storedContact(restarted)).pendingSeed, null);
    assert.deepEqual(keyFlags(await storedContact(restarted)), { keyChangeAccepted: false, keysKeepChanging: false });
    assert.equal((await restarted.engine.contacts())[0].handshake, 'complete');
    await restarted.engine.send(bId, 'seeded late');
    await settle(net, [alice.engine, restarted.engine]);
    assert.deepEqual(texts(await alice.engine.history(aId)), [['in', 'seeded late']]);
  });

  test(`${mode}: a pending seed past its limit becomes a new identity, which the peer must accept`, async (t) => {
    const net = makeNet();
    const clock = roomClock();
    const alice = await makeRoomUser(t, net, `v3m-10 ${mode} alice`, clock);
    const bob = await makeRoomUser(t, net, `v3m-10 ${mode} bob`, clock);
    const run = () => settle(net, [alice.engine, bob.engine]);
    bob.gate.closed = true;
    await alice.engine.addFriend(await bob.engine.myAddress(), 'Bob');
    await run();
    await bob.engine.acceptRequest(bob.engine.pendingRequests()[0].requester, 'Alice');
    await run();
    const pending = await storedContact(bob);
    assert.ok(pending.pendingSeed);
    await raiseKeyFlags(bob);
    const alicesKey = await storedContact(alice);

    bob.gate.closed = false;
    clock.s += PENDING_SEED_LIMIT_SECONDS + 1;
    clock.mono += PENDING_SEED_LIMIT_SECONDS + 1;
    await alice.engine.tendDeadlines();
    await bob.engine.tendDeadlines();
    await run();
    const renewed = await storedContact(bob);
    assert.equal(renewed.pendingSeed, null);
    assert.notDeepEqual(renewed.myPublicKey, pending.myPublicKey);
    assert.equal(renewed.verified, false);
    assert.equal(alice.events.keyChanged.length, 1);
    assert.deepEqual(keyFlags(renewed), { keyChangeAccepted: false, keysKeepChanging: false });
    const replaced = { publicKey: alicesKey.myPublicKey, kemPublicKey: fromBase64(alicesKey.myKemPublicKey) };
    assert.equal(await replacedPeerKeyOf(renewed, replaced), REPLACED_BY.OWN_NEW_KEY);
  });

  test(`${mode}: a device-wide reset loses expiring images and kept texts, keeps the rest, and texts flow again after the lead`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-11 ${mode}`);
    const { alice, bob, aId, bId } = pair;
    await alice.engine.setRetention(aId, 'forever');
    await bob.engine.setRetention(bId, 'forever');
    const expiringBytes = png(5000);
    const keptBytes = png(4000, { seed: 3 });
    const { id: expiring } = await alice.engine.sendImage(aId, expiringBytes, { expiring: true });
    const { id: kept } = await alice.engine.sendImage(aId, keptBytes, { expiring: false });
    await alice.engine.send(aId, 'kept text');
    await pair.run();
    for (const id of [expiring, kept]) {
      await bob.engine.fetchImage(bId, id);
      await pair.run();
    }
    for (const id of [expiring, kept]) assert.deepEqual(await bob.engine.fetchImage(bId, id), { id, status: 'kept' });
    bob.gate.closed = true;
    await alice.engine.send(aId, 'lost in the reset');
    await pair.run();
    assert.equal(keptInbox(bob).entries.length, 1);
    bob.gate.closed = false;

    await bob.engine.resetExpiringKeys();
    assert.equal(keptInbox(bob).entries.length, 0);
    assert.equal(keptInbox(bob).lost, 1);
    assert.deepEqual(bob.events.warning.filter((w) => w.code === 'KEPT_LOST').map((w) => w.contactId), [bId], 'the lost text is told');
    assert.deepEqual((await imageLines(bob, bId)).map((l) => l.image.id), [kept]);
    assert.deepEqual(texts(await bob.engine.history(bId)), [['in', 'kept text']]);

    const again = await restartRoomUser(t, net, bob);
    const run = () => settle(net, [alice.engine, again.engine]);
    await run();
    assert.deepEqual((await imageLines(again, bId)).map((l) => l.image.id), [kept], 'still gone after a lock');
    assert.deepEqual(await again.engine.fetchImage(bId, kept), { id: kept, status: 'kept' });
    assert.deepEqual(again.events.imageData.at(-1).bytes, keptBytes);

    pair.clock.s += 3 * DAY;
    pair.clock.mono += 3 * DAY;
    for (const user of [alice, again]) await user.engine.tendDeadlines();
    await alice.engine.send(aId, 'after the wait');
    await run();
    assert.ok(again.events.message.some((m) => m.text === 'after the wait'));
  });
}

for (const [mode, makeNet] of modesFor('media')) {
  test(`${mode}: an expiring image in a room is kept across a lock, waits while its key is "not now", and opens after`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-12 ${mode}`);
    const bytes = png(9000, { w: 120, h: 90 });
    const { id } = await pair.alice.engine.sendImage(pair.aId, bytes, { expiring: true });
    await pair.run();
    await pair.bob.engine.fetchImage(pair.bId, id);
    await pair.run();
    assert.deepEqual(pair.bob.events.imageData.map((e) => e.bytes), [bytes]);

    const alice = await restartRoomUser(t, net, pair.alice);
    const bob = await restartRoomUser(t, net, pair.bob);
    for (const [user, contactId, kind] of [[alice, pair.aId, 'out'], [bob, pair.bId, 'in']]) {
      const [line] = await imageLines(user, contactId);
      assert.equal(line.kind, kind);
      assert.equal(line.image.state, 'kept');
      assert.equal(line.image.expiring, true);
      user.gate.closed = true;
      await assert.rejects(user.engine.fetchImage(contactId, id));
      user.gate.closed = false;
      assert.deepEqual(await user.engine.fetchImage(contactId, id), { id, status: 'kept' });
      assert.deepEqual(user.events.imageData.map((e) => e.bytes), [bytes]);
    }
  });
}
