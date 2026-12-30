import test from 'node:test';
import assert from 'node:assert/strict';
import { modesFor, settle } from './helpers.mjs';
import {
  restartRoomUser, roomClock, roomFriend, roomPair,
} from '../helpers/roomEngine.mjs';
import { NOT_NOW } from '../../src/engine/engine.js';
import { engineWarningText } from '../../src/text/warnings.js';
import { COMPACT64 } from '../../lib/phoenician-core/js/lib/wire-text.js';
import { DEFAULT_FRESHNESS_WINDOW_SECONDS } from '../../lib/phoenician-core/js/lib/envelope.js';
import { CHAIN_SPECS, keyDeletionTime, slotAt } from '../../lib/phoenician-core/js/lib/chain.js';

const texts = (lines) => lines.filter((l) => !l.r && !l.image).map((l) => [l.kind, l.text]);
const keptInbox = (user) => user.session.inbox.get();
const keptBytes = (user) => keptInbox(user).entries.reduce((n, e) => n + e.bytes.length, 0);
const lostWarnings = (user) => (user.events.warning ?? []).filter((w) => w.code === 'KEPT_LOST');
const imageLines = async (user, contactId) => (await user.engine.history(contactId)).filter((line) => line.image);

function garbage(length, fill) {
  return new Uint8Array(length).fill(fill);
}

