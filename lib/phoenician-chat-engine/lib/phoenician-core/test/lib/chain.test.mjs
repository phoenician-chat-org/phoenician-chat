import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  FS_EPOCH_SECONDS, FS_GRACE_EPOCHS, FS_ORIGIN_EPOCH, epochAt, seedChain, advanceChain, messageKeyFor,
  CHAIN_SPECS, CLASSES, MAX_TRIAL_DECRYPTS, slotAt, keyDeletionTime, seedClassChains, advanceClassChains, trialOrder,
  rebindClassChains, chainsStranded, seedReceiveChains, HELD_SEALED, HELD_LEGACY, HELD_ENTRY_BYTES, heldTableSlots,
  seedSealedClassChains, advanceSealedClassChains, convertLegacyClassChains, rebindSealedClassChains,
  seedSealedReceiveChains, sealedMessageKey, expireSealedChain, isSealedChain, HELD_DEAD, MESSAGE_KEY_DEAD,
} from '../../js/lib/chain.js';
import { DEADLINE_KEY } from '../../js/lib/deadline.js';
import { fakeDeadlineKeys } from '../helpers/deadlineKeys.mjs';
import { createRing, tendRing, ringMask } from '../../js/lib/ring.js';
import { toHex, fromHex, toBase64, fromBase64, equalBytes } from '../../js/lib/bytes.js';

const ROOT = Uint8Array.from({ length: 32 }, (_, i) => i);
const ORIGIN_MESSAGE_KEY = '095b0f151f43e8ef9d5aec1d27c110660326543d2b70ff15cc1e21e4e4949d26';
const NEXT_MESSAGE_KEY = 'f81ea5d0681914cdd89411c44bf40633864d7e757fe6d91d37550412bad1230c';

const toHexKey = key => (key === null ? null : toHex(key));

function heldRange(state) {
  return { first: state.first, end: state.first + fromBase64(state.held).length / 32 };
}

function storedKeys(state) {
  const held = fromBase64(state.held);
  return Array.from({ length: held.length / 32 }, (_, i) => held.slice(i * 32, (i + 1) * 32));
}

function holdsBytes(state, key) {
  return storedKeys(state).some(stored => equalBytes(stored, key));
}

function pastCount(state) {
  return state.epoch - state.first;
}

async function hkdfTest(ikm, label) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  const info = new TextEncoder().encode(label);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info }, key, 256));
}

const classRootOf = cls => hkdfTest(ROOT, 'phoenician/v5/class/' + cls);

async function rawKey(root, slot, spec) {
  return messageKeyFor(await seedChain(root, slot, spec), slot, spec);
}

async function rawKeysBetween(root, from, to, spec) {
  const keys = new Map();
  let state = await seedChain(root, from, spec);
  for (let slot = from; slot < to; slot++) {
    if (slot >= heldRange(state).end) state = await advanceChain(state, slot, spec);
    keys.set(slot, await messageKeyFor(state, slot, spec));
  }
  return keys;
}

async function unmaskWith(state, slot, spec, ring) {
  const { first, end } = heldRange(state);
  if (slot < first || slot >= end) return null;
  const mask = await ringMask(ring, spec.cls, slot, fromBase64(state.nonce));
  if (!mask) return null;
  return storedKeys(state)[slot - first].map((byte, i) => byte ^ mask[i]);
}

function ringAt(seconds, ring = createRing()) {
  return tendRing(ring, seconds).ring;
}

test('constants: one-day epochs, seven-day grace, origin is 2026-11-18 UTC', () => {
  assert.equal(FS_EPOCH_SECONDS, 86400);
  assert.equal(FS_GRACE_EPOCHS, 7);
  assert.equal(FS_ORIGIN_EPOCH, Date.UTC(2026, 10, 18) / 86400000);
});

test('epochAt floors UTC seconds to days', () => {
  const start = FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS;
  assert.equal(epochAt(start), FS_ORIGIN_EPOCH);
  assert.equal(epochAt(start - 1), FS_ORIGIN_EPOCH - 1);
  assert.equal(epochAt(start + FS_EPOCH_SECONDS - 0.5), FS_ORIGIN_EPOCH);
  assert.equal(epochAt(start + FS_EPOCH_SECONDS), FS_ORIGIN_EPOCH + 1);
  assert.throws(() => epochAt(NaN), RangeError);
});

test('fixed vectors for the origin epoch and the next one', async () => {
  const origin = await seedChain(ROOT, FS_ORIGIN_EPOCH);
  assert.deepEqual(Object.keys(origin), ['epoch', 'chainKey', 'first', 'held', 'nonce', 'ringId']);
  assert.equal(origin.epoch, FS_ORIGIN_EPOCH);
  assert.deepEqual(heldRange(origin), { first: FS_ORIGIN_EPOCH, end: FS_ORIGIN_EPOCH + CHAIN_SPECS.w.leadSlots });
  assert.equal(fromBase64(origin.nonce).length, 16);
  assert.equal(origin.ringId, null);
  assert.equal(toHexKey(await messageKeyFor(origin, FS_ORIGIN_EPOCH)), ORIGIN_MESSAGE_KEY);
  assert.equal(toHexKey(await messageKeyFor(origin, FS_ORIGIN_EPOCH + 1)), NEXT_MESSAGE_KEY);

  const next = await seedChain(ROOT, FS_ORIGIN_EPOCH + 1);
  assert.equal(next.first, FS_ORIGIN_EPOCH + 1);
  assert.equal(toHexKey(await messageKeyFor(next, FS_ORIGIN_EPOCH + 1)), NEXT_MESSAGE_KEY);
  assert.equal(await messageKeyFor(next, FS_ORIGIN_EPOCH), null);

  const advanced = await advanceChain(origin, FS_ORIGIN_EPOCH + 1);
  assert.equal(advanced.chainKey, next.chainKey);
  assert.equal(toHexKey(await messageKeyFor(advanced, FS_ORIGIN_EPOCH)), ORIGIN_MESSAGE_KEY);
});

test('seedChain refuses a wrong-size root and an epoch before the origin', async () => {
  await assert.rejects(seedChain(new Uint8Array(31), FS_ORIGIN_EPOCH), TypeError);
  await assert.rejects(seedChain(ROOT, FS_ORIGIN_EPOCH - 1), RangeError);
  await assert.rejects(seedChain(ROOT, FS_ORIGIN_EPOCH + 0.5), RangeError);
});

test('advancing twice equals one jump', async () => {
  const seeded = await seedChain(ROOT, FS_ORIGIN_EPOCH + 2);
  for (const [middle, end] of [[3, 5], [4, 20], [1, 9], [10, 11]]) {
    const stepped = await advanceChain(await advanceChain(seeded, seeded.epoch + middle), seeded.epoch + end);
    const jumped = await advanceChain(seeded, seeded.epoch + end);
    assert.deepEqual(stepped, jumped);
  }
});

test('advanceChain to the same or an earlier epoch returns the state unchanged', async () => {
  const state = await advanceChain(await seedChain(ROOT, FS_ORIGIN_EPOCH), FS_ORIGIN_EPOCH + 3);
  assert.equal(await advanceChain(state, state.epoch), state);
  assert.equal(await advanceChain(state, state.epoch - 2), state);
  await assert.rejects(advanceChain(state, NaN), RangeError);
});

