import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { Writable } from 'node:stream';
import {
  clearTorSession, createBundledTor, freeLoopbackPort, torCommand, torPaths, TOR_LOOPBACK, TOR_RETRY_BRIDGES, TOR_STALL_MS,
} from '../../src/tor/bundled.js';
import { createPastedBridges, parseBridgeLines } from '../../src/tor/bridgeLine.js';

const FILES = Object.freeze({ tor: '/opt/app/tor/tor', lyrebird: '/opt/app/tor/lyrebird', libDir: '/opt/app/tor' });
const BRIDGES = Object.freeze({
  obfs4: ['obfs4 192.0.2.1:443 AAAA cert=one iat-mode=0', 'obfs4 192.0.2.2:443 BBBB cert=two iat-mode=0'],
  snowflake: ['snowflake 192.0.2.3:80 CCCC url=https://example.invalid/ ice=stun:example.invalid:3478'],
});
const KEEP = Object.freeze({ provider: 'bundled', bridge: 'none', keepState: true });
const PASTED_TEXT = [
  'webtunnel [2001:db8::5]:443 0123456789ABCDEF0123456789ABCDEF01234567 url=https://bridge.example.invalid/pasted-path ver=0.0.1',
  'obfs4 192.0.2.40:9001 89ABCDEF0123456789ABCDEF0123456789ABCDEF cert=cGFzdGVkLWNlcnQ iat-mode=0',
  'webtunnel 192.0.2.41:443 url=https://other.example.invalid/second-path',
].join('\n');
const PASTED = parseBridgeLines(PASTED_TEXT);

function holding(text) {
  const pastedBridges = createPastedBridges();
  pastedBridges.set(text);
  return pastedBridges;
}

const exists = (file) => fs.access(file).then(() => true, () => false);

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
      const name = path.relative(dir, full);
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

const dataDirectoryOf = (config) => JSON.parse(optionLines(config, 'DataDirectory')[0].slice('DataDirectory '.length));

async function tempDataDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'engine-tor-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function command(settings, overrides = {}) {
  return torCommand({
    files: FILES, dataDir: '/data/app', port: 40123, pid: 4242, settings, bridges: BRIDGES, env: {}, ...overrides,
  });
}

const optionLines = (config, name) => config.split('\n').filter((line) => line.startsWith(`${name} `));

