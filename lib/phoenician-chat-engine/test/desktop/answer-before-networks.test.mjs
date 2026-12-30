import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  DRIVER_START_WAIT_MS, ENGINE_EVENT, LOCKED_EVENT, STARTING,
} from '../../desktop/host.js';
import { tempDir } from '../helpers.mjs';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { openSlotProfiles } from '../fast-kdf.mjs';
import { branchWorlds, comparable, sameDisk } from '../helpers/roomUnlockBranches.mjs';
import { builds, roomsOf } from '../helpers/roomProfilesWorld.mjs';
import { manualTimers } from '../helpers/roomSessionWorld.mjs';
import {
  MODES, heldStarts, makeHost, twoDriverNets, until,
} from './helpers.mjs';

const NORMAL = 'normal-pin-1';
const DURESS = 'duress-pin-1';
const PINS = [NORMAL, DURESS];
const HALVES = ['direct', 'tor'];
const YES = { ok: true, value: true };

const failsToStart = (driver, error = {}) => Object.freeze({
  ...driver,
  open: (context) => Object.assign(driver.open(context), { start: async () => { throw Object.assign(new Error('network down'), error); } }),
});

async function profileWithDuress(driver, { halves = ['direct'], drivers = [driver] } = {}) {
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers, halves });
  (await profiles.create({ normalPin: NORMAL, duressPin: DURESS })).lock();
  await profiles.close();
  return dataDir;
}

async function copyOf(made) {
  const dataDir = await tempDir();
  await fs.cp(made, dataDir, { recursive: true });
  return dataDir;
}

function quietTor(log = [], { onStart = async () => {} } = {}) {
  let exitListener = null;
  let running = false;
  return {
    async start() {
      log.push('tor:start');
      await onStart();
      running = true;
    },
    async stop() {
      log.push('tor:stop');
      running = false;
    },
    async restart() {
      log.push('tor:restart');
      running = true;
    },
    onExit(listener) { exitListener = listener; },
    exit() {
      running = false;
      exitListener();
    },
    status: () => ({
      running, port: 40123, bootstrap: running ? 100 : 0, versionWarning: false,
    }),
  };
}

const torOptions = (driver, tor) => ({
  torDrivers: [driver], torNetwork: { mode: 'tor', proxy: '127.0.0.1:40123' }, torProbe: async () => true, tor,
});

async function heldHost(t, { mode = 'tox-like', halves, ...options } = {}) {
  const net = MODES[mode]();
  const held = heldStarts(net.driver);
  const dataDir = await profileWithDuress(net.driver, { halves });
  t.after(() => held.release());
  const h = await makeHost(t, null, {
    dataDir, drivers: [held.driver], waitForStart: false, ...options,
  });
  return { ...h, held, net };
}

const ownEvents = (events) => events.filter((e) => [ENGINE_EVENT, LOCKED_EVENT].includes(e.type));

async function roomHosts(t, drivers = builds) {
  const hosts = {};
  for (const [name, [w, pin]] of Object.entries(await branchWorlds(1, { seed: 'answer before networks' }))) {
    w.newProcess();
    const held = drivers().map(heldStarts);
    t.after(() => held.forEach((one) => one.release()));
    const h = await makeHost(t, null, {
      dataDir: await tempDir(), drivers: held.map((one) => one.driver), rooms: roomsOf(w, { timers: manualTimers() }), waitForStart: false,
    });
    await h.value('app:state');
    hosts[name] = {
      ...h, w, pin, held,
    };
  }
  return hosts;
}

test('the unlock answers while every network start is held, on a stored and on a fresh room', async (t) => {
  for (const { call, value, held, host, events, pin } of Object.values(await roomHosts(t))) {
    assert.deepEqual(await call('profile:unlock', { pin }), YES);
    await held[0].starting;
    assert.equal((await value('chat:overview')).starting, true);
    held.forEach((one) => one.release());
    await host.idle();
    assert.equal((await value('chat:overview')).starting, undefined);
    assert.deepEqual(ownEvents(events), [{ type: ENGINE_EVENT, ok: true }]);
  }
});

