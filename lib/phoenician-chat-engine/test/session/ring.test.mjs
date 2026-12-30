import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { openRing, RING_LOCK_FILE } from '../../src/session/ring.js';
import { RING_FILE, RING_TEND_INTERVAL_MS } from '../../src/session/session.js';
import { isRing } from '../../lib/phoenician-core/js/lib/ring.js';
import { CHAIN_SPECS } from '../../lib/phoenician-core/js/lib/chain.js';
import { tempDir, toxLikeDriver } from '../helpers.mjs';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const ringFile = (dataDir) => path.join(dataDir, RING_FILE);
const readRing = async (dataDir) => JSON.parse(await fs.readFile(ringFile(dataDir), 'utf8'));
const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);

test('the ring file name and the tending interval', () => {
  assert.equal(RING_FILE, 'ring.json');
  assert.equal(RING_TEND_INTERVAL_MS, 60_000);
});

const DAMAGED = {
  missing: null,
  empty: '',
  truncated: '{"v":1,"id":"',
  'not JSON': 'not a ring at all',
  'not a ring': JSON.stringify({ v: 2, id: 'x', keys: {} }),
};

for (const [name, contents] of Object.entries(DAMAGED)) {
  test(`a ${name} ring.json gives a working ring and openProfiles resolves`, async (t) => {
    const dataDir = await tempDir(t);
    if (contents !== null) await fs.writeFile(ringFile(dataDir), contents);
    const profiles = await openSlotProfiles(dataDir, { drivers: [toxLikeDriver()], now: () => NOW });
    t.after(() => profiles.close());
    const stored = await readRing(dataDir);
    assert.ok(isRing(stored));
    for (const cls of ['h', 'd', 'w']) {
      const { graceSlots, leadSlots } = CHAIN_SPECS[cls];
      assert.equal(Object.keys(stored.keys[cls]).length, graceSlots + leadSlots + 1, cls);
    }
    const session = await profiles.create({ normalPin: 'normal-pin-1', name: 'Me' });
    assert.deepEqual(session.ring.get(), stored);
    session.lock();
  });
}

test('two rings on one directory tending at the same time end with one file both read back equal', async (t) => {
  const dataDir = await tempDir(t);
  const [a, b] = await Promise.all([openRing(dataDir), openRing(dataDir)]);
  assert.notEqual(a.get().id, b.get().id);
  await Promise.all([a.tend(NOW), b.tend(NOW)]);
  const stored = await readRing(dataDir);
  assert.deepEqual(a.get(), stored);
  assert.deepEqual(b.get(), stored);
  await assert.rejects(fs.access(path.join(dataDir, RING_LOCK_FILE)));
});

test('a tend at an unchanged slot writes nothing', async (t) => {
  const dataDir = await tempDir(t);
  const ring = await openRing(dataDir);
  assert.equal(await ring.tend(NOW), true);
  const before = await fs.readFile(ringFile(dataDir));
  const { mtimeMs } = await fs.stat(ringFile(dataDir));
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.equal(await ring.tend(NOW + 1000), false);
  assert.ok(before.equals(await fs.readFile(ringFile(dataDir))));
  assert.equal((await fs.stat(ringFile(dataDir))).mtimeMs, mtimeMs);
});

test('a tend past a slot boundary deletes the expired keys from the file', async (t) => {
  const dataDir = await tempDir(t);
  const ring = await openRing(dataDir);
  await ring.tend(NOW);
  const spec = CHAIN_SPECS.h;
  const oldest = Math.min(...Object.keys((await readRing(dataDir)).keys.h).map(Number));
  assert.equal(await ring.tend(NOW + spec.slotSeconds * 1000), true);
  const after = await readRing(dataDir);
  assert.equal(String(oldest) in after.keys.h, false);
  assert.deepEqual(ring.get(), after);
});

test('a tend that cannot take the lock skips this round and writes nothing', async (t) => {
  const dataDir = await tempDir(t);
  await fs.writeFile(path.join(dataDir, RING_LOCK_FILE), '');
  const ring = await openRing(dataDir, null, { lockWaitMs: 20 });
  assert.equal(await ring.tend(NOW), false);
  await assert.rejects(fs.access(ringFile(dataDir)));
});

test('a ring replaced on disk by another process is the one a tend keeps', async (t) => {
  const dataDir = await tempDir(t);
  const first = await openRing(dataDir);
  await first.tend(NOW);
  await fs.rm(ringFile(dataDir));
  const second = await openRing(dataDir);
  await second.tend(NOW);
  await first.tend(NOW);
  assert.deepEqual(first.get(), second.get());
});

test('a closed ring tends no more', async (t) => {
  const dataDir = await tempDir(t);
  const ring = await openRing(dataDir);
  ring.close();
  assert.equal(await ring.tend(NOW), false);
  await assert.rejects(fs.access(ringFile(dataDir)));
});