function recordingStdin({ failsWrite = false } = {}) {
  const chunks = [];
  const stdin = new Writable({
    write(chunk, encoding, done) {
      if (failsWrite) {
        done(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
        return;
      }
      chunks.push(Buffer.from(chunk));
      done();
    },
  });
  stdin.text = () => Buffer.concat(chunks).toString('utf8');
  return stdin;
}

function fakeProcesses({
  listensAfterProbes = 1, ignoresTerm = false, bootstrapsAtSpawn = true, failsStdinWrite = false,
} = {}) {
  const spawned = [];
  let probes = 0;
  let markListening;
  const listening = new Promise((resolve) => { markListening = resolve; });
  const spawn = (file, args, options) => {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stdin = recordingStdin({ failsWrite: failsStdinWrite });
    child.signals = [];
    child.alive = true;
    child.kill = (signal) => {
      child.signals.push(signal);
      if (signal === 'SIGTERM' && ignoresTerm) return;
      child.alive = false;
      setImmediate(() => child.emit('exit', null, signal));
    };
    spawned.push({ file, args, options, child });
    if (bootstrapsAtSpawn) setImmediate(() => child.stdout.emit('data', '[notice] Bootstrapped 100% (done): Done\n'));
    return child;
  };
  const stdinEndedAtProbe = [];
  const probe = async () => {
    probes += 1;
    stdinEndedAtProbe.push(spawned.at(-1)?.child.stdin.writableFinished === true);
    const answers = spawned.at(-1)?.child.alive === true && probes >= listensAfterProbes;
    if (answers) markListening();
    return answers;
  };
  return {
    spawn, probe, spawned, listening, stdinEndedAtProbe,
  };
}

async function spawnedChild(processes) {
  while (processes.spawned.length === 0) await new Promise((resolve) => { setTimeout(resolve, 1); });
  return processes.spawned[0].child;
}

function provider(dataDir, processes, { settings = KEEP, ...options } = {}) {
  return createBundledTor({
    files: FILES,
    dataDir,
    port: 40123,
    pid: 4242,
    bridges: BRIDGES,
    readSettings: async () => settings,
    spawn: processes.spawn,
    probe: processes.probe,
    env: {},
    probeEveryMs: 1,
    ...options,
  });
}

test('the tor command opens SOCKS on loopback at the given port and no control port', () => {
  const { file, stdin: torrc } = command(KEEP);
  assert.equal(file, FILES.tor);
  assert.deepEqual(optionLines(torrc, 'SocksPort'), [`SocksPort ${TOR_LOOPBACK}:40123`]);
  assert.deepEqual(optionLines(torrc, 'ControlPort'), []);
  assert.deepEqual(optionLines(torrc, 'ControlSocket'), []);
  assert.deepEqual(optionLines(torrc, '__OwningControllerProcess'), ['__OwningControllerProcess 4242']);
});

test('tor reads its configuration from standard input and the command names no torrc file', () => {
  const paths = torPaths('/data/app');
  const plain = command(KEEP);
  const pasted = command(KEEP, { pasted: PASTED });
  for (const { args } of [plain, pasted]) {
    assert.deepEqual(args, ['-f', '-', '--defaults-torrc', paths.defaults]);
    assert.equal(args.includes(paths.torrc), false);
  }
  assert.equal(Object.hasOwn(plain, 'torrc'), false);
  assert.equal(typeof plain.stdin, 'string');
});

test('tor reads its data and geoip only from files under the app data directory', () => {
  const { stdin: torrc } = command(KEEP);
  const paths = torPaths('/data/app');
  for (const name of ['DataDirectory', 'GeoIPFile', 'GeoIPv6File']) {
    const [line] = optionLines(torrc, name);
    assert.ok(line.replaceAll('\\\\', '\\').includes(paths.root), name);
  }
});

test('without a bridge the command names no bridge and no transport', () => {
  const { stdin: torrc } = command(KEEP);
  for (const name of ['UseBridges', 'Bridge', 'ClientTransportPlugin']) assert.deepEqual(optionLines(torrc, name), [], name);
});

test('a chosen bridge kind adds exactly its own built-in lines and the absolute transport path', () => {
  for (const kind of ['obfs4', 'snowflake']) {
    const { stdin: torrc } = command({ ...KEEP, bridge: kind });
    assert.deepEqual(optionLines(torrc, 'Bridge'), BRIDGES[kind].map((line) => `Bridge ${line}`));
    assert.deepEqual(optionLines(torrc, 'ClientTransportPlugin'), [`ClientTransportPlugin ${kind} exec ${FILES.lyrebird}`]);
    assert.deepEqual(optionLines(torrc, 'UseBridges'), ['UseBridges 1']);
    assert.equal(dataDirectoryOf(torrc), torPaths('/data/app').data);
  }
});

test('without held lines the data directory is the kept one', () => {
  assert.equal(dataDirectoryOf(command(KEEP).stdin), torPaths('/data/app').data);
  assert.equal(dataDirectoryOf(command(KEEP, { pasted: [] }).stdin), torPaths('/data/app').data);
});

test('held lines replace the chosen bridge, with one transport line per kind and the session directory', () => {
  for (const bridge of ['none', 'obfs4', 'snowflake']) {
    const { stdin: config } = command({ ...KEEP, bridge }, { pasted: PASTED });
    assert.deepEqual(optionLines(config, 'Bridge'), PASTED.map(({ line }) => `Bridge ${line}`), bridge);
    assert.deepEqual(optionLines(config, 'ClientTransportPlugin').sort(), [
      `ClientTransportPlugin obfs4 exec ${FILES.lyrebird}`,
      `ClientTransportPlugin webtunnel exec ${FILES.lyrebird}`,
    ], bridge);
    assert.deepEqual(optionLines(config, 'UseBridges'), ['UseBridges 1'], bridge);
    assert.equal(dataDirectoryOf(config), torPaths('/data/app').session, bridge);
  }
  assert.doesNotThrow(() => command({ ...KEEP, bridge: 'obfs4' }, { pasted: PASTED, bridges: {} }));
});

test('held lines with a lyrebird path tor cannot use are refused', () => {
  assert.throws(() => command(KEEP, { pasted: PASTED, files: { ...FILES, lyrebird: '/opt/my app/lyrebird' } }));
});

test('a bridge line or path that could add a second option is refused', () => {
  assert.throws(() => command({ ...KEEP, bridge: 'obfs4' }, { bridges: { obfs4: ['obfs4 192.0.2.1:443 AAAA\nControlPort 9051'] } }));
  assert.throws(() => command(KEEP, { dataDir: '/data/app\nControlPort 9051' }));
  assert.throws(() => command({ ...KEEP, bridge: 'obfs4' }, { files: { ...FILES, lyrebird: '/opt/my app/lyrebird' } }));
  assert.throws(() => command({ ...KEEP, bridge: 'meek' }));
  assert.throws(() => command({ ...KEEP, bridge: 'obfs4' }, { bridges: {} }));
});

test('the bundled libraries are found through the library path, ahead of any inherited one', () => {
  assert.equal(command(KEEP).env.LD_LIBRARY_PATH, FILES.libDir);
  assert.equal(command(KEEP, { env: { LD_LIBRARY_PATH: '/usr/lib/x' } }).env.LD_LIBRARY_PATH, `${FILES.libDir}:/usr/lib/x`);
  assert.equal(Object.hasOwn(command(KEEP, { files: { ...FILES, libDir: null } }).env, 'LD_LIBRARY_PATH'), false);
});

test('start spawns tor once and resolves when the SOCKS port answers', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ listensAfterProbes: 3 });
  const tor = provider(dataDir, processes);
  assert.deepEqual(tor.status(), {
    running: false, port: null, bootstrap: 0, versionWarning: false, stalled: false, restarts: 0, bridge: null,
  });
  await Promise.all([tor.start(), tor.start()]);
  await tor.start();
  assert.equal(processes.spawned.length, 1);
  assert.equal(processes.spawned[0].file, FILES.tor);
  assert.equal(tor.status().running, true);
  await tor.stop();
});