test('a stored and a fresh room make the same file and key calls before the answer, and no driver is asked for anything', async (t) => {
  const seen = {};
  for (const [name, { call, w, pin, held }] of Object.entries(await roomHosts(t))) {
    w.log = [];
    const answer = await call('profile:unlock', { pin });
    seen[name] = { answer, log: [...w.log], calls: held.flatMap((one) => one.calls) };
    w.log = null;
  }
  for (const { answer, calls } of Object.values(seen)) {
    assert.deepEqual(answer, YES);
    assert.deepEqual(calls, []);
  }
  assert.deepEqual(comparable(seen.real.log), comparable(seen.sole.log));
  assert.deepEqual(sameDisk(seen.duress.log), sameDisk(seen.real.log));
});

test('the first overview after the answer is equal on every room and says the networks are starting', async (t) => {
  const first = {};
  for (const [name, { value, pin }] of Object.entries(await roomHosts(t))) {
    assert.equal(await value('profile:unlock', { pin }), true);
    first[name] = await value('chat:overview');
  }
  const { real, sole, duress } = first;
  assert.deepEqual(duress, real);
  assert.deepEqual(sole, real);
  assert.deepEqual([real.starting, real.noNetwork, real.online, real.contacts], [true, false, false, []]);
  assert.deepEqual(real.transports.map((t) => [t.id, t.online]), builds().map((d) => [d.id, false]));
});

test('a call that needs the engine gets the neutral text while the networks start, and the queue stays open', async (t) => {
  const { value, failure, held, host } = await heldHost(t, { userSettings: ['retentionDefault'] });
  await value('profile:unlock', { pin: NORMAL });
  await held.starting;
  assert.equal(await failure('chat:history', { contactId: 'c1' }), STARTING);
  assert.equal(await value('profile:not-moved-seen'), true);
  const { settings } = await value('settings:read');
  assert.equal(await value('settings:write', { settings: { [settings[0].key]: settings[0].value } }), true);
  assert.equal((await value('chat:overview')).starting, true);
  held.release();
  await host.idle();
  assert.equal(held.running, 1);
});

const failsToStartWhile = (driver, down) => Object.freeze({
  ...driver,
  open(context) {
    const connection = driver.open(context);
    const start = connection.start.bind(connection);
    connection.start = async () => {
      if (down()) throw new Error('network down');
      return start();
    };
    return connection;
  },
});

test('app:state says a start failed from the engine event until the next accepted PIN, equal on both PINs', async (t) => {
  const seen = {};
  for (const pin of PINS) {
    const { driver } = MODES['tox-like']();
    let down = true;
    const told = [];
    const { value, host } = await makeHost(t, null, {
      dataDir: await profileWithDuress(driver),
      drivers: [failsToStartWhile(driver, () => down)],
      waitForStart: false,
      send: (event) => told.push(host.handlers['app:state']().then((state) => [event, state.value])),
    });
    const states = [await value('app:state')];
    await value('profile:unlock', { pin });
    states.push(await value('app:state'));
    await host.idle();
    states.push(await value('app:state'));
    await value('session:lock');
    states.push(await value('app:state'));
    assert.equal(await value('profile:unlock', { pin: 'wrong-pin-1' }), false);
    states.push(await value('app:state'));
    down = false;
    await value('profile:unlock', { pin });
    states.push(await value('app:state'));
    await host.idle();
    await value('session:lock');
    states.push(await value('app:state'));
    seen[pin] = { states, told: await Promise.all(told) };
  }
  const locked = { hasProfiles: true, unlocked: false };
  const failed = { ...locked, startFailed: true };
  const open = { hasProfiles: true, unlocked: true };
  assert.deepEqual(seen[NORMAL].states, [locked, open, failed, failed, failed, open, locked]);
  assert.deepEqual(seen[NORMAL].told.slice(0, 2), [[{ type: ENGINE_EVENT, ok: false }, failed], [{ type: LOCKED_EVENT }, failed]]);
  assert.deepEqual(seen[DURESS], seen[NORMAL]);
});

