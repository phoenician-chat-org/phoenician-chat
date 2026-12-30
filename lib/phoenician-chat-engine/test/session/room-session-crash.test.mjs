import test from 'node:test';
import assert from 'node:assert/strict';
import { UnlockWorld } from '../helpers/roomUnlockWorld.mjs';
import { openSession } from '../helpers/roomSessionWorld.mjs';
import { MODES, sample } from '../helpers/roomCrash.mjs';
import { ROOM_UNLOCK_SCREENS as SCREEN } from '../../src/session/roomUnlock.js';

const REAL = '2222';
const DURESS = '3333';
const STOPS = Number(process.env.ROOM_SESSION_CRASH_STOPS ?? 4);
const BEFORE = ['contact 0', 'contact 1', 'contact 2', 'Kept'];
const AFTER = [...BEFORE, 'New'];
const IMAGE = new Uint8Array(9).fill(9);

async function baseWorld() {
  const w = new UnlockWorld({ seed: 'session crash' });
  await w.unlock.start();
  await w.unlock.create({ pin: REAL, name: 'Real', id: 'p1' });
  const { room } = await w.unlock.attempt(REAL);
  await w.populate(room);
  await w.addDuress(room, DURESS);
  const { session } = await openSession(w, REAL);
  await session.store.addContact({ id: 'k', name: 'Kept', replayCache: [] });
  await session.lock();
  return w;
}

async function dirtySession(base, seed) {
  const w = base.clone(seed);
  w.newProcess();
  await w.unlock.start();
  const failures = [];
  const { session } = await openSession(w, REAL, { failures });
  await session.flush();
  await session.store.addContact({ id: 'n', name: 'New', replayCache: [] });
  await session.vault.add({
    mime: 'image/png', bytes: IMAGE, w: 1, h: 1, at: 1,
  });
  return { w, session, failures };
}

async function namesAfter(disk, pin) {
  const w = new UnlockWorld({ seed: `after ${pin}`, disk: disk.clone() });
  await w.unlock.start();
  const opened = await openSession(w, pin);
  if (!opened.session) return { screen: opened.screen, names: null };
  return {
    screen: opened.screen,
    names: (await opened.session.store.getContacts()).map((c) => c.name),
    images: await Promise.all((await opened.session.vault.list()).map(async ({ id }) => (await opened.session.vault.read(id)).bytes)),
  };
}

test('a stop anywhere in a session commit leaves the room holding the state before or after it, exactly', async () => {
  const base = await baseWorld();
  const probe = await dirtySession(base, 'count');
  const from = probe.w.disk.opCount;
  await probe.session.flush();
  assert.equal(probe.session.locked, false);
  const steps = probe.w.disk.trace.filter((e) => e.at >= from).map((e) => ({ ...e, at: e.at - from }));
  const ops = probe.w.disk.opCount - from;
  const heads = steps.filter((e) => e.op === 'write' && e.path === 'rooms/p1/head');
  const regionSync = steps.find((e) => e.op === 'sync' && /rooms\/p1\/r[01]$/.test(e.path));
  const named = [regionSync.at, regionSync.at + 1, heads[1].at, heads[1].at + 1, ops - 1];
  const points = [...new Set([...named, ...sample(ops, STOPS, 'session commit')])].sort((a, b) => a - b);
  let sawAfter = false;
  for (const [n, k] of points.entries()) {
    const mode = MODES[n % MODES.length];
    const { w, session, failures } = await dirtySession(base, `stop ${k}`);
    w.disk.control = { stopAt: w.disk.opCount + k };
    await session.flush();
    w.disk.control = null;
    assert.equal(session.locked, true, `stop ${k}`);
    assert.equal(failures.length, 1, `stop ${k}`);
    w.disk.crash(mode, k);
    const where = `stop at ${k} (${mode})`;
    const real = await namesAfter(w.disk, REAL);
    assert.equal(real.screen, SCREEN.open, where);
    assert.ok([BEFORE, AFTER].some((names) => JSON.stringify(names) === JSON.stringify(real.names)), `${where}: ${real.names}`);
    const after = JSON.stringify(real.names) === JSON.stringify(AFTER);
    assert.deepEqual(real.images, after ? [IMAGE] : [], where);
    if (after) sawAfter = true;
    const duress = await namesAfter(w.disk, DURESS);
    assert.equal(duress.screen, SCREEN.open, where);
  }
  assert.ok(sawAfter);
});
