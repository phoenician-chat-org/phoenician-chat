import test from 'node:test';
import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { TOR_HALF_NETWORKS } from '../../src/session/switches.js';
import { EXIT, TOR_STOPPED } from '../../terminal/run.js';
import { HALF_WORDS, halvesWords } from '../../desktop/renderer/words.js';
import { networkViews } from '../../desktop/networkMarks.js';
import { tempDir } from '../helpers.mjs';
import { runTerminal } from '../fast-kdf.mjs';

const PIN = 'first-pin-1';

function halvesBrand(created, reachable = false) {
  const net = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  return {
    id: 'test-phoenician',
    dataDirName: 'test-phoenician',
    legalNotice: 'Test notice',
    carrier: 'the fake network',
    bridgeName: 'testPhoenician',
    drivers: [{
      id: 'tox',
      create: (options) => {
        created.push(options.network);
        return net.driver;
      },
    }],
    network: ({ tor, proxy }) => {
      if (tor && proxy) throw new Error('--tor and --proxy cannot be used together. Pick one.');
      if (tor) return { status: { mode: 'tor', proxy: '127.0.0.1:9050' }, probe: async () => reachable };
      return proxy ? { status: { mode: 'proxy', proxy }, probe: async () => reachable } : { status: { mode: 'direct', proxy: null }, probe: async () => true };
    },
  };
}

function scriptedIo(pins) {
  const queue = [...pins];
  let out = '';
  let err = '';
  const output = new PassThrough();
  const errors = new PassThrough();
  output.on('data', (chunk) => { out += chunk; });
  errors.on('data', (chunk) => { err += chunk; });
  return {
    io: {
      input: new PassThrough(),
      output,
      errors,
      readSecret: async () => {
        if (queue.length === 0) throw new Error('no more PINs scripted');
        return new TextEncoder().encode(queue.shift());
      },
    },
    out: () => out,
    err: () => err,
  };
}

async function runOnce(brand, dataDir, argv, pins, lines = []) {
  const run = scriptedIo(pins);
  const done = runTerminal({ brand, argv: ['--data-dir', dataDir, '--idle-lock', '0', ...argv], io: run.io });
  const deadline = Date.now() + 30_000;
  while (!run.out().includes('Unlocked.') && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 5); });
  for (const line of [...lines, '/quit']) run.io.input.write(`${line}\n`);
  return { code: await done, out: run.out(), err: run.err() };
}

test('the first run names the halves and the chosen half before the PINs', async () => {
  const created = [];
  const words = halvesWords(networkViews(halvesBrand([])).map((n) => n.label));
  const direct = await runOnce(halvesBrand(created), await tempDir(), [], [PIN, PIN]);
  assert.equal(direct.code, EXIT.OK);
  assert.ok(direct.err.startsWith(`${words}\n${HALF_WORDS.direct.label}: ${HALF_WORDS.direct.hint}\n`), direct.err);
  assert.deepEqual(created, [{}]);

  const tor = await runOnce(halvesBrand([]), await tempDir(), ['--tor'], [PIN, PIN]);
  assert.ok(tor.err.startsWith(`${words}\n${HALF_WORDS.tor.label}: ${HALF_WORDS.tor.hint}\n`), tor.err);
});

