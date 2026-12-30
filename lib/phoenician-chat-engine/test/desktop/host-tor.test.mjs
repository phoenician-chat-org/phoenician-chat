import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import {
  TOR_SETTINGS_FILE, DEFAULT_TOR_SETTINGS, readTorSettings, writeTorSettings,
} from '../../src/session/torSettings.js';
import net from 'node:net';
import { createBundledTor, torPaths, TOR_LOOPBACK } from '../../src/tor/bundled.js';
import { createPastedBridges } from '../../src/tor/bridgeLine.js';
import { tempDir } from '../helpers.mjs';
import { MODES, makeHost, withConnection } from './helpers.mjs';
import { LOCKED_EVENT, TOR_EXIT_RESTARTS, TOR_HEALTHY_MS } from '../../desktop/host.js';
import { openSlotProfiles } from '../fast-kdf.mjs';
import { freshWorld, roomsOf } from '../helpers/roomProfilesWorld.mjs';
import { UNLOCK_LAYOUT } from '../helpers/roomUnlockWorld.mjs';
import { sameDisk } from '../helpers/roomUnlockBranches.mjs';

const TOR_NETWORK = Object.freeze({ mode: 'tor', proxy: '127.0.0.1:40123' });
const HALVES = ['direct', 'tor'];
const NORMAL = 'normal-pin-1';
const DURESS = 'duress-pin-1';

function recordingTor(log, {
  failsToStart = false, holdsStart = false, ports = [40123], failsToRestart = false, holdsRestart = false,
} = {}) {
  let exitListener = null;
  let abandonRestart = null;
  let running = false;
  let port = null;
  const nextPorts = [...ports];
  let abandonStart = null;
  let markStarting;
  const starting = new Promise((resolve) => { markStarting = resolve; });
  return {
    starting,
    async start(...given) {
      log.push(['start', ...given]);
      markStarting();
      if (failsToStart) throw new Error('tor did not open its SOCKS port in time');
      if (holdsStart) await new Promise((resolve, reject) => { abandonStart = reject; });
      port = nextPorts.shift() ?? port;
      running = true;
    },
    async stop(...given) {
      log.push(['stop', ...given]);
      running = false;
      abandonStart?.(new Error('tor was stopped while starting'));
      abandonStart = null;
      abandonRestart?.(new Error('tor was stopped during the restart'));
      abandonRestart = null;
    },
    async restart(...given) {
      log.push(['restart', ...given]);
      running = false;
      if (failsToRestart) throw new Error('tor did not open its SOCKS port in time');
      if (holdsRestart) await new Promise((resolve, reject) => { abandonRestart = reject; });
      port = nextPorts.shift() ?? port;
      running = true;
    },
    onExit(listener) {
      exitListener = listener;
    },
    exit() {
      running = false;
      exitListener?.();
    },
    reportExit() {
      exitListener?.();
    },
    status: () => ({
      running, port, bootstrap: running ? 100 : 0, versionWarning: false,
    }),
  };
}

function logged(driver, set, log) {
  return Object.freeze({
    ...driver,
    open(context) {
      log.push([`open:${set}:${driver.id}`]);
      return driver.open(context);
    },
  });
}

function torOptions(log, extra = {}) {
  const { driver } = MODES['tox-like']();
  return {
    drivers: [logged(driver, 'direct', log)],
    torDrivers: [logged(driver, 'tor', log)],
    torNetwork: TOR_NETWORK,
    torProbe: async () => true,
    tor: recordingTor(log),
    ...extra,
  };
}

async function profileWithDuress() {
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers: [MODES['tox-like']().driver], halves: HALVES });
  (await profiles.create({ normalPin: NORMAL, duressPin: DURESS })).lock();
  await profiles.close();
  return dataDir;
}

async function copyOf(made) {
  const dataDir = await tempDir();
  await fs.cp(made, dataDir, { recursive: true });
  return dataDir;
}

const PASTED_CERT = 'cGFzdGVkLWJyaWRnZS1jZXJ0LXZhbHVl';
const PASTED_URL = 'https://bridge.example.invalid/pasted-secret-path';
const PASTED_TEXT = [
  `webtunnel [2001:db8::7]:443 0123456789ABCDEF0123456789ABCDEF01234567 url=${PASTED_URL} ver=0.0.1`,
  `obfs4 192.0.2.50:9001 cert=${PASTED_CERT} iat-mode=0`,
].join('\n');
const PASTED_VIEW = Object.freeze({ count: 2, kinds: ['obfs4', 'webtunnel'] });
const EMPTY_VIEW = Object.freeze({ count: 0, kinds: [] });
const LINE_TOKENS = [PASTED_CERT, PASTED_URL, 'pasted-secret-path', '192.0.2.50', '2001:db8::7'];
const TOR_FILES = Object.freeze({ tor: '/opt/app/tor/tor', lyrebird: '/opt/app/tor/lyrebird', libDir: null });

function pastedOptions(log, extra = {}) {
  return torOptions(log, { pastedBridges: createPastedBridges(), ...extra });
}

function fakeTorProcesses() {
  const children = [];
  const spawn = () => {
    const child = new EventEmitter();
    const chunks = [];
    child.stdout = new EventEmitter();
    child.stdin = new Writable({
      write(chunk, encoding, done) {
        chunks.push(Buffer.from(chunk));
        done();
      },
    });
    child.stdinText = () => Buffer.concat(chunks).toString('utf8');
    child.alive = true;
    child.kill = () => {
      child.alive = false;
      setImmediate(() => child.emit('exit', null, 'SIGTERM'));
    };
    children.push(child);
    return child;
  };
  const probe = async () => children.at(-1)?.alive === true;
  return { spawn, probe, children };
}

function realTor(dataDir, pastedBridges, processes) {
  return createBundledTor({
    files: TOR_FILES,
    dataDir,
    port: 40123,
    pid: 4242,
    bridges: { obfs4: ['obfs4 192.0.2.1:443 cert=built-in iat-mode=0'], snowflake: [] },
    readSettings: () => readTorSettings(dataDir),
    pastedBridges,
    spawn: processes.spawn,
    probe: processes.probe,
    env: {},
    probeEveryMs: 1,
  });
}

async function treeOf(dir) {
  const tree = {};
  async function walk(at) {
    let entries;
    try {
      entries = await fs.readdir(at, { withFileTypes: true });
    } catch (err) {
      if (err.code === 'ENOENT') return;
      throw err;
    }
    for (const entry of entries) {
      const full = path.join(at, entry.name);
      const name = path.relative(dir, full).split(path.sep).join('/');
      if (entry.isDirectory()) {
        tree[`${name}/`] = true;
        await walk(full);
      } else {
        tree[name] = (await fs.readFile(full)).toString('base64');
      }
    }
  }
  await walk(dir);
  return tree;
}

