import fs from 'node:fs/promises';
import { openProfiles } from '../fast-kdf.mjs';
import assert from 'node:assert/strict';
import {
  branchWorlds, comparable, sameDisk, workSummary,
} from './roomUnlockBranches.mjs';
import { simplexLikeDriver, tempDir, toxLikeDriver } from '../helpers.mjs';
import { CLOCK, UNLOCK_LAYOUT, UnlockWorld } from './roomUnlockWorld.mjs';
import { manualTimers } from './roomSessionWorld.mjs';
import { seeded } from './roomDriver.mjs';

export const builds = () => [toxLikeDriver(), simplexLikeDriver()];

export function roomsOf(w, { timers = manualTimers(), ...extra } = {}) {
  const tag = `${w.seed} profiles p${w.processes}`;
  return {
    files: w.files,
    keys: w.keys,
    bootId: async () => w.disk.bootId(),
    layout: UNLOCK_LAYOUT,
    minFree: 0,
    clock: () => CLOCK,
    count: (kind) => w.count?.(kind),
    random: seeded(`${tag} unlock`),
    storeRandom: seeded(`${tag} store`),
    sessionRandom: seeded(`${tag} session`),
    timers,
    ...extra,
  };
}

export async function profilesOver(w, { dataDir = null, drivers = builds(), ...rest } = {}) {
  const dir = dataDir ?? await tempDir();
  const timers = manualTimers();
  const profiles = await openProfiles(dir, { drivers, rooms: roomsOf(w, { timers, ...rest }) });
  return { profiles, dataDir: dir, timers, drivers };
}

export function freshWorld(seed) {
  return new UnlockWorld({ seed });
}

const bytesOf = (pin) => new TextEncoder().encode(pin);

export async function slotProfileIn(dataDir, normalPin, duressPin = null) {
  const profiles = await openProfiles(dataDir, { drivers: builds(), rooms: false });
  const session = await profiles.create({ normalPin: bytesOf(normalPin), duressPin: duressPin && bytesOf(duressPin), name: 'Old' });
  await session.lock();
  await profiles.close();
}

export async function observeProfilesUnlock(w, pin, { dataDir, rooms = {} }) {
  const { profiles } = await profilesOver(w, { dataDir, ...rooms });
  const seen = [];
  w.log = [];
  w.count = (kind) => seen.push(kind);
  let result;
  try {
    result = await profiles.unlock(bytesOf(pin));
  } finally {
    w.count = null;
  }
  const log = w.log;
  w.log = null;
  await result.session?.lock();
  await profiles.close();
  return { outcome: result.outcome, log, work: seen };
}

export async function roomBranchesThroughProfiles(containers, { slotPins = ['7770', '7771'], rooms = {} } = {}) {
  const out = {};
  for (const [name, [w, pin]] of Object.entries(await branchWorlds(containers, { seed: `profiles ${containers}` }))) {
    const dataDir = await tempDir();
    await slotProfileIn(dataDir, ...slotPins);
    w.newProcess();
    out[name] = await observeProfilesUnlock(w, pin, { dataDir, rooms });
  }
  return out;
}

export async function checkProfilesParity(containers, options) {
  const seen = await roomBranchesThroughProfiles(containers, options);
  assert.deepEqual(Object.values(seen).map((s) => s.outcome), ['open', 'open', 'open']);
  assert.deepEqual(comparable(seen.real.log), comparable(seen.sole.log), 'real and sole');
  assert.deepEqual(sameDisk(seen.duress.log), sameDisk(seen.real.log), 'duress and real');
  assert.ok(seen.real.work.length > 1000);
  assert.deepEqual(workSummary(seen.real.work), workSummary(seen.sole.work), 'real and sole');
  assert.deepEqual(workSummary(seen.duress.work), workSummary(seen.real.work), 'duress and real');
}

export async function slotBranchesBesideRooms({ normal = '7770', duress = '7771' } = {}) {
  const out = {};
  const base = await branchWorlds(1, { seed: 'slot beside rooms' });
  const [w0] = base.sole;
  const dataDir = await tempDir();
  await slotProfileIn(dataDir, normal, duress);
  for (const [name, pin] of [['normal', normal], ['duress', duress]]) {
    const w = w0.clone('slot beside rooms branch');
    const copy = await tempDir();
    await fs.cp(dataDir, copy, { recursive: true });
    out[name] = await observeProfilesUnlock(w, pin, { dataDir: copy });
  }
  return out;
}
