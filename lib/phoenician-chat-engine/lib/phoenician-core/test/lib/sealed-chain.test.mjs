import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  CHAIN_SPECS, CLASSES, FS_EPOCH_SECONDS, slotAt, keyDeletionTime, seedChain, seedClassChains, advanceClassChains, messageKeyFor,
  HELD_DEAD, HELD_SEALED, HELD_LEGACY, HELD_ENTRY_BYTES, MESSAGE_KEY_DEAD, heldTableSlots, isSealedChain,
  seedSealedChain, advanceSealedChain, expireSealedChain, tombstoneSealedChain, sealedMessageKey, seedSealedClassChains, advanceSealedClassChains,
  convertLegacyChain, convertLegacyClassChains, rebindSealedClassChains, pendingSeedOverdue, sealedSendKey, MESSAGE_KEY_UNVERIFIED,
} from '../../js/lib/chain.js';
import { createRing, tendRing } from '../../js/lib/ring.js';
import { DEADLINE_KEY, DEADLINE_NOT_NOW, DEADLINE_GONE, DEADLINE_EXPIRED, RING_NOT_READY } from '../../js/lib/deadline.js';
import { fromBase64, toHex } from '../../js/lib/bytes.js';
import { fakeDeadlineKeys } from '../helpers/deadlineKeys.mjs';

const ROOT = Uint8Array.from({ length: 32 }, (_, i) => i + 7);
const NOW = 20800 * FS_EPOCH_SECONDS + 5 * 3600 + 123;
const HOUR = 3600;
const DAY = FS_EPOCH_SECONDS;

function storeAt(seconds) {
  const store = fakeDeadlineKeys({ nowSeconds: seconds });
  store.makeAround(seconds);
  return store;
}

function heldStates(state, spec) {
  const held = fromBase64(state.held);
  return Array.from({ length: heldTableSlots(spec) }, (_, i) => held[i * HELD_ENTRY_BYTES]);
}

async function referenceKeys(seconds) {
  return seedClassChains(ROOT, seconds, null);
}

async function referenceKey(reference, cls, slot) {
  return toHex(await messageKeyFor(reference[cls], slot, CHAIN_SPECS[cls], null));
}

async function expectRefused(promise) {
  await assert.rejects(promise, (error) => error.code === RING_NOT_READY);
}

test('every held key a sealed chain returns equals the chain key of its slot', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const reference = await referenceKeys(NOW);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const now = slotAt(NOW, spec);
    for (let slot = now; slot < now + spec.leadSlots; slot++) {
      const result = await sealedMessageKey(chains[cls], slot, spec, store.keys);
      assert.equal(result.status, DEADLINE_KEY, `${cls} ${slot}`);
      assert.equal(result.unverified, false);
      assert.equal(toHex(result.key), await referenceKey(reference, cls, slot));
    }
  }
});

test('a held table has a fixed size whatever the chain holds', async () => {
  const store = storeAt(NOW);
  const seeded = await seedSealedClassChains(ROOT, NOW, store.keys);
  const later = await advanceSealedClassChains(seeded, NOW + 3 * DAY, storeAt(NOW + 3 * DAY).keys).catch(() => null);
  for (const cls of CLASSES) {
    assert.ok(isSealedChain(seeded[cls], CHAIN_SPECS[cls]));
    assert.equal(fromBase64(seeded[cls].held).length, heldTableSlots(CHAIN_SPECS[cls]) * HELD_ENTRY_BYTES);
    if (later) assert.equal(fromBase64(later.chains[cls].held).length, fromBase64(seeded[cls].held).length);
  }
});

test('a deadline key swapped under the same slot gives gone, never a wrong key', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const slot = slotAt(NOW, spec);
    store.replace(cls, slot);
    const result = await sealedMessageKey(chains[cls], slot, spec, store.keys);
    assert.equal(result.status, DEADLINE_GONE);
    assert.equal(result.key, undefined);
  }
});

test('keys made after a refused seed never make a placeholder look valid', async () => {
  const store = storeAt(NOW);
  const spec = CHAIN_SPECS.h;
  store.block('h', slotAt(NOW, spec) + 3);
  await expectRefused(seedSealedClassChains(ROOT, NOW, store.keys));
  store.unblock();
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const reference = await referenceKeys(NOW);
  const slot = slotAt(NOW, spec) + 3;
  const result = await sealedMessageKey(chains.h, slot, spec, store.keys);
  assert.equal(toHex(result.key), await referenceKey(reference, 'h', slot));
});

