import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  proxyOptions, networkMode, probeProxy, TOR_DEFAULT,
} from '../../src/tox/proxy.js';

test('proxyOptions: direct, Tor and a SOCKS5 proxy (TCP only)', () => {
  assert.deepEqual(proxyOptions(), {});
  assert.deepEqual(proxyOptions({ tor: true }), {
    udp: false, holePunching: false, proxyType: 'socks5', proxyHost: '127.0.0.1', proxyPort: 9050,
  });
  assert.equal(proxyOptions({ proxy: '[::1]:1080' }).proxyHost, '::1');
  assert.throws(() => proxyOptions({ proxy: 'nope' }), /IP:PORT/);
});

test('networkMode says what the front end connects through', () => {
  assert.deepEqual(networkMode(), { mode: 'direct', proxy: null });
  assert.deepEqual(networkMode({ tor: true }), { mode: 'tor', proxy: TOR_DEFAULT });
  assert.deepEqual(networkMode({ proxy: '10.0.0.1:1080' }), { mode: 'proxy', proxy: '10.0.0.1:1080' });
});

for (const [name, proxy] of [['empty', ''], ['whitespace', '  '], ['valueless flag', true]]) {
  test(`an ${name} --proxy is an error, never direct mode`, () => {
    assert.throws(() => proxyOptions({ proxy }), /--proxy is empty/);
    assert.throws(() => networkMode({ proxy }), /--proxy is empty/);
  });
}

test('--tor with --proxy is an error naming both flags', () => {
  for (const proxy of ['127.0.0.1:9150', '']) {
    assert.throws(() => proxyOptions({ tor: true, proxy }), /--tor and --proxy/);
    assert.throws(() => networkMode({ tor: true, proxy }), /--tor and --proxy/);
  }
});

test('--proxy rejects an invalid port', () => {
  for (const proxy of ['127.0.0.1:0', '127.0.0.1:65536', '127.0.0.1:', '127.0.0.1:abc']) {
    assert.throws(() => proxyOptions({ proxy }), /IP:PORT/, proxy);
  }
});

test('--proxy takes an IP, never a host name that would be looked up outside the proxy', () => {
  for (const proxy of ['example.org:1080', 'tor.local:9050', '[example.org]:1080']) {
    assert.throws(() => proxyOptions({ proxy }), /not a host name/, proxy);
    assert.throws(() => networkMode({ proxy }), /not a host name/, proxy);
  }
  assert.equal(proxyOptions({ proxy: 'localhost:9050' }).proxyHost, '127.0.0.1');
  assert.equal(proxyOptions({ proxy: 'LocalHost:9050' }).proxyHost, '127.0.0.1');
  assert.equal(proxyOptions({ proxy: '192.168.1.5:1080' }).proxyHost, '192.168.1.5');
  assert.equal(proxyOptions({ proxy: '[2001:db8::1]:1080' }).proxyHost, '2001:db8::1');
});

test('probeProxy: true when something listens, false when nothing does', async (t) => {
  const server = net.createServer((socket) => socket.destroy());
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => server.close());
  const { port } = server.address();
  assert.equal(await probeProxy(proxyOptions({ proxy: `127.0.0.1:${port}` })), true);

  const closed = net.createServer();
  await new Promise((resolve) => { closed.listen(0, '127.0.0.1', resolve); });
  const freePort = closed.address().port;
  await new Promise((resolve) => { closed.close(resolve); });
  assert.equal(await probeProxy(proxyOptions({ proxy: `127.0.0.1:${freePort}` })), false);

  assert.equal(await probeProxy(proxyOptions()), true, 'nothing to reach when direct');
});
