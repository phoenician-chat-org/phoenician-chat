import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { readSlotFile } from '../helpers.mjs';
import { fitHistory, RING_FILE, RING_TEND_INTERVAL_MS } from '../../src/session/session.js';
import { ringTended } from '../../src/session/ring.js';
import {
  MODES, modesFor, restart, pair, pubOf, settle, holdTimers, runSaves,
} from './helpers.mjs';
import {
  CHAIN_SPECS, CLASSES, advanceChain, advanceClassChains, messageKeyFor,
} from '../../lib/phoenician-core/js/lib/chain.js';
import { importMessageKey, openMessage, sealMessage } from '../../lib/phoenician-core/js/lib/crypto.js';
import { deriveUnlockVaultKey } from '../../lib/phoenician-core/js/core/security.js';
import { createStore } from '../../lib/phoenician-core/js/lib/store.js';
import { createHostBackend } from '../../lib/phoenician-core/js/lib/backends/host.js';
import { listSlots, createSlot, writeSlot } from '../../lib/phoenician-core/node/slots.js';
import {
  EXPIRY_INTERVAL_MS, GROUP_MESSAGE_LIFETIME, lifetimeFor,
} from '../../src/engine/engine.js';
import { keyLifeEnd } from '../../lib/phoenician-core/js/core/message.js';
import { buildPayload } from '../../lib/phoenician-core/js/lib/envelope.js';
import { COMPACT64 } from '../../lib/phoenician-core/js/lib/wire-text.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const START = Date.UTC(2027, 0, 1);

const texts = (lines) => lines.filter((l) => !l.r).map((l) => [l.kind, l.text]);
const stored = (user) => user.session.history.messages;
const pubOfUser = async (user) => pubOf(await user.engine.myAddress());
const seqOf = async (user) => JSON.parse(await readSlotFile(user.dataDir, user.session.slotId)).seq;
async function sealRawPayload(contact, payloadBytes, cls, now, ring) {
  const { chains } = await advanceClassChains(contact.fsSend, Math.floor(now / 1000), ring);
  const keyBytes = await messageKeyFor(chains[cls], chains[cls].epoch, CHAIN_SPECS[cls], ring);
  return sealMessage(await importMessageKey(keyBytes, 'encrypt'), payloadBytes);
}

const readRingText =(dataDir) => fs.readFile(path.join(dataDir, RING_FILE), 'utf8');

async function contactsOnDisk(user) {
  const { dataDir, pin } = user;
  const { slotId } = user.session;
  const { vaultKey } = await deriveUnlockVaultKey(pin, JSON.parse(await readSlotFile(dataDir, slotId)).security);
  const store = createStore();
  store.setBackend(createHostBackend({
    listSlots: () => listSlots(dataDir), createSlot: (doc) => createSlot(dataDir, doc), writeSlot: (id, doc) => writeSlot(dataDir, id, doc),
  }, { slotId }));
  store.setVaultKey(vaultKey);
  return store.getContacts();
}

async function opens(keyBytes, wire) {
  if (!keyBytes) return false;
  try {
    await openMessage(await importMessageKey(keyBytes, 'decrypt'), wire);
    return true;
  } catch {
    return false;
  }
}

async function keysFrom(state, spec, ring) {
  const keys = [];
  const heldSlots = Buffer.from(state.held, 'base64').length / 32;
  for (let slot = state.first; slot < state.first + heldSlots; slot += 1) keys.push(await messageKeyFor(state, slot, spec, ring));
  const chainKeyOnly = {
    ...state, ringId: 'none', held: '', first: state.epoch + spec.leadSlots,
  };
  const walked = await advanceChain(chainKeyOnly, state.epoch + spec.graceSlots, spec, null);
  for (let slot = walked.first; slot < walked.epoch + spec.leadSlots; slot += 1) keys.push(await messageKeyFor(walked, slot, spec, null));
  return keys;
}

