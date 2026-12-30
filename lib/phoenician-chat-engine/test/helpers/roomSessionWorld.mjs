import { fromHex, toHex } from '../../lib/phoenician-core/js/lib/bytes.js';
import { makeRoomSession } from '../../src/session/roomSession.js';
import { ROOM_UNLOCK_SCREENS } from '../../src/session/roomUnlock.js';
import { DRIVERS, UNLOCK_LAYOUT } from './roomUnlockWorld.mjs';
import { seeded } from './roomDriver.mjs';

export function fakeIdentityDrivers(seed = 'drivers') {
  const random = seeded(seed);
  const minted = [];
  const drivers = DRIVERS.map((id) => ({
    id,
    async mintIdentity() {
      const state = { id, secret: toHex(random(16)) };
      minted.push(state);
      return state;
    },
    encodeIdentity: (state) => ({ ...state }),
    decodeIdentity: (value) => (value && typeof value.secret === 'string' ? { ...value } : null),
  }));
  return { drivers, minted };
}

export function byteIdentityDrivers(seed = 'byte drivers') {
  const random = seeded(seed);
  const drivers = DRIVERS.map((id) => ({
    id,
    async mintIdentity() { return { id, secret: random(16) }; },
    encodeIdentity: (state) => ({ id: state.id, secret: toHex(state.secret) }),
    decodeIdentity: (value) => (value && typeof value.secret === 'string' ? { id: value.id, secret: fromHex(value.secret) } : null),
  }));
  return { drivers };
}

export function manualTimers() {
  const pending = new Map();
  let next = 1;
  return {
    set(fn) {
      const id = next;
      next += 1;
      pending.set(id, fn);
      return id;
    },
    clear(id) {
      pending.delete(id);
    },
    get count() {
      return pending.size;
    },
    async fire() {
      const fns = [...pending.values()];
      pending.clear();
      for (const fn of fns) await fn();
    },
  };
}

export async function openSession(w, pin, {
  drivers = fakeIdentityDrivers().drivers, timers = manualTimers(), failures = [], make = makeRoomSession, withIdentities = true,
} = {}) {
  const opened = await w.unlock.attempt(pin);
  if (opened.screen !== ROOM_UNLOCK_SCREENS.open) return { screen: opened.screen, session: null, timers };
  const session = await make({
    unlock: w.unlock, store: w.store, files: w.files, room: opened.room, drivers, layout: UNLOCK_LAYOUT, timers,
    onFailure: (failure) => failures.push(failure), random: seeded(`${w.seed} session ${w.processes}`),
  });
  if (withIdentities) await session.makeIdentities();
  return {
    screen: opened.screen, session, room: opened.room, timers, failures,
  };
}

export async function saved(session, timers) {
  await timers.fire();
  await session.flush();
}