async function filesContaining(dir, tokens) {
  const found = [];
  async function walk(at) {
    for (const entry of await fs.readdir(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      const text = (await fs.readFile(full)).toString('latin1');
      for (const token of tokens) if (text.includes(token)) found.push([path.relative(dir, full), token]);
    }
  }
  await walk(dir);
  return found;
}

const tokensIn = (value) => {
  const text = JSON.stringify(value) ?? '';
  return LINE_TOKENS.filter((token) => text.includes(token));
};

test('a Tor unlock starts tor once, before any driver opens, and lock stops it after', async (t) => {
  const log = [];
  const h = await makeHost(t, null, { ...torOptions(log), dataDir: await profileWithDuress() });
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  assert.deepEqual(log, [['start'], ['open:tor:tox']]);
  await h.value('session:lock');
  assert.deepEqual(log, [['start'], ['open:tor:tox'], ['stop']]);
});

test('an unlock in the Tor half starts tor and opens the network through it, and a lock stops it, under either PIN', async (t) => {
  const made = await profileWithDuress();
  await writeTorSettings(made, { ...DEFAULT_TOR_SETTINGS, bridge: 'obfs4' });
  const observe = async (pin) => {
    const dataDir = await copyOf(made);
    const log = [];
    const h = await makeHost(t, null, { ...torOptions(log), dataDir });
    const answer = await h.call('profile:unlock', { pin, half: 'tor' });
    const network = (await h.value('chat:overview')).network;
    await h.value('session:lock');
    return {
      answer,
      network,
      log,
      files: (await fs.readdir(dataDir)).sort(),
      torSettings: await fs.readFile(path.join(dataDir, TOR_SETTINGS_FILE), 'utf8'),
    };
  };
  const normal = await observe(NORMAL);
  const duress = await observe(DURESS);
  assert.deepEqual(normal.answer, { ok: true, value: true });
  assert.deepEqual(normal.log, [['start'], ['open:tor:tox'], ['stop']]);
  assert.deepEqual(duress, normal);
});

test('an unlock never creates the tor settings file, under either PIN', async (t) => {
  const made = await profileWithDuress();
  for (const pin of [NORMAL, DURESS]) {
    const dataDir = await copyOf(made);
    const h = await makeHost(t, null, { ...torOptions([]), dataDir });
    assert.equal(await h.value('profile:unlock', { pin, half: 'tor' }), true);
    await h.value('session:lock');
    assert.ok(!(await fs.readdir(dataDir)).includes(TOR_SETTINGS_FILE), pin);
  }
});

test('a Direct unlock and a rejected PIN make no tor call', async (t) => {
  const log = [];
  const h = await makeHost(t, null, { ...torOptions(log), dataDir: await profileWithDuress() });
  assert.equal(await h.value('profile:unlock', { pin: 'wrong-pin-1', half: 'tor' }), false);
  assert.deepEqual(log, []);
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  assert.deepEqual(log.filter(([call]) => call === 'start'), []);
  assert.deepEqual(log.filter(([call]) => call.startsWith('open:')), [['open:direct:tox']]);
});

test('when tor fails to start the unlock answers the same, no driver opens and the session is offline', async (t) => {
  const log = [];
  const tor = recordingTor(log, { failsToStart: true });
  const h = await makeHost(t, null, { ...torOptions(log, { tor }), dataDir: await profileWithDuress() });
  assert.deepEqual(await h.call('profile:unlock', { pin: NORMAL, half: 'tor' }), { ok: true, value: true });
  assert.deepEqual(log, [['start'], ['stop']]);
  assert.equal(h.host.unlocked, true);
  const overview = await h.value('chat:overview');
  assert.equal(overview.online, false);
  assert.equal(overview.torFailed, true);
  assert.equal(overview.noNetwork, false);
  assert.equal(overview.network.torRunning, false);
  await h.failure('chat:send', { contactId: 1, text: 'hello' });
  await h.value('session:lock');
  assert.equal(h.host.unlocked, false);
  assert.deepEqual(log, [['start'], ['stop'], ['stop']]);
});

test('when tor fails to start, an unlock makes one sequence of calls and gives one answer under either PIN', async (t) => {
  const made = await profileWithDuress();
  const observe = async (pin) => {
    const log = [];
    const h = await makeHost(t, null, { ...torOptions(log, { tor: recordingTor(log, { failsToStart: true }) }), dataDir: await copyOf(made) });
    const answer = await h.call('profile:unlock', { pin, half: 'tor' });
    const overview = await h.value('chat:overview');
    await h.value('session:lock');
    return { answer, overview, log };
  };
  assert.deepEqual(await observe(DURESS), await observe(NORMAL));
});

test('when another process holds the tor port before unlock, the Tor half opens no driver', async (t) => {
  const squatter = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => { squatter.listen(0, TOR_LOOPBACK, resolve); });
  t.after(() => new Promise((resolve) => { squatter.close(resolve); }));
  const { port } = squatter.address();
  const dataDir = await profileWithDuress();
  const spawn = () => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdin = new Writable({ write(chunk, encoding, done) { done(); } });
    child.kill = () => {};
    setTimeout(() => child.emit('exit', 1, null), 5);
    return child;
  };
  const tor = createBundledTor({
    files: TOR_FILES, dataDir, port, pid: 4242, readSettings: () => readTorSettings(dataDir), spawn, env: {}, probeEveryMs: 1,
  });
  const log = [];
  const h = await makeHost(t, null, { ...torOptions(log, { tor, torNetwork: { mode: 'tor', proxy: `${TOR_LOOPBACK}:${port}` } }), dataDir });
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  assert.deepEqual(log.filter(([call]) => call.startsWith('open:')), []);
  assert.equal((await h.value('chat:overview')).torFailed, true);
});

function rebuilding(log, made) {
  const { driver } = MODES['tox-like']();
  return (flags) => {
    made.push(flags);
    return {
      torDrivers: [logged(driver, `tor@${flags.proxy}`, log)],
      torNetwork: { mode: 'tor', proxy: flags.proxy },
      torProbe: async () => true,
    };
  };
}

test('each Tor unlock rebuilds the Tor drivers on the port tor opened, after tor started', async (t) => {
  const log = [];
  const made = [];
  const tor = recordingTor(log, { ports: [40301, 40302] });
  const h = await makeHost(t, null, { ...torOptions(log, { tor, torHalfAt: rebuilding(log, made) }), dataDir: await profileWithDuress() });
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  assert.equal((await h.value('chat:overview')).network.proxy, '127.0.0.1:40301');
  await h.value('session:lock');
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  assert.equal((await h.value('chat:overview')).network.proxy, '127.0.0.1:40302');
  await h.value('session:lock');
  assert.deepEqual(made, [{ proxy: '127.0.0.1:40301' }, { proxy: '127.0.0.1:40302' }]);
  assert.deepEqual(log, [
    ['start'], ['open:tor@127.0.0.1:40301:tox'], ['stop'],
    ['start'], ['open:tor@127.0.0.1:40302:tox'], ['stop'],
  ]);
});

test('when the Tor drivers cannot be rebuilt on the new port, tor is stopped and no driver opens', async (t) => {
  const log = [];
  const torHalfAt = () => { throw new Error('no such proxy'); };
  const h = await makeHost(t, null, { ...torOptions(log, { torHalfAt }), dataDir: await profileWithDuress() });
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  assert.deepEqual(log, [['start'], ['stop']]);
  assert.equal((await h.value('chat:overview')).torFailed, true);
});

test('an unlock rebuilds the Tor half by one sequence of calls under either PIN', async (t) => {
  const made = await profileWithDuress();
  const observe = async (pin) => {
    const log = [];
    const built = [];
    const h = await makeHost(t, null, { ...torOptions(log, { torHalfAt: rebuilding(log, built) }), dataDir: await copyOf(made) });
    const answer = await h.call('profile:unlock', { pin, half: 'tor' });
    const { network } = await h.value('chat:overview');
    await h.value('session:lock');
    return {
      answer, network, log, built,
    };
  };
  assert.deepEqual(await observe(DURESS), await observe(NORMAL));
});

test('with defaultHalf tor, a create and an unlock without a half open only the Tor drivers, behind torNetwork\'s proxy', async (t) => {
  const log = [];
  const h = await makeHost(t, null, { ...torOptions(log), defaultHalf: 'tor' });
  assert.equal(await h.value('profile:create', { pin: NORMAL, confirm: NORMAL }), true);
  assert.equal((await h.value('chat:overview')).half, 'tor');
  assert.equal((await h.value('chat:overview')).network.proxy, TOR_NETWORK.proxy);
  await h.value('session:lock');
  assert.equal(await h.value('profile:unlock', { pin: NORMAL }), true);
  assert.equal((await h.value('chat:overview')).half, 'tor');
  assert.equal((await h.value('chat:overview')).network.proxy, TOR_NETWORK.proxy);
  await h.value('session:lock');
  assert.deepEqual(log, [['start'], ['open:tor:tox'], ['stop'], ['start'], ['open:tor:tox'], ['stop']]);
});

test('with defaultHalf tor, an unlock without a half rebuilds the Tor drivers on tor\'s port and starts no direct driver, on either branch', async (t) => {
  const made = await profileWithDuress();
  const observe = async (pin) => {
    const log = [];
    const built = [];
    const tor = recordingTor(log, { ports: [40411] });
    const h = await makeHost(t, null, {
      ...torOptions(log, { tor, torHalfAt: rebuilding(log, built) }), defaultHalf: 'tor', dataDir: await copyOf(made),
    });
    const answer = await h.call('profile:unlock', { pin });
    const { half, network } = await h.value('chat:overview');
    await h.value('session:lock');
    return {
      answer, half, proxy: network.proxy, log, built,
    };
  };
  const normal = await observe(NORMAL);
  assert.deepEqual(normal, {
    answer: { ok: true, value: true },
    half: 'tor',
    proxy: '127.0.0.1:40411',
    log: [['start'], ['open:tor@127.0.0.1:40411:tox'], ['stop']],
    built: [{ proxy: '127.0.0.1:40411' }],
  });
  assert.deepEqual(await observe(DURESS), normal);
});

