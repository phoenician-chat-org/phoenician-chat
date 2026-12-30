import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOM_CELL_STATE, regionLayout } from '../../lib/phoenician-core/js/lib/room.js';
import { CLOCK, UNLOCK_LAYOUT, UnlockWorld } from '../helpers/roomUnlockWorld.mjs';
import {
  byteIdentityDrivers, fakeIdentityDrivers, openSession, saved,
} from '../helpers/roomSessionWorld.mjs';
import { sessionChecks } from '../helpers/roomSessionChecks.mjs';
import { RoomSessionError, roomCellRoom } from '../../src/session/roomSession.js';
import { IMAGE_CELL_BYTES } from '../../src/session/imageCells.js';
import { openRoomSession, roomContactRestBytes } from '../../src/session/roomState.js';
import { ROOM_UNLOCK_SCREENS as SCREEN } from '../../src/session/roomUnlock.js';

const {
  cellsOnlyFreeAtCommit, heldKeysWalkedAtSave, failureEndsSession, changedRecordEndsSession,
  savesBatched, lockEndsSession, newCellAfterCommit, cellCallsWaitForCommit, claimedCellsOnly,
} = sessionChecks();

const PIN = '2222';
const DURESS = '3333';
const HEAD = 'rooms/p1/head';

async function createdWorld(seed) {
  const w = new UnlockWorld({ seed });
  await w.unlock.start();
  await w.unlock.create({ pin: PIN, name: 'Real', id: 'p1' });
  return w;
}

async function reopened(w, pin = PIN, options = {}) {
  w.newProcess();
  await w.unlock.start();
  return openSession(w, pin, options);
}

const headWrites = (log) => log.filter(([op, p]) => op === 'write' && p === HEAD).length;

test('a fresh room opens with nothing made or due to be saved, and a lock before its identities are made leaves them due', async () => {
  const w = await createdWorld('identities due');
  const first = fakeIdentityDrivers('first');
  const { session, timers } = await openSession(w, PIN, { drivers: first.drivers, withIdentities: false });
  assert.equal(first.minted.length, 0);
  assert.equal(session.dirty, false);
  assert.equal(timers.count, 0);
  assert.equal(session.identity('tox'), null);
  assert.equal(session.fresh('tox'), true);
  const dbKey = session.databaseKey('direct', 'tox');
  await session.saveHistory({ v: 1, messages: [] });
  await session.lock();
  const second = fakeIdentityDrivers('second');
  const again = (await reopened(w, PIN, { drivers: second.drivers, withIdentities: false })).session;
  assert.equal(again.fresh('tox'), true);
  assert.equal(again.databaseKey('direct', 'tox'), dbKey);
  await Promise.all([again.makeIdentities(), again.forHalf('tor').makeIdentities()]);
  assert.equal(second.minted.length, 4);
  assert.equal(again.dirty, true);
});

test('identities being made when the session locks are zeroed and not kept', async () => {
  const w = await createdWorld('identities at a lock');
  const { drivers } = byteIdentityDrivers('identities at a lock');
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const made = [];
  const held = drivers.map((driver) => ({
    ...driver,
    async mintIdentity() {
      await gate;
      const state = await driver.mintIdentity();
      made.push(state);
      return state;
    },
  }));
  const { session } = await openSession(w, PIN, { drivers: held, withIdentities: false });
  const making = session.makeIdentities();
  await session.lock();
  release();
  await making;
  assert.equal(made.length, 4);
  assert.ok(made.every((state) => state.secret.every((b) => b === 0)));
  assert.equal(session.identity('tox'), null);
  assert.equal(session.dirty, false);
});

function recordedMints(seed, beforeMint) {
  const made = [];
  const drivers = byteIdentityDrivers(seed).drivers.map((driver) => ({
    ...driver,
    async mintIdentity() {
      await beforeMint(made.length);
      const state = await driver.mintIdentity();
      made.push(state);
      return state;
    },
  }));
  return { made, drivers };
}

const isZeroed = (state) => state.secret.every((b) => b === 0);

