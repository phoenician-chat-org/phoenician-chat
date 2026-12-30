import fs from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import { spawn as spawnChild } from 'node:child_process';
import { createPastedBridges } from './bridgeLine.js';

export const TOR_DIR = 'tor';
export const TOR_BRIDGES = Object.freeze(['none', 'obfs4', 'snowflake']);
export const TOR_LOOPBACK = '127.0.0.1';
export const TOR_STALL_MS = 120_000;
export const TOR_RETRY_BRIDGES = Object.freeze(['same', ...TOR_BRIDGES]);

const START_TIMEOUT_MS = 60_000;
const BOOTSTRAP_TIMEOUT_MS = 30_000;
const STOP_TIMEOUT_MS = 5_000;
const PROBE_EVERY_MS = 100;
const PROBE_TIMEOUT_MS = 1_000;
const MAX_LINE_CHARS = 4096;
const BOOTSTRAP_RE = /Bootstrapped (\d{1,3})%/;
const UPGRADE_RE = /Please upgrade!/;
const PROBLEM_RE = /\[warn\] Problem bootstrapping\./;

export function torPaths(dataDir) {
  const root = path.join(dataDir, TOR_DIR);
  return Object.freeze({
    root,
    data: path.join(root, 'data'),
    session: path.join(root, 'session'),
    torrc: path.join(root, 'torrc'),
    defaults: path.join(root, 'torrc-defaults'),
    geoip: path.join(root, 'geoip-empty'),
  });
}

function oneLine(value, what) {
  if (typeof value !== 'string' || value === '' || /[\r\n\0]/.test(value)) throw new TypeError(`${what} must be one line of text`);
  return value;
}