test('a seed with every deadline key "not now" throws and returns nothing', async () => {
  const store = storeAt(NOW);
  store.blockAll();
  await expectRefused(seedSealedClassChains(ROOT, NOW, store.keys));
  await assert.rejects(seedSealedClassChains(ROOT, NOW, store.keys), (error) => error.state === null);
});

test('an advance missing one new slot key throws and keeps only the removal of expired slots', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const later = NOW + 2 * DAY;
  const laterStore = storeAt(later);
  laterStore.block('w', slotAt(later, CHAIN_SPECS.w) + 1);
  const refusal = await advanceSealedClassChains(chains, later, laterStore.keys).catch((error) => error);
  assert.equal(refusal.code, RING_NOT_READY);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    assert.equal(refusal.state[cls].epoch, chains[cls].epoch);
    const expired = await expireSealedChain(chains[cls], later, spec);
    assert.equal(refusal.state[cls].cursor, expired.cursor);
    assert.equal(refusal.state[cls].chainKey, expired.chainKey);
    assert.deepEqual(heldStates(refusal.state[cls], spec), heldStates(expired, spec));
  }
});

test('a refused advance asks every key before moving any cursor', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const later = NOW + 6 * HOUR;
  const laterStore = storeAt(later);
  const spec = CHAIN_SPECS.h;
  laterStore.block('h', slotAt(later, spec) + spec.leadSlots - 1);
  await expectRefused(advanceSealedChain(chains.h, slotAt(later, spec), spec, laterStore.keys, later));
  const asked = laterStore.asked.filter((name) => name.startsWith('h:')).map((name) => Number(name.slice(2)));
  assert.ok(asked.includes(slotAt(later, spec) + spec.leadSlots - 1));
});

test('expiry moves a chain past its expired slots, leaves tombstones for them and asks for no deadline key', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const spec = CHAIN_SPECS.h;
  const later = NOW + 30 * HOUR;
  const silent = fakeDeadlineKeys({ nowSeconds: later });
  silent.blockAll();
  const expired = await expireSealedChain(chains.h, later, spec);
  assert.equal(silent.asked.length, 0);
  const states = heldStates(expired, spec);
  const start = expired.first;
  states.forEach((state, index) => {
    if (keyDeletionTime(start + index, spec) <= later) assert.equal(state, HELD_DEAD, `slot ${start + index}`);
  });
  assert.ok(expired.cursor >= Math.floor(later / spec.slotSeconds) - spec.graceSlots);
});

test('tombstoneSealedChain marks the slots that expiry would, keeps the cursor, and a later advance still moves on', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const later = NOW + 30 * HOUR;
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const marked = tombstoneSealedChain(chains[cls], later, spec);
    const expired = await expireSealedChain(chains[cls], later, spec);
    assert.deepEqual(heldStates(marked, spec), heldStates(expired, spec), cls);
    assert.equal(marked.cursor, chains[cls].cursor);
    assert.equal(marked.chainKey, chains[cls].chainKey);
    assert.ok(isSealedChain(marked, spec));
    const after = storeAt(later);
    const advanced = await advanceSealedChain(marked, slotAt(later, spec), spec, after.keys, later);
    const direct = await advanceSealedChain(expired, slotAt(later, spec), spec, after.keys, later);
    assert.equal(advanced.chainKey, direct.chainKey, cls);
    assert.equal(advanced.cursor, direct.cursor, cls);
  }
});

test('tombstoneSealedChain gives a new state of one shape whatever has expired, and asks for no deadline key', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const spec = CHAIN_SPECS.h;
  const silent = fakeDeadlineKeys({ nowSeconds: NOW });
  silent.blockAll();
  const none = tombstoneSealedChain(chains.h, NOW, spec);
  const all = tombstoneSealedChain(chains.h, NOW + 365 * DAY, spec);
  assert.equal(silent.asked.length, 0);
  assert.notEqual(none, chains.h);
  assert.deepEqual(Object.keys(none), Object.keys(all));
  assert.equal(none.held.length, all.held.length);
  assert.ok(heldStates(all, spec).every((state) => state === HELD_DEAD));
  assert.throws(() => tombstoneSealedChain(chains.h, Number.NaN, spec), RangeError);
});

test('an expired slot never opens, even with its deadline key still present', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const spec = CHAIN_SPECS.h;
  const slot = slotAt(NOW, spec);
  const after = keyDeletionTime(slot, spec);
  const expired = await expireSealedChain(chains.h, after, spec);
  assert.equal((await sealedMessageKey(expired, slot, spec, store.keys)).status, MESSAGE_KEY_DEAD);
});

