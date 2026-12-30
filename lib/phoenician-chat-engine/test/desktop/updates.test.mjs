import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  appVersionOf, desktopUpdatesOf, handleUpdateInstall, packagedCandidate, packagedInstall, readAppPackage,
} from '../../desktop/updates.js';
import { createDesktopHost } from '../fast-kdf.mjs';
import { toxLikeDriver } from '../helpers.mjs';
import { POINTERS, RELEASE_KEYS, throwawayMinisignKey } from '../updates/release-server.mjs';

const ORIGIN = 'app://phoenician';
const READY = Object.freeze({
  path: '/data/update/Phoenician-0.5.0-x86_64.AppImage', sha256: 'a'.repeat(64), size: 10, versionCode: null,
});
const key = throwawayMinisignKey();
const BRAND_UPDATES = Object.freeze({
  release: POINTERS.release, rc: POINTERS.rc, publicKey: key.publicText, releaseKeys: RELEASE_KEYS,
});

function hostWith(ready) {
  return {
    channels: ['updates:read'],
    handlers: { 'updates:read': async () => ({ ok: true, value: { ready } }) },
  };
}

function install(overrides = {}) {
  const relaunched = [];
  const swaps = [];
  const outcome = handleUpdateInstall(overrides.senderUrl ?? `${ORIGIN}/index.html`, {
    origin: ORIGIN,
    host: hostWith(READY),
    appImage: '/opt/Phoenician.AppImage',
    downloadsDir: '/home/someone/Downloads',
    relaunch: () => relaunched.push(true),
    swap: async (args) => {
      swaps.push(args);
      return { replaced: true };
    },
    ...overrides,
  });
  return { outcome, relaunched, swaps };
}

const tick = () => new Promise((resolve) => { setTimeout(resolve, 5); });

test('the app version comes from the app\'s package.json, not the Electron runtime, in a packaged and a dev layout', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'app-version-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'desktop'));
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({ version: '0.5.0' }));
  const read = (appPath) => readAppPackage(appPath, fs.readFile);
  assert.equal(appVersionOf(await read(path.join(root, 'desktop')), '44.11.5'), '0.5.0', 'electron desktop/main.js: the app path has no package.json');
  assert.equal(appVersionOf(await read(root), '44.11.5'), '0.5.0', 'packaged: the app path holds it');
  for (const pkg of [null, {}, { version: 'next' }, { version: '1.2' }]) assert.equal(appVersionOf(pkg, '9.9.9'), '9.9.9', JSON.stringify(pkg));
});

test('packagedCandidate reads phoenicianCandidate as a number or digits, 0 to 99, and 0 otherwise', () => {
  for (const [pkg, expected] of [
    [{ phoenicianCandidate: 3 }, 3], [{ phoenicianCandidate: '12' }, 12], [{ phoenicianCandidate: 0 }, 0],
    [{}, 0], [null, 0], [{ phoenicianCandidate: 100 }, 0], [{ phoenicianCandidate: '-1' }, 0], [{ phoenicianCandidate: '03' }, 0], [{ phoenicianCandidate: 2.5 }, 0],
  ]) assert.equal(packagedCandidate(pkg), expected, JSON.stringify(pkg));
});

test('desktopUpdatesOf gives null without brand.updates, and a Linux config the host accepts with it', () => {
  assert.equal(desktopUpdatesOf({}, { appVersion: '0.4.1' }), null);
  const updates = desktopUpdatesOf({ updates: BRAND_UPDATES }, { appVersion: '0.4.1', candidate: 3, appImage: '' });
  assert.deepEqual(updates, {
    ...BRAND_UPDATES, platform: 'linux', appVersion: '0.4.1', candidate: 3, appImage: null,
  });
  const host = createDesktopHost({
    dataDir: '/nonexistent', drivers: [toxLikeDriver()], send: () => {}, updates,
  });
  assert.ok(host.channels.includes('updates:read'));
});

test('packagedInstall gives apt for phoenicianInstall apt, and null for anything else', () => {
  assert.equal(packagedInstall({ phoenicianInstall: 'apt' }), 'apt');
  for (const pkg of [
    { phoenicianInstall: 'appimage' }, { phoenicianInstall: 'APT' }, { phoenicianInstall: ['apt'] }, { phoenicianInstall: true }, {}, null, undefined,
  ]) assert.equal(packagedInstall(pkg), null, JSON.stringify(pkg));
});