async function opensUnderDisk(user, wire) {
  const ring = JSON.parse(await readRingText(user.dataDir));
  for (const contact of await contactsOnDisk(user)) {
    for (const chains of [contact.fsReceive, contact.fsSend]) {
      for (const cls of CLASSES) {
        for (const key of await keysFrom(chains[cls], CHAIN_SPECS[cls], ring)) if (await opens(key, wire)) return true;
      }
    }
  }
  return false;
}

async function timedPair(t, makeNet) {
  const net = makeNet();
  const clock = { t: START };
  const now = () => clock.t;
  const users = await pair(t, net, 'request', { now });
  const reopen = (user) => restart(t, net, user, user.pin, { now });
  return {
    net, clock, now, reopen, ...users,
  };
}

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: a message carries the sender's keep time as its lifetime, and the group lifetime is a day`, async (t) => {
    const {
      alice, bob, aId, bId, run, clock,
    } = await timedPair(t, makeNet);
    assert.equal(GROUP_MESSAGE_LIFETIME, 86400);
    for (const [retention, lifetime] of [['1h', 3600], ['1d', 86400], ['1w', 604800], ['forever', 0], ['off', 3600]]) {
      assert.equal(lifetimeFor(retention), lifetime);
      await bob.engine.setRetention(bId, 'forever');
      await alice.engine.setRetention(aId, retention);
      await alice.engine.send(aId, `kept ${retention}`);
      await run();
      const line = (await bob.engine.history(bId)).at(-1);
      assert.equal(line.text, `kept ${retention}`);
      assert.equal(line.expiresAt, lifetime ? clock.t + lifetime * 1000 : null, retention);
    }
  });

  test(`${mode}: receiver forever, sender 1 day: the entry is there at 23 hours and gone at 24`, async (t) => {
    const {
      alice, bob, aId, bId, run, clock, reopen,
    } = await timedPair(t, makeNet);
    await alice.engine.setRetention(aId, 'forever');
    await bob.engine.send(bId, 'a day at most');
    await run();
    const [line] = await alice.engine.history(aId);
    assert.equal(line.expiresAt, START + DAY);

    clock.t = START + 23 * HOUR;
    const atTwentyThree = await reopen(alice);
    assert.ok(stored(atTwentyThree).length === 1 && stored(atTwentyThree).every((m) => typeof m.w === 'string' && m.x === START + DAY));
    assert.deepEqual(texts(await atTwentyThree.engine.history(aId)), [['in', 'a day at most']]);
    clock.t = START + 24 * HOUR;
    const later = await reopen(atTwentyThree);
    assert.deepEqual(await later.engine.history(aId), []);
  });

  test(`${mode}: receiver 1 hour, sender 1 week: the entry is gone at 1 hour`, async (t) => {
    const {
      alice, bob, aId, bId, run, clock, reopen,
    } = await timedPair(t, makeNet);
    await alice.engine.setRetention(aId, '1h');
    await bob.engine.setRetention(bId, '1w');
    await bob.engine.send(bId, 'kept a week by me');
    await run();
    assert.equal((await alice.engine.history(aId))[0].expiresAt, START + HOUR);
    assert.equal((await bob.engine.history(bId))[0].expiresAt, START + 7 * DAY);
    clock.t = START + 59 * MINUTE;
    const nearly = await reopen(alice);
    assert.equal((await nearly.engine.history(aId)).length, 1);
    clock.t = START + HOUR;
    assert.deepEqual(await (await reopen(nearly)).engine.history(aId), []);
  });

  test(`${mode}: keep until cleared on both sides is stored under the history key and reads after 9 days, when the message key is gone`, async (t) => {
    const {
      alice, bob, aId, bId, run, clock, reopen,
    } = await timedPair(t, makeNet);
    await alice.engine.setRetention(aId, 'forever');
    await bob.engine.setRetention(bId, 'forever');
    const sent = await bob.engine.send(bId, 'kept until cleared');
    await run();
    assert.ok(keyLifeEnd(START / 1000, 0) * 1000 < START + 9 * DAY);

    clock.t = START + 9 * DAY;
    const aliceLater = await reopen(alice);
    const bobLater = await reopen(bob);
    for (const user of [aliceLater, bobLater]) {
      const [entry] = stored(user);
      assert.deepEqual(Object.keys(entry.k), ['v', 'data']);
      assert.equal(entry.w, undefined);
      assert.equal(entry.x, undefined);
      assert.ok(!JSON.stringify(entry).includes('kept until cleared'));
    }
    assert.equal(stored(bobLater)[0].t, sent.target);
    const [received] = await aliceLater.engine.history(aId);
    assert.deepEqual([received.kind, received.text, received.expiresAt, received.warnings], ['in', 'kept until cleared', null, []]);
    const [kept] = await bobLater.engine.history(bId);
    assert.deepEqual([kept.kind, kept.text, kept.expiresAt], ['out', 'kept until cleared', null]);
    if (bobLater.engine.transports()[0].capabilities?.reactions ?? kept.target) assert.equal(kept.target, sent.target);
  });

  test(`${mode}: an entry kept as the wire ends with its key: an hour message is gone at the hour without a warning`, async (t) => {
    const {
      alice, bob, aId, bId, run, clock, reopen,
    } = await timedPair(t, makeNet);
    await bob.engine.setRetention(bId, '1h');
    await bob.engine.send(bId, 'an hour');
    await run();
    await alice.engine.setRetention(aId, 'forever');
    assert.equal((await alice.engine.history(aId)).length, 1);
    clock.t = START + 59 * MINUTE;
    const nearly = await reopen(alice);
    assert.equal((await nearly.engine.history(aId)).length, 1);
    clock.t = START + HOUR;
    const later = await reopen(nearly);
    assert.deepEqual(await later.engine.history(aId), []);
    assert.deepEqual(later.events.warning, []);
  });

  test(`${mode}: an expired arrival, a lifetime that does not match its key and an unknown frame type each warn with their code, keep nothing and leave lastClassIn alone`, async (t) => {
    const {
      net, alice, bob, aId, bId, run, clock,
    } = await timedPair(t, makeNet);
    await bob.engine.send(bId, 'first, under the day class');
    await run();
    const before = await alice.session.store.getContact(aId);
    assert.equal(before.lastClassIn, 'd');
    const historyBefore = await alice.engine.history(aId);
    const bobContact = await bob.session.store.getContact(bId);
    const [alicePub, bobPub] = [await pubOfUser(alice), await pubOfUser(bob)];
    const seconds = Math.floor(clock.t / 1000);
    const textOf = (wire) => COMPACT64.encode(wire);
    const sealRaw = (payload, cls) => sealRawPayload(bobContact, payload, cls, clock.t, bob.session.ring.get());

    const expired = textOf(await sealRaw(buildPayload('sent two hours ago', seconds - 2 * 3600, undefined, { lifetime: 3600 }), 'h'));
    const mismatched = textOf(await sealRaw(buildPayload('a day under the hour key', seconds, undefined, { lifetime: 86400 }), 'h'));
    const typed = buildPayload('a re-key offer', seconds);
    typed[0] = 1;
    const unsupported = textOf(await sealRaw(typed, 'w'));

    for (const text of [expired, mismatched, unsupported]) net.inject(bobPub, alicePub, text);
    await run();
    assert.deepEqual(alice.events.warning.map((w) => [w.code, w.contactId]), [['EXPIRED', aId], ['LIFETIME_MISMATCH', aId], ['UNSUPPORTED_FRAME', aId]]);
    assert.equal(alice.events.message.length, 1);
    assert.deepEqual(await alice.engine.history(aId), historyBefore);
    const after = await alice.session.store.getContact(aId);
    assert.equal(after.lastClassIn, 'd');
    assert.deepEqual(after.replayCache, before.replayCache);

    await bob.engine.setRetention(bId, '1h');
    await bob.engine.send(bId, 'now under the hour class');
    await run();
    assert.equal((await alice.session.store.getContact(aId)).lastClassIn, 'h');
  });

  test(`${mode}: a reaction expires with the message it points at`, async (t) => {
    const {
      alice, bob, aId, bId, run, clock, reopen,
    } = await timedPair(t, makeNet);
    await alice.engine.setRetention(aId, 'forever');
    await bob.engine.setRetention(bId, '1h');
    const { target } = await bob.engine.send(bId, 'react to this within the hour');
    await run();
    if (!target) return;
    await alice.engine.sendReaction(aId, target, 'heart');
    await run();
    assert.equal((await alice.engine.history(aId)).filter((l) => l.r).length, 1);
    clock.t = START + 30 * MINUTE;
    const midway = await reopen(alice);
    assert.equal(stored(midway).find((m) => m.r).x, START + HOUR);
    clock.t = START + HOUR;
    const later = await reopen(midway);
    assert.deepEqual(await later.engine.history(aId), []);
  });

  test(`${mode}: locked across a deadline, the ring timer alone leaves no key on disk that opens a 1-hour message`, async (t) => {
    const {
      alice: first, bob, aId, bId, clock, reopen, net,
    } = await timedPair(t, makeNet);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const alice = await reopen(first);
    await alice.engine.setRetention(aId, 'forever');
    await bob.engine.setRetention(bId, '1h');
    await bob.engine.send(bId, 'gone within the hour');
    await settle(net, [alice.engine, bob.engine]);
    const [line] = await alice.engine.history(aId);
    assert.equal(line.expiresAt, START + HOUR);
    const bobPub = await pubOfUser(bob);
    const wire = COMPACT64.decode(net.wire.filter((w) => w.kind === 'text' && w.from === bobPub).at(-1).text);
    assert.equal(await opensUnderDisk(alice, wire), true, 'the key on disk opens it before the deadline');

    await alice.engine.stop();
    alice.session.lock();
    clock.t = START + 2 * HOUR;
    const ringBefore = await readRingText(alice.dataDir);
    t.mock.timers.tick(RING_TEND_INTERVAL_MS);
    await ringTended(alice.dataDir);
    assert.notEqual(await readRingText(alice.dataDir), ringBefore, 'the ring timer wrote ring.json');
    assert.equal(await opensUnderDisk(alice, wire), false);
  });
}

