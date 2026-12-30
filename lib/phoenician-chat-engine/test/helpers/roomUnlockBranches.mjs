import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { UnlockWorld } from './roomUnlockWorld.mjs';
import { ROOM_UNLOCK_SCREENS as SCREEN, createRoomUnlock } from '../../src/session/roomUnlock.js';
import { ROOM_TOUCH_NAME } from '../../src/session/roomDatabases.js';

export const SOLE = '1111';
export const REAL = '2222';
export const DURESS = '3333';
export const TARGET = 'p1';
const OTHERS = Object.freeze([['p0', '5550'], ['p2', '5552']]);
const DB_ENTRY = /^db\/[^/]+\/[ab]\/(direct|tor)\/(.+)$/;
const DB_SET = /^(db\/[^/]+\/)[ab]\//;

async function worldWith(seed, containers, pin, createUnlock, android, crypto) {
  const w = new UnlockWorld({
    seed, createUnlock, android, crypto,
  });
  await w.unlock.start();
  const others = OTHERS.slice(0, containers - 1);
  for (const [id, otherPin] of others) await w.unlock.create({ pin: otherPin, name: id, id });
  await w.unlock.create({ pin, name: 'target', id: TARGET });
  const { room } = await w.unlock.attempt(pin);
  return { w, room };
}

export async function branchWorlds(containers, {
  createUnlock = createRoomUnlock, seed = 'branches', duressRho = 'same', android = false, crypto = undefined,
} = {}) {
  const sole = await worldWith(`${seed} sole ${containers}`, containers, SOLE, createUnlock, android, crypto);
  await sole.w.populate(sole.room);
  await sole.w.sessionCommit(sole.room);
  const pair = await worldWith(`${seed} pair ${containers}`, containers, REAL, createUnlock, android, crypto);
  await pair.w.populate(pair.room);
  await pair.w.addDuress(pair.room, DURESS, { rho: duressRho === 'same' ? pair.room.rho : 1 - pair.room.rho });
  return {
    sole: [sole.w.clone(`${seed} sole branch`), SOLE],
    real: [pair.w.clone(`${seed} real branch`), REAL],
    duress: [pair.w.clone(`${seed} duress branch`), DURESS],
  };
}

function isEntryOp(entry) {
  const p = entry[1];
  if (typeof p !== 'string') return false;
  const m = DB_ENTRY.exec(p);
  return Boolean(m) && m[2] !== ROOM_TOUCH_NAME;
}

export function sameDisk(log) {
  return log
    .filter((entry) => !isEntryOp(entry) || entry[0] !== 'unlink')
    .map((entry) => entry.map((part) => (typeof part === 'string' ? part.replace(DB_SET, '$1S/') : part)));
}

export function comparable(log) {
  return log
    .filter((entry) => !isEntryOp(entry) || entry[0] === 'createFile' || entry[0] === 'write')
    .map((entry) => entry.map((part) => (typeof part === 'string' ? part.replace(DB_SET, '$1S/') : part)));
}

export async function branchLogs(containers, options) {
  const logs = {};
  const screens = {};
  for (const [name, [w, pin]] of Object.entries(await branchWorlds(containers, options))) {
    w.newProcess();
    await w.unlock.start();
    logs[name] = await w.traced(async (x) => {
      const result = await x.unlock.attempt(pin);
      screens[name] = result.screen;
    });
  }
  return { logs, screens };
}

export async function checkEqualIo(containers, options) {
  const { logs, screens } = await branchLogs(containers, options);
  assert.deepEqual(screens, { sole: SCREEN.open, real: SCREEN.open, duress: SCREEN.open });
  assert.deepEqual(comparable(logs.real), comparable(logs.sole), 'real and sole');
  assert.deepEqual(sameDisk(logs.duress), sameDisk(logs.real), 'duress and real');
}

export async function checkEqualWork(containers, options) {
  const counts = {};
  for (const [name, [w, pin]] of Object.entries(await branchWorlds(containers, options))) {
    w.newProcess();
    await w.unlock.start();
    counts[name] = await w.counted((x) => x.unlock.attempt(pin));
  }
  assert.ok(counts.real.length > 1000);
  assert.deepEqual(workSummary(counts.real), workSummary(counts.sole), 'real and sole');
  assert.deepEqual(workSummary(counts.duress), workSummary(counts.real), 'duress and real');
}

export function workSummary(kinds) {
  const tally = {};
  const hash = createHash('sha256');
  for (const kind of kinds) {
    tally[kind] = (tally[kind] ?? 0) + 1;
    hash.update(`${kind}\n`);
  }
  return { length: kinds.length, tally, order: hash.digest('hex') };
}
