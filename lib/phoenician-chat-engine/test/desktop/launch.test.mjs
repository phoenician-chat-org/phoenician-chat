import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { register } from 'node:module';
import { MODES } from './helpers.mjs';
import { installFakeElectron } from '../fixtures/desktop/electron.mjs';

const FAKE_ELECTRON = new URL('../fixtures/desktop/electron.mjs', import.meta.url).href;
register(`data:text/javascript,${encodeURIComponent(
  `export function resolve(specifier, context, next) {
    return specifier === 'electron' ? { url: ${JSON.stringify(FAKE_ELECTRON)}, shortCircuit: true } : next(specifier, context);
  }`,
)}`);
const { launchDesktop } = await import('../../desktop/launch.js');

const ORIGIN = 'app://launch-test';

function brandWith(patch = {}) {
  const tox = MODES['tox-like']();
  return {
    drivers: [{ id: 'tox', create: () => tox.driver }],
    carrier: 'Tox',
    bridgeName: 'launchTest',
    productName: 'Launch Test',
    origin: ORIGIN,
    assets: { '/index.html': 'index.html' },
    ...patch,
  };
}

async function launched(t, patch, given = {}) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'launch-test-'));
  await fs.writeFile(path.join(dir, 'index.html'), '<!doctype html><title>launch test</title>');
  const argv = process.argv;
  const runAsNode = process.env.ELECTRON_RUN_AS_NODE;
  delete process.env.ELECTRON_RUN_AS_NODE;
  process.argv = [argv[0], 'main.js', '--data-dir', path.join(dir, 'data'), '--idle-lock', '0'];
  const electron = installFakeElectron({ appPath: dir, ...given });
  t.after(async () => {
    process.argv = argv;
    if (runAsNode !== undefined) process.env.ELECTRON_RUN_AS_NODE = runAsNode;
    electron.app.emit('before-quit', { preventDefault() {} });
    await electron.quit;
    await fs.rm(dir, { recursive: true, force: true });
  });
  launchDesktop(brandWith({ root: dir, ...patch }));
  const window = await electron.windowLoaded;
  return { electron, window, dir };
}

function proxyOf(rule) {
  const url = new URL(rule);
  return { scheme: url.protocol, host: url.hostname, port: Number(url.port) };
}

function chromiumPatternMatches(pattern, url) {
  const [scheme, rest] = pattern.split('://');
  const target = new URL(url);
  const schemes = scheme === '*' ? ['http', 'https'] : [scheme];
  if (!schemes.includes(target.protocol.slice(0, -1))) return false;
  const [host, ...pathParts] = rest.split('/');
  const hostMatches = host === '*' || target.hostname === host || (host.startsWith('*.') && target.hostname.endsWith(host.slice(1)));
  const pathPattern = `/${pathParts.join('/')}`.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return hostMatches && new RegExp(`^${pathPattern}$`).test(target.pathname + target.search);
}

function verdictFor(ses, url) {
  for (const { filter, listener } of ses.requestFilters) {
    if (!filter.urls.some((pattern) => chromiumPatternMatches(pattern, url))) continue;
    let verdict = null;
    listener({ url }, (response) => {
      verdict = response;
    });
    return verdict;
  }
  return null;
}

function refusesConnections({ host, port }) {
  return new Promise((resolve) => {
    const socket = net.connect({ host, port, timeout: 5_000 });
    socket.once('timeout', () => {
      socket.destroy();
      resolve(true);
    });
    socket.once('connect', () => {
      socket.destroy();
      resolve(false);
    });
    socket.once('error', () => resolve(true));
  });
}