test('the state never contains an earlier chain key', async () => {
  const seeded = await seedChain(ROOT, FS_ORIGIN_EPOCH);
  const earlierChainKeys = [seeded.chainKey];
  let state = seeded;
  for (let step = 0; step < 12; step++) {
    state = await advanceChain(state, state.epoch + 1);
    const serialised = JSON.stringify(state);
    for (const earlier of earlierChainKeys) assert.ok(!serialised.includes(earlier), `epoch ${state.epoch} still holds an earlier chain key`);
    earlierChainKeys.push(state.chainKey);
  }
  const jumped = JSON.stringify(await advanceChain(seeded, FS_ORIGIN_EPOCH + 12));
  for (const earlier of earlierChainKeys.slice(0, -1)) assert.ok(!jumped.includes(earlier));
});

test('a seeded state holds no key for any epoch before its own, with and without a ring', async () => {
  const start = FS_ORIGIN_EPOCH + 5;
  const origin = await advanceChain(await seedChain(ROOT, FS_ORIGIN_EPOCH), start - 1);
  const earlierKeys = await rawKeysBetween(ROOT, FS_ORIGIN_EPOCH, start, CHAIN_SPECS.w);
  const ring = ringAt(start * FS_EPOCH_SECONDS);
  for (const state of [await seedChain(ROOT, start), await seedChain(ROOT, start, CHAIN_SPECS.w, ring)]) {
    assert.equal(state.first, start);
    assert.ok(!JSON.stringify(state).includes(origin.chainKey));
    for (const [slot, key] of earlierKeys) {
      assert.ok(!holdsBytes(state, key), `slot ${slot}`);
      assert.equal(await messageKeyFor(state, slot, CHAIN_SPECS.w, state.ringId ? ring : null), null);
    }
  }
});

test('readable epochs are now-7 to now+1', async () => {
  const seeded = await seedChain(ROOT, FS_ORIGIN_EPOCH);
  const now = FS_ORIGIN_EPOCH + 20;
  const state = await advanceChain(seeded, now);
  assert.equal(pastCount(state), FS_GRACE_EPOCHS);
  assert.equal(await messageKeyFor(state, now - 8), null);
  assert.equal(await messageKeyFor(state, now + 2), null);
  for (let epoch = now - 7; epoch <= now + 1; epoch++) {
    const expected = await messageKeyFor(await advanceChain(seeded, epoch), epoch);
    assert.equal(toHexKey(await messageKeyFor(state, epoch)), toHex(expected), `epoch ${epoch}`);
  }
  assert.equal(await messageKeyFor(state, now + 0.5), null);
});

test('reading a held key does not change the state', async () => {
  const state = await advanceChain(await seedChain(ROOT, FS_ORIGIN_EPOCH), FS_ORIGIN_EPOCH + 2);
  const before = JSON.stringify(state);
  await messageKeyFor(state, state.epoch + 1);
  assert.equal(JSON.stringify(state), before);
});

test('clock skew at the rollover second: both sides still share a key', async () => {
  const rollover = (FS_ORIGIN_EPOCH + 3) * FS_EPOCH_SECONDS;
  const seeded = await seedChain(ROOT, FS_ORIGIN_EPOCH);
  for (const [senderSeconds, receiverSeconds] of [[rollover, rollover - 1], [rollover - 1, rollover], [rollover + 120, rollover - 180], [rollover - 180, rollover + 120]]) {
    const sender = await advanceChain(seeded, epochAt(senderSeconds));
    const receiver = await advanceChain(seeded, epochAt(receiverSeconds));
    const sendEpoch = epochAt(senderSeconds);
    const sent = await messageKeyFor(sender, sendEpoch);
    const received = await messageKeyFor(receiver, sendEpoch);
    assert.ok(received, `sender ${senderSeconds} receiver ${receiverSeconds}`);
    assert.equal(toHex(received), toHex(sent));
  }
});

const ORIGIN_SECONDS = FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS;
const CLASS_VECTORS = {
  h: {
    messageKey: 'a5c1b8fabd69b2b1fb9db5239e33828fbc914f624debf14754c25bc5eae4a226',
    nextMessageKey: '4bcabd2739afe64d2538608d678da015c0644eee9ea5cebcfd88e2b80fb643b7',
    lastSlotMessageKey: '59f59ef453bb0a1d9584874dc63f4f61b58d7442d193319dd67972f372943a44',
    secondDayMessageKey: '0948ab04656524a0ed8d8703aa39ae2cb3a92010e9b0de65286790a00c97edfb',
  },
  d: {
    messageKey: 'a72ad462b480d9bc96a8da0d722fca0a498cf6077af54c3e2580b2d64d5ef7a0',
    nextMessageKey: '701a0f8e5bfb03d2a82cd45eea4449e4a0646a61ee142a476b71f8854199a816',
    lastSlotMessageKey: '959dd49de946002e8e9869f6c67d6e0f75f45cc58f04c28c41e198a97051d8cb',
    secondDayMessageKey: 'cb1e6887ad97e6704187124df053f135b70244f4aa91b7cdcd083e1e0061922d',
  },
  w: {
    messageKey: '977c64738a352195c44120894b6bdaa30dfcacfd9aa569e633d2b35cbf4388a0',
    nextMessageKey: '74e631ef064be278a12f58e2191d0edf471c3ebd982d74b9801ab3b91e6ea8ad',
  },
};

test('class specs: slots of 10 minutes, 1 hour and 1 day; leads of 12 hours, 6 hours and 2 days; the trial bound is their sum', () => {
  assert.deepEqual(CLASSES, ['h', 'd', 'w']);
  assert.deepEqual(CHAIN_SPECS, {
    h: { cls: 'h', slotSeconds: 600, graceSlots: 6, aheadSlots: 2, leadSlots: 72, periodSlots: 144 },
    d: { cls: 'd', slotSeconds: 3600, graceSlots: 24, aheadSlots: 1, leadSlots: 6, periodSlots: 24 },
    w: { cls: 'w', slotSeconds: 86400, graceSlots: 7, aheadSlots: 1, leadSlots: 2 },
  });
  assert.ok(Object.isFrozen(CHAIN_SPECS) && CLASSES.every(cls => Object.isFrozen(CHAIN_SPECS[cls])));
  assert.deepEqual(CLASSES.map(cls => CHAIN_SPECS[cls].graceSlots * CHAIN_SPECS[cls].slotSeconds), [3600, 86400, 604800]);
  assert.deepEqual(CLASSES.map(cls => CHAIN_SPECS[cls].leadSlots * CHAIN_SPECS[cls].slotSeconds), [43200, 21600, 172800]);
  assert.deepEqual(CLASSES.map(cls => CHAIN_SPECS[cls].graceSlots + CHAIN_SPECS[cls].leadSlots), [78, 30, 9]);
  for (const cls of CLASSES) assert.ok(CHAIN_SPECS[cls].aheadSlots < CHAIN_SPECS[cls].leadSlots, cls);
  for (const cls of ['h', 'd']) assert.equal(CHAIN_SPECS[cls].periodSlots * CHAIN_SPECS[cls].slotSeconds, FS_EPOCH_SECONDS);
  assert.equal(CHAIN_SPECS.w.periodSlots, undefined);
  assert.equal(MAX_TRIAL_DECRYPTS, 44);
  assert.equal(CLASSES.reduce((sum, cls) => sum + CHAIN_SPECS[cls].graceSlots + 1 + CHAIN_SPECS[cls].aheadSlots, 0), MAX_TRIAL_DECRYPTS);
});