test('app:state after a failed start is equal on a stored and on a fresh room', async (t) => {
  const states = {};
  for (const [name, { value, pin, host, held }] of Object.entries(await roomHosts(t, () => builds().map((driver) => failsToStart(driver))))) {
    held.forEach((one) => one.release());
    await value('profile:unlock', { pin });
    await host.idle();
    states[name] = await value('app:state');
  }
  const { real, sole, duress } = states;
  assert.deepEqual([real.unlocked, real.startFailed], [false, true]);
  assert.deepEqual(duress, real);
  assert.deepEqual(sole, real);
});

test('a new profile whose networks cannot start says so, and the next unlock clears it', async (t) => {
  const { driver } = MODES['tox-like']();
  let down = true;
  const { value, host } = await makeHost(t, null, { drivers: [failsToStartWhile(driver, () => down)], waitForStart: false });
  await value('profile:create', { pin: NORMAL, confirm: NORMAL });
  await host.idle();
  assert.equal((await value('app:state')).startFailed, true);
  down = false;
  await value('profile:unlock', { pin: NORMAL });
  await host.idle();
  assert.equal((await value('app:state')).startFailed, undefined);
});

for (const pin of PINS) {
  test(`a lock while the networks start leaves no network running and sends no event (${pin})`, async (t) => {
    const { value, failure, held, host, events } = await heldHost(t);
    await value('profile:unlock', { pin });
    await held.starting;
    const locking = value('session:lock');
    await until(() => !host.unlocked, 'locked');
    assert.equal(await failure('chat:overview'), 'locked');
    held.release();
    assert.equal(await locking, true);
    await host.idle();
    assert.equal(held.running, 0);
    assert.deepEqual(ownEvents(events), []);
    assert.equal(await value('profile:unlock', { pin }), true);
    await host.idle();
    assert.equal(held.running, 1);
    assert.deepEqual(ownEvents(events), [{ type: ENGINE_EVENT, ok: true }]);
  });

  test(`a New Identity while the networks start leaves no network running (${pin})`, async (t) => {
    const { value, held, host, events } = await heldHost(t);
    await value('profile:unlock', { pin });
    await held.starting;
    const deleting = value('profile:new-identity', { pin });
    held.release();
    await deleting;
    await host.idle();
    assert.equal(held.running, 0);
    assert.equal(host.unlocked, false);
    assert.deepEqual(ownEvents(events).filter((e) => e.type === LOCKED_EVENT), []);
  });

  test(`a network that cannot start sends engine, then locked, once each, after the answer (${pin})`, async (t) => {
    const { driver } = MODES['tox-like']();
    const { call, events, host } = await makeHost(t, null, {
      dataDir: await profileWithDuress(driver), drivers: [failsToStart(driver)], waitForStart: false,
    });
    assert.deepEqual(await call('profile:unlock', { pin }), YES);
    assert.deepEqual(events, []);
    await host.idle();
    assert.deepEqual(events, [{ type: ENGINE_EVENT, ok: false }, { type: LOCKED_EVENT }]);
    assert.equal(host.unlocked, false);
  });

  for (const [what, { torStopFails = false, lockFails = false }] of [
    ['tor cannot stop', { torStopFails: true }],
    ['the session cannot lock', { lockFails: true }],
    ['neither can end', { torStopFails: true, lockFails: true }],
  ]) {
    test(`a failed start sends engine, then locked, once each, and ends the process when ${what} (${pin})`, async (t) => {
      const { driver } = MODES['tox-like']();
      const zeroed = [];
      let stops = 0;
      const tor = quietTor();
      const stopTor = tor.stop;
      tor.stop = async () => {
        stops += 1;
        await stopTor();
        if (torStopFails && stops === 1) throw new Error('tor would not stop');
      };
      const probed = (state) => Object.defineProperty(state, 'probe', {
        enumerable: true,
        get() {
          zeroed.push('session');
          if (lockFails) throw new Error('the session would not lock');
          return null;
        },
      });
      const probedDriver = Object.freeze({
        ...driver,
        mintIdentity: async () => probed(await driver.mintIdentity()),
        decodeIdentity: (value) => probed(driver.decodeIdentity(value)),
      });
      const ended = [];
      const { call, events, host } = await makeHost(t, null, {
        dataDir: await profileWithDuress(driver, { halves: HALVES }),
        drivers: [probedDriver],
        waitForStart: false,
        endProcess: () => ended.push('end'),
        ...torOptions(failsToStart(driver, { fatal: true }), tor),
      });
      assert.deepEqual(await call('profile:unlock', { pin, half: 'tor' }), YES);
      const before = zeroed.length;
      await host.idle();
      assert.deepEqual(events, [{ type: ENGINE_EVENT, ok: false }, { type: LOCKED_EVENT }]);
      assert.equal(stops, 1);
      assert.ok(zeroed.length > before);
      assert.equal(host.unlocked, false);
      assert.deepEqual(ended, ['end']);
    });
  }

  test(`a lock asked while the profile opens starts neither tor nor a network (${pin})`, async (t) => {
    const { holdSlotFiles } = await import('../helpers/slotHolds.mjs');
    const log = [];
    const { driver } = MODES['tox-like']();
    const { call, value, held, host, events, dataDir } = await heldHost(t, { halves: HALVES, ...torOptions(driver, quietTor(log)) });
    await value('app:state');
    for (const half of HALVES) {
      const holds = holdSlotFiles(t, dataDir);
      const opening = holds.hold('readdir', holds.slotsRoot);
      const unlocking = call('profile:unlock', { pin, half });
      await opening.reached;
      const locking = call('session:lock');
      opening.release();
      assert.deepEqual(await unlocking, { ok: false, error: 'locked' });
      assert.equal((await locking).ok, true);
      await host.idle();
      assert.equal(host.unlocked, false);
    }
    assert.equal(log.includes('tor:start'), false);
    assert.equal(held.calls.includes('open'), false);
    assert.deepEqual(ownEvents(events), []);
  });
}

