import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRing, tendRing, ringMask, isRing, RING_VERSION } from '../../js/lib/ring.js';
import { CHAIN_SPECS, CLASSES, FS_EPOCH_SECONDS, FS_ORIGIN_EPOCH, keyDeletionTime, slotAt } from '../../js/lib/chain.js';
import { fromBase64, toBase64, toHex } from '../../js/lib/bytes.js';

const ORIGIN_SECONDS = FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS;
const NOW = ORIGIN_SECONDS + 20 * 86400 + 7 * 3600 + 1234;
const NONCE = Uint8Array.from({ length: 16 }, (_, i) => i);

test('createRing: version 1, a 16-byte id, an empty map per class, a fresh id each time', () => {
  const ring = createRing();
  assert.equal(ring.v, RING_VERSION);
  assert.equal(RING_VERSION, 1);
  assert.equal(fromBase64(ring.id).length, 16);
  assert.deepEqual(ring.keys, { h: {}, d: {}, w: {} });
  assert.notEqual(createRing().id, ring.id);
  assert.ok(isRing(ring));
});

test('a tend holds graceSlots + leadSlots + 1 keys per class (79, 31, 10) and is idempotent at one time', () => {
  const { ring, changed } = tendRing(createRing(), NOW);
  assert.equal(changed, true);
  assert.deepEqual(CLASSES.map(cls => Object.keys(ring.keys[cls]).length), [79, 31, 10]);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const now = slotAt(NOW, spec);
    assert.deepEqual(Object.keys(ring.keys[cls]).map(Number), Array.from({ length: spec.graceSlots + spec.leadSlots + 1 }, (_, i) => now - spec.graceSlots + i), cls);
    for (const key of Object.values(ring.keys[cls])) assert.equal(fromBase64(key).length, 32);
  }
  assert.ok(isRing(ring));
  assert.deepEqual(JSON.parse(JSON.stringify(ring)), ring);
  const again = tendRing(ring, NOW);
  assert.equal(again.ring, ring);
  assert.equal(again.changed, false);
  assert.equal(tendRing(ring, NOW + 59).ring, ring);
});

test('a tend deletes a slot key at its deletion time and keeps the ring id', () => {
  const { ring } = tendRing(createRing(), NOW);
  const spec = CHAIN_SPECS.h;
  const oldest = slotAt(NOW, spec) - spec.graceSlots;
  const deletion = keyDeletionTime(oldest, spec);
  const before = tendRing(ring, deletion - 1).ring;
  assert.ok(String(oldest) in before.keys.h);
  const after = tendRing(before, deletion).ring;
  assert.ok(!(String(oldest) in after.keys.h));
  assert.equal(after.id, ring.id);
  assert.equal(after.keys.h[String(oldest + 1)], ring.keys.h[String(oldest + 1)]);
  assert.equal(ring.keys.h[String(oldest)] !== undefined, true);
});

function slotsDeletedBy(ring, seconds) {
  return CLASSES.flatMap(cls => Object.keys(ring.keys[cls]).filter(slot => keyDeletionTime(Number(slot), CHAIN_SPECS[cls]) <= seconds).map(slot => `${cls}${slot}`));
}

test('a tend at T then at T minus a day deletes nothing and adds no key whose deletion time is at or before T', () => {
  const { ring } = tendRing(createRing(), NOW);
  assert.equal(ring.seen, NOW);
  const back = NOW - 86400;
  const { ring: earlier } = tendRing(ring, back);
  for (const cls of CLASSES) {
    for (const [slot, key] of Object.entries(ring.keys[cls])) assert.equal(earlier.keys[cls][slot], key, `${cls} ${slot}`);
    const spec = CHAIN_SPECS[cls];
    const now = slotAt(back, spec);
    const added = Object.keys(earlier.keys[cls]).filter(slot => !(slot in ring.keys[cls])).map(Number).sort((a, b) => a - b);
    const expected = [];
    for (let slot = now - spec.graceSlots; slot <= now + spec.leadSlots; slot++) {
      if (!(String(slot) in ring.keys[cls]) && keyDeletionTime(slot, spec) > NOW) expected.push(slot);
    }
    assert.deepEqual(added, expected, cls);
  }
  assert.deepEqual(slotsDeletedBy(earlier, NOW), []);
  assert.equal(earlier.seen, NOW);
});

test('with the clock set back, elapsed running time still deletes a slot when it passes the deletion time', () => {
  const { ring } = tendRing(createRing(), NOW);
  const spec = CHAIN_SPECS.h;
  const oldest = slotAt(NOW, spec) - spec.graceSlots;
  const deletion = keyDeletionTime(oldest, spec);
  const back = NOW - 86400;
  const short = tendRing(ring, back, { elapsedSeconds: deletion - NOW - 1 }).ring;
  assert.ok(String(oldest) in short.keys.h);
  const { ring: after, changed } = tendRing(ring, back, { elapsedSeconds: deletion - NOW });
  assert.equal(changed, true);
  assert.ok(!(String(oldest) in after.keys.h));
  assert.equal(after.seen, deletion);
  assert.deepEqual(slotsDeletedBy(after, deletion), []);
});