test('creating a profile in the Tor half starts tor too', async (t) => {
  const log = [];
  const h = await makeHost(t, null, torOptions(log));
  assert.equal(await h.value('profile:create', { pin: NORMAL, confirm: NORMAL, half: 'tor' }), true);
  assert.deepEqual(log, [['start'], ['open:tor:tox']]);
});

test('the network view carries tor\'s bootstrap and version notice in the Tor half only', async (t) => {
  const h = await makeHost(t, null, { ...torOptions([]), dataDir: await profileWithDuress() });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  assert.deepEqual((await h.value('chat:overview')).network, {
    ...TOR_NETWORK, reachable: true, torRunning: true, bootstrap: 100, versionWarning: false,
  });
  await h.value('session:lock');
  await h.value('profile:unlock', { pin: NORMAL, half: 'direct' });
  assert.deepEqual((await h.value('chat:overview')).network, { mode: 'direct', proxy: null, reachable: null });
});

test('with the bundled tor a first profile is offered the Tor half; without it the probe decides', async (t) => {
  const bundled = await makeHost(t, null, torOptions([], { torProbe: async () => false }));
  assert.equal((await bundled.value('app:state')).half, 'tor');
  const { tor: omitted, ...external } = torOptions([]);
  const answering = await makeHost(t, null, { ...external, torProbe: async () => true });
  assert.equal((await answering.value('app:state')).half, 'tor');
  const silent = await makeHost(t, null, { ...external, torProbe: async () => false });
  assert.equal((await silent.value('app:state')).half, 'direct');
});

test('tor settings are read and written while locked, and refused while unlocked', async (t) => {
  const h = await makeHost(t, null, { ...torOptions([]), dataDir: await profileWithDuress() });
  assert.deepEqual(await h.value('tor:read'), {
    settings: { ...DEFAULT_TOR_SETTINGS }, available: true, active: true, pasted: null,
  });
  const chosen = { provider: 'external', bridge: 'snowflake', keepState: false };
  assert.equal(await h.value('tor:write', { settings: chosen }), true);
  assert.deepEqual(await h.value('tor:read'), {
    settings: chosen, available: true, active: true, pasted: null,
  });
  await h.failure('tor:write', { settings: { ...chosen, bridge: 'webtunnel' } });
  await h.failure('tor:write', {});
  await h.value('profile:unlock', { pin: NORMAL, half: 'direct' });
  await h.failure('tor:write', { settings: DEFAULT_TOR_SETTINGS });
  assert.deepEqual((await h.value('tor:read')).settings, chosen);
});

test('a host without tor files says so, and one with files but an external tor is available and not active', async (t) => {
  const { tor: omitted, ...external } = torOptions([]);
  const none = await makeHost(t, null, external);
  assert.deepEqual(await none.value('tor:read'), { settings: { ...DEFAULT_TOR_SETTINGS }, available: false, active: false, pasted: null });
  const shipped = await makeHost(t, null, { ...external, torAvailable: true });
  assert.deepEqual(await shipped.value('tor:read'), { settings: { ...DEFAULT_TOR_SETTINGS }, available: true, active: false, pasted: null });
});

test('pasted bridge lines are set and cleared while locked, and tor:read shows only their count and kinds', async (t) => {
  const pastedBridges = createPastedBridges();
  const h = await makeHost(t, null, { ...pastedOptions([], { pastedBridges }), dataDir: await profileWithDuress() });
  assert.deepEqual((await h.value('tor:read')).pasted, EMPTY_VIEW);
  assert.equal(await h.value('tor:bridge-set', { text: PASTED_TEXT }), true);
  const read = await h.value('tor:read');
  assert.deepEqual(read.pasted, PASTED_VIEW);
  assert.deepEqual(tokensIn(read), []);
  assert.deepEqual(pastedBridges.view(), PASTED_VIEW);
  assert.equal(await h.value('tor:bridge-clear'), true);
  assert.deepEqual((await h.value('tor:read')).pasted, EMPTY_VIEW);
  assert.deepEqual(pastedBridges.view(), EMPTY_VIEW);
});

test('pasted lines are refused while unlocked, and the held lines stay as they were', async (t) => {
  const pastedBridges = createPastedBridges();
  const h = await makeHost(t, null, { ...pastedOptions([], { pastedBridges }), dataDir: await profileWithDuress() });
  await h.value('tor:bridge-set', { text: PASTED_TEXT });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await h.failure('tor:bridge-set', { text: 'obfs4 192.0.2.60:443' });
  await h.failure('tor:bridge-clear');
  assert.deepEqual(pastedBridges.view(), PASTED_VIEW);
  await h.value('session:lock');
  assert.equal(await h.value('tor:bridge-clear'), true);
});

test('without a bundled tor in use pasted lines are refused and tor:read shows none', async (t) => {
  const { tor: omitted, ...external } = torOptions([]);
  for (const options of [{ ...external, torAvailable: true }, external, { ...external, torAvailable: true, pastedBridges: createPastedBridges() }]) {
    const h = await makeHost(t, null, options);
    assert.equal((await h.value('tor:read')).pasted, null);
    await h.failure('tor:bridge-set', { text: PASTED_TEXT });
    await h.failure('tor:bridge-clear');
  }
  const unheld = await makeHost(t, null, torOptions([]));
  assert.equal((await unheld.value('tor:read')).pasted, null);
  await unheld.failure('tor:bridge-set', { text: PASTED_TEXT });
});

test('a text that is not bridge lines is refused, keeps the earlier lines, and the refusal does not repeat it', async (t) => {
  const pastedBridges = createPastedBridges();
  const h = await makeHost(t, null, pastedOptions([], { pastedBridges }));
  await h.value('tor:bridge-set', { text: PASTED_TEXT });
  const bad = [
    `meek 192.0.2.50:443 cert=${PASTED_CERT}`,
    `obfs4 192.0.2.50:9001 cert=${PASTED_CERT}\nControlPort 9051`,
    `${PASTED_TEXT}\n${PASTED_TEXT}\nobfs4 192.0.2.50:9001`,
    '',
  ];
  for (const text of bad) {
    const reply = await h.call('tor:bridge-set', { text });
    assert.equal(reply.ok, false);
    assert.deepEqual(tokensIn(reply), []);
  }
  for (const arg of [undefined, {}, { text: 42 }, { text: [PASTED_TEXT] }]) await h.failure('tor:bridge-set', arg);
  assert.deepEqual(pastedBridges.view(), PASTED_VIEW);
});

test('with a pasted line held an unlock makes a fixed sequence of tor calls and leaves the line held, under either PIN', async (t) => {
  const made = await profileWithDuress();
  const observe = async (pin) => {
    const dataDir = await copyOf(made);
    const log = [];
    const pastedBridges = createPastedBridges();
    const h = await makeHost(t, null, { ...pastedOptions(log, { pastedBridges }), dataDir });
    await h.value('tor:bridge-set', { text: PASTED_TEXT });
    const answer = await h.call('profile:unlock', { pin, half: 'tor' });
    const network = (await h.value('chat:overview')).network;
    await h.value('session:lock');
    return {
      answer,
      network,
      log,
      view: pastedBridges.view(),
      read: await h.value('tor:read'),
      files: (await fs.readdir(dataDir)).sort(),
    };
  };
  const normal = await observe(NORMAL);
  const duress = await observe(DURESS);
  assert.deepEqual(normal.answer, { ok: true, value: true });
  assert.deepEqual(normal.log, [['start'], ['open:tor:tox'], ['stop']]);
  assert.deepEqual(normal.view, PASTED_VIEW);
  assert.deepEqual(duress, normal);
});

