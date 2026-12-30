import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from '../helpers.mjs';
import { TOR_RESTARTING } from '../../desktop/host.js';
import { MODES, makeHost, until } from '../desktop/helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';
import {
  UPDATE_SETTINGS_FILE, DEFAULT_UPDATE_SETTINGS, NO_SEQ_FLOOR, readSeqFloor, readUpdateSettings, writeUpdateSettings,
} from '../../src/session/updateSettings.js';
import { UPDATE_DIR, FIRST_CHECK_MS, FIRST_CHECK_SPREAD_MS, CHECK_EVERY_MS, CHECK_SPREAD_MS } from '../../src/updates/checker.js';
import {
  POINTERS, RELEASE_KEYS, fakeReleaseServer, manualTimers, releaseFiles, throwawayMinisignKey,
} from './release-server.mjs';
import { releaseKeyId } from '../../lib/phoenician-core/js/lib/releaseSignature.js';

const NORMAL = 'normal-pin-1';
const DURESS = 'duress-pin-1';
const TOR_NETWORK = Object.freeze({ mode: 'tor', proxy: '127.0.0.1:40123' });
const UPDATE_CHANNELS = ['updates:read', 'updates:write', 'updates:download', 'updates:check'];
const ON = Object.freeze({ asked: true, on: true, testBuilds: false });
const key = throwawayMinisignKey();

function runningTor() {
  let running = false;
  return {
    async start() { running = true; },
    async stop() { running = false; },
    onExit() {},
    status: () => ({ running, bootstrap: running ? 100 : 0, versionWarning: false }),
  };
}

function failingTor() {
  return {
    async start() { throw new Error('tor did not open its SOCKS port in time'); },
    async stop() {},
    onExit() {},
    status: () => ({ running: false, bootstrap: 0, versionWarning: false }),
  };
}

async function profileWithDuress() {
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers: [MODES['tox-like']().driver], halves: ['direct', 'tor'] });
  (await profiles.create({ normalPin: NORMAL, duressPin: DURESS })).lock();
  await profiles.close();
  return dataDir;
}

let made = null;
async function freshDataDir() {
  made ??= await profileWithDuress();
  const dataDir = await tempDir();
  await fs.cp(made, dataDir, { recursive: true });
  return dataDir;
}

async function listing(dir) {
  const names = [];
  async function walk(at) {
    for (const entry of await fs.readdir(at, { withFileTypes: true })) {
      const full = path.join(at, entry.name);
      names.push(path.relative(dir, full).split(path.sep).join('/') + (entry.isDirectory() ? '/' : ''));
      if (entry.isDirectory()) await walk(full);
    }
  }
  await walk(dir);
  return names.sort();
}

async function updateHost(t, {
  platform = 'linux', settings = ON, server = fakeReleaseServer(), timers = manualTimers(), dataDir, tor = runningTor(), torless = false, appImage,
  releaseKeys = RELEASE_KEYS, ...extra
} = {}) {
  const { driver } = MODES['tox-like']();
  const h = await makeHost(t, null, {
    dataDir: dataDir ?? await freshDataDir(),
    drivers: [driver],
    torDrivers: [driver],
    torNetwork: TOR_NETWORK,
    torProbe: async () => true,
    tor: torless ? null : tor,
    updates: {
      release: POINTERS.release,
      rc: POINTERS.rc,
      publicKey: key.publicText,
      releaseKeys,
      platform,
      ...(platform === 'linux' ? { appVersion: '0.4.1', candidate: 3 } : { versionCode: 40103 }),
      ...(appImage ? { appImage } : {}),
      random: () => 0.5,
      fetch: server.fetch,
      later: timers.later,
    },
    ...extra,
  });
  if (settings) assert.equal(await h.value('updates:write', { settings }), true);
  return { ...h, server, timers };
}

const updateEvents = (h) => h.events.filter((e) => e.type === 'update');

test('a host without updates has no update channels', async (t) => {
  const h = await makeHost(t, MODES['tox-like']());
  for (const channel of UPDATE_CHANNELS) assert.ok(!h.host.channels.includes(channel), channel);
});

