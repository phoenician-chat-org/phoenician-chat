import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { fitHistory } from '../../src/session/session.js';
import {
  IMAGE_CELLS, IMAGE_CELL_BYTES, imageCellsPath, ensureImageCells,
} from '../../src/session/imageCells.js';
import { newMediaId } from '../../lib/phoenician-core/js/core/media.js';
import { tempDir, toxLikeDriver } from '../helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const NORMAL = 'correct horse 1';
const DURESS = 'duress horse 2';
const KEY = Buffer.alloc(32, 7).toString('base64');

const imageEntry = (at, cell, c = 'contact-1') => ({
  c, d: 'in', at, i: {
    id: newMediaId(), mime: 'image/png', b: 120, w: 10, h: 8, k: KEY, ...(cell === undefined ? {} : { cell, z: 200 }),
  },
});

function steppingClock() {
  let t = Date.now();
  return () => {
    t += 1;
    return t;
  };
}

async function newSession(t, { halves = ['direct'] } = {}) {
  const dataDir = await tempDir(t);
  const profiles = await openSlotProfiles(dataDir, { drivers: [toxLikeDriver()], halves, now: steppingClock() });
  t.after(() => profiles.close());
  const session = await profiles.create({ normalPin: NORMAL, duressPin: DURESS, name: 'Work' });
  return { dataDir, profiles, session };
}

const cellBytes = async (dataDir, slotId, cell) => {
  const file = await fs.readFile(imageCellsPath(dataDir, slotId));
  return file.subarray(cell * IMAGE_CELL_BYTES, (cell + 1) * IMAGE_CELL_BYTES);
};

test('a new profile has a cell file of IMAGE_CELLS cells, readable only by its owner', async (t) => {
  const { dataDir, session } = await newSession(t);
  const stat = await fs.stat(imageCellsPath(dataDir, session.slotId));
  assert.equal(stat.size, IMAGE_CELLS * IMAGE_CELL_BYTES);
  assert.equal(IMAGE_CELLS, 32);
  if (process.platform !== 'win32') assert.equal(stat.mode & 0o777, 0o600);
  session.lock();
});

test('a written cell reads back at its length; a wiped one reads other bytes', async (t) => {
  const { session } = await newSession(t);
  const blob = new Uint8Array(5000).map((_, i) => i % 251);
  const largest = new Uint8Array(IMAGE_CELL_BYTES).fill(9);
  await session.imageCells.write(3, blob);
  await session.imageCells.write(31, largest);
  assert.deepEqual(await session.imageCells.read(3, blob.length), blob);
  assert.deepEqual(await session.imageCells.read(31, largest.length), largest);
  await session.imageCells.wipe(3);
  assert.notDeepEqual(await session.imageCells.read(3, blob.length), blob);
  await assert.rejects(session.imageCells.write(32, blob), RangeError);
  await assert.rejects(session.imageCells.write(0, new Uint8Array(IMAGE_CELL_BYTES + 1)), RangeError);
  await assert.rejects(session.imageCells.write(0, new Uint8Array(0)), RangeError);
  session.lock();
});

test('a read without a length, or with one no cell could hold, reads as nothing', async (t) => {
  const { session } = await newSession(t);
  await session.imageCells.write(2, new Uint8Array(100).fill(1));
  for (const length of [undefined, 0, -1, 1.5, IMAGE_CELL_BYTES + 1]) assert.equal(await session.imageCells.read(2, length), null);
  session.lock();
});

const usedLooking = (cell) => cell.readUInt32BE(0) > 0 && cell.readUInt32BE(0) <= IMAGE_CELL_BYTES;

test('the start of a cell does not tell a written cell from an unused or wiped one', async (t) => {
  const { dataDir, session } = await newSession(t);
  const sealedLike = () => crypto.getRandomValues(new Uint8Array(4096));
  for (let cell = 0; cell < IMAGE_CELLS; cell += 1) await session.imageCells.write(cell, sealedLike());
  let looking = 0;
  for (let cell = 0; cell < IMAGE_CELLS; cell += 1) if (usedLooking(await cellBytes(dataDir, session.slotId, cell))) looking += 1;
  assert.ok(looking <= 1, `${looking} of ${IMAGE_CELLS} written cells start with a plausible length`);
  session.lock();
});

test('33 claims by one conversation with nothing saved take every cell once, then its oldest claim, cell 0', async (t) => {
  const { session } = await newSession(t);
  const claimed = Array.from({ length: IMAGE_CELLS + 1 }, () => session.imageCells.claim('contact-1'));
  assert.deepEqual(claimed.slice(0, IMAGE_CELLS), Array.from({ length: IMAGE_CELLS }, (_, i) => i));
  assert.equal(claimed[IMAGE_CELLS], 0);
  assert.equal(session.imageCells.claim('contact-1'), 1);
  session.lock();
});

test('a claim skips cells the saved history names and, when all are taken, reuses the oldest entry of the same conversation', async (t) => {
  const { session } = await newSession(t);
  await session.saveHistory({ v: 1, messages: [imageEntry(500, 0), imageEntry(100, 2), imageEntry(300, 1)] });
  assert.equal(session.imageCells.claim('contact-1'), 3);
  for (let i = 4; i < IMAGE_CELLS; i += 1) assert.equal(session.imageCells.claim('contact-1'), i);
  assert.equal(session.imageCells.claim('contact-1'), 2);
  assert.equal(session.imageCells.claim('contact-1'), 1);
  session.lock();
});

