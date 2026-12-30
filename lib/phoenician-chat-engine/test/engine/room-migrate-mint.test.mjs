import test from 'node:test';
import assert from 'node:assert/strict';
import { startEngine } from '../../src/engine/engine.js';
import { tempDir } from '../helpers.mjs';
import {
  DURESS, NORMAL, builds, oldProfileIn, unlockWithRooms,
} from '../helpers/roomMigrateWorld.mjs';

async function movedAndStarted(t, pin) {
  const dataDir = await tempDir();
  await oldProfileIn(dataDir, {
    contactFormat: 5, contacts: 1, image: false, vault: false, databases: false,
  });
  const { profiles, result } = await unlockWithRooms(dataDir, pin);
  const { session } = result;
  const moved = await session.store.getContacts();
  const engine = await startEngine({ session, drivers: builds() });
  t.after(async () => {
    await engine.stop().catch(() => {});
    await session.lock();
    await profiles.close();
  });
  return { session, engine, moved };
}

test('a v5 contact moved by the migration waits for an identity, and the engine gives it a v6 one at start', async (t) => {
  const { session, engine, moved } = await movedAndStarted(t, NORMAL);
  assert.deepEqual(moved.map((c) => [c.id, c.needsIdentity]), [['c0', true]]);
  const minted = await session.store.getContact('c0');
  assert.notEqual(minted.needsIdentity, true);
  assert.equal(minted.myPublicKey.crv, 'P-384');
  assert.equal(typeof minted.myKemPublicKey, 'string');
  assert.equal(minted.pendingTheirOffer ?? null, null);
  const [view] = await engine.contacts();
  assert.equal(view.handshake, 'pending');
  assert.equal(view.keyChangePending, false);
});

test('a room that a move left without contacts has none after the engine starts', async (t) => {
  const { session, moved } = await movedAndStarted(t, DURESS);
  assert.deepEqual(moved, []);
  assert.deepEqual(await session.store.getContacts(), []);
});
