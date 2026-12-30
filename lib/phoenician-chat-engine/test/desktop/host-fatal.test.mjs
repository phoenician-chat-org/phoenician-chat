import test from 'node:test';
import assert from 'node:assert/strict';
import { LOCKED_EVENT } from '../../desktop/host.js';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { tempDir } from '../helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';
import { makeHost, withConnection } from './helpers.mjs';

const NORMAL = 'normal-pin-1';
const DURESS = 'duress-pin-1';
const PINS = [NORMAL, DURESS];

function nets(simplexFlaws = {}) {
  return {
    tox: createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' }),
    simplex: createFakeDriverNetwork({
      id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex', flaws: simplexFlaws,
    }),
  };
}

const cannotStart = (driver) => withConnection(driver, (conn) => {
  conn.start = async () => { throw new Error('cannot start'); };
  return conn;
});

async function profile() {
  const dataDir = await tempDir();
  const { tox, simplex } = nets();
  const profiles = await openSlotProfiles(dataDir, { drivers: [tox.driver, simplex.driver] });
  (await profiles.create({ normalPin: NORMAL, duressPin: DURESS })).lock();
  await profiles.close();
  return dataDir;
}

const locksTold = (events) => events.filter((e) => e.type === LOCKED_EVENT).length;

async function unlockAndLock(t, pin, { flaws = {}, adapt = (driver) => driver, only = null } = {}) {
  const dataDir = await profile();
  const { tox, simplex } = nets(flaws);
  const all = [tox.driver, adapt(simplex.driver)];
  const ended = [];
  const h = await makeHost(t, null, {
    dataDir,
    drivers: only ? all.filter((d) => d.id === only) : all,
    switches: { tox: true, simplex: true },
    endProcess: () => ended.push('end'),
  });
  const unlock = await h.call('profile:unlock', { pin });
  const unlocked = (await h.call('chat:overview')).ok;
  const locksToldAtUnlock = locksTold(h.events);
  const afterUnlock = { ended: ended.length, warnings: h.events.filter((e) => e.type === 'warning').length, toxStops: tox.stops };
  const lock = await h.call('session:lock');
  return {
    unlocked: unlock.ok && unlock.value === true && unlocked,
    afterUnlock,
    lockOk: lock.ok,
    locksToldAtUnlock,
    locksTold: locksTold(h.events),
    lockedAfter: !(await h.call('chat:overview')).ok,
    ended: ended.length,
    warnings: h.events.filter((e) => e.type === 'warning').length,
    toxStops: tox.stops,
  };
}

async function onBothPins(t, options) {
  const outcomes = [];
  for (const pin of PINS) outcomes.push(await unlockAndLock(t, pin, options));
  assert.deepEqual(outcomes[1], outcomes[0], 'one outcome under either PIN');
  return outcomes[0];
}

test('a fatal start locks, stops the other network and ends the process once', async (t) => {
  const outcome = await onBothPins(t, { flaws: { fatalStart: true } });
  assert.equal(outcome.unlocked, false);
  assert.deepEqual(outcome.afterUnlock, { ended: 1, warnings: 0, toxStops: 1 });
  assert.equal(outcome.ended, 1);
});

test('a failed start sends locked once, and a lock that was asked for sends none', async (t) => {
  for (const options of [{ flaws: { fatalStart: true } }, { flaws: { closeFailedStart: true }, only: 'simplex' }]) {
    const failed = await onBothPins(t, options);
    assert.deepEqual([failed.unlocked, failed.locksToldAtUnlock, failed.locksTold], [false, 1, 1]);
  }
  const plain = await onBothPins(t);
  assert.deepEqual([plain.unlocked, plain.locksTold], [true, 0]);
});

test('a fatal start of the only network ends the process too', async (t) => {
  const outcome = await onBothPins(t, { flaws: { fatalStart: true }, only: 'simplex' });
  assert.equal(outcome.unlocked, false);
  assert.equal(outcome.afterUnlock.ended, 1);
});

test('an unmarked start failure leaves the other network running and does not end the process', async (t) => {
  const outcome = await onBothPins(t, { adapt: cannotStart });
  assert.equal(outcome.unlocked, true);
  assert.deepEqual(outcome.afterUnlock, { ended: 0, warnings: 1, toxStops: 0 });
  assert.equal(outcome.ended, 0);
  assert.equal(outcome.toxStops, 1);
});

test('a start whose close failed warns once more than an unmarked failure and does not end the process', async (t) => {
  const outcome = await onBothPins(t, { flaws: { closeFailedStart: true } });
  assert.equal(outcome.unlocked, true);
  assert.deepEqual(outcome.afterUnlock, { ended: 0, warnings: 2, toxStops: 0 });
  assert.equal(outcome.ended, 0);
});

test('a close that failed at the start of the only network locks with a warning and no process end', async (t) => {
  const outcome = await onBothPins(t, { flaws: { closeFailedStart: true }, only: 'simplex' });
  assert.equal(outcome.unlocked, false);
  assert.deepEqual(outcome.afterUnlock, { ended: 0, warnings: 1, toxStops: 0 });
});

test('a fatal stop at lock still locks, stops the other network, then ends the process once', async (t) => {
  const outcome = await onBothPins(t, { flaws: { fatalStop: true } });
  assert.equal(outcome.unlocked, true);
  assert.equal(outcome.afterUnlock.ended, 0);
  assert.equal(outcome.lockOk, true);
  assert.equal(outcome.lockedAfter, true);
  assert.equal(outcome.toxStops, 1);
  assert.equal(outcome.ended, 1);
});

test('a close that failed at lock warns and does not end the process', async (t) => {
  const outcome = await onBothPins(t, { flaws: { closeFailedStop: true } });
  assert.equal(outcome.unlocked, true);
  assert.equal(outcome.afterUnlock.warnings, 0);
  assert.equal(outcome.lockedAfter, true);
  assert.equal(outcome.toxStops, 1);
  assert.equal(outcome.ended, 0);
  assert.equal(outcome.warnings, 1);
});

test('a clean unlock and lock never ends the process', async (t) => {
  const outcome = await onBothPins(t);
  assert.equal(outcome.unlocked, true);
  assert.equal(outcome.ended, 0);
  assert.equal(outcome.warnings, 0);
});
