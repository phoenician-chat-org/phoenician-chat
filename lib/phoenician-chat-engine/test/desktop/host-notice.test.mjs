import test from 'node:test';
import assert from 'node:assert/strict';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { NOTICE_EVENT } from '../../desktop/host.js';
import { tempDir } from '../helpers.mjs';
import {
  makeHost, withConnection, befriend, addressOf, pubOf, until, heldStarts,
} from './helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const NORMAL = 'normal-pin-1';
const DURESS = 'duress-pin-1';
const HALVES = ['direct', 'tor'];
const TOR_NETWORK = Object.freeze({ mode: 'tor', proxy: '127.0.0.1:40123' });

const noticeNet = () => createFakeDriverNetwork({ notices: true });
const activity = (h) => h.events.filter((e) => e.type === NOTICE_EVENT);

async function profile(driver, halves) {
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers: [driver], ...(halves ? { halves } : {}) });
  (await profiles.create({ normalPin: NORMAL, duressPin: DURESS })).lock();
  await profiles.close();
  return dataDir;
}

function logging(driver, log, host) {
  return withConnection(driver, (conn) => {
    log.push('open');
    const take = conn.takeNoticeWatcher.bind(conn);
    const stop = conn.stop.bind(conn);
    conn.takeNoticeWatcher = (onActivity) => {
      log.push('take');
      const watcher = take(onActivity);
      const start = watcher.start;
      const end = watcher.stop;
      watcher.start = () => { log.push(`watch:${host().unlocked ? 'unlocked' : 'locked'}`); start(); };
      watcher.stop = () => { log.push('unwatch'); end(); };
      return watcher;
    };
    conn.stop = async () => { log.push('stop'); return stop(); };
    return conn;
  });
}

function recordingTor(log) {
  return {
    async start() { log.push('tor:start'); },
    async stop() { log.push('tor:stop'); },
    onExit(listener) { this.exit = listener; },
    status: () => ({ running: false, bootstrap: 0, versionWarning: false }),
  };
}

async function pair(t, options = {}) {
  const net = noticeNet();
  const alice = await makeHost(t, net, { dataDir: await profile(net.driver), noticeWhileLocked: true, ...options });
  const bob = await makeHost(t, net, { dataDir: await profile(net.driver) });
  await alice.value('profile:unlock', { pin: NORMAL, notice: true });
  await bob.value('profile:unlock', { pin: NORMAL });
  await befriend(net, alice, bob);
  return { net, alice, bob, alicePub: pubOf(await addressOf(alice)) };
}

test('without the host option, or without the lock asking for it, no watcher is taken', async (t) => {
  const off = await pair(t, { noticeWhileLocked: false });
  await off.alice.value('session:lock', { notice: true });
  assert.deepEqual(off.net.noticeWatchers, []);

  const on = await pair(t);
  await on.alice.value('session:lock');
  assert.deepEqual(on.net.noticeWatchers, []);
  await on.alice.value('profile:unlock', { pin: NORMAL });
  await on.alice.value('session:lock', { notice: 'yes' });
  assert.deepEqual(on.net.noticeWatchers, []);
});

test('a lock that asks for a notice starts a watcher, and the first activity gives one event and stops it', async (t) => {
  const { net, alice, alicePub } = await pair(t);
  await alice.value('session:lock', { notice: true });
  assert.equal(net.noticeWatchers.length, 1);
  const [watcher] = net.noticeWatchers;
  assert.equal(watcher.state, 'running');
  assert.equal(watcher.entries.length, 1);
  assert.equal(alice.host.unlocked, false);
  assert.deepEqual(activity(alice), []);

  net.notice(alicePub);
  watcher.onActivity();
  await until(() => activity(alice).length > 0, 'the activity event');
  await alice.host.idle();
  assert.deepEqual(activity(alice), [{ type: NOTICE_EVENT }]);
  assert.equal(watcher.state, 'stopped');
  watcher.onActivity();
  await alice.value('session:lock', { notice: true });
  assert.deepEqual(activity(alice), [{ type: NOTICE_EVENT }]);
});

test('an unlock that did not ask for notices gives a watcher with nothing to watch', async (t) => {
  const net = noticeNet();
  const alice = await makeHost(t, net, { dataDir: await profile(net.driver), noticeWhileLocked: true });
  const bob = await makeHost(t, net, { dataDir: await profile(net.driver) });
  await alice.value('profile:unlock', { pin: NORMAL });
  await bob.value('profile:unlock', { pin: NORMAL });
  await befriend(net, alice, bob);
  await alice.value('session:lock', { notice: true });
  assert.deepEqual(net.noticeWatchers.map((w) => [w.state, w.entries.length]), [['running', 0]]);
});

test('watchers are taken before the engine stops and started after the session is locked', async (t) => {
  const net = noticeNet();
  const log = [];
  let h = null;
  h = await makeHost(t, net, {
    dataDir: await profile(net.driver), drivers: [logging(net.driver, log, () => h.host)], noticeWhileLocked: true,
  });
  await h.value('profile:unlock', { pin: NORMAL });
  await h.value('session:lock', { notice: true });
  assert.deepEqual(log, ['open', 'take', 'stop', 'watch:locked']);
});

test('a lock that asks for a notice while the networks start still leaves one watcher running', async (t) => {
  const net = noticeNet();
  const held = heldStarts(net.driver);
  t.after(() => held.release());
  const h = await makeHost(t, net, {
    dataDir: await profile(net.driver), drivers: [held.driver], noticeWhileLocked: true, waitForStart: false,
  });
  for (const pin of [NORMAL, DURESS]) {
    const before = net.noticeWatchers.length;
    await h.value('profile:unlock', { pin, notice: true });
    await held.starting;
    const locking = h.value('session:lock', { notice: true });
    held.release();
    assert.equal(await locking, true);
    await h.host.idle();
    assert.equal(h.host.unlocked, false);
    assert.equal(held.running, 0);
    assert.deepEqual(net.noticeWatchers.slice(before).map((w) => w.state), ['running']);
  }
});

