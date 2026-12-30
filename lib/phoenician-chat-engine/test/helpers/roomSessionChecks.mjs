import assert from 'node:assert/strict';
import {
  CHAIN_SPECS, CLASSES, HELD_DEAD, HELD_ENTRY_BYTES, heldTableSlots, seedSealedClassChains,
} from '../../lib/phoenician-core/js/lib/chain.js';
import { fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { fakeDeadlineKeys } from '../../lib/phoenician-core/test/helpers/deadlineKeys.mjs';
import { CLOCK, DAY, UnlockWorld } from './roomUnlockWorld.mjs';
import { openSession as openWith, saved } from './roomSessionWorld.mjs';
import { ROOM_SAVE_FAILED, RoomSessionError } from '../../src/session/roomSession.js';
import { openRoomSession } from '../../src/session/roomState.js';
import { ROOM_UNLOCK_SCREENS as SCREEN } from '../../src/session/roomUnlock.js';

const PIN = '2222';
const HEAD = 'rooms/p1/head';
const headWrites = (log) => log.filter(([op, p]) => op === 'write' && p === HEAD).length;
const filled = (length, value) => new Uint8Array(length).fill(value);

export function sessionChecks({ createUnlock, make } = {}) {
  const openSession = (w, pin, options = {}) => openWith(w, pin, { ...options, make });
  async function createdWorld(seed) {
    const w = new UnlockWorld({ seed, ...(createUnlock ? { createUnlock } : {}) });
    await w.unlock.start();
    await w.unlock.create({ pin: PIN, name: 'Real', id: 'p1' });
    return w;
  }
  async function reopened(w, pin = PIN, options = {}) {
    w.newProcess();
    await w.unlock.start();
    return openSession(w, pin, options);
  }
  return {
    async savesBatched() {
      const w = await createdWorld('v3s-5');
      const { session, timers } = await openSession(w, PIN);
      const one = headWrites(await w.traced(() => saved(session, timers)));
      assert.ok(one > 0);
      const log = await w.traced(async () => {
        await session.saveHistory({ v: 1, messages: [{ c: 'a', d: 'in', w: 'x', x: CLOCK * 1000, at: CLOCK * 1000 }] });
        await session.saveGroups([{ id: 'g1' }]);
        await session.vault.addDevice({ name: 'laptop', card: 'PHD1:x', at: 1 });
        assert.equal(timers.count, 1);
        assert.equal(headWrites(w.log), 0);
        await timers.fire();
        await session.flush();
      });
      assert.equal(headWrites(log), one);
      assert.equal(session.dirty, false);
      assert.equal(timers.count, 0);
    },
    async lockEndsSession() {
      const w = await createdWorld('v3s-11');
      const { session, timers, room } = await openSession(w, PIN);
      const one = headWrites(await w.traced(() => saved(session, timers)));
      const before = session.saveGroups([{ id: 'g' }]);
      const log = await w.traced(async () => {
        const locking = session.lock();
        const late = session.saveGroups([{ id: 'late' }]);
        await before;
        await locking;
        await assert.rejects(late, /locked/);
        await assert.rejects(session.store.addContact({ id: 'z' }), /locked/);
        await session.flush();
      });
      assert.equal(headWrites(log), one);
      assert.ok(room.state === null, 'room state kept after the lock');
      assert.ok(room.M.every((b) => b === 0));
      const next = await reopened(w);
      assert.deepEqual(next.session.groups, [{ id: 'g' }]);
      await saved(next.session, next.timers);
      const quiet = await w.traced(() => next.session.lock());
      assert.equal(headWrites(quiet), 0);
    },
    async newCellAfterCommit() {
      const w = await createdWorld('v3s-18');
      const failures = [];
      const { session, timers } = await openSession(w, PIN, { failures });
      await saved(session, timers);
      const cell = session.imageCells.claim('c1');
      await session.imageCells.write(cell, filled(9, 9));
      await saved(session, timers);
      const id = await session.vault.add({
        mime: 'image/png', bytes: filled(30, 3), w: 1, h: 1, at: 2,
      });
      await saved(session, timers);
      assert.deepEqual(failures, []);
      assert.equal(session.locked, false);
      await session.lock();
      const again = (await reopened(w)).session;
      assert.deepEqual(await again.imageCells.read(cell, 9), filled(9, 9));
      assert.deepEqual((await again.vault.read(id)).bytes, filled(30, 3));
    },
    async cellCallsWaitForCommit() {
      const w = await createdWorld('v3s-19');
      const failures = [];
      const { session, timers } = await openSession(w, PIN, { failures });
      await saved(session, timers);
      const cell = session.imageCells.claim('c1');
      await session.imageCells.write(cell, filled(9, 1));
      const commit = session.flush();
      await session.imageCells.wipe(cell);
      const reused = session.imageCells.claim('c1');
      if (reused !== null) await session.imageCells.write(reused, filled(9, 2));
      await commit;
      await saved(session, timers);
      assert.equal(reused, null);
      await session.lock();
      const again = await reopened(w);
      assert.equal(again.screen, SCREEN.open);
      assert.deepEqual(failures, []);
    },
    async claimedCellsOnly() {
      const w = await createdWorld('v3s-20');
      const { session, timers } = await openSession(w, PIN);
      const cell = session.imageCells.claim('c1');
      await session.imageCells.write(cell, filled(9, 1));
      await saved(session, timers);
      await assert.rejects(session.imageCells.write(cell, filled(9, 2)), (err) => err instanceof RoomSessionError && err.code === 'CELL_NOT_CLAIMED');
      assert.equal(session.locked, false);
      assert.deepEqual(await session.imageCells.read(cell, 9), filled(9, 1));
    },
    async cellsOnlyFreeAtCommit() {
      const w = await createdWorld('v3s-7');
      const { session, timers } = await openSession(w, PIN);
      const cell = session.imageCells.claim('c1');
      assert.equal(cell, 0);
      assert.equal(session.imageCells.claim('c1'), null);
      const blob = new Uint8Array(70).fill(7);
      await session.imageCells.write(cell, blob);
      assert.deepEqual(await session.imageCells.read(cell, 70), blob);
      const id = await session.vault.add({
        mime: 'image/png', bytes: new Uint8Array(40).fill(4), w: 1, h: 1, at: 2,
      });
      await saved(session, timers);
      await session.imageCells.wipe(cell);
      assert.equal(session.imageCells.claim('c1'), null);
      await saved(session, timers);
      assert.equal(session.imageCells.claim('c1'), 0);
      await session.lock();
      const again = (await reopened(w)).session;
      assert.equal(await again.imageCells.read(0, 70), null);
      const file = await again.vault.read(id);
      assert.deepEqual(file.bytes, new Uint8Array(40).fill(4));
      assert.equal((await again.vault.list()).length, 1);
    },
    async heldKeysWalkedAtSave() {
      const w = await createdWorld('v3s-8');
      const at = CLOCK - 10 * DAY;
      const deadlines = fakeDeadlineKeys({ nowSeconds: at });
      deadlines.makeAround(at);
      const chains = await seedSealedClassChains(new Uint8Array(32).fill(3), at, deadlines.keys);
      const { session, timers, room } = await openSession(w, PIN);
      await session.store.addContact({
        id: 'c1', name: 'Bea', fsSend: chains, fsReceive: chains, replayCache: [],
      });
      await saved(session, timers);
      const contact = openRoomSession(room.state).contacts[0];
      for (const direction of ['fsSend', 'fsReceive']) {
        for (const cls of CLASSES) {
          const spec = CHAIN_SPECS[cls];
          const held = fromBase64(contact[direction][cls].held);
          const original = fromBase64(chains[cls].held);
          let tombstoned = 0;
          for (let i = 0; i < heldTableSlots(spec); i += 1) {
            if (held[i * HELD_ENTRY_BYTES] === HELD_DEAD && original[i * HELD_ENTRY_BYTES] !== HELD_DEAD) tombstoned += 1;
          }
          if (cls !== 'w') assert.ok(tombstoned > 0, `${direction} ${cls}`);
        }
      }
    },
    async failureEndsSession() {
      const w = await createdWorld('v3s-9');
      const failures = [];
      const { session, timers } = await openSession(w, PIN, { failures });
      await session.store.addContact({ id: 'c1', name: 'Kept', replayCache: [] });
      await saved(session, timers);
      await session.store.addContact({ id: 'c2', name: 'Lost', replayCache: [] });
      const from = w.disk.opCount;
      w.disk.control = { failAt: from + 3 };
      await saved(session, timers);
      w.disk.control = null;
      assert.equal(session.locked, true);
      assert.deepEqual(failures.map((f) => f.code), [ROOM_SAVE_FAILED]);
      assert.equal(session.identity('tox'), null);
      await assert.rejects(session.saveGroups([]), /locked/);
      assert.equal((await w.unlock.attempt(PIN)).screen, SCREEN.open);
      const again = (await reopened(w)).session;
      assert.deepEqual((await again.store.getContacts()).map((c) => c.name), ['Kept']);
    },
    async changedRecordEndsSession() {
      const w = await createdWorld('v3s-10');
      const failures = [];
      const { session, timers } = await openSession(w, PIN, { failures });
      await saved(session, timers);
      const other = (await reopened(w)).session;
      await other.store.addContact({ id: 'x', name: 'Other', replayCache: [] });
      await other.flush();
      await session.store.addContact({ id: 'c1', name: 'Mine', replayCache: [] });
      const log = await w.traced(() => saved(session, timers));
      assert.deepEqual(failures.map((f) => f.code), [ROOM_SAVE_FAILED]);
      assert.equal(log.filter(([op]) => op === 'write').length, 0);
      assert.equal(session.locked, true);
    },
  };
}