test('slotAt floors seconds to the class slot and defaults to the w class', () => {
  assert.equal(slotAt(ORIGIN_SECONDS), FS_ORIGIN_EPOCH);
  assert.equal(slotAt(ORIGIN_SECONDS, CHAIN_SPECS.d), FS_ORIGIN_EPOCH * 24);
  assert.equal(slotAt(ORIGIN_SECONDS + 599, CHAIN_SPECS.h), FS_ORIGIN_EPOCH * 144);
  assert.equal(slotAt(ORIGIN_SECONDS + 600, CHAIN_SPECS.h), FS_ORIGIN_EPOCH * 144 + 1);
  assert.throws(() => slotAt(Infinity, CHAIN_SPECS.h), RangeError);
});

test('fixed vectors per class at the origin', async () => {
  const chains = await seedClassChains(ROOT, ORIGIN_SECONDS);
  assert.deepEqual(Object.keys(chains), CLASSES);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const vector = CLASS_VECTORS[cls];
    const slot = slotAt(ORIGIN_SECONDS, spec);
    assert.equal(chains[cls].epoch, slot, cls);
    assert.deepEqual(heldRange(chains[cls]), { first: slot, end: slot + spec.leadSlots }, cls);
    assert.equal('periodKey' in chains[cls], Boolean(spec.periodSlots), cls);
    assert.equal(toHexKey(await messageKeyFor(chains[cls], slot, spec)), vector.messageKey, cls);
    assert.equal(toHexKey(await messageKeyFor(chains[cls], slot + 1, spec)), vector.nextMessageKey, cls);
  }
});

test('fixed vectors across the first day boundary of the h and d classes', async () => {
  for (const cls of ['h', 'd']) {
    const spec = CHAIN_SPECS[cls];
    const vector = CLASS_VECTORS[cls];
    const lastSlot = slotAt(ORIGIN_SECONDS, spec) + spec.periodSlots - 1;
    const atOrigin = (await seedClassChains(ROOT, ORIGIN_SECONDS))[cls];
    const atLastSlot = await advanceChain(atOrigin, lastSlot, spec);
    assert.equal(toHexKey(await messageKeyFor(atLastSlot, lastSlot, spec)), vector.lastSlotMessageKey, cls);
    assert.equal(toHexKey(await messageKeyFor(atLastSlot, lastSlot + 1, spec)), vector.secondDayMessageKey, cls);
    const secondDay = (await seedClassChains(ROOT, ORIGIN_SECONDS + FS_EPOCH_SECONDS))[cls];
    assert.equal(toHexKey(await messageKeyFor(secondDay, lastSlot + 1, spec)), vector.secondDayMessageKey, cls);
    const advanced = await advanceChain(atLastSlot, lastSlot + 1, spec);
    assert.equal(advanced.chainKey, secondDay.chainKey, cls);
    assert.equal(advanced.periodKey, secondDay.periodKey, cls);
    assert.equal(toHexKey(await messageKeyFor(advanced, lastSlot, spec)), vector.lastSlotMessageKey, cls);
  }
  const twoBefore = await advanceChain((await seedClassChains(ROOT, ORIGIN_SECONDS)).h, slotAt(ORIGIN_SECONDS, CHAIN_SPECS.h) + 142, CHAIN_SPECS.h);
  assert.equal(toHexKey(await messageKeyFor(twoBefore, twoBefore.epoch + 2, CHAIN_SPECS.h)), CLASS_VECTORS.h.secondDayMessageKey);
});

test('advancing a class in steps equals one jump and a fresh seed, across day boundaries and long gaps', async () => {
  const start = ORIGIN_SECONDS + 20 * 3600;
  const seeded = await seedClassChains(ROOT, start);
  for (const [middle, end] of [[3600, 5 * 3600], [4 * 3600 - 1, 4 * 3600], [86400, 86400 + 1800], [40 * 3600, 400 * 86400 + 600], [599, 3 * 86400]]) {
    const stepped = (await advanceClassChains((await advanceClassChains(seeded, start + middle)).chains, start + end)).chains;
    const jumped = (await advanceClassChains(seeded, start + end)).chains;
    assert.deepEqual(stepped, jumped, `${middle} then ${end}`);
    const fresh = await seedClassChains(ROOT, start + end);
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      assert.equal(jumped[cls].chainKey, fresh[cls].chainKey, cls);
      assert.equal(jumped[cls].periodKey, fresh[cls].periodKey, cls);
      const slotsPassed = jumped[cls].epoch - seeded[cls].epoch;
      assert.equal(pastCount(jumped[cls]), Math.min(slotsPassed, spec.graceSlots), cls);
      const { first, end: heldEnd } = heldRange(jumped[cls]);
      assert.equal(heldEnd, jumped[cls].epoch + spec.leadSlots, cls);
      for (const [slot, key] of await rawKeysBetween(await classRootOf(cls), first, heldEnd, spec)) {
        assert.equal(toHexKey(await messageKeyFor(jumped[cls], slot, spec)), toHex(key), `${cls} slot ${slot}`);
      }
    }
  }
});

test('a class state never contains an earlier chain key or an earlier period key', async () => {
  for (const cls of ['h', 'd']) {
    const spec = CHAIN_SPECS[cls];
    let state = (await seedClassChains(ROOT, ORIGIN_SECONDS + FS_EPOCH_SECONDS - 3 * spec.slotSeconds))[cls];
    const earlier = new Set();
    let periodChanges = 0;
    for (let step = 0; step < spec.periodSlots + 6; step++) {
      const previous = state;
      state = await advanceChain(state, state.epoch + 1, spec);
      earlier.add(previous.chainKey);
      if (state.periodKey !== previous.periodKey) {
        earlier.add(previous.periodKey);
        periodChanges++;
      }
      const serialised = JSON.stringify(state);
      for (const key of earlier) assert.ok(!serialised.includes(key), `${cls} slot ${state.epoch} still holds an earlier key`);
    }
    assert.ok(periodChanges >= 1, cls);
    assert.equal(earlier.size, spec.periodSlots + 6 + periodChanges, cls);
  }
});

test('seeding five years after the origin walks days, not every slot', async () => {
  const days = 5 * 365;
  const now = ORIGIN_SECONDS + days * FS_EPOCH_SECONDS + 13 * 3600 + 1234;
  const realDeriveBits = crypto.subtle.deriveBits;
  let derivations = 0;
  crypto.subtle.deriveBits = function (...args) { derivations++; return realDeriveBits.apply(this, args); };
  let chains;
  try {
    chains = await seedClassChains(ROOT, now);
  } finally {
    crypto.subtle.deriveBits = realDeriveBits;
  }
  const leadDerivations = CLASSES.reduce((sum, cls) => sum + 2 * CHAIN_SPECS[cls].leadSlots + 1, 0);
  assert.ok(derivations <= 3 * (days + 4) + 144 + 24 + leadDerivations, `${derivations} derivations`);
  for (const cls of CLASSES) assert.equal(chains[cls].epoch, slotAt(now, CHAIN_SPECS[cls]), cls);
});