test('each start picks its own port, listens there and reports it', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses();
  const picked = [40201, 40202];
  const probed = [];
  const tor = provider(dataDir, processes, {
    port: null,
    pickPort: async () => picked.shift(),
    probe: async (port) => {
      probed.push(port);
      return processes.probe(port);
    },
  });
  await tor.start();
  assert.equal(tor.status().port, 40201);
  await tor.stop();
  await tor.start();
  assert.equal(tor.status().port, 40202);
  await tor.stop();
  const socksLines = processes.spawned.map(({ child }) => optionLines(child.stdin.text(), 'SocksPort'));
  assert.deepEqual(socksLines, [[`SocksPort ${TOR_LOOPBACK}:40201`], [`SocksPort ${TOR_LOOPBACK}:40202`]]);
  assert.deepEqual([...new Set(probed)], [40201, 40202]);
});

test('the child\'s stdin receives the configuration and is ended before the port is probed', async (t) => {
  const dataDir = await tempDataDir(t);
  for (const [settings, pastedBridges] of [[KEEP, createPastedBridges()], [{ ...KEEP, bridge: 'obfs4' }, holding(PASTED_TEXT)]]) {
    const processes = fakeProcesses({ listensAfterProbes: 2 });
    const tor = provider(dataDir, processes, { settings, pastedBridges });
    await tor.start();
    const { options, child } = processes.spawned[0];
    assert.equal(options.stdio[0], 'pipe');
    assert.equal(child.stdin.text(), command(settings, { dataDir, pasted: pastedBridges.lines() }).stdin);
    assert.equal(child.stdin.writableFinished, true);
    assert.deepEqual(processes.stdinEndedAtProbe, [true, true]);
    await tor.stop();
  }
});

test('a stdin that cannot be written fails the start and ends the child', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ failsStdinWrite: true });
  const tor = provider(dataDir, processes, { pastedBridges: holding(PASTED_TEXT) });
  await assert.rejects(tor.start());
  assert.deepEqual(processes.spawned[0].child.signals, ['SIGTERM']);
  assert.equal(tor.status().running, false);
  assert.equal(await exists(torPaths(dataDir).session), false);
});

test('no torrc file exists after a start, and one an earlier version left is removed', async (t) => {
  const dataDir = await tempDataDir(t);
  const paths = torPaths(dataDir);
  await fs.mkdir(paths.root, { recursive: true });
  await fs.writeFile(paths.torrc, 'Bridge obfs4 192.0.2.99:443 cert=left-behind\n');
  for (const pastedBridges of [createPastedBridges(), holding(PASTED_TEXT)]) {
    const tor = provider(dataDir, fakeProcesses(), { pastedBridges });
    await tor.start();
    assert.equal(await exists(paths.torrc), false);
    await tor.stop();
    assert.equal(await exists(paths.torrc), false);
  }
});

