import test from 'node:test';
import assert from 'node:assert/strict';
import { HISTORY_RECORD_BYTES, fitHistory } from '../../src/session/session.js';
import {
  DEFAULT_RETENTION, RETENTION_MS, HISTORY_SAVE_DELAY_MS, EXPIRY_INTERVAL_MS, lifetimeFor,
} from '../../src/engine/engine.js';
import { decodeGlyphs } from '../../lib/phoenician-core/js/lib/phoenician.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { newMediaId, generateMediaKey } from '../../lib/phoenician-core/js/core/media.js';
import { encodeMessage } from '../../lib/phoenician-core/js/core/message.js';
import { COMPACT64 } from '../../lib/phoenician-core/js/lib/wire-text.js';
import {
  MODES, modesFor, WAYS, makeUser, restart, pair, connect, settle, sentBy, pubOf, holdTimers, runSaves,
  changeOf,
} from './helpers.mjs';

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

function clocked() {
  const clock = { t: Date.UTC(2027, 0, 1) };
  return { clock, now: () => clock.t };
}

const shape = (lines) => lines.map(({
  kind, text, warnings, status,
}) => (kind === 'out' ? [kind, text, status] : [kind, text, warnings.map((w) => w.code)]));

test('the retention choices, the default and the timers', () => {
  assert.equal(DEFAULT_RETENTION, '1d');
  assert.deepEqual(Object.keys(RETENTION_MS), ['off', '1h', '1d', '1w', 'forever']);
  assert.equal(RETENTION_MS['1w'], 7 * DAY);
  assert.deepEqual(['off', '1h', '1d', '1w', 'forever'].map(lifetimeFor), [3600, 3600, 86400, 604800, 0]);
  assert.throws(() => lifetimeFor('2h'), RangeError);
  assert.equal(RETENTION_MS.forever, Infinity);
  assert.equal(HISTORY_RECORD_BYTES, 256 * 1024);
  assert.equal(HISTORY_SAVE_DELAY_MS, 1500);
  assert.equal(EXPIRY_INTERVAL_MS, 5 * 60 * 1000);
});

test('fitHistory drops the oldest entries first and malformed ones always', () => {
  const big = 'A'.repeat(4000);
  const messages = Array.from({ length: 100 }, (_, i) => ({
    c: 'c', d: 'in', w: big, at: i, x: i + DAY,
  }));
  const fitted = fitHistory({ v: 1, messages: [{ c: 1 }, ...messages] });
  assert.ok(JSON.stringify(fitted).length <= HISTORY_RECORD_BYTES);
  assert.ok(fitted.messages.length < messages.length);
  assert.equal(fitted.messages.at(-1).at, 99);
  assert.ok(fitted.messages.every((m) => m.c === 'c'));
});

test('fitHistory keeps the export permission of a kept image only as o: 1, and drops an entry with any other value', () => {
  const image = (o) => ({
    id: newMediaId(), mime: 'image/png', b: 2000, w: 40, h: 30, k: toBase64(generateMediaKey()), ...(o === undefined ? {} : { o }),
  });
  const entry = (i, at) => ({
    c: 'c', d: 'in', i, at,
  });
  const allowed = image(1);
  const plain = image();
  const others = [0, 2, true, '1', null, { v: 1 }].map(image);
  const fitted = fitHistory({ v: 1, messages: [entry(allowed, 1), entry(plain, 2), ...others.map((i, n) => entry(i, 3 + n))] });
  assert.deepEqual(fitted.messages.map((m) => [m.i.id, m.i.o]), [[allowed.id, 1], [plain.id, undefined]]);
  assert.equal(Object.hasOwn(fitted.messages[1].i, 'o'), false);
});