test('a host with updates offers the four channels and reads the default settings', async (t) => {
  const h = await updateHost(t, { settings: null });
  for (const channel of UPDATE_CHANNELS) assert.ok(h.host.channels.includes(channel), channel);
  assert.deepEqual(await h.value('updates:read'), {
    settings: { ...DEFAULT_UPDATE_SETTINGS }, install: 'link', page: 'https://phoenician.chat', current: '0.4.1', offer: null, newestSeen: null, ready: null,
  });
});

test('updates:read names how an offer installs: a swap with an AppImage, a link without one, a lock on Android', async (t) => {
  const install = async (options) => (await (await updateHost(t, { settings: null, ...options })).value('updates:read')).install;
  assert.equal(await install({}), 'link');
  assert.equal(await install({ appImage: '/opt/Phoenician.AppImage' }), 'swap');
  assert.equal(await install({ platform: 'android' }), 'lock');
});

test('an unlock schedules the check at its fixed delays, announces the update and leaves the listing as it was, under either PIN', async (t) => {
  const observe = async (pin, half) => {
    const server = fakeReleaseServer();
    server.serve(releaseFiles(key));
    const h = await updateHost(t, { server, rooms: false });
    assert.equal(await h.value('profile:unlock', { pin, half }), true);
    const before = await listing(h.dataDir);
    assert.equal(await h.timers.fire(), true);
    const after = await listing(h.dataDir);
    const read = await h.value('updates:read');
    await h.value('session:lock');
    return {
      delays: h.timers.delays, fetches: server.log, before, after, events: updateEvents(h), read,
    };
  };
  for (const half of ['direct', 'tor']) {
    const normal = await observe(NORMAL, half);
    const duress = await observe(DURESS, half);
    assert.deepEqual(normal.after, normal.before, half);
    assert.deepEqual(normal.delays, [FIRST_CHECK_MS + 0.5 * FIRST_CHECK_SPREAD_MS, CHECK_EVERY_MS + 0.5 * CHECK_SPREAD_MS], half);
    assert.deepEqual(normal.events, [{ type: 'update', version: '0.5.0', published: '2026-11-27T00:00:00.000Z' }], half);
    assert.deepEqual(duress, normal, half);
  }
});

test('the check fetches the pointer and its two signatures, then the sums and their two signatures, over the half in use', async (t) => {
  for (const [half, route] of [['direct', { mode: 'direct' }], ['tor', { mode: 'tor', proxy: TOR_NETWORK.proxy }]]) {
    const h = await updateHost(t);
    h.server.serve(releaseFiles(key));
    assert.equal(await h.value('profile:unlock', { pin: NORMAL, half }), true);
    await h.timers.fire();
    const base = 'https://phoenician.chat/downloads/phoenician-chat-app/v0.5.0/';
    assert.deepEqual(h.server.log.map((f) => f.url), [
      POINTERS.release, `${POINTERS.release}.minisig`, `${POINTERS.release}.slhsig`,
      `${base}SHA256SUMS`, `${base}SHA256SUMS.minisig`, `${base}SHA256SUMS.slhsig`,
    ]);
    assert.ok(h.server.log.every((f) => JSON.stringify(f.route) === JSON.stringify(route)), half);
  }
});

test('in the Tor half with tor null or not started the check makes no fetch', async (t) => {
  for (const options of [{ torless: true }, { tor: failingTor() }]) {
    const h = await updateHost(t, options);
    h.server.serve(releaseFiles(key));
    assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
    await h.timers.fire();
    await h.timers.fire();
    assert.deepEqual(h.server.log, []);
    assert.deepEqual(updateEvents(h), []);
  }
});

test('with checks off nothing is scheduled and nothing is fetched', async (t) => {
  for (const settings of [null, { asked: true, on: false, testBuilds: true }]) {
    const h = await updateHost(t, { settings });
    h.server.serve(releaseFiles(key));
    assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
    assert.equal(await h.timers.fire(), false);
    assert.deepEqual(h.server.log, []);
  }
});

