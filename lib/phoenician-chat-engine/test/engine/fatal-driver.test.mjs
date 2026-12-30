import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { startEngine } from '../../src/engine/engine.js';
import { engineWarningText } from '../../src/text/warnings.js';
import { tempDir } from '../helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

function nets(simplexFlaws = {}, toxFlaws = {}) {
  return {
    tox: createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox', flaws: toxFlaws }),
    simplex: createFakeDriverNetwork({
      id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex', flaws: simplexFlaws,
    }),
  };
}

async function sessionFor(t, drivers) {
  const profiles = await openSlotProfiles(await tempDir(), { drivers });
  const session = await profiles.create({ normalPin: 'normal-pin-1', duressPin: null, name: 'Me' });
  t.after(async () => {
    session.lock();
    await profiles.close();
  });
  return session;
}

const cannotStart = (driver) => Object.freeze({
  ...driver,
  open(context) {
    const connection = driver.open(context);
    connection.start = async () => { throw new Error('cannot start'); };
    return connection;
  },
});

test('a fatal start on one of two lanes rejects the start and stops the other lane', async (t) => {
  const { tox, simplex } = nets({ fatalStart: true });
  const drivers = [tox.driver, simplex.driver];
  const session = await sessionFor(t, drivers);
  await assert.rejects(startEngine({ session, drivers }), (err) => err.fatal === true && err.code === 'controllerNotStopped');
  assert.equal(tox.stops, 1);
});

test('a fatal start is rejected whichever lane starts first', async (t) => {
  const { tox, simplex } = nets({ fatalStart: true });
  const drivers = [simplex.driver, tox.driver];
  const session = await sessionFor(t, drivers);
  await assert.rejects(startEngine({ session, drivers }), (err) => err.fatal === true);
  assert.equal(tox.stops, 0);
});

test('an unmarked start failure on one of two lanes still starts the engine', async (t) => {
  const { tox, simplex } = nets();
  const drivers = [tox.driver, cannotStart(simplex.driver)];
  const session = await sessionFor(t, drivers);
  const engine = await startEngine({ session, drivers });
  assert.deepEqual(engine.transports().map((lane) => [lane.id, lane.running]), [['tox', true], ['simplex', false]]);
  assert.deepEqual(engine.closeFailedLanes(), []);
  await engine.stop();
});

test('a start whose close failed leaves the other lane running and names the lane', async (t) => {
  const { tox, simplex } = nets({ closeFailedStart: true });
  const drivers = [tox.driver, simplex.driver];
  const session = await sessionFor(t, drivers);
  const engine = await startEngine({ session, drivers });
  assert.deepEqual(engine.transports().map((lane) => [lane.id, lane.running]), [['tox', true], ['simplex', false]]);
  assert.deepEqual(engine.closeFailedLanes(), ['simplex']);
  await engine.stop();
});

test('a fatal stop is rethrown after every lane was stopped, ahead of another lane\'s failure', async (t) => {
  const { tox, simplex } = nets({ fatalStop: true }, { closeFailedStop: true });
  const drivers = [tox.driver, simplex.driver];
  const session = await sessionFor(t, drivers);
  const engine = await startEngine({ session, drivers });
  await assert.rejects(engine.stop(), (err) => err.fatal === true);
  assert.equal(tox.stops, 1);
  assert.equal(simplex.stops, 1);
});

test('a close that failed at stop is rejected with its network and is not fatal', async (t) => {
  const { tox, simplex } = nets({ closeFailedStop: true });
  const drivers = [tox.driver, simplex.driver];
  const session = await sessionFor(t, drivers);
  const engine = await startEngine({ session, drivers });
  await assert.rejects(engine.stop(), (err) => err.code === 'closeFailed' && err.network === 'simplex' && err.fatal === undefined);
  assert.equal(tox.stops, 1);
});

test('a fatal stop of a lane that failed after starting rejects the start', async (t) => {
  const { tox, simplex } = nets({}, { fatalStop: true });
  const startsThenFails = Object.freeze({
    ...tox.driver,
    open(context) {
      const connection = tox.driver.open(context);
      const start = connection.start.bind(connection);
      connection.start = async () => {
        await start();
        throw new Error('failed after starting');
      };
      return connection;
    },
  });
  const drivers = [startsThenFails, simplex.driver];
  const session = await sessionFor(t, drivers);
  await assert.rejects(startEngine({ session, drivers }), (err) => err.fatal === true && err.code === 'controllerNotStopped');
  assert.equal(tox.stops, 1);
});

test('a fatal stop while a failed start is cleaned up wins over the start error', async (t) => {
  const { simplex } = nets({ fatalStop: true });
  const failsAfterStarting = Object.freeze({
    ...simplex.driver,
    open(context) {
      const connection = simplex.driver.open(context);
      const reconcile = connection.reconcile.bind(connection);
      connection.reconcile = async (peers) => {
        await reconcile(peers);
        throw new Error('failed after starting');
      };
      return connection;
    },
  });
  const session = await sessionFor(t, [failsAfterStarting]);
  await assert.rejects(startEngine({ session, drivers: [failsAfterStarting] }), (err) => err.fatal === true);
  assert.equal(simplex.stops, 1);
});

