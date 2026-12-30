import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { PHOENICIAN_BRAND, ROOT } from '../src/brand.js';
import {
  RELEASE_KEY_FILE, RELEASE_PUBLIC_KEY, RELEASE_SLH_KEY_FILE, RELEASE_SLH_KEYS, PHOENICIAN_UPDATES,
} from '../src/updates.js';
import { CANDIDATE_ENV, appImageConfig, desktopFiles, packagingCandidate } from '../scripts/package-files.mjs';
import { checkBrand } from '../lib/phoenician-chat-engine/desktop/brand.js';
import { desktopUpdatesOf, packagedCandidate } from '../lib/phoenician-chat-engine/desktop/updates.js';
import { androidUpdates } from '../lib/phoenician-chat-engine/android/node/run.js';
import { checkUpdatesConfig } from '../lib/phoenician-chat-engine/src/updates/checker.js';
import { parsePublicKey } from '../lib/phoenician-chat-engine/src/updates/minisign.js';
import { fakeNetworks, startHost, tempDir } from './helpers.mjs';

const RELEASE_KEY_LINE = 'RWQmAzHuWbH2faw7PVuFtc5P7HpU4fSCQcYAFIn9BrLbtNay5rj7sCUR';
const RELEASE_KEY_ID = '7DF6B159EE310326';
const RELEASE_SLH_KEY_IDS = ['1dd7396e991b0783', 'a30bd1c11bacbf16'];
const keyLine = (text) => text.split(/\r?\n/).filter(Boolean).at(-1);
const { version: APP_VERSION } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));

function siblingWebKey(name = 'release-key.pub') {
  for (let dir = ROOT; ; dir = path.dirname(dir)) {
    const file = path.join(dir, 'phoenician-web', name);
    if (fs.existsSync(file)) return file;
    if (path.dirname(dir) === dir) return null;
  }
}

test('the brand checks the release and candidate pointers of this app on phoenician.chat', () => {
  assert.equal(PHOENICIAN_BRAND.updates, PHOENICIAN_UPDATES);
  assert.ok(Object.isFrozen(PHOENICIAN_BRAND.updates));
  assert.equal(checkBrand(PHOENICIAN_BRAND), PHOENICIAN_BRAND);
  for (const channel of ['release', 'rc']) {
    const url = new URL(PHOENICIAN_BRAND.updates[channel]);
    assert.equal(url.protocol, 'https:', channel);
    assert.equal(url.host, 'phoenician.chat', channel);
    assert.ok(url.pathname.endsWith('/latest.json'), channel);
  }
  assert.equal(new URL(PHOENICIAN_BRAND.updates.release).pathname, '/downloads/phoenician-chat-app/latest.json');
  assert.equal(new URL(PHOENICIAN_BRAND.updates.rc).pathname, '/downloads/rc/phoenician-chat-app/latest.json');
});