test('updates:write works only while locked, checks the shape, and no unlock writes the settings file', async (t) => {
  const h = await updateHost(t, { settings: null });
  for (const settings of [{ asked: true, on: 'yes', testBuilds: false }, { asked: true, on: true }, { ...ON, extra: true }, null]) {
    await h.failure('updates:write', { settings });
  }
  assert.ok(!(await fs.readdir(h.dataDir)).includes(UPDATE_SETTINGS_FILE));
  assert.equal(await h.value('profile:unlock', { pin: DURESS, half: 'direct' }), true);
  assert.ok(!(await fs.readdir(h.dataDir)).includes(UPDATE_SETTINGS_FILE));
  await h.failure('updates:write', { settings: ON });
  assert.deepEqual(await readUpdateSettings(h.dataDir), DEFAULT_UPDATE_SETTINGS);
  await h.value('session:lock');
  assert.equal(await h.value('updates:write', { settings: ON }), true);
  assert.deepEqual((await h.value('updates:read')).settings, ON);
});

test('a pointer whose seq is below the highest seen in the run gives no offer', async (t) => {
  const h = await updateHost(t);
  h.server.serve(releaseFiles(key, { version: '0.4.1', candidate: 3, seq: 2000 }));
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await h.timers.fire();
  assert.equal((await h.value('updates:read')).offer, null);
  h.server.serve(releaseFiles(key, { version: '0.5.0', seq: 1999 }));
  await h.timers.fire();
  assert.equal((await h.value('updates:read')).offer, null);
  assert.deepEqual(updateEvents(h), []);
  h.server.serve(releaseFiles(key, { version: '0.5.0', seq: 2001 }));
  await h.timers.fire();
  assert.deepEqual((await h.value('updates:read')).offer, { version: '0.5.0', published: '2026-11-27T00:00:00.000Z' });
});