test('the close warning has its own text', () => {
  const text = engineWarningText({ code: 'DRIVER_CLOSE_FAILED' });
  assert.notEqual(text, engineWarningText({ code: 'DRIVER_FAILED' }));
  assert.notEqual(text, engineWarningText({ code: 'NO_SUCH_CODE' }));
});

function closesForGood(driver, log) {
  return Object.freeze({
    ...driver,
    open(context) {
      const connection = driver.open(context);
      let closed = false;
      const snapshot = connection.snapshot.bind(connection);
      const stop = connection.stop.bind(connection);
      connection.snapshot = () => {
        if (closed) throw new Error('the connection is stopped');
        log.push('snapshot');
        return snapshot();
      };
      connection.stop = async () => {
        closed = true;
        log.push('close');
        return stop();
      };
      return connection;
    },
  });
}

test('cut connections are closed at once, before queued work, and the stop still saves the identity they had', async (t) => {
  const { tox } = nets();
  const log = [];
  const drivers = [closesForGood(tox.driver, log)];
  const session = await sessionFor(t, drivers);
  const engine = await startEngine({ session, drivers });
  const { saveIdentity } = session;
  t.mock.method(session, 'saveIdentity', async (...args) => { log.push('save'); return saveIdentity(...args); });
  const queued = engine.contacts().then(() => log.push('queued work'));
  engine.cutConnections();
  engine.cutConnections();
  assert.deepEqual(log, ['snapshot', 'close']);
  await engine.stop();
  await queued;
  assert.deepEqual(log, ['snapshot', 'close', 'queued work', 'save']);
  assert.equal(tox.stops, 1);
});

for (const [flaw, code] of [['fatalStop', 'controllerNotStopped'], ['closeFailedStop', 'closeFailed']]) {
  test(`after a cut the stop still rejects with the close's own error: ${code}`, async (t) => {
    const { simplex } = nets({ [flaw]: true });
    const session = await sessionFor(t, [simplex.driver]);
    const engine = await startEngine({ session, drivers: [simplex.driver] });
    engine.cutConnections();
    await assert.rejects(engine.stop(), (err) => err.code === code);
  });
}

function holdsStart(driver, log) {
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  return {
    release,
    driver: Object.freeze({
      ...driver,
      open(context) {
        log.push('open');
        const connection = driver.open(context);
        const start = connection.start.bind(connection);
        connection.start = async () => {
          log.push('starting');
          await released;
          await start();
          log.push('started');
        };
        return connection;
      },
    }),
  };
}

test('a cut while a driver starts closes it when its start returns, opens no other driver and gives an engine that stops', async (t) => {
  const { tox, simplex } = nets();
  const log = [];
  const held = holdsStart(closesForGood(tox.driver, log), log);
  const never = Object.freeze({ ...simplex.driver, open() { throw new Error('opened after the cut'); } });
  const drivers = [held.driver, never];
  const session = await sessionFor(t, drivers);
  const cut = new AbortController();
  const starting = startEngine({ session, drivers, cut: cut.signal });
  while (!log.includes('starting')) await new Promise((resolve) => { setImmediate(resolve); });
  cut.abort();
  assert.deepEqual(log, ['open', 'starting']);
  held.release();
  const engine = await starting;
  assert.deepEqual(log, ['open', 'starting', 'started', 'snapshot', 'close']);
  assert.deepEqual(engine.closeFailedLanes(), []);
  await engine.stop();
  assert.equal(tox.stops, 1);
});

test('a cut before the start opens no driver', async (t) => {
  const { tox } = nets();
  const log = [];
  const drivers = [holdsStart(tox.driver, log).driver];
  const session = await sessionFor(t, drivers);
  const engine = await startEngine({ session, drivers, cut: AbortSignal.abort() });
  await engine.stop();
  assert.deepEqual(log, []);
});

test('a cut while the stop is closing a connection does not close it twice', async (t) => {
  const { tox } = nets();
  const log = [];
  let engine = null;
  const recorded = closesForGood(tox.driver, log);
  const cutsOnClose = Object.freeze({
    ...recorded,
    open(context) {
      const connection = recorded.open(context);
      const stop = connection.stop.bind(connection);
      connection.stop = async () => {
        const closing = stop();
        engine.cutConnections();
        return closing;
      };
      return connection;
    },
  });
  const session = await sessionFor(t, [cutsOnClose]);
  engine = await startEngine({ session, drivers: [cutsOnClose] });
  await engine.stop();
  assert.deepEqual(log, ['snapshot', 'close']);
});

test('queued work that fails warns while the engine runs, and not after a cut', async (t) => {
  const { tox } = nets();
  let connection = null;
  const driver = Object.freeze({
    ...tox.driver,
    open(context) {
      connection = tox.driver.open(context);
      return connection;
    },
  });
  const session = await sessionFor(t, [driver]);
  const engine = await startEngine({ session, drivers: [driver] });
  const warnings = [];
  engine.on('warning', ({ code }) => warnings.push(code));
  connection.emit('reachable', null);
  await engine.idle();
  assert.deepEqual(warnings, ['INTERNAL']);
  connection.emit('reachable', null);
  engine.cutConnections();
  await engine.stop();
  assert.deepEqual(warnings, ['INTERNAL']);
});
