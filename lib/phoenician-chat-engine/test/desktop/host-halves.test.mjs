import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DRIVER_SWITCHES_FILE, TOR_HALF_NETWORKS } from '../../src/session/switches.js';
import { HALF_SETTING_FILE } from '../../src/session/halfSetting.js';
import { MODES, modesFor, makeHost, until } from './helpers.mjs';

const TOR_NETWORK = Object.freeze({ mode: 'tor', proxy: '127.0.0.1:9050' });

function logged(driver, set, log) {
  return Object.freeze({
    ...driver,
    open(context) {
      log.push(`${set}:${driver.id}`);
      return driver.open(context);
    },
  });
}

function halvesOptions(drivers, log, extra = {}) {
  return {
    drivers: drivers.map((d) => logged(d, 'direct', log)),
    torDrivers: drivers.map((d) => logged(d, 'tor', log)),
    torNetwork: TOR_NETWORK,
    torProbe: async () => true,
    ...extra,
  };
}

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: unlock into the Tor half starts the Tor set; the Direct half the Direct set`, async (t) => {
    const net = makeNet();
    const log = [];
    const h = await makeHost(t, net, halvesOptions([net.driver], log));
    assert.equal(await h.value('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1', half: 'tor' }), true);
    assert.deepEqual(log, ['tor:' + net.driver.id]);
    let overview = await h.value('chat:overview');
    assert.equal(overview.half, 'tor');
    assert.deepEqual(overview.network, { ...TOR_NETWORK, reachable: true });
    await h.value('session:lock');

    log.length = 0;
    assert.equal(await h.value('profile:unlock', { pin: 'some-pin-1' }), true);
    assert.deepEqual(log, ['direct:' + net.driver.id], 'defaultHalf is direct');
    overview = await h.value('chat:overview');
    assert.equal(overview.half, 'direct');
    assert.deepEqual(overview.network, { mode: 'direct', proxy: null, reachable: null });
    await h.value('session:lock');

    log.length = 0;
    assert.equal(await h.value('profile:unlock', { pin: 'some-pin-1', half: 'tor' }), true);
    assert.deepEqual(log, ['tor:' + net.driver.id]);
    assert.equal((await h.value('chat:overview')).half, 'tor');
  });

  test(`${mode}: a half outside the build's halves is refused before any PIN work`, async (t) => {
    const net = makeNet();
    const h = await makeHost(t, net, halvesOptions([net.driver], []));
    for (const half of ['x', 1, null]) {
      assert.equal(await h.failure('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1', half }), 'invalid half');
    }
    assert.deepEqual(await h.value('app:state'), {
      hasProfiles: false, unlocked: false, halves: ['direct', 'tor'], half: 'tor',
    });
    await h.value('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1' });
    await h.value('session:lock');
    for (const half of ['x', 1]) {
      const pin = new TextEncoder().encode('some-pin-1');
      assert.equal(await h.failure('profile:unlock', { pin, half }), 'invalid half');
      assert.ok(pin.every((b) => b === 0));
    }
    assert.equal(h.host.unlocked, false);
  });

  test(`${mode}: a build without torDrivers has one half and refuses the Tor half`, async (t) => {
    const net = makeNet();
    const h = await makeHost(t, net);
    assert.equal(await h.failure('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1', half: 'tor' }), 'invalid half');
    assert.deepEqual(await h.value('app:state'), { hasProfiles: false, unlocked: false });
    assert.equal(await h.value('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1', half: 'direct' }), true);
    await h.value('session:lock');
    assert.equal(await h.failure('profile:unlock', { pin: 'some-pin-1', half: 'tor' }), 'invalid half');
    assert.equal(h.host.unlocked, false);
  });

  test(`${mode}: app:state pre-selects Tor before the first profile only when the probe answers, then defaultHalf`, async (t) => {
    const net = makeNet();
    let answers = false;
    const h = await makeHost(t, net, halvesOptions([net.driver], [], { torProbe: async () => answers }));
    assert.equal((await h.value('app:state')).half, 'direct');
    answers = true;
    assert.equal((await h.value('app:state')).half, 'tor');
    await h.value('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1' });
    await h.value('session:lock');
    assert.deepEqual(await h.value('app:state'), {
      hasProfiles: true, unlocked: false, halves: ['direct', 'tor'], half: 'direct',
    });
    await h.host.close();

    const viaTor = await makeHost(t, net, { ...halvesOptions([net.driver], []), dataDir: h.dataDir, defaultHalf: 'tor' });
    assert.equal((await viaTor.value('app:state')).half, 'tor');
  });
}

test('a restart offers the half the profile was created in, and the half last chosen on the switch', async (t) => {
  const net = MODES['tox-like']();
  const h = await makeHost(t, net, halvesOptions([net.driver], []));
  await h.value('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1', half: 'tor' });
  await h.value('session:lock');
  await h.host.close();

  const second = await makeHost(t, net, { ...halvesOptions([net.driver], [], { torProbe: async () => false }), dataDir: h.dataDir });
  assert.equal((await second.value('app:state')).half, 'tor');
  assert.equal(await second.value('half:write', { half: 'direct' }), true);
  await second.host.close();

  const third = await makeHost(t, net, { ...halvesOptions([net.driver], []), dataDir: h.dataDir });
  assert.equal((await third.value('app:state')).half, 'direct');
});

