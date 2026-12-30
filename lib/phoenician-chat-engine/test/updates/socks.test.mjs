import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { parseProxy, socksConnect } from '../../src/updates/socks.js';
import { startSocksServer, UPDATE_HOST } from './helpers.mjs';

test('socksConnect sends a CONNECT with the host name (ATYP 3) and no authentication', async (t) => {
  const echo = net.createServer((socket) => socket.pipe(socket));
  await new Promise((resolve) => echo.listen(0, '127.0.0.1', resolve));
  t.after(() => echo.close());
  const socks = await startSocksServer(t, { forwardPort: echo.address().port });
  const socket = await socksConnect({ proxy: socks.proxy, host: UPDATE_HOST, port: 443, timeoutMs: 5000 });
  t.after(() => socket.destroy());
  assert.deepEqual(socks.requests, [{ greeting: [5, 1, 0], request: { version: 5, command: 1, atyp: 3, host: UPDATE_HOST, port: 443 } }]);
  socket.resume();
  const echoed = new Promise((resolve) => socket.once('data', resolve));
  socket.write('ping');
  assert.equal((await echoed).toString(), 'ping');
});

test('socksConnect dials only the proxy address', async (t) => {
  const socks = await startSocksServer(t, { reply: 5 });
  const calls = [];
  const connect = (host, port) => {
    calls.push(`${host}:${port}`);
    return net.connect({ host, port });
  };
  await assert.rejects(socksConnect({ proxy: socks.proxy, host: UPDATE_HOST, port: 443, timeoutMs: 5000, connect }), /refused/);
  assert.deepEqual(calls, [socks.proxy]);
  assert.equal(socks.requests[0].request.host, UPDATE_HOST);
});

test('socksConnect gives up after timeoutMs when the proxy says nothing', async (t) => {
  const silent = net.createServer(() => {});
  await new Promise((resolve) => silent.listen(0, '127.0.0.1', resolve));
  t.after(() => { silent.close(); });
  const sockets = [];
  const connect = (host, port) => { const socket = net.connect({ host, port }); sockets.push(socket); return socket; };
  await assert.rejects(socksConnect({ proxy: `127.0.0.1:${silent.address().port}`, host: UPDATE_HOST, port: 443, timeoutMs: 50, connect }), /timed out/);
  assert.equal(sockets[0].destroyed, true);
});

test('parseProxy takes an IP address and a port, never a name to resolve', () => {
  assert.deepEqual(parseProxy('127.0.0.1:9050'), { host: '127.0.0.1', port: 9050 });
  assert.deepEqual(parseProxy('[::1]:9050'), { host: '::1', port: 9050 });
  for (const bad of ['localhost:9050', 'tor.example:9050', '127.0.0.1', '127.0.0.1:0', '127.0.0.1:70000', null]) {
    assert.throws(() => parseProxy(bad), TypeError, String(bad));
  }
});

test('socksConnect refuses a host name longer than SOCKS5 allows, without dialling', async () => {
  let dialled = false;
  const connect = () => { dialled = true; throw new Error('dialled'); };
  await assert.rejects(socksConnect({ proxy: '127.0.0.1:9050', host: 'a'.repeat(256), port: 443, timeoutMs: 1000, connect }), /host name/);
  assert.equal(dialled, false);
});