test('with a pasted line held the real provider gets the line once on stdin and leaves no session files, under either PIN', async (t) => {
  const made = await profileWithDuress();
  await writeTorSettings(made, { ...DEFAULT_TOR_SETTINGS, bridge: 'obfs4' });
  const observe = async (pin) => {
    const dataDir = await copyOf(made);
    const processes = fakeTorProcesses();
    const pastedBridges = createPastedBridges();
    const { tor: recorded, ...options } = pastedOptions([]);
    const h = await makeHost(t, null, {
      ...options, dataDir, pastedBridges, tor: realTor(dataDir, pastedBridges, processes),
    });
    await h.value('tor:bridge-set', { text: PASTED_TEXT });
    const answer = await h.call('profile:unlock', { pin, half: 'tor' });
    const network = (await h.value('chat:overview')).network;
    const sessionWhileRunning = await treeOf(torPaths(dataDir).session);
    await h.value('session:lock');
    return {
      answer,
      network,
      stdin: processes.children.map((child) => child.stdinText()
        .replaceAll(dataDir.replaceAll('\\', '\\\\'), '<dataDir>')
        .replaceAll(dataDir, '<dataDir>')),
      running: processes.children.map((child) => child.alive),
      sessionWhileRunning,
      torTree: await treeOf(torPaths(dataDir).root),
      top: (await fs.readdir(dataDir)).sort(),
      view: pastedBridges.view(),
    };
  };
  const normal = await observe(NORMAL);
  const duress = await observe(DURESS);
  assert.deepEqual(normal.answer, { ok: true, value: true });
  assert.equal(normal.stdin.length, 1);
  assert.ok(normal.stdin[0].includes(`url=${PASTED_URL}`));
  assert.deepEqual(normal.running, [false]);
  assert.equal(Object.hasOwn(normal.torTree, 'session/'), false);
  assert.equal(Object.hasOwn(normal.torTree, 'torrc'), false);
  assert.deepEqual(duress, normal);
});

test('after a pasted line is set and a session runs, no reply, event or file under the data directory holds the line', async (t) => {
  const made = await profileWithDuress();
  for (const pin of [NORMAL, DURESS]) {
    const dataDir = await copyOf(made);
    const processes = fakeTorProcesses();
    const pastedBridges = createPastedBridges();
    const { tor: recorded, ...options } = pastedOptions([]);
    const h = await makeHost(t, null, {
      ...options, dataDir, pastedBridges, tor: realTor(dataDir, pastedBridges, processes),
    });
    const replies = [];
    const record = async (channel, arg) => {
      const reply = await h.call(channel, arg);
      replies.push(reply);
      return reply;
    };
    await record('tor:bridge-set', { text: PASTED_TEXT });
    await record('tor:read');
    await record('app:state');
    await record('profile:unlock', { pin, half: 'tor' });
    await record('chat:overview');
    await record('tor:read');
    await record('tor:bridge-set', { text: PASTED_TEXT });
    await record('session:lock');
    await record('tor:read');
    assert.deepEqual(tokensIn(replies), [], pin);
    assert.deepEqual(tokensIn(h.events), [], pin);
    assert.deepEqual(await filesContaining(dataDir, LINE_TOKENS), [], pin);
    assert.equal(processes.children.length, 1, pin);
  }
});

test('an unlock, a create, a lock and a new identity leave the held lines unchanged', async (t) => {
  const pastedBridges = createPastedBridges();
  const h = await makeHost(t, null, pastedOptions([], { pastedBridges }));
  await h.value('tor:bridge-set', { text: PASTED_TEXT });
  const seen = [];
  const note = (step) => seen.push([step, pastedBridges.view()]);
  await h.value('profile:create', { pin: NORMAL, confirm: NORMAL, half: 'tor' });
  note('create');
  await h.value('session:lock');
  note('lock');
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  note('unlock');
  await h.value('profile:new-identity', { pin: NORMAL });
  note('new identity');
  await h.value('session:lock');
  note('lock again');
  assert.deepEqual(seen, ['create', 'lock', 'unlock', 'new identity', 'lock again'].map((step) => [step, PASTED_VIEW]));
});

test('a lock while tor is still starting ends the unlock, opens no driver and leaves the app locked', async (t) => {
  const log = [];
  const tor = recordingTor(log, { holdsStart: true });
  const h = await makeHost(t, null, { ...torOptions(log, { tor }), dataDir: await profileWithDuress() });
  const unlocking = h.call('profile:unlock', { pin: NORMAL, half: 'tor' });
  await tor.starting;
  assert.equal((await h.value('app:state')).unlocked, false);
  await h.value('session:lock');
  const answer = await unlocking;
  assert.deepEqual(answer, { ok: false, error: 'locked' });
  assert.equal(h.events.some((e) => e.type === LOCKED_EVENT), false, 'the lock was asked for');
  assert.equal(h.host.unlocked, false);
  assert.deepEqual(log.filter(([call]) => call.startsWith('open:')), []);
  assert.equal(log.some(([call]) => call === 'stop'), true);
});

function stallingTor(log) {
  const state = {
    running: false, bootstrap: 0, stalled: false, restarts: 0, bridge: 'obfs4',
  };
  return {
    state,
    async start() {
      log.push(['start']);
      Object.assign(state, { running: true, bootstrap: 50 });
    },
    async stop() {
      log.push(['stop']);
      Object.assign(state, { running: false, stalled: false, restarts: 0 });
    },
    async restart(options) {
      log.push(['restart', options ?? null]);
      state.restarts += 1;
      state.stalled = false;
      if (options?.bridge && options.bridge !== 'same') state.bridge = options.bridge;
    },
    onExit() {},
    status: () => ({ port: 40123, versionWarning: false, ...state }),
  };
}

const watchTicks = (n = 20) => new Promise((resolve) => { setTimeout(resolve, n); });

async function until(check) {
  for (let i = 0; i < 2000 && !check(); i += 1) await watchTicks(1);
  assert.ok(check());
}

const restartsIn = (log) => log.filter(([call]) => call === 'restart');
const opensIn = (log) => log.filter(([call]) => call.startsWith('open:'));

async function stallingHost(t, log, dataDir) {
  const tor = stallingTor(log);
  const h = await makeHost(t, null, { ...torOptions(log, { tor, torStallCheckMs: 1 }), dataDir: dataDir ?? await profileWithDuress() });
  return { h, tor };
}

test('a first stall restarts tor once by itself, and a second shows in the network view without another restart', async (t) => {
  const log = [];
  const { h, tor } = await stallingHost(t, log);
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  assert.equal((await h.value('chat:overview')).network.torStalled, undefined);
  tor.state.stalled = true;
  await until(() => opensIn(log).length === 2);
  assert.deepEqual(restartsIn(log), [['restart', null]]);
  assert.equal((await h.value('chat:overview')).network.torStalled, undefined);
  tor.state.stalled = true;
  await watchTicks();
  assert.equal(restartsIn(log).length, 1);
  const { network } = await h.value('chat:overview');
  assert.equal(network.torStalled, true);
  assert.equal(network.torBridge, 'obfs4');
  await h.value('session:lock');
});

test('the network view carries the bridge tor runs with before any stall, and none without a built-in tor', async (t) => {
  const log = [];
  const { h, tor } = await stallingHost(t, log);
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  const first = (await h.value('chat:overview')).network;
  assert.equal(first.torBridge, 'obfs4');
  assert.equal(first.torStalled, undefined);
  tor.state.bridge = 'none';
  assert.equal((await h.value('chat:overview')).network.torBridge, 'none');
  await h.value('session:lock');

  const { tor: omitted, ...external } = torOptions([]);
  const own = await makeHost(t, null, { ...external, dataDir: await profileWithDuress() });
  await own.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  assert.equal((await own.value('chat:overview')).network.torBridge, undefined);
});

test('once tor reports 100% the watch ends', async (t) => {
  const log = [];
  const { h, tor } = await stallingHost(t, log);
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  tor.state.bootstrap = 100;
  await watchTicks();
  Object.assign(tor.state, { bootstrap: 50, stalled: true });
  await watchTicks();
  assert.deepEqual(restartsIn(log), []);
  await h.value('session:lock');
});

test('after a lock a stall restarts nothing', async (t) => {
  const log = [];
  const { h, tor } = await stallingHost(t, log);
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await h.value('session:lock');
  Object.assign(tor.state, { running: true, stalled: true });
  await watchTicks();
  assert.deepEqual(restartsIn(log), []);
});