test('class roots differ for the same root, and from the root used directly', async () => {
  const chains = await seedClassChains(ROOT, ORIGIN_SECONDS);
  const direct = await seedChain(ROOT, FS_ORIGIN_EPOCH);
  assert.equal(new Set([direct.chainKey, ...CLASSES.map(cls => chains[cls].chainKey)]).size, 4);
});

test('seedClassChains seeds each class at its own slot for the time given', async () => {
  const now = ORIGIN_SECONDS + 3 * 3600 + 25 * 60;
  const chains = await seedClassChains(ROOT, now);
  assert.equal(chains.h.epoch, FS_ORIGIN_EPOCH * 144 + 20);
  assert.equal(chains.d.epoch, FS_ORIGIN_EPOCH * 24 + 3);
  assert.equal(chains.w.epoch, FS_ORIGIN_EPOCH);
  const stepped = (await advanceClassChains(await seedClassChains(ROOT, ORIGIN_SECONDS), now)).chains;
  for (const cls of CLASSES) assert.equal(stepped[cls].chainKey, chains[cls].chainKey, cls);
  await assert.rejects(seedClassChains(new Uint8Array(31), now), TypeError);
  await assert.rejects(seedClassChains(ROOT, ORIGIN_SECONDS - 1), RangeError);
});

test('a slot key leaves the serialised state at its deletion time, not a second before, in every class', async () => {
  const seeded = await seedClassChains(ROOT, ORIGIN_SECONDS);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const slot = seeded[cls].epoch + 3;
    const deletion = keyDeletionTime(slot, spec);
    assert.equal(deletion, (slot + 1) * spec.slotSeconds + spec.graceSlots * spec.slotSeconds);
    const key = await rawKey(await classRootOf(cls), slot, spec);
    const before = (await advanceClassChains(seeded, deletion - 1)).chains[cls];
    const after = (await advanceClassChains(seeded, deletion)).chains[cls];
    assert.ok(holdsBytes(before, key), `${cls}: held one second before`);
    assert.equal(toHex(await messageKeyFor(before, slot, spec)), toHex(key));
    assert.ok(!holdsBytes(after, key), `${cls}: gone at the deletion time`);
    assert.equal(await messageKeyFor(after, slot, spec), null);
    assert.equal(pastCount(before), spec.graceSlots);
    assert.equal(pastCount(after), spec.graceSlots);
  }
});

test('ahead slots are 2, 1 and 1 and held, read without changing the state; nothing past the lead', async () => {
  const chains = await seedClassChains(ROOT, ORIGIN_SECONDS + 86400);
  for (const [cls, aheadSlots] of [['h', 2], ['d', 1], ['w', 1]]) {
    const spec = CHAIN_SPECS[cls];
    const state = chains[cls];
    const before = JSON.stringify(state);
    for (let ahead = 1; ahead <= aheadSlots; ahead++) {
      const expected = await messageKeyFor(await advanceChain(state, state.epoch + ahead, spec), state.epoch + ahead, spec);
      assert.equal(toHexKey(await messageKeyFor(state, state.epoch + ahead, spec)), toHex(expected), `${cls} +${ahead}`);
    }
    assert.equal(await messageKeyFor(state, state.epoch + spec.leadSlots, spec), null, cls);
    assert.equal(JSON.stringify(state), before);
  }
});

test('advanceClassChains reports moved once per slot change and not on a repeat', async () => {
  const seeded = await seedClassChains(ROOT, ORIGIN_SECONDS);
  const same = await advanceClassChains(seeded, ORIGIN_SECONDS + 599);
  assert.equal(same.moved, false);
  assert.equal(same.chains, seeded);
  const first = await advanceClassChains(seeded, ORIGIN_SECONDS + 600);
  assert.equal(first.moved, true);
  assert.equal(first.chains.h.epoch, seeded.h.epoch + 1);
  assert.equal(first.chains.d, seeded.d);
  assert.equal(first.chains.w, seeded.w);
  const repeat = await advanceClassChains(first.chains, ORIGIN_SECONDS + 600);
  assert.equal(repeat.moved, false);
  assert.equal(repeat.chains, first.chains);
  assert.equal((await advanceClassChains(first.chains, ORIGIN_SECONDS)).moved, false);
});

test('trialOrder: the last class first, farthest ahead slot first, 44 keys once every class has a full grace window', async () => {
  const seeded = await seedClassChains(ROOT, ORIGIN_SECONDS);
  assert.deepEqual(trialOrder(seeded).map(entry => entry.class), ['d', 'd', 'h', 'h', 'h', 'w', 'w']);
  const now = ORIGIN_SECONDS + CHAIN_SPECS.w.graceSlots * CHAIN_SPECS.w.slotSeconds;
  const { chains } = await advanceClassChains(seeded, now);
  for (const [lastClass, classes] of [['d', 'dhw'], ['h', 'hdw'], ['w', 'wdh']]) {
    const order = trialOrder(chains, lastClass);
    assert.equal(order.length, MAX_TRIAL_DECRYPTS);
    assert.deepEqual(order[0], { class: lastClass, slot: chains[lastClass].epoch + CHAIN_SPECS[lastClass].aheadSlots });
    assert.equal([...new Set(order.map(entry => entry.class))].join(''), classes);
    for (const cls of CLASSES) {
      const slots = order.filter(entry => entry.class === cls).map(entry => entry.slot);
      const { graceSlots, aheadSlots } = CHAIN_SPECS[cls];
      assert.deepEqual(slots, Array.from({ length: graceSlots + 1 + aheadSlots }, (_, i) => chains[cls].epoch + aheadSlots - i), cls);
    }
    for (const { class: cls, slot } of order) assert.ok(await messageKeyFor(chains[cls], slot, CHAIN_SPECS[cls]), `${cls} ${slot}`);
  }
  assert.deepEqual(trialOrder(chains), trialOrder(chains, 'd'));
  assert.throws(() => trialOrder(chains, 'x'), RangeError);
});

test('trialOrder never lists more than MAX_TRIAL_DECRYPTS, whatever the state', async () => {
  const ring = ringAt(ORIGIN_SECONDS + 10 * 86400);
  let chains = await seedClassChains(ROOT, ORIGIN_SECONDS + 3 * 3600);
  for (const seconds of [ORIGIN_SECONDS + 5 * 3600, ORIGIN_SECONDS + 2 * 86400, ORIGIN_SECONDS + 10 * 86400]) {
    chains = (await advanceClassChains(chains, seconds, seconds === ORIGIN_SECONDS + 10 * 86400 ? ring : null)).chains;
    for (const cls of CLASSES) assert.ok(trialOrder(chains, cls).length <= MAX_TRIAL_DECRYPTS);
  }
});