test('with every cell taken, a conversation gets only a cell of its own: a cell of another conversation is never claimed', async (t) => {
  const { session } = await newSession(t);
  await session.saveHistory({ v: 1, messages: [imageEntry(100, 0, 'contact-2'), imageEntry(900, 1, 'contact-1')] });
  for (let i = 2; i < IMAGE_CELLS; i += 1) assert.equal(session.imageCells.claim('contact-1'), i);
  assert.equal(session.imageCells.claim('contact-3'), null);
  assert.equal(session.imageCells.claim('contact-2'), 0);
  const next = Array.from({ length: IMAGE_CELLS }, () => session.imageCells.claim('contact-1'));
  assert.ok(!next.includes(0) && !next.includes(null));
  session.lock();
});

test('a wiped cell is free to claim again', async (t) => {
  const { session } = await newSession(t);
  assert.equal(session.imageCells.claim('contact-1'), 0);
  assert.equal(session.imageCells.claim('contact-1'), 1);
  await session.imageCells.wipe(0);
  assert.equal(session.imageCells.claim('contact-2'), 0);
  session.lock();
});

test('the Direct and Tor halves share the claims, so they never get the same cell', async (t) => {
  const { session } = await newSession(t, { halves: ['direct', 'tor'] });
  const direct = session.forHalf('direct').imageCells;
  const tor = session.forHalf('tor').imageCells;
  const cells = [direct.claim('contact-1'), tor.claim('contact-2'), direct.claim('contact-1'), tor.claim('contact-2')];
  assert.equal(new Set(cells).size, cells.length);
  session.lock();
});

test('a write after lock, or still queued when the profile locks, changes nothing and does not throw', async (t) => {
  const { dataDir, session } = await newSession(t);
  const before = Buffer.from(await cellBytes(dataDir, session.slotId, 4));
  const queued = session.imageCells.write(4, new Uint8Array(100).fill(1));
  session.lock();
  await queued;
  await session.imageCells.write(4, new Uint8Array(100).fill(2));
  await session.imageCells.wipe(4);
  assert.equal(await session.imageCells.read(4, 100), null);
  assert.deepEqual(Buffer.from(await cellBytes(dataDir, session.slotId, 4)), before);
});

test('destroy removes the cell file', async (t) => {
  const { dataDir, session } = await newSession(t);
  await session.imageCells.write(0, new Uint8Array(10).fill(3));
  const result = await session.destroy(NORMAL);
  assert.equal(result.outcome, 'deleted');
  await assert.rejects(fs.stat(imageCellsPath(dataDir, session.slotId)), { code: 'ENOENT' });
});

test('ensureImageCells leaves a whole file alone and remakes a short or missing one', async (t) => {
  const dataDir = await tempDir(t);
  const file = imageCellsPath(dataDir, 'slot-1');
  assert.equal(await ensureImageCells(dataDir, 'slot-1'), true);
  const first = await fs.readFile(file);
  assert.equal(await ensureImageCells(dataDir, 'slot-1'), false);
  assert.deepEqual(await fs.readFile(file), first);
  await fs.truncate(file, 100);
  assert.equal(await ensureImageCells(dataDir, 'slot-1'), true);
  assert.equal((await fs.stat(file)).size, IMAGE_CELLS * IMAGE_CELL_BYTES);
  await fs.rm(file);
  assert.equal(await ensureImageCells(dataDir, 'slot-1'), true);
  assert.equal((await fs.stat(file)).size, IMAGE_CELLS * IMAGE_CELL_BYTES);
});

test('fitHistory keeps a whole image entry and drops a bad key, cell 32 or a second body kind', () => {
  const good = imageEntry(10, 4);
  const bad = [
    { ...good, i: { ...good.i, k: 'short' } },
    { ...good, i: { ...good.i, cell: IMAGE_CELLS } },
    { ...good, i: { ...good.i, cell: -1 } },
    { ...good, i: { ...good.i, z: 0 } },
    { ...good, i: { ...good.i, z: IMAGE_CELL_BYTES + 1 } },
    { ...good, i: { ...good.i, mime: 'image/gif' } },
    { ...good, i: { ...good.i, id: '../etc' } },
    { ...good, i: { ...good.i, w: 0 } },
    { ...good, w: 'AAAA', x: 1 },
    { ...good, r: { target: 'x', gesture: 'thumbs-up' } },
  ];
  const uncelled = imageEntry(11);
  const kept = fitHistory({ v: 1, messages: [good, uncelled, ...bad] }).messages;
  assert.deepEqual(kept, [good, uncelled]);
  assert.deepEqual(fitHistory({ v: 1, messages: [{ ...good, i: { ...good.i, extra: 'x' } }] }).messages[0].i, good.i);
  const { cell, z, ...neither } = good.i;
  assert.deepEqual(fitHistory({ v: 1, messages: [{ ...good, i: { ...neither, cell } }] }).messages[0].i, neither);
});