test('tor:retry restarts tor with the chosen bridge, and is refused while locked, off the Tor half or for an unknown bridge', async (t) => {
  const log = [];
  const { h } = await stallingHost(t, log);
  await h.failure('tor:retry', { bridge: 'none' });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await h.failure('tor:retry', { bridge: 'meek' });
  await h.failure('tor:retry', {});
  assert.equal(await h.value('tor:retry', { bridge: 'none' }), true);
  await until(() => opensIn(log).length === 2);
  assert.deepEqual(restartsIn(log), [['restart', { bridge: 'none' }]]);
  assert.equal(await h.value('tor:retry', { bridge: 'same' }), true);
  await until(() => opensIn(log).length === 3);
  assert.deepEqual(log.map(([call]) => call), ['start', 'open:tor:tox', 'restart', 'open:tor:tox', 'restart', 'open:tor:tox']);
  await h.value('session:lock');
  await h.value('profile:unlock', { pin: NORMAL, half: 'direct' });
  await h.failure('tor:retry', { bridge: 'same' });
  assert.equal(restartsIn(log).length, 2);
});

test('a host without a bundled tor refuses tor:retry', async (t) => {
  const { tor: omitted, ...external } = torOptions([]);
  const h = await makeHost(t, null, { ...external, dataDir: await profileWithDuress() });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await h.failure('tor:retry', { bridge: 'same' });
});

test('a stalling tor is restarted once and shown as stalled, under either PIN', async (t) => {
  const made = await profileWithDuress();
  await writeTorSettings(made, { ...DEFAULT_TOR_SETTINGS, bridge: 'obfs4' });
  const observe = async (pin) => {
    const dataDir = await copyOf(made);
    const log = [];
    const { h, tor } = await stallingHost(t, log, dataDir);
    const answer = await h.call('profile:unlock', { pin, half: 'tor' });
    tor.state.stalled = true;
    await until(() => opensIn(log).length === 2);
    tor.state.stalled = true;
    const { network } = await h.value('chat:overview');
    await h.value('session:lock');
    return {
      answer,
      network,
      log,
      files: (await fs.readdir(dataDir)).sort(),
      torSettings: await fs.readFile(path.join(dataDir, TOR_SETTINGS_FILE), 'utf8'),
    };
  };
  const normal = await observe(NORMAL);
  const duress = await observe(DURESS);
  assert.deepEqual(normal.log, [['start'], ['open:tor:tox'], ['restart', null], ['open:tor:tox'], ['stop']]);
  assert.equal(normal.network.torStalled, true);
  assert.deepEqual(duress, normal);
});

test('every create screen preselects Tor when Tor is there, a new identity after a Direct session too; an unlock keeps the half last used', async (t) => {
  const h = await makeHost(t, null, { ...torOptions([]), dataDir: await profileWithDuress() });
  await h.value('profile:unlock', { pin: NORMAL, half: 'direct' });
  await h.value('session:lock');
  assert.equal((await h.value('app:state')).half, 'direct', 'the unlock screen keeps the half last used');
  await h.value('profile:unlock', { pin: NORMAL, half: 'direct' });
  const reply = await h.value('profile:new-identity', { pin: NORMAL });
  assert.equal(reply.half, 'tor');
  const state = await h.value('app:state');
  assert.equal(state.create, true);
  assert.equal(state.half, 'tor');

  const { tor: omitted, ...external } = torOptions([]);
  for (const [answers, half] of [[true, 'tor'], [false, 'direct']]) {
    const probed = await makeHost(t, null, { ...external, torProbe: async () => answers, dataDir: await profileWithDuress() });
    await probed.value('profile:unlock', { pin: NORMAL, half: 'direct' });
    assert.equal((await probed.value('profile:new-identity', { pin: NORMAL })).half, half, `an external tor that ${answers ? 'answers' : 'is silent'}`);
  }
});

function tracked(driver, set, log) {
  return withConnection(logged(driver, set, log), (conn) => {
    const stop = conn.stop.bind(conn);
    conn.stop = async () => {
      log.push([`close:${set}:${driver.id}`]);
      return stop();
    };
    return conn;
  });
}

function trackedHalf(log) {
  const { driver } = MODES['tox-like']();
  return (flags) => ({
    torDrivers: [tracked(driver, `tor@${flags.proxy}`, log)],
    torNetwork: { mode: 'tor', proxy: flags.proxy },
    torProbe: async () => true,
  });
}

const callsIn = (log) => log.map(([call]) => call);
const queuedWorkDone = (h) => h.call('tor:bridge-clear');
const EXIT_PORTS = [40301, 40302, 40303, 40304, 40305, 40306];

async function exitingHost(t, log, torExtra = {}, dataDir = null) {
  const tor = recordingTor(log, { ports: EXIT_PORTS, ...torExtra });
  const h = await makeHost(t, null, { ...torOptions(log, { tor, torHalfAt: trackedHalf(log) }), dataDir: dataDir ?? await profileWithDuress() });
  return { h, tor };
}

test('when tor exits by itself the engine stops, tor restarts on a new port and the engine runs there', async (t) => {
  const log = [];
  const { h, tor } = await exitingHost(t, log);
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  tor.exit();
  await until(() => opensIn(log).length === 2);
  assert.deepEqual(callsIn(log), [
    'start', 'open:tor@127.0.0.1:40301:tox', 'close:tor@127.0.0.1:40301:tox', 'restart', 'open:tor@127.0.0.1:40302:tox',
  ]);
  await queuedWorkDone(h);
  const overview = await h.value('chat:overview');
  assert.equal(overview.network.proxy, '127.0.0.1:40302');
  assert.equal(overview.torFailed, undefined);
  assert.equal(overview.noNetwork, undefined);
  assert.deepEqual(h.events.filter((e) => e.type === 'online').at(0), { type: 'online', online: false });
  await h.value('session:lock');
  assert.deepEqual(callsIn(log).slice(-2), ['close:tor@127.0.0.1:40302:tox', 'stop']);
});

test('a stall restart and a bridge retry stop the engine first and start it again on the port tor opened', async (t) => {
  const log = [];
  const { h } = await exitingHost(t, log);
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  assert.equal(await h.value('tor:retry', { bridge: 'obfs4' }), true);
  await until(() => opensIn(log).length === 2);
  assert.deepEqual(log, [
    ['start'], ['open:tor@127.0.0.1:40301:tox'], ['close:tor@127.0.0.1:40301:tox'], ['restart', { bridge: 'obfs4' }], ['open:tor@127.0.0.1:40302:tox'],
  ]);
  assert.equal((await h.value('chat:overview')).network.proxy, '127.0.0.1:40302');
});

test('when the restart after an exit fails, no engine runs and the session says tor failed until the next unlock', async (t) => {
  const log = [];
  const { h, tor } = await exitingHost(t, log, { failsToRestart: true });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  tor.exit();
  await until(() => callsIn(log).includes('stop'));
  assert.deepEqual(callsIn(log), ['start', 'open:tor@127.0.0.1:40301:tox', 'close:tor@127.0.0.1:40301:tox', 'restart', 'stop']);
  const overview = await h.value('chat:overview');
  assert.equal(overview.torFailed, true);
  assert.equal(overview.online, false);
  await h.failure('chat:history', { contactId: 'nobody' });
  await watchTicks();
  assert.equal(opensIn(log).length, 1);
  await h.value('session:lock');
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  assert.equal((await h.value('chat:overview')).torFailed, undefined);
  assert.equal(opensIn(log).length, 2);
});

test('when the Tor drivers cannot be rebuilt after a restart, tor is stopped and no engine runs', async (t) => {
  const log = [];
  const build = trackedHalf(log);
  let builds = 0;
  const torHalfAt = (flags) => {
    builds += 1;
    if (builds > 1) throw new Error('no such proxy');
    return build(flags);
  };
  const tor = recordingTor(log, { ports: EXIT_PORTS });
  const h = await makeHost(t, null, { ...torOptions(log, { tor, torHalfAt }), dataDir: await profileWithDuress() });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  tor.exit();
  await until(() => callsIn(log).includes('stop'));
  assert.equal((await h.value('chat:overview')).torFailed, true);
  assert.equal(opensIn(log).length, 1);
});