test('identities already made are zeroed when a later one cannot be made, and the error is passed on', async () => {
  const w = await createdWorld('identities at a failed mint');
  const { made, drivers } = recordedMints('identities at a failed mint', async (count) => {
    if (count === 3) throw new Error('no identity');
  });
  const { session } = await openSession(w, PIN, { drivers, withIdentities: false });
  await assert.rejects(session.makeIdentities(), /no identity/);
  assert.deepEqual(made.map(isZeroed), [true, true, true]);
  assert.equal(session.identity('tox'), null);
  assert.equal(session.dirty, false);
});

test('an identity made for a field that was filled meanwhile is zeroed, and the others are kept', async () => {
  const w = await createdWorld('identities at a filled field');
  const filled = { id: 'tox', secret: new Uint8Array(16).fill(7) };
  let session = null;
  const { made, drivers } = recordedMints('identities at a filled field', async (count) => {
    if (count === 3) await session.saveIdentity('tox', filled);
  });
  ({ session } = await openSession(w, PIN, { drivers, withIdentities: false }));
  await session.makeIdentities();
  assert.equal(session.identity('tox'), filled);
  assert.equal(isZeroed(filled), false);
  const kept = [session.identity('simplex'), session.forHalf('tor').identity('tox'), session.forHalf('tor').identity('simplex')];
  assert.deepEqual(made.map((state) => [kept.includes(state), isZeroed(state)]).sort(), [[false, true], [true, false], [true, false], [true, false]]);
});

test('identities are made after the screen, saved by the first commit and kept after it', async () => {
  const w = await createdWorld('v3s-4');
  const first = fakeIdentityDrivers('first');
  const { session, timers } = await openSession(w, PIN, { drivers: first.drivers });
  assert.equal(first.minted.length, 4);
  assert.equal(session.fresh('tox'), true);
  assert.equal(session.dirty, true);
  const tox = session.identity('tox');
  const torSimplex = session.forHalf('tor').identity('simplex');
  await saved(session, timers);
  await session.lock();
  const second = fakeIdentityDrivers('second');
  const again = await reopened(w, PIN, { drivers: second.drivers });
  assert.equal(second.minted.length, 0);
  assert.equal(again.session.fresh('tox'), false);
  assert.deepEqual(again.session.identity('tox'), tox);
  assert.deepEqual(again.session.forHalf('tor').identity('simplex'), torSimplex);
  assert.notEqual(again.session.databaseKey('direct', 'tox'), again.session.databaseKey('tor', 'tox'));
});

test('saves inside the batching window make one session commit', () => savesBatched());

test('contacts, history, groups, devices and the history key come back after a lock', async () => {
  const w = await createdWorld('v3s-6');
  const { session, timers } = await openSession(w, PIN);
  const historyKey = await session.store.getHistoryKey();
  assert.equal(historyKey.length, 32);
  await session.store.addContact({ id: 'c1', name: 'Bea', replayCache: [] });
  await session.store.addContact({ id: 'c2', name: 'Cy', replayCache: [] });
  await session.store.updateContact('c2', { verified: true });
  const message = { c: 'c1', d: 'out', w: 'hello', x: CLOCK * 1000 + 1, at: CLOCK * 1000 };
  await session.saveHistory({ v: 1, messages: [message] });
  await session.saveGroups([{ id: 'g1', name: 'Team' }]);
  await session.vault.addDevice({ name: 'laptop', card: 'PHD1:abc', at: 5 });
  await session.lock();
  assert.equal(timers.count, 0);
  assert.equal(session.locked, true);
  await assert.rejects(session.store.getContacts(), /locked/);
  const again = (await reopened(w)).session;
  assert.deepEqual((await again.store.getContacts()).map((c) => [c.id, c.name, c.verified ?? false]), [['c1', 'Bea', false], ['c2', 'Cy', true]]);
  assert.deepEqual(again.history.messages, [message]);
  assert.deepEqual(again.groups, [{ id: 'g1', name: 'Team' }]);
  assert.deepEqual(await again.vault.devices(), [{ name: 'laptop', card: 'PHD1:abc', at: 5 }]);
  assert.deepEqual(await again.store.getHistoryKey(), historyKey);
});

test('kept images and vault files live in cells, and a session writes only cells the last commit left free', () => cellsOnlyFreeAtCommit());

test('a held key whose deadline passed inside the batching window is saved as a tombstone', () => heldKeysWalkedAtSave());

