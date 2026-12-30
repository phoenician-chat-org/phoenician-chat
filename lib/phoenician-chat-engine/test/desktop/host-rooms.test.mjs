import test from 'node:test';
import assert from 'node:assert/strict';
import { LOCKED_EVENT, SAVE_FAILED_EVENT } from '../../desktop/host.js';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { roomUnlockText } from '../../src/text/warnings.js';
import { heldStarts, makeHost, withConnection } from './helpers.mjs';
import { freshWorld, roomsOf, slotProfileIn } from '../helpers/roomProfilesWorld.mjs';
import { tempDir } from '../helpers.mjs';
import { manualTimers } from '../helpers/roomSessionWorld.mjs';
import { MODES } from '../engine/helpers.mjs';
import { UnlockWorld } from '../helpers/roomUnlockWorld.mjs';

const ROOM_PIN = 'room-pin-1';
const SLOT_PIN = 'slot-pin-1';

async function hostWithRoom(t, seed, { failSync = () => false, hostOptions = {}, roomOptions = {} } = {}) {
  const w = freshWorld(seed);
  await w.unlock.start();
  await w.unlock.create({ pin: ROOM_PIN, name: 'Room', id: 'r1' });
  w.newProcess();
  const timers = manualTimers();
  const files = {
    ...w.files,
    async sync(h) {
      if (failSync()) throw Object.assign(new Error('injected sync failure'), { code: 'EIO' });
      return w.files.sync(h);
    },
  };
  const net = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096 });
  const dataDir = await tempDir();
  await slotProfileIn(dataDir, SLOT_PIN);
  const h = await makeHost(t, net, { dataDir, rooms: roomsOf(w, { timers, files, ...roomOptions }), ...hostOptions });
  return { w, timers, ...h };
}

async function hostAfterMove(t, seed, { delay = 0, hostOptions = {} } = {}) {
  const w = new UnlockWorld({ seed, android: true });
  await w.unlock.start();
  await w.unlock.create({ pin: ROOM_PIN, name: 'Room', id: 'r1' });
  const { room } = await w.unlock.attempt(ROOM_PIN);
  await w.addDuress(room, MOVED_WIPE_PIN);
  w.newProcess();
  await w.unlock.start();
  await w.unlock.toggleBinding({ perUseAuth: true });
  w.newProcess();
  const net = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096 });
  const h = await makeHost(t, net, {
    dataDir: await tempDir(), rooms: roomsOf(w, { timers: manualTimers() }), unlockFailureDelayMs: delay, ...hostOptions,
  });
  return { w, ...h };
}

const MOVED_WIPE_PIN = 'wipe-pin-9';
const askOf = ({ keepWipePin, wipePinLost }) => ({ keepWipePin, wipePinLost });

const locksTold = (events) => events.filter((e) => e.type === LOCKED_EVENT).length;

async function until(seen) {
  for (let turn = 0; turn < 10_000 && !seen(); turn += 1) await new Promise((resolve) => { setImmediate(resolve); });
  assert.ok(seen());
}

test('the host unlocks a room and an old-format profile on one device, refuses a wrong PIN, and never names the format', async (t) => {
  const { value } = await hostWithRoom(t, 'v3w-14');
  assert.equal((await value('app:state')).hasProfiles, true);
  for (const pin of [ROOM_PIN, SLOT_PIN]) {
    assert.equal(await value('profile:unlock', { pin }), true);
    assert.equal((await value('app:state')).unlocked, true);
    await value('session:lock');
  }
  assert.equal(await value('profile:unlock', { pin: 'wrong-pin-1' }), false);
});

test('a refused room unlock gives one fixed sentence: the error line for the PIN that met the failed sync, then the restart sentence for every PIN of either format', async (t) => {
  let syncsFail = false;
  const { failure } = await hostWithRoom(t, 'v3w-15', { failSync: () => syncsFail });
  syncsFail = true;
  assert.equal(await failure('profile:unlock', { pin: ROOM_PIN }), roomUnlockText('UNLOCK_ERROR'));
  syncsFail = false;
  for (const pin of [ROOM_PIN, SLOT_PIN, 'wrong-pin-1']) {
    assert.equal(await failure('profile:unlock', { pin }), roomUnlockText('STORAGE_RESTART'));
  }
});

