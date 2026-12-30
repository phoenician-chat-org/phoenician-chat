import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  DEADLINE_KEY, DEADLINE_NOT_NOW, DEADLINE_GONE, DEADLINE_EXPIRED, RING_MARK_BYTES,
  askDeadlineKey, effectiveTime, deadlinePassed, deadlineAlias, parseDeadlineAlias,
  createRingMark, isRingMark, encodeRingMark, decodeRingMark, markMade, tendDeadlineKeys, deadlineKeysToDelete,
  ringResetDue, startRingMark, createDeadlineKeyCache,
} from '../../js/lib/deadline.js';
import { CHAIN_SPECS, CLASSES, FS_EPOCH_SECONDS, slotAt, keyDeletionTime } from '../../js/lib/chain.js';

const NOW = 20800 * FS_EPOCH_SECONDS + 5 * 3600 + 123;
const DAY = FS_EPOCH_SECONDS;

function madeThrough(mark, nowSeconds) {
  let next = mark;
  for (const { cls, slot } of tendDeadlineKeys(next, nowSeconds).make) next = markMade(next, cls, slot);
  return next;
}

test('askDeadlineKey passes on key, gone and expired, and turns anything else into "not now"', async () => {
  const key = new Uint8Array(32).fill(9);
  assert.deepEqual(await askDeadlineKey(async () => ({ status: DEADLINE_KEY, key }), 'h', 1), { status: DEADLINE_KEY, key });
  assert.deepEqual(await askDeadlineKey(async () => ({ status: DEADLINE_GONE }), 'h', 1), { status: DEADLINE_GONE });
  assert.deepEqual(await askDeadlineKey(async () => ({ status: DEADLINE_EXPIRED }), 'h', 1), { status: DEADLINE_EXPIRED });
  for (const answer of [null, 'key', { status: 'fresh' }, { status: DEADLINE_KEY }, { status: DEADLINE_KEY, key: new Uint8Array(31) }]) {
    assert.equal((await askDeadlineKey(async () => answer, 'h', 1)).status, DEADLINE_NOT_NOW);
  }
  assert.equal((await askDeadlineKey(async () => { throw new Error('io'); }, 'h', 1)).status, DEADLINE_NOT_NOW);
});

test('the effective time never falls below the highest time seen', () => {
  const mark = { ...createRingMark(), seen: NOW };
  assert.equal(effectiveTime(mark, NOW - 3600), NOW);
  assert.equal(effectiveTime(mark, NOW - 3600, 600), NOW + 600);
  assert.equal(effectiveTime(mark, NOW + 60), NOW + 60);
  assert.throws(() => effectiveTime(mark, NOW, -1), RangeError);
});

test('aliases name g, class and slot, and parse back; anything else is not an alias', () => {
  assert.equal(deadlineAlias(3, 'd', 499200), 'rk-3-d-499200');
  assert.deepEqual(parseDeadlineAlias('rk-3-d-499200'), { g: 3, cls: 'd', slot: 499200 });
  for (const name of ['rk-3-x-1', 'rk-03-d-1', 'rk--1-d-1', 'ringkey-1', 'rk-1-d-1 ', null]) assert.equal(parseDeadlineAlias(name), null);
  assert.throws(() => deadlineAlias(-1, 'd', 1), RangeError);
});

test('ring-mark: a fixed-size encoding that round-trips; any damage reads as no mark', () => {
  const mark = madeThrough({ ...createRingMark(2), seen: NOW }, NOW);
  const bytes = encodeRingMark(mark);
  assert.equal(bytes.length, RING_MARK_BYTES);
  assert.deepEqual(decodeRingMark(bytes), mark);
  assert.equal(encodeRingMark(createRingMark()).length, RING_MARK_BYTES);
  assert.equal(decodeRingMark(bytes.subarray(1)), null);
  const damaged = bytes.slice();
  damaged[0] = 9;
  assert.equal(decodeRingMark(damaged), null);
  assert.equal(isRingMark({ ...mark, made: { h: 1, d: 1 } }), false);
});

test('a slot at or below "highest made" is never made again', () => {
  const mark = markMade(createRingMark(), 'h', 10);
  assert.throws(() => markMade(mark, 'h', 10), RangeError);
  assert.throws(() => markMade(mark, 'h', 9), RangeError);
  assert.equal(markMade(mark, 'h', 11).made.h, 11);
  const tended = madeThrough(mark, NOW);
  assert.ok(tendDeadlineKeys(tended, NOW).make.length === 0);
});

test('a tend makes each class in slot order, up to now plus the lead, with no gaps', () => {
  const { make } = tendDeadlineKeys(createRingMark(), NOW);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const slots = make.filter((entry) => entry.cls === cls).map((entry) => entry.slot);
    slots.forEach((slot, index) => index && assert.equal(slot, slots[index - 1] + 1));
    assert.equal(slots.at(-1), slotAt(NOW, spec) + spec.leadSlots);
    assert.ok(slots.every((slot) => !deadlinePassed(cls, slot, NOW)));
  }
});