test('a failed write ends the session: it locks, reports once, and the next unlock opens the last commit', () => failureEndsSession());

test('a session whose record changed under it ends without writing', () => changedRecordEndsSession());

test('the lock commits a dirty session once, refuses later calls and clears the session from memory', () => lockEndsSession());

test('a cell written after a commit is saved by the next one', () => newCellAfterCommit());

test('cell calls wait for a running commit, so a cell it writes is not reused before it is committed', () => cellCallsWaitForCommit());

test('a write to a cell the session neither claimed nor found free is refused, and the session stays open', () => claimedCellsOnly());

test('an unlock up to the screen parses no JSON', async () => {
  const w = await createdWorld('v3s-13');
  const { room } = await w.unlock.attempt(PIN);
  await w.populate(room);
  await w.addDuress(room, DURESS);
  for (const pin of [PIN, DURESS]) {
    w.newProcess();
    await w.unlock.start();
    const realParse = JSON.parse;
    let parsed = 0;
    JSON.parse = (...args) => {
      parsed += 1;
      return realParse(...args);
    };
    let screen;
    try {
      ({ screen } = await w.unlock.attempt(pin));
    } finally {
      JSON.parse = realParse;
    }
    assert.equal(screen, SCREEN.open, pin);
    assert.equal(parsed, 0, pin);
  }
});

test('a contact over its record drops its oldest replay entries, and one that still does not fit is refused at the store call', async () => {
  const w = await createdWorld('v3s-14');
  const { session, timers } = await openSession(w, PIN);
  const room = roomContactRestBytes();
  const replayCache = Array.from({ length: 400 }, (_, i) => ({ key: `k${String(i).padStart(40, '0')}`, ts: i }));
  await session.store.addContact({ id: 'c1', name: 'Busy', replayCache });
  const kept = (await session.store.getContacts())[0].replayCache;
  assert.ok(kept.length < 400 && kept.length > 0);
  assert.equal(kept.at(-1).ts, 399);
  await assert.rejects(session.store.addContact({ id: 'c2', name: 'x'.repeat(room) }), (err) => err.code === 'ROOM_RECORD_TOO_LARGE');
  await saved(session, timers);
  assert.equal(session.locked, false);
});

test('an image larger than a cell is refused at the write', async () => {
  const w = await createdWorld('v3s-15');
  const { session } = await openSession(w, PIN);
  const cell = session.imageCells.claim('c1');
  await assert.rejects(session.imageCells.write(cell, new Uint8Array(roomCellRoom(UNLOCK_LAYOUT) + 1)), (err) => err instanceof RoomSessionError && err.code === 'TOO_LARGE');
  assert.equal(session.locked, false);
});

test('a cell of the default layout holds the largest sealed image an old image cell keeps', () => {
  assert.ok(roomCellRoom(regionLayout()) >= IMAGE_CELL_BYTES);
});

test('a cell referenced by the saved state is never claimed in a later session', async () => {
  const w = await createdWorld('v3s-16');
  const { session, timers } = await openSession(w, PIN);
  const cell = session.imageCells.claim('c1');
  await session.imageCells.write(cell, new Uint8Array(4).fill(1));
  await session.lock();
  const again = (await reopened(w)).session;
  assert.equal(again.imageCells.claim('c1'), null);
  assert.deepEqual(await again.imageCells.read(cell, 4), new Uint8Array(4).fill(1));
  assert.equal(timers.count, 0);
  const state = openRoomSession((await w.unlock.attempt(PIN)).room.state);
  assert.equal(state.cells[cell].state, ROOM_CELL_STATE.referenced);
});

test('a lock zeroes the secret bytes of every identity it held, on both halves', async () => {
  const w = await createdWorld('v3s-22');
  const { drivers } = byteIdentityDrivers('v3s-22');
  const { session, timers } = await openSession(w, PIN, { drivers });
  await saved(session, timers);
  const states = ['direct', 'tor'].flatMap((half) => drivers.map(({ id }) => session.forHalf(half).identity(id)));
  assert.ok(states.every((state) => state.secret.some((b) => b !== 0)));
  await session.lock();
  for (const state of states) assert.ok(state.secret.every((b) => b === 0), `${state.id} zeroed`);
});