test('desktopUpdatesOf gives null for an apt install, and the host then has no update channel', () => {
  const brand = { updates: BRAND_UPDATES };
  const options = { appVersion: '0.4.1', candidate: 3, appImage: '/opt/Phoenician.AppImage' };
  const unmanaged = { ...BRAND_UPDATES, platform: 'linux', ...options };
  assert.deepEqual(desktopUpdatesOf(brand, options), unmanaged);
  assert.deepEqual(desktopUpdatesOf(brand, { ...options, install: null }), unmanaged);

  const updates = desktopUpdatesOf(brand, { ...options, install: 'apt' });
  assert.equal(updates, null);
  const host = createDesktopHost({
    dataDir: '/nonexistent', drivers: [toxLikeDriver()], send: () => {}, updates,
  });
  assert.deepEqual(host.channels.filter((channel) => channel.startsWith('updates:')), []);
});

test('app:state carries the app version only when the host was given one', async () => {
  const stateOf = async (options) => {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'app-version-'));
    const host = createDesktopHost({
      dataDir, drivers: [toxLikeDriver()], send: () => {}, ...options,
    });
    const answer = await host.handlers['app:state']();
    await host.close();
    await fs.rm(dataDir, { recursive: true, force: true });
    return answer.value;
  };
  const without = await stateOf({});
  assert.equal('appVersion' in without, false);
  assert.deepEqual(await stateOf({ appVersion: '1.2.3' }), { ...without, appVersion: '1.2.3' });
});

test('an install swaps the ready file over the AppImage, then relaunches', async () => {
  const { outcome, relaunched, swaps } = install();
  assert.deepEqual(await outcome, { ok: true, value: { replaced: true } });
  assert.deepEqual(swaps, [{
    appImage: '/opt/Phoenician.AppImage', file: READY.path, sha256: READY.sha256, downloadsDir: '/home/someone/Downloads',
  }]);
  await tick();
  assert.deepEqual(relaunched, [true]);
});

test('afterSwap runs after the file replaced the AppImage and before the relaunch, and its failure does not stop the relaunch', async () => {
  const order = [];
  const { outcome, relaunched } = install({ afterSwap: async () => { order.push('afterSwap'); }, relaunch: () => order.push('relaunch') });
  assert.deepEqual(await outcome, { ok: true, value: { replaced: true } });
  await tick();
  assert.deepEqual(order, ['afterSwap', 'relaunch']);
  assert.deepEqual(relaunched, []);

  const failing = install({ afterSwap: async () => { throw new Error('EACCES'); } });
  assert.equal((await failing.outcome).ok, true);
  await tick();
  assert.deepEqual(failing.relaunched, [true]);
});

test('afterSwap does not run for a file saved to Downloads, a refused call or a failed swap', async () => {
  for (const overrides of [
    { swap: async () => ({ saved: '/home/someone/Downloads/P.AppImage' }) },
    { swap: async () => { throw new Error('EACCES'); } },
    { senderUrl: 'https://example.com/' },
    { host: hostWith(null) },
  ]) {
    const ran = [];
    const { outcome } = install({ ...overrides, afterSwap: async () => { ran.push(true); } });
    await outcome;
    await tick();
    assert.deepEqual(ran, [], JSON.stringify(Object.keys(overrides)));
  }
});

test('a file saved to Downloads is reported and the app does not relaunch', async () => {
  const saved = '/home/someone/Downloads/Phoenician-0.5.0-x86_64.AppImage';
  const { outcome, relaunched } = install({ swap: async () => ({ saved }) });
  assert.deepEqual(await outcome, { ok: true, value: { saved } });
  await tick();
  assert.deepEqual(relaunched, []);
});

test('another page, no ready download, no AppImage or a failed swap installs nothing', async () => {
  for (const overrides of [
    { senderUrl: 'https://example.com/' },
    { senderUrl: `${ORIGIN}.evil/index.html` },
    { host: hostWith(null) },
    { host: { channels: [], handlers: {} } },
    { appImage: null },
    { swap: async () => { throw new Error('EACCES'); } },
  ]) {
    const { outcome, relaunched } = install(overrides);
    const result = await outcome;
    assert.equal(result.ok, false, JSON.stringify(Object.keys(overrides)));
    assert.equal(typeof result.error, 'string');
    await tick();
    assert.deepEqual(relaunched, []);
  }
});