function quoted(value, what) {
  return `"${oneLine(value, what).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function transportLines(files, kinds, lines) {
  const lyrebird = oneLine(files.lyrebird, 'the lyrebird path');
  if (/\s/.test(lyrebird)) throw new Error('the lyrebird path has a space; tor cannot start a transport from it');
  return [
    'UseBridges 1',
    ...kinds.map((kind) => `ClientTransportPlugin ${kind} exec ${lyrebird}`),
    ...lines.map((line) => `Bridge ${oneLine(line, 'a bridge line')}`),
  ];
}

function bridgeLines(files, settings, bridges, pasted) {
  if (pasted.length > 0) {
    const kinds = [...new Set(pasted.map(({ kind }) => kind))].sort();
    return transportLines(files, kinds, pasted.map(({ line }) => line));
  }
  if (settings.bridge === 'none') return [];
  const lines = bridges?.[settings.bridge];
  if (!Array.isArray(lines) || lines.length === 0) throw new Error(`no built-in ${settings.bridge} bridges`);
  return transportLines(files, [settings.bridge], lines);
}

export function torCommand({
  files, dataDir, port, pid, settings, bridges = {}, pasted = [], env = process.env,
}) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new TypeError('port must be 1-65535');
  if (!Number.isInteger(pid) || pid < 1) throw new TypeError('pid must be a process id');
  if (!TOR_BRIDGES.includes(settings?.bridge)) throw new TypeError(`bridge must be one of ${TOR_BRIDGES.join(', ')}`);
  const paths = torPaths(dataDir);
  const dataDirectory = pasted.length > 0 ? paths.session : paths.data;
  const config = [
    `DataDirectory ${quoted(dataDirectory, 'the data directory')}`,
    `SocksPort ${TOR_LOOPBACK}:${port}`,
    `__OwningControllerProcess ${pid}`,
    'AvoidDiskWrites 1',
    'Log notice stdout',
    `GeoIPFile ${quoted(paths.geoip, 'the data directory')}`,
    `GeoIPv6File ${quoted(paths.geoip, 'the data directory')}`,
    ...bridgeLines(files, settings, bridges, pasted),
    '',
  ].join('\n');
  const libraryPath = files.libDir ? [files.libDir, env.LD_LIBRARY_PATH].filter(Boolean).join(':') : null;
  return {
    file: oneLine(files.tor, 'the tor path'),
    args: ['-f', '-', '--defaults-torrc', paths.defaults],
    env: libraryPath ? { ...env, LD_LIBRARY_PATH: libraryPath } : { ...env },
    stdin: config,
  };
}

export async function clearTorSession(dataDir) {
  await fs.rm(torPaths(dataDir).session, { recursive: true, force: true });
}

export function freeLoopbackPort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once('error', reject);
    server.listen(0, TOR_LOOPBACK, () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

function probeLoopback(port) {
  return new Promise((resolve) => {
    const socket = net.connect({ host: TOR_LOOPBACK, port });
    const done = (ok) => {
      socket.destroy();
      resolve(ok);
    };
    socket.setTimeout(PROBE_TIMEOUT_MS, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

const sleep = (ms) => new Promise((resolve) => { setTimeout(resolve, ms); });

async function writePrivate(file, text) {
  await fs.writeFile(file, text, { mode: 0o600 });
}

export function createBundledTor({
  files, dataDir, port = null, pickPort = port === null ? freeLoopbackPort : async () => port, readSettings, bridges = {}, pastedBridges = createPastedBridges(),
  spawn = spawnChild, pid = process.pid, probe = probeLoopback, env = process.env,
  startTimeoutMs = START_TIMEOUT_MS, bootstrapTimeoutMs = BOOTSTRAP_TIMEOUT_MS, stopTimeoutMs = STOP_TIMEOUT_MS, probeEveryMs = PROBE_EVERY_MS,
  stallMs = TOR_STALL_MS, now = Date.now,
}) {
  const paths = torPaths(dataDir);
  let child = null;
  let listenPort = null;
  let exited = null;
  let fed = null;
  let starting = null;
  let forgetsState = false;
  let bootstrap = 0;
  let versionWarning = false;
  let lastProgress = 0;
  let problem = false;
  let override = null;
  let restarts = 0;
  let runBridge = null;
  let restarting = null;
  let stops = 0;
  let active = false;
  let ending = null;
  let exitListener = null;

  function readOutput(stream) {
    let rest = '';
    stream?.on('data', (chunk) => {
      const lines = (rest + String(chunk)).split('\n');
      rest = lines.pop().slice(-MAX_LINE_CHARS);
      for (const line of lines) {
        const percent = BOOTSTRAP_RE.exec(line);
        if (percent) {
          const reached = Math.min(100, Number(percent[1]));
          if (reached > bootstrap) {
            lastProgress = now();
            problem = false;
          }
          bootstrap = reached;
        }
        if (PROBLEM_RE.test(line)) problem = true;
        if (UPGRADE_RE.test(line)) versionWarning = true;
      }
    });
  }

  async function prepare({ restart = false } = {}) {
    const saved = await readSettings();
    const settings = override === null ? saved : { ...saved, bridge: override };
    const pasted = override === null ? pastedBridges.lines() : [];
    if (!restart) forgetsState = saved.keepState === false;
    if (!restart || pasted.length === 0) await clearTorSession(dataDir);
    await fs.rm(paths.torrc, { force: true });
    if (forgetsState && !restart) await fs.rm(paths.data, { recursive: true, force: true });
    const command = torCommand({
      files, dataDir, port: listenPort, pid, settings, bridges, pasted, env,
    });
    runBridge = pasted.length > 0 ? 'given' : settings.bridge;
    await fs.mkdir(paths.root, { recursive: true, mode: 0o700 });
    await fs.mkdir(pasted.length > 0 ? paths.session : paths.data, { recursive: true, mode: 0o700 });
    await writePrivate(paths.defaults, '');
    await writePrivate(paths.geoip, '');
    return command;
  }

  function launch(command) {
    const started = spawn(command.file, command.args, { env: command.env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    child = started;
    bootstrap = 0;
    versionWarning = false;
    lastProgress = now();
    problem = false;
    exited = new Promise((resolve) => {
      const gone = () => {
        const unexpected = child === started && ending !== started && starting === null && restarting === null;
        if (child === started) child = null;
        resolve();
        if (unexpected) exitListener?.();
      };
      started.once('exit', gone);
      started.once('error', gone);
    });
    fed = new Promise((resolve, reject) => {
      started.stdin.on('error', reject);
      started.stdin.end(command.stdin, (err) => (err ? reject(err) : resolve()));
    });
    readOutput(started.stdout);
  }

  async function clearAfterStop() {
    await clearTorSession(dataDir);
    if (forgetsState) await fs.rm(paths.data, { recursive: true, force: true });
  }

  async function untilListening() {
    const deadline = Date.now() + startTimeoutMs;
    while (child !== null) {
      if (await probe(listenPort)) return;
      if (Date.now() >= deadline) throw new Error('tor did not open its SOCKS port in time');
      await sleep(probeEveryMs);
    }
    throw new Error('tor exited before it opened its SOCKS port');
  }

  async function untilBootstrapped() {
    const deadline = Date.now() + bootstrapTimeoutMs;
    while (child !== null) {
      if (bootstrap >= 100 || Date.now() >= deadline) return;
      await sleep(probeEveryMs);
    }
    throw new Error('tor exited before it finished starting');
  }

  async function endChild() {
    const running = child;
    const gone = exited;
    if (!running) return;
    ending = running;
    running.kill('SIGTERM');
    let timer;
    const timedOut = await Promise.race([
      gone.then(() => false),
      new Promise((resolve) => { timer = setTimeout(() => resolve(true), stopTimeoutMs); }),
    ]);
    clearTimeout(timer);
    if (timedOut) {
      running.kill('SIGKILL');
      await gone;
    }
  }

  async function stop() {
    stops += 1;
    active = false;
    await endChild();
    bootstrap = 0;
    override = null;
    restarts = 0;
    runBridge = null;
    await clearAfterStop();
  }

  async function untilReady() {
    await Promise.race([fed, exited]);
    await untilListening();
    await untilBootstrapped();
  }

  function start() {
    if (starting) return starting;
    if (restarting) return restarting;
    if (child) return Promise.resolve();
    starting = (async () => {
      try {
        override = null;
        restarts = 0;
        listenPort = await pickPort();
        const command = await prepare();
        active = true;
        launch(command);
        await untilReady();
      } catch (err) {
        await stop();
        throw err;
      } finally {
        starting = null;
      }
    })();
    return starting;
  }

  function restart({ bridge = 'same' } = {}) {
    if (!TOR_RETRY_BRIDGES.includes(bridge)) throw new TypeError(`bridge must be one of ${TOR_RETRY_BRIDGES.join(', ')}`);
    if (restarting) return restarting;
    restarting = (async () => {
      if (starting) await starting.catch(() => {});
      if (!active) throw new Error('tor is not running');
      const stopsBefore = stops;
      try {
        await endChild();
        if (bridge !== 'same') override = bridge;
        listenPort = await pickPort();
        const command = await prepare({ restart: true });
        if (stops !== stopsBefore) throw new Error('tor was stopped during the restart');
        restarts += 1;
        launch(command);
        await untilReady();
      } catch (err) {
        await stop();
        throw err;
      }
    })().finally(() => { restarting = null; });
    return restarting;
  }

  function status() {
    const running = child !== null;
    return {
      running,
      port: listenPort,
      bootstrap,
      versionWarning,
      stalled: running && bootstrap < 100 && (problem || now() - lastProgress >= stallMs),
      restarts,
      bridge: runBridge,
    };
  }

  return Object.freeze({
    start,
    stop,
    restart,
    status,
    onExit(listener) {
      exitListener = listener;
    },
  });
}