for (const [mode, makeNet] of Object.entries(MODES)) {
  test(`${mode}: the periodic pass saves contacts only when a chain moved: 6 writes over an idle hour that starts on a slot boundary`, async (t) => {
    const {
      alice, clock, reopen,
    } = await timedPair(t, makeNet);
    t.mock.timers.enable({ apis: ['setInterval'] });
    const idle = await reopen(alice);
    const before = await seqOf(idle);
    const writes = [];
    for (let pass = 1; pass <= 12; pass += 1) {
      clock.t = START + pass * 5 * MINUTE;
      const seq = await seqOf(idle);
      t.mock.timers.tick(EXPIRY_INTERVAL_MS);
      await idle.engine.idle();
      if ((await seqOf(idle)) !== seq) writes.push(pass * 5);
    }
    assert.deepEqual(writes, [10, 20, 30, 40, 50, 60]);
    assert.equal(await seqOf(idle), before + 6);
    const [contact] = await idle.session.store.getContacts();
    const { h } = contact.fsReceive;
    assert.equal(h.epoch, Math.floor((START + HOUR) / 1000 / 600));
    assert.equal(h.first, h.epoch - CHAIN_SPECS.h.graceSlots);
    assert.equal(Buffer.from(h.held, 'base64').length, (CHAIN_SPECS.h.graceSlots + CHAIN_SPECS.h.leadSlots) * 32);
    assert.equal(h.ringId, idle.session.ring.get().id);
  });

  test(`${mode}: with ring.json deleted, a 1-hour send fails with KEYS_UNAVAILABLE and works 12 hours and one slot later`, async (t) => {
    const {
      alice: first, bob: bobFirst, aId, bId, clock, reopen, net,
    } = await timedPair(t, makeNet);
    await first.engine.setRetention(aId, '1h');
    await first.shutdown();
    await fs.rm(path.join(first.dataDir, RING_FILE));
    const alice = await reopen(first);
    await assert.rejects(alice.engine.send(aId, 'too soon'), (err) => {
      assert.equal(err.code, 'KEYS_UNAVAILABLE');
      assert.match(err.message, /^Can't seal a message for Bob yet\. This device no longer has the keys it had prepared\. Sending works again by \d\d:\d\d, or make a new key to send now\.$/);
      return true;
    });

    clock.t = START + 12 * HOUR + 10 * MINUTE;
    const aliceLater = await reopen(alice);
    const bob = await reopen(bobFirst);
    await aliceLater.engine.send(aId, 'after the lead');
    await settle(net, [aliceLater.engine, bob.engine]);
    assert.deepEqual(texts(await bob.engine.history(bId)).at(-1), ['in', 'after the lead']);
  });

  test(`${mode}: history() shows a kept wire at x - 1 ms and leaves it out at x, with no slot write between`, async (t) => {
    const {
      alice, bob, aId, bId, run, clock,
    } = await timedPair(t, makeNet);
    holdTimers(t);
    await alice.engine.setRetention(aId, 'forever');
    await bob.engine.setRetention(bId, '1h');
    await bob.engine.send(bId, 'an hour on the wire');
    await run();
    await runSaves(t, alice);
    const [entry] = stored(alice);
    clock.t = entry.x - 1;
    assert.deepEqual(texts(await alice.engine.history(aId)), [['in', 'an hour on the wire']]);
    const seq = await seqOf(alice);
    clock.t = entry.x;
    assert.deepEqual(await alice.engine.history(aId), []);
    await alice.engine.idle();
    assert.equal(await seqOf(alice), seq);
    assert.equal(stored(alice).length, 1);
  });
}

test('a stored history with a v4-shaped wire entry (no expiry) and a kept entry without one loads as the kept entry only', () => {
  const k = { v: 1, data: 'AAAA' };
  const v4Wire = { c: 'c', d: 'in', w: 'AAAA', at: 5 };
  const kept = { c: 'c', d: 'out', k, at: 6, t: 'LPJNul-wow4m6Dsqxbning', s: 'sent' };
  assert.deepEqual(fitHistory({ v: 1, messages: [v4Wire, kept] }).messages, [kept]);
  const wire = { ...v4Wire, x: 99 };
  const reaction = { c: 'c', d: 'in', r: { target: 'LPJNul-wow4m6Dsqxbning', gesture: 'heart' }, at: 7 };
  assert.deepEqual(fitHistory({ v: 1, messages: [wire, { ...kept, x: 50 }, reaction, { ...reaction, x: 9 }] }).messages, [
    wire, { ...kept, x: 50 }, reaction, { ...reaction, x: 9 },
  ]);
  for (const bad of [
    { ...wire, k }, { ...kept, w: 'AAAA' }, { ...kept, r: reaction.r }, { ...wire, x: Infinity }, { ...wire, x: '99' },
    { ...kept, k: { v: 2, data: 'AAAA' } }, { ...kept, k: { v: 1 } }, { ...kept, k: 'AAAA' }, { ...kept, x: NaN }, { c: 'c', d: 'in', at: 1 },
  ]) {
    assert.deepEqual(fitHistory({ v: 1, messages: [bad] }).messages, [], JSON.stringify(bad));
  }
  assert.equal(fitHistory({ v: 1, messages: [{ ...kept, t: 'x'.repeat(500) }] }).messages[0].t, undefined);
  assert.equal(fitHistory({ v: 1, messages: [{ ...wire, t: 'LPJNul-wow4m6Dsqxbning' }] }).messages[0].t, undefined);
});