test('--tor unlocks the Tor half: the driver gets the Tor options, the lines name Tor only, and /networks is fixed', async () => {
  const dataDir = await tempDir();
  assert.equal((await runOnce(halvesBrand([]), dataDir, [], [PIN, PIN])).code, EXIT.OK);
  const created = [];
  const tor = await runOnce(halvesBrand(created), dataDir, ['--tor'], [PIN], ['/networks', '/network tox off']);
  assert.equal(tor.code, EXIT.OK);
  assert.deepEqual(created, [{ tor: true }]);
  assert.match(tor.err, /^Connecting via Tor \(127\.0\.0\.1:9050\)…\nWarning: nothing answers at 127\.0\.0\.1:9050, so this can't connect\. Start Tor first\.\n/);
  assert.doesNotMatch(tor.err, /--tor|--proxy|Direct/);
  assert.equal(tor.out.split(TOR_HALF_NETWORKS).length - 1, 2);

  const proxied = [];
  const viaProxy = await runOnce(halvesBrand(proxied, true), dataDir, ['--tor', '--proxy', '10.0.0.1:9150'], [PIN]);
  assert.deepEqual(proxied, [{ proxy: '10.0.0.1:9150' }]);
  assert.match(viaProxy.err, /^Connecting via Tor \(10\.0\.0\.1:9150\)…\n$/);
});

test('--proxy without --tor is a usage error', async () => {
  const run = scriptedIo([]);
  assert.equal(await runTerminal({ brand: halvesBrand([]), argv: ['--proxy', '10.0.0.1:9150'], io: run.io }), EXIT.USAGE);
  assert.match(run.err(), /^Error: --proxy names where Tor listens; use it with --tor\.\nUsage:/);
});

function fakeBundled(log, { failsToStart = false, child = {} } = {}) {
  return async (brand, asked) => {
    log.push(['asked', asked.proxyGiven, asked.override]);
    return {
      available: true,
      flags: { proxy: '127.0.0.1:40123' },
      tor: {
        start: async () => {
          log.push(['start']);
          if (failsToStart) throw new Error('tor did not open its SOCKS port in time');
        },
        stop: async () => { log.push(['stop']); },
        onExit: (listener) => { child.exit = listener; },
        status: () => ({
          running: true, port: 40124, bootstrap: 100, versionWarning: false,
        }),
      },
    };
  };
}

async function runBundled(brand, dataDir, argv, pins, bundledTor) {
  const run = scriptedIo(pins);
  const done = runTerminal({
    brand, argv: ['--data-dir', dataDir, '--idle-lock', '0', ...argv], io: run.io, bundledTor,
  });
  const deadline = Date.now() + 30_000;
  while (!run.out().includes('Unlocked.') && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 5); });
  run.io.input.write('/quit\n');
  return { code: await done, out: run.out(), err: run.err() };
}

test('with a bundled tor, --tor builds the driver on the picked port, rebuilds it on the port tor opened, starts tor for the session and stops it after', async () => {
  const dataDir = await tempDir();
  assert.equal((await runOnce(halvesBrand([]), dataDir, [], [PIN, PIN])).code, EXIT.OK);
  const created = [];
  const log = [];
  const brand = halvesBrand(created, true);
  const tor = await runBundled({ ...brand, network: (flags) => ({ ...brand.network(flags), status: { mode: 'proxy', proxy: flags.proxy } }) },
    dataDir, ['--tor', '--tor-bridge', 'obfs4'], [PIN], fakeBundled(log));
  assert.equal(tor.code, EXIT.OK);
  assert.deepEqual(created, [{ proxy: '127.0.0.1:40123' }, { proxy: '127.0.0.1:40124' }]);
  assert.deepEqual(log, [['asked', false, { bridge: 'obfs4' }], ['start'], ['stop']]);
});

test('a bundled tor that fails to start opens no driver and locks', async () => {
  const dataDir = await tempDir();
  assert.equal((await runOnce(halvesBrand([]), dataDir, [], [PIN, PIN])).code, EXIT.OK);
  const log = [];
  const brand = halvesBrand([]);
  const [driverEntry] = brand.drivers;
  const watched = {
    ...brand,
    network: (flags) => ({ ...brand.network(flags), status: { mode: 'proxy', proxy: flags.proxy } }),
    drivers: [{
      id: driverEntry.id,
      create: (options) => {
        const driver = driverEntry.create(options);
        return { ...driver, open: (context) => { log.push(['open']); return driver.open(context); } };
      },
    }],
  };
  const run = scriptedIo([PIN]);
  const code = await runTerminal({
    brand: watched, argv: ['--data-dir', dataDir, '--idle-lock', '0', '--tor'], io: run.io, bundledTor: fakeBundled(log, { failsToStart: true }),
  });
  assert.equal(code, EXIT.ERROR);
  assert.deepEqual(log.map(([call]) => call), ['asked', 'start', 'stop']);
});

test('without --tor the bundled tor is never asked for', async () => {
  const log = [];
  const direct = await runBundled(halvesBrand([]), await tempDir(), [], [PIN, PIN], fakeBundled(log));
  assert.equal(direct.code, EXIT.OK);
  assert.deepEqual(log, []);
});