test('with held lines tor runs in a fresh private session directory and the kept directory is not made', async (t) => {
  const dataDir = await tempDataDir(t);
  const paths = torPaths(dataDir);
  await fs.mkdir(paths.session, { recursive: true });
  await fs.writeFile(path.join(paths.session, 'state'), 'Guard in=bridges bridge_addr=192.0.2.99:443');
  const processes = fakeProcesses();
  let atSpawn = null;
  const spawn = (...args) => {
    atSpawn = (async () => ({
      planted: await exists(path.join(paths.session, 'state')),
      session: await fs.stat(paths.session).then((stats) => stats.isDirectory(), () => false),
      mode: await fs.stat(paths.session).then((stats) => stats.mode & 0o777, () => null),
      data: await exists(paths.data),
    }))();
    return processes.spawn(...args);
  };
  const tor = provider(dataDir, { ...processes, spawn }, { pastedBridges: holding(PASTED_TEXT) });
  await tor.start();
  const seen = await atSpawn;
  assert.equal(seen.planted, false);
  assert.equal(seen.session, true);
  if (process.platform !== 'win32') assert.equal(seen.mode, 0o700);
  assert.equal(seen.data, false);
  await tor.stop();
});

test('without held lines no session directory is made, and one left behind is removed', async (t) => {
  const dataDir = await tempDataDir(t);
  const paths = torPaths(dataDir);
  await fs.mkdir(paths.session, { recursive: true });
  await fs.writeFile(path.join(paths.session, 'state'), 'Guard in=bridges');
  const tor = provider(dataDir, fakeProcesses());
  await tor.start();
  assert.equal(await exists(paths.session), false);
  assert.equal(await exists(paths.data), true);
  await tor.stop();
});

test('the session directory is gone after a stop and after a failed start', async (t) => {
  const dataDir = await tempDataDir(t);
  const paths = torPaths(dataDir);
  const pastedBridges = holding(PASTED_TEXT);

  const stopped = provider(dataDir, fakeProcesses(), { pastedBridges });
  await stopped.start();
  await fs.writeFile(path.join(paths.session, 'cached-descriptors.new'), 'router bridge 192.0.2.40 9001');
  await stopped.stop();
  assert.equal(await exists(paths.session), false);

  const timedOut = provider(dataDir, fakeProcesses({ listensAfterProbes: Infinity }), { pastedBridges, startTimeoutMs: 10 });
  await assert.rejects(timedOut.start());
  assert.equal(await exists(paths.session), false);

  const exitedFirst = fakeProcesses({ listensAfterProbes: Infinity });
  const exiting = provider(dataDir, exitedFirst, { pastedBridges });
  const started = exiting.start();
  const child = await spawnedChild(exitedFirst);
  await fs.writeFile(path.join(paths.session, 'state'), 'Guard in=bridges');
  child.alive = false;
  child.emit('exit', 1, null);
  await assert.rejects(started);
  assert.equal(await exists(paths.session), false);

  const unusable = provider(dataDir, fakeProcesses(), { pastedBridges, files: { ...FILES, lyrebird: '/opt/my app/lyrebird' } });
  await assert.rejects(unusable.start());
  assert.equal(await exists(paths.session), false);
});

test('a pasted-bridge start and stop leaves the kept directory\'s tree and bytes as they were', async (t) => {
  const dataDir = await tempDataDir(t);
  const paths = torPaths(dataDir);
  const plain = provider(dataDir, fakeProcesses());
  await plain.start();
  await fs.writeFile(path.join(paths.data, 'state'), 'Guard in=default rsa_id=AAAA');
  await fs.mkdir(path.join(paths.data, 'pt_state'));
  await fs.writeFile(path.join(paths.data, 'cached-microdesc-consensus'), 'network-status-version 3');
  await plain.stop();
  const before = await treeOf(paths.data);
  assert.ok(Object.keys(before).length >= 3);

  const pasted = provider(dataDir, fakeProcesses(), { pastedBridges: holding(PASTED_TEXT) });
  await pasted.start();
  await fs.writeFile(path.join(paths.session, 'state'), 'Guard in=bridges bridge_addr=192.0.2.40:9001');
  await pasted.stop();
  assert.deepEqual(await treeOf(paths.data), before);
});

test('with forgotten state the data directory is empty after a stop', async (t) => {
  const dataDir = await tempDataDir(t);
  const paths = torPaths(dataDir);
  const tor = provider(dataDir, fakeProcesses(), { settings: { ...KEEP, keepState: false } });
  await tor.start();
  await fs.writeFile(path.join(paths.data, 'state'), 'Guard in=default');
  await tor.stop();
  assert.deepEqual(await treeOf(paths.data), {});
});