test('a room session that fails to save locks the host, sends saveFailed once, and the next unlock screen carries it until an unlock', async (t) => {
  const {
    w, timers, events, value,
  } = await hostWithRoom(t, 'v3w-16');
  assert.equal(await value('profile:unlock', { pin: ROOM_PIN }), true);
  assert.ok(timers.count > 0);
  w.disk.control = { failAt: w.disk.opCount + 3 };
  await timers.fire();
  await until(() => events.some((e) => e.type === SAVE_FAILED_EVENT));
  w.disk.control = null;
  assert.equal(events.filter((e) => e.type === SAVE_FAILED_EVENT).length, 1);
  const state = await value('app:state');
  assert.equal(state.unlocked, false);
  assert.equal(state.saveFailed, true);
  assert.equal(locksTold(events), 1);
  assert.equal(await value('profile:unlock', { pin: ROOM_PIN }), true);
  assert.equal((await value('app:state')).saveFailed, undefined);
});

test('a room refusal waits the wrong-PIN delay before its sentence', async (t) => {
  const delay = 150;
  let syncsFail = false;
  const { failure } = await hostWithRoom(t, 'v3w-15b', { failSync: () => syncsFail, hostOptions: { unlockFailureDelayMs: delay } });
  syncsFail = true;
  const started = Date.now();
  assert.equal(await failure('profile:unlock', { pin: ROOM_PIN }), roomUnlockText('UNLOCK_ERROR'));
  assert.ok(Date.now() - started >= delay - 10);
});

test('a save that fails while the user locks still reaches the unlock screen', async (t) => {
  const {
    w, events, value,
  } = await hostWithRoom(t, 'v3w-28');
  assert.equal(await value('profile:unlock', { pin: ROOM_PIN }), true);
  w.disk.control = { failAt: w.disk.opCount + 3 };
  await value('session:lock');
  w.disk.control = null;
  assert.equal((await value('app:state')).saveFailed, true);
  assert.equal(events.filter((e) => e.type === SAVE_FAILED_EVENT).length, 1);
  assert.equal(locksTold(events), 0, 'the lock was asked for');
});

function captureRoomSessions(t) {
  const sessions = [];
  Object.defineProperty(Object.prototype, 'onSaveFailed', {
    configurable: true,
    set(listen) {
      sessions.push(this);
      Object.defineProperty(this, 'onSaveFailed', {
        configurable: true, enumerable: true, writable: true, value: listen,
      });
    },
  });
  t.after(() => { delete Object.prototype.onSaveFailed; });
  return sessions;
}

test('a save that fails while the host is still starting the session locks it once started, and no network starts', async (t) => {
  const sessions = captureRoomSessions(t);
  let fail = async () => {};
  let startCalls = 0;
  const startingTor = {
    async start() { startCalls += 1; await fail(); },
    async stop() {},
    async restart() {},
    onExit() {},
    status: () => ({
      running: true, port: 40123, bootstrap: 100, versionWarning: false,
    }),
  };
  const { driver, calls, release } = heldStarts(MODES['tox-like']().driver);
  release();
  const {
    w, timers, events, value,
  } = await hostWithRoom(t, 'v3w-29 tor', {
    hostOptions: {
      drivers: [driver], torDrivers: [driver], torNetwork: { mode: 'tor', proxy: '127.0.0.1:40123' }, torProbe: async () => true, tor: startingTor,
    },
  });
  fail = async () => {
    const session = sessions.at(-1);
    await session.saveHistory({ v: 1, messages: [] });
    w.disk.control = { failAt: w.disk.opCount + 3 };
    await timers.fire();
    await until(() => session.locked);
  };
  assert.equal(await value('profile:unlock', { pin: ROOM_PIN, half: 'tor' }), true);
  assert.equal(startCalls, 1);
  await until(() => events.some((e) => e.type === SAVE_FAILED_EVENT));
  w.disk.control = null;
  const state = await value('app:state');
  assert.equal(state.unlocked, false);
  assert.equal(state.saveFailed, true);
  assert.equal(locksTold(events), 1);
  assert.deepEqual(calls, []);
});