function png(totalBytes, { w = 120, h = 90, seed = 0 } = {}) {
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

async function lastTextFrom(net, pair, user, contactId, text) {
  await user.engine.send(contactId, text);
  await pair.run();
  return net.wire.filter((w) => w.kind === 'text').at(-1);
}

for (const [mode, makeNet] of modesFor('storeAndForward')) {
  test(`${mode}: a wire too short to be a text is never kept, a kept entry whose open fails is lost alone, and a reset still finishes`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-14 ${mode}`);
    const { alice, bob, aId, bId } = pair;
    await alice.engine.setRetention(aId, 'forever');
    await bob.engine.setRetention(bId, 'forever');
    const { id: expiring } = await alice.engine.sendImage(aId, png(5000), { expiring: true });
    const sent = await lastTextFrom(net, pair, alice, aId, 'first');
    await bob.engine.fetchImage(bId, expiring);
    await pair.run();

    bob.gate.closed = true;
    net.inject(sent.from, sent.to, COMPACT64.encode(garbage(5, 7)));
    await pair.run();
    assert.equal(keptInbox(bob).entries.length, 0, 'a wire shorter than any text is not kept');
    await alice.engine.send(aId, 'real one');
    await pair.run();
    assert.equal(keptInbox(bob).entries.length, 1);

    const inbox = keptInbox(bob);
    await bob.session.inbox.save({ ...inbox, entries: [{ contact: bId, arrival: inbox.entries[0].arrival, bytes: garbage(5, 9) }, ...inbox.entries] });
    bob.gate.closed = false;
    await bob.engine.tendDeadlines();
    await pair.run();
    assert.deepEqual(texts(await bob.engine.history(bId)), [['in', 'first'], ['in', 'real one']]);
    assert.equal(keptInbox(bob).entries.length, 0);
    assert.equal(keptInbox(bob).lost, 1);

    bob.gate.closed = true;
    await alice.engine.send(aId, 'kept over the reset');
    await pair.run();
    const before = keptInbox(bob);
    await bob.session.inbox.save({ ...before, entries: [...before.entries, { contact: bId, arrival: before.entries[0].arrival, bytes: garbage(5, 3) }] });
    bob.gate.closed = false;
    await bob.engine.resetExpiringKeys();
    assert.deepEqual((await imageLines(bob, bId)).map((l) => l.image.id), [], 'the reset finished its history step');
    assert.equal(keptInbox(bob).entries.length, 0);
    assert.deepEqual(texts(await bob.engine.history(bId)), [['in', 'first'], ['in', 'real one']]);
  });

  test(`${mode}: kept texts from two contacts never overflow the section, the oldest go, and the room still saves`, async (t) => {
    const net = makeNet();
    const clock = roomClock();
    const pair = await roomPair(t, net, `v3m-15 ${mode}`, clock);
    const { alice, bob, aId } = pair;
    const fromAlice = await lastTextFrom(net, pair, alice, aId, 'hello from alice');
    const capacity = bob.session.inbox.capacityBytes;
    const size = 300;
    const each = Math.floor(capacity / size);
    const fill = async (from, run, offset) => {
      for (let i = 0; i < each; i += 1) {
        net.inject(from.from, from.to, COMPACT64.encode(garbage(size, (i + offset) & 0xff)));
        if (i % 16 === 15) await run();
      }
      await run();
    };
    bob.gate.closed = true;
    await fill(fromAlice, pair.run, 0);
    assert.ok(keptBytes(bob) > capacity / 2, 'alice alone fills more than half');
    bob.gate.closed = false;
    const carol = await roomFriend(t, net, `v3m-15 ${mode} carol`, bob, clock);
    const run = () => settle(net, [alice.engine, bob.engine, carol.user.engine]);
    await carol.user.engine.send(carol.id, 'hello from carol');
    await run();
    const fromCarol = net.wire.filter((w) => w.kind === 'text').at(-1);
    bob.gate.closed = true;
    await fill(fromCarol, run, 128);
    assert.ok(keptBytes(bob) <= capacity, `${keptBytes(bob)} <= ${capacity}`);
    assert.ok(keptInbox(bob).dropped > 0);
    assert.ok(lostWarnings(bob).length > 0);
    await bob.session.flush();
    assert.equal(bob.session.locked, false, 'the save did not fail');
    const contacts = new Set(keptInbox(bob).entries.map((e) => e.contact));
    assert.equal(contacts.size, 2);
  });

  test(`${mode}: kept texts of a contact in the other half stay kept, and only a contact in no half loses them`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-17 ${mode}`);
    const { alice, bob, aId, bId } = pair;
    bob.gate.closed = true;
    await alice.engine.send(aId, 'for the other half');
    await pair.run();
    const [entry] = keptInbox(bob).entries;
    await bob.session.store.updateContact(bId, { half: 'tor' });
    await bob.session.inbox.save({ ...keptInbox(bob), entries: [entry, { contact: 'no-such-contact', arrival: entry.arrival, bytes: entry.bytes }] });
    bob.gate.closed = false;
    await bob.engine.tendDeadlines();
    assert.deepEqual(keptInbox(bob).entries.map((e) => e.contact), [bId]);
    assert.equal(keptInbox(bob).lost, 1);
  });

  test(`${mode}: a kept text that ends lost warns the user, and the warning has words`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-18 ${mode}`);
    const { alice, bob, aId, bId } = pair;
    const sent = await lastTextFrom(net, pair, alice, aId, 'first');
    bob.gate.closed = true;
    net.inject(sent.from, sent.to, COMPACT64.encode(garbage(200, 4)));
    await pair.run();
    assert.equal(keptInbox(bob).entries.length, 1);
    bob.gate.closed = false;
    await bob.engine.tendDeadlines();
    const [warning] = lostWarnings(bob);
    assert.equal(warning.contactId, bId);
    assert.doesNotMatch(engineWarningText(warning, 'Alice'), /^Internal/);
  });

  test(`${mode}: a kept text is kept once and shown once, however often it arrives`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-19 ${mode}`);
    const { alice, bob, aId, bId } = pair;
    await bob.engine.setRetention(bId, 'forever');
    bob.gate.closed = true;
    const sent = await lastTextFrom(net, pair, alice, aId, 'only once');
    net.inject(sent.from, sent.to, sent.text);
    await pair.run();
    assert.equal(keptInbox(bob).entries.length, 1);
    bob.gate.closed = false;
    await bob.engine.tendDeadlines();
    await pair.run();
    net.inject(sent.from, sent.to, sent.text);
    await pair.run();
    assert.deepEqual(texts(await bob.engine.history(bId)), [['in', 'only once']]);
    assert.deepEqual(bob.events.message.map((m) => m.text), ['only once']);

    bob.gate.closed = true;
    const second = await lastTextFrom(net, pair, alice, aId, 'direct then kept');
    bob.gate.closed = false;
    net.inject(second.from, second.to, second.text);
    await pair.run();
    await bob.engine.tendDeadlines();
    await pair.run();
    assert.deepEqual(bob.events.message.map((m) => m.text), ['only once', 'direct then kept']);
    assert.equal(keptInbox(bob).entries.length, 0);
    assert.equal(keptInbox(bob).lost, 0);
    assert.equal(lostWarnings(bob).length, 0);
  });

  test(`${mode}: a kept text is judged fresh at its arrival, not at the late open`, async (t) => {
    const net = makeNet();
    const clock = roomClock();
    const spec = CHAIN_SPECS.w;
    const wait = DEFAULT_FRESHNESS_WINDOW_SECONDS + 3600;
    while (keyDeletionTime(slotAt(clock.s, spec), spec) <= clock.s + wait + 600) clock.s += 3600;
    const pair = await roomPair(t, net, `v3m-20 ${mode}`, clock);
    const { alice, bob, aId, bId } = pair;
    await bob.engine.setRetention(bId, 'forever');
    await alice.engine.setRetention(aId, 'forever');
    bob.gate.closed = true;
    await alice.engine.send(aId, 'late but fresh');
    await pair.run();
    assert.equal(keptInbox(bob).entries.length, 1);
    clock.s += wait;
    clock.mono += wait;
    bob.gate.closed = false;
    await bob.engine.tendDeadlines();
    await pair.run();
    const [message] = bob.events.message;
    assert.equal(message.text, 'late but fresh');
    assert.deepEqual(message.warnings.map((w) => w.code), []);
  });

  test(`${mode}: a refused send leaves no line and no queued copy; a refused reset says why in words`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-21 ${mode}`);
    const { alice, bob, aId, bId } = pair;
    alice.gate.closed = true;
    await assert.rejects(alice.engine.send(aId, 'not yet'), (err) => err.code === NOT_NOW);
    assert.deepEqual(texts(await alice.engine.history(aId)), []);
    alice.gate.closed = false;
    await alice.engine.tendDeadlines();
    await pair.run();
    assert.deepEqual(texts(await bob.engine.history(bId)), []);

    bob.gate.resetRefused = true;
    await assert.rejects(bob.engine.resetExpiringKeys(), (err) => err.code === NOT_NOW && !/deadline keys/.test(err.message));
  });

  test(`${mode}: a new key for a contact drops that contact's kept texts without a lost warning`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-22 ${mode}`);
    const { alice, bob, aId, bId } = pair;
    bob.gate.closed = true;
    await alice.engine.send(aId, 'under the old key');
    await pair.run();
    assert.equal(keptInbox(bob).entries.length, 1);
    bob.gate.closed = false;
    await bob.engine.rotateKey(bId);
    assert.equal(keptInbox(bob).entries.length, 0);
    assert.equal(lostWarnings(bob).length, 0);
  });
}

