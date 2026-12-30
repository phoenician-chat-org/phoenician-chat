import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from '../helpers.mjs';
import { resolvePolicy } from '../../src/policy/policy.js';
import { DESKTOP_ENTRY_WORDS } from '../../desktop/renderer/words.js';
import {
  declineDesktopEntry, desktopEntryState, handleDesktopEntry, writeDesktopEntry,
} from '../../desktop/desktopEntry.js';
import {
  BUILDS, buildDriver, bridgedHost, byAction, runRenderer, settle, textNodes,
} from './renderer-helpers.mjs';

const PIN = 'pin-123456';
const BUILD = 'simplex-like';
const ORIGIN = 'app://phoenician';
const { brand } = BUILDS[BUILD];

async function entryFiles() {
  const root = await tempDir();
  const iconFile = path.join(root, 'icon.png');
  await fs.writeFile(iconFile, 'png');
  return {
    entry: {
      dataHome: path.join(root, 'share'), id: 'phoenician-chat', name: 'Phoenician', appImage: '/opt/Phoenician.AppImage', version: '0.9.0', iconFile,
    },
    declinedFile: path.join(root, 'electron', 'desktop-entry-declined'),
  };
}

async function setUp(t, {
  profile = true, unlocked = false, entryState = 'absent', offered = true,
} = {}) {
  const net = BUILDS[BUILD].makeNet();
  const driver = buildDriver(net, BUILD);
  const userSettings = ['retentionDefault'];
  const h = await bridgedHost(t, net, driver, {
    bridgeName: brand.bridgeName,
    policy: resolvePolicy({ drivers: [{ id: driver.id }], policy: {}, userSettings }),
    userSettings,
  });
  if (profile) {
    const created = await h.api.createProfile({ pin: PIN, confirm: PIN });
    assert.equal(created.ok, true, created.error);
    if (!unlocked) await h.api.lock();
  }
  const files = await entryFiles();
  if (entryState === 'present') await writeDesktopEntry(files.entry);
  if (entryState === 'declined') await declineDesktopEntry(files.declinedFile);
  const sent = [];
  const api = offered ? {
    ...h.api,
    desktopEntry: () => handleDesktopEntry(`${ORIGIN}/index.html`, null, { origin: ORIGIN, ...files, read: true }),
    setDesktopEntry: (action) => {
      sent.push(action);
      return handleDesktopEntry(`${ORIGIN}/index.html`, action, { origin: ORIGIN, ...files });
    },
  } : h.api;
  const shown = await runRenderer(t, { brand, driver, api });
  await settle(net, h);
  return {
    ...shown, net, h, files, sent, now: () => desktopEntryState({ ...files.entry, declinedFile: files.declinedFile }),
  };
}

const asked = (root) => textNodes(root).includes(DESKTOP_ENTRY_WORDS.ask(brand.productName));

test('the unlock screen asks once to add the app to the apps menu when there is no entry, and Add writes it', async (t) => {
  const s = await setUp(t);
  assert.ok(asked(s.root));
  assert.ok(s.root.querySelector('form').querySelector('[data-note="desktop-entry"]'), 'the question sits in the unlock form, before any credential is typed');
  await byAction(s.root, 'desktop-entry-add').click();
  await settle(s.net, s.h);
  assert.deepEqual(s.sent, ['add']);
  assert.equal(await s.now(), 'present');
  assert.equal(asked(s.root), false);
  assert.ok(s.root.querySelector('[data-note="desktop-entry-added"]'));
});

test('Not now sends decline, and the question goes away', async (t) => {
  const s = await setUp(t);
  await byAction(s.root, 'desktop-entry-decline').click();
  await settle(s.net, s.h);
  assert.deepEqual(s.sent, ['decline']);
  assert.equal(await s.now(), 'declined');
  assert.equal(s.root.querySelector('[data-note="desktop-entry"]'), null);
});

test('no question for an entry already present, a declined one, or a build that does not offer it', async (t) => {
  for (const options of [{ entryState: 'present' }, { entryState: 'declined' }, { offered: false }]) {
    const s = await setUp(t, options);
    assert.equal(asked(s.root), false, JSON.stringify(options));
    assert.equal(byAction(s.root, 'desktop-entry-add'), null, JSON.stringify(options));
    assert.ok(s.root.querySelector('form'), 'the unlock screen still shows');
  }
});

test('the first launch, before a profile exists, asks too', async (t) => {
  const s = await setUp(t, { profile: false });
  assert.ok(asked(s.root));
  assert.ok(textNodes(s.root).includes('Create your profile'));
});

async function openSettings(s) {
  s.root.querySelectorAll('button').find((b) => b.textContent === 'Settings').click();
  await settle(s.net, s.h);
  return s.doc.body.querySelector('.modal');
}

test('Settings offers Remove from apps only while the entry is present, and removing does not ask again', async (t) => {
  const s = await setUp(t, { unlocked: true, entryState: 'present' });
  const dialog = await openSettings(s);
  assert.equal(byAction(dialog, 'desktop-entry-remove').textContent, DESKTOP_ENTRY_WORDS.remove);
  assert.equal(byAction(dialog, 'desktop-entry-add'), null);
  await byAction(dialog, 'desktop-entry-remove').click();
  await settle(s.net, s.h);
  assert.deepEqual(s.sent, ['remove']);
  assert.equal(await s.now(), 'declined');
  assert.ok(dialog.querySelector('[data-note="desktop-entry-removed"]'));
});

test('Settings offers Add to apps when there is no entry, and nothing in a build that does not offer it', async (t) => {
  for (const entryState of ['absent', 'declined']) {
    const s = await setUp(t, { unlocked: true, entryState });
    const dialog = await openSettings(s);
    assert.equal(byAction(dialog, 'desktop-entry-remove'), null, entryState);
    assert.equal(byAction(dialog, 'desktop-entry-add').textContent, DESKTOP_ENTRY_WORDS.addToApps, entryState);
  }
  const s = await setUp(t, { unlocked: true, offered: false });
  const dialog = await openSettings(s);
  assert.equal(byAction(dialog, 'desktop-entry-remove'), null);
  assert.equal(byAction(dialog, 'desktop-entry-add'), null);
});