test('the pinned key is the release key, the same text as keys/release-key.pub', () => {
  assert.equal(keyLine(PHOENICIAN_BRAND.updates.publicKey), RELEASE_KEY_LINE);
  const file = fs.readFileSync(path.join(ROOT, RELEASE_KEY_FILE), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(file, RELEASE_PUBLIC_KEY);
  const { keyId } = parsePublicKey(PHOENICIAN_BRAND.updates.publicKey);
  assert.equal(Buffer.from(keyId).reverse().toString('hex').toUpperCase(), RELEASE_KEY_ID);
});

test('the pinned key matches the website\'s copy when a checkout of the website is beside this one', (t) => {
  const file = siblingWebKey();
  if (file === null) {
    t.skip('no checkout of the website beside this one');
    return;
  }
  assert.equal(keyLine(fs.readFileSync(file, 'utf8')), keyLine(PHOENICIAN_BRAND.updates.publicKey));
});

test('the pinned SLH-DSA keys are the two release keys, the same text as keys/release-slh-dsa.pub', () => {
  assert.equal(PHOENICIAN_BRAND.updates.releaseKeys, RELEASE_SLH_KEYS);
  const file = fs.readFileSync(path.join(ROOT, RELEASE_SLH_KEY_FILE), 'utf8').replace(/\r\n/g, '\n');
  assert.equal(file, RELEASE_SLH_KEYS);
  const { releaseKeys } = checkUpdatesConfig(desktopUpdatesOf(PHOENICIAN_BRAND, { appVersion: APP_VERSION }));
  assert.deepEqual(releaseKeys.map((key) => key.keyId), RELEASE_SLH_KEY_IDS);
});

test('the pinned SLH-DSA keys match the website\'s copy when a checkout of the website is beside this one', (t) => {
  const file = siblingWebKey('release-slh-dsa.pub');
  if (file === null) {
    t.skip('no checkout of the website beside this one');
    return;
  }
  assert.equal(fs.readFileSync(file, 'utf8').replace(/\r\n/g, '\n'), RELEASE_SLH_KEYS);
});

test('the engine accepts the brand\'s updates on Linux and on Android', () => {
  const linux = checkUpdatesConfig(desktopUpdatesOf(PHOENICIAN_BRAND, { appVersion: APP_VERSION, candidate: 3, appImage: '/opt/Phoenician.AppImage' }));
  assert.equal(linux.app, 'phoenician-chat-app');
  assert.deepEqual({ ...linux.installed }, { version: APP_VERSION, candidate: 3 });
  const android = checkUpdatesConfig(androidUpdates(PHOENICIAN_BRAND, { updates: true, versionCode: 40102 }));
  assert.equal(android.app, 'phoenician-chat-app');
  assert.deepEqual({ ...android.installed }, { versionCode: 40102 });
  assert.equal(androidUpdates(PHOENICIAN_BRAND, { updates: false, versionCode: 40102 }), null);
});

test('a host with the brand\'s updates asks first, saves the answer while locked and downloads nothing while locked', async (t) => {
  const dataDir = await tempDir();
  const { host, value } = await startHost(t, fakeNetworks(), dataDir, {
    updates: desktopUpdatesOf(PHOENICIAN_BRAND, { appVersion: APP_VERSION }),
  });
  for (const channel of ['updates:read', 'updates:write', 'updates:download']) assert.ok(host.channels.includes(channel), channel);
  const first = await value('updates:read');
  assert.equal(first.settings.asked, false);
  assert.equal(first.offer, null);
  assert.equal(first.newestSeen, null);
  assert.equal(first.ready, null);
  await value('updates:write', { settings: { asked: true, on: true, testBuilds: false } });
  assert.deepEqual((await value('updates:read')).settings, { asked: true, on: true, testBuilds: false });
  assert.equal((await host.handlers['updates:download']()).ok, false);
});

test('a host without updates has no update channels', async (t) => {
  const { host } = await startHost(t, fakeNetworks(), await tempDir(), { updates: null });
  for (const channel of ['updates:read', 'updates:write', 'updates:download']) assert.equal(host.channels.includes(channel), false, channel);
});

test('the AppImage carries the candidate number from the environment, which the engine reads back at launch', () => {
  assert.equal(packagingCandidate({}), 0);
  assert.equal(packagingCandidate({ [CANDIDATE_ENV]: '' }), 0);
  assert.equal(packagingCandidate({ [CANDIDATE_ENV]: '0' }), 0);
  assert.equal(packagingCandidate({ [CANDIDATE_ENV]: '7' }), 7);
  assert.equal(packagingCandidate({ [CANDIDATE_ENV]: '99' }), 99);
  for (const bad of ['100', '-1', '1.5', '07', 'rc.2', ' 3']) {
    assert.throws(() => packagingCandidate({ [CANDIDATE_ENV]: bad }), new RegExp(CANDIDATE_ENV), bad);
  }
  for (const candidate of [0, 4, 99]) {
    const { extraMetadata } = appImageConfig(desktopFiles(), { candidate });
    assert.equal(extraMetadata.phoenicianCandidate, candidate);
    assert.equal(packagedCandidate(JSON.parse(JSON.stringify(extraMetadata))), candidate);
  }
});