test('tor going away while the networks start stops that start, and one network runs after tor is back', async (t) => {
  const { driver } = MODES['tox-like']();
  const held = heldStarts(driver);
  const tor = quietTor();
  const h = await makeHost(t, null, {
    dataDir: await profileWithDuress(driver, { halves: HALVES }), drivers: [driver], waitForStart: false, ...torOptions(held.driver, tor),
  });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await held.starting;
  tor.exit();
  held.release();
  await until(() => h.events.some((e) => e.type === ENGINE_EVENT), 'the engine event');
  assert.equal(held.running, 1);
  assert.equal(held.calls.filter((c) => c === 'open').length, 2);
  assert.deepEqual(ownEvents(h.events), [{ type: ENGINE_EVENT, ok: true }]);
  await h.value('session:lock');
  assert.equal(held.running, 0);
});

const START_WAIT_MS = 200;

async function timed(work) {
  const at = performance.now();
  await work();
  return performance.now() - at;
}

function assertAtTheWait(ms, what) {
  assert.ok(ms >= START_WAIT_MS - 20 && ms < START_WAIT_MS + 2_000, `${what} took ${Math.round(ms)} ms`);
}

const pause = (ms) => new Promise((resume) => { setTimeout(resume, ms); });

test('the wait on a starting network is a named bound of ten seconds', () => {
  assert.equal(DRIVER_START_WAIT_MS, 10_000);
});

