import test from 'node:test';
import assert from 'node:assert/strict';
import { fetchCapped } from '../../src/updates/fetch.js';
import { loopbackConnector, startHttpsServer, startSocksServer, UPDATE_HOST } from './helpers.mjs';

const BODY = Buffer.from('{"v":1}');
const DIRECT = Object.freeze({ mode: 'direct' });

async function updateServer(t, seen = []) {
  return startHttpsServer(t, (request, response) => {
    seen.push({ url: request.url, host: request.headers.host, headers: Object.keys(request.headers).sort() });
    if (request.url === '/latest.json') return response.writeHead(200, { 'Content-Length': BODY.length }).end(BODY);
    if (request.url === '/moved') return response.writeHead(301, { Location: '/latest.json' }).end();
    if (request.url === '/large') return response.writeHead(200, { 'Content-Length': 64 }).end(Buffer.alloc(64));
    if (request.url === '/large-chunked') {
      response.writeHead(200);
      response.write(Buffer.alloc(32));
      return response.end(Buffer.alloc(32));
    }
    if (request.url === '/stall') return response.writeHead(200);
    if (request.url === '/stall-midway') {
      response.writeHead(200, { 'Content-Length': 32 });
      return response.write(Buffer.alloc(8));
    }
    response.writeHead(404).end('nope');
  });
}

const options = (server, connect, extra = {}) => ({ route: DIRECT, maxBytes: 32, timeoutMs: 5000, connect, ca: server.ca, ...extra });

test('fetchCapped returns the body of a 200 over a verified TLS connection', async (t) => {
  const seen = [];
  const server = await updateServer(t, seen);
  const { connect, calls } = loopbackConnector(server.port);
  const body = await fetchCapped(`https://${UPDATE_HOST}:${server.port}/latest.json`, options(server, connect));
  assert.deepEqual(body, BODY);
  assert.deepEqual(calls, [`${UPDATE_HOST}:${server.port}`]);
  assert.deepEqual(seen, [{ url: '/latest.json', host: `${UPDATE_HOST}:${server.port}`, headers: ['accept', 'accept-encoding', 'connection', 'host'] }]);
});

test('fetchCapped returns null for a redirect, a 404 and a body over maxBytes', async (t) => {
  const server = await updateServer(t);
  const { connect } = loopbackConnector(server.port);
  for (const path of ['/moved', '/missing', '/large', '/large-chunked']) {
    assert.equal(await fetchCapped(`https://${UPDATE_HOST}:${server.port}${path}`, options(server, connect)), null, path);
  }
});

test('fetchCapped returns null when the response stalls past timeoutMs', async (t) => {
  const server = await updateServer(t);
  const { connect } = loopbackConnector(server.port);
  assert.equal(await fetchCapped(`https://${UPDATE_HOST}:${server.port}/stall`, options(server, connect, { timeoutMs: 200 })), null);
});

test('fetchCapped gives up on a body that stops arriving for idleMs, long before timeoutMs, and reports progress', async (t) => {
  const server = await updateServer(t);
  const { connect } = loopbackConnector(server.port);
  const progress = [];
  const started = Date.now();
  const body = await fetchCapped(`https://${UPDATE_HOST}:${server.port}/stall-midway`, options(server, connect, {
    timeoutMs: 60_000, idleMs: 300, onProgress: (received, total) => progress.push([received, total]),
  }));
  assert.equal(body, null);
  assert.ok(Date.now() - started < 5000, 'the idle limit, not the 60 s deadline, ended it');
  assert.deepEqual(progress, [[8, 32]]);
  const whole = [];
  assert.deepEqual(await fetchCapped(`https://${UPDATE_HOST}:${server.port}/latest.json`, options(server, connect, { idleMs: 300, onProgress: (r, n) => whole.push([r, n]) })), BODY);
  assert.deepEqual(whole.at(-1), [BODY.length, BODY.length]);
});

test('fetchCapped returns null for a certificate it does not trust', async (t) => {
  const server = await updateServer(t);
  const { connect } = loopbackConnector(server.port);
  assert.equal(await fetchCapped(`https://${UPDATE_HOST}:${server.port}/latest.json`, options(server, connect, { ca: undefined })), null);
  assert.equal(await fetchCapped(`https://other.test:${server.port}/latest.json`, options(server, connect)), null);
});

test('fetchCapped refuses anything but https without dialling', async () => {
  const calls = [];
  const connect = (host, port) => { calls.push(`${host}:${port}`); throw new Error('dialled'); };
  for (const url of ['http://updates.test/latest.json', 'https://user:pass@updates.test/latest.json', 'ftp://updates.test/x', 'not a url']) {
    assert.equal(await fetchCapped(url, { route: DIRECT, maxBytes: 32, timeoutMs: 1000, connect }), null, url);
  }
  assert.equal(await fetchCapped('https://updates.test/x', { route: { mode: 'other' }, maxBytes: 32, timeoutMs: 1000, connect }), null);
  assert.deepEqual(calls, []);
});

test('in Tor mode fetchCapped dials only the proxy, which receives the host name', async (t) => {
  const server = await updateServer(t);
  const socks = await startSocksServer(t, { forwardPort: server.port });
  const calls = [];
  const proxyOnly = (host, port) => {
    calls.push(`${host}:${port}`);
    if (`${host}:${port}` !== socks.proxy) throw new Error(`direct connect to ${host}:${port}`);
    return loopbackConnector(socks.port).connect(host, port);
  };
  const body = await fetchCapped(`https://${UPDATE_HOST}/latest.json`, options(server, proxyOnly, { route: { mode: 'tor', proxy: socks.proxy } }));
  assert.deepEqual(body, BODY);
  assert.deepEqual(calls, [socks.proxy]);
  assert.deepEqual(socks.requests.map((r) => r.request), [{ version: 5, command: 1, atyp: 3, host: UPDATE_HOST, port: 443 }]);
});

test('in Tor mode with no proxy fetchCapped makes no connection', async () => {
  const calls = [];
  const connect = (host, port) => { calls.push(`${host}:${port}`); throw new Error('dialled'); };
  assert.equal(await fetchCapped(`https://${UPDATE_HOST}/latest.json`, { route: { mode: 'tor', proxy: null }, maxBytes: 32, timeoutMs: 1000, connect }), null);
  assert.deepEqual(calls, []);
});

test('in Tor mode a refused CONNECT gives null', async (t) => {
  const socks = await startSocksServer(t, { reply: 4 });
  const { connect } = loopbackConnector(socks.port);
  assert.equal(await fetchCapped(`https://${UPDATE_HOST}/latest.json`, { route: { mode: 'tor', proxy: socks.proxy }, maxBytes: 32, timeoutMs: 5000, connect }), null);
});

test('fetchCapped returns null once its signal aborts, and dials nothing for one already aborted', async (t) => {
  const server = await updateServer(t);
  const { connect, calls } = loopbackConnector(server.port);
  const controller = new AbortController();
  const stalled = fetchCapped(`https://${UPDATE_HOST}:${server.port}/stall`, options(server, connect, { signal: controller.signal, timeoutMs: 60_000 }));
  setImmediate(() => controller.abort());
  assert.equal(await stalled, null);
  const before = calls.length;
  assert.equal(await fetchCapped(`https://${UPDATE_HOST}:${server.port}/latest.json`, options(server, connect, { signal: controller.signal })), null);
  assert.equal(calls.length, before);
});
