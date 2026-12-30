import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { CHUNK_MARK as MARK } from '../../lib/phoenician-core/js/lib/wire-text.js';
import { MAX_UNCONFIRMED } from '../../src/engine/engine.js';
import {
  MODES, modesFor, WAYS, makeUser, restart, pair, settle, sentBy, pubOf, rawPeer, holdTimers, advance,
} from './helpers.mjs';

const WIRE_TEXT = /^[A-Za-z0-9+/=]+$/;
const MAX_WIRE_CHARS = 6180;

async function textsFrom(net, user) {
  return sentBy(net, await user.engine.myAddress()).filter((w) => w.kind === 'text');
}

async function pubs(...users) {
  return Promise.all(users.map(async (u) => pubOf(await u.engine.myAddress())));
}

async function fileContents(dir) {
  const out = {};
  for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = path.join(entry.parentPath ?? entry.path, entry.name);
    out[path.relative(dir, full)] = (await fs.readFile(full)).toString('base64');
  }
  return out;
}

test('MAX_UNCONFIRMED is the one Tox uses', () => {
  assert.equal(MAX_UNCONFIRMED, 100);
});

for (const [mode, makeNet] of modesFor('storeAndForward', 'maxTextBytes')) {
  const storeAndForward = makeNet().driver.capabilities.storeAndForward;
  const { maxTextBytes } = makeNet().driver.capabilities;

  for (const how of WAYS) {
    test(`${mode}, by ${how}: messages arrive both ways, only base64 crosses the wire, and every text is acknowledged`, async (t) => {
      const net = makeNet();
      const {
        alice, bob, aId, bId, run,
      } = await pair(t, net, how);

      const sent = await alice.engine.send(aId, 'meet at the harbour');
      assert.equal(sent.status, 'sent');
      assert.equal(typeof sent.target, 'string');
      await bob.engine.send(bId, 'which one?');
      await run();

      assert.deepEqual(bob.events.message.map((m) => [m.contactId, m.text, m.warnings]), [[bId, 'meet at the harbour', []]]);
      assert.equal(bob.events.message[0].target, sent.target);
      assert.equal(typeof bob.events.message[0].receivedAt, 'number');
      assert.deepEqual(alice.events.message.map((m) => m.text), ['which one?']);
      assert.deepEqual(alice.events.sent, [{ contactId: aId, localId: sent.localId, route: net.driver.id }]);
      assert.equal(sent.route, net.driver.id);
      assert.equal(bob.events.message[0].route, net.driver.id);
      assert.deepEqual(alice.events.receipt, [{ contactId: aId, localId: sent.localId }]);
      assert.equal((await alice.engine.contacts())[0].queued, 0);

      const texts = net.wire.filter((w) => w.kind === 'text');
      assert.equal(texts.length, 2);
      for (const w of texts) assert.match(w.text, WIRE_TEXT, 'non-base64 text on the wire');
      assert.ok(!texts.some((w) => w.text.includes('harbour')));
      assert.equal(net.acks, texts.length);
      assert.deepEqual(alice.events.warning, []);
      assert.deepEqual(bob.events.warning, []);
    });
  }

  test(`${mode}: a maximum-length message travels in texts of at most maxTextBytes`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, run,
    } = await pair(t, net);
    const text = 'é'.repeat(2048);
    await alice.engine.send(aId, text);
    await run();
    assert.equal(bob.events.message.at(-1).text, text);
    const pieces = (await textsFrom(net, alice)).map((w) => w.text);
    for (const p of pieces) assert.match(p, WIRE_TEXT);
    assert.equal(net.acks, pieces.length);
    if (maxTextBytes >= MAX_WIRE_CHARS) {
      assert.equal(pieces.length, 1);
      assert.ok(!pieces[0].includes(MARK));
    } else {
      assert.ok(pieces.length > 1);
      assert.deepEqual(pieces.slice(0, -1).map((p) => p.length), [maxTextBytes - 1, ...Array(pieces.length - 2).fill(maxTextBytes)]);
      assert.ok(pieces.at(-1).length <= maxTextBytes - 1);
      assert.equal(pieces[0].at(-1), MARK);
      assert.ok(pieces.slice(1).every((p) => p[0] === MARK));
      assert.notEqual(pieces.at(-1).at(-1), MARK);
    }
    await assert.rejects(alice.engine.send(aId, `${text}x`), /too long/);
  });

  test(`${mode}: nothing can be sent before the handshake`, async (t) => {
    const net = makeNet();
    const alice = await makeUser(t, net);
    const { contact } = await alice.engine.createInvitation('Bob');
    await assert.rejects(alice.engine.send(contact.id, 'early'), /handshake/);
    await assert.rejects(alice.engine.send(contact.id, ''), /Nothing to send/);
    await assert.rejects(alice.engine.send(contact.id, 42), /Nothing to send/);
    await assert.rejects(alice.engine.send('no-such-id', 'hi'), /No such contact/);
    assert.equal((await alice.engine.contacts())[0].queued, 0);
  });

  test(`${mode}: altered, unsealed and foreign messages are refused, never shown, and still acknowledged`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, run,
    } = await pair(t, net);
    await alice.engine.send(aId, 'genuine');
    await run();
    const [copy] = (await textsFrom(net, alice)).slice(-1);
    const chars = [...copy.text];
    chars[10] = chars[10] === 'A' ? 'B' : 'A';
    const [alicePub, bobPub] = await pubs(alice, bob);
    const acksBefore = net.acks;

    net.inject(alicePub, bobPub, chars.join(''));
    net.inject(alicePub, bobPub, 'plain text from a stock client');
    net.inject(alicePub, bobPub, MARK + chars.slice(0, 20).join(''));
    net.inject(alicePub, bobPub, 'A'.repeat(9000));
    await run();

    assert.deepEqual(bob.events.message.map((m) => m.text), ['genuine']);
    assert.deepEqual(bob.events.warning.map((w) => w.code), ['UNDECRYPTABLE', 'UNSEALED_MESSAGE', 'INCOMPLETE_MESSAGE', 'OVERSIZE_MESSAGE']);
    assert.ok(bob.events.warning.every((w) => w.contactId === bob.events.message[0].contactId && w.text === undefined));
    assert.equal(net.acks - acksBefore, 4);
  });

  test(`${mode}: an oversize run of pieces is refused with OVERSIZE_MESSAGE`, async (t) => {
    const net = makeNet();
    const { alice, bob, run } = await pair(t, net);
    const [alicePub, bobPub] = await pubs(alice, bob);
    const piece = 'B'.repeat(Math.min(maxTextBytes - 2, 1000));
    net.inject(alicePub, bobPub, piece + MARK);
    for (let i = 0; i < Math.ceil(9000 / piece.length); i += 1) net.inject(alicePub, bobPub, MARK + piece + MARK);
    await run();
    assert.ok(bob.events.warning.some((w) => w.code === 'OVERSIZE_MESSAGE'));
    assert.deepEqual(bob.events.message, []);
  });

  test(`${mode}: text from a peer with no contact is acknowledged and ignored`, async (t) => {
    const net = makeNet();
    const alice = await makeUser(t, net);
    const raw = await rawPeer(t, net);
    const [alicePub] = await pubs(alice);
    net.inject(pubOf(raw.address), alicePub, 'A'.repeat(40));
    await settle(net, [alice.engine]);
    assert.equal(net.acks, 1);
    assert.deepEqual(alice.events.message, []);
    assert.deepEqual(alice.events.warning, []);
  });

  test(`${mode}: a copy of a message is ${storeAndForward ? 'flagged as a replay' : 'dropped in the same session and flagged after a relock'}`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, run,
    } = await pair(t, net);
    await alice.engine.send((await alice.engine.contacts())[0].id, 'pay the courier');
    await run();
    const [copy] = (await textsFrom(net, alice)).slice(-1);
    const [alicePub, bobPub] = await pubs(alice, bob);

    net.inject(alicePub, bobPub, copy.text);
    await run();
    if (storeAndForward) {
      assert.deepEqual(bob.events.message.map((m) => [m.text, m.warnings.map((w) => w.code)]), [
        ['pay the courier', []],
        ['pay the courier', ['REPLAY']],
      ]);
      return;
    }
    assert.deepEqual(bob.events.message.map((m) => [m.text, m.warnings.map((w) => w.code)]), [['pay the courier', []]]);
    assert.deepEqual(bob.events.warning, []);

    const again = await restart(t, net, bob);
    await settle(net, [alice.engine, again.engine]);
    net.inject(alicePub, bobPub, copy.text);
    await settle(net, [alice.engine, again.engine]);
    assert.deepEqual(again.events.message.map((m) => [m.text, m.warnings.map((w) => w.code)]), [
      ['pay the courier', ['REPLAY']],
    ]);
  });

  test(`${mode}: messages work after a restart on both sides`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, bId,
    } = await pair(t, net);
    const alice2 = await restart(t, net, alice);
    const bob2 = await restart(t, net, bob);
    const run = () => settle(net, [alice2.engine, bob2.engine]);
    await run();
    assert.equal((await alice2.engine.send(aId, 'after the restart')).status, 'sent');
    await bob2.engine.send(bId, 'heard you');
    await run();
    assert.deepEqual(bob2.events.message.map((m) => m.text), ['after the restart']);
    assert.deepEqual(alice2.events.message.map((m) => m.text), ['heard you']);
    assert.equal(alice2.events.receipt.length, 1);
  });

  test(`${mode}: after a duress unlock a send to a contact the profile does not hold is refused`, async (t) => {
    const net = makeNet();
    const { alice, bob, aId } = await pair(t, net);
    const again = await restart(t, net, alice, alice.duressPin);
    await settle(net, [again.engine, bob.engine]);
    await assert.rejects(again.engine.send(aId, 'hello?'), /No such contact/);
    await settle(net, [again.engine, bob.engine]);
    assert.deepEqual(sentBy(net, await again.engine.myAddress()), []);
    assert.deepEqual(bob.events.message, []);
  });

  test(`${mode}: a removed contact can no longer be sent to, and its queue is gone`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, run,
    } = await pair(t, net);
    const [alicePub] = await pubs(alice);
    net.refuse(alicePub, true);
    await alice.engine.send(aId, 'stuck');
    assert.equal((await alice.engine.contacts())[0].queued, 1);
    net.refuse(alicePub, false);
    await alice.engine.removeContact(aId);
    await run();
    await assert.rejects(alice.engine.send(aId, 'still there?'), /No such contact/);
    assert.deepEqual(bob.events.message, []);
  });

  test(`${mode}: a queued message is never written to disk and does not survive a restart`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId,
    } = await pair(t, net);
    const [alicePub] = await pubs(alice);
    net.refuse(alicePub, true);
    await settle(net, [alice.engine, bob.engine]);
    const before = await fileContents(alice.dataDir);
    assert.equal((await alice.engine.send(aId, 'never on disk')).status, 'queued');
    await settle(net, [alice.engine, bob.engine]);
    assert.equal((await alice.engine.contacts())[0].queued, 1);
    assert.deepEqual(await fileContents(alice.dataDir), before);

    net.refuse(alicePub, false);
    const again = await restart(t, net, alice);
    await settle(net, [again.engine, bob.engine]);
    assert.equal((await again.engine.contacts())[0].queued, 0);
    assert.deepEqual(bob.events.message, []);
  });

  test(`${mode}: send and message carry target only when the driver has reactions`, async (t) => {
    const net = makeNet({ reactions: false });
    const {
      alice, bob, aId, run,
    } = await pair(t, net);
    const sent = await alice.engine.send(aId, 'no reactions here');
    await run();
    assert.equal('target' in sent, false);
    assert.equal(bob.events.message.length, 1);
    assert.equal('target' in bob.events.message[0], false);
  });
}

