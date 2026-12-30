import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createRing, tendRing, ringMask } from '../../js/lib/ring.js';
import { CHAIN_SPECS, CLASSES, FS_EPOCH_SECONDS, FS_ORIGIN_EPOCH, keyDeletionTime } from '../../js/lib/chain.js';
import { DEADLINE_KEY, DEADLINE_NOT_NOW, DEADLINE_GONE, RING_NOT_READY } from '../../js/lib/deadline.js';
import { fromBase64, toBase64 } from '../../js/lib/bytes.js';
import {
  SEALED_RING_BYTES, SEALED_RING_CELLS, SEALED_RING_CELL_BYTES, SEALED_RING_CELL_COUNTS, SEALED_RING_HEADER_BYTES,
  SEALED_RING_IV_BYTES, SEALED_RING_VERSION, openSealedRing, readSealedRing, sealRing, sealedRingCellIndex, sealedRingLive,
} from '../../js/lib/sealedRing.js';

const NOW = FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS + 20 * 86400 + 7 * 3600 + 1234;
const NONCE = Uint8Array.from({ length: 16 }, (_, i) => i);

function deadlineStore({ notNow = () => false, gone = () => false } = {}) {
  const made = new Map();
  const asked = [];
  const keys = async (cls, slot) => {
    asked.push(`${cls}:${slot}`);
    if (notNow(cls, slot)) return { status: DEADLINE_NOT_NOW };
    if (gone(cls, slot)) return { status: DEADLINE_GONE };
    const name = `${cls}:${slot}`;
    if (!made.has(name)) made.set(name, crypto.getRandomValues(new Uint8Array(32)));
    return { status: DEADLINE_KEY, key: made.get(name) };
  };
  return { keys, asked, made };
}

const tended = (at = NOW) => tendRing(createRing(), at).ring;
const liveCount = (ring, at) => CLASSES.reduce((n, cls) => n + Object.keys(ring.keys[cls]).filter((s) => keyDeletionTime(Number(s), CHAIN_SPECS[cls]) > at).length, 0);

test('the file is one fixed size: a 25-byte header and 120 cells of 69 bytes (79 h, 31 d, 10 w)', async () => {
  assert.deepEqual(SEALED_RING_CELL_COUNTS, { h: 79, d: 31, w: 10 });
  assert.equal(SEALED_RING_CELLS, 120);
  assert.equal(SEALED_RING_HEADER_BYTES, 25);
  assert.equal(SEALED_RING_CELL_BYTES, 69);
  assert.equal(SEALED_RING_BYTES, 25 + 120 * 69);
  const store = deadlineStore();
  assert.equal((await sealRing(tended(), store.keys, NOW)).length, SEALED_RING_BYTES);
  assert.equal((await sealRing(createRing(), store.keys, NOW)).length, SEALED_RING_BYTES);
});

test('every live ring key opens again under the same deadline keys, with the ring id and seen kept', async () => {
  const ring = tended();
  const store = deadlineStore();
  const bytes = await sealRing(ring, store.keys, NOW);
  const opened = await openSealedRing(bytes, store.keys, NOW);
  assert.equal(opened.id, ring.id);
  assert.equal(opened.seen, ring.seen);
  assert.deepEqual(opened.keys, ring.keys);
  for (const cls of CLASSES) {
    const slot = Number(Object.keys(ring.keys[cls])[3]);
    assert.deepEqual(await ringMask(opened, cls, slot, NONCE), await ringMask(ring, cls, slot, NONCE));
  }
});

test('each seal draws a fresh IV per cell: sealing the same ring twice gives no repeated IV', async () => {
  const ring = tended();
  const store = deadlineStore();
  const a = readSealedRing(await sealRing(ring, store.keys, NOW));
  const first = await sealRing(ring, store.keys, NOW);
  const second = await sealRing(ring, store.keys, NOW);
  const ivs = new Set();
  for (const bytes of [first, second]) {
    for (const { index } of a.cells) {
      const at = SEALED_RING_HEADER_BYTES + index * SEALED_RING_CELL_BYTES + 9;
      ivs.add(toBase64(bytes.subarray(at, at + SEALED_RING_IV_BYTES)));
    }
  }
  assert.equal(ivs.size, 2 * a.cells.length);
});

test('a cell is bound to its ring id, class and slot: a changed id or a moved cell opens nothing', async () => {
  const ring = tended();
  const store = deadlineStore();
  const bytes = await sealRing(ring, store.keys, NOW);
  const otherId = bytes.slice();
  otherId[1] ^= 1;
  const reopened = await openSealedRing(otherId, store.keys, NOW);
  assert.deepEqual(reopened.keys, { h: {}, d: {}, w: {} });
  const header = readSealedRing(bytes);
  const [a, b] = header.cells.filter((c) => c.cls === 'h');
  const swapped = bytes.slice();
  const at = (i) => SEALED_RING_HEADER_BYTES + i * SEALED_RING_CELL_BYTES + 9;
  const cellA = bytes.slice(at(a.index), at(a.index) + SEALED_RING_CELL_BYTES - 9);
  swapped.set(bytes.subarray(at(b.index), at(b.index) + SEALED_RING_CELL_BYTES - 9), at(a.index));
  swapped.set(cellA, at(b.index));
  const opened = await openSealedRing(swapped, store.keys, NOW);
  assert.equal(opened.keys.h[String(a.slot)], undefined);
  assert.equal(opened.keys.h[String(b.slot)], undefined);
});