test('a save that fails while the networks start locks the session', async (t) => {
  let fail = async () => {};
  let startCalls = 0;
  let stopCalls = 0;
  const driver = withConnection(MODES['tox-like']().driver, (conn) => {
    const start = conn.start.bind(conn);
    const stop = conn.stop.bind(conn);
    return Object.assign(conn, {
      async start() {
        startCalls += 1;
        await fail();
        return start();
      },
      async stop() {
        stopCalls += 1;
        return stop();
      },
    });
  });
  const {
    w, timers, events, value,
  } = await hostWithRoom(t, 'v3w-29', {
    hostOptions: { drivers: [driver] },
  });
  fail = async () => {
    w.disk.control = { failAt: w.disk.opCount + 3 };
    await timers.fire();
    await until(() => w.disk.control === null || w.disk.opCount >= w.disk.control.failAt);
  };
  assert.equal(await value('profile:unlock', { pin: ROOM_PIN }), true);
  await until(() => events.some((e) => e.type === SAVE_FAILED_EVENT));
  assert.deepEqual([startCalls, stopCalls], [1, 1]);
  w.disk.control = null;
  const state = await value('app:state');
  assert.equal(state.unlocked, false);
  assert.equal(state.saveFailed, true);
  assert.equal(locksTold(events), 1);
});

for (const [name, pin] of [['Login', ROOM_PIN], ['Wipe', 'wipe-pin-1']]) {
  test(`a New Identity that fails by the ${name} PIN locks and sends locked once, and a refused PIN or an asked lock sends none`, async (t) => {
    const {
      w, events, value, failure,
    } = await hostWithRoom(t, `new-identity-fails-${name}`);
    const utf8 = (text) => new TextEncoder().encode(text);
    await value('profile:unlock', { pin: ROOM_PIN });
    assert.equal(await value('profile:change-credentials', {
      current: utf8(ROOM_PIN), duress: utf8('wipe-pin-1'), duressConfirm: utf8('wipe-pin-1'), duressMode: 'set',
    }), true);
    await value('session:lock');
    await value('profile:unlock', { pin });
    assert.equal(await value('profile:new-identity', { pin: 'wrong-pin-1' }), false);
    assert.equal(locksTold(events), 0);
    w.disk.control = { failAt: w.disk.opCount + 1 };
    await failure('profile:new-identity', { pin });
    w.disk.control = null;
    assert.equal((await value('app:state')).unlocked, false);
    assert.equal(locksTold(events), 1);
  });
}

test('in a room the host sets a Wipe PIN, refuses a taken one like a wrong current PIN, and New Identity deletes the room by either PIN', async (t) => {
  const { value, w } = await hostWithRoom(t, 'v3w-30');
  const utf8 = (text) => new TextEncoder().encode(text);
  const WIPE = 'wipe-pin-1';
  assert.equal(await value('profile:unlock', { pin: ROOM_PIN }), true);
  for (const [current, duress] of [['wrong-pin-1', WIPE], [ROOM_PIN, SLOT_PIN]]) {
    assert.equal(await value('profile:change-credentials', {
      current: utf8(current), duress: utf8(duress), duressConfirm: utf8(duress), duressMode: 'set',
    }), false);
  }
  assert.equal(await value('profile:change-credentials', {
    current: utf8(ROOM_PIN), duress: utf8(WIPE), duressConfirm: utf8(WIPE), duressMode: 'set',
  }), true);
  await value('session:lock');
  assert.equal(await value('profile:unlock', { pin: WIPE }), true);
  assert.equal(await value('profile:new-identity', { pin: 'wrong-pin-1' }), false);
  assert.notEqual(await value('profile:new-identity', { pin: WIPE }), false);
  assert.deepEqual(await w.files.list('rooms'), []);
  assert.equal(await value('profile:unlock', { pin: SLOT_PIN }), true);
});

