import test from 'node:test';
import assert from 'node:assert/strict';
import { UnlockWorld } from '../helpers/roomUnlockWorld.mjs';
import { openRoomSession } from '../../src/session/roomState.js';
import { ROOM_UNLOCK_SCREENS as SCREEN } from '../../src/session/roomUnlock.js';

const WRITES = new Set(['write', 'sync', 'syncDir', 'unlink', 'createFile', 'mkdir', 'rename', 'rmdir']);

test('a created room opens with its PIN and keeps its name', async () => {
  const w = new UnlockWorld({ seed: 'v3u-1' });
  assert.equal((await w.unlock.start()).screen, SCREEN.ready);
  const made = await w.unlock.create({ pin: '1111', name: 'Alice' });
  assert.equal(made.screen, SCREEN.created);
  w.newProcess();
  const opened = await w.unlock.attempt('1111');
  assert.equal(opened.screen, SCREEN.open);
  assert.equal(opened.room.id, made.id);
  assert.equal(openRoomSession(opened.room.state).profile.name, 'Alice');
  assert.equal(openRoomSession(opened.room.state).identities.length, 4);
  assert.ok(openRoomSession(opened.room.state).identities.every((entry) => entry.make === true));
  const again = await w.unlock.attempt('1111');
  assert.equal(again.screen, SCREEN.open);
  assert.equal(openRoomSession(again.room.state).profile.name, 'Alice');
});

test('a wrong PIN opens nothing and writes nothing', async () => {
  const w = new UnlockWorld({ seed: 'v3u-2' });
  await w.unlock.create({ pin: '1111', name: 'Alice' });
  const log = await w.traced(async (x) => {
    assert.equal((await x.unlock.attempt('9999')).screen, SCREEN.wrong);
  });
  assert.deepEqual(log.filter((e) => WRITES.has(e[0])), []);
});

test('create refuses a PIN that already opens a room', async () => {
  const w = new UnlockWorld({ seed: 'v3u-3' });
  await w.unlock.create({ pin: '1111', name: 'Alice' });
  assert.equal((await w.unlock.create({ pin: '1111', name: 'Bob' })).screen, SCREEN.taken);
  assert.equal((await w.unlock.create({ pin: '2222', name: 'Bob' })).screen, SCREEN.created);
  w.newProcess();
  assert.equal(openRoomSession((await w.unlock.attempt('2222')).room.state).profile.name, 'Bob');
  assert.equal(openRoomSession((await w.unlock.attempt('1111')).room.state).profile.name, 'Alice');
});

test('the duress PIN opens a fresh room and the real PIN no longer matches', async () => {
  const w = new UnlockWorld({ seed: 'v3u-4' });
  await w.unlock.create({ pin: '2222', name: 'Real' });
  const { room } = await w.unlock.attempt('2222');
  await w.addDuress(room, '3333');
  w.newProcess();
  const real = await w.unlock.attempt('2222');
  assert.equal(real.screen, SCREEN.open);
  assert.equal(openRoomSession(real.room.state).profile.name, 'Real');
  const duress = await w.unlock.attempt('3333');
  assert.equal(duress.screen, SCREEN.open);
  assert.equal(openRoomSession(duress.room.state).profile.name, '');
  assert.equal((await w.unlock.attempt('2222')).screen, SCREEN.wrong);
  assert.equal(openRoomSession((await w.unlock.attempt('3333')).room.state).profile.name, '');
});