test('after a restart a pointer whose seq is below the stored floor gives no offer', async (t) => {
  const dataDir = await freshDataDir();
  const first = await updateHost(t, { dataDir });
  first.server.serve(releaseFiles(key, { version: '0.4.1', candidate: 3, seq: 2000 }));
  assert.equal(await first.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await first.timers.fire();
  assert.equal((await first.value('updates:read')).offer, null);
  await first.value('session:lock');
  await first.host.close();
  assert.deepEqual(await readSeqFloor(dataDir), { release: 2000, rc: 0 });
  assert.deepEqual(await readUpdateSettings(dataDir), ON);

  const second = await updateHost(t, { dataDir, settings: null });
  second.server.serve(releaseFiles(key, { version: '0.5.0', seq: 1999 }));
  assert.equal(await second.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await second.timers.fire();
  assert.equal((await second.value('updates:read')).offer, null);
  assert.deepEqual(updateEvents(second), []);
  second.server.serve(releaseFiles(key, { version: '0.5.0', seq: 2001 }));
  await second.timers.fire();
  assert.deepEqual((await second.value('updates:read')).offer, { version: '0.5.0', published: '2026-11-27T00:00:00.000Z' });
  assert.deepEqual(await readSeqFloor(dataDir), { release: 2001, rc: 0 });
});

test('a missing or corrupt updates.json reads as floor 0 and the check still runs and offers', async (t) => {
  const corrupt = [
    null,
    'not json',
    ' '.repeat(5000),
    JSON.stringify({ v: 1, updates: ON, highestSeq: { release: 'x', rc: -5 } }),
    JSON.stringify({ v: 1, updates: ON, highestSeq: [9999, 9999] }),
    JSON.stringify({ v: 1, updates: ON, highestSeq: 9999 }),
  ];
  for (const text of corrupt) {
    const dataDir = await freshDataDir();
    if (text !== null) await fs.writeFile(path.join(dataDir, UPDATE_SETTINGS_FILE), text);
    assert.deepEqual(await readSeqFloor(dataDir), NO_SEQ_FLOOR, String(text).slice(0, 40));
    const h = await updateHost(t, { dataDir, settings: null });
    h.server.serve(releaseFiles(key, { seq: 1 }));
    assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
    const view = await h.value('updates:check');
    assert.equal(view.offer?.version, '0.5.0', String(text).slice(0, 40));
    assert.deepEqual(await readSeqFloor(dataDir), { release: 1, rc: 0 });
  }
});

test('no unlock writes updates.json, and the floor write after a check is the same for either PIN', async (t) => {
  const observe = async (pin, half) => {
    const server = fakeReleaseServer();
    server.serve(releaseFiles(key, { seq: 1234 }));
    const h = await updateHost(t, { server, rooms: false });
    const file = path.join(h.dataDir, UPDATE_SETTINGS_FILE);
    const stat = async () => {
      const { mtimeMs, ino, size } = await fs.stat(file);
      return { mtimeMs, ino, size, text: await fs.readFile(file, 'utf8') };
    };
    const beforeUnlock = await stat();
    assert.equal(await h.value('profile:unlock', { pin, half }), true);
    assert.deepEqual(await stat(), beforeUnlock, `${pin} ${half}: unlock wrote updates.json`);
    await h.timers.fire();
    const afterCheck = await fs.readFile(file, 'utf8');
    await h.value('session:lock');
    return { beforeUnlock: beforeUnlock.text, afterCheck };
  };
  for (const half of ['direct', 'tor']) {
    const normal = await observe(NORMAL, half);
    const duress = await observe(DURESS, half);
    assert.deepEqual(JSON.parse(normal.afterCheck), { v: 1, updates: ON, highestSeq: { release: 1234, rc: 0 } }, half);
    assert.deepEqual(duress, normal, half);
  }
});

test('a floor write that fails is retried on the next check of the same pointer', async (t) => {
  const dataDir = await freshDataDir();
  const h = await updateHost(t, { dataDir });
  h.server.serve(releaseFiles(key, { seq: 3000 }));
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  const file = path.join(dataDir, UPDATE_SETTINGS_FILE);
  await fs.rm(file);
  await fs.mkdir(file);
  await h.timers.fire();
  assert.equal((await fs.stat(file)).isDirectory(), true);
  assert.deepEqual((await fs.readdir(dataDir)).filter((name) => name.startsWith('.tmp-updates-')), []);
  await fs.rm(file, { recursive: true });
  await writeUpdateSettings(dataDir, ON);
  assert.deepEqual(await readSeqFloor(dataDir), NO_SEQ_FLOOR);
  await h.timers.fire();
  assert.deepEqual(await readSeqFloor(dataDir), { release: 3000, rc: 0 });
  assert.deepEqual(await readUpdateSettings(dataDir), ON);
});

test('an updates:check tap under the duress PIN answers, fetches and writes as under the normal PIN', async (t) => {
  const observe = async (pin) => {
    const server = fakeReleaseServer();
    server.serve(releaseFiles(key, { seq: 1234 }));
    const h = await updateHost(t, { server, rooms: false });
    const file = path.join(h.dataDir, UPDATE_SETTINGS_FILE);
    const before = await fs.readFile(file, 'utf8');
    assert.equal(await h.value('profile:unlock', { pin, half: 'direct' }), true);
    const view = await h.value('updates:check');
    const after = await fs.readFile(file, 'utf8');
    const fetched = server.log.map(({ url, maxBytes }) => ({ url, maxBytes }));
    await h.value('session:lock');
    return { view, before, after, fetched, events: updateEvents(h), listing: await listing(h.dataDir).then((names) => names.filter((n) => n.startsWith('.tmp-updates-') || n === UPDATE_SETTINGS_FILE)) };
  };
  const normal = await observe(NORMAL);
  const duress = await observe(DURESS);
  assert.equal(normal.view.offer.version, '0.5.0');
  assert.deepEqual(JSON.parse(normal.after), { v: 1, updates: ON, highestSeq: { release: 1234, rc: 0 } });
  assert.deepEqual(duress, normal);
});

test('a floor write in flight at lock lands whole or not at all and leaves no temporary file', async (t) => {
  const dataDir = await freshDataDir();
  const server = fakeReleaseServer();
  server.serve(releaseFiles(key, { seq: 3000 }));
  let h = null;
  let locking = null;
  const fetch = async (url, options) => {
    const body = await server.fetch(url, options);
    if (url === `${POINTERS.release}.slhsig` && locking === null) locking = h.value('session:lock');
    return body;
  };
  h = await updateHost(t, { dataDir, server: { ...server, fetch } });
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await h.timers.fire();
  assert.notEqual(locking, null);
  await locking;
  const stored = JSON.parse(await fs.readFile(path.join(dataDir, UPDATE_SETTINGS_FILE), 'utf8'));
  assert.deepEqual(stored.updates, ON);
  assert.ok([0, 3000].includes(stored.highestSeq.release), JSON.stringify(stored));
  assert.equal(stored.highestSeq.rc, 0);
  assert.deepEqual((await fs.readdir(dataDir)).filter((name) => name.startsWith('.tmp-updates-')), []);
  assert.deepEqual(updateEvents(h), []);
  assert.equal(h.timers.live(), 0);
});

test('updates:write keeps the stored floor', async (t) => {
  const dataDir = await freshDataDir();
  const h = await updateHost(t, { dataDir });
  h.server.serve(releaseFiles(key, { seq: 3000 }));
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await h.timers.fire();
  await h.value('session:lock');
  const off = { asked: true, on: false, testBuilds: true };
  assert.equal(await h.value('updates:write', { settings: off }), true);
  assert.deepEqual(await readUpdateSettings(dataDir), off);
  assert.deepEqual(await readSeqFloor(dataDir), { release: 3000, rc: 0 });
});

test('a failed SHA256SUMS signature or a sums comment for another release gives no offer', async (t) => {
  for (const variant of [{ badSumsSignature: true }, { sumsComment: 'phoenician-chat-app v0.4.9' }, { sumsComment: 'update phoenician-chat-app release seq 1000 v0.5.0' }]) {
    const h = await updateHost(t);
    h.server.serve(releaseFiles(key, variant));
    assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
    await h.timers.fire();
    const read = await h.value('updates:read');
    assert.equal(read.offer, null);
    assert.equal(read.newestSeen, '0.5.0');
    assert.deepEqual(updateEvents(h), []);
  }
});

test('a pointer signed by another key, or with the sums signature in its place, gives no offer and no newest date', async (t) => {
  const other = throwawayMinisignKey('other');
  const files = releaseFiles(key);
  const base = 'https://phoenician.chat/downloads/phoenician-chat-app/v0.5.0/';
  for (const swap of [
    (h) => h.server.serve(releaseFiles(other)),
    (h) => { h.server.serve(files); h.server.replace(`${POINTERS.release}.minisig`, files.get(`${base}SHA256SUMS.minisig`)); },
  ]) {
    const h = await updateHost(t);
    swap(h);
    assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
    await h.timers.fire();
    assert.deepEqual(await h.value('updates:read'), {
      settings: ON, install: 'link', page: 'https://phoenician.chat', current: '0.4.1', offer: null, newestSeen: null, ready: null,
    });
  }
});

test('an equal or older build gives no offer; a newer candidate of the installed version does with test builds on', async (t) => {
  const h = await updateHost(t, { settings: { asked: true, on: true, testBuilds: true } });
  h.server.serve(releaseFiles(key, { version: '0.4.1', candidate: 3 }), releaseFiles(key, { channel: 'rc', version: '0.4.1', candidate: 4 }));
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await h.timers.fire();
  assert.deepEqual(h.server.log.map((f) => f.url).slice(0, 6), [
    POINTERS.release, `${POINTERS.release}.minisig`, `${POINTERS.release}.slhsig`, POINTERS.rc, `${POINTERS.rc}.minisig`, `${POINTERS.rc}.slhsig`,
  ]);
  assert.deepEqual(updateEvents(h), [{ type: 'update', version: '0.4.1', published: '2026-11-27T00:00:00.000Z' }]);
});

test('lock during a fetch: no event after the lock and no check until the next unlock', async (t) => {
  const h = await updateHost(t);
  h.server.serve(releaseFiles(key));
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  h.server.hold();
  const checking = h.timers.fire();
  await until(() => h.server.log.length === 1, 'the pointer fetch');
  await h.value('session:lock');
  h.server.release();
  await checking;
  await h.host.idle();
  assert.deepEqual(updateEvents(h), []);
  assert.equal(h.timers.live(), 0);
  assert.equal(h.server.log.length, 1);
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  assert.equal(h.timers.live(), 1);
});

test('updates:download fetches the artifact over the route, checks its hash and stages it under update/', async (t) => {
  const appImage = Buffer.from('the new appimage');
  const h = await updateHost(t);
  h.server.serve(releaseFiles(key, { appImage }));
  await h.failure('updates:download');
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await h.failure('updates:download');
  await h.timers.fire();
  const ready = await h.value('updates:download');
  const sha256 = crypto.createHash('sha256').update(appImage).digest('hex');
  assert.deepEqual(ready, {
    path: path.join(h.dataDir, UPDATE_DIR, 'Phoenician-0.5.0-x86_64.AppImage'), sha256, size: appImage.length, versionCode: null,
  });
  assert.deepEqual(await fs.readFile(ready.path), appImage);
  assert.deepEqual(await fs.readdir(path.join(h.dataDir, UPDATE_DIR)), ['Phoenician-0.5.0-x86_64.AppImage']);
  assert.equal(h.server.log.at(-1).maxBytes, appImage.length);
  await h.value('session:lock');
  assert.deepEqual((await h.value('updates:read')).ready, ready);
});

test('updates:check checks the release pointer on a tap, even with checks off, and only while unlocked', async (t) => {
  const h = await updateHost(t, { settings: { asked: true, on: false, testBuilds: false } });
  await h.failure('updates:check');
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await h.failure('updates:check');
  h.server.serve(releaseFiles(key, {}));
  const view = await h.value('updates:check');
  assert.equal(view.current, '0.4.1');
  assert.equal(view.offer.version, '0.5.0');
  assert.equal(view.newestSeen, '0.5.0');
  assert.equal(updateEvents(h).length, 1);
  const pointers = h.server.log.map((r) => new URL(r.url).pathname).filter((p) => p.endsWith('latest.json'));
  assert.ok(pointers.length > 0 && pointers.every((p) => p === '/downloads/phoenician-chat-app/latest.json'), 'the release pointer only');
});

test('updates:check on an up-to-date install succeeds with no offer, and an unreachable server still fails', async (t) => {
  const h = await updateHost(t);
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  h.server.serve(releaseFiles(key, { version: '0.4.1', candidate: 3 }));
  const view = await h.value('updates:check');
  assert.equal(view.offer, null);
  assert.equal(view.newestSeen, '0.4.1', 'the pointer was reached and verified');
  assert.equal(updateEvents(h).length, 0);
  const other = await updateHost(t);
  assert.equal(await other.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await other.failure('updates:check');
});

test('updates:check reports a missing route in the Tor half without fetching', async (t) => {
  const h = await updateHost(t, { tor: failingTor() });
  h.server.serve(releaseFiles(key, {}));
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  await h.failure('updates:check');
  assert.deepEqual(h.server.log, []);
});

test('on Android the ready download carries its versionCode and survives the lock', async (t) => {
  const apk = Buffer.from('the new apk');
  const h = await updateHost(t, { platform: 'android' });
  h.server.serve(releaseFiles(key, { apk, versionCode: 50002 }));
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  await h.timers.fire();
  const ready = await h.value('updates:download');
  assert.equal(ready.versionCode, 50002);
  assert.equal(path.basename(ready.path), 'phoenician-chat-app-0.5.0.apk');
  await h.value('session:lock');
  assert.deepEqual((await h.value('updates:read')).ready, ready);
});

test('an artifact that does not match its signed hash is refused and nothing is staged', async (t) => {
  const h = await updateHost(t);
  const files = releaseFiles(key, { appImage: Buffer.from('the new appimage') });
  h.server.serve(files);
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await h.timers.fire();
  h.server.replace('https://phoenician.chat/downloads/phoenician-chat-app/v0.5.0/Phoenician-0.5.0-x86_64.AppImage', Buffer.from('the bad appimage'));
  await h.failure('updates:download');
  assert.ok(!(await fs.readdir(h.dataDir)).includes(UPDATE_DIR));
  assert.equal((await h.value('updates:read')).ready, null);
});

test('every start removes update/, whatever it holds', async (t) => {
  const dataDir = await freshDataDir();
  await fs.mkdir(path.join(dataDir, UPDATE_DIR, 'nested'), { recursive: true });
  await fs.writeFile(path.join(dataDir, UPDATE_DIR, 'old.AppImage'), 'old');
  const h = await updateHost(t, { dataDir, settings: null });
  await h.value('updates:read');
  assert.ok(!(await fs.readdir(dataDir)).includes(UPDATE_DIR));
  const again = await updateHost(t, { dataDir, settings: null });
  await again.value('updates:read');
  assert.ok(!(await fs.readdir(dataDir)).includes(UPDATE_DIR));
});

test('a bad updates object throws when the host is made', async (t) => {
  const good = {
    release: POINTERS.release, rc: POINTERS.rc, publicKey: key.publicText, releaseKeys: RELEASE_KEYS, platform: 'linux', appVersion: '0.4.1',
  };
  const withoutReleaseKeys = { ...good };
  delete withoutReleaseKeys.releaseKeys;
  assert.ok(await makeHost(t, MODES['tox-like'](), { updates: good }));
  for (const bad of [
    withoutReleaseKeys,
    { ...good, releaseKeys: null },
    { ...good, releaseKeys: 'not a key file' },
    { ...good, releaseKeys: RELEASE_KEYS.trimEnd() },
    { ...good, releaseKeys: RELEASE_KEYS + RELEASE_KEYS },
    { ...good, release: 'http://phoenician.chat/downloads/phoenician-chat-app/latest.json' },
    { ...good, rc: 'https://phoenician.chat/downloads/rc/other-app/latest.json' },
    { ...good, release: POINTERS.rc },
    { ...good, publicKey: 'not a key' },
    { ...good, platform: 'windows' },
    { ...good, appVersion: '0.4' },
    { ...good, platform: 'android' },
  ]) {
    await assert.rejects(makeHost(t, MODES['tox-like'](), { updates: bad }), TypeError, JSON.stringify(bad));
  }
});

function restartingTor({ failsToRestart = false } = {}) {
  let running = false;
  let port = 40123;
  let exitListener = null;
  let finishRestart = null;
  const restarting = { asked: false };
  return {
    restarting,
    async start() { running = true; },
    async stop() { running = false; },
    async restart() {
      restarting.asked = true;
      if (failsToRestart) throw new Error('tor did not open its SOCKS port in time');
      running = true;
      await new Promise((resolve) => { finishRestart = resolve; });
      port += 1;
    },
    finishRestart: () => finishRestart(),
    onExit(listener) { exitListener = listener; },
    exit() {
      running = false;
      exitListener();
    },
    status: () => ({
      running, port, bootstrap: running ? 100 : 0, versionWarning: false,
    }),
  };
}

test('while tor restarts no update fetch is made, on a tap or by the timer, and afterwards the check goes over the new port', async (t) => {
  const tor = restartingTor();
  const { driver } = MODES['tox-like']();
  const torHalfAt = (flags) => ({ torDrivers: [driver], torNetwork: { mode: 'tor', proxy: flags.proxy }, torProbe: async () => true });
  const h = await updateHost(t, { tor, torHalfAt });
  h.server.serve(releaseFiles(key));
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  tor.exit();
  await until(() => tor.restarting.asked, 'the restart');
  assert.equal(tor.status().running, true);
  assert.equal(await h.failure('updates:check'), TOR_RESTARTING);
  assert.equal(await h.failure('updates:download'), TOR_RESTARTING);
  await h.timers.fire();
  assert.deepEqual(h.server.log, []);
  tor.finishRestart();
  await until(() => tor.status().port === 40124, 'the restart to finish');
  await h.call('tor:bridge-clear');
  await h.value('updates:check');
  assert.ok(h.server.log.length > 0);
  assert.ok(h.server.log.every((f) => f.route.proxy === '127.0.0.1:40124'));
});

test('after tor fails to restart an update check says it is not connected, and nothing is fetched', async (t) => {
  const tor = restartingTor({ failsToRestart: true });
  const { driver } = MODES['tox-like']();
  const torHalfAt = (flags) => ({ torDrivers: [driver], torNetwork: { mode: 'tor', proxy: flags.proxy }, torProbe: async () => true });
  const h = await updateHost(t, { tor, torHalfAt });
  h.server.serve(releaseFiles(key));
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'tor' }), true);
  tor.exit();
  await until(() => tor.restarting.asked, 'the restart');
  await h.call('tor:bridge-clear');
  assert.match(await h.failure('updates:check'), /^Not connected/);
  assert.deepEqual(h.server.log, []);
});

