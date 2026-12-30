import test from 'node:test';
import assert from 'node:assert/strict';
import { openRoomSession } from '../../src/session/roomState.js';
import { UnlockWorld } from '../helpers/roomUnlockWorld.mjs';
import { MODES, sample } from '../helpers/roomCrash.mjs';
import { Stop } from '../helpers/roomFakeFs.mjs';
import { ROOM_UNLOCK_SCREENS as SCREEN } from '../../src/session/roomUnlock.js';

const REAL = '2222';
const DURESS = '3333';
const STOPS = Number(process.env.ROOM_UNLOCK_CRASH_STOPS ?? 4);

async function pairWorld() {
  const w = new UnlockWorld({ seed: 'crash' });
  await w.unlock.start();
  await w.unlock.create({ pin: REAL, name: 'Real', id: 'p1' });
  const { room } = await w.unlock.attempt(REAL);
  await w.populate(room);
  await w.addDuress(room, DURESS);
  return w;
}

async function opsOf(base, pin) {
  const w = base.clone('count');
  w.newProcess();
  await w.unlock.start();
  const from = w.disk.opCount;
  assert.equal((await w.unlock.attempt(pin)).screen, SCREEN.open);
  const steps = w.disk.trace.filter((e) => e.at >= from).map((e) => ({ ...e, at: e.at - from }));
  const headWrites = steps.filter((e) => e.op === 'write' && e.path === 'rooms/p1/head');
  const firstDb = steps.find((e) => e.path.startsWith('db/'));
  const firstDbSync = steps.find((e) => e.op === 'syncDir' && e.path.startsWith('db/'));
  const named = [headWrites[1].at, headWrites[1].at + 1, headWrites[2].at, firstDb.at, firstDbSync.at, w.disk.opCount - from - 1];
  return { ops: w.disk.opCount - from, named };
}

async function screenAfter(disk, pin) {
  const w = new UnlockWorld({ seed: `after ${pin}`, disk: disk.clone() });
  const first = await w.unlock.attempt(pin);
  const second = first.screen === SCREEN.open ? await w.unlock.attempt(pin) : first;
  return { screen: first.screen, again: second.screen, name: first.room ? openRoomSession(first.room.state).profile.name : null };
}

for (const [flow, pin] of [['real', REAL], ['duress', DURESS]]) {
  test(`a stop anywhere in a ${flow} unlock leaves every PIN opening what it should`, async () => {
    const base = await pairWorld();
    const { ops, named } = await opsOf(base, pin);
    assert.ok(ops > 50);
    const points = [...new Set([...named, ...sample(ops, STOPS, `unlock ${flow}`)])].sort((a, b) => a - b);
    for (const [n, k] of points.entries()) {
      const mode = MODES[n % MODES.length];
      const w = base.clone(`${flow} stop ${k}`);
      w.newProcess();
      await w.unlock.start();
      w.disk.control = { stopAt: w.disk.opCount + k };
      await assert.rejects(w.unlock.attempt(pin), Stop);
      w.disk.control = null;
      w.disk.crash(mode, k);
      const real = await screenAfter(w.disk, REAL);
      const duress = await screenAfter(w.disk, DURESS);
      const where = `${flow} stop at ${k} (${mode})`;
      assert.equal(duress.screen, SCREEN.open, where);
      assert.equal(duress.again, SCREEN.open, where);
      assert.equal(duress.name, '', where);
      if (flow === 'real') {
        assert.deepEqual([real.screen, real.again, real.name], [SCREEN.open, SCREEN.open, 'Real'], where);
      } else {
        assert.ok(real.screen === SCREEN.wrong || (real.screen === SCREEN.open && real.name === 'Real'), `${where}: ${real.screen}`);
      }
    }
  });
}