test('a tor that keeps exiting is restarted a bounded number of times, then the session has no engine', async (t) => {
  const log = [];
  const { h, tor } = await exitingHost(t, log);
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  for (let round = 1; round <= TOR_EXIT_RESTARTS; round += 1) {
    tor.exit();
    await until(() => opensIn(log).length === round + 1);
  }
  tor.exit();
  await until(() => callsIn(log).includes('stop'));
  assert.equal(restartsIn(log).length, TOR_EXIT_RESTARTS);
  assert.equal((await h.value('chat:overview')).torFailed, true);
  assert.equal(log.filter(([call]) => call.startsWith('close:')).length, opensIn(log).length);
});

test('a lock during the restart after an exit wins: no engine opens afterwards and the next unlock starts afresh', async (t) => {
  const log = [];
  const { h, tor } = await exitingHost(t, log, { holdsRestart: true });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  tor.exit();
  await until(() => restartsIn(log).length === 1);
  assert.equal((await h.value('chat:overview')).noNetwork, false);
  await h.value('session:lock');
  await watchTicks();
  assert.equal(h.host.unlocked, false);
  assert.equal(opensIn(log).length, 1);
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  assert.equal(opensIn(log).length, 2);
});

test('an exit reported while tor runs, while locked or in a Direct session restarts nothing', async (t) => {
  const log = [];
  const { h, tor } = await exitingHost(t, log);
  tor.exit();
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  tor.reportExit();
  await watchTicks();
  await h.value('session:lock');
  tor.exit();
  await h.value('profile:unlock', { pin: NORMAL, half: 'direct' });
  tor.exit();
  await watchTicks();
  assert.deepEqual(restartsIn(log), []);
  assert.equal(opensIn(log).length, 2);
});

test('an exit reported during an unlock, before that unlock started tor, restarts nothing', async (t) => {
  const log = [];
  const { h, tor } = await exitingHost(t, log);
  const unlocking = h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  tor.reportExit();
  await unlocking;
  await until(() => opensIn(log).length === 1);
  await watchTicks(300);
  await queuedWorkDone(h);
  assert.deepEqual(restartsIn(log), []);
  assert.equal(opensIn(log).length, 1);
  assert.equal((await h.value('chat:overview')).torFailed, undefined);
});

test('after a tor exit a session opens its network again, unless tor fails to restart, under either PIN', async (t) => {
  const made = await profileWithDuress();
  const observe = async (pin, torExtra) => {
    const dataDir = await copyOf(made);
    const log = [];
    const { h, tor } = await exitingHost(t, log, torExtra, dataDir);
    const answer = await h.call('profile:unlock', { pin, half: 'tor' });
    tor.exit();
    await until(() => opensIn(log).length === 2 || callsIn(log).includes('stop'));
    await queuedWorkDone(h);
    const { myToxId: ownIdentity, ...overview } = await h.value('chat:overview');
    await h.value('session:lock');
    return {
      answer, overview, log, events: h.events, files: (await fs.readdir(dataDir)).sort(),
    };
  };
  for (const torExtra of [{}, { failsToRestart: true }]) {
    const normal = await observe(NORMAL, torExtra);
    const duress = await observe(DURESS, torExtra);
    assert.equal(opensIn(normal.log).length, torExtra.failsToRestart ? 1 : 2);
    assert.deepEqual(duress, normal);
  }
});

async function countingListener(t) {
  const seen = { count: 0 };
  const server = net.createServer((socket) => {
    seen.count += 1;
    socket.destroy();
  });
  await new Promise((resolve) => { server.listen(0, TOR_LOOPBACK, resolve); });
  t.after(() => new Promise((resolve) => { server.close(resolve); }));
  return { port: server.address().port, seen };
}

function diallingHalf(closes, adapt) {
  const { driver } = MODES['tox-like']();
  return (flags) => {
    const port = Number(flags.proxy.split(':')[1]);
    const dialler = withConnection(driver, (opened) => {
      const conn = adapt(opened);
      const dial = setInterval(() => {
        const socket = net.connect({ host: TOR_LOOPBACK, port });
        socket.on('error', () => {});
        socket.on('connect', () => socket.destroy());
      }, 1);
      dial.unref();
      const stop = conn.stop.bind(conn);
      conn.stop = async () => {
        clearInterval(dial);
        closes.count += 1;
        return stop();
      };
      return conn;
    });
    return { torDrivers: [dialler], torNetwork: { mode: 'tor', proxy: flags.proxy }, torProbe: async () => true };
  };
}

async function diallingHost(t, {
  restartListens, exitsNow = true, awaitsUnlock = true, hostOptions = {}, adapt = (conn) => conn,
}) {
  const closes = { count: 0 };
  const old = await countingListener(t);
  const fresh = await countingListener(t);
  const dataDir = await profileWithDuress();
  const processes = fakeTorProcesses();
  const ports = [old.port, fresh.port];
  const tor = createBundledTor({
    files: TOR_FILES,
    dataDir,
    pickPort: async () => ports.shift(),
    pid: 4242,
    readSettings: () => readTorSettings(dataDir),
    spawn: processes.spawn,
    probe: async () => (restartListens || processes.children.length === 1) && processes.probe(),
    env: {},
    probeEveryMs: 1,
    startTimeoutMs: 20,
    bootstrapTimeoutMs: 0,
  });
  const { tor: recorded, ...options } = torOptions([]);
  const h = await makeHost(t, null, {
    ...options, tor, torHalfAt: diallingHalf(closes, adapt), dataDir, ...hostOptions,
  });
  const unlocking = h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  if (awaitsUnlock) await unlocking;
  await until(() => old.seen.count > 0);
  const exit = () => {
    const child = processes.children[0];
    child.alive = false;
    child.emit('exit', 1, null);
  };
  if (exitsNow) exit();
  return {
    h, old, fresh, exit, closes, unlocking,
  };
}

test('after tor exits, a listener on the old port sees no driver connection while the engine dials the new port', async (t) => {
  const { h, old, fresh } = await diallingHost(t, { restartListens: true });
  await until(() => fresh.seen.count >= 3);
  const oldAtRestart = old.seen.count;
  const freshAtRestart = fresh.seen.count;
  await until(() => fresh.seen.count >= freshAtRestart + 10);
  assert.equal(old.seen.count, oldAtRestart);
  await queuedWorkDone(h);
  assert.equal((await h.value('chat:overview')).network.proxy, `${TOR_LOOPBACK}:${fresh.port}`);
});

test('after tor exits and cannot restart, no listener sees a driver connection: not on the old port, not on the new one', async (t) => {
  const { h, old, fresh } = await diallingHost(t, { restartListens: false });
  let overview = await h.value('chat:overview');
  for (let i = 0; i < 2000 && overview.torFailed !== true; i += 1) {
    await watchTicks(1);
    overview = await h.value('chat:overview');
  }
  assert.equal(overview.torFailed, true);
  await watchTicks();
  const oldAfterStop = old.seen.count;
  await watchTicks(50);
  assert.equal(old.seen.count, oldAfterStop);
  assert.equal(fresh.seen.count, 0);
});

test('a tor exit closes the driver connection at once while another call holds the queue, and the old port sees nothing from then on', async (t) => {
  const {
    h, old, fresh, exit, closes,
  } = await diallingHost(t, { restartListens: true, exitsNow: false, hostOptions: { unlockFailureDelayMs: 1500 } });
  let held = true;
  const holding = h.call('profile:new-identity', { pin: 'not-the-pin-1' }).then((answer) => {
    held = false;
    return answer;
  });
  exit();
  await until(() => closes.count === 1);
  assert.equal(held, true);
  await watchTicks();
  const oldAfterExit = old.seen.count;
  assert.deepEqual(await holding, { ok: true, value: false });
  await until(() => fresh.seen.count >= 3);
  assert.equal(old.seen.count, oldAfterExit);
  await queuedWorkDone(h);
});

test('exits after tor has run for the healthy time count from zero again', async (t) => {
  const log = [];
  let skew = 0;
  const tor = recordingTor(log, { ports: [40301, 40302, 40303, 40304, 40305, 40306, 40307, 40308] });
  const h = await makeHost(t, null, {
    ...torOptions(log, { tor, torHalfAt: trackedHalf(log) }), dataDir: await profileWithDuress(), now: () => Date.now() + skew,
  });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  for (let round = 1; round <= TOR_EXIT_RESTARTS; round += 1) {
    tor.exit();
    await until(() => opensIn(log).length === round + 1);
    await queuedWorkDone(h);
  }
  skew += TOR_HEALTHY_MS;
  tor.exit();
  await until(() => opensIn(log).length === TOR_EXIT_RESTARTS + 2);
  await queuedWorkDone(h);
  assert.equal((await h.value('chat:overview')).torFailed, undefined);
  assert.equal(restartsIn(log).length, TOR_EXIT_RESTARTS + 1);
});

