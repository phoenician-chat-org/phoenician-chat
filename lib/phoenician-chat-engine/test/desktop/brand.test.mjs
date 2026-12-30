import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { checkBrand, brandNetwork, brandDrivers, windowIconOption } from '../../desktop/brand.js';
import { MIME, createAssetResolver } from '../../desktop/assets.js';
import { MODES } from './helpers.mjs';
import { POINTERS, RELEASE_KEYS, throwawayMinisignKey } from '../updates/release-server.mjs';

function brandWith(patch = {}) {
  const tox = MODES['tox-like']();
  return {
    drivers: [{ id: 'tox', create: () => tox.driver }],
    carrier: 'Tox',
    bridgeName: 'toxPhoenician',
    ...patch,
  };
}

test('a brand lists its drivers as { id, create }, a carrier and a bridge name', () => {
  assert.ok(checkBrand(brandWith()));
  for (const bad of [
    { drivers: [] },
    { drivers: [{ id: 'tox' }] },
    { drivers: [{ id: 'Tox!', create: () => {} }] },
    { drivers: [{ id: 'tox', create: () => {} }, { id: 'tox', create: () => {} }] },
    { carrier: undefined },
    { bridgeName: 'window.top' },
    { bridgeName: undefined },
    { network: 'tor' },
  ]) assert.throws(() => checkBrand(brandWith(bad)), TypeError, JSON.stringify(Object.keys(bad)));
  assert.throws(() => checkBrand(null), TypeError);
});

test('checkBrand refuses an unknown policy key or value and an unknown user setting', () => {
  assert.ok(checkBrand(brandWith({ policy: { offerTox: 'offer' }, userSettings: ['retentionDefault'] })));
  for (const bad of [{ policy: { readReceipts: true } }, { policy: { offerTox: 'yes' } }, { userSettings: ['lastSeen'] }]) {
    assert.throws(() => checkBrand(brandWith(bad)), TypeError, JSON.stringify(bad));
  }
});

test('brand.defaultDrivers is optional and holds a boolean for drivers the brand has', () => {
  assert.ok(checkBrand(brandWith({ defaultDrivers: { tox: false } })));
  assert.ok(checkBrand(brandWith({ defaultDrivers: {} })));
  for (const defaultDrivers of [null, [], { tox: 'on' }, { simplex: true }]) {
    assert.throws(() => checkBrand(brandWith({ defaultDrivers })), TypeError, JSON.stringify(defaultDrivers));
  }
});

test('brand.windowIcon is optional, an absolute .png path, and becomes the window icon', () => {
  const icon = path.join(os.tmpdir(), 'icon.png');
  assert.ok(checkBrand(brandWith({ windowIcon: icon })));
  assert.deepEqual(windowIconOption(brandWith({ windowIcon: icon })), { icon });
  assert.deepEqual(windowIconOption(brandWith()), {});
  for (const windowIcon of [null, '', 'desktop/icon.png', path.join(os.tmpdir(), 'icon.svg'), 1]) {
    assert.throws(() => checkBrand(brandWith({ windowIcon })), TypeError, JSON.stringify(windowIcon));
  }
});

test('brand.desktopId is optional: lower-case letters, digits and hyphens, starting with a letter, at most 64', () => {
  for (const desktopId of ['phoenician-chat', 'a', `a${'b'.repeat(63)}`]) assert.ok(checkBrand(brandWith({ desktopId })), desktopId);
  for (const desktopId of [null, '', 'Phoenician', '-chat', '1chat', 'phoenician.chat', 'a/b', 'a b', `a${'b'.repeat(64)}`, 7]) {
    assert.throws(() => checkBrand(brandWith({ desktopId })), TypeError, JSON.stringify(desktopId));
  }
});

test('brand.vaultMode is optional and a boolean', () => {
  assert.ok(checkBrand(brandWith({ vaultMode: true })));
  assert.ok(checkBrand(brandWith({ vaultMode: false })));
  for (const vaultMode of [null, 1, 'yes', {}]) {
    assert.throws(() => checkBrand(brandWith({ vaultMode })), TypeError, JSON.stringify(vaultMode));
  }
});