test('a lock ends at the start wait when a network start never returns, the late start is closed and sends nothing, on both PINs alike', async (t) => {
  const seen = {};
  for (const pin of PINS) {
    const { value, held, host, events } = await heldHost(t, { driverStartWaitMs: START_WAIT_MS });
    await value('profile:unlock', { pin });
    await held.starting;
    assertAtTheWait(await timed(() => value('session:lock')), 'the lock');
    const atLock = { unlocked: host.unlocked, running: held.running, events: [...events] };
    held.release();
    await until(() => held.stops === 1, 'the late start closed');
    await pause(50);
    const late = { running: held.running, events: events.slice(atLock.events.length), opens: held.calls.filter((c) => c === 'open').length };
    assert.equal(await value('profile:unlock', { pin }), true);
    await host.idle();
    seen[pin] = {
      atLock, late, after: { running: held.running, own: ownEvents(events), opens: held.calls.filter((c) => c === 'open').length },
    };
  }
  assert.deepEqual(seen[NORMAL].atLock, { unlocked: false, running: 0, events: [] });
  assert.deepEqual(seen[NORMAL].late, { running: 0, events: [], opens: 1 });
  assert.deepEqual(seen[NORMAL].after, { running: 1, own: [{ type: ENGINE_EVENT, ok: true }], opens: 2 });
  assert.deepEqual(seen[DURESS], seen[NORMAL]);
});

test('a lock at the start wait closes the network that did start, on both PINs alike', async (t) => {
  const seen = {};
  for (const pin of PINS) {
    const { tox, simplex } = twoDriverNets();
    const started = heldStarts(tox.driver);
    started.release();
    const stuck = heldStarts(simplex.driver);
    t.after(() => stuck.release());
    const { value, host, events } = await makeHost(t, null, {
      dataDir: await profileWithDuress(tox.driver, { drivers: [tox.driver, simplex.driver] }),
      drivers: [started.driver, stuck.driver],
      waitForStart: false,
      driverStartWaitMs: START_WAIT_MS,
    });
    await value('profile:unlock', { pin });
    await stuck.starting;
    const runningBefore = started.running;
    assertAtTheWait(await timed(() => value('session:lock')), 'the lock');
    const atLock = { runningBefore, started: started.running, stuck: stuck.running, unlocked: host.unlocked };
    const told = events.length;
    stuck.release();
    await until(() => stuck.stops === 1, 'the late start closed');
    await pause(50);
    seen[pin] = { atLock, late: { stuck: stuck.running, events: events.slice(told) } };
  }
  assert.deepEqual(seen[NORMAL], { atLock: { runningBefore: 1, started: 0, stuck: 0, unlocked: false }, late: { stuck: 0, events: [] } });
  assert.deepEqual(seen[DURESS], seen[NORMAL]);
});

test('a New Identity ends at the start wait when a network start never returns, and the late start is closed and sends nothing, on both PINs alike', async (t) => {
  const seen = {};
  for (const pin of PINS) {
    const { value, held, host, events } = await heldHost(t, { driverStartWaitMs: START_WAIT_MS });
    await value('profile:unlock', { pin });
    await held.starting;
    assertAtTheWait(await timed(() => value('profile:new-identity', { pin })), 'the New Identity');
    const atWipe = { unlocked: host.unlocked, running: held.running, own: ownEvents(events) };
    const told = events.length;
    held.release();
    await until(() => held.stops === 1, 'the late start closed');
    await pause(50);
    seen[pin] = { atWipe, late: { running: held.running, events: events.slice(told) } };
  }
  assert.deepEqual(seen[NORMAL], { atWipe: { unlocked: false, running: 0, own: [] }, late: { running: 0, events: [] } });
  assert.deepEqual(seen[DURESS], seen[NORMAL]);
});