test('a tor exit that arrives while the engine is still starting is not lost', async (t) => {
  const log = [];
  const { h, tor } = await exitingHost(t, log);
  const unlocking = h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await until(() => opensIn(log).length === 1);
  tor.exit();
  await unlocking;
  await until(() => opensIn(log).length === 2);
  await queuedWorkDone(h);
  assert.deepEqual(callsIn(log), [
    'start', 'open:tor@127.0.0.1:40301:tox', 'close:tor@127.0.0.1:40301:tox', 'restart', 'open:tor@127.0.0.1:40302:tox',
  ]);
});

const ROOM_PIN = 'room-pin-1';
const ROOM_WIPE_PIN = 'wipe-pin-1';

async function roomWithWipePin(seed) {
  const w = freshWorld(seed);
  await w.unlock.start();
  await w.unlock.create({ pin: ROOM_PIN, name: 'Room', id: 'r1' });
  const { room } = await w.unlock.attempt(ROOM_PIN);
  await w.addDuress(room, ROOM_WIPE_PIN, { rho: room.rho });
  return w;
}

async function busyEngineHost(t) {
  const held = { waiting: 0 };
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  held.release = release;
  t.after(release);
  const run = await diallingHost(t, {
    restartListens: true,
    exitsNow: false,
    adapt: (conn) => {
      const address = conn.address.bind(conn);
      conn.address = async () => {
        held.waiting += 1;
        await released;
        return address();
      };
      return conn;
    },
  });
  const asking = run.h.call('chat:overview');
  await until(() => held.waiting > 0);
  return { ...run, held, asking };
}

test('a tor exit closes the driver connection while the engine is still busy: the old port sees nothing from then on', async (t) => {
  const {
    h, old, fresh, exit, closes, held, asking,
  } = await busyEngineHost(t);
  exit();
  assert.equal(closes.count, 1);
  await watchTicks();
  const oldAfterExit = old.seen.count;
  await watchTicks(50);
  assert.equal(old.seen.count, oldAfterExit);
  assert.equal(fresh.seen.count, 0);
  held.release();
  await asking;
  await until(() => fresh.seen.count >= 3);
  assert.equal(old.seen.count, oldAfterExit);
  await queuedWorkDone(h);
});

test('a tor exit while the engine is still starting closes the driver connection at once, and the unlock still opens on the new port', async (t) => {
  let release;
  const released = new Promise((resolve) => { release = resolve; });
  t.after(release);
  const run = await diallingHost(t, {
    restartListens: true,
    exitsNow: false,
    awaitsUnlock: false,
    adapt: (conn) => {
      const reconcile = conn.reconcile.bind(conn);
      conn.reconcile = async (peers) => {
        await released;
        return reconcile(peers);
      };
      return conn;
    },
  });
  run.exit();
  assert.equal(run.closes.count, 1);
  await watchTicks();
  const oldAfterExit = run.old.seen.count;
  await watchTicks(50);
  assert.equal(run.old.seen.count, oldAfterExit);
  release();
  assert.equal(await run.unlocking, true);
  await until(() => run.fresh.seen.count >= 3);
  assert.equal(run.old.seen.count, oldAfterExit);
  await queuedWorkDone(run.h);
});

test('a session whose Tor half has failed makes no probe', async (t) => {
  const log = [];
  let probes = 0;
  let skew = 0;
  const tor = recordingTor(log, { ports: [40301], failsToRestart: true });
  const torHalfAt = (flags) => ({ ...trackedHalf(log)(flags), torProbe: async () => { probes += 1; return true; } });
  const h = await makeHost(t, null, { ...torOptions(log, { tor, torHalfAt }), dataDir: await profileWithDuress(), now: () => Date.now() + skew });
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  assert.equal((await h.value('chat:overview')).network.reachable, true);
  tor.exit();
  await until(() => callsIn(log).includes('stop'));
  await queuedWorkDone(h);
  const before = probes;
  skew += 3_600_000;
  const overview = await h.value('chat:overview');
  assert.equal(overview.torFailed, true);
  assert.equal(overview.network.reachable, false);
  assert.equal(probes, before);
});

test('a tor exit while a lock still waits for the engine closes the driver connection at once', async (t) => {
  const {
    h, old, exit, closes, held, asking,
  } = await busyEngineHost(t);
  const locking = h.value('session:lock');
  await watchTicks();
  assert.equal(closes.count, 0);
  exit();
  assert.equal(closes.count, 1);
  await watchTicks();
  const oldAfterExit = old.seen.count;
  await watchTicks(50);
  assert.equal(old.seen.count, oldAfterExit);
  held.release();
  await asking;
  await locking;
  assert.equal(h.host.unlocked, false);
});

const STATE_SLOT_BYTES = UNLOCK_LAYOUT.stateBlocks * 65_536;
const withinDrawnSlot = (entry) => {
  const [op, file, offset, ...rest] = entry;
  const inStateSlots = (op === 'read' || op === 'write') && /^rooms\/[^/]+\/r[01]$/.test(file) && offset < 2 * STATE_SLOT_BYTES;
  return inStateSlots ? [op, file, offset % STATE_SLOT_BYTES, ...rest] : entry;
};

test('a room closes its network, reopens it and saves in one order after a tor exit, with the same writes under either PIN', async (t) => {
  const made = await roomWithWipePin('exit order');
  const observe = async (pin) => {
    const w = made.clone('exit order run');
    const calls = [];
    const { driver } = MODES['tox-like']();
    const torHalfAt = (flags) => ({
      torDrivers: [withConnection(driver, (conn) => {
        w.log?.push(['driver', 'open']);
        const stop = conn.stop.bind(conn);
        conn.stop = async () => { w.log?.push(['driver', 'close']); return stop(); };
        return conn;
      })],
      torNetwork: { mode: 'tor', proxy: flags.proxy },
      torProbe: async () => true,
    });
    const tor = recordingTor(calls, { ports: EXIT_PORTS });
    const h = await makeHost(t, null, { ...torOptions(calls, { tor, torHalfAt }), rooms: roomsOf(w) });
    assert.equal(await h.value('profile:unlock', { pin, half: 'tor' }), true);
    await queuedWorkDone(h);
    await watchTicks();
    w.log = [];
    tor.exit();
    await until(() => w.log.some(([kind, what]) => kind === 'driver' && what === 'open'));
    await queuedWorkDone(h);
    const { myToxId: ownIdentity, ...overview } = await h.value('chat:overview');
    await h.value('session:lock');
    const log = w.log;
    w.log = null;
    return {
      overview, calls, events: h.events, log: sameDisk(log).map(withinDrawnSlot),
    };
  };
  const normal = await observe(ROOM_PIN);
  const wipe = await observe(ROOM_WIPE_PIN);
  assert.deepEqual(normal.log[0], ['driver', 'close']);
  assert.deepEqual(normal.log.filter(([kind]) => kind === 'driver').map(([, what]) => what), ['close', 'open', 'close']);
  assert.ok(normal.log.some(([kind]) => kind === 'write'));
  assert.deepEqual(wipe, normal);
});

function progressTor(log) {
  const state = { running: false, bootstrap: 0, stalled: false };
  let release;
  let markStarting;
  const starting = new Promise((resolve) => { markStarting = resolve; });
  let abandon = null;
  return {
    state,
    starting,
    release: () => release?.(),
    async start() {
      log.push(['start']);
      state.running = true;
      markStarting();
      await new Promise((resolve, reject) => { release = resolve; abandon = reject; });
      state.bootstrap = 100;
    },
    async stop() {
      log.push(['stop']);
      Object.assign(state, { running: false, bootstrap: 0, stalled: false });
      abandon?.(new Error('tor was stopped while starting'));
      abandon = null;
    },
    async restart() {},
    onExit() {},
    status: () => ({
      port: 40123, versionWarning: false, restarts: 0, bridge: 'none', ...state,
    }),
  };
}