for (const [mode, makeNet] of modesFor()) {
  async function timedPair(t, how = 'request') {
    const net = makeNet();
    const { clock, now } = clocked();
    const users = await pair(t, net, how, { now });
    return {
      net, clock, now, ...users,
    };
  }

  for (const how of WAYS) {
    test(`${mode}, by ${how}: new conversations keep a day by default, and it survives a lock in both directions`, async (t) => {
      const {
        net, now, alice, bob, aId, bId, run,
      } = await timedPair(t, how);
      assert.equal((await alice.engine.contacts())[0].retention, '1d');

      await alice.engine.send(aId, 'hello bob');
      await run();
      await bob.engine.send(bId, 'hi alice');
      await run();

      const again = await restart(t, net, alice, alice.pin, { now });
      assert.deepEqual(shape(await again.engine.history(aId)), [
        ['out', 'hello bob', 'delivered'],
        ['in', 'hi alice', []],
      ]);
    });
  }

  test(`${mode}: kept messages are the sealed bytes that crossed the wire`, async (t) => {
    const {
      net, now, alice, aId, run,
    } = await timedPair(t);
    await alice.engine.send(aId, 'exactly this');
    await run();
    const [sent] = sentBy(net, await alice.engine.myAddress()).filter((w) => w.kind === 'text');
    const again = await restart(t, net, alice, alice.pin, { now });
    assert.deepEqual(again.session.history.messages.map((m) => m.w), [toBase64(COMPACT64.decode(sent.text))]);
  });

  test(`${mode}: reopening old messages raises no replay or staleness warnings`, async (t) => {
    const {
      net, clock, now, alice, bob, aId, bId, run,
    } = await timedPair(t);
    await alice.engine.setRetention(aId, 'forever');
    await bob.engine.setRetention(bId, 'forever');
    await bob.engine.send(bId, 'from long ago');
    await run();
    clock.t += 30 * DAY;
    const again = await restart(t, net, alice, alice.pin, { now });
    assert.deepEqual(shape(await again.engine.history(aId)), [['in', 'from long ago', []]]);
  });

  test(`${mode}: history ids match the live events, so a front end can merge without duplicates`, async (t) => {
    const {
      alice, bob, aId, bId, run,
    } = await timedPair(t);
    const sent = await alice.engine.send(aId, 'one');
    assert.equal(typeof sent.historyId, 'number');
    await run();
    const [line] = await alice.engine.history(aId);
    assert.equal(line.id, sent.historyId);
    assert.equal(line.target, sent.target);
    const [onBob] = await bob.engine.history(bId);
    assert.equal(onBob.id, bob.events.message[0].historyId);
    assert.equal(onBob.target, bob.events.message[0].target);
  });

  test(`${mode}: a message the network refused is kept as unsent until it goes`, async (t) => {
    const {
      net, alice, aId, run,
    } = await timedPair(t);
    const alicePub = pubOf(await alice.engine.myAddress());
    net.refuse(alicePub, true);
    const queued = await alice.engine.send(aId, 'later');
    assert.equal(queued.status, 'queued');
    assert.deepEqual(shape(await alice.engine.history(aId)), [['out', 'later', 'unsent']]);

    net.refuse(alicePub, false);
    await alice.engine.send(aId, 'and again');
    await run();
    assert.deepEqual(shape(await alice.engine.history(aId)), [['out', 'later', 'delivered'], ['out', 'and again', 'delivered']]);
  });

  test(`${mode}: a disappearing conversation keeps nothing; switching to it deletes what was kept`, async (t) => {
    const {
      net, now, alice, aId, run,
    } = await timedPair(t);
    await alice.engine.send(aId, 'kept for now');
    await run();
    assert.equal((await alice.engine.history(aId)).length, 1);

    const view = await alice.engine.setRetention(aId, 'off');
    assert.equal(view.retention, 'off');
    assert.deepEqual(await alice.engine.history(aId), []);
    const sent = await alice.engine.send(aId, 'never kept');
    assert.equal(sent.historyId, null);
    await run();

    const again = await restart(t, net, alice, alice.pin, { now });
    assert.deepEqual(await again.engine.history(aId), []);
    assert.deepEqual(again.session.history.messages, []);
  });

  test(`${mode}: setRetention refuses anything but the five retention values and keeps the old one`, async (t) => {
    const { alice, aId } = await timedPair(t);
    for (const bad of ['2h', '2d', '', 'FOREVER', 'constructor', 1, null, undefined, { retention: 'off' }]) {
      await assert.rejects(alice.engine.setRetention(aId, bad), /Keep messages for: off, 1h, 1d, 1w or forever\./);
    }
    assert.equal((await alice.engine.contacts())[0].retention, '1d');
    assert.equal((await alice.engine.setRetention(aId, 'off')).retention, 'off');
    assert.equal((await alice.engine.setRetention(aId, '1w')).retention, '1w');
  });

  for (const how of WAYS) {
    test(`${mode}, by ${how}: a retentionDefault from the policy is what new contacts keep, on both sides`, async (t) => {
      const net = makeNet();
      const { alice, bob } = await pair(t, net, how, { retentionDefault: 'forever' });
      assert.equal((await alice.engine.contacts())[0].retention, 'forever');
      assert.equal((await bob.engine.contacts())[0].retention, 'forever');
      const again = await restart(t, net, alice, alice.pin);
      assert.equal((await again.engine.contacts())[0].retention, 'forever');
    });
  }

  test(`${mode}: startEngine refuses a retentionDefault that is not a retention value`, async (t) => {
    for (const bad of ['2d', 'constructor', 1, null]) {
      await assert.rejects(makeUser(t, makeNet(), { retentionDefault: bad }), /retentionDefault is off, 1h, 1d, 1w or forever/);
    }
  });

  test(`${mode}: messages expire with their window, and a shorter window drops older ones at once`, async (t) => {
    const {
      net, clock, now, alice, bob, aId, bId, run,
    } = await timedPair(t);
    await bob.engine.send(bId, 'old');
    await run();
    clock.t += 2 * HOUR;
    await bob.engine.send(bId, 'new');
    await run();

    await alice.engine.setRetention(aId, '1h');
    assert.deepEqual(shape(await alice.engine.history(aId)), [['in', 'new', []]]);

    clock.t += 2 * HOUR;
    t.mock.timers.enable({ apis: ['setInterval'] });
    const again = await restart(t, net, alice, alice.pin, { now });
    assert.deepEqual(await again.engine.history(aId), []);
    assert.equal(again.session.history.messages.length, 1, 'expired at start in memory, not saved at load');
    t.mock.timers.tick(EXPIRY_INTERVAL_MS);
    await again.engine.idle();
    assert.deepEqual(again.session.history.messages, [], 'saved at the first expiry tick');
  });

  test(`${mode}: clear one conversation, or all of them`, async (t) => {
    const net = makeNet();
    const alice = await makeUser(t, net);
    const bob = await makeUser(t, net);
    const carol = await makeUser(t, net);
    const withBob = await connect(net, alice, bob);
    const withCarol = await connect(net, alice, carol, 'request', { aName: 'Carol' });
    const run = () => settle(net, [alice.engine, bob.engine, carol.engine]);
    await alice.engine.send(withBob.aId, 'to bob');
    await alice.engine.send(withCarol.aId, 'to carol');
    await run();

    await alice.engine.clearHistory(withBob.aId);
    assert.deepEqual(await alice.engine.history(withBob.aId), []);
    assert.equal((await alice.engine.history(withCarol.aId)).length, 1);

    await alice.engine.clearAllHistory();
    assert.deepEqual(await alice.engine.history(withCarol.aId), []);
    assert.deepEqual(alice.session.history.messages, [], 'saved at once, not debounced');
  });

  test(`${mode}: deleting one message forgets it and its reaction on this device, keeps the rest, and lasts across a restart`, async (t) => {
    const {
      net, now, alice, bob, aId, bId, run,
    } = await timedPair(t);
    await alice.engine.send(aId, 'first');
    await alice.engine.send(aId, 'second');
    await run();
    const [first] = bob.events.message;
    await bob.engine.sendReaction(bId, first.target, 'heart');
    await run();
    const line = (await alice.engine.history(aId)).find((l) => l.text === 'first');

    await alice.engine.deleteMessage(aId, line.id);
    const left = await alice.engine.history(aId);
    assert.deepEqual(shape(left), [['out', 'second', 'delivered']]);
    assert.ok(alice.session.history.messages.every((m) => !m.r), 'the reaction row is not saved');
    assert.deepEqual((await bob.engine.history(bId)).filter((l) => !l.r).map((l) => l.text), ['first', 'second']);

    const again = await restart(t, net, alice, alice.pin, { now });
    assert.deepEqual(shape(await again.engine.history(aId)), [['out', 'second', 'delivered']]);
  });

  test(`${mode}: a message kept under the history key deletes the same way`, async (t) => {
    const {
      alice, bob, aId, bId, run,
    } = await timedPair(t);
    await alice.engine.setRetention(aId, 'forever');
    await bob.engine.setRetention(bId, 'forever');
    holdTimers(t);
    await bob.engine.send(bId, 'kept until cleared');
    await bob.engine.send(bId, 'also kept');
    await run();
    await runSaves(t, alice);
    assert.deepEqual(alice.session.history.messages.map((m) => [typeof m.k, m.w]), [['object', undefined], ['object', undefined]]);
    const [line, other] = await alice.engine.history(aId);
    await alice.engine.deleteMessage(aId, line.id);
    assert.deepEqual((await alice.engine.history(aId)).map((l) => l.text), [other.text]);
    assert.equal(alice.session.history.messages.length, 1);
  });

  test(`${mode}: deleteMessage refuses another contact's id, a reaction row's id, an unknown id and a non-number, saving nothing`, async (t) => {
    const {
      net, alice, bob, aId, bId, run, sent,
    } = await exchange(t);
    const carol = await makeUser(t, net);
    const { aId: carolId } = await connect(net, alice, carol, 'request', { aName: 'Carol' });
    await bob.engine.sendReaction(bId, sent.target, 'heart');
    await run();
    await runSaves(t, alice);
    const reaction = (await alice.engine.history(aId)).find((l) => l.r);
    assert.ok(reaction);
    let saves = 0;
    const save = alice.session.saveHistory;
    alice.session.saveHistory = (...args) => {
      saves += 1;
      return save(...args);
    };
    for (const [contactId, historyId] of [
      [carolId, sent.historyId], [aId, reaction.id], [aId, sent.historyId + 1000], [aId, String(sent.historyId)],
    ]) {
      await assert.rejects(alice.engine.deleteMessage(contactId, historyId), { message: 'No such message.' });
    }
    await runSaves(t, alice);
    assert.equal(saves, 0);
    assert.equal((await alice.engine.history(aId)).length, 2);
  });

  test(`${mode}: rotating keys, accepting a key change or removing the contact deletes their kept messages`, async (t) => {
    const {
      alice, bob, aId, bId, run,
    } = await timedPair(t);
    await alice.engine.send(aId, 'before rotation');
    await run();
    assert.equal((await bob.engine.history(bId)).length, 1);

    await alice.engine.rotateKey(aId);
    assert.deepEqual(await alice.engine.history(aId), []);
    await run();
    assert.deepEqual(alice.session.history.messages, []);

    assert.equal((await bob.engine.history(bId)).length, 1, 'kept until the change is accepted');
    await bob.engine.acceptKeyChange(bId, await changeOf(bob, bId));
    assert.deepEqual(await bob.engine.history(bId), []);
    assert.deepEqual(bob.session.history.messages, []);

    await run();
    await alice.engine.send(aId, 'after');
    await run();
    assert.equal((await alice.engine.history(aId)).length, 1);
    await alice.engine.removeContact(aId);
    await assert.rejects(alice.engine.history(aId), /No such contact/);
    assert.deepEqual(alice.session.history.messages, []);
  });

  test(`${mode}: stop flushes a debounced save`, async (t) => {
    const {
      net, now, alice, aId, run,
    } = await timedPair(t);
    holdTimers(t);
    await alice.engine.send(aId, 'just before lock');
    await run();
    assert.deepEqual(alice.session.history.messages, [], 'not saved yet');
    t.mock.timers.reset();
    const again = await restart(t, net, alice, alice.pin, { now });
    assert.deepEqual(shape(await again.engine.history(aId)), [['out', 'just before lock', 'delivered']]);
  });

  async function exchange(t) {
    const net = makeNet();
    const users = await pair(t, net);
    holdTimers(t);
    const sent = await users.alice.engine.send(users.aId, 'sealed for bob');
    await users.run();
    const received = users.bob.events.message.at(-1);
    await runSaves(t, users.alice, users.bob);
    return {
      net, ...users, sent, received,
    };
  }

  const keptWire = (user, direction) => user.session.history.messages.find((m) => m.d === direction).w;
  const contactRecord = (user, contactId) => user.session.store.getContact(contactId);

  test(`${mode}: both sides keep the wire that crossed as base64 text`, async (t) => {
    const {
      net, alice, bob,
    } = await exchange(t);
    const [crossed] = sentBy(net, await alice.engine.myAddress()).filter((w) => w.kind === 'text');
    const wire = toBase64(COMPACT64.decode(crossed.text));
    assert.equal(keptWire(alice, 'out'), wire);
    assert.equal(keptWire(bob, 'in'), wire);
  });

  test(`${mode}: history written by the glyph build reopens`, async (t) => {
    const {
      net, alice, bob, aId, bId,
    } = await exchange(t);
    const at = Date.now();
    const { glyphs } = await encodeMessage({
      contact: await contactRecord(alice, aId), message: 'kept by the glyph build', now: at, ring: alice.session.ring.get(),
    });
    const w = toBase64(decodeGlyphs(glyphs));
    const entry = (c, d) => ({
      d, w, at, x: at + DAY, c, id: 1000, ...(d === 'out' ? { s: 'delivered' } : {}),
    });
    await alice.session.saveHistory({ ...alice.session.history, messages: [...alice.session.history.messages, entry(aId, 'out')] });
    await bob.session.saveHistory({ ...bob.session.history, messages: [...bob.session.history.messages, entry(bId, 'in')] });
    t.mock.timers.reset();
    const aliceAgain = await restart(t, net, alice);
    const bobAgain = await restart(t, net, bob);
    assert.deepEqual(shape(await aliceAgain.engine.history(aId)).at(-1), ['out', 'kept by the glyph build', 'delivered']);
    assert.deepEqual(shape(await bobAgain.engine.history(bId)).at(-1), ['in', 'kept by the glyph build', []]);
  });
}

for (const [mode, makeNet] of Object.entries(MODES)) {
  test(`${mode}: a duress unlock finds no history`, async (t) => {
    const net = makeNet();
    const { now } = clocked();
    const { alice, aId, run } = await pair(t, net, 'request', { now });
    await alice.engine.send(aId, 'secret');
    await run();
    const again = await restart(t, net, alice, alice.duressPin, { now });
    assert.equal(again.outcome, 'duress');
    assert.deepEqual(again.session.history.messages, []);
    assert.deepEqual(await again.engine.contacts(), []);
  });
}