test('tox-like: messages to an offline friend wait in memory and are delivered on reconnect', async (t) => {
  const net = MODES['tox-like']();
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const [bobPub] = await pubs(bob);
  net.setOnline(bobPub, false);
  await run();
  assert.equal((await alice.engine.contacts())[0].online, false);

  assert.equal((await alice.engine.send(aId, 'one')).status, 'queued');
  await alice.engine.send(aId, 'two');
  assert.equal((await alice.engine.contacts())[0].queued, 2);
  assert.deepEqual(alice.events.sent, []);
  assert.deepEqual(alice.events.warning, [], 'Tox waits without SEND_FAILED');

  net.setOnline(bobPub, true);
  await run();
  assert.deepEqual(bob.events.message.map((m) => m.text), ['one', 'two']);
  assert.equal((await alice.engine.contacts())[0].queued, 0);
  assert.equal(alice.events.receipt.length, 2);
});

test('tox-like: a message lost as the friend drops is sent again when they return', async (t) => {
  const net = MODES['tox-like']();
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const [bobPub] = await pubs(bob);
  net.lose(bobPub, 'messages');
  const sent = await alice.engine.send(aId, 'into the gap');
  assert.equal(sent.status, 'sent');
  await run();
  assert.deepEqual(bob.events.message, []);
  assert.deepEqual(alice.events.receipt, []);

  net.setOnline(bobPub, false);
  await run();
  assert.equal((await alice.engine.contacts())[0].queued, 1, 'unconfirmed message back in the queue');

  net.lose(bobPub, null);
  net.setOnline(bobPub, true);
  await run();
  assert.deepEqual(bob.events.message.map((m) => [m.text, m.warnings]), [['into the gap', []]]);
  assert.deepEqual(alice.events.receipt, [{ contactId: aId, localId: sent.localId }]);
  assert.equal((await alice.engine.contacts())[0].queued, 0);
});

