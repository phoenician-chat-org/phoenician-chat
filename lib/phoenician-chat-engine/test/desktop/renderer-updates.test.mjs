import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from '../helpers.mjs';
import { resolvePolicy } from '../../src/policy/policy.js';
import { readUpdateSettings, writeUpdateSettings } from '../../src/session/updateSettings.js';
import { handleUpdateInstall } from '../../desktop/updates.js';
import {
  BUILDS, bridgedHost, buildDriver, byAction, runRenderer, settle,
} from './renderer-helpers.mjs';
import {
  fakeReleaseServer, manualTimers, releaseFiles, throwawayMinisignKey, updatesFor,
} from '../updates/release-server.mjs';

const BUILD = 'tox-like';
const PIN = 'pin-123456';
const ORIGIN = 'app://phoenician';
const ON = Object.freeze({ asked: true, on: true, testBuilds: false });
const NEW_APPIMAGE = Buffer.from('the new appimage bytes');
const key = throwawayMinisignKey();

async function updatesBuild(t, {
  settings = null, appImage = '/opt/Phoenician.AppImage', userSettings = [], platform = 'linux',
} = {}) {
  const net = BUILDS[BUILD].makeNet();
  const { brand } = BUILDS[BUILD];
  const driver = buildDriver(net, BUILD);
  const server = fakeReleaseServer();
  const timers = manualTimers();
  const dataDir = await tempDir();
  if (settings) await writeUpdateSettings(dataDir, settings);
  const h = await bridgedHost(t, net, driver, {
    bridgeName: brand.bridgeName,
    dataDir,
    policy: resolvePolicy({ drivers: [{ id: driver.id }], policy: {}, userSettings }),
    userSettings,
    updates: updatesFor(platform, key, {
      ...(platform === 'linux' ? { appImage } : {}), fetch: server.fetch, later: timers.later, random: () => 0.5,
    }),
  });
  server.serve(releaseFiles(key, { appImage: NEW_APPIMAGE }));
  return {
    ...h, net, brand, server, timers, dataDir,
  };
}

async function show(t, b, api = b.api) {
  const shown = await runRenderer(t, { brand: b.brand, driver: b.driver, api });
  await settle(b.net, b);
  return shown;
}

async function toggle(input, checked) {
  input.checked = checked;
  await input.dispatch('change');
}

const noticeText = (root) => root.querySelector('[data-note="update-text"]');

test('the lock screen has one Check for updates switch, off until turned on, and no question or test-builds switch', async (t) => {
  const b = await updatesBuild(t);
  const { root } = await show(t, b);
  assert.equal(byAction(root, 'update-checks').checked, false);
  for (const gone of ['update-yes', 'update-no', 'update-test-builds']) assert.equal(byAction(root, gone), null, gone);

  await toggle(byAction(root, 'update-checks'), true);
  await settle(b.net, b);
  assert.deepEqual(await readUpdateSettings(b.dataDir), ON);
  assert.equal(byAction(root, 'update-test-builds'), null);

  await toggle(byAction(root, 'update-checks'), false);
  await settle(b.net, b);
  assert.deepEqual(await readUpdateSettings(b.dataDir), { asked: true, on: false, testBuilds: false });
});

test('a device that had test builds on reads releases only after its next tap', async (t) => {
  const b = await updatesBuild(t, { settings: { ...ON, testBuilds: true } });
  const { root } = await show(t, b);
  await toggle(byAction(root, 'update-checks'), false);
  await settle(b.net, b);
  await toggle(byAction(root, 'update-checks'), true);
  await settle(b.net, b);
  assert.deepEqual(await readUpdateSettings(b.dataDir), ON);
});

