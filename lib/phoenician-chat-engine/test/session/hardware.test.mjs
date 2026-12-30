import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { openRing } from '../../src/session/ring.js';
import { tempDir, DRIVER_BUILDS, slotPath } from '../helpers.mjs';
import { createFakeHardware, DECOY_ALIAS, PIN_ALIAS } from '../helpers/fakeHardware.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const NORMAL = 'normal pin 1';
const DURESS = 'duress pin 2';
const RING_SLOT_MS = 600_000;
const MID_SLOT_MS = Math.floor(Date.now() / RING_SLOT_MS) * RING_SLOT_MS + RING_SLOT_MS / 2;
const entry = (i) => ({
  c: 'contact-1', d: 'in', w: Buffer.alloc(80, i).toString('base64'), at: 1_700_000_000_000 + i, x: 1_900_000_000_000,
});

for (const [buildName, makeDrivers] of Object.entries(DRIVER_BUILDS)) {
  async function setUp(t, hardware, setUpAt = MID_SLOT_MS) {
    const drivers = makeDrivers();
    const dataDir = await tempDir(t);
    const profiles = await openSlotProfiles(dataDir, { drivers, hardware, now: () => setUpAt });
    const session = await profiles.create({ normalPin: NORMAL, duressPin: DURESS });
    return {
      drivers, dataDir, profiles, session, hardware, path: slotPath(dataDir, session.slotId),
    };
  }

  async function unlockOnce(env, pin, unlockAt = MID_SLOT_MS) {
    const profiles = await openSlotProfiles(env.dataDir, { drivers: env.drivers, hardware: env.hardware, now: () => unlockAt });
    try {
      const { session } = await profiles.unlock(pin);
      const { messages } = session.history;
      session.lock();
      return messages;
    } finally {
      await profiles.close();
    }
  }

  async function closeEnv(env) {
    env.session.lock();
    await env.profiles.close();
  }

  test(`${buildName}: history round-trips inside the hardware envelope, and only the newest key is kept`, async (t) => {
    const env = await setUp(t, createFakeHardware());
    await env.session.saveHistory({ v: 1, messages: [entry(1), entry(2)] });
    await closeEnv(env);
    const doc = JSON.parse(await fs.readFile(env.path, 'utf8'));
    assert.deepEqual(Object.keys(doc.history), ['env', 'iv', 'ciphertext']);
    assert.deepEqual(await unlockOnce(env, NORMAL), [entry(1), entry(2)]);
    assert.equal(env.hardware.historyAliases().length, 1, 'only the newest key is kept');
  });

  test(`${buildName}: an old copy of the slot record is unreadable with the PIN once its Keystore key is deleted`, async (t) => {
    const env = await setUp(t, createFakeHardware());
    await env.session.saveHistory({ v: 1, messages: [entry(1)] });
    const remnant = await fs.readFile(env.path, 'utf8');
    await env.session.saveHistory({ v: 1, messages: [] });
    await closeEnv(env);
    await fs.writeFile(env.path, remnant);
    assert.deepEqual(await unlockOnce(env, NORMAL), [], 'its key is gone');

    const plain = await setUp(t, null);
    await plain.session.saveHistory({ v: 1, messages: [entry(1)] });
    const plainRemnant = await fs.readFile(plain.path, 'utf8');
    await plain.session.saveHistory({ v: 1, messages: [] });
    await closeEnv(plain);
    await fs.writeFile(plain.path, plainRemnant);
    assert.deepEqual(await unlockOnce(plain, NORMAL), [entry(1)], 'without the hardware the same remnant opens');
  });

  test(`${buildName}: an unlock unwraps once, wraps twice and leaves the number of keys and the record sizes fixed`, async (t) => {
    const seen = {};
    for (const pin of [NORMAL, DURESS]) {
      const hardware = createFakeHardware();
      hardware.prepare();
      const env = await setUp(t, hardware);
      await env.session.saveHistory({ v: 1, messages: [entry(1), entry(2), entry(3)] });
      await closeEnv(env);
      env.hardware.ops.length = 0;
      const aliasesBefore = env.hardware.keys.size;
      const countsBefore = env.hardware.counts();
      const ringBefore = env.hardware.ringCounts();
      const messages = await unlockOnce(env, pin);
      const doc = JSON.parse(await fs.readFile(env.path, 'utf8'));
      const countsAfter = env.hardware.counts();
      const ringAfter = env.hardware.ringCounts();
      seen[pin] = {
        ops: [...env.hardware.ops],
        keys: env.hardware.keys.size,
        aliasesBefore,
        counts: Object.fromEntries(Object.keys(countsAfter).map((k) => [k, countsAfter[k] - countsBefore[k]])),
        ringCounts: Object.fromEntries(Object.keys(ringAfter).map((k) => [k, ringAfter[k] - ringBefore[k]])),
        ringAliases: env.hardware.ringAliases().length,
        fileLength: JSON.stringify(doc).length - String(doc.seq).length,
        length: doc.history.ciphertext.length,
        messages: messages.length,
      };
    }
    assert.deepEqual(seen[NORMAL].ops, ['unwrap', 'wrap', 'commit', 'wrap', 'commit']);
    assert.deepEqual(seen[NORMAL].counts, {
      unwrap: 1, wrap: 2, generate: 2, delete: 2,
    });
    assert.equal(seen[NORMAL].keys, seen[NORMAL].aliasesBefore, 'the alias set keeps its size on a normal unlock');
    assert.equal(seen[NORMAL].ringAliases, 1, 'one ring key, whatever was unlocked');
    assert.deepEqual({ ...seen[DURESS], messages: 0 }, { ...seen[NORMAL], messages: 0 });
    assert.equal(seen[NORMAL].messages, 3);
    assert.equal(seen[DURESS].messages, 0);
  });

  test(`${buildName}: under the envelope an unlock creates two keys, even without prepare()`, async (t) => {
    const added = {};
    for (const pin of [NORMAL, DURESS]) {
      const env = await setUp(t, createFakeHardware());
      await env.session.saveHistory({ v: 1, messages: [entry(1)] });
      await closeEnv(env);
      const before = env.hardware.counts().generate;
      await unlockOnce(env, pin);
      added[pin] = env.hardware.counts().generate - before;
    }
    assert.deepEqual(added, { [NORMAL]: 2, [DURESS]: 2 });
  });

  test(`${buildName}: an unlock across a ring slot boundary wraps the ring under one new key`, async (t) => {
    const boundary = MID_SLOT_MS + RING_SLOT_MS / 2;
    const added = {};
    for (const pin of [NORMAL, DURESS]) {
      const env = await setUp(t, createFakeHardware(), boundary - 1000);
      await env.session.saveHistory({ v: 1, messages: [entry(1)] });
      await closeEnv(env);
      const before = env.hardware.ringCounts().generate;
      await unlockOnce(env, pin, boundary + 1000);
      added[pin] = env.hardware.ringCounts().generate - before;
    }
    assert.deepEqual(added, { [NORMAL]: 1, [DURESS]: 1 });
  });

  test(`${buildName}: prepare() creates the PIN binding and the decoy key together, once`, () => {
    const hardware = createFakeHardware();
    hardware.prepare();
    hardware.prepare();
    assert.deepEqual([...hardware.keys.keys()].sort(), [DECOY_ALIAS, PIN_ALIAS]);
    assert.equal(hardware.counts().generate, 2);
  });

  test(`${buildName}: the hardware record is the same size empty or full`, async (t) => {
    const env = await setUp(t, createFakeHardware());
    t.after(() => closeEnv(env));
    const size = async () => (await fs.readFile(env.path, 'utf8')).length;
    const empty = await size();
    await env.session.saveHistory({ v: 1, messages: Array.from({ length: 2000 }, (_, i) => entry(i % 250)) });
    assert.equal(await size(), empty);
  });

  test(`${buildName}: a hardware record is never opened without the hardware`, async (t) => {
    const env = await setUp(t, createFakeHardware());
    await env.session.saveHistory({ v: 1, messages: [entry(1)] });
    await closeEnv(env);
    assert.deepEqual(await unlockOnce({ ...env, hardware: null }, NORMAL), []);
  });
}

test('a history commit leaves the ring key, and a ring commit leaves the history key', async (t) => {
  const hardware = createFakeHardware();
  hardware.prepare();
  const drivers = DRIVER_BUILDS['tox-like']();
  const dataDir = await tempDir(t);
  const profiles = await openSlotProfiles(dataDir, { drivers, hardware });
  const session = await profiles.create({ normalPin: NORMAL, duressPin: DURESS });
  const [ringAlias] = hardware.ringAliases();
  assert.ok(ringAlias);
  await session.saveHistory({ v: 1, messages: [entry(1)] });
  assert.deepEqual(hardware.ringAliases(), [ringAlias], 'the history commit kept the ring key');
  const historyAliases = hardware.historyAliases();
  assert.equal(historyAliases.length, 1);
  const ring = await openRing(dataDir, hardware);
  assert.equal(await ring.tend(Date.now() + 24 * 60 * 60 * 1000), true);
  assert.notDeepEqual(hardware.ringAliases(), [ringAlias], 'the tend replaced the ring key');
  assert.equal(hardware.ringAliases().length, 1);
  assert.deepEqual(hardware.historyAliases(), historyAliases, 'the ring commit kept the history key');
  ring.close();
  session.lock();
  await profiles.close();
});