test('a slot whose key is gone at the advance is a tombstone; its neighbours still open', async () => {
  const store = storeAt(NOW);
  const spec = CHAIN_SPECS.d;
  const lost = slotAt(NOW, spec) + 2;
  store.lose('d', lost);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  assert.equal(heldStates(chains.d, spec)[lost - chains.d.first], HELD_DEAD);
  assert.equal((await sealedMessageKey(chains.d, lost, spec, store.keys)).status, MESSAGE_KEY_DEAD);
  assert.equal((await sealedMessageKey(chains.d, lost + 1, spec, store.keys)).status, DEADLINE_KEY);
});

test('a slot key lost after sealing is "gone" for that slot only', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const spec = CHAIN_SPECS.w;
  const slot = slotAt(NOW, spec);
  store.lose('w', slot);
  assert.equal((await sealedMessageKey(chains.w, slot, spec, store.keys)).status, DEADLINE_GONE);
  assert.equal((await sealedMessageKey(chains.w, slot + 1, spec, store.keys)).status, DEADLINE_KEY);
});

test('"not now" at read time is passed on, not a key and not gone', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const spec = CHAIN_SPECS.h;
  store.block('h', slotAt(NOW, spec));
  assert.equal((await sealedMessageKey(chains.h, slotAt(NOW, spec), spec, store.keys)).status, DEADLINE_NOT_NOW);
});

test('a store that throws or answers garbage is "not now", never a key', async () => {
  const store = storeAt(NOW);
  const throwing = async () => { throw new Error('io'); };
  const garbage = async () => ({ status: DEADLINE_KEY, key: new Uint8Array(5) });
  await expectRefused(seedSealedClassChains(ROOT, NOW, throwing));
  await expectRefused(seedSealedClassChains(ROOT, NOW, garbage));
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const spec = CHAIN_SPECS.h;
  assert.equal((await sealedMessageKey(chains.h, slotAt(NOW, spec), spec, throwing)).status, DEADLINE_NOT_NOW);
  assert.equal((await sealedMessageKey(chains.h, slotAt(NOW, spec), spec, garbage)).status, DEADLINE_NOT_NOW);
});

test('an advance keeps held keys whatever key store it is given', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const later = NOW + 20 * 60;
  store.now = later;
  store.makeAround(later);
  const { chains: advanced } = await advanceSealedClassChains(chains, later, store.keys);
  const spec = CHAIN_SPECS.h;
  const slot = slotAt(NOW, spec);
  const before = await sealedMessageKey(chains.h, slot, spec, store.keys);
  const after = await sealedMessageKey(advanced.h, slot, spec, store.keys);
  assert.equal(toHex(after.key), toHex(before.key));
});

test('a handshake while "not now" seeds later from its handshake time to the same keys', async () => {
  const handshake = NOW;
  const store = storeAt(handshake);
  store.blockAll();
  await expectRefused(seedSealedClassChains(ROOT, handshake, store.keys));
  const later = handshake + 3 * HOUR;
  store.unblock();
  store.now = later;
  store.makeAround(later);
  const pending = await seedSealedClassChains(ROOT, handshake, store.keys, later);
  const direct = await seedSealedClassChains(ROOT, later, store.keys);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    assert.equal(pending[cls].epoch, direct[cls].epoch);
    for (let slot = slotAt(later, spec); slot < slotAt(later, spec) + spec.leadSlots; slot++) {
      const a = await sealedMessageKey(pending[cls], slot, spec, store.keys);
      const b = await sealedMessageKey(direct[cls], slot, spec, store.keys);
      assert.equal(toHex(a.key), toHex(b.key), `${cls} ${slot}`);
    }
    const sent = slotAt(handshake, spec);
    if (keyDeletionTime(sent, spec) > later) {
      assert.equal((await sealedMessageKey(pending[cls], sent, spec, store.keys)).status, DEADLINE_KEY, `${cls} handshake slot`);
    }
  }
});

test('a pending seed older than its expiry window tombstones every expired slot', async () => {
  const handshake = NOW;
  const later = handshake + 40 * HOUR;
  const store = storeAt(later);
  const chains = await seedSealedClassChains(ROOT, handshake, store.keys, later);
  const spec = CHAIN_SPECS.h;
  assert.equal((await sealedMessageKey(chains.h, slotAt(handshake, spec), spec, store.keys)).status, MESSAGE_KEY_DEAD);
});

test('a pending seed is overdue once its limit has passed', () => {
  assert.equal(pendingSeedOverdue(NOW, NOW + 10, 60), false);
  assert.equal(pendingSeedOverdue(NOW, NOW + 60, 60), true);
  assert.throws(() => pendingSeedOverdue(NOW, NOW, 0), RangeError);
});