test('the switch shows its saved state on onboarding and on unlock', async (t) => {
  for (const withProfile of [false, true]) {
    const b = await updatesBuild(t, { settings: ON });
    if (withProfile) {
      assert.equal((await b.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
      assert.equal((await b.api.lock()).ok, true);
    }
    const { root } = await show(t, b);
    assert.ok(root.querySelector(withProfile ? '[data-action="pin"]' : '[data-action="pin-confirm"]'));
    assert.equal(byAction(root, 'update-checks').checked, true);
  }
});

test('a build without updates shows no update switch', async (t) => {
  const net = BUILDS[BUILD].makeNet();
  const { brand } = BUILDS[BUILD];
  const h = await bridgedHost(t, net, buildDriver(net, BUILD), { bridgeName: brand.bridgeName });
  const { root } = await runRenderer(t, { brand, driver: h.driver, api: h.api });
  await settle(net, h);
  assert.equal(byAction(root, 'update-checks'), null);
});

test('a build without updates has no update lines or Check for updates button in About', async (t) => {
  const net = BUILDS[BUILD].makeNet();
  const { brand } = BUILDS[BUILD];
  const driver = buildDriver(net, BUILD);
  const userSettings = ['retentionDefault'];
  const h = await bridgedHost(t, net, driver, {
    bridgeName: brand.bridgeName, policy: resolvePolicy({ drivers: [{ id: driver.id }], policy: {}, userSettings }), userSettings,
  });
  assert.equal((await h.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  const { root, doc } = await runRenderer(t, { brand, driver: h.driver, api: h.api });
  await settle(net, h);
  const closed = [root.querySelector('button[data-action="settings"]').click()];
  await settle(net, h);
  const modalsBefore = doc.body.querySelectorAll('.modal').length;
  closed.push(doc.body.querySelector('.modal [data-action="about"]').click());
  await settle(net, h);
  assert.equal(doc.body.querySelectorAll('.modal').length, modalsBefore + 1, 'About is open');
  assert.equal(doc.body.querySelector('[data-note="update-about"]'), null);
  assert.equal(doc.body.querySelector('[data-action="update-check-now"]'), null);
  assert.equal(root.querySelector('.update-banner'), null);
  for (const backdrop of doc.body.querySelectorAll('.backdrop').reverse()) await backdrop.click();
  await Promise.all(closed);
});

test('an offer appears in the top bar as text, downloads on a tap, and Restart swaps the AppImage and relaunches', async (t) => {
  const dir = await tempDir();
  const appImage = path.join(dir, 'Phoenician.AppImage');
  await fs.writeFile(appImage, 'the old appimage', { mode: 0o755 });
  const b = await updatesBuild(t, { settings: ON, appImage });
  assert.equal((await b.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  const relaunched = [];
  const api = {
    ...b.api,
    installUpdate: () => handleUpdateInstall(`${ORIGIN}/index.html`, {
      origin: ORIGIN, host: b.host, appImage, downloadsDir: path.join(dir, 'Downloads'), relaunch: () => relaunched.push(appImage),
    }),
  };
  const { root } = await show(t, b, api);
  assert.equal(noticeText(root), null, 'no notice before a check');

  await b.timers.fire();
  await settle(b.net, b);
  const text = noticeText(root);
  assert.ok(text, 'the update event shows the notice');
  assert.equal(text.children.length, 1);
  assert.equal(text.children[0].nodeType, 3, 'the notice is a text node');
  assert.ok(text.children[0].data.includes('0.5.0'));
  assert.ok(root.querySelector('[data-note="update"]').textContent.includes('2026'), 'the pointer\'s published date is shown');
  assert.equal(byAction(root, 'update-restart'), null);

  await byAction(root, 'update-download').click();
  await settle(b.net, b);
  assert.equal(byAction(root, 'update-download'), null);
  await byAction(root, 'update-restart').click();
  await settle(b.net, b);
  await new Promise((resolve) => { setTimeout(resolve, 20); });
  assert.deepEqual(await fs.readFile(appImage), NEW_APPIMAGE);
  assert.deepEqual(relaunched, [appImage]);
});

test('a swap that can only save the file names where it went, and the app is not restarted', async (t) => {
  const b = await updatesBuild(t, { settings: ON });
  assert.equal((await b.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  const saved = '/home/someone/Downloads/Phoenician-0.5.0-x86_64.AppImage';
  const relaunched = [];
  const api = {
    ...b.api,
    installUpdate: () => handleUpdateInstall(`${ORIGIN}/index.html`, {
      origin: ORIGIN, host: b.host, appImage: '/opt/Phoenician.AppImage', downloadsDir: '/home/someone/Downloads', relaunch: () => relaunched.push(1), swap: async () => ({ saved }),
    }),
  };
  const { root } = await show(t, b, api);
  await b.timers.fire();
  await settle(b.net, b);
  await byAction(root, 'update-download').click();
  await settle(b.net, b);
  await byAction(root, 'update-restart').click();
  await settle(b.net, b);
  assert.ok(noticeText(root).textContent.includes(saved));
  assert.equal(byAction(root, 'update-restart'), null);
  assert.deepEqual(relaunched, []);
});

test('without an AppImage the notice offers no download', async (t) => {
  const b = await updatesBuild(t, { settings: ON, appImage: null });
  assert.equal((await b.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  const { root } = await show(t, b);
  await b.timers.fire();
  await settle(b.net, b);
  assert.ok(noticeText(root));
  assert.equal(byAction(root, 'update-download'), null);
  assert.ok(root.querySelector('[data-note="update"]').textContent.includes('https://phoenician.chat'));
});

test('About shows the newest version seen once a check has run, and says when none has', async (t) => {
  const b = await updatesBuild(t, { settings: ON, userSettings: ['retentionDefault'] });
  assert.equal((await b.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  const { root, doc } = await show(t, b);
  const aboutLine = async () => {
    const closed = [root.querySelector('button[data-action="settings"]').click()];
    await settle(b.net, b);
    closed.push(doc.body.querySelector('.modal [data-action="about"]').click());
    await settle(b.net, b);
    const line = doc.body.querySelectorAll('.modal [data-note="update-newest-seen"]').at(-1)?.textContent;
    for (const backdrop of doc.body.querySelectorAll('.backdrop').reverse()) await backdrop.click();
    await Promise.all(closed);
    await settle(b.net, b);
    return line;
  };
  const before = await aboutLine();
  assert.ok(before);
  await b.timers.fire();
  await settle(b.net, b);
  const after = await aboutLine();
  assert.match(after, /Newest version seen: \d+\.\d+\.\d+$/);
  assert.notEqual(after, before);
});

test('About shows the current version above the newest seen, and its Check for updates button checks now, even with checks off', async (t) => {
  const b = await updatesBuild(t, { settings: { asked: true, on: false, testBuilds: false }, userSettings: ['retentionDefault'] });
  assert.equal((await b.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  const { root, doc } = await show(t, b);
  const closed = [root.querySelector('button[data-action="settings"]').click()];
  await settle(b.net, b);
  closed.push(doc.body.querySelector('.modal [data-action="about"]').click());
  await settle(b.net, b);
  const about = doc.body.querySelectorAll('.modal [data-note="update-about"]').at(-1);
  const [current, seen] = about.children;
  assert.equal(current.getAttribute('data-note'), 'update-current');
  assert.equal(seen.getAttribute('data-note'), 'update-newest-seen');
  await doc.body.querySelectorAll('.modal [data-action="update-check-now"]').at(-1).click();
  await settle(b.net, b);
  await Promise.all(closed);
  assert.equal(doc.body.querySelectorAll('.modal').length, 0, 'finding a newer version closes About and Settings');
  const banner = root.querySelector('.update-banner');
  assert.ok(banner, 'the banner shows the offer');
  assert.ok(root.children.indexOf(banner) < root.children.indexOf(root.querySelector('header')), 'the banner sits above the header');
});

test('the banner closes with its close button and stays closed for that version', async (t) => {
  const b = await updatesBuild(t, { settings: ON });
  assert.equal((await b.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  const { root } = await show(t, b);
  await b.timers.fire();
  await settle(b.net, b);
  assert.ok(root.querySelector('.update-banner'));
  await byAction(root, 'update-dismiss').click();
  assert.equal(root.querySelector('.update-banner'), null);
  await b.timers.fire();
  await settle(b.net, b);
  assert.equal(root.querySelector('.update-banner'), null, 'a later check of the same version keeps it closed');
});

test('a download shows its progress in the banner, and the lock screen shows the banner above the form', async (t) => {
  const b = await updatesBuild(t, { settings: ON });
  assert.equal((await b.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  const { root } = await show(t, b);
  await b.timers.fire();
  await settle(b.net, b);
  await byAction(root, 'update-download').click();
  await settle(b.net, b);
  assert.ok(root.querySelector('[data-note="update-progress"]'));
  assert.equal((await b.api.lock()).ok, true);
  const locked = (await show(t, b)).root;
  assert.ok(locked.querySelector('.gate'), 'the lock screen shows');
  const banner = locked.querySelector('.update-banner');
  assert.ok(banner, 'the offer is still shown while locked');
  assert.ok(locked.children.indexOf(banner) < locked.children.indexOf(locked.querySelector('.gate')), 'above the lock screen');
});

test('on Android, Download first asks for the install permission, and nothing is fetched until it is given', async (t) => {
  const b = await updatesBuild(t, { settings: ON, platform: 'android' });
  assert.equal((await b.api.createProfile({ pin: PIN, confirm: PIN })).ok, true);
  let allowed = false;
  const opened = [];
  const api = {
    ...b.api,
    canInstallUpdates: async () => ({ ok: true, value: allowed }),
    allowUpdateInstalls: async () => { opened.push(true); return { ok: true, value: true }; },
  };
  const { root, doc } = await show(t, b, api);
  await b.timers.fire();
  await settle(b.net, b);
  const fetchedBefore = b.server.log.length;
  const asking = byAction(root, 'update-download').click();
  await settle(b.net, b);
  await byAction(doc.body.querySelector('.modal'), 'update-allow-installs').click();
  await asking;
  await settle(b.net, b);
  assert.deepEqual(opened, [true], 'the setting is opened');
  assert.equal(b.server.log.length, fetchedBefore, 'nothing downloads without the permission');
  allowed = true;
  await byAction(root, 'update-download').click();
  await settle(b.net, b);
  assert.ok(b.server.log.length > fetchedBefore, 'with it, the download runs');
});