test('tox-like: a message whose receipt was lost is resent but shown once', async (t) => {
  const net = MODES['tox-like']();
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const [bobPub] = await pubs(bob);
  net.lose(bobPub, 'receipts');
  const first = await alice.engine.send(aId, 'did you get this?');
  await run();
  assert.equal(bob.events.message.length, 1);

  net.setOnline(bobPub, false);
  await run();
  net.lose(bobPub, null);
  net.setOnline(bobPub, true);
  const second = await alice.engine.send(aId, 'and this?');
  await run();

  const texts = await textsFrom(net, alice);
  assert.equal(texts.filter((w) => w.text === texts[0].text).length, 2, 'the first was sent twice');
  assert.deepEqual(bob.events.message.map((m) => [m.text, m.warnings]), [['did you get this?', []], ['and this?', []]]);
  assert.deepEqual(bob.events.warning, []);
  assert.deepEqual(alice.events.receipt.map((r) => r.localId).sort(), [first.localId, second.localId].sort());
});

test('tox-like: receipts empty the unconfirmed list, so a later drop resends nothing', async (t) => {
  const net = MODES['tox-like']();
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const [bobPub] = await pubs(bob);
  await alice.engine.send(aId, 'delivered fine');
  await run();
  const before = (await textsFrom(net, alice)).length;
  net.setOnline(bobPub, false);
  await run();
  net.setOnline(bobPub, true);
  await run();
  assert.equal((await textsFrom(net, alice)).length, before);
  assert.equal(bob.events.message.length, 1);
});