function heldOpen(driver) {
  let release;
  let markOpening;
  const opening = new Promise((resolve) => { markOpening = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  return {
    opening,
    release: () => release(),
    driver: Object.freeze({
      ...driver,
      open(context) {
        const connection = driver.open(context);
        const start = connection.start.bind(connection);
        connection.start = async () => {
          markOpening();
          await gate;
          return start();
        };
        return connection;
      },
    }),
  };
}

function clockAt(start) {
  let at = start;
  const now = () => at;
  now.advance = (ms) => { at += ms; };
  return now;
}

test('unlock:progress is empty while locked and reports tor\'s percent while tor starts, then nothing once the unlock answers', async (t) => {
  const log = [];
  const tor = progressTor(log);
  const h = await makeHost(t, null, { ...torOptions(log, { tor }), dataDir: await profileWithDuress() });
  assert.deepEqual(await h.value('unlock:progress'), { stage: null });
  const unlocking = h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await tor.starting;
  assert.deepEqual(await h.value('unlock:progress'), { stage: 'tor', bootstrap: 0, slow: false });
  tor.state.bootstrap = 45;
  assert.deepEqual(await h.value('unlock:progress'), { stage: 'tor', bootstrap: 45, slow: false });
  tor.release();
  assert.equal(await unlocking, true);
  assert.deepEqual(await h.value('unlock:progress'), { stage: null });
});

test('unlock:progress names the profile stage while the credential is checked', async (t) => {
  const { holdSlotFiles } = await import('../helpers/slotHolds.mjs');
  const dataDir = await profileWithDuress();
  const h = await makeHost(t, null, { ...torOptions([]), dataDir });
  await h.value('app:state');
  const holds = holdSlotFiles(t, dataDir);
  const held = holds.hold('readdir', holds.slotsRoot);
  const unlocking = h.value('profile:unlock', { pin: NORMAL, half: 'direct' });
  await held.reached;
  assert.deepEqual(await h.value('unlock:progress'), { stage: 'profile' });
  held.release();
  assert.equal(await unlocking, true);
  assert.deepEqual(await h.value('unlock:progress'), { stage: null });
});

test('unlock:progress is empty while the drivers open, which is after the answer', async (t) => {
  const { driver } = MODES['tox-like']();
  const opening = heldOpen(driver);
  const h = await makeHost(t, null, {
    ...torOptions([]), drivers: [opening.driver], dataDir: await profileWithDuress(), waitForStart: false,
  });
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await opening.opening;
  assert.deepEqual(await h.value('unlock:progress'), { stage: null });
  opening.release();
  await h.host.idle();
  assert.deepEqual(await h.value('unlock:progress'), { stage: null });
});

test('the slow hint comes once tor has taken UNLOCK_TOR_SLOW_MS, or at once when tor reports a problem', async (t) => {
  const { UNLOCK_TOR_SLOW_MS } = await import('../../desktop/host.js');
  const log = [];
  const tor = progressTor(log);
  const now = clockAt(Date.now());
  const h = await makeHost(t, null, { ...torOptions(log, { tor }), now, dataDir: await profileWithDuress() });
  const unlocking = h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await tor.starting;
  now.advance(UNLOCK_TOR_SLOW_MS - 1);
  assert.equal((await h.value('unlock:progress')).slow, false);
  tor.state.stalled = true;
  assert.equal((await h.value('unlock:progress')).slow, true);
  tor.state.stalled = false;
  now.advance(1);
  assert.equal((await h.value('unlock:progress')).slow, true);
  tor.release();
  assert.equal(await unlocking, true);
});

test('a wrong PIN, a failed tor start and a lock while tor starts all leave unlock:progress empty', async (t) => {
  const log = [];
  const failing = await makeHost(t, null, { ...torOptions(log, { tor: recordingTor(log, { failsToStart: true }) }), dataDir: await profileWithDuress() });
  assert.equal(await failing.value('profile:unlock', { pin: 'wrong-pin-1', half: 'tor' }), false);
  assert.deepEqual(await failing.value('unlock:progress'), { stage: null });
  assert.equal(await failing.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  assert.equal((await failing.value('chat:overview')).torFailed, true);
  assert.deepEqual(await failing.value('unlock:progress'), { stage: null });
  const tor = progressTor([]);
  const locking = await makeHost(t, null, { ...torOptions([], { tor }), dataDir: await profileWithDuress() });
  const unlocking = locking.call('profile:unlock', { pin: NORMAL, half: 'tor' });
  await tor.starting;
  assert.equal((await locking.value('unlock:progress')).stage, 'tor');
  await locking.value('session:lock');
  assert.equal((await unlocking).ok, false);
  assert.deepEqual(await locking.value('unlock:progress'), { stage: null });
});

test('an unlock reports the stage, the percent and a slow tor at every held point, under either PIN', async (t) => {
  const made = await profileWithDuress();
  const observe = async (pin) => {
    const log = [];
    const tor = progressTor(log);
    const now = clockAt(1_800_000_000_000);
    const h = await makeHost(t, null, { ...torOptions(log, { tor }), now, dataDir: await copyOf(made) });
    const seen = [];
    const unlocking = h.call('profile:unlock', { pin, half: 'tor' });
    await tor.starting;
    seen.push(await h.value('unlock:progress'));
    tor.state.bootstrap = 60;
    now.advance(20_000);
    seen.push(await h.value('unlock:progress'));
    tor.release();
    const answer = await unlocking;
    seen.push(await h.value('unlock:progress'));
    await h.value('session:lock');
    return { answer, seen, log };
  };
  const normal = await observe(NORMAL);
  assert.deepEqual(normal.seen, [
    { stage: 'tor', bootstrap: 0, slow: false }, { stage: 'tor', bootstrap: 60, slow: true }, { stage: null },
  ]);
  assert.deepEqual(await observe(DURESS), normal);
});

test('when tor reaches 100% after the engine opened below it, the engine opens again on the same tor, once', async (t) => {
  const log = [];
  const { h, tor } = await stallingHost(t, log);
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  assert.deepEqual(callsIn(log), ['start', 'open:tor:tox']);
  tor.state.bootstrap = 100;
  await until(() => opensIn(log).length === 2);
  await watchTicks();
  assert.deepEqual(callsIn(log), ['start', 'open:tor:tox', 'open:tor:tox']);
  await queuedWorkDone(h);
  const overview = await h.value('chat:overview');
  assert.equal(overview.torFailed, undefined);
  assert.equal(overview.noNetwork, undefined);
  await h.value('session:lock');
});

test('an engine opened at 100% is not opened again', async (t) => {
  const log = [];
  const { h, tor } = await stallingHost(t, log);
  tor.start = async () => {
    log.push(['start']);
    Object.assign(tor.state, { running: true, bootstrap: 100 });
  };
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  await watchTicks();
  assert.deepEqual(callsIn(log), ['start', 'open:tor:tox']);
  await h.value('session:lock');
});

test('when a stall restart answers below 100%, reaching 100% later opens the engine again', async (t) => {
  const log = [];
  const { h, tor } = await stallingHost(t, log);
  await h.value('profile:unlock', { pin: NORMAL, half: 'tor' });
  tor.state.stalled = true;
  await until(() => opensIn(log).length === 2);
  tor.state.bootstrap = 100;
  await until(() => opensIn(log).length === 3);
  await watchTicks();
  assert.deepEqual(callsIn(log), ['start', 'open:tor:tox', 'restart', 'open:tor:tox', 'open:tor:tox']);
  await h.value('session:lock');
});

test('a tor that reaches 100% late opens the engine again by the same calls under either PIN', async (t) => {
  const made = await profileWithDuress();
  const observe = async (pin) => {
    const dataDir = await copyOf(made);
    const log = [];
    const { h, tor } = await stallingHost(t, log, dataDir);
    const answer = await h.call('profile:unlock', { pin, half: 'tor' });
    tor.state.bootstrap = 100;
    await until(() => opensIn(log).length === 2);
    await queuedWorkDone(h);
    const { network } = await h.value('chat:overview');
    await h.value('session:lock');
    return {
      answer, network, log, files: (await fs.readdir(dataDir)).sort(),
    };
  };
  const normal = await observe(NORMAL);
  const duress = await observe(DURESS);
  assert.deepEqual(normal.log, [['start'], ['open:tor:tox'], ['open:tor:tox'], ['stop']]);
  assert.deepEqual(duress, normal);
});
