import test from 'node:test';
import assert from 'node:assert/strict';
import { fitHistory } from '../../src/session/session.js';
import { encodeReaction } from '../../lib/phoenician-core/js/core/reaction.js';
import {
  MODES, modesFor, pair, restart, pubOf, holdTimers, runSaves,
} from './helpers.mjs';

const reactionLines = (lines) => lines.filter((l) => l.r).map((l) => [l.kind, l.r.target, l.r.gesture]);
const textLines = (lines) => lines.filter((l) => !l.r).map((l) => l.text);

async function pubOfUser(user) {
  return pubOf(await user.engine.myAddress());
}

async function lastTextFrom(net, user) {
  const pub = await pubOfUser(user);
  return net.wire.filter((w) => w.kind === 'text' && w.from === pub).at(-1);
}

async function reactingPair(t, makeNet) {
  const net = makeNet();
  return { net, ...(await pair(t, net)) };
}

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: a reaction reaches the peer as a reaction event and a history row, never as a message`, async (t) => {
    const {
      alice, bob, aId, bId, run,
    } = await reactingPair(t, makeNet);
    await alice.engine.send(aId, 'the boat leaves at dawn');
    await run();
    const [message] = bob.events.message;
    assert.equal(typeof message.target, 'string');

    const sent = await bob.engine.sendReaction(bId, message.target, 'heart');
    assert.deepEqual(Object.keys(sent).sort(), ['localId', 'status']);
    await run();

    assert.deepEqual(alice.events.reaction, [{
      contactId: aId, target: message.target, gesture: 'heart', self: false,
    }]);
    assert.deepEqual(bob.events.reaction, [{
      contactId: bId, target: message.target, gesture: 'heart', self: true,
    }]);
    assert.deepEqual(alice.events.message, []);
    assert.deepEqual(bob.events.message.map((m) => m.text), ['the boat leaves at dawn']);

    const aliceHistory = await alice.engine.history(aId);
    assert.deepEqual(textLines(aliceHistory), ['the boat leaves at dawn']);
    assert.deepEqual(reactionLines(aliceHistory), [['in', message.target, 'heart']]);
    assert.equal(aliceHistory.find((l) => !l.r).target, message.target);
    assert.deepEqual(reactionLines(await bob.engine.history(bId)), [['out', message.target, 'heart']]);
  });

  test(`${mode}: repeats keep one row per sender and target, and a retraction removes it`, async (t) => {
    const {
      alice, bob, aId, bId, run,
    } = await reactingPair(t, makeNet);
    const { target } = await alice.engine.send(aId, 'ready?');
    await run();

    await bob.engine.sendReaction(bId, target, 'heart');
    await bob.engine.sendReaction(bId, target, 'heart');
    await bob.engine.sendReaction(bId, target, 'laugh');
    await alice.engine.sendReaction(aId, target, 'thanks');
    await run();
    assert.deepEqual(reactionLines(await alice.engine.history(aId)).sort(), [
      ['in', target, 'laugh'], ['out', target, 'thanks'],
    ]);
    assert.deepEqual(reactionLines(await bob.engine.history(bId)).sort(), [
      ['in', target, 'thanks'], ['out', target, 'laugh'],
    ]);

    await bob.engine.sendReaction(bId, target, null);
    await run();
    assert.deepEqual(reactionLines(await alice.engine.history(aId)), [['out', target, 'thanks']]);
    assert.deepEqual(reactionLines(await bob.engine.history(bId)), [['in', target, 'thanks']]);
    assert.deepEqual(alice.events.reaction.at(-1), {
      contactId: aId, target, gesture: null, self: false,
    });
  });

  test(`${mode}: retracting nothing is a no-op on both sides`, async (t) => {
    const {
      alice, bob, aId, bId, run,
    } = await reactingPair(t, makeNet);
    const { target } = await alice.engine.send(aId, 'hello');
    await run();
    await bob.engine.sendReaction(bId, target, null);
    await run();
    assert.deepEqual(reactionLines(await alice.engine.history(aId)), []);
    assert.deepEqual(reactionLines(await bob.engine.history(bId)), []);
    assert.deepEqual(alice.events.message, []);
    assert.deepEqual(alice.events.warning, []);
  });

  test(`${mode}: a reaction to a message that does not exist is never shown`, async (t) => {
    const {
      alice, bob, aId, bId, run,
    } = await reactingPair(t, makeNet);
    await bob.engine.sendReaction(bId, 'AAAAAAAAAAAAAAAAAAAAAA', 'sad');
    await run();
    assert.deepEqual(alice.events.message, []);
    assert.deepEqual(alice.events.warning, []);
    assert.deepEqual(await alice.engine.history(aId), []);
    assert.deepEqual(await bob.engine.history(bId), []);
  });

  test(`${mode}: a reaction that arrives before its target is shown once the target arrives`, async (t) => {
    const {
      net, alice, bob, aId, bId, run,
    } = await reactingPair(t, makeNet);
    const bobPub = await pubOfUser(bob);
    net.lose(bobPub, 'messages');
    const { target } = await alice.engine.send(aId, 'late letter');
    await run();
    const letter = await lastTextFrom(net, alice);
    net.lose(bobPub, null);

    await alice.engine.sendReaction(aId, target, 'surprise');
    await run();
    assert.deepEqual(await bob.engine.history(bId), []);
    assert.equal(bob.events.reaction.length, 1);
    assert.deepEqual(bob.events.message, []);

    net.inject(await pubOfUser(alice), bobPub, letter.text);
    await run();
    const history = await bob.engine.history(bId);
    assert.deepEqual(textLines(history), ['late letter']);
    assert.deepEqual(reactionLines(history), [['in', target, 'surprise']]);
    assert.deepEqual(bob.events.message.map((m) => m.text), ['late letter']);
  });

  async function captureReactionFromBob(t) {
    const setup = await reactingPair(t, makeNet);
    const {
      net, alice, bob, aId, bId, run,
    } = setup;
    holdTimers(t);
    const { target } = await alice.engine.send(aId, 'hello');
    await run();
    const alicePub = await pubOfUser(alice);
    net.lose(alicePub, 'messages');
    await bob.engine.sendReaction(bId, target, 'heart');
    await run();
    const frame = await lastTextFrom(net, bob);
    net.lose(alicePub, null);
    return {
      ...setup, frame, alicePub, bobPub: await pubOfUser(bob),
    };
  }

  test(`${mode}: a reaction is dropped while the contact has a key change waiting`, async (t) => {
    const {
      net, alice, bob, aId, bId, run, frame, alicePub, bobPub,
    } = await captureReactionFromBob(t);
    await bob.engine.rotateKey(bId);
    await run();
    assert.equal((await alice.engine.contacts())[0].keyChangePending, true);

    net.inject(bobPub, alicePub, frame.text);
    await run();
    assert.deepEqual(alice.events.reaction, []);
    assert.deepEqual(alice.events.message, []);
    assert.deepEqual(reactionLines(await alice.engine.history(aId)), []);
  });

  test(`${mode}: a reaction is dropped while the handshake is incomplete`, async (t) => {
    const {
      net, alice, aId, run, frame, alicePub, bobPub,
    } = await captureReactionFromBob(t);
    await alice.session.store.updateContact(aId, { fsReceive: null });
    net.inject(bobPub, alicePub, frame.text);
    await run();
    assert.deepEqual(alice.events.reaction, []);
    assert.deepEqual(alice.events.message, []);
    assert.deepEqual(reactionLines(await alice.engine.history(aId)), []);
  });

  test(`${mode}: sendReaction refuses a gesture outside GESTURES and a malformed target`, async (t) => {
    const { alice, aId } = await reactingPair(t, makeNet);
    const { target } = await alice.engine.send(aId, 'hello');
    await assert.rejects(alice.engine.sendReaction(aId, target, 'fire'), /reaction/i);
    await assert.rejects(alice.engine.sendReaction(aId, 'short', 'heart'), /reaction/i);
    await assert.rejects(alice.engine.sendReaction(aId, `${target}x`, 'heart'), /reaction/i);
    await assert.rejects(alice.engine.sendReaction(aId, null, 'heart'), /reaction/i);
    assert.deepEqual(alice.events.reaction, []);
  });

  test(`${mode}: a reaction from a disappearing conversation is emitted but not kept`, async (t) => {
    const {
      alice, bob, aId, bId, run,
    } = await reactingPair(t, makeNet);
    await alice.engine.setRetention(aId, 'off');
    const { target } = await alice.engine.send(aId, 'gone soon');
    await run();
    await bob.engine.sendReaction(bId, target, 'thumbs-up');
    await run();
    assert.equal(alice.events.reaction.length, 1);
    assert.deepEqual(await alice.engine.history(aId), []);
  });

  test(`${mode}: kept reaction rows survive a lock; malformed rows are not kept`, async (t) => {
    const {
      net, alice, bob, aId, bId, run,
    } = await reactingPair(t, makeNet);
    const { target } = await alice.engine.send(aId, 'see you');
    await run();
    await bob.engine.sendReaction(bId, target, 'thumbs-up');
    await run();
    const again = await restart(t, net, alice);
    assert.deepEqual(reactionLines(await again.engine.history(aId)), [['in', target, 'thumbs-up']]);

    const good = {
      c: aId, d: 'in', r: { target, gesture: 'heart' }, at: 1,
    };
    assert.deepEqual(fitHistory({
      messages: [
        good,
        { ...good, r: { target, gesture: 'fire' } },
        { ...good, r: { target, gesture: null } },
        { ...good, r: { target: 'x'.repeat(40), gesture: 'heart' } },
        { ...good, w: 'AAAA' },
        { ...good, r: null },
      ],
    }).messages, [good]);
  });

  test(`${mode}: a valid reaction frame sent as text is a reaction, not a message`, async (t) => {
    const {
      alice, bob, aId, bId, run,
    } = await reactingPair(t, makeNet);
    const { target } = await alice.engine.send(aId, 'look');
    await run();
    await bob.engine.send(bId, encodeReaction({ target, gesture: 'laugh' }));
    await run();
    assert.deepEqual(alice.events.message, []);
    assert.deepEqual(alice.events.reaction.map((r) => [r.target, r.gesture, r.self]), [[target, 'laugh', false]]);
  });

  test(`${mode} without reactions: a reaction frame is a plain message, kept and shown as text, and sendReaction is refused`, async (t) => {
    const net = makeNet({ reactions: false });
    const {
      alice, bob, aId, bId, run,
    } = await pair(t, net);
    const sent = await alice.engine.send(aId, 'no reactions here');
    assert.equal(sent.target, undefined);
    assert.equal(typeof sent.historyId, 'number');
    await run();
    const [message] = bob.events.message;
    assert.equal(message.target, undefined);

    await assert.rejects(bob.engine.sendReaction(bId, 'AAAAAAAAAAAAAAAAAAAAAA', 'heart'), { message: 'This network has no reactions.' });
    const frame = encodeReaction({ target: 'AAAAAAAAAAAAAAAAAAAAAA', gesture: 'heart' });
    await bob.engine.send(bId, frame);
    await run();
    assert.deepEqual(alice.events.reaction, []);
    assert.deepEqual(bob.events.reaction, []);
    assert.deepEqual(alice.events.message.map((m) => [m.text, m.target]), [[frame, undefined]]);
    assert.equal(typeof alice.events.message[0].historyId, 'number');
    const history = await alice.engine.history(aId);
    assert.deepEqual(history.map((l) => [l.kind, l.text, l.target]), [
      ['out', 'no reactions here', undefined], ['in', frame, undefined],
    ]);
  });
}

for (const [mode, makeNet] of Object.entries(MODES)) {
  test(`${mode}: a hostile peer's reaction frames are never stored, never shown and carry no text into warnings`, async (t) => {
    const {
      alice, bob, aId, bId, run,
    } = await reactingPair(t, makeNet);
    holdTimers(t);
    const { target } = await alice.engine.send(aId, 'the real one');
    await run();
    await runSaves(t, alice);
    const keptBefore = alice.session.history.messages.length;
    const hostile = [
      `r1{"t":"${'A'.repeat(300)}","g":"heart"}`,
      `r1{"t":"${target}","g":"fire"}`,
      `r1{"t":"${target}","g":"heart‮"}`,
      `r1{"t":"${target}","g":"heart","x":1}`,
      `r1{"t":"${target}"}`,
      `r1{"t":"${target}",${' '.repeat(30)}"g":"heart"}`,
      `r1{"t":"${target}","g":"constructor"}`,
      `r1{"t":["${target}"],"g":"heart"}`,
      'r1{"t":"<b>hi</b>","g":"heart"}',
      'r1{not json',
      'r1{}',
      'r1{"__proto__":{"g":"heart"},"t":"x"}',
    ];
    for (const text of hostile) await bob.engine.send(bId, text);
    await run();
    assert.deepEqual(alice.events.reaction, []);
    assert.deepEqual(alice.events.message, []);
    assert.deepEqual(alice.events.warning, []);
    assert.deepEqual(textLines(await alice.engine.history(aId)), ['the real one']);
    assert.deepEqual(reactionLines(await alice.engine.history(aId)), []);
    await runSaves(t, alice);
    assert.equal(alice.session.history.messages.length, keptBefore);
  });
}