test('after a move the overview asks to keep the Wipe PIN; a wrong PIN waits and is refused, skip turns the ask into the notice until a Wipe PIN is set', async (t) => {
  const delay = 120;
  const { value, failure } = await hostAfterMove(t, 'v3w-31', { delay });
  const utf8 = (text) => new TextEncoder().encode(text);
  assert.equal(await value('profile:unlock', { pin: ROOM_PIN }), true);
  assert.deepEqual(askOf(await value('chat:overview')), { keepWipePin: true, wipePinLost: true });
  const started = Date.now();
  assert.equal(await value('profile:keep-wipe-pin', { pin: utf8('wrong-pin-1') }), false);
  assert.ok(Date.now() - started >= delay - 10);
  assert.equal(await failure('profile:keep-wipe-pin', { pin: utf8('wrong-pin-1'), skip: true }), 'invalid request');
  assert.equal(await value('profile:keep-wipe-pin', { skip: true }), true);
  assert.deepEqual(askOf(await value('chat:overview')), { keepWipePin: undefined, wipePinLost: true });
  await value('session:lock');
  assert.equal(await value('profile:unlock', { pin: ROOM_PIN }), true);
  assert.deepEqual(askOf(await value('chat:overview')), { keepWipePin: undefined, wipePinLost: true });
  assert.equal(await value('profile:change-credentials', {
    current: utf8(ROOM_PIN), duress: utf8('wipe-pin-2'), duressConfirm: utf8('wipe-pin-2'), duressMode: 'set',
  }), true);
  assert.deepEqual(askOf(await value('chat:overview')), { keepWipePin: undefined, wipePinLost: undefined });
});

test('for the native screens app:state carries the ask to keep the Wipe PIN and the notice while unlocked, and neither while locked', async (t) => {
  const { value } = await hostAfterMove(t, 'v6b-8', { hostOptions: { nativeCredentials: true } });
  assert.deepEqual(askOf(await value('app:state')), { keepWipePin: undefined, wipePinLost: undefined });
  assert.equal(await value('profile:unlock', { pin: ROOM_PIN }), true);
  assert.deepEqual(askOf(await value('app:state')), { keepWipePin: true, wipePinLost: true });
  assert.equal(await value('profile:keep-wipe-pin', { skip: true }), true);
  assert.deepEqual(askOf(await value('app:state')), { keepWipePin: undefined, wipePinLost: true });
  await value('session:lock');
  assert.deepEqual(askOf(await value('app:state')), { keepWipePin: undefined, wipePinLost: undefined });
});

test('the old Wipe PIN typed on the ask keeps it, and the overview asks nothing more', async (t) => {
  const { value } = await hostAfterMove(t, 'v3w-32');
  const utf8 = (text) => new TextEncoder().encode(text);
  assert.equal(await value('profile:unlock', { pin: ROOM_PIN }), true);
  assert.equal(await value('profile:keep-wipe-pin', { pin: utf8(MOVED_WIPE_PIN) }), true);
  assert.deepEqual(askOf(await value('chat:overview')), { keepWipePin: undefined, wipePinLost: undefined });
  await value('session:lock');
  assert.equal(await value('profile:unlock', { pin: MOVED_WIPE_PIN }), true);
  assert.deepEqual(askOf(await value('chat:overview')), { keepWipePin: undefined, wipePinLost: undefined });
});

test('after a move that left something out, the overview carries the list until the notice is seen', async (t) => {
  const fs = await import('node:fs/promises');
  const path = await import('node:path');
  const w = freshWorld('v5m-32');
  const dataDir = await tempDir();
  await slotProfileIn(dataDir, SLOT_PIN);
  const [id] = await fs.readdir(path.join(dataDir, 'slots'));
  if (!w.disk.exists('media')) w.disk.mkdir('media');
  w.disk.create(`media/${id}`, { exclusive: false });
  w.disk.write(`media/${id}`, 0, new Uint8Array(10));
  const net = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096 });
  const { value } = await makeHost(t, net, { dataDir, rooms: roomsOf(w, { timers: manualTimers() }) });
  assert.equal(await value('profile:unlock', { pin: SLOT_PIN }), true);
  assert.deepEqual((await value('chat:overview')).notMoved, {
    contacts: [], identities: 0, images: 0, vaultFiles: 0, groups: 0, devices: 0, name: false, cellFiles: ['media'],
  });
  assert.equal(await value('profile:not-moved-seen'), true);
  assert.equal((await value('chat:overview')).notMoved, undefined);
});