test('before Electron is ready, Chromium is told to proxy everything to a closed loopback port and to resolve every name to it', async (t) => {
  const { electron } = await launched(t);
  const switches = electron.switchesAtReady;

  const proxy = proxyOf(switches.get('proxy-server'));
  assert.equal(proxy.scheme, 'socks5:');
  assert.ok(net.isIP(proxy.host) && proxy.host.startsWith('127.'), proxy.host);
  assert.ok(await refusesConnections(proxy), 'nothing listens on the proxy address');
  assert.equal(switches.get('proxy-bypass-list'), '<-loopback>');
  assert.equal(switches.get('host-resolver-rules'), `MAP * ${proxy.host}:${proxy.port}`);
  assert.equal(switches.get('force-webrtc-ip-handling-policy'), 'disable_non_proxied_udp');
  assert.ok(!switches.has('no-proxy-server'));
  assert.deepEqual([...electron.switches], [...switches], 'no switch is appended after ready');
});

test('the window loads only after its session proxies everything, loopback included, to the closed address', async (t) => {
  const { electron, window } = await launched(t);
  assert.equal(window.session, electron.defaultSession);
  assert.equal(window.url, `${ORIGIN}/index.html`);
  assert.deepEqual(electron.order, ['ready', 'proxy:default', 'window']);
  assert.deepEqual(electron.defaultSession.proxies, [{
    mode: 'fixed_servers',
    proxyRules: electron.switches.get('proxy-server'),
    proxyBypassRules: '<-loopback>',
  }]);
});

test('the request filter cancels http, https, ws and wss, and the app\'s own page is still served', async (t) => {
  const { electron } = await launched(t);
  const ses = electron.defaultSession;
  for (const url of ['http://example.org/', 'https://example.org/a?b=1', 'ws://example.org/socket', 'wss://example.org/socket', 'ws://127.0.0.1:9050/', 'wss://localhost/']) {
    assert.deepEqual(verdictFor(ses, url), { cancel: true }, url);
  }
  assert.equal(verdictFor(ses, `${ORIGIN}/index.html`), null);

  const response = await ses.schemes.get('app')(new Request(`${ORIGIN}/index.html`));
  assert.equal(response.status, 200);
  assert.match(await response.text(), /launch test/);
});

test('every web contents is held to proxied WebRTC and cannot navigate or open a window', async (t) => {
  const { electron } = await launched(t);
  const calls = [];
  const contents = {
    setWebRTCIPHandlingPolicy: (policy) => calls.push(['webrtc', policy]),
    on: (name) => calls.push(['on', name]),
    setWindowOpenHandler: () => calls.push(['open-handler']),
  };
  electron.app.emit('web-contents-created', {}, contents);
  assert.deepEqual(calls.filter(([call]) => call === 'webrtc'), [['webrtc', 'disable_non_proxied_udp']]);
  assert.ok(calls.some(([call, name]) => call === 'on' && name === 'will-navigate'));
  assert.ok(calls.some(([call]) => call === 'open-handler'));
});

test('a vault brand closes both its partition session and the default session', async (t) => {
  const { electron, window } = await launched(t, { vaultMode: true });
  const [partition] = electron.partitions;
  assert.equal(window.session, partition);
  assert.deepEqual(electron.order, ['ready', 'proxy:default', `proxy:${partition.name}`, 'window']);
  assert.deepEqual(partition.proxies, electron.defaultSession.proxies);
  assert.equal(partition.proxies[0].proxyRules, electron.switches.get('proxy-server'));
  assert.deepEqual(verdictFor(partition, 'wss://example.org/socket'), { cancel: true });
});

test('proxy switches given on the command line are dropped', async (t) => {
  const given = { 'no-proxy-server': '', 'proxy-pac-url': 'http://example.org/pac', 'proxy-auto-detect': '', 'proxy-server': 'http://example.org:8080' };
  const { electron } = await launched(t, {}, { givenSwitches: given });
  const proxySwitches = [...electron.switchesAtReady.keys()].filter((name) => name.includes('proxy')).sort();
  assert.deepEqual(proxySwitches, ['proxy-bypass-list', 'proxy-server']);
  assert.equal(electron.switchesAtReady.get('proxy-server'), 'socks5://127.0.0.1:9');
});

test('a session whose proxy can\'t be set ends the start before a window is made', async (t) => {
  t.mock.method(console, 'error', () => {});
  await assert.rejects(launched(t, {}, { proxyFails: true }), /exited with 1/);
});