test('with kept state the data directory survives a stop', async (t) => {
  const dataDir = await tempDataDir(t);
  const paths = torPaths(dataDir);
  const tor = provider(dataDir, fakeProcesses());
  await tor.start();
  await fs.writeFile(path.join(paths.data, 'state'), 'Guard in=default');
  await tor.stop();
  assert.equal(await fs.readFile(path.join(paths.data, 'state'), 'utf8'), 'Guard in=default');
});

test('clearing the tor session removes the session directory and nothing else', async (t) => {
  const dataDir = await tempDataDir(t);
  const paths = torPaths(dataDir);
  await fs.mkdir(paths.session, { recursive: true });
  await fs.mkdir(paths.data, { recursive: true });
  await fs.writeFile(path.join(paths.session, 'state'), 'Guard in=bridges');
  await fs.writeFile(path.join(paths.data, 'state'), 'Guard in=default');
  await clearTorSession(dataDir);
  assert.equal(await exists(paths.session), false);
  assert.equal(await fs.readFile(path.join(paths.data, 'state'), 'utf8'), 'Guard in=default');
  await clearTorSession(dataDir);
  await clearTorSession(path.join(dataDir, 'never-made'));
});

test('stop ends the child, and a later start spawns a new one', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses();
  const tor = provider(dataDir, processes);
  await tor.start();
  await tor.stop();
  assert.deepEqual(processes.spawned[0].child.signals, ['SIGTERM']);
  assert.equal(tor.status().running, false);
  await tor.stop();
  await tor.start();
  assert.equal(processes.spawned.length, 2);
  await tor.stop();
});

test('a child that ignores the first signal is killed', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ ignoresTerm: true });
  const tor = provider(dataDir, processes, { stopTimeoutMs: 5 });
  await tor.start();
  await tor.stop();
  assert.deepEqual(processes.spawned[0].child.signals, ['SIGTERM', 'SIGKILL']);
  assert.equal(tor.status().running, false);
});

test('a child that exits before the port opens fails the start and leaves nothing running', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ listensAfterProbes: Infinity });
  const tor = provider(dataDir, processes);
  const started = tor.start();
  await spawnedChild(processes);
  processes.spawned[0].child.alive = false;
  processes.spawned[0].child.emit('exit', 1, null);
  await assert.rejects(started);
  assert.equal(tor.status().running, false);
});

test('a port that never opens fails the start and ends the child', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ listensAfterProbes: Infinity });
  const tor = provider(dataDir, processes, { startTimeoutMs: 10 });
  await assert.rejects(tor.start());
  assert.deepEqual(processes.spawned[0].child.signals, ['SIGTERM']);
  assert.equal(tor.status().running, false);
});

test('a failed spawn fails the start', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ listensAfterProbes: Infinity });
  const tor = provider(dataDir, processes);
  const started = tor.start();
  await spawnedChild(processes);
  processes.spawned[0].child.alive = false;
  processes.spawned[0].child.emit('error', new Error('ENOENT'));
  await assert.rejects(started);
  assert.equal(tor.status().running, false);
});

test('kept state survives a start; forgotten state is emptied before tor is spawned', async (t) => {
  const dataDir = await tempDataDir(t);
  const stateFile = path.join(torPaths(dataDir).data, 'state');
  const seed = async () => {
    await fs.mkdir(torPaths(dataDir).data, { recursive: true });
    await fs.writeFile(stateFile, 'Guard in=default');
  };

  await seed();
  const kept = provider(dataDir, fakeProcesses());
  await kept.start();
  assert.equal(await fs.readFile(stateFile, 'utf8'), 'Guard in=default');
  await kept.stop();

  let presentAtSpawn = null;
  const processes = fakeProcesses();
  const spawn = (...args) => {
    presentAtSpawn = fs.access(stateFile).then(() => true, () => false);
    return processes.spawn(...args);
  };
  const forgetful = provider(dataDir, { ...processes, spawn }, { settings: { ...KEEP, keepState: false } });
  await forgetful.start();
  assert.equal(await presentAtSpawn, false);
  await forgetful.stop();
});