test('tox-like: a friend going away drops a half-received message', async (t) => {
  const net = MODES['tox-like']();
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const [alicePub, bobPub] = await pubs(alice, bob);
  await alice.engine.send(aId, 'é'.repeat(1800));
  await run();
  const pieces = (await textsFrom(net, alice)).map((w) => w.text);
  assert.ok(pieces.length >= 3);
  assert.equal(bob.events.message.length, 1);

  net.inject(alicePub, bobPub, pieces[0]);
  await run();
  assert.deepEqual(bob.events.warning, []);
  net.setOnline(alicePub, false);
  await run();
  net.setOnline(alicePub, true);
  await run();
  for (const piece of pieces.slice(1)) net.inject(alicePub, bobPub, piece);
  await run();
  assert.equal(bob.events.message.length, 1);
  assert.deepEqual(new Set(bob.events.warning.map((w) => w.code)), new Set(['INCOMPLETE_MESSAGE']));
});

test('simplex-like: a message to a contact who is away is handed over and delivered later', async (t) => {
  const net = MODES['simplex-like']();
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const [bobPub] = await pubs(bob);
  net.setOnline(bobPub, false);
  await run();

  const one = await alice.engine.send(aId, 'one');
  assert.equal(one.status, 'sent', 'the network holds it');
  await alice.engine.send(aId, 'two');
  await run();
  assert.deepEqual(bob.events.message, []);
  assert.deepEqual(alice.events.receipt, []);
  assert.equal(alice.events.sent.length, 2);

  net.setOnline(bobPub, true);
  await run();
  assert.deepEqual(bob.events.message.map((m) => m.text), ['one', 'two']);
  assert.equal(alice.events.receipt.length, 2);
});