const HOUR_MS = 60 * 60 * 1000;

test('with the Keystore, any number of completed tends leave exactly one ring key and touch no history key', async (t) => {
  const hardware = createFakeHardware();
  hardware.prepare();
  const dataDir = await tempDir(t);
  const ring = await openRing(dataDir, hardware);
  for (let step = 0; step < 5; step += 1) {
    await ring.tend(NOW + step * HOUR_MS);
    assert.equal(hardware.ringAliases().length, 1, `after tend ${step}`);
  }
  assert.deepEqual(hardware.historyAliases(), []);
  const file = await readRing(dataDir);
  assert.equal(file.hw, 1);
  assert.equal(isRing(file), false, 'the file holds no readable ring');
  ring.close();
});

test('with the Keystore, a ring.json copied before a tend no longer opens after it and gives a fresh ring', async (t) => {
  const hardware = createFakeHardware();
  hardware.prepare();
  const dataDir = await tempDir(t);
  const first = await openRing(dataDir, hardware);
  await first.tend(NOW);
  const oldId = first.get().id;
  const oldCopy = await fs.readFile(ringFile(dataDir));
  await first.tend(NOW + 2 * HOUR_MS);
  first.close();
  await fs.writeFile(ringFile(dataDir), oldCopy);
  const reopened = await openRing(dataDir, hardware);
  assert.notEqual(reopened.get().id, oldId);
  reopened.close();
});

test('with the Keystore, a crash after the rename and before the commit leaves a ring that opens, and the next commit removes the spare key', async (t) => {
  const hardware = createFakeHardware();
  hardware.prepare();
  const dataDir = await tempDir(t);
  const ring = await openRing(dataDir, hardware);
  await ring.tend(NOW);
  const realCommit = hardware.ring.commit;
  hardware.ring.commit = () => {};
  await ring.tend(NOW + 2 * HOUR_MS);
  hardware.ring.commit = realCommit;
  ring.close();
  assert.equal(hardware.ringAliases().length, 2, 'the crash left a spare key');
  const reopened = await openRing(dataDir, hardware);
  assert.equal(reopened.get().id, ring.get().id, 'the renamed file opens');
  await reopened.tend(NOW + 4 * HOUR_MS);
  assert.equal(hardware.ringAliases().length, 1);
  reopened.close();
});

test('with the Keystore, a plain ring.json is not trusted: a fresh ring, written sealed', async (t) => {
  const hardware = createFakeHardware();
  hardware.prepare();
  const dataDir = await tempDir(t);
  const plain = await openRing(dataDir);
  await plain.tend(NOW);
  const plainId = plain.get().id;
  plain.close();
  const sealed = await openRing(dataDir, hardware);
  assert.notEqual(sealed.get().id, plainId);
  await sealed.tend(NOW);
  assert.equal((await readRing(dataDir)).hw, 1);
  sealed.close();
});

test('with the wall clock set back a day and running time advanced, a tend still deletes on schedule', async (t) => {
  const dataDir = await tempDir(t);
  let running = 0;
  const ring = await openRing(dataDir, null, { monotonic: () => running });
  t.after(() => ring.close());
  const start = Date.UTC(2027, 0, 1, 12);
  await ring.tend(start);
  const spec = CHAIN_SPECS.h;
  const oldest = Math.min(...Object.keys(ring.get().keys.h).map(Number));
  const deletion = (oldest + 1 + spec.graceSlots) * spec.slotSeconds;
  const back = start - 24 * 60 * 60 * 1000;
  running += (deletion - Math.floor(start / 1000) - 1) * 1000;
  await ring.tend(back);
  assert.ok(String(oldest) in ring.get().keys.h, 'not yet');
  running += 2000;
  await ring.tend(back);
  assert.ok(!(String(oldest) in ring.get().keys.h), 'deleted on running time');
  assert.ok(ring.get().seen >= deletion);
});

test('reset writes a fresh ring with a new id and no mark, and a tend in another handle ends with it', async (t) => {
  const dataDir = await tempDir(t);
  const first = await openRing(dataDir);
  const other = await openRing(dataDir);
  t.after(() => { first.close(); other.close(); });
  await first.tend(NOW);
  const before = first.get();
  assert.ok(Object.keys(before.keys.h).length > 0);
  const fresh = await first.reset();
  assert.notEqual(fresh.id, before.id);
  assert.equal(fresh.seen, undefined);
  assert.equal((await readRing(dataDir)).id, fresh.id);
  await other.tend(NOW);
  assert.equal(other.get().id, fresh.id, 'the other handle adopts the reset ring');
  assert.ok(isRing(other.get()));
});