test('the settings are read at each start', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses();
  let settings = KEEP;
  const tor = createBundledTor({
    files: FILES, dataDir, port: 40123, pid: 4242, bridges: BRIDGES, readSettings: async () => settings,
    spawn: processes.spawn, probe: processes.probe, env: {}, probeEveryMs: 1,
  });
  await tor.start();
  await tor.stop();
  settings = { ...KEEP, bridge: 'snowflake' };
  await tor.start();
  assert.equal(processes.spawned[1].child.stdin.text(), command(settings, { dataDir }).stdin);
  await tor.stop();
});

test('status follows tor\'s bootstrap progress and its version notice', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses();
  const tor = provider(dataDir, processes);
  await tor.start();
  const { stdout } = processes.spawned[0].child;
  stdout.emit('data', 'Nov 25 10:00:00.000 [notice] Bootstrapped 10% (conn_done): Connected to a relay\nNov 25 10:00:01.000 [notice] Boot');
  assert.equal(tor.status().bootstrap, 10);
  stdout.emit('data', 'strapped 100% (done): Done\n');
  assert.equal(tor.status().bootstrap, 100);
  assert.equal(tor.status().versionWarning, false);
  stdout.emit('data', 'Nov 25 10:00:02.000 [warn] Please upgrade! This version of Tor (0.4.9.17) is not recommended\n');
  assert.equal(tor.status().versionWarning, true);
  await tor.stop();
  assert.equal(tor.status().bootstrap, 0);
});

test('a free loopback port can be bound right after it is handed out', async () => {
  const port = await freeLoopbackPort();
  assert.ok(Number.isInteger(port) && port > 0 && port !== 9050);
  await new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(port, TOR_LOOPBACK, () => server.close(resolve));
  });
});

test('start does not resolve while tor listens but has not bootstrapped, and resolves once it reports 100%', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ bootstrapsAtSpawn: false });
  const tor = provider(dataDir, processes);
  let resolved = false;
  const started = tor.start().then(() => { resolved = true; });
  const { stdout } = await spawnedChild(processes);
  await processes.listening;
  stdout.emit('data', '[notice] Bootstrapped 40% (loading_status)\n');
  assert.equal(tor.status().bootstrap, 40);
  assert.equal(resolved, false);
  stdout.emit('data', '[notice] Bootstrapped 100% (done): Done\n');
  await started;
  assert.equal(tor.status().bootstrap, 100);
  await tor.stop();
});

test('a tor that is still bootstrapping at the deadline is left running and start resolves', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ bootstrapsAtSpawn: false });
  const tor = provider(dataDir, processes, { bootstrapTimeoutMs: 20 });
  await tor.start();
  assert.equal(tor.status().running, true);
  assert.deepEqual(processes.spawned[0].child.signals, []);
  await tor.stop();
});

test('a tor that exits while bootstrapping fails the start', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ bootstrapsAtSpawn: false });
  const tor = provider(dataDir, processes);
  const started = tor.start();
  const child = await spawnedChild(processes);
  await processes.listening;
  child.alive = false;
  child.emit('exit', 1, null);
  await assert.rejects(started);
  assert.equal(tor.status().running, false);
});

function clock(start = 1_000_000) {
  let at = start;
  return { now: () => at, pass: (ms) => { at += ms; } };
}

const configOf = (processes, index) => processes.spawned[index].child.stdin.text();

test('a stall needs the stall time without progress, and new progress ends it', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ bootstrapsAtSpawn: false });
  const time = clock();
  const tor = provider(dataDir, processes, { now: time.now, bootstrapTimeoutMs: 1 });
  await tor.start();
  const { stdout } = processes.spawned[0].child;
  stdout.emit('data', '[notice] Bootstrapped 50% (loading_descriptors): Loading relay descriptors\n');
  time.pass(TOR_STALL_MS - 1);
  assert.equal(tor.status().stalled, false);
  time.pass(1);
  assert.equal(tor.status().stalled, true);
  stdout.emit('data', '[notice] Bootstrapped 55% (loading_descriptors): Loading relay descriptors\n');
  assert.equal(tor.status().stalled, false);
  await tor.stop();
});

test('the same percentage again is not progress', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ bootstrapsAtSpawn: false });
  const time = clock();
  const tor = provider(dataDir, processes, { now: time.now, bootstrapTimeoutMs: 1 });
  await tor.start();
  const { stdout } = processes.spawned[0].child;
  stdout.emit('data', '[notice] Bootstrapped 75% (enough_dirinfo): Loaded enough directory info to build circuits\n');
  time.pass(TOR_STALL_MS);
  stdout.emit('data', '[notice] Bootstrapped 75% (enough_dirinfo): Loaded enough directory info to build circuits\n');
  assert.equal(tor.status().stalled, true);
  await tor.stop();
});