for (const [cause, close] of [
  ['tor exits', ({ tor }) => tor.exit()],
  ['the user retries tor', ({ h }) => h.value('tor:retry', { bridge: 'same' })],
]) {
  test(`closing the Tor half when ${cause} ends at the start wait when a network start never returns, on both PINs alike`, async (t) => {
    const seen = {};
    for (const pin of PINS) {
      const { driver } = MODES['tox-like']();
      const held = heldStarts(driver);
      t.after(() => held.release());
      const log = [];
      const tor = quietTor(log);
      const h = await makeHost(t, null, {
        dataDir: await profileWithDuress(driver, { halves: HALVES }),
        drivers: [driver],
        waitForStart: false,
        driverStartWaitMs: START_WAIT_MS,
        ...torOptions(held.driver, tor),
      });
      await h.value('profile:unlock', { pin, half: 'tor' });
      await held.starting;
      const closed = await timed(async () => {
        await close({ tor, h });
        await until(() => log.includes('tor:restart'), 'the restart');
      });
      assertAtTheWait(closed, 'the close');
      assertAtTheWait(await timed(() => h.value('session:lock')), 'the lock');
      const atLock = { unlocked: h.host.unlocked, running: held.running, log: [...log], own: ownEvents(h.events) };
      const told = h.events.length;
      held.release();
      await until(() => held.stops === 1, 'the late start closed');
      await pause(50);
      seen[pin] = { atLock, late: { running: held.running, opens: held.calls.filter((c) => c === 'open').length, events: h.events.slice(told) } };
    }
    assert.deepEqual(seen[NORMAL], {
      atLock: { unlocked: false, running: 0, log: ['tor:start', 'tor:restart', 'tor:stop'], own: [] },
      late: { running: 0, opens: 1, events: [] },
    });
    assert.deepEqual(seen[DURESS], seen[NORMAL]);
  });
}

test('a lock ends at the start wait when a restarted network start never returns, and that start is closed and sends nothing, on both PINs alike', async (t) => {
  const seen = {};
  for (const pin of PINS) {
    const { driver } = MODES['tox-like']();
    const held = heldStarts(driver, { skipped: 1 });
    t.after(() => held.release());
    const tor = quietTor();
    const h = await makeHost(t, null, {
      dataDir: await profileWithDuress(driver, { halves: HALVES }),
      drivers: [driver],
      waitForStart: false,
      driverStartWaitMs: START_WAIT_MS,
      ...torOptions(held.driver, tor),
    });
    await h.value('profile:unlock', { pin, half: 'tor' });
    await h.host.idle();
    tor.exit();
    await held.starting;
    assertAtTheWait(await timed(() => h.value('session:lock')), 'the lock');
    const atLock = { unlocked: h.host.unlocked, running: held.running, own: ownEvents(h.events) };
    const told = h.events.length;
    held.release();
    await until(() => held.stops === 2, 'the late start closed');
    await pause(50);
    seen[pin] = { atLock, late: { running: held.running, events: h.events.slice(told) } };
  }
  assert.deepEqual(seen[NORMAL], { atLock: { unlocked: false, running: 0, own: [{ type: ENGINE_EVENT, ok: true }] }, late: { running: 0, events: [] } });
  assert.deepEqual(seen[DURESS], seen[NORMAL]);
});

function writesWhenStarted(driver) {
  const counts = { writes: 0, deletes: 0 };
  const fileOf = ({ dataDir, slotId }) => path.join(dataDir, `late-${driver.id}-${slotId}.db`);
  return {
    counts,
    driver: Object.freeze({
      ...driver,
      open(context) {
        const connection = driver.open(context);
        const start = connection.start.bind(connection);
        connection.start = async () => {
          await start();
          await fs.writeFile(fileOf(context), 'late');
          counts.writes += 1;
        };
        return connection;
      },
      async deleteData(context) {
        await fs.rm(fileOf(context), { force: true });
        counts.deletes += 1;
      },
    }),
  };
}

const lateFiles = async (dataDir) => (await fs.readdir(dataDir)).filter((name) => name.startsWith('late-'));