test('the keys made depend only on the mark and the time', () => {
  const quiet = madeThrough(createRingMark(), NOW);
  const busy = madeThrough(createRingMark(), NOW);
  assert.deepEqual(tendDeadlineKeys(quiet, NOW + DAY).make, tendDeadlineKeys(busy, NOW + DAY).make);
  assert.equal(tendDeadlineKeys.length, 2);
});

test('a day of tends every ten minutes makes about 169 keys', () => {
  let mark = madeThrough(createRingMark(), NOW);
  let made = 0;
  for (let at = NOW + 600; at <= NOW + DAY; at += 600) {
    made += tendDeadlineKeys(mark, at).make.length;
    mark = madeThrough(mark, at);
  }
  assert.equal(made, 144 + 24 + 1);
});

test('clock back: a tend with an earlier wall clock makes nothing and keeps the highest time seen', () => {
  const mark = madeThrough({ ...createRingMark(), seen: NOW }, NOW);
  const back = tendDeadlineKeys(mark, NOW - 6 * 3600);
  assert.equal(back.make.length, 0);
  assert.equal(back.mark.seen, NOW);
  assert.equal(back.effective, NOW);
});

test('pause longer than every lead: the tend skips slots already expired and makes the live ones', () => {
  const mark = madeThrough(createRingMark(), NOW);
  const later = NOW + 20 * DAY;
  const { make } = tendDeadlineKeys(mark, later);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const slots = make.filter((entry) => entry.cls === cls).map((entry) => entry.slot);
    assert.equal(slots[0], slotAt(later, spec) - spec.graceSlots);
    assert.ok(slots.every((slot) => !deadlinePassed(cls, slot, later)));
  }
});

test('keys to delete are the expired ones and every key of an older g', () => {
  const mark = createRingMark(4);
  const spec = CHAIN_SPECS.h;
  const now = slotAt(NOW, spec);
  const present = [
    { g: 4, cls: 'h', slot: now },
    { g: 4, cls: 'h', slot: now - spec.graceSlots - 1 },
    { g: 3, cls: 'h', slot: now + 1 },
  ];
  assert.deepEqual(deadlineKeysToDelete(present, mark, NOW), present.slice(1));
  assert.ok(keyDeletionTime(now - spec.graceSlots - 1, spec) <= NOW);
});

test('the reset branch runs only when the ring and ring-mark are both absent and a head exists', () => {
  assert.equal(ringResetDue({ ringPresent: false, markPresent: false, headExists: true }), true);
  assert.equal(ringResetDue({ ringPresent: true, markPresent: false, headExists: true }), false);
  assert.equal(ringResetDue({ ringPresent: false, markPresent: true, headExists: true }), false);
  assert.equal(ringResetDue({ ringPresent: false, markPresent: false, headExists: false }), false);
});

test('ring-mark read, unreadable, damaged, absent with keys, absent without keys', () => {
  const mark = madeThrough({ ...createRingMark(1), seen: NOW }, NOW);
  assert.deepEqual(startRingMark({ markBytes: encodeRingMark(mark), nowSeconds: NOW }), { branch: 'read', mark });
  assert.equal(startRingMark({ markReadable: false, nowSeconds: NOW }).branch, DEADLINE_NOT_NOW);
  assert.equal(startRingMark({ markBytes: new Uint8Array(3), nowSeconds: NOW }).branch, DEADLINE_NOT_NOW);

  const present = [{ g: 1, cls: 'h', slot: 50 }, { g: 1, cls: 'h', slot: 52 }, { g: 0, cls: 'd', slot: 99 }, { g: 1, cls: 'w', slot: 7 }];
  const rebuilt = startRingMark({ present, headExists: true, nowSeconds: NOW + 5 });
  assert.equal(rebuilt.branch, 'rebuilt');
  assert.deepEqual(rebuilt.mark.made, { h: 52, d: null, w: 7 });
  assert.equal(rebuilt.mark.g, 1);
  assert.equal(rebuilt.mark.seen, NOW + 5);

  const reset = startRingMark({ headExists: true, nowSeconds: NOW });
  assert.equal(reset.branch, 'reset');
  for (const cls of CLASSES) assert.equal(reset.mark.made[cls], slotAt(NOW, CHAIN_SPECS[cls]) + CHAIN_SPECS[cls].leadSlots);
  assert.equal(tendDeadlineKeys(reset.mark, NOW).make.length, 0);

  assert.equal(startRingMark({ ringPresent: true, headExists: true, nowSeconds: NOW }).branch, DEADLINE_NOT_NOW);
  assert.deepEqual(startRingMark({ nowSeconds: NOW }), { branch: 'fresh', mark: createRingMark(0) });
});

test('the key cache forgets and wipes a key at deletion, and every key at clear', () => {
  const cache = createDeadlineKeyCache();
  const a = new Uint8Array(32).fill(1);
  const b = new Uint8Array(32).fill(2);
  cache.put(0, 'h', 1, a);
  cache.put(0, 'd', 2, b);
  assert.equal(cache.get(0, 'h', 1), a);
  cache.forget(0, 'h', 1);
  assert.equal(cache.get(0, 'h', 1), null);
  assert.ok(a.every((byte) => byte === 0));
  cache.clear();
  assert.equal(cache.size, 0);
  assert.ok(b.every((byte) => byte === 0));
});