test('a move by either PIN shows the one-time ask and the notice, and a refused entry waits the delay', async (t) => {
  const fs = await import('node:fs/promises');
  const delay = 120;
  const OLD_WIPE = 'slot-wipe-1';
  const source = await tempDir();
  await slotProfileIn(source, SLOT_PIN, OLD_WIPE);
  const utf8 = (text) => new TextEncoder().encode(text);
  const seen = {};
  for (const pin of [SLOT_PIN, OLD_WIPE]) {
    const dataDir = await tempDir();
    await fs.cp(source, dataDir, { recursive: true });
    const w = freshWorld(`v5m-41 ${pin}`);
    const net = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096 });
    const { value } = await makeHost(t, net, { dataDir, rooms: roomsOf(w, { timers: manualTimers() }), unlockFailureDelayMs: delay });
    assert.equal(await value('profile:unlock', { pin }), true, pin);
    const { keepWipePin, wipePinLost } = await value('chat:overview');
    const started = Date.now();
    const kept = await value('profile:keep-wipe-pin', { pin: utf8('wrong-pin-9') });
    seen[pin] = { keepWipePin, wipePinLost, kept, waited: Date.now() - started >= delay - 10 };
  }
  assert.deepEqual(seen[OLD_WIPE], seen[SLOT_PIN]);
  assert.deepEqual(seen[SLOT_PIN], { keepWipePin: true, wipePinLost: true, kept: false, waited: true });
});

test('when the network cannot start, the host locks the room, so the next unlock reaches the network again', async (t) => {
  const { driver } = MODES['tox-like']();
  let starts = 0;
  const failing = withConnection(driver, (conn) => Object.assign(conn, {
    async start() {
      starts += 1;
      throw new Error('network down');
    },
  }));
  const { value } = await hostWithRoom(t, 'v3w-35', { hostOptions: { drivers: [failing] } });
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    assert.equal(await value('profile:unlock', { pin: ROOM_PIN }), true);
    assert.equal(starts, attempt);
    assert.equal((await value('app:state')).unlocked, false);
  }
});

function heldTor() {
  let abandon = null;
  let markStarting;
  const starting = new Promise((resolve) => { markStarting = resolve; });
  let running = false;
  return {
    starting,
    async start() {
      markStarting();
      await new Promise((resolve, reject) => { abandon = reject; });
      running = true;
    },
    async stop() {
      running = false;
      abandon?.(new Error('tor was stopped while starting'));
      abandon = null;
    },
    onExit() {},
    status: () => ({ running, port: running ? 40123 : null, bootstrap: running ? 100 : 0, versionWarning: false }),
  };
}

test('a lock while tor is still starting has locked the room before the unlock answers, so the next unlock opens it', async (t) => {
  const { driver } = MODES['tox-like']();
  const tor = heldTor();
  const { call, value } = await hostWithRoom(t, 'v3w-36', {
    hostOptions: {
      drivers: [driver], torDrivers: [driver], torNetwork: { mode: 'tor', proxy: '127.0.0.1:40123' }, torProbe: async () => true, tor,
    },
  });
  const unlocking = call('profile:unlock', { pin: ROOM_PIN, half: 'tor' });
  await tor.starting;
  await value('session:lock');
  assert.equal((await unlocking).ok, false);
  assert.deepEqual(await call('profile:unlock', { pin: ROOM_PIN, half: 'direct' }), { ok: true, value: true });
});

test('after a screen-lock toggle move either PIN shows the ask and the notice', async (t) => {
  const seen = {};
  for (const pin of [ROOM_PIN, MOVED_WIPE_PIN]) {
    const { value } = await hostAfterMove(t, 'v3w-37');
    assert.equal(await value('profile:unlock', { pin }), true, pin);
    seen[pin] = askOf(await value('chat:overview'));
    assert.equal(await value('profile:keep-wipe-pin', { skip: true }), true);
    seen[`${pin} after skip`] = askOf(await value('chat:overview'));
  }
  assert.deepEqual(seen[MOVED_WIPE_PIN], seen[ROOM_PIN]);
  assert.deepEqual(seen[`${MOVED_WIPE_PIN} after skip`], seen[`${ROOM_PIN} after skip`]);
  assert.deepEqual(seen[ROOM_PIN], { keepWipePin: true, wipePinLost: true });
});

test('a bound map that is not a map is refused as a bad PIN, not thrown', async (t) => {
  const { failure } = await hostWithRoom(t, 'v6a-20');
  for (const bound of ['x', [], 7, { 0: 'a' }]) {
    assert.equal(await failure('profile:unlock', { pin: ROOM_PIN, bound }), 'invalid PIN', JSON.stringify(bound));
  }
});