for (const [mode, makeNet] of modesFor('media')) {
  for (const who of ['announced', 'fetched', 'sent']) {
    test(`${mode} ${who}: an expiring image whose key is "not now" when it is recorded is kept after the next tend`, async (t) => {
      const net = makeNet();
      const pair = await roomPair(t, net, `v3m-16 ${mode} ${who}`);
      const receiving = who !== 'sent';
      const user = receiving ? pair.bob : pair.alice;
      const contactId = receiving ? pair.bId : pair.aId;
      const bytes = png(9000);
      user.gate.only = who === 'fetched' ? 'sealReceived' : 'deadlineMaskKey';
      const { id } = await pair.alice.engine.sendImage(pair.aId, bytes, { expiring: true });
      await pair.run();
      if (receiving) await pair.bob.engine.fetchImage(pair.bId, id);
      await pair.run();
      const sealedInTransit = who === 'fetched' && mode === 'tox-like';
      if (!sealedInTransit) assert.ok(user.gate.refusedOnly > 0);
      user.gate.only = null;
      await user.engine.tendDeadlines();
      await pair.run();
      const again = await restartRoomUser(t, net, user);
      const [line] = await imageLines(again, contactId);
      assert.equal(line?.image.state, 'kept');
      assert.deepEqual(await again.engine.fetchImage(contactId, id), { id, status: 'kept' });
      assert.deepEqual(again.events.imageData.at(-1).bytes, bytes);
    });
  }

  test(`${mode} lock first: an image still waiting for its key at the lock is not kept`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-16 ${mode} lock`);
    pair.alice.gate.only = 'deadlineMaskKey';
    await pair.alice.engine.sendImage(pair.aId, png(9000), { expiring: true });
    await pair.run();
    pair.alice.gate.only = null;
    const again = await restartRoomUser(t, net, pair.alice);
    assert.deepEqual(await imageLines(again, pair.aId), []);
  });

  test(`${mode} reset first: an image still waiting for its key at a reset is not kept`, async (t) => {
    const net = makeNet();
    const pair = await roomPair(t, net, `v3m-16 ${mode} reset`);
    pair.alice.gate.only = 'deadlineMaskKey';
    await pair.alice.engine.sendImage(pair.aId, png(9000), { expiring: true });
    await pair.run();
    assert.ok(pair.alice.gate.refusedOnly > 0);
    pair.alice.gate.only = null;
    await pair.alice.engine.resetExpiringKeys();
    await pair.alice.engine.tendDeadlines();
    assert.deepEqual(await imageLines(pair.alice, pair.aId), []);
  });
}