test('brand.updates is optional and exactly { release, rc, publicKey, releaseKeys }: two https pointer URLs for one app, a minisign key and the SLH-DSA key file', () => {
  const updates = {
    release: POINTERS.release, rc: POINTERS.rc, publicKey: throwawayMinisignKey().publicText, releaseKeys: RELEASE_KEYS,
  };
  assert.ok(checkBrand(brandWith({ updates })));
  for (const bad of [
    null, [], 'on', {},
    { release: updates.release, rc: updates.rc },
    { release: updates.release, rc: updates.rc, publicKey: updates.publicKey },
    { ...updates, platform: 'linux' },
    { ...updates, release: 'http://phoenician.chat/downloads/phoenician-chat-app/latest.json' },
    { ...updates, release: 'https://phoenician.chat/downloads/phoenician-chat-app/latest.txt' },
    { ...updates, rc: 'https://phoenician.chat/downloads/rc/other-app/latest.json' },
    { ...updates, rc: updates.release },
    { ...updates, publicKey: 'not a key' },
    { ...updates, publicKey: null },
    { ...updates, releaseKeys: null },
    { ...updates, releaseKeys: 'not a key file' },
  ]) assert.throws(() => checkBrand(brandWith({ updates: bad })), TypeError, JSON.stringify(bad));
});

test('brandDrivers hands each factory the launcher options and checks the id it gets back', () => {
  const seen = [];
  const tox = MODES['tox-like']();
  const brand = brandWith({ drivers: [{ id: 'tox', create: (options) => { seen.push(options); return tox.driver; } }] });
  const options = { dataDir: '/data', network: { tor: true, proxy: undefined } };
  assert.deepEqual(brandDrivers(brand, options), [tox.driver]);
  assert.deepEqual(seen, [options]);
  assert.throws(() => brandDrivers(brandWith({ drivers: [{ id: 'simplex', create: () => tox.driver }] }), options), /another id/);
});

test('a brand without a network function connects directly; one with it gets the flags', async () => {
  const direct = brandNetwork(brandWith(), { tor: true });
  assert.deepEqual(direct.status, { mode: 'direct', proxy: null });
  assert.equal(await direct.probe(), true);
  const given = [];
  const viaTor = brandNetwork(brandWith({
    network: (flags) => {
      given.push(flags);
      return { status: { mode: 'tor', proxy: '127.0.0.1:9050' }, probe: async () => false };
    },
  }), { tor: true, proxy: undefined });
  assert.deepEqual(given, [{ tor: true, proxy: undefined }]);
  assert.deepEqual(viaTor.status, { mode: 'tor', proxy: '127.0.0.1:9050' });
  assert.throws(() => brandNetwork(brandWith({ network: () => { throw new Error('--tor and --proxy cannot be used together. Pick one.'); } }), {}), /Pick one/);
});

test('a brand resolves only its own origin and its own listed files', () => {
  const root = path.join(os.tmpdir(), 'brand-root');
  const resolve = createAssetResolver({
    origin: 'app://other-brand',
    assets: { '/index.html': 'renderer/index.html', '/rat.svg': 'renderer/art/rat.svg', '/escape.js': '../outside.js' },
    root,
  });
  assert.equal(resolve('app://other-brand/'), path.join(root, 'renderer/index.html'));
  assert.equal(resolve('app://other-brand/rat.svg'), path.join(root, 'renderer/art/rat.svg'));
  for (const url of [
    'app://third-brand/index.html',
    'app://other-brand/app.js',
    'app://other-brand/escape.js',
    'app://other-brand/../package.json',
    'app://other-brand/%2e%2e/package.json',
    'app://other-brand/__proto__',
    'app://other-brand/constructor',
    'file:///etc/passwd',
    'not a url',
  ]) assert.equal(resolve(url), null, url);
  assert.equal(MIME['.svg'], 'image/svg+xml');
  assert.ok(Object.isFrozen(MIME));
});
