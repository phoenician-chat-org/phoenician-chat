import { promises as fs } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { DEFAULT_KDF } from '../../lib/phoenician-core/js/lib/kdf.js';
import { ROOMS_DIR, createRoomStore, nodeRoomFiles } from './roomStore.js';
import { androidRoomKeys, linuxDeviceKeys, readBootId } from './deviceKeys.js';
import { androidDeadlineDevice, createDeadlineKeys, linuxDeadlineDevice } from './deadlineKeys.js';
import { readRoomBinding } from './roomBinding.js';
import { readScreenLockAtUnlock } from './rekey.js';
import { ROOM_UNLOCK_SCREENS, createRoomUnlock } from './roomUnlock.js';
import { makeRoomSession, wipeRoom } from './roomSession.js';
import { IMAGE_CELL_BYTES } from './imageCells.js';
import {
  MIGRATED_CONTACTS, answeredKeys, askDeadlineWindow, emptyOldProfile, finishMigration, finishOnStart, migratedState, migrationDummies, notMovedIsEmpty, publicNotMoved,
  oldCellReferences, oldDatabaseLinks, oldSlotsPresent, openOldCells, readOldSalts, removeOldRing,
} from './migrate.js';
import { RoomStoreError } from './roomStore.js';
import {
  openSealedOldRing, removeDeadSealedRing, sealOldRing, sealedRingSeen,
} from './sealedOldRing.js';

export const ROOM_UNLOCK_REFUSALS = Object.freeze({
  reboot: 'STORAGE_RESTART',
  unwritable: 'STORAGE_UNWRITABLE',
  corrupt: 'CORRUPT',
  error: 'UNLOCK_ERROR',
});

export class RoomUnlockError extends Error {
  constructor(code) {
    super(code);
    this.name = 'RoomUnlockError';
    this.code = code;
  }
}

const S = ROOM_UNLOCK_SCREENS;

async function fromContent(run) {
  try {
    return await run();
  } catch {
    throw new RoomUnlockError(ROOM_UNLOCK_REFUSALS.error);
  }
}
const readText = (p) => fs.readFile(p, 'utf8');

const seenFloorOf = (files, oldRing) => async () => Math.max((await oldRing())?.seen ?? 0, await sealedRingSeen(files));

export function linuxRoomDevice(dataDir, { oldRing = async () => null } = {}) {
  const files = nodeRoomFiles(dataDir);
  return {
    files,
    keys: linuxDeviceKeys({ machineId: () => readText('/etc/machine-id') }),
    deadlines: createDeadlineKeys({ device: linuxDeadlineDevice(files), files, seenFloor: seenFloorOf(files, oldRing) }),
    bootId: readBootId(readText),
  };
}

export function androidRoomDevice(dataDir, { keystore, oldRing = async () => null } = {}) {
  if (typeof keystore?.hwKey !== 'function') throw new TypeError('androidRoomDevice needs the keystore bridge');
  const files = nodeRoomFiles(dataDir);
  return {
    files,
    keys: androidRoomKeys(keystore, { legacyAuth: () => readScreenLockAtUnlock(dataDir) }),
    deadlines: createDeadlineKeys({ device: androidDeadlineDevice(keystore), files, seenFloor: seenFloorOf(files, oldRing) }),
    bootId: readBootId(readText),
    unboundBindingId: 0,
  };
}

export function refusalOf(screen) {
  return Object.hasOwn(ROOM_UNLOCK_REFUSALS, screen) ? new RoomUnlockError(ROOM_UNLOCK_REFUSALS[screen]) : null;
}

export async function unlockBoth(pin, {
  startRooms = null, scanSlots, attemptRoom = null, openSlot, bound = null,
}) {
  if (startRooms) await startRooms();
  const decision = await scanSlots(pin);
  const room = attemptRoom ? await attemptRoom(pin, { bound }) : null;
  if (room?.session) return { outcome: 'open', session: room.session, room: true };
  const refusal = room && refusalOf(room.screen);
  if (refusal) throw refusal;
  if (decision.outcome === 'reject') return { outcome: 'reject' };
  return openSlot(decision);
}