test('a 1-hour message sealed in the last second of a 10-minute slot opens with the receiver 15 minutes ahead or behind', async () => {
  const spec = CHAIN_SPECS.h;
  const seeded = await seedClassChains(ROOT, ORIGIN_SECONDS);
  const sentAt = ORIGIN_SECONDS + 5 * spec.slotSeconds - 1;
  const sendSlot = slotAt(sentAt, spec);
  const sender = (await advanceClassChains(seeded, sentAt)).chains;
  const sent = await messageKeyFor(sender.h, sendSlot, spec);
  for (const skew of [900, -900]) {
    const receiver = (await advanceClassChains(seeded, sentAt + skew)).chains;
    assert.ok(trialOrder(receiver, 'h').some(entry => entry.class === 'h' && entry.slot === sendSlot), `skew ${skew}`);
    assert.equal(toHexKey(await messageKeyFor(receiver.h, sendSlot, spec)), toHex(sent), `skew ${skew}`);
  }
});

test('two devices seeded at different times hold equal keys for equal slots, with and without rings', async () => {
  const early = ORIGIN_SECONDS + 2 * 86400 + 5 * 3600;
  const late = early + 3 * 3600 + 1234;
  for (const withRings of [false, true]) {
    const ringEarly = withRings ? ringAt(early) : null;
    const ringA = withRings ? ringAt(late, ringEarly) : null;
    const ringB = withRings ? ringAt(late) : null;
    const fixedA = (await advanceClassChains(await seedClassChains(ROOT, early, ringEarly), late, ringA)).chains;
    const b = await seedClassChains(ROOT, late, ringB);
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      assert.notEqual(fixedA[cls].nonce, b[cls].nonce);
      const { first, end } = heldRange(b[cls]);
      for (let slot = first; slot < end; slot++) {
        const fromA = await messageKeyFor(fixedA[cls], slot, spec, ringA);
        const fromB = await messageKeyFor(b[cls], slot, spec, ringB);
        assert.ok(fromA && fromB, `${withRings} ${cls} ${slot}`);
        assert.equal(toHex(fromA), toHex(fromB), `${withRings} ${cls} ${slot}`);
      }
    }
  }
});

test('after advancing at t, the state and a ring tended at t give no key whose deletion time has passed', async () => {
  const seededAt = ORIGIN_SECONDS + 9 * 86400 + 7 * 3600;
  const t = seededAt + 36 * 3600 + 900;
  for (const withRing of [false, true]) {
    const seedRing = withRing ? ringAt(seededAt) : null;
    const ring = withRing ? ringAt(t, seedRing) : null;
    const { chains } = await advanceClassChains(await seedClassChains(ROOT, seededAt, seedRing), t, ring);
    const serialised = JSON.stringify(chains);
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      const state = JSON.parse(serialised)[cls];
      const lowest = Math.max(state.first - 200, slotAt(ORIGIN_SECONDS, spec));
      const raw = await rawKeysBetween(await classRootOf(cls), lowest, state.first, spec);
      if (cls !== 'w') assert.ok(keyDeletionTime(state.first - 1, spec) <= t, cls);
      for (const [slot, key] of raw) {
        assert.equal(await messageKeyFor(state, slot, spec, ring), null, `${cls} ${slot}`);
        assert.ok(!holdsBytes(state, key), `${withRing} ${cls} ${slot}`);
        if (ring && keyDeletionTime(slot, spec) <= t) assert.equal(await ringMask(ring, cls, slot, fromBase64(state.nonce)), null);
        for (const derived of [state.chainKey, state.periodKey].filter(Boolean)) assert.ok(!equalBytes(fromBase64(derived), key));
      }
      assert.ok(await messageKeyFor(state, state.first, spec, ring), cls);
      assert.ok(keyDeletionTime(state.first, spec) > t, cls);
    }
  }
});

test('a ring tended while locked takes the expired keys out of the saved chains', async () => {
  const spec = CHAIN_SPECS.h;
  const t0 = ORIGIN_SECONDS + 4 * 86400 + 9 * 3600 + 120;
  const ring0 = ringAt(t0);
  const stored = JSON.stringify(await seedClassChains(ROOT, t0, ring0));
  const root = await classRootOf('h');
  const raw = await seedChain(root, slotAt(t0, spec), spec);
  const ring8 = ringAt(t0 + 8 * 3600, ring0);
  const saved = JSON.parse(stored).h;
  const { first, end } = heldRange(saved);
  let dead = 0;
  let live = 0;
  for (let slot = first; slot < end; slot++) {
    const obtained = await unmaskWith(saved, slot, spec, ring8);
    if (keyDeletionTime(slot, spec) <= t0 + 8 * 3600) {
      dead++;
      assert.equal(obtained, null, `slot ${slot}`);
      assert.equal(await messageKeyFor(saved, slot, spec, ring8), null);
    } else {
      live++;
      assert.equal(toHex(obtained), toHex(await messageKeyFor(raw, slot, spec)), `slot ${slot}`);
    }
  }
  assert.ok(dead > 0 && live > 0);
  assert.ok(keyDeletionTime(end, spec) > t0 + 8 * 3600);

  const ring14 = ringAt(t0 + 14 * 3600, ring8);
  for (let slot = first; slot < end; slot++) assert.equal(await unmaskWith(saved, slot, spec, ring14), null, `slot ${slot}`);
  const chainSlotKey = await hkdfTest(fromBase64(saved.chainKey), 'phoenician/v5/msg');
  assert.ok(keyDeletionTime(end, spec) <= t0 + 14 * 3600);
  assert.equal(toHex(chainSlotKey), toHex(await rawKey(root, end, spec)));
});

test('a state in the pastKeys shape converts on its first advance and opens what it opened before', async () => {
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const root = await classRootOf(cls);
    const epoch = slotAt(ORIGIN_SECONDS + 10 * 86400 + 5 * 3600, spec);
    const base = await seedChain(root, epoch - spec.leadSlots, spec);
    const raw = await rawKeysBetween(root, epoch - spec.graceSlots, epoch + spec.aheadSlots + 1, spec);
    const old = { epoch, chainKey: base.chainKey };
    if (base.periodKey) old.periodKey = base.periodKey;
    old.pastKeys = [...raw].filter(([slot]) => slot < epoch).map(([slot, key]) => ({ epoch: slot, key: toBase64(key) })).reverse();
    assert.equal(await messageKeyFor(old, epoch, spec), null);
    const ringNow = ringAt(epoch * spec.slotSeconds);
    for (const [ring, laterRing] of [[null, null], [ringNow, ringAt((epoch + 3) * spec.slotSeconds, ringNow)]]) {
      const converted = await advanceChain(old, epoch, spec, ring);
      assert.notEqual(converted, old);
      assert.equal(converted.pastKeys, undefined);
      assert.deepEqual(heldRange(converted), { first: epoch - spec.graceSlots, end: epoch + spec.leadSlots }, cls);
      assert.equal(converted.ringId, ring ? ring.id : null);
      for (const [slot, key] of raw) assert.equal(toHexKey(await messageKeyFor(converted, slot, spec, ring)), toHex(key), `${cls} ${slot}`);
      const later = await advanceChain(converted, epoch + 3, spec, laterRing);
      assert.deepEqual(heldRange(later), { first: epoch + 3 - spec.graceSlots, end: epoch + 3 + spec.leadSlots }, cls);
      for (const [slot, key] of raw) {
        if (slot >= later.first) assert.equal(toHexKey(await messageKeyFor(later, slot, spec, laterRing)), toHex(key), `${cls} ${slot}`);
      }
    }
    const gapped = { ...old, pastKeys: old.pastKeys.filter(past => past.epoch !== epoch - 2) };
    assert.equal((await advanceChain(gapped, epoch, spec)).first, epoch - 1, cls);
  }
});