function brandLoggingConnections(log, { onOpen = () => {}, probe } = {}) {
  const brand = halvesBrand([]);
  const [driverEntry] = brand.drivers;
  return {
    ...brand,
    network: (flags) => ({ ...brand.network(flags), status: { mode: 'proxy', proxy: flags.proxy }, ...(probe ? { probe } : {}) }),
    drivers: [{
      id: driverEntry.id,
      create: (options) => {
        const driver = driverEntry.create(options);
        return {
          ...driver,
          open: (context) => {
            log.push(['open']);
            const conn = driver.open(context);
            const stop = conn.stop.bind(conn);
            conn.stop = async () => { log.push(['close']); return stop(); };
            onOpen();
            return conn;
          },
        };
      },
    }],
  };
}

async function profileDir() {
  const dataDir = await tempDir();
  assert.equal((await runOnce(halvesBrand([]), dataDir, [], [PIN, PIN])).code, EXIT.OK);
  return dataDir;
}

function startTorRun(brand, dataDir, log, child, bundledTor = fakeBundled(log, { child })) {
  const run = scriptedIo([PIN]);
  const done = runTerminal({
    brand, argv: ['--data-dir', dataDir, '--idle-lock', '0', '--tor'], io: run.io, bundledTor,
  });
  return { run, done };
}

const timesSaid = (run, line) => `${run.out()}${run.err()}`.split(line).length - 1;

test('when the bundled tor exits by itself the terminal closes the driver connection at once, says so once and ends with an error', async () => {
  const dataDir = await profileDir();
  const log = [];
  const child = { exit() {} };
  const { run, done } = startTorRun(brandLoggingConnections(log), dataDir, log, child);
  const deadline = Date.now() + 30_000;
  const opened = () => run.out().includes('Unlocked.') && log.some(([call]) => call === 'open');
  while (!opened() && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 5); });
  child.exit();
  assert.deepEqual(log.at(-1), ['close']);
  assert.equal(await done, EXIT.ERROR);
  assert.deepEqual(log.map(([call]) => call), ['asked', 'start', 'open', 'close', 'stop']);
  assert.equal(timesSaid(run, TOR_STOPPED), 1);
});

test('a bundled tor that exits right after its start opens no driver', async () => {
  const dataDir = await profileDir();
  const log = [];
  const child = { exit() {} };
  const bundledTor = async (brand, asked) => {
    const bundled = await fakeBundled(log, { child })(brand, asked);
    return { ...bundled, tor: { ...bundled.tor, start: async () => { await bundled.tor.start(); child.exit(); } } };
  };
  const { run, done } = startTorRun(brandLoggingConnections(log), dataDir, log, child, bundledTor);
  assert.equal(await done, EXIT.ERROR);
  assert.deepEqual(log.map(([call]) => call), ['asked', 'start', 'stop']);
  assert.equal(timesSaid(run, TOR_STOPPED), 1);
});

test('a bundled tor that exits while the engine starts, after the unlocked screen, closes the connection and ends', async () => {
  const dataDir = await profileDir();
  const log = [];
  const child = { exit() {} };
  const { run, done } = startTorRun(brandLoggingConnections(log, { onOpen: () => child.exit(), probe: async () => true }), dataDir, log, child);
  assert.equal(await done, EXIT.ERROR);
  assert.deepEqual(log.map(([call]) => call), ['asked', 'start', 'open', 'close', 'stop']);
  assert.match(run.out(), /Unlocked\./);
  assert.equal(timesSaid(run, TOR_STOPPED), 1);
  assert.equal(timesSaid(run, 'Warning:'), 0);
});

test('a bundled tor that exits while the proxy is probed opens no driver and the chat never opens', async () => {
  const dataDir = await profileDir();
  const log = [];
  const child = { exit() {} };
  const { run, done } = startTorRun(brandLoggingConnections(log, { probe: async () => { child.exit(); return false; } }), dataDir, log, child);
  assert.equal(await done, EXIT.ERROR);
  assert.deepEqual(log.map(([call]) => call), ['asked', 'start', 'stop']);
  assert.doesNotMatch(run.out(), /Unlocked\./);
  assert.equal(timesSaid(run, TOR_STOPPED), 1);
  assert.equal(timesSaid(run, 'Warning:'), 0);
});
