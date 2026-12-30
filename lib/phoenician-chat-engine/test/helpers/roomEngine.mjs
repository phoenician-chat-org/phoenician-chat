import { openProfiles } from '../fast-kdf.mjs';
import { startEngine } from '../../src/engine/engine.js';
import { createDeadlineKeys, linuxDeadlineDevice } from '../../src/session/deadlineKeys.js';
import { DEADLINE_NOT_NOW, RingNotReadyError } from '../../lib/phoenician-core/js/lib/deadline.js';
import { tempDir } from '../helpers.mjs';
import { record, settle } from '../engine/helpers.mjs';
import { CLOCK } from './roomUnlockWorld.mjs';
import { regionLayout } from '../../lib/phoenician-core/js/lib/room.js';
import { roomsOf, freshWorld } from './roomProfilesWorld.mjs';
import { manualTimers } from './roomSessionWorld.mjs';
import { seeded } from './roomDriver.mjs';

export const ROOM_PIN_TEXT = '4826';
export const ENGINE_LAYOUT = regionLayout({
  stateBlocks: 32, cellCount: 6, cellBlocks: 1, spares: 2, cursorEvery: 2,
});
const pinBytes = (text) => new TextEncoder().encode(text);

export function roomClock(seconds = CLOCK) {
  return { s: seconds, mono: 0 };
}

function deepStack() {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 64;
  const { stack } = new Error();
  Error.stackTraceLimit = limit;
  return stack;
}

export function gatedDeadlines(w, clock, seed) {
  const random = seeded(`${seed} deadline os`);
  const keys = createDeadlineKeys({
    device: linuxDeadlineDevice(w.files, { random: (n) => random(n) }),
    files: w.files,
    now: () => clock.s,
    monotonic: () => clock.mono,
  });
  const gate = {
    closed: false, asked: 0, only: null, refusedOnly: 0, resetRefused: false,
  };
  const deadlines = {
    tend: (options) => keys.tend(options),
    reset: async (options) => {
      if (gate.resetRefused) throw new RingNotReadyError(null);
      return keys.reset(options);
    },
    effective: () => keys.effective(),
    forget: (...args) => keys.forget(...args),
    clear: () => keys.clear(),
    cached: (...args) => keys.cached(...args),
    async ask(cls, slot) {
      gate.asked += 1;
      if (gate.closed) return { status: DEADLINE_NOT_NOW };
      if (gate.only && deepStack().includes(gate.only)) {
        gate.refusedOnly += 1;
        return { status: DEADLINE_NOT_NOW };
      }
      return keys.ask(cls, slot);
    },
  };
  return { deadlines, gate, keys };
}

async function openRoomUser(t, net, user) {
  const { w, clock, deadlines, dataDir } = user;
  const timers = manualTimers();
  const profiles = await openProfiles(dataDir, { drivers: [net.driver], rooms: roomsOf(w, { timers, deadlines, layout: ENGINE_LAYOUT }) });
  await deadlines.tend({ headExists: user.created });
  const session = user.created
    ? (await profiles.unlock(pinBytes(ROOM_PIN_TEXT))).session
    : await profiles.create({ normalPin: pinBytes(ROOM_PIN_TEXT), name: 'Me' });
  user.created = true;
  const engine = await startEngine({ session, drivers: [net.driver], now: () => clock.s * 1000 });
  Object.assign(user, {
    profiles, session, engine, timers, events: record(engine), closed: false,
  });
  t.after(() => user.shutdown());
  return user;
}

export async function makeRoomUser(t, net, seed, clock) {
  const w = freshWorld(seed);
  const { deadlines, gate } = gatedDeadlines(w, clock, seed);
  const user = {
    w, clock, deadlines, gate, dataDir: await tempDir(), created: false,
    async shutdown() {
      if (user.closed) return;
      user.closed = true;
      await user.engine.stop().catch(() => {});
      await user.session.lock();
      await user.profiles.close();
    },
  };
  return openRoomUser(t, net, user);
}

export async function restartRoomUser(t, net, user) {
  await user.shutdown();
  user.w.newProcess();
  return openRoomUser(t, net, user);
}

export async function roomFriend(t, net, seed, other, clock) {
  const user = await makeRoomUser(t, net, seed, clock);
  const contact = await user.engine.addFriend(await other.engine.myAddress(), 'Friend');
  const run = () => settle(net, [user.engine, other.engine]);
  await run();
  const request = other.engine.pendingRequests().at(-1);
  const back = await other.engine.acceptRequest(request.requester, 'Carol');
  await run();
  return { user, id: contact.id, otherId: back.id };
}

export async function roomPair(t, net, seed, clock = roomClock()) {
  const alice = await makeRoomUser(t, net, `${seed} alice`, clock);
  const bob = await makeRoomUser(t, net, `${seed} bob`, clock);
  const aContact = await alice.engine.addFriend(await bob.engine.myAddress(), 'Bob');
  const run = () => settle(net, [alice.engine, bob.engine]);
  await run();
  const [request] = bob.engine.pendingRequests();
  const bContact = await bob.engine.acceptRequest(request.requester, 'Alice');
  await run();
  return {
    alice, bob, aId: aContact.id, bId: bContact.id, run, clock,
  };
}