test('a New Identity at the start wait deletes the files a late start wrote once that start returns, on both PINs alike', async (t) => {
  const seen = {};
  for (const pin of PINS) {
    const { driver } = MODES['tox-like']();
    const writing = writesWhenStarted(driver);
    const held = heldStarts(writing.driver);
    t.after(() => held.release());
    const dataDir = await profileWithDuress(driver);
    const { value, host, events } = await makeHost(t, null, {
      dataDir, drivers: [held.driver], waitForStart: false, driverStartWaitMs: START_WAIT_MS,
    });
    await value('profile:unlock', { pin });
    await held.starting;
    assertAtTheWait(await timed(() => value('profile:new-identity', { pin })), 'the New Identity');
    const atWipe = { unlocked: host.unlocked, counts: { ...writing.counts }, files: await lateFiles(dataDir) };
    const told = events.length;
    held.release();
    await until(() => writing.counts.deletes === 2, 'the second delete');
    await pause(50);
    seen[pin] = {
      atWipe, after: { counts: { ...writing.counts }, files: await lateFiles(dataDir), stops: held.stops, events: events.slice(told) },
    };
  }
  assert.deepEqual(seen[NORMAL], {
    atWipe: { unlocked: false, counts: { writes: 0, deletes: 1 }, files: [] },
    after: { counts: { writes: 1, deletes: 2 }, files: [], stops: 1, events: [] },
  });
  assert.deepEqual(seen[DURESS], seen[NORMAL]);
});

test('a New Identity at the start wait with one of two networks stuck closes the started one and deletes only the stuck one again, on both PINs alike', async (t) => {
  const seen = {};
  for (const pin of PINS) {
    const { tox, simplex } = twoDriverNets();
    const toxWriting = writesWhenStarted(tox.driver);
    const simplexWriting = writesWhenStarted(simplex.driver);
    const started = heldStarts(toxWriting.driver);
    started.release();
    const stuck = heldStarts(simplexWriting.driver);
    t.after(() => stuck.release());
    const dataDir = await profileWithDuress(tox.driver, { drivers: [tox.driver, simplex.driver] });
    const { value, host, events } = await makeHost(t, null, {
      dataDir, drivers: [started.driver, stuck.driver], waitForStart: false, driverStartWaitMs: START_WAIT_MS,
    });
    await value('profile:unlock', { pin });
    await stuck.starting;
    assertAtTheWait(await timed(() => value('profile:new-identity', { pin })), 'the New Identity');
    const atWipe = {
      unlocked: host.unlocked, started: started.running, stuck: stuck.running, tox: { ...toxWriting.counts }, simplex: { ...simplexWriting.counts },
    };
    const told = events.length;
    stuck.release();
    await until(() => simplexWriting.counts.deletes === 2, 'the second delete');
    await pause(50);
    seen[pin] = {
      atWipe,
      after: {
        stuck: stuck.running, tox: { ...toxWriting.counts }, simplex: { ...simplexWriting.counts }, files: await lateFiles(dataDir), events: events.slice(told),
      },
    };
  }
  assert.deepEqual(seen[NORMAL], {
    atWipe: {
      unlocked: false, started: 0, stuck: 0, tox: { writes: 1, deletes: 1 }, simplex: { writes: 0, deletes: 1 },
    },
    after: {
      stuck: 0, tox: { writes: 1, deletes: 1 }, simplex: { writes: 1, deletes: 2 }, files: [], events: [],
    },
  });
  assert.deepEqual(seen[DURESS], seen[NORMAL]);
});

