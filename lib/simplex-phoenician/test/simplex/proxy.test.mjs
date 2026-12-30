import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import {
  proxyOptions, networkMode, probeProxy, checkNetwork, socksAddress, TOR_DEFAULT,
} from '../../src/simplex/proxy.js';

test('proxyOptions: direct, Tor and a SOCKS5 proxy', () => {
  assert.deepEqual(proxyOptions(), {});
  assert.deepEqual(proxyOptions({ tor: true }), { proxyHost: '127.0.0.1', proxyPort: 9050 });
  assert.deepEqual(proxyOptions({ proxy: '[::1]:1080' }), { proxyHost: '::1', proxyPort: 1080 });
  assert.deepEqual(proxyOptions({ proxy: ' 10.0.0.1:1080 ' }), { proxyHost: '10.0.0.1', proxyPort: 1080 });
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

test('--proxy takes only what libsimplex parses faithfully: an IP literal and a real port', () => {
  for (const proxy of [
    '127.0.0.1:0', '127.0.0.1:65536', '10.1.2.3:70000', '127.0.0.1:', '127.0.0.1:abc', '127.0.0.1',
    'localhost:9050', 'proxy.example:1080', '::1:9050', '[127.0.0.1]:9050', '[::1]', '999.0.0.1:9050', ':9050',
  ]) {
    assert.throws(() => proxyOptions({ proxy }), /not a SOCKS5 address/, proxy);
    assert.throws(() => networkMode({ proxy }), /not a SOCKS5 address/, proxy);
  }
});

test('checkNetwork: nothing means direct; anything malformed throws', () => {
  assert.equal(checkNetwork(undefined), null);
  assert.equal(checkNetwork(null), null);
  assert.equal(checkNetwork({}), null);
  assert.deepEqual(checkNetwork({ proxyHost: '127.0.0.1', proxyPort: 9050 }), { proxyHost: '127.0.0.1', proxyPort: 9050 });
  for (const bad of [
    'socks5://127.0.0.1:9050', [], { proxyHost: '127.0.0.1' }, { proxyPort: 9050 },
    { proxyHost: '127.0.0.1', proxyPort: '9050' }, { proxyHost: 'localhost', proxyPort: 9050 },
    { proxyHost: '127.0.0.1', proxyPort: 0 }, { proxyHost: '127.0.0.1', proxyPort: 9050, udp: false },
    { proxyType: 'socks5', proxyHost: '127.0.0.1', proxyPort: 9050 },
  ]) {
    assert.throws(() => checkNetwork(bad), TypeError, JSON.stringify(bad));
  }
});

test('socksAddress brackets IPv6', () => {
  assert.equal(socksAddress({ proxyHost: '127.0.0.1', proxyPort: 9050 }), '127.0.0.1:9050');
  assert.equal(socksAddress({ proxyHost: '::1', proxyPort: 9050 }), '[::1]:9050');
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