test('simplex-like: a refused send warns SEND_FAILED once, waits in memory and goes out on the next flush', async (t) => {
  const net = MODES['simplex-like']();
  const {
    alice, bob, aId, bId, run,
  } = await pair(t, net);
  const [alicePub] = await pubs(alice);
  net.refuse(alicePub, true);
  const queued = await alice.engine.send(aId, 'later');
  assert.equal(queued.status, 'queued');
  await alice.engine.send(aId, 'still later');
  assert.deepEqual(alice.events.warning.map((w) => w.code), ['SEND_FAILED']);
  assert.equal((await alice.engine.contacts())[0].queued, 2);

  net.refuse(alicePub, false);
  await bob.engine.send(bId, 'ping');
  await run();
  assert.equal((await alice.engine.contacts())[0].queued, 2, 'a received message does not flush');
  const again = await alice.engine.send(aId, 'and again');
  assert.equal(again.status, 'sent');
  await run();
  assert.deepEqual(bob.events.message.map((m) => m.text), ['later', 'still later', 'and again']);
  assert.deepEqual(alice.events.warning.map((w) => w.code), ['SEND_FAILED']);
});

test('simplex-like: a refused send is retried after outboxRetryMs', async (t) => {
  const net = MODES['simplex-like']({ outboxRetryMs: [20, 40] });
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const [alicePub] = await pubs(alice);
  holdTimers(t);
  net.refuse(alicePub, true);
  assert.equal((await alice.engine.send(aId, 'retry me')).status, 'queued');
  await advance(t, 20, alice);
  await run();
  await advance(t, 40, alice);
  await run();
  assert.deepEqual(bob.events.message, []);
  assert.deepEqual(alice.events.warning.map((w) => w.code), ['SEND_FAILED'], 'warned once across retries');

  net.refuse(alicePub, false);
  await advance(t, 40, alice);
  await run();
  assert.deepEqual(bob.events.message.map((m) => m.text), ['retry me']);
  assert.equal((await alice.engine.contacts())[0].queued, 0);
});

test('tox-like: a refused send waits without a warning until the friend is reachable again', async (t) => {
  const net = MODES['tox-like']();
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const [alicePub, bobPub] = await pubs(alice, bob);
  net.refuse(alicePub, true);
  assert.equal((await alice.engine.send(aId, 'held')).status, 'queued');
  net.refuse(alicePub, false);
  net.setOnline(bobPub, false);
  await run();
  net.setOnline(bobPub, true);
  await run();
  assert.deepEqual(bob.events.message.map((m) => m.text), ['held']);
  assert.deepEqual(alice.events.warning, []);
});