test('an unlock while a late start is still out opens its networks only once that start has closed, on both PINs alike', async (t) => {
  const seen = {};
  for (const pin of PINS) {
    const { driver } = MODES['tox-like']();
    const held = heldStarts(driver);
    t.after(() => held.release());
    const runningAtOpen = [];
    const watched = Object.freeze({
      ...held.driver,
      open(context) {
        runningAtOpen.push(held.running);
        return held.driver.open(context);
      },
    });
    const { value, host, events } = await makeHost(t, null, {
      dataDir: await profileWithDuress(driver), drivers: [watched], waitForStart: false, driverStartWaitMs: START_WAIT_MS,
    });
    await value('profile:unlock', { pin });
    await held.starting;
    assertAtTheWait(await timed(() => value('session:lock')), 'the lock');
    assert.equal(await value('profile:unlock', { pin }), true);
    await pause(START_WAIT_MS * 2);
    const waiting = { opens: runningAtOpen.length, running: held.running, starting: (await value('chat:overview')).starting };
    held.release();
    await until(() => runningAtOpen.length === 2 && held.running === 1, 'the new start');
    await host.idle();
    seen[pin] = {
      waiting, after: { runningAtOpen: [...runningAtOpen], running: held.running, stops: held.stops, own: ownEvents(events) },
    };
  }
  assert.deepEqual(seen[NORMAL], {
    waiting: { opens: 1, running: 0, starting: true },
    after: {
      runningAtOpen: [0, 0], running: 1, stops: 1, own: [{ type: ENGINE_EVENT, ok: true }],
    },
  });
  assert.deepEqual(seen[DURESS], seen[NORMAL]);
});

test('a lock that asks for a notice ends at the start wait, once, when a network start never returns, on both PINs alike', async (t) => {
  const seen = {};
  for (const pin of PINS) {
    const net = createFakeDriverNetwork({ notices: true });
    const held = heldStarts(net.driver);
    t.after(() => held.release());
    const { value, host, events } = await makeHost(t, null, {
      dataDir: await profileWithDuress(net.driver), drivers: [held.driver], noticeWhileLocked: true, waitForStart: false, driverStartWaitMs: START_WAIT_MS,
    });
    await value('profile:unlock', { pin, notice: true });
    await held.starting;
    const ms = await timed(() => value('session:lock', { notice: true }));
    assertAtTheWait(ms, 'the lock');
    assert.ok(ms < START_WAIT_MS * 2 - 20, `the lock waited twice: ${Math.round(ms)} ms`);
    const atLock = { unlocked: host.unlocked, running: held.running, own: ownEvents(events) };
    const told = events.length;
    held.release();
    await until(() => held.stops === 1, 'the late start closed');
    await pause(50);
    seen[pin] = { atLock, late: { running: held.running, events: events.slice(told), watchers: net.noticeWatchers.map((w) => w.state) } };
  }
  assert.deepEqual(seen[NORMAL], { atLock: { unlocked: false, running: 0, own: [] }, late: { running: 0, events: [], watchers: [] } });
  assert.deepEqual(seen[DURESS], seen[NORMAL]);
});

test('a New Identity with a wrong PIN during a slow restart leaves the networks running once that start returns, on both PINs alike', async (t) => {
  const seen = {};
  for (const pin of PINS) {
    const { driver } = MODES['tox-like']();
    const held = heldStarts(driver, { skipped: 1 });
    t.after(() => held.release());
    const tor = quietTor();
    const h = await makeHost(t, null, {
      dataDir: await profileWithDuress(driver, { halves: HALVES }),
      drivers: [driver],
      waitForStart: false,
      driverStartWaitMs: START_WAIT_MS,
      ...torOptions(held.driver, tor),
    });
    await h.value('profile:unlock', { pin, half: 'tor' });
    await h.host.idle();
    tor.exit();
    await held.starting;
    const told = h.events.length;
    const answer = await h.call('profile:new-identity', { pin: 'wrong-pin-9' });
    const atAnswer = { unlocked: h.host.unlocked, running: held.running };
    held.release();
    await until(() => ownEvents(h.events.slice(told)).length > 0, 'the networks back');
    await h.host.idle();
    await pause(50);
    seen[pin] = {
      answer, atAnswer, after: { unlocked: h.host.unlocked, running: held.running, own: ownEvents(h.events.slice(told)) },
    };
    await h.value('session:lock');
  }
  assert.deepEqual(seen[NORMAL], {
    answer: { ok: true, value: false },
    atAnswer: { unlocked: true, running: 0 },
    after: { unlocked: true, running: 1, own: [{ type: ENGINE_EVENT, ok: true }] },
  });
  assert.deepEqual(seen[DURESS], seen[NORMAL]);
});