test('tor\'s bootstrap warning is a stall at once, and a finished bootstrap is never one', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ bootstrapsAtSpawn: false });
  const time = clock();
  const tor = provider(dataDir, processes, { now: time.now, bootstrapTimeoutMs: 1 });
  await tor.start();
  const { stdout } = processes.spawned[0].child;
  stdout.emit('data', '[warn] Problem bootstrapping. Stuck at 50% (loading_descriptors): Loading relay descriptors. (No route to host; NOROUTE; count 1; recommendation warn; host AAAA at 192.0.2.1:443)\n');
  assert.equal(tor.status().stalled, true);
  stdout.emit('data', '[notice] Bootstrapped 100% (done): Done\n');
  time.pass(TOR_STALL_MS * 2);
  assert.equal(tor.status().stalled, false);
  await tor.stop();
  assert.equal(tor.status().stalled, false);
});

test('a restart spawns tor again on a fresh port and keeps the kept state', async (t) => {
  const dataDir = await tempDataDir(t);
  const paths = torPaths(dataDir);
  const processes = fakeProcesses();
  let nextPort = 40123;
  const tor = provider(dataDir, processes, { port: undefined, pickPort: async () => { nextPort += 1; return nextPort; } });
  await tor.start();
  const port = tor.status().port;
  await fs.writeFile(path.join(paths.data, 'state'), 'Guard in=default');
  await tor.restart();
  assert.equal(processes.spawned.length, 2);
  assert.deepEqual(processes.spawned[0].child.signals, ['SIGTERM']);
  const restartedOn = tor.status().port;
  assert.notEqual(restartedOn, port);
  assert.deepEqual(optionLines(configOf(processes, 1), 'SocksPort'), [`SocksPort ${TOR_LOOPBACK}:${restartedOn}`]);
  assert.equal(tor.status().restarts, 1);
  assert.equal(tor.status().running, true);
  assert.equal(await fs.readFile(path.join(paths.data, 'state'), 'utf8'), 'Guard in=default');
  await tor.stop();
});

test('with forgotten state a restart still leaves the data directory\'s files', async (t) => {
  const dataDir = await tempDataDir(t);
  const paths = torPaths(dataDir);
  const tor = provider(dataDir, fakeProcesses(), { settings: { ...KEEP, keepState: false } });
  await tor.start();
  await fs.writeFile(path.join(paths.data, 'state'), 'Guard in=default');
  await tor.restart();
  assert.equal(await fs.readFile(path.join(paths.data, 'state'), 'utf8'), 'Guard in=default');
  await tor.stop();
  assert.deepEqual(await treeOf(paths.data), {});
});

test('a restart without a bridge drops the bridge for that run and leaves the saved settings alone', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses();
  const settings = { ...KEEP, bridge: 'obfs4' };
  let reads = 0;
  const tor = provider(dataDir, processes, { readSettings: async () => { reads += 1; return settings; } });
  await tor.start();
  assert.equal(tor.status().bridge, 'obfs4');
  await tor.restart({ bridge: 'none' });
  assert.deepEqual(optionLines(configOf(processes, 1), 'Bridge'), []);
  assert.deepEqual(optionLines(configOf(processes, 1), 'UseBridges'), []);
  assert.equal(tor.status().bridge, 'none');
  assert.deepEqual(settings, { ...KEEP, bridge: 'obfs4' });
  assert.equal(reads, 2);
  await tor.restart({ bridge: 'snowflake' });
  assert.equal(configOf(processes, 2), command({ ...KEEP, bridge: 'snowflake' }, { dataDir }).stdin);
  await tor.restart();
  assert.equal(tor.status().bridge, 'snowflake');
  await tor.stop();
});

test('held lines stay in a plain restart and are dropped, not forgotten, by a bridge override', async (t) => {
  const dataDir = await tempDataDir(t);
  const paths = torPaths(dataDir);
  const processes = fakeProcesses();
  const pastedBridges = holding(PASTED_TEXT);
  const tor = provider(dataDir, processes, { pastedBridges });
  await tor.start();
  assert.equal(tor.status().bridge, 'given');
  await fs.writeFile(path.join(paths.session, 'state'), 'Guard in=bridges');
  await tor.restart();
  assert.equal(configOf(processes, 1), configOf(processes, 0));
  assert.equal(await fs.readFile(path.join(paths.session, 'state'), 'utf8'), 'Guard in=bridges');
  await tor.restart({ bridge: 'none' });
  assert.equal(await exists(paths.session), false);
  assert.equal(dataDirectoryOf(configOf(processes, 2)), paths.data);
  assert.deepEqual(optionLines(configOf(processes, 2), 'Bridge'), []);
  assert.equal(tor.status().bridge, 'none');
  assert.deepEqual(pastedBridges.view(), { count: PASTED.length, kinds: ['obfs4', 'webtunnel'] });
  await tor.stop();
});