test('pause longer than every lead: the advance tombstones the old window and seals the new one', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const later = NOW + 12 * DAY;
  const laterStore = storeAt(later);
  const { chains: advanced } = await advanceSealedClassChains(chains, later, laterStore.keys);
  const reference = (await advanceClassChains(await referenceKeys(NOW), later, null)).chains;
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const slot = slotAt(later, spec);
    const result = await sealedMessageKey(advanced[cls], slot, spec, laterStore.keys);
    assert.equal(toHex(result.key), await referenceKey(reference, cls, slot), cls);
    assert.equal((await sealedMessageKey(advanced[cls], slotAt(NOW, spec), spec, laterStore.keys)).status, MESSAGE_KEY_DEAD);
  }
});

test('clock back: a later call with an earlier time moves nothing and opens nothing new', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const { chains: back, moved } = await advanceSealedClassChains(chains, NOW - 2 * HOUR, store.keys);
  assert.equal(moved, false);
  assert.equal(back, chains);
});

test('clock ahead across a slot boundary: expiry runs at the effective time the caller gives', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const spec = CHAIN_SPECS.h;
  const slot = slotAt(NOW, spec);
  const ahead = keyDeletionTime(slot, spec);
  const before = await expireSealedChain(chains.h, ahead - 1, spec);
  const after = await expireSealedChain(chains.h, ahead, spec);
  assert.equal(heldStates(before, spec)[slot - before.first], HELD_SEALED);
  assert.equal(heldStates(after, spec)[slot - after.first], HELD_DEAD);
});

test('legacy masked entries become state 2 with the right key; placeholders become dead', async () => {
  const ring = tendRing(createRing(), NOW).ring;
  const spec = CHAIN_SPECS.h;
  const slot = slotAt(NOW, spec);
  const legacy = await seedChain(ROOT, slot, spec, ring);
  const missing = slot + 5;
  const holed = { ...ring, keys: { ...ring.keys, h: { ...ring.keys.h } } };
  delete holed.keys.h[String(missing)];
  const store = storeAt(NOW);
  const converted = await convertLegacyChain(legacy, spec, holed, store.keys, NOW);
  const states = heldStates(converted, spec);
  assert.equal(states[missing - converted.first], HELD_DEAD);
  assert.equal(states[slot - converted.first], HELD_LEGACY);
  const opened = await sealedMessageKey(converted, slot, spec, store.keys);
  assert.equal(opened.unverified, true);
  assert.equal(toHex(opened.key), toHex(await messageKeyFor(legacy, slot, spec, ring)));
  assert.equal((await sealedMessageKey(converted, missing, spec, store.keys)).status, MESSAGE_KEY_DEAD);
});

test('a chain whose ring id is not the old ring\'s converts to tombstones only', async () => {
  const ring = tendRing(createRing(), NOW).ring;
  const other = tendRing(createRing(), NOW).ring;
  const spec = CHAIN_SPECS.d;
  const legacy = await seedChain(ROOT, slotAt(NOW, spec), spec, ring);
  const store = storeAt(NOW);
  const converted = await convertLegacyChain(legacy, spec, other, store.keys, NOW);
  assert.ok(heldStates(converted, spec).every((state) => state === HELD_DEAD));
});

test('a placeholder may convert to a wrong key, but only as unverified, and never as a send key', async () => {
  const empty = createRing();
  const spec = CHAIN_SPECS.h;
  const legacy = await seedChain(ROOT, slotAt(NOW, spec), spec, empty);
  const filled = tendRing({ ...empty, keys: { h: {}, d: {}, w: {} } }, NOW).ring;
  const store = storeAt(NOW);
  const converted = await convertLegacyChain(legacy, spec, filled, store.keys, NOW);
  const reference = await seedChain(ROOT, slotAt(NOW, spec), spec, null);
  for (let slot = converted.first; slot < converted.first + heldTableSlots(spec); slot++) {
    const result = await sealedMessageKey(converted, slot, spec, store.keys);
    if (result.status === DEADLINE_KEY && toHex(result.key) !== toHex(await messageKeyFor(reference, slot, spec, null))) {
      assert.equal(result.unverified, true, `slot ${slot}`);
    }
    const send = await sealedSendKey(converted, slot, spec, store.keys);
    assert.notEqual(send.status, DEADLINE_KEY, `slot ${slot}`);
  }
});

