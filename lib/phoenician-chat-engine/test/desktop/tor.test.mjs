import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { bundledTorFor } from '../../desktop/tor.js';
import { torPaths } from '../../src/tor/bundled.js';
import { brandTor, checkBrand } from '../../desktop/brand.js';
import { DEFAULT_TOR_SETTINGS, writeTorSettings } from '../../src/session/torSettings.js';
import { tempDir } from '../helpers.mjs';

const FILES = Object.freeze({
  tor: '/opt/app/tor/tor', lyrebird: '/opt/app/tor/lyrebird', libDir: '/opt/app/tor', bridges: { obfs4: ['obfs4 192.0.2.1:443 AAAA'], snowflake: [] },
});
const baseBrand = (extra = {}) => ({
  drivers: [{ id: 'tox', create: () => ({ id: 'tox' }) }], carrier: 'the fake network', bridgeName: 'testPhoenician', ...extra,
});

function recorder() {
  const made = [];
  return { made, create: (options) => { made.push(options); return { start: async () => {}, stop: async () => {}, status: () => ({}) }; } };
}

test('a brand\'s tor hook must be a function, and its answer null or the four fields', () => {
  assert.ok(checkBrand(baseBrand({ tor: () => null })));
  assert.throws(() => checkBrand(baseBrand({ tor: FILES })), TypeError);
  assert.equal(brandTor(baseBrand()), null);
  assert.equal(brandTor(baseBrand({ tor: () => null })), null);
  assert.equal(brandTor(baseBrand({ tor: () => FILES })), FILES);
  for (const bad of [{ ...FILES, tor: '' }, { ...FILES, lyrebird: undefined }, { ...FILES, libDir: 7 }, { ...FILES, bridges: null }, { ...FILES, bridges: { obfs4: 'line' } }]) {
    assert.throws(() => brandTor(baseBrand({ tor: () => bad })), TypeError);
  }
  assert.ok(brandTor(baseBrand({ tor: () => ({ ...FILES, libDir: null }) })));
});

test('the hook is told the native library directory on Android and nothing elsewhere', async () => {
  const asked = [];
  const brand = baseBrand({ tor: (options) => { asked.push(options); return null; } });
  await bundledTorFor(brand, { dataDir: await tempDir() });
  await bundledTorFor(brand, { dataDir: await tempDir(), nativeLibDir: '/data/app/lib/arm64' });
  assert.deepEqual(asked, [{}, { nativeLibDir: '/data/app/lib/arm64' }]);
});

test('a brand without tor files gets no provider and is not available', async () => {
  const { made, create } = recorder();
  assert.deepEqual(await bundledTorFor(baseBrand(), { dataDir: await tempDir(), create }), { available: false, tor: null, flags: null, pastedBridges: null });
  assert.deepEqual(await bundledTorFor(baseBrand({ tor: () => null }), { dataDir: await tempDir(), create }), { available: false, tor: null, flags: null, pastedBridges: null });
  assert.deepEqual(made, []);
});

test('with the files and the default settings the drivers get a loopback proxy on the picked port, and the provider picks again at each start', async () => {
  const { made, create } = recorder();
  const dataDir = await tempDir();
  const pickPort = async () => 40123;
  const bundled = await bundledTorFor(baseBrand({ tor: () => FILES }), { dataDir, create, pickPort });
  assert.equal(bundled.available, true);
  assert.deepEqual(bundled.flags, { proxy: '127.0.0.1:40123' });
  assert.equal(made.length, 1);
  assert.equal(bundled.tor !== null, true);
  const { readSettings, pastedBridges, ...options } = made[0];
  assert.deepEqual(options, {
    files: { tor: FILES.tor, lyrebird: FILES.lyrebird, libDir: FILES.libDir }, dataDir, pickPort, bridges: FILES.bridges,
  });
  assert.deepEqual(await readSettings(), { ...DEFAULT_TOR_SETTINGS });
  assert.equal(pastedBridges, bundled.pastedBridges);
});

test('with a provider the launcher gets an empty holder that the provider reads', async () => {
  const { made, create } = recorder();
  const bundled = await bundledTorFor(baseBrand({ tor: () => FILES }), { dataDir: await tempDir(), create, pickPort: async () => 40123 });
  assert.deepEqual(bundled.pastedBridges.view(), { count: 0, kinds: [] });
  bundled.pastedBridges.set('webtunnel 192.0.2.41:443 url=https://bridge.example.invalid/path');
  assert.deepEqual(made[0].pastedBridges.view(), { count: 1, kinds: ['webtunnel'] });
});

test('a session directory left behind is gone after the launch decision, whichever provider', async () => {
  const brand = baseBrand({ tor: () => FILES });
  const cases = [
    ['bundled', {}],
    ['external', {}],
    ['--proxy', { proxyGiven: true }],
  ];
  for (const [what, options] of cases) {
    const dataDir = await tempDir();
    if (what === 'external') await writeTorSettings(dataDir, { ...DEFAULT_TOR_SETTINGS, provider: 'external' });
    const { session, data } = torPaths(dataDir);
    await fs.mkdir(session, { recursive: true });
    await fs.mkdir(data, { recursive: true });
    await fs.writeFile(path.join(session, 'state'), 'Guard in=bridges bridge_addr=192.0.2.41:443');
    await fs.writeFile(path.join(data, 'state'), 'Guard in=default');
    await bundledTorFor(brand, {
      dataDir, create: recorder().create, pickPort: async () => 40123, ...options,
    });
    assert.equal(await fs.access(session).then(() => true, () => false), false, what);
    assert.equal(await fs.readFile(path.join(data, 'state'), 'utf8'), 'Guard in=default', what);
  }
});

test('a brand without tor files leaves the data directory alone', async () => {
  const dataDir = await tempDir();
  const { session } = torPaths(dataDir);
  await fs.mkdir(session, { recursive: true });
  await bundledTorFor(baseBrand(), { dataDir });
  assert.equal(await fs.access(session).then(() => true, () => false), true);
});

test('--proxy or the external setting keeps the files unused: no provider, no port picked', async () => {
  const { made, create } = recorder();
  const pickPort = async () => { throw new Error('no port is needed'); };
  const brand = baseBrand({ tor: () => FILES });
  assert.deepEqual(await bundledTorFor(brand, {
    dataDir: await tempDir(), proxyGiven: true, create, pickPort,
  }), { available: true, tor: null, flags: null, pastedBridges: null });
  const dataDir = await tempDir();
  await writeTorSettings(dataDir, { ...DEFAULT_TOR_SETTINGS, provider: 'external' });
  assert.deepEqual(await bundledTorFor(brand, { dataDir, create, pickPort }), { available: true, tor: null, flags: null, pastedBridges: null });
  assert.deepEqual(made, []);
});

test('the settings are read from the file at each start, with a run\'s override on top', async () => {
  const { made, create } = recorder();
  const dataDir = await tempDir();
  await bundledTorFor(baseBrand({ tor: () => FILES }), {
    dataDir, create, pickPort: async () => 40123, override: { keepState: false },
  });
  assert.deepEqual(await made[0].readSettings(), { ...DEFAULT_TOR_SETTINGS, keepState: false });
  await writeTorSettings(dataDir, { ...DEFAULT_TOR_SETTINGS, bridge: 'obfs4' });
  assert.deepEqual(await made[0].readSettings(), { ...DEFAULT_TOR_SETTINGS, bridge: 'obfs4', keepState: false });
});