test('a second lock while locked takes no new watcher and leaves the first running; a plain lock ends it', async (t) => {
  const { net, alice } = await pair(t);
  await alice.value('session:lock', { notice: true });
  await alice.value('session:lock', { notice: true });
  assert.equal(net.noticeWatchers.length, 1);
  assert.equal(net.noticeWatchers[0].state, 'running');
  await alice.value('session:lock');
  assert.equal(net.noticeWatchers[0].state, 'stopped');
  assert.deepEqual(activity(alice), []);
});

test('an unlock stops the watcher before the engine starts, by one fixed sequence of calls under either PIN', async (t) => {
  const observe = async (pin) => {
    const net = noticeNet();
    const log = [];
    let h = null;
    h = await makeHost(t, net, {
      dataDir: await profile(net.driver), drivers: [logging(net.driver, log, () => h.host)], noticeWhileLocked: true,
    });
    const answers = [];
    answers.push(await h.call('profile:unlock', { pin }));
    answers.push(await h.call('session:lock', { notice: true }));
    const watcherAfterLock = net.noticeWatchers.map((w) => w.state);
    answers.push(await h.call('profile:unlock', { pin }));
    answers.push(await h.call('session:lock', { notice: true }));
    return {
      answers, log, watcherAfterLock, watchers: net.noticeWatchers.map((w) => [w.state, w.entries.length]), events: activity(h),
    };
  };
  const normal = await observe(NORMAL);
  const duress = await observe(DURESS);
  assert.deepEqual(normal.log, ['open', 'take', 'stop', 'watch:locked', 'unwatch', 'open', 'take', 'stop', 'watch:locked']);
  assert.deepEqual(normal.watcherAfterLock, ['running']);
  assert.deepEqual(normal.watchers, [['stopped', 0], ['running', 0]]);
  assert.deepEqual(duress, normal);
});

test('in the Tor half tor stays up under a watcher until the activity or the next unlock; the Direct half starts none', async (t) => {
  const net = noticeNet();
  const log = [];
  const options = {
    dataDir: await profile(net.driver, HALVES),
    torDrivers: [net.driver],
    torNetwork: TOR_NETWORK,
    torProbe: async () => true,
    tor: recordingTor(log),
    noticeWhileLocked: true,
  };
  const h = await makeHost(t, net, options);
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await h.value('session:lock', { notice: true });
  assert.deepEqual(log, ['tor:start']);

  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  assert.deepEqual(log, ['tor:start', 'tor:stop', 'tor:start']);
  await h.value('session:lock', { notice: true });
  net.noticeWatchers.at(-1).onActivity();
  await until(() => activity(h).length > 0, 'the activity event');
  assert.deepEqual(log, ['tor:start', 'tor:stop', 'tor:start', 'tor:stop']);

  await h.value('profile:unlock', { pin: NORMAL, half: 'direct' });
  await h.value('session:lock', { notice: true });
  assert.deepEqual(log, ['tor:start', 'tor:stop', 'tor:start', 'tor:stop', 'tor:stop']);
  assert.equal(net.noticeWatchers.at(-1).state, 'running');

  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await h.value('session:lock');
  assert.equal(log.at(-1), 'tor:stop');
});

test('a tor that exits while it is held for a watcher ends the watch: the watcher stops, tor is cleared and no notice is sent', async (t) => {
  const net = noticeNet();
  const log = [];
  const tor = recordingTor(log);
  const h = await makeHost(t, net, {
    dataDir: await profile(net.driver, HALVES),
    torDrivers: [net.driver],
    torNetwork: TOR_NETWORK,
    torProbe: async () => true,
    tor,
    noticeWhileLocked: true,
  });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await h.value('session:lock', { notice: true });
  assert.equal(net.noticeWatchers.at(-1).state, 'running');
  assert.deepEqual(log, ['tor:start']);
  tor.exit();
  assert.equal(net.noticeWatchers.at(-1).state, 'stopped');
  await until(() => log.length === 2, 'the tor stop');
  assert.deepEqual(log, ['tor:start', 'tor:stop']);
  assert.equal(net.noticeWatchers.at(-1).state, 'stopped');
  assert.deepEqual(activity(h), []);
  assert.equal(h.host.unlocked, false);
});

test('a tor that exits while the lock is still closing the session starts no watcher and is cleared', async (t) => {
  const net = noticeNet();
  const log = [];
  const tor = recordingTor(log);
  const states = [];
  const exitsOnClose = withConnection(net.driver, (conn) => {
    const stop = conn.stop.bind(conn);
    conn.stop = async () => { tor.exit(); return stop(); };
    const take = conn.takeNoticeWatcher.bind(conn);
    conn.takeNoticeWatcher = (onActivity) => {
      const watcher = take(onActivity);
      const start = watcher.start.bind(watcher);
      watcher.start = () => { states.push('started'); return start(); };
      return watcher;
    };
    return conn;
  });
  const h = await makeHost(t, net, {
    dataDir: await profile(net.driver, HALVES),
    torDrivers: [exitsOnClose],
    torNetwork: TOR_NETWORK,
    torProbe: async () => true,
    tor,
    noticeWhileLocked: true,
  });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await h.value('session:lock', { notice: true });
  assert.equal(net.noticeWatchers.length, 1);
  assert.deepEqual(states, []);
  assert.deepEqual(log, ['tor:start', 'tor:stop']);
  assert.deepEqual(activity(h), []);
});