const RELEASE_BASE = 'https://phoenician.chat/downloads/phoenician-chat-app/v0.5.0/';
const POINTER_SLHSIG = `${POINTERS.release}.slhsig`;
const SUMS_SLHSIG = `${RELEASE_BASE}SHA256SUMS.slhsig`;
const NO_OFFER = {
  settings: ON, install: 'link', page: 'https://phoenician.chat', current: '0.4.1', offer: null, ready: null,
};

function unknownReleaseKeys() {
  const publicKey = crypto.createHash('sha256').update('a release key that signed nothing here').digest();
  return `slh-dsa-sha2-128s ${releaseKeyId(publicKey)} ${publicKey.toString('base64')}\n`;
}

async function checkWith(t, alter, options = {}) {
  const h = await updateHost(t, options);
  const files = releaseFiles(key);
  h.server.serve(files);
  alter(h.server, files);
  assert.equal(await h.value('profile:unlock', { pin: NORMAL, half: 'direct' }), true);
  await h.timers.fire();
  return { read: await h.value('updates:read'), events: updateEvents(h), check: h };
}

test('a pointer .slhsig that is missing, truncated, for another file or under an unknown key gives no offer, minisign alone is not enough', async (t) => {
  for (const [name, alter, options] of [
    ['missing', (server) => server.replace(POINTER_SLHSIG, undefined)],
    ['truncated', (server, files) => server.replace(POINTER_SLHSIG, files.get(POINTER_SLHSIG).subarray(0, -1))],
    ['one byte changed', (server, files) => {
      const changed = Buffer.from(files.get(POINTER_SLHSIG));
      changed[changed.length - 10] ^= 1;
      server.replace(POINTER_SLHSIG, changed);
    }],
    ['for another file', (server, files) => server.replace(POINTER_SLHSIG, files.get(SUMS_SLHSIG))],
    ['under an unknown key', () => {}, { releaseKeys: unknownReleaseKeys() }],
  ]) {
    const { read, events, check } = await checkWith(t, alter, options);
    assert.deepEqual(read, { ...NO_OFFER, newestSeen: null }, name);
    assert.deepEqual(events, [], name);
    assert.ok(!check.server.log.some((f) => f.url.startsWith(RELEASE_BASE)), `${name}: no sums fetch`);
    await check.failure('updates:check');
  }
});