test('half:write refuses an unknown half and an unlocked session; an unlock writes no half', async (t) => {
  const net = MODES['tox-like']();
  const h = await makeHost(t, net, halvesOptions([net.driver], []));
  await h.value('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1', half: 'direct' });
  assert.equal(await h.failure('half:write', { half: 'tor' }), 'Lock first.');
  await h.value('session:lock');
  assert.equal(await h.failure('half:write', { half: 'onion' }), 'invalid half');
  const file = path.join(h.dataDir, HALF_SETTING_FILE);
  const before = await fs.readFile(file, 'utf8');
  const { mtimeMs } = await fs.stat(file);
  await h.value('profile:unlock', { pin: 'some-pin-1', half: 'tor' });
  await h.value('session:lock');
  assert.equal(await fs.readFile(file, 'utf8'), before);
  assert.equal((await fs.stat(file)).mtimeMs, mtimeMs);
});

test('a one-half build has no remembered half to write', async (t) => {
  const net = MODES['tox-like']();
  const h = await makeHost(t, net, { drivers: [net.driver] });
  assert.equal(await h.failure('half:write', { half: 'direct' }), 'invalid half');
  await h.value('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1' });
  await assert.rejects(fs.stat(path.join(h.dataDir, HALF_SETTING_FILE)), { code: 'ENOENT' });
});

function twoDriverBuild() {
  const tox = MODES['tox-like']();
  const simplex = MODES['simplex-like']();
  return [tox.driver, simplex.driver];
}

test('the Tor half runs every driver whatever the switches; the Direct half the switched-on ones', async (t) => {
  const log = [];
  const h = await makeHost(t, null, { ...halvesOptions(twoDriverBuild(), log), switches: { tox: false, simplex: true } });
  await h.value('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1', half: 'tor' });
  assert.deepEqual(log, ['tor:tox', 'tor:simplex']);
  const overview = await h.value('chat:overview');
  assert.deepEqual(overview.transports.map((tr) => tr.id), ['tox', 'simplex']);
  assert.deepEqual(overview.switchedOff, []);
  await h.value('session:lock');

  log.length = 0;
  await h.value('profile:unlock', { pin: 'some-pin-1', half: 'direct' });
  assert.deepEqual(log, ['direct:simplex']);
  assert.deepEqual((await h.value('chat:overview')).switchedOff.map((d) => d.id), ['tox']);
});

test('in the Tor half the networks are fixed: read says so, write is refused and the file is untouched', async (t) => {
  const h = await makeHost(t, null, { ...halvesOptions(twoDriverBuild(), []), switches: { tox: false, simplex: true } });
  await h.value('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1', half: 'tor' });
  const file = path.join(h.dataDir, DRIVER_SWITCHES_FILE);
  const before = await fs.readFile(file);
  const read = await h.value('drivers:read');
  assert.equal(read.fixed, true);
  assert.deepEqual(read.drivers.map(({ id, on, startedOn }) => [id, on, startedOn]), [['tox', true, true], ['simplex', true, true]]);
  assert.equal(await h.failure('drivers:write', { switches: { tox: true, simplex: false } }), TOR_HALF_NETWORKS);
  assert.ok((await fs.readFile(file)).equals(before));
  await h.value('session:lock');

  await h.value('profile:unlock', { pin: 'some-pin-1', half: 'direct' });
  const direct = await h.value('drivers:read');
  assert.equal(direct.fixed, undefined);
  assert.deepEqual(direct.drivers.map(({ id, on }) => [id, on]), [['tox', false], ['simplex', true]]);
  assert.equal(await h.value('drivers:write', { switches: { tox: true, simplex: true } }), true);
});

test('torDrivers must match drivers by id and order, and defaultHalf must be one of the halves', async (t) => {
  const [tox, simplex] = twoDriverBuild();
  const make = (options) => makeHost(t, null, { drivers: [tox, simplex], ...options });
  for (const torDrivers of [[simplex, tox], [tox], [tox, simplex, simplex], []]) {
    await assert.rejects(make({ torDrivers }), { name: 'TypeError', message: 'torDrivers must match drivers by id and order' });
  }
  await assert.rejects(make({ defaultHalf: 'tor' }), TypeError);
  await assert.rejects(make({ torDrivers: [tox, simplex], defaultHalf: 'x' }), TypeError);
});

function exitingTor() {
  let exitListener = null;
  let running = false;
  return {
    async start() { running = true; },
    async stop() { running = false; },
    async restart() { running = false; throw new Error('tor did not open its SOCKS port in time'); },
    onExit(listener) { exitListener = listener; },
    exit() { running = false; exitListener?.(); },
    status: () => ({ running, port: 9050, bootstrap: running ? 100 : 0, versionWarning: false }),
  };
}

test('with two networks, a tor exit sends every network offline in the online event', async (t) => {
  const tor = exitingTor();
  const nets = [MODES['tox-like'](), MODES['simplex-like']()];
  const h = await makeHost(t, null, { ...halvesOptions(nets.map((n) => n.driver), []), tor });
  await h.value('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1', half: 'tor' });
  await Promise.all(nets.map((n) => n.settle()));
  const { transports } = await h.value('chat:overview');
  assert.deepEqual(transports.map(({ id, online }) => [id, online]), [['tox', true], ['simplex', true]]);
  const before = h.events.length;
  tor.exit();
  await until(() => h.events.slice(before).some((e) => e.type === 'online'), 'the offline event');
  assert.deepEqual(h.events.slice(before).find((e) => e.type === 'online'), {
    type: 'online', online: false, transports: [{ id: 'tox', online: false }, { id: 'simplex', online: false }],
  });
});