export function createRoomProfiles({
  files, keys, deadlines = null, bootId, layout, minFree, drivers, halves, kdf = DEFAULT_KDF,
  random, storeRandom, sessionRandom, clock = null, timers, count, createUnlock = createRoomUnlock, createStore = createRoomStore, dataDir = '',
  slotTaken = async () => false, oldCellBytes = IMAGE_CELL_BYTES, migrateRandom = (n) => new Uint8Array(randomBytes(n)),
  migratedContacts = MIGRATED_CONTACTS, oldRing = async () => null, sealSource = undefined, unboundBindingId = null,
  legacyAuth = () => (dataDir ? readScreenLockAtUnlock(dataDir) : false),
}) {
  const store = createStore({
    files, keys, bootId, ...(layout ? { layout } : {}), ...(minFree === undefined ? {} : { minFree }),
    ...(storeRandom ? { random: storeRandom } : {}), count,
  });
  const unlock = createUnlock({
    store, files, keys, deadlines, drivers: drivers.map((d) => d.id), halves, kdf, clock, count, ...(random ? { random } : {}),
    afterTmp: () => inTurn(() => finishOnStart(store, files, { seal, keys })),
    unboundBindingId,
  });
  const effectiveNow = async () => {
    if (clock) return clock();
    if (deadlines) return deadlines.effective();
    return Math.floor(Date.now() / 1000);
  };
  const present = () => files.exists(ROOMS_DIR);
  const targetOrZero = async () => (await readRoomBinding(files).catch(() => null))?.target ?? 0;
  const oldSlotsNamed = () => oldSlotsPresent(files).catch(() => true);
  async function dormantBindingState(oldSlots) {
    const binding = await readRoomBinding(files).catch(() => null);
    const target = binding?.target ?? 0;
    return {
      screen: S.ready, target, targetNamed: oldSlots && target === 0, pending: oldSlots && target !== 0 ? [0] : [], perUseAuth: binding?.perUseAuth ?? false,
    };
  }
  async function sealWithRooms() {
    if (await present()) await sealOldRing(files, deadlines, sealSource);
  }
  const seal = deadlines ? sealWithRooms : null;
  let oldRingWork = Promise.resolve();
  function inTurn(work) {
    const run = oldRingWork.then(work);
    oldRingWork = run.catch(() => {});
    return run;
  }
  const removeOldRingInTurn = () => inTurn(() => removeOldRing(store, files, { seal, keys }));
  async function oldRings() {
    const rings = [];
    const live = await oldRing();
    if (live) rings.push(live);
    const sealed = deadlines ? await openSealedOldRing(files, deadlines) : null;
    if (sealed) rings.push(sealed);
    return rings;
  }

  async function deadlineWindowNow() {
    if (!deadlines) return { effective: await effectiveNow(), window: { answers: new Map(), ready: true } };
    const ask = (cls, slot) => deadlines.ask(cls, slot);
    let effective = await effectiveNow();
    let window = await askDeadlineWindow(ask, effective);
    if (window.ready) return { effective, window };
    await deadlines.tend({ headExists: unlock.ids.length > 0 });
    effective = await effectiveNow();
    window = await askDeadlineWindow(ask, effective);
    return { effective, window };
  }

  async function openSession(room) {
    const listeners = new Set();
    let failed = null;
    const session = await makeRoomSession({
      unlock, store, files, room, drivers, halves, layout: store.layout, dataDir, slotTaken, deadlines, oldRings,
      ...(timers ? { timers } : {}), ...(sessionRandom ? { random: sessionRandom } : {}),
      onFailure: (failure) => {
        failed = failure;
        for (const listener of [...listeners]) listener(failure);
      },
    });
    session.onSaveFailed = (listener) => {
      if (failed) {
        queueMicrotask(() => listener(failed));
        return () => {};
      }
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
    return session;
  }

  async function attemptRoom(pin, restore, bound) {
    const result = await unlock.attempt(pin, { bound });
    try {
      if (result.screen !== S.open) return result;
      if (restore) result.room.restore = restore;
      try {
        return { screen: S.open, session: await openSession(result.room) };
      } catch {
        wipeRoom(result.room);
        unlock.abandon();
        throw new RoomUnlockError(ROOM_UNLOCK_REFUSALS.error);
      }
    } finally {
      await unlock.afterScreen();
    }
  }

  return Object.freeze({
    unlock,
    store,
    present,

    async start() {
      if (!(await present())) return { screen: S.ready };
      return unlock.start();
    },

    async ready() {
      if (unlock.started || !(await present())) return;
      const refusal = refusalOf((await unlock.start()).screen);
      if (refusal) throw refusal;
    },

    async tend() {
      if (!deadlines || !unlock.started || !(await present())) return;
      await deadlines.tend({ headExists: unlock.ids.length > 0 });
      await removeOldRingInTurn();
      await inTurn(async () => removeDeadSealedRing(files, await deadlines.effective()));
    },

    async listed() {
      if (!(await present())) return [];
      if (unlock.started) return unlock.ids;
      return (await files.list(ROOMS_DIR)).filter((name) => !name.endsWith('.tmp'));
    },

    async bindingIds() {
      const fromRooms = await present() ? await unlock.bindingIds() : null;
      const ids = new Set(fromRooms?.length ? fromRooms : [await targetOrZero()]);
      if (await oldSlotsPresent(files).catch(() => false)) ids.add(0);
      return [...ids].sort((a, b) => a - b);
    },

    async attempt(pin, { restore = null, bound = null } = {}) {
      if (!(await present())) return { screen: S.wrong };
      return attemptRoom(pin, restore, bound);
    },

    async migrate({
      pin, id, duress, old, ring = null, bound = null,
    }) {
      if (!unlock.started) {
        const started = await unlock.start();
        const refusal = refusalOf(started.screen);
        if (refusal) throw refusal;
      }
      let notMoved = null;
      try {
        const { effective, window } = await deadlineWindowNow();
        if (!window.ready) throw new RoomUnlockError(ROOM_UNLOCK_REFUSALS.error);
        const source = duress ? emptyOldProfile() : old;
        const work = { random: migrateRandom, count };
        const dummies = await migrationDummies(effective, migrateRandom);
        const references = await fromContent(() => oldCellReferences(source, ring, { dummies, ...work }));
        const cells = await openOldCells(files, id, references, { cellBytes: oldCellBytes, ...work });
        const salts = await readOldSalts(files, id);
        const links = await oldDatabaseLinks(files, id);
        const answered = answeredKeys(window.answers);
        const made = await unlock.migrate({
          // duress: the old profile has a Wipe PIN, so the notice shows as on the login branch (parity)
          pin, id, links, bound, restoreDuress: duress ? 1 : Number(old.hasDuress === true),
          build: async (gen, { rho }) => {
            const built = await fromContent(() => migratedState(gen, source, {
              layout: store.layout, cells, salts, rho, ring, keys: answered, effective, dummies, contactSlots: migratedContacts, ...work,
            }));
            notMoved = duress ? publicNotMoved(built.notMoved) : built.notMoved;
            if (duress) return { state: gen, cells: [] };
            return built;
          },
        });
        const refusal = refusalOf(made.screen);
        if (refusal) throw refusal;
        if (made.screen !== S.created) throw new RoomUnlockError(ROOM_UNLOCK_REFUSALS.error);
        await finishMigration(store, files, id, { strict: true, keys });
        await removeOldRingInTurn();
      } catch (err) {
        if (err instanceof RoomUnlockError) {
          unlock.abandon();
          throw err;
        }
        if (!(err instanceof RoomStoreError) && typeof err?.code !== 'string') throw err;
        unlock.abandon();
        throw new RoomUnlockError(store.failed() ? ROOM_UNLOCK_REFUSALS.reboot : ROOM_UNLOCK_REFUSALS.error);
      }
      const opened = await this.attempt(pin, { restore: old.restore, bound });
      if (!opened.session) throw refusalOf(opened.screen) ?? new RoomUnlockError(ROOM_UNLOCK_REFUSALS.error);
      opened.session.notMoved = notMoved && !notMovedIsEmpty(notMoved) ? notMoved : null;
      return opened.session;
    },

    async toggleBinding(options = {}) {
      const result = await unlock.toggleBinding({ ...options, oldSlots: await oldSlotsNamed() });
      if (result.screen === S.pending) throw Object.assign(new Error('a screen-lock change is still pending'), { code: 'TOGGLE_PENDING' });
      const refusal = refusalOf(result.screen);
      if (refusal) throw refusal;
      return result.bindingId;
    },

    async screenLockState() {
      const oldSlots = await oldSlotsNamed();
      const state = await present() ? await unlock.bindingState({ oldSlots }) : await dormantBindingState(oldSlots);
      const refusal = refusalOf(state.screen);
      if (refusal) throw refusal;
      return {
        on: state.target === 0 ? (await legacyAuth()) === true : state.perUseAuth,
        pending: state.pending.length > 0,
        toggles: state.pending.length <= 1,
        ...(state.targetNamed || state.pending.length === 0 ? {} : { newBindingId: state.target }),
      };
    },

    screenLock: () => unlock.screenLock(),

    async taken(pin, { bound = null } = {}) {
      if (!(await present())) return false;
      const result = await unlock.taken(pin, { bound });
      const refusal = refusalOf(result.screen);
      if (refusal) throw refusal;
      return result.screen === S.taken;
    },

    async create({ pin, name = '', bound = null }) {
      const result = await unlock.create({ pin, name, bound });
      if (result.screen === S.taken) throw Object.assign(new Error('Choose different PINs.'), { code: 'PROFILE_COLLISION' });
      const refusal = refusalOf(result.screen);
      if (refusal) throw refusal;
      return result.id;
    },
  });
}