test('a ringId mismatch drops the held keys; the current slot is readable again after leadSlots more slots', async () => {
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const seededAt = ORIGIN_SECONDS + 12 * 86400 + 3 * 3600;
    const ringA = ringAt(seededAt);
    const state = await seedChain(await classRootOf(cls), slotAt(seededAt, spec), spec, ringA);
    assert.ok(await messageKeyFor(state, state.epoch, spec, ringA));
    assert.equal(await messageKeyFor(state, state.epoch, spec, null), null);
    for (const ringB of [null, createRing()]) {
      assert.equal(await messageKeyFor(state, state.epoch, spec, ringB), null);
      const dropped = await advanceChain(state, state.epoch, spec, ringB);
      assert.equal(dropped.ringId, ringB ? ringB.id : null);
      assert.equal(dropped.held, '');
      assert.equal(dropped.chainKey, state.chainKey);
      let tended = ringB;
      let current = dropped;
      for (let step = 1; step <= spec.leadSlots; step++) {
        const seconds = (state.epoch + step) * spec.slotSeconds;
        if (tended) tended = ringAt(seconds, tended);
        current = await advanceChain(current, state.epoch + step, spec, tended);
        const readable = await messageKeyFor(current, current.epoch, spec, tended);
        assert.equal(Boolean(readable), step === spec.leadSlots, `${cls} step ${step}`);
      }
      assert.equal(toHex(await messageKeyFor(current, current.epoch, spec, tended)), toHex(await rawKey(await classRootOf(cls), current.epoch, spec)));
    }
  }
});

test('held keys stay contiguous after gaps of one slot, one day and 400 days', async () => {
  const start = ORIGIN_SECONDS + 2 * 86400 + 11 * 3600;
  for (const gap of [null, 86400, 400 * 86400]) {
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      const seconds = start + (gap ?? spec.slotSeconds);
      const seedRing = ringAt(start);
      const ring = ringAt(seconds, seedRing);
      const state = (await advanceClassChains(await seedClassChains(ROOT, start, seedRing), seconds, ring)).chains[cls];
      const { first, end } = heldRange(state);
      assert.equal(end, state.epoch + spec.leadSlots, `${cls} ${gap}`);
      assert.equal(first, Math.max(slotAt(start, spec), state.epoch - spec.graceSlots), `${cls} ${gap}`);
      const root = await classRootOf(cls);
      for (const slot of [first, state.epoch, end - 1]) {
        assert.equal(toHexKey(await messageKeyFor(state, slot, spec, ring)), toHex(await rawKey(root, slot, spec)), `${cls} ${gap} ${slot}`);
      }
    }
  }
});

test('rebindClassChains re-masks the held keys for another ring, or none, and keeps the longest run that unmasks', async () => {
  const t = ORIGIN_SECONDS + 6 * 86400 + 4 * 3600;
  const ringA = ringAt(t);
  const chains = await seedClassChains(ROOT, t, ringA);
  const raw = await rebindClassChains(chains, ringA, null);
  const ringB = ringAt(t);
  const toB = await rebindClassChains(raw, null, ringB);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    assert.equal(raw[cls].ringId, null);
    assert.equal(toB[cls].ringId, ringB.id);
    assert.deepEqual(heldRange(raw[cls]), heldRange(chains[cls]));
    assert.deepEqual(heldRange(toB[cls]), heldRange(chains[cls]));
    for (let slot = chains[cls].first; slot < heldRange(chains[cls]).end; slot++) {
      const key = toHex(await messageKeyFor(chains[cls], slot, spec, ringA));
      assert.equal(toHex(await messageKeyFor(raw[cls], slot, spec)), key);
      assert.equal(toHex(await messageKeyFor(toB[cls], slot, spec, ringB)), key);
    }
  }
  const partial = structuredClone(ringA);
  const h = chains.h;
  delete partial.keys.h[String(h.first + 1)];
  const rebound = (await rebindClassChains(chains, partial, null)).h;
  assert.deepEqual(heldRange(rebound), { first: h.first + 2, end: heldRange(h).end });
  const lost = (await rebindClassChains(chains, createRing(), null)).h;
  assert.equal(lost.held, '');
  assert.equal(lost.ringId, null);
  const advanced = await advanceChain(lost, h.epoch + 1, CHAIN_SPECS.h);
  assert.equal(heldRange(advanced).end, h.epoch + 1 + CHAIN_SPECS.h.leadSlots);
});

test('chainsStranded: false for fresh, advanced and long-idle chains and inside the grace window, true after a 30-day jump read at the real time, false again once real time reaches first', async () => {
  const now = ORIGIN_SECONDS + 3 * 86400 + 1234;
  const fresh = await seedClassChains(ROOT, now);
  assert.equal(chainsStranded(fresh, now), false);
  const { chains: advanced } = await advanceClassChains(fresh, now + 3 * 3600);
  assert.equal(chainsStranded(advanced, now + 3 * 3600), false);
  const { chains: longGap } = await advanceClassChains(fresh, now + 60 * 86400);
  assert.equal(chainsStranded(longGap, now + 60 * 86400), false);
  const withinGrace = (CHAIN_SPECS.h.graceSlots - 1) * CHAIN_SPECS.h.slotSeconds;
  const { chains: smallJump } = await advanceClassChains(fresh, now + withinGrace);
  assert.equal(chainsStranded(smallJump, now), false, 'a jump smaller than the grace strands nothing');
  const { chains: ahead } = await advanceClassChains(fresh, now + 30 * 86400);
  assert.equal(chainsStranded(ahead, now), true);
  const reach = Math.max(...CLASSES.map((cls) => ahead[cls].first * CHAIN_SPECS[cls].slotSeconds));
  assert.equal(chainsStranded(ahead, reach - 1), true);
  assert.equal(chainsStranded(ahead, reach), false);
  assert.equal(chainsStranded(null, now), false);
});

const RECEIVE_SEED_SECONDS = ORIGIN_SECONDS + 40 * FS_EPOCH_SECONDS + 5 * 3600 + 25 * 60;