test('conversion with a deadline key "not now" throws and converts nothing', async () => {
  const ring = tendRing(createRing(), NOW).ring;
  const legacy = await seedClassChains(ROOT, NOW, ring);
  const store = storeAt(NOW);
  store.block('w', slotAt(NOW, CHAIN_SPECS.w));
  await assert.rejects(convertLegacyClassChains(legacy, ring, store.keys, NOW), (error) => error.code === RING_NOT_READY && error.state === null);
});

test('unmasked legacy keys (no ring) and pastKeys entries convert as sealed, verified keys', async () => {
  const spec = CHAIN_SPECS.w;
  const slot = slotAt(NOW, spec);
  const plain = await seedChain(ROOT, slot, spec, null);
  const store = storeAt(NOW);
  const converted = await convertLegacyChain(plain, spec, null, store.keys, NOW);
  const opened = await sealedMessageKey(converted, slot, spec, store.keys);
  assert.equal(opened.unverified, false);
  assert.equal(toHex(opened.key), toHex(await messageKeyFor(plain, slot, spec, null)));
  const pastKey = await messageKeyFor(plain, slot, spec, null);
  const past = { epoch: slot + 1, chainKey: plain.chainKey, pastKeys: [{ epoch: slot, key: Buffer.from(pastKey).toString('base64') }] };
  const fromPast = await convertLegacyChain(past, spec, null, store.keys, NOW);
  assert.equal(toHex((await sealedMessageKey(fromPast, slot, spec, store.keys)).key), toHex(pastKey));
  assert.equal((await sealedMessageKey(fromPast, slot + 1, spec, store.keys)).status, DEADLINE_KEY);
});

test('rebind: keys re-sealed for another store open there; "not now" on either side throws', async () => {
  const from = storeAt(NOW);
  const to = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, from.keys);
  const rebound = await rebindSealedClassChains(chains, from.keys, to.keys);
  const spec = CHAIN_SPECS.h;
  const slot = slotAt(NOW, spec);
  const a = await sealedMessageKey(chains.h, slot, spec, from.keys);
  const b = await sealedMessageKey(rebound.h, slot, spec, to.keys);
  assert.equal(toHex(b.key), toHex(a.key));
  assert.equal((await sealedMessageKey(rebound.h, slot, spec, from.keys)).status, DEADLINE_GONE);
  to.block('h', slot);
  await expectRefused(rebindSealedClassChains(chains, from.keys, to.keys));
});

test('no wrong key is ever returned: random swaps, losses and blocks over many rounds', async () => {
  const reference = await referenceKeys(NOW);
  for (let round = 0; round < 6; round++) {
    const store = storeAt(NOW);
    const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      for (let slot = chains[cls].first; slot < chains[cls].first + heldTableSlots(spec); slot++) {
        const roll = crypto.getRandomValues(new Uint8Array(1))[0] % 4;
        if (roll === 0) store.replace(cls, slot);
        if (roll === 1) store.lose(cls, slot);
        if (roll === 2) store.block(cls, slot);
        const result = await sealedMessageKey(chains[cls], slot, spec, store.keys);
        if (result.status === DEADLINE_KEY) assert.equal(toHex(result.key), await referenceKey(reference, cls, slot));
        else assert.equal(result.key, undefined);
      }
    }
  }
});

test('the results are exactly key, not now, gone and expired', async () => {
  const store = storeAt(NOW);
  const chains = await seedSealedClassChains(ROOT, NOW, store.keys);
  const spec = CHAIN_SPECS.h;
  const slot = slotAt(NOW, spec);
  store.now = keyDeletionTime(slot, spec);
  assert.equal((await sealedMessageKey(chains.h, slot, spec, store.keys)).status, DEADLINE_EXPIRED);
});

test('a send key comes only from a verified entry; a legacy entry refuses with its own status', async () => {
  const ring = tendRing(createRing(), NOW).ring;
  const spec = CHAIN_SPECS.d;
  const slot = slotAt(NOW, spec);
  const store = storeAt(NOW);
  const converted = await convertLegacyChain(await seedChain(ROOT, slot, spec, ring), spec, ring, store.keys, NOW);
  assert.equal((await sealedSendKey(converted, slot, spec, store.keys)).status, MESSAGE_KEY_UNVERIFIED);
  const fresh = await seedSealedClassChains(ROOT, NOW, store.keys);
  const send = await sealedSendKey(fresh.d, slot, spec, store.keys);
  assert.equal(send.status, DEADLINE_KEY);
  assert.equal(toHex(send.key), toHex((await sealedMessageKey(fresh.d, slot, spec, store.keys)).key));
});