test('the seal key is not the deadline key\'s held-key seal: a cell does not open under a different label', async () => {
  const ring = tended();
  const store = deadlineStore();
  const bytes = await sealRing(ring, store.keys, NOW);
  const cell = readSealedRing(bytes).cells[0];
  const at = SEALED_RING_HEADER_BYTES + cell.index * SEALED_RING_CELL_BYTES;
  const raw = store.made.get(`${cell.cls}:${cell.slot}`);
  const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['decrypt']);
  await assert.rejects(crypto.subtle.decrypt({ name: 'AES-GCM', iv: bytes.subarray(at + 9, at + 21) }, key, bytes.subarray(at + 21, at + SEALED_RING_CELL_BYTES)));
});

test('a "not now" for any live slot refuses the seal and the open, after asking every live slot', async () => {
  const ring = tended();
  const late = deadlineStore({ notNow: (cls, slot) => cls === 'w' && slot === Number(Object.keys(ring.keys.w).at(-1)) });
  await assert.rejects(sealRing(ring, late.keys, NOW), (error) => error.code === RING_NOT_READY);
  assert.equal(late.asked.length, liveCount(ring, NOW));
  const store = deadlineStore();
  const bytes = await sealRing(ring, store.keys, NOW);
  const opening = deadlineStore({ notNow: (cls) => cls === 'd' });
  await assert.rejects(openSealedRing(bytes, opening.keys, NOW), (error) => error.code === RING_NOT_READY);
});

test('a deadline key already gone leaves its cell empty, and the rest still seal', async () => {
  const ring = tended();
  const goneSlot = Number(Object.keys(ring.keys.d)[0]);
  const store = deadlineStore({ gone: (cls, slot) => cls === 'd' && slot === goneSlot });
  const bytes = await sealRing(ring, store.keys, NOW);
  const header = readSealedRing(bytes);
  assert.equal(header.cells.length, liveCount(ring, NOW) - 1);
  assert.equal(header.cells.some((c) => c.cls === 'd' && c.slot === goneSlot), false);
});

test('slots past their deadline are neither asked, sealed nor opened; the file is dead once every deadline has passed', async () => {
  const ring = tended();
  const later = NOW + 3 * 3600;
  const store = deadlineStore();
  const bytes = await sealRing(ring, store.keys, later);
  assert.equal(store.asked.length, liveCount(ring, later));
  assert.ok(liveCount(ring, later) < liveCount(ring, NOW));
  assert.equal(readSealedRing(bytes).cells.length, liveCount(ring, later));
  assert.equal(sealedRingLive(bytes, later), true);
  const lastDeadline = Math.max(...CLASSES.flatMap((cls) => Object.keys(ring.keys[cls]).map((s) => keyDeletionTime(Number(s), CHAIN_SPECS[cls]))));
  assert.equal(sealedRingLive(bytes, lastDeadline - 1), true);
  assert.equal(sealedRingLive(bytes, lastDeadline), false);
  const after = deadlineStore();
  const opened = await openSealedRing(bytes, after.keys, lastDeadline);
  assert.equal(after.asked.length, 0);
  assert.deepEqual(opened.keys, { h: {}, d: {}, w: {} });
});

test('readSealedRing: the public header and the sealed cells; null for a wrong size, version or misplaced slot', async () => {
  const ring = tended();
  const bytes = await sealRing(ring, deadlineStore().keys, NOW);
  const header = readSealedRing(bytes);
  assert.equal(header.id, ring.id);
  assert.equal(header.seen, ring.seen);
  assert.equal(header.cells.length, liveCount(ring, NOW));
  for (const { cls, slot, index } of header.cells) assert.equal(index, sealedRingCellIndex(cls, slot));
  assert.equal(readSealedRing(bytes.subarray(1)), null);
  const version = bytes.slice();
  version[0] = SEALED_RING_VERSION + 1;
  assert.equal(readSealedRing(version), null);
  const misplaced = bytes.slice();
  const { index } = header.cells[0];
  const slotAt = SEALED_RING_HEADER_BYTES + index * SEALED_RING_CELL_BYTES + 1;
  new DataView(misplaced.buffer).setBigUint64(slotAt, new DataView(bytes.buffer).getBigUint64(slotAt) + 1n);
  assert.equal(readSealedRing(misplaced), null);
  assert.equal(sealedRingLive(misplaced, NOW), false);
  assert.equal(await openSealedRing(misplaced, deadlineStore().keys, NOW), null);
});

test('sealRing refuses what is not a ring, and two live slots of one class in one cell', async () => {
  await assert.rejects(sealRing({ v: 1 }, deadlineStore().keys, NOW), TypeError);
  const ring = tended();
  const first = Number(Object.keys(ring.keys.w)[0]);
  const crowded = { ...ring, keys: { ...ring.keys, w: { ...ring.keys.w, [first + SEALED_RING_CELL_COUNTS.w]: ring.keys.w[first] } } };
  await assert.rejects(sealRing(crowded, deadlineStore().keys, NOW), RangeError);
  assert.equal(fromBase64(ring.id).length, 16);
});