test('a SHA256SUMS .slhsig that is missing, truncated or for another file gives no offer, minisign alone is not enough', async (t) => {
  for (const [name, alter] of [
    ['missing', (server) => server.replace(SUMS_SLHSIG, undefined)],
    ['truncated', (server, files) => server.replace(SUMS_SLHSIG, files.get(SUMS_SLHSIG).subarray(0, -1))],
    ['for another file', (server, files) => server.replace(SUMS_SLHSIG, files.get(POINTER_SLHSIG))],
  ]) {
    const { read, events, check } = await checkWith(t, alter);
    assert.deepEqual(read, { ...NO_OFFER, newestSeen: '0.5.0' }, name);
    assert.deepEqual(events, [], name);
    assert.ok(check.server.log.some((f) => f.url === SUMS_SLHSIG), `${name}: the sums signature was asked for`);
  }
});

test('both .slhsig files good under any key of the pinned set give the offer', async (t) => {
  for (const releaseKeys of [RELEASE_KEYS, unknownReleaseKeys() + RELEASE_KEYS, RELEASE_KEYS + unknownReleaseKeys()]) {
    const { read, events } = await checkWith(t, () => {}, { releaseKeys });
    assert.deepEqual(read.offer, { version: '0.5.0', published: '2026-11-27T00:00:00.000Z' });
    assert.deepEqual(events, [{ type: 'update', version: '0.5.0', published: '2026-11-27T00:00:00.000Z' }]);
  }
});