test('seedReceiveChains holds the keys of the grace period before the seed time and nothing older', async () => {
  const receive = await seedReceiveChains(ROOT, RECEIVE_SEED_SECONDS);
  const fresh = await seedClassChains(ROOT, RECEIVE_SEED_SECONDS);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const { first, held, nonce, ...position } = receive[cls];
    const { first: freshFirst, held: freshHeld, nonce: freshNonce, ...freshPosition } = fresh[cls];
    assert.deepEqual(position, freshPosition, cls);
    assert.deepEqual(Object.keys(receive[cls]), Object.keys(fresh[cls]), cls);
    assert.equal(first, position.epoch - spec.graceSlots, cls);
    assert.deepEqual(storedKeys(receive[cls]).slice(spec.graceSlots), storedKeys(fresh[cls]), cls);
    const keys = await rawKeysBetween(await classRootOf(cls), first - 30, position.epoch, spec);
    for (const [slot, key] of keys) {
      assert.equal(holdsBytes(receive[cls], key), slot >= first, `${cls} ${slot}`);
      assert.equal(toHexKey(await messageKeyFor(receive[cls], slot, spec)), slot >= first ? toHex(key) : null, `${cls} ${slot}`);
    }
  }
  assert.equal(chainsStranded(receive, RECEIVE_SEED_SECONDS), false);
  assert.equal(trialOrder(receive).length, MAX_TRIAL_DECRYPTS);
});

test('a key from before the seed time leaves a receive chain at its own deletion time, not a second before', async () => {
  const receive = await seedReceiveChains(ROOT, RECEIVE_SEED_SECONDS);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    assert.ok(keyDeletionTime(receive[cls].first, spec) > RECEIVE_SEED_SECONDS, cls);
    for (const slot of [receive[cls].first, receive[cls].epoch - 1]) {
      const key = await messageKeyFor(receive[cls], slot, spec);
      const deletion = keyDeletionTime(slot, spec);
      assert.ok(holdsBytes((await advanceClassChains(receive, deletion - 1)).chains[cls], key), `${cls} ${slot}`);
      assert.ok(!holdsBytes((await advanceClassChains(receive, deletion)).chains[cls], key), `${cls} ${slot}`);
    }
  }
});

test('seedReceiveChains near the origin holds no slot before it, and refuses a time before it', async () => {
  const later = ORIGIN_SECONDS + 20 * 60;
  for (const seconds of [ORIGIN_SECONDS, later]) {
    const receive = await seedReceiveChains(ROOT, seconds);
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      assert.equal(receive[cls].epoch, slotAt(seconds, spec), cls);
      assert.equal(receive[cls].first, slotAt(ORIGIN_SECONDS, spec), cls);
      assert.equal(heldRange(receive[cls]).end, receive[cls].epoch + spec.leadSlots, cls);
    }
  }
  for (const seconds of [ORIGIN_SECONDS - 1, 0, -1, NaN]) await assert.rejects(seedReceiveChains(ROOT, seconds), RangeError);
  await assert.rejects(seedReceiveChains(new Uint8Array(31), later), TypeError);
});

test('seedReceiveChains with a ring gives the bytes of seedClassChains', async (t) => {
  const ring = ringAt(RECEIVE_SEED_SECONDS);
  t.mock.method(crypto, 'getRandomValues', (bytes) => bytes.fill(7));
  assert.equal(
    JSON.stringify(await seedReceiveChains(ROOT, RECEIVE_SEED_SECONDS, ring)),
    JSON.stringify(await seedClassChains(ROOT, RECEIVE_SEED_SECONDS, ring)),
  );
});

function deadlineStoreAround(...times) {
  const store = fakeDeadlineKeys({ nowSeconds: times.at(-1) });
  for (const seconds of times) store.makeAround(seconds);
  return store;
}

function moveStore(store, seconds) {
  store.now = seconds;
  store.makeAround(seconds);
  return store;
}

function sealedRowLedger() {
  const seen = new Set();
  const rowsBySealInput = new Map();
  return {
    async record(chains, store) {
      let fresh = 0;
      for (const cls of CLASSES) {
        const spec = CHAIN_SPECS[cls];
        const held = fromBase64(chains[cls].held);
        for (let index = 0; index < heldTableSlots(spec); index++) {
          const row = held.subarray(index * HELD_ENTRY_BYTES, (index + 1) * HELD_ENTRY_BYTES);
          if (row[0] !== HELD_SEALED && row[0] !== HELD_LEGACY) continue;
          const rowHex = toHex(row);
          if (seen.has(rowHex)) continue;
          seen.add(rowHex);
          fresh++;
          const slot = chains[cls].first + index;
          const answer = await store.keys(cls, slot);
          assert.equal(answer.status, DEADLINE_KEY, `${cls} ${slot}`);
          const sealInput = `${toHex(answer.key)} ${chains[cls].nonce} ${slot}`;
          const rows = rowsBySealInput.get(sealInput) ?? new Set();
          rows.add(rowHex);
          rowsBySealInput.set(sealInput, rows);
        }
      }
      return fresh;
    },
    sealInputs: () => rowsBySealInput.size,
    reusedSealInputs: () => [...rowsBySealInput].filter(([, rows]) => rows.size > 1).map(([sealInput]) => sealInput),
  };
}

test('no deadline key, chain nonce and slot seals two different held rows across seed, advance, rebind there and back, and conversion of masked and plain legacy chains', async () => {
  const HOUR = 3600;
  const now = 20800 * FS_EPOCH_SECONDS + 5 * HOUR + 123;
  const ledger = sealedRowLedger();
  const freshRows = [];
  const a = deadlineStoreAround(now - 2 * HOUR, now);
  let chains = await seedSealedClassChains(ROOT, now - 2 * HOUR, a.keys, now);
  freshRows.push(await ledger.record(chains, a));
  for (const later of [now + HOUR / 2, now + 5 * HOUR]) {
    chains = (await advanceSealedClassChains(chains, later, moveStore(a, later).keys)).chains;
    freshRows.push(await ledger.record(chains, a));
  }
  const b = deadlineStoreAround(now + 5 * HOUR);
  chains = await rebindSealedClassChains(chains, a.keys, b.keys);
  freshRows.push(await ledger.record(chains, b));
  chains = (await advanceSealedClassChains(chains, now + 7 * HOUR, moveStore(b, now + 7 * HOUR).keys)).chains;
  freshRows.push(await ledger.record(chains, b));
  chains = await rebindSealedClassChains(chains, b.keys, moveStore(a, now + 7 * HOUR).keys);
  freshRows.push(await ledger.record(chains, a));
  chains = (await advanceSealedClassChains(chains, now + FS_EPOCH_SECONDS + HOUR, moveStore(a, now + FS_EPOCH_SECONDS + HOUR).keys)).chains;
  freshRows.push(await ledger.record(chains, a));

  const c = deadlineStoreAround(now);
  const ring = ringAt(now);
  for (const [legacy, oldRing] of [[await seedClassChains(ROOT, now, ring), ring], [await seedClassChains(ROOT, now, null), null]]) {
    moveStore(c, now);
    let converted = await convertLegacyClassChains(legacy, oldRing, c.keys, now);
    freshRows.push(await ledger.record(converted, c));
    converted = (await advanceSealedClassChains(converted, now + 3 * HOUR, moveStore(c, now + 3 * HOUR).keys)).chains;
    freshRows.push(await ledger.record(converted, c));
  }

  assert.ok(freshRows.every((count) => count > 0), `fresh rows per step: ${freshRows}`);
  assert.ok(ledger.sealInputs() > 100);
  assert.deepEqual(ledger.reusedSealInputs(), []);
});