test('a ring whose mark is ahead of the clock creates no key at or before the mark, and the mark never goes down', () => {
  const ahead = NOW + 2 * 86400;
  const { ring } = tendRing(createRing(), ahead);
  const { ring: back } = tendRing(ring, NOW);
  assert.deepEqual(slotsDeletedBy(back, ahead), []);
  assert.ok(back.seen >= ahead);
  let current = back;
  for (const seconds of [NOW - 3600, NOW + 600, ahead - 1, ahead + 3600, NOW]) {
    const next = tendRing(current, seconds, { elapsedSeconds: 30 }).ring;
    assert.ok((next.seen ?? 0) >= current.seen, String(seconds));
    current = next;
  }
});

test('a tend that changes no key returns the same object, also with elapsed time below the next deletion', () => {
  const { ring } = tendRing(createRing(), NOW);
  assert.equal(tendRing(ring, NOW, { elapsedSeconds: 1 }).ring, ring);
  assert.equal(tendRing(ring, NOW - 30).ring, ring);
  assert.throws(() => tendRing(ring, NOW, { elapsedSeconds: -1 }), RangeError);
  assert.throws(() => tendRing(ring, NOW, { elapsedSeconds: NaN }), RangeError);
});

test('before the chains origin a tend returns the ring unchanged, and near it adds nothing below the origin', () => {
  const ring = createRing();
  assert.deepEqual(tendRing(ring, ORIGIN_SECONDS - 1), { ring, changed: false });
  const tended = tendRing(ring, NOW).ring;
  assert.equal(tendRing(tended, ORIGIN_SECONDS - 86400).ring, tended);
  const atOrigin = tendRing(ring, ORIGIN_SECONDS).ring;
  for (const cls of CLASSES) {
    const origin = slotAt(ORIGIN_SECONDS, CHAIN_SPECS[cls]);
    assert.ok(Object.keys(atOrigin.keys[cls]).every(slot => Number(slot) >= origin), cls);
    assert.equal(Object.keys(atOrigin.keys[cls]).length, CHAIN_SPECS[cls].leadSlots + 1, cls);
  }
  assert.throws(() => tendRing(ring, NaN), RangeError);
});

test('ringMask: 32 bytes for a held slot, null for a missing one, different per slot, class and nonce', async () => {
  const { ring } = tendRing(createRing(), NOW);
  const slot = slotAt(NOW, CHAIN_SPECS.h);
  const mask = await ringMask(ring, 'h', slot, NONCE);
  assert.equal(mask.length, 32);
  assert.equal(toHex(await ringMask(ring, 'h', slot, NONCE)), toHex(mask));
  assert.notEqual(toHex(await ringMask(ring, 'h', slot + 1, NONCE)), toHex(mask));
  assert.notEqual(toHex(await ringMask(ring, 'h', slot, new Uint8Array(16))), toHex(mask));
  assert.equal(await ringMask(ring, 'h', slot + 1000, NONCE), null);
  assert.equal(await ringMask(null, 'h', slot, NONCE), null);
  const other = { ...ring, keys: { ...ring.keys, h: { [slot]: ring.keys.d[String(slotAt(NOW, CHAIN_SPECS.d))] } } };
  assert.notEqual(toHex(await ringMask(other, 'h', slot, NONCE)), toHex(mask));
});

test('isRing refuses a wrong version, a bad id, a non-32-byte key, a non-integer slot and a missing class', () => {
  const { ring } = tendRing(createRing(), NOW);
  const slot = Object.keys(ring.keys.h)[0];
  const withH = (h) => ({ ...ring, keys: { ...ring.keys, h } });
  assert.equal(isRing(ring), true);
  assert.equal(isRing({ ...ring, v: 2 }), false);
  assert.equal(isRing({ ...ring, v: '1' }), false);
  assert.equal(isRing({ ...ring, id: toBase64(new Uint8Array(15)) }), false);
  assert.equal(isRing(withH({ [slot]: toBase64(new Uint8Array(31)) })), false);
  assert.equal(isRing(withH({ [slot]: toBase64(new Uint8Array(33)) })), false);
  assert.equal(isRing(withH({ [slot]: 'not base64!' })), false);
  for (const name of ['1.5', '-1', 'x', '01', '', '1e3']) assert.equal(isRing(withH({ [name]: ring.keys.h[slot] })), false, name);
  assert.equal(isRing(withH([])), false);
  assert.equal(isRing({ ...ring, keys: { h: {}, d: {} } }), false);
  assert.equal(isRing({ ...ring, keys: { h: {}, d: {}, w: {}, x: {} } }), false);
  for (const value of [null, undefined, 1, 'ring', []]) assert.equal(isRing(value), false);
});

test('isRing accepts a ring with and without seen and refuses a negative, fractional or text seen', () => {
  const { ring } = tendRing(createRing(), NOW);
  const { seen, ...without } = ring;
  assert.equal(isRing(without), true);
  assert.equal(isRing({ ...ring, seen }), true);
  assert.equal(isRing({ ...ring, seen: 0 }), true);
  for (const bad of [-1, '5', 1.5, null, Number.MAX_SAFE_INTEGER + 1]) assert.equal(isRing({ ...ring, seen: bad }), false, String(bad));
});