test('a stop and a new start end the override and count restarts from zero', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses();
  const tor = provider(dataDir, processes, { settings: { ...KEEP, bridge: 'obfs4' } });
  await tor.start();
  await tor.restart({ bridge: 'none' });
  await tor.stop();
  assert.equal(tor.status().restarts, 0);
  await tor.start();
  assert.equal(configOf(processes, 2), command({ ...KEEP, bridge: 'obfs4' }, { dataDir }).stdin);
  assert.equal(tor.status().restarts, 0);
  assert.equal(tor.status().bridge, 'obfs4');
  await tor.stop();
});

test('a restart refuses a bridge it does not know and a tor that is not running', async (t) => {
  const dataDir = await tempDataDir(t);
  const tor = provider(dataDir, fakeProcesses());
  assert.deepEqual([...TOR_RETRY_BRIDGES], ['same', 'none', 'obfs4', 'snowflake']);
  assert.throws(() => tor.restart({ bridge: 'meek' }), TypeError);
  await assert.rejects(tor.restart());
  await tor.start();
  await tor.stop();
  await assert.rejects(tor.restart());
});

function exitByItself(child) {
  child.alive = false;
  child.emit('exit', 1, null);
}

test('a tor that exits by itself is reported once, and is no longer running', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses();
  const tor = provider(dataDir, processes);
  let exits = 0;
  tor.onExit(() => { exits += 1; });
  await tor.start();
  assert.equal(exits, 0);
  exitByItself(processes.spawned[0].child);
  assert.equal(exits, 1);
  assert.equal(tor.status().running, false);
  await tor.stop();
  assert.equal(exits, 1);
});

test('a stop, a restart and a start that fails report no exit', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses();
  const tor = provider(dataDir, processes);
  let exits = 0;
  tor.onExit(() => { exits += 1; });
  await tor.start();
  await tor.restart();
  await tor.stop();
  const failing = provider(dataDir, fakeProcesses({ listensAfterProbes: Infinity }), { startTimeoutMs: 5 });
  failing.onExit(() => { exits += 1; });
  await assert.rejects(failing.start());
  assert.equal(exits, 0);
});

test('after tor exits by itself a restart runs it again on a fresh port, and a stop first refuses the restart', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses();
  let nextPort = 40400;
  const tor = provider(dataDir, processes, { port: undefined, pickPort: async () => { nextPort += 1; return nextPort; } });
  await tor.start();
  const port = tor.status().port;
  exitByItself(processes.spawned[0].child);
  await tor.restart();
  assert.equal(tor.status().running, true);
  assert.notEqual(tor.status().port, port);
  assert.deepEqual(optionLines(configOf(processes, 1), 'SocksPort'), [`SocksPort ${TOR_LOOPBACK}:${tor.status().port}`]);
  exitByItself(processes.spawned[1].child);
  await tor.stop();
  await assert.rejects(tor.restart());
  assert.equal(processes.spawned.length, 2);
});

test('a restart asked while tor starts waits for the start and then runs once', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses({ listensAfterProbes: 3 });
  const tor = provider(dataDir, processes);
  const started = tor.start();
  const restarted = tor.restart();
  assert.equal(tor.restart(), restarted);
  await Promise.all([started, restarted]);
  assert.equal(processes.spawned.length, 2);
  assert.equal(tor.status().restarts, 1);
  await tor.stop();
});

test('a stop during a restart leaves nothing running', async (t) => {
  const dataDir = await tempDataDir(t);
  const processes = fakeProcesses();
  let hold = null;
  const tor = provider(dataDir, processes, {
    readSettings: async () => { if (hold) await hold; return KEEP; },
  });
  await tor.start();
  let release;
  hold = new Promise((resolve) => { release = resolve; });
  const restarted = tor.restart();
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  await tor.stop();
  release();
  await assert.rejects(restarted);
  assert.equal(processes.spawned.length, 1);
  assert.equal(tor.status().running, false);
});