function sealedRowStates(state, spec) {
  const held = fromBase64(state.held);
  return Array.from({ length: heldTableSlots(spec) }, (_, index) => held[index * HELD_ENTRY_BYTES]);
}

function sealedPosition({ held, nonce, ...position }) {
  return position;
}

test('seedSealedReceiveChains holds the keys of the grace period before the seed time and nothing older', async () => {
  const store = deadlineStoreAround(RECEIVE_SEED_SECONDS);
  const receive = await seedSealedReceiveChains(ROOT, RECEIVE_SEED_SECONDS, store.keys);
  const send = await seedSealedClassChains(ROOT, RECEIVE_SEED_SECONDS, store.keys);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    assert.ok(isSealedChain(receive[cls], spec), cls);
    assert.deepEqual(sealedPosition(receive[cls]), sealedPosition(send[cls]), cls);
    const { epoch, first } = receive[cls];
    assert.equal(first, epoch - spec.graceSlots, cls);
    assert.deepEqual(sealedRowStates(receive[cls], spec), Array(heldTableSlots(spec)).fill(HELD_SEALED), cls);
    assert.deepEqual(sealedRowStates(send[cls], spec).slice(0, spec.graceSlots), Array(spec.graceSlots).fill(HELD_DEAD), cls);
    const raw = await rawKeysBetween(await classRootOf(cls), first - 30, epoch + spec.leadSlots + 2, spec);
    for (const [slot, key] of raw) {
      const result = await sealedMessageKey(receive[cls], slot, spec, store.keys);
      const held = slot >= first && slot < epoch + spec.leadSlots;
      assert.equal(result.status, held ? DEADLINE_KEY : MESSAGE_KEY_DEAD, `${cls} ${slot}`);
      if (held) assert.equal(toHex(result.key), toHex(key), `${cls} ${slot}`);
    }
  }
  assert.equal(trialOrder(receive).length, MAX_TRIAL_DECRYPTS);
});

test('a sealed key from before the seed time leaves a receive chain at its own deletion time, not a second before', async () => {
  const store = deadlineStoreAround(RECEIVE_SEED_SECONDS);
  const receive = await seedSealedReceiveChains(ROOT, RECEIVE_SEED_SECONDS, store.keys);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const { first, epoch } = receive[cls];
    for (const slot of [first, first + 1, epoch - 1]) {
      const deletion = keyDeletionTime(slot, spec);
      assert.ok(deletion > RECEIVE_SEED_SECONDS, `${cls} ${slot}`);
      assert.equal(sealedRowStates(await expireSealedChain(receive[cls], deletion - 1, spec), spec)[slot - first], HELD_SEALED, `${cls} ${slot}`);
      assert.equal(sealedRowStates(await expireSealedChain(receive[cls], deletion, spec), spec)[slot - first], HELD_DEAD, `${cls} ${slot}`);
      const before = (await advanceSealedClassChains(receive, deletion - 1, moveStore(store, deletion - 1).keys)).chains;
      assert.equal((await sealedMessageKey(before[cls], slot, spec, store.keys)).status, DEADLINE_KEY, `${cls} ${slot}`);
      const at = (await advanceSealedClassChains(receive, deletion, moveStore(store, deletion).keys)).chains;
      assert.equal((await sealedMessageKey(at[cls], slot, spec, store.keys)).status, MESSAGE_KEY_DEAD, `${cls} ${slot}`);
      store.now = RECEIVE_SEED_SECONDS;
    }
  }
});

test('seedSealedReceiveChains near the origin asks for no slot before it', async () => {
  const later = ORIGIN_SECONDS + 20 * 60;
  for (const seconds of [ORIGIN_SECONDS, later]) {
    const store = deadlineStoreAround(seconds);
    const receive = await seedSealedReceiveChains(ROOT, seconds, store.keys);
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      const origin = slotAt(ORIGIN_SECONDS, spec);
      const { epoch, first } = receive[cls];
      const states = sealedRowStates(receive[cls], spec);
      for (let slot = first; slot < epoch + spec.leadSlots; slot++) {
        assert.equal(states[slot - first], slot >= origin ? HELD_SEALED : HELD_DEAD, `${cls} ${slot}`);
      }
      const asked = store.asked.filter((name) => name.startsWith(`${cls}:`)).map((name) => Number(name.slice(2)));
      assert.ok(asked.every((slot) => slot >= origin), cls);
    }
  }
  for (const seconds of [ORIGIN_SECONDS - 1, NaN]) {
    await assert.rejects(seedSealedReceiveChains(ROOT, seconds, deadlineStoreAround(ORIGIN_SECONDS).keys), RangeError);
  }
});

test('a pending sealed receive seed reaches the keys a seed at once holds, with expired slots dead', async () => {
  const at = RECEIVE_SEED_SECONDS;
  const later = at + 3 * 3600;
  const store = deadlineStoreAround(at, later);
  const pending = await seedSealedReceiveChains(ROOT, at, store.keys, later);
  store.now = at;
  const atOnce = await seedSealedReceiveChains(ROOT, at, store.keys);
  const advanced = (await advanceSealedClassChains(atOnce, later, moveStore(store, later).keys)).chains;
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    assert.deepEqual(sealedPosition(pending[cls]), sealedPosition(advanced[cls]), cls);
    assert.deepEqual(sealedRowStates(pending[cls], spec), sealedRowStates(advanced[cls], spec), cls);
    for (let slot = pending[cls].first; slot < pending[cls].epoch + spec.leadSlots; slot++) {
      const fromPending = await sealedMessageKey(pending[cls], slot, spec, store.keys);
      const fromAdvanced = await sealedMessageKey(advanced[cls], slot, spec, store.keys);
      assert.equal(fromPending.status, keyDeletionTime(slot, spec) <= later ? MESSAGE_KEY_DEAD : DEADLINE_KEY, `${cls} ${slot}`);
      assert.equal(fromPending.status, fromAdvanced.status, `${cls} ${slot}`);
      if (fromPending.key) assert.equal(toHex(fromPending.key), toHex(fromAdvanced.key), `${cls} ${slot}`);
    }
  }
});

test('a sealed receive seed asks for the same slots in the same order whatever the deadline keys answer', async () => {
  const full = deadlineStoreAround(RECEIVE_SEED_SECONDS);
  const empty = fakeDeadlineKeys({ nowSeconds: RECEIVE_SEED_SECONDS });
  const withKeys = await seedSealedReceiveChains(ROOT, RECEIVE_SEED_SECONDS, full.keys);
  const withoutKeys = await seedSealedReceiveChains(ROOT, RECEIVE_SEED_SECONDS, empty.keys);
  assert.deepEqual(empty.asked, full.asked);
  assert.equal(full.asked.length, CLASSES.reduce((sum, cls) => sum + heldTableSlots(CHAIN_SPECS[cls]), 0));
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    assert.deepEqual(sealedPosition(withoutKeys[cls]), sealedPosition(withKeys[cls]), cls);
    assert.equal(withoutKeys[cls].held.length, withKeys[cls].held.length, cls);
    assert.deepEqual(sealedRowStates(withoutKeys[cls], spec), Array(heldTableSlots(spec)).fill(HELD_DEAD), cls);
  }
});
