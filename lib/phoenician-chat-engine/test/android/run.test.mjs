import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  parseAndroidFlags, androidUpdates, reportSelfTestFailure, BRIDGE_BINDING, MAX_ANDROID_VERSION_CODE, SELF_TEST_FAILED_EXIT_CODE,
} from '../../android/node/run.js';
import { POINTERS, RELEASE_KEYS } from '../updates/release-server.mjs';
import { imageJsonChars } from '../../android/node/dispatch.js';
import { imageMaxBytes } from '../../src/engine/media.js';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import { createPastedBridges } from '../../src/tor/bridgeLine.js';
import { fixtureBrand } from '../fixtures/android/brand.js';
import { MODES, modesFor } from '../engine/helpers.mjs';
import { tempDir } from '../helpers.mjs';
import { HARDWARE_BLOB_BYTES } from '../../src/session/session.js';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import { fakeKeystoreBridge } from '../helpers/roomKeys.mjs';
import { KEY_OPS } from '../../src/session/deviceKeys.js';
import { runAndroidNode } from '../fast-kdf.mjs';
import { NETWORK_TERMS } from '../../src/text/networkTerms.js';

const utf8 = (s) => new TextEncoder().encode(s);

function createSecret(pin, confirm) {
  const [p, c] = [utf8(pin), utf8(confirm)];
  const out = new Uint8Array(2 + p.length + c.length);
  out[0] = p.length >> 8;
  out[1] = p.length & 0xff;
  out.set(p, 2);
  out.set(c, 2 + p.length);
  return out;
}

const ANDROID_ROOMS = Object.freeze({ bootId: async () => new Uint8Array(16).fill(1), minFree: 0 });

function fakeBridge(hardware = createFakeHardware(), keystore = fakeKeystoreBridge(null, { shared: hardware.keys })) {
  const replies = new Map();
  const events = [];
  let listener = null;
  let nextId = 1;
  const bridge = {
    listen: (fn) => { listener = fn; },
    reply: (id, json) => replies.get(id)?.(JSON.parse(json)),
    emit: (json) => events.push(JSON.parse(json)),
    hwWrap: (dataKey) => hardware.wrap(dataKey),
    hwUnwrap: (blob) => hardware.unwrap(blob),
    hwCommit: (blobs) => hardware.commit(blobs.subarray(0, HARDWARE_BLOB_BYTES), blobs.length === 2 * HARDWARE_BLOB_BYTES ? blobs.subarray(HARDWARE_BLOB_BYTES) : null),
    hwRingWrap: (dataKey) => hardware.ring.wrap(dataKey),
    hwRingUnwrap: (blob) => hardware.ring.unwrap(blob),
    hwRingCommit: (blob) => hardware.ring.commit(blob),
    hwKey: (op, input) => keystore.hwKey(op, input),
  };
  const call = (channel, arg, secret) => new Promise((resolve) => {
    const id = nextId++;
    replies.set(id, resolve);
    listener(id, channel, arg === undefined ? '' : JSON.stringify(arg), secret);
  });
  return {
    bridge, call, events, hardware, keystore, listening: () => listener !== null,
  };
}

async function start(t, makeNet, {
  argv, network, updates, device = null,
} = {}) {
  const net = makeNet();
  const created = [];
  const dataDir = await tempDir();
  const side = device ? fakeBridge(device.hardware, device.keystore) : fakeBridge();
  const host = await runAndroidNode(fixtureBrand({ net, created, network, updates }), {
    argv: argv ?? [`--data-dir=${dataDir}`, '--native-lib-dir=/data/app/lib/arm64'],
    bridge: side.bridge,
    rooms: ANDROID_ROOMS,
  });
  t.after(() => host.close());
  return {
    net, created, dataDir, host, ...side,
  };
}

test('the bridge binding has the neutral name bridge.cpp registers', () => {
  assert.equal(BRIDGE_BINDING, 'phoenician_bridge');
});

test('the Android flags: a data dir and the native library dir are required, nothing else is taken', () => {
  assert.deepEqual(parseAndroidFlags(['--data-dir=/d', '--native-lib-dir=/l']), {
    dataDir: '/d', nativeLibDir: '/l', versionCode: null, updates: false,
  });
  assert.throws(() => parseAndroidFlags(['--data-dir=/d', '--native-lib-dir=/l', '--tor']));
  assert.throws(() => parseAndroidFlags(['--data-dir=/d']), /required/);
  assert.throws(() => parseAndroidFlags(['--native-lib-dir=/l']), /required/);
  assert.throws(() => parseAndroidFlags(['--data-dir=/d', '--native-lib-dir=/l', '--addon=/x.so']));
  assert.throws(() => parseAndroidFlags(['--data-dir=/d', '--native-lib-dir=/l', 'extra']));
});

const BASE_FLAGS = ['--data-dir=/d', '--native-lib-dir=/l'];
const FIXTURE_UPDATES = Object.freeze({
  ...POINTERS,
  publicKey: fs.readFileSync(fileURLToPath(new URL('../fixtures/updates/fixture.pub', import.meta.url)), 'utf8'),
  releaseKeys: RELEASE_KEYS,
});

test('the Android flags: --updates is true or false, and true needs the installed --version-code', () => {
  const flags = parseAndroidFlags([...BASE_FLAGS, '--version-code=40103', '--updates=true']);
  assert.deepEqual([flags.updates, flags.versionCode], [true, 40103]);
  assert.deepEqual(
    [parseAndroidFlags([...BASE_FLAGS, '--version-code=40103', '--updates=false']).updates, parseAndroidFlags([...BASE_FLAGS, '--version-code=1']).versionCode],
    [false, 1],
  );
  assert.equal(parseAndroidFlags([...BASE_FLAGS, `--version-code=${MAX_ANDROID_VERSION_CODE}`]).versionCode, MAX_ANDROID_VERSION_CODE);
  for (const bad of [
    ['--updates=yes', '--version-code=40103'], ['--updates=TRUE', '--version-code=40103'], ['--updates=true'], ['--updates'],
    ['--version-code=0'], ['--version-code=-1'], ['--version-code=4.1'], ['--version-code=abc'], ['--version-code=040103'],
    ['--version-code='], [`--version-code=${MAX_ANDROID_VERSION_CODE + 1}`], ['--version-code=99999999999'],
  ]) assert.throws(() => parseAndroidFlags([...BASE_FLAGS, ...bad]), bad.join(' '));
});

test('androidUpdates: only a build with updates on and a brand with updates gets an Android checker config', () => {
  const brand = fixtureBrand({ updates: { ...FIXTURE_UPDATES, fetch: () => null, appVersion: '9.9.9' } });
  const on = parseAndroidFlags([...BASE_FLAGS, '--version-code=40103', '--updates=true']);
  const off = parseAndroidFlags([...BASE_FLAGS, '--version-code=40103', '--updates=false']);
  assert.deepEqual(androidUpdates(brand, on), { ...FIXTURE_UPDATES, versionCode: 40103, platform: 'android' });
  assert.equal(androidUpdates(brand, off), null);
  assert.equal(androidUpdates(fixtureBrand(), on), null);
});

test('--updates=false gives the host updates: null: no update channel crosses the bridge', async (t) => {
  const dataDir = await tempDir();
  const { call, host } = await start(t, MODES['tox-like'], {
    argv: [`--data-dir=${dataDir}`, '--native-lib-dir=/l', '--version-code=40103', '--updates=false'], updates: FIXTURE_UPDATES,
  });
  assert.deepEqual(host.channels.filter((c) => c.startsWith('updates:')), []);
  assert.deepEqual(await call('updates:read'), { ok: false, error: 'unknown channel' });
  assert.deepEqual((await fs.promises.readdir(dataDir)).filter((name) => name.startsWith('update')), []);
});

test('--updates=true: the PIN screen reads and writes the update settings while locked, and nothing is ready', async (t) => {
  const dataDir = await tempDir();
  const { call } = await start(t, MODES['tox-like'], {
    argv: [`--data-dir=${dataDir}`, '--native-lib-dir=/l', '--version-code=40103', '--updates=true'], updates: FIXTURE_UPDATES,
  });
  assert.deepEqual(await call('updates:read'), {
    ok: true, value: {
      settings: { asked: false, on: false, testBuilds: false }, install: 'lock', page: new URL(FIXTURE_UPDATES.release).origin, current: '0.4.1', offer: null, newestSeen: null, ready: null,
    },
  });
  const settings = { asked: true, on: true, testBuilds: false };
  assert.deepEqual(await call('updates:write', { settings }), { ok: true, value: true });
  assert.deepEqual((await call('updates:read')).value.settings, settings);
  await call('profile:create', undefined, createSecret('right-pin-1', 'right-pin-1'));
  assert.equal((await call('updates:write', { settings: { ...settings, on: false } })).ok, false);
  await call('session:lock');
  assert.deepEqual((await call('updates:read')).value, {
    settings, install: 'lock', page: new URL(FIXTURE_UPDATES.release).origin, current: '0.4.1', offer: null, newestSeen: null, ready: null,
  });
});

test('runAndroidNode refuses a malformed brand before it touches the bridge', async () => {
  const side = fakeBridge();
  await assert.rejects(runAndroidNode({ ...fixtureBrand(), bridgeName: 'window.top' }, { argv: ['--data-dir=/d', '--native-lib-dir=/l'], bridge: side.bridge }), TypeError);
  assert.equal(side.listening(), false);
});

test('runAndroidNode stops before any driver, profile or bridge when the crypto self-test fails, and reports it once', async () => {
  const side = fakeBridge();
  const created = [];
  const reported = [];
  const wrong = new Error('wrong answers');
  const result = await runAndroidNode(fixtureBrand({ created }), {
    argv: ['--data-dir=/no/such/dir', '--native-lib-dir=/l'],
    bridge: side.bridge,
    knownAnswers: async () => { throw wrong; },
    selfTestFailed: (error) => reported.push(error),
  });
  assert.equal(result, null);
  assert.deepEqual(reported, [wrong]);
  assert.deepEqual(created, []);
  assert.equal(side.listening(), false);
  assert.deepEqual(side.events, []);
});

test('a failed self-test ends Node with its own exit code, which no Node failure uses, and the reason only in the log', (t) => {
  const logged = t.mock.method(console, 'error', () => {});
  const before = process.exitCode;
  t.after(() => { process.exitCode = before; });
  reportSelfTestFailure(new Error('wrong answers (AES-256-GCM seal)'));
  assert.equal(process.exitCode, SELF_TEST_FAILED_EXIT_CODE);
  process.exitCode = before;
  assert.deepEqual(logged.mock.calls.map((c) => c.arguments), [['wrong answers (AES-256-GCM seal)']]);
  assert.ok(SELF_TEST_FAILED_EXIT_CODE > 14 && SELF_TEST_FAILED_EXIT_CODE < 128, 'outside Node\'s own exit codes and the signal range');
});

test('the Node entry ends without a throw after a failed self-test, so node::Start returns the exit code to NodeRuntime', () => {
  const run = fs.readFileSync(fileURLToPath(new URL('../../android/node/run.js', import.meta.url)), 'utf8');
  assert.doesNotMatch(run, /process\.exit\(/, 'process.exit would end the whole app process before Kotlin sees the code');
});

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: a brand without network gets one driver set, with the data dir, no network flags and the native library dir`, async (t) => {
    const { created, dataDir, call } = await start(t, makeNet);
    assert.deepEqual(created, [{ dataDir, network: {}, nativeLibDir: '/data/app/lib/arm64' }]);
    const state = (await call('app:state')).value;
    assert.equal('halves' in state, false);
  });

  test(`${mode}: a brand with network gets a Direct set and a Tor set, and the PIN screen's half picks one without a restart`, async (t) => {
    const flagsSeen = [];
    const { created, dataDir, call } = await start(t, makeNet, {
      network: (flags) => {
        flagsSeen.push(flags);
        return { status: { mode: 'tor', proxy: '127.0.0.1:9050' }, probe: async () => false };
      },
    });
    assert.deepEqual(created, [
      { dataDir, network: {}, nativeLibDir: '/data/app/lib/arm64' },
      { dataDir, network: { tor: true }, nativeLibDir: '/data/app/lib/arm64' },
    ]);
    assert.deepEqual(flagsSeen, [{ tor: true }]);
    const state = (await call('app:state')).value;
    assert.deepEqual(state.halves, ['direct', 'tor']);
    assert.equal(state.half, 'direct');
    assert.deepEqual(await call('profile:create', { half: 'tor' }, createSecret('right-pin-1', 'right-pin-1')), { ok: true, value: true });
    let overview = (await call('chat:overview')).value;
    assert.equal(overview.half, 'tor');
    assert.deepEqual(overview.network, { mode: 'tor', proxy: '127.0.0.1:9050', reachable: false });
    await call('session:lock');
    assert.deepEqual(await call('profile:unlock', { half: 'direct' }, utf8('right-pin-1')), { ok: true, value: true });
    overview = (await call('chat:overview')).value;
    assert.equal(overview.half, 'direct');
    assert.deepEqual(overview.network, { mode: 'direct', proxy: null, reachable: null });
  });

  test(`${mode}: channels cross the bridge, PINs only as native bytes, and the room's key goes through the Keystore`, async (t) => {
    const { call, keystore, listening } = await start(t, makeNet);
    assert.ok(listening());
    const { ok, value: { networkTerms, ...locked } } = await call('app:state');
    assert.equal(ok, true);
    assert.deepEqual(locked, {
      hasProfiles: false, unlocked: false, credentials: 'native', profileCount: 0, screenLockAtUnlock: false, bindingIds: [0],
      roomScreenLock: { on: false, pending: false, toggles: true }, scanner: 'native', imageSave: 'native',
    });
    assert.deepEqual(networkTerms?.map((n) => [n.id, n.address]), mode === 'simplex-like' ? [['simplex', NETWORK_TERMS.simplex.address]] : undefined);
    assert.deepEqual(await call('profile:create', { pin: 'right-pin-1', confirm: 'right-pin-1' }), { ok: false, error: 'invalid request' });
    assert.deepEqual(await call('profile:create', undefined, createSecret('right-pin-1', 'right-pin-1')), { ok: true, value: true });
    assert.ok(keystore.calls.some(([op]) => op === KEY_OPS.wrap));
    assert.equal((await call('chat:overview')).ok, true);
    assert.deepEqual(await call('nope'), { ok: false, error: 'unknown channel' });
  });

  test(`${mode}: a Tor-half network status carries no setOn, and the native screens are on`, async (t) => {
    const { call } = await start(t, makeNet, {
      network: () => ({ status: { mode: 'tor', proxy: '127.0.0.1:9050' }, probe: async () => true }),
    });
    await call('profile:create', { half: 'tor' }, createSecret('right-pin-1', 'right-pin-1'));
    const { network } = (await call('chat:overview')).value;
    assert.equal('setOn' in network, false);
    assert.equal(network.mode, 'tor');
    const state = (await call('app:state')).value;
    assert.equal(state.unlocked, true);
    assert.equal(state.credentials, 'native');
    assert.equal(state.scanner, 'native');
  });
}

test('a two-driver build sizes the image request cap by the largest driver, whichever comes first', async (t) => {
  const tox = createFakeDriverNetwork({ id: 'tox', recordBytes: 4096, prefix: 'tox' });
  const simplex = createFakeDriverNetwork({
    id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text', prefix: 'simplex',
  });
  const toxChars = imageJsonChars(imageMaxBytes(tox.driver));
  const simplexChars = imageJsonChars(imageMaxBytes(simplex.driver));
  assert.ok(toxChars > simplexChars);
  const side = fakeBridge();
  const host = await runAndroidNode({
    ...fixtureBrand(),
    drivers: [simplex, tox].map((net) => ({ id: net.driver.id, create: () => net.driver })),
  }, { argv: [`--data-dir=${await tempDir()}`, '--native-lib-dir=/l'], bridge: side.bridge });
  t.after(() => host.close());
  await side.call('profile:create', undefined, createSecret('right-pin-1', 'right-pin-1'));
  const overSimplex = await side.call('image:send', { contactId: 'nobody', bytes: 'A'.repeat(simplexChars) });
  assert.notEqual(overSimplex.error, 'invalid request');
  assert.deepEqual(await side.call('image:send', { contactId: 'nobody', bytes: 'A'.repeat(toxChars) }), { ok: false, error: 'invalid request' });
});

test('an unlock across the bridge gives one set of overview fields under either PIN, and no event names duress', async (t) => {
  const makeNet = MODES['tox-like'];
  const framedChange = () => {
    const cur = utf8('normal-pin-1');
    const duress = utf8('duress-pin-1');
    return new Uint8Array([cur.length >> 8, cur.length & 0xff, ...cur, 0, 0, ...duress]);
  };
  const replies = [];
  for (const pin of ['duress-pin-1', 'normal-pin-1']) {
    const dataDir = await tempDir();
    const hardware = createFakeHardware();
    const device = { hardware, keystore: fakeKeystoreBridge(null, { shared: hardware.keys }) };
    const first = await start(t, makeNet, { argv: [`--data-dir=${dataDir}`, '--native-lib-dir=/l'], device });
    await first.call('profile:create', undefined, createSecret('normal-pin-1', 'normal-pin-1'));
    assert.deepEqual(await first.call('profile:change-credentials', { duressMode: 'set' }, framedChange()), { ok: true, value: true });
    await first.host.close();
    const side = await start(t, makeNet, { argv: [`--data-dir=${dataDir}`, '--native-lib-dir=/l'], device });
    replies.push(await side.call('profile:unlock', undefined, utf8(pin)));
    const overview = (await side.call('chat:overview')).value;
    replies.push(Object.keys(overview).sort());
    replies.push(overview.capabilities);
    assert.ok(!side.events.some((e) => JSON.stringify(e).toLowerCase().includes('duress')));
    await side.host.close();
  }
  assert.deepEqual(replies[0], { ok: true, value: true });
  assert.deepEqual(replies.slice(0, 3), replies.slice(3));
});

for (const [mode, makeNet] of modesFor('media')) {
  test(`${mode}: image:send gets the driver's image cap`, async (t) => {
    const { call, net } = await start(t, makeNet);
    await call('profile:create', undefined, createSecret('right-pin-1', 'right-pin-1'));
    const cap = imageJsonChars(imageMaxBytes(net.driver));
    const overCap = { contactId: 'nobody', bytes: 'A'.repeat(cap) };
    assert.deepEqual(await call('image:send', overCap), { ok: false, error: 'invalid request' });
    const underCap = { contactId: 'nobody', bytes: 'AAAA' };
    assert.notEqual((await call('image:send', underCap)).error, 'invalid request');
  });
}

test('with a bundled tor the Tor drivers are built on its port and the host holds the provider', async (t) => {
  const created = [];
  const asked = [];
  const dataDir = await tempDir();
  const side = fakeBridge();
  const network = (flags) => ({ status: { mode: flags.tor || flags.proxy ? 'tor' : 'direct', proxy: flags.proxy ?? (flags.tor ? '127.0.0.1:9050' : null) }, probe: async () => false });
  const tor = { start: async () => {}, stop: async () => {}, onExit() {}, status: () => ({ running: false, bootstrap: 0, versionWarning: false }) };
  const pastedBridges = createPastedBridges();
  const host = await runAndroidNode(fixtureBrand({ created, network }), {
    argv: [`--data-dir=${dataDir}`, '--native-lib-dir=/data/app/lib/arm64'],
    bridge: side.bridge,
    bundledTor: async (brand, options) => {
      asked.push(options);
      return {
        available: true, flags: { proxy: '127.0.0.1:40123' }, tor, pastedBridges,
      };
    },
  });
  t.after(() => host.close());
  assert.deepEqual(asked, [{ dataDir, nativeLibDir: '/data/app/lib/arm64' }]);
  assert.deepEqual(created.map((options) => options.network), [{}, { proxy: '127.0.0.1:40123' }]);
  const read = await host.handlers['tor:read']();
  assert.equal(read.value.available, true);
  assert.equal(read.value.active, true);
  assert.deepEqual(read.value.pasted, { count: 0, kinds: [] });
  assert.equal((await host.handlers['tor:bridge-set']({ text: 'obfs4 192.0.2.80:443' })).ok, true);
  assert.deepEqual(pastedBridges.view(), { count: 1, kinds: ['obfs4'] });
  assert.equal((await host.handlers['app:state']()).value.half, 'tor');
});

test('without tor files the Android Tor drivers keep the external default', async (t) => {
  const created = [];
  const network = (flags) => ({ status: { mode: 'tor', proxy: '127.0.0.1:9050' }, probe: async () => false });
  const { host } = await start(t, MODES['tox-like'], { network });
  const read = await host.handlers['tor:read']();
  assert.deepEqual([read.value.available, read.value.active], [false, false]);
  assert.equal(read.value.pasted, null);
  assert.equal(created.length, 0);
});

test('the PIN screen reads the binding ids before the PIN, and a PIN bound once per listed id creates and unlocks a room across the bridge', async (t) => {
  const { call } = await start(t, MODES['tox-like']);
  const ids = (await call('app:state')).value.bindingIds;
  assert.deepEqual(ids, [0]);
  const bound = (pin) => utf8(`bound 0 ${pin}`);
  const frame = (...fields) => {
    const out = [];
    fields.forEach((f, i) => {
      if (i < fields.length - 1) out.push(f.length >> 8, f.length & 0xff);
      out.push(...f);
    });
    return new Uint8Array(out);
  };
  assert.deepEqual(await call('profile:create', { bindings: ids }, frame(bound('pin-one-1'), bound('pin-one-1'))), { ok: true, value: true });
  assert.deepEqual(await call('session:lock'), { ok: true, value: true });
  assert.deepEqual(await call('profile:unlock', { bindings: ids }, bound('wrong-pin-1')), { ok: true, value: false });
  assert.deepEqual(await call('profile:unlock', { bindings: ids }, bound('pin-one-1')), { ok: true, value: true });
});

const boundFrame = (pin, ids, copies = 1) => {
  const fields = Array.from({ length: copies }, () => ids.map((id) => utf8(`bound ${id} ${pin}`))).flat();
  const out = [];
  fields.forEach((f, i) => {
    if (i < fields.length - 1) out.push(f.length >> 8, f.length & 0xff);
    out.push(...f);
  });
  return new Uint8Array(out);
};

test('the screen-lock switch over the bridge toggles the room binding: no profile needed, a fresh key with per-use authentication, the ids to bind follow it, and a second toggle while one is pending goes back', async (t) => {
  const { call, keystore } = await start(t, MODES['tox-like']);
  assert.deepEqual(await call('profile:rekey', { profiles: 0, screenLock: true }, new Uint8Array(0)), { ok: true, value: true });
  assert.equal(keystore.device.get('bind-1').perUseAuth, true);
  let state = (await call('app:state')).value;
  assert.deepEqual([state.bindingIds, state.roomScreenLock, state.newBindingId], [[1], { on: true, pending: false, toggles: true }, undefined]);
  assert.equal(state.screenLockAtUnlock, false, 'id 0 keeps the old setting\'s alias');
  assert.deepEqual(await call('profile:rekey', { profiles: 0, screenLock: true }, new Uint8Array(0)), { ok: false, error: 'Nothing to change.' });

  assert.deepEqual(await call('profile:create', { bindings: [1] }, boundFrame('pin-one-1', [1], 2)), { ok: true, value: true });
  assert.deepEqual(await call('profile:binding-ids'), { ok: true, value: { bindingIds: [1] } });
  assert.deepEqual(await call('profile:rekey', { profiles: 0, screenLock: false }, new Uint8Array(0)), { ok: true, value: true });
  assert.deepEqual((await call('app:state')).value.roomScreenLock, { on: false, pending: true, toggles: true });
  assert.deepEqual(await call('profile:binding-ids'), { ok: true, value: { bindingIds: [1, 2], newBindingId: 2 } });
  await call('session:lock');

  state = (await call('app:state')).value;
  assert.deepEqual([state.bindingIds, state.newBindingId], [[1, 2], 2]);
  assert.deepEqual(await call('profile:rekey', { profiles: 0, screenLock: true }, new Uint8Array(0)), { ok: true, value: true });
  assert.equal(keystore.device.has('bind-3'), false, 'going back makes no key');
  state = (await call('app:state')).value;
  assert.deepEqual([state.bindingIds, state.newBindingId, state.roomScreenLock], [[1], undefined, { on: true, pending: false, toggles: true }]);
  assert.deepEqual(await call('profile:unlock', { bindings: [1] }, boundFrame('pin-one-1', [1])), { ok: true, value: true });
});

const roleFrame = (ids, ...pins) => {
  const fields = pins.flatMap((pin) => ids.map((id) => (pin === '' ? new Uint8Array(0) : utf8(`bound ${id} ${pin}`))));
  const out = [];
  fields.forEach((f, i) => {
    if (i < fields.length - 1) out.push(f.length >> 8, f.length & 0xff);
    out.push(...f);
  });
  return new Uint8Array(out);
};

for (const [opened, pin] of [['Login', 'login-pin-1'], ['Wipe', 'wipe-pin-1']]) {
  test(`after a screen-lock change, a ${opened} unlock moves the room and profile:binding-ids lists the old id too, so the keep screen binds under it`, async (t) => {
    const { call } = await start(t, MODES['tox-like']);
    assert.deepEqual(await call('profile:rekey', { profiles: 0, screenLock: true }, new Uint8Array(0)), { ok: true, value: true });
    assert.deepEqual(await call('profile:create', { bindings: [1] }, boundFrame('login-pin-1', [1], 2)), { ok: true, value: true });
    assert.deepEqual(await call('profile:change-credentials', { bindings: [1], duressMode: 'set' }, roleFrame([1], 'login-pin-1', '', 'wipe-pin-1')), { ok: true, value: true });
    assert.deepEqual(await call('profile:rekey', { profiles: 0, screenLock: false }, new Uint8Array(0)), { ok: true, value: true });
    await call('session:lock');
    assert.deepEqual((await call('app:state')).value.bindingIds, [1, 2]);

    assert.deepEqual(await call('profile:unlock', { bindings: [1, 2] }, boundFrame(pin, [1, 2])), { ok: true, value: true });
    assert.equal((await call('app:state')).value.keepWipePin, true);
    const ids = (await call('profile:binding-ids')).value;
    assert.deepEqual(ids, { bindingIds: [1, 2] });
    assert.deepEqual(await call('profile:keep-wipe-pin', { bindings: ids.bindingIds }, boundFrame('login-pin-1', ids.bindingIds)), { ok: true, value: false });
    const kept = await call('profile:keep-wipe-pin', { bindings: ids.bindingIds }, boundFrame('wipe-pin-1', ids.bindingIds));
    assert.deepEqual(kept, { ok: true, value: opened === 'Login' });
    assert.equal((await call('app:state')).value.keepWipePin, opened === 'Login' ? undefined : true);
    assert.deepEqual((await call('profile:binding-ids')).value, { bindingIds: opened === 'Login' ? [2] : [1, 2] });
  });
}

test('with rooms on, the re-key of older profiles is closed: a list of PINs is refused and nothing changes', async (t) => {
  const { call } = await start(t, MODES['tox-like']);
  assert.deepEqual(await call('profile:create', { bindings: [0] }, boundFrame('pin-one-1', [0], 2)), { ok: true, value: true });
  const entry = boundFrame('pin-one-1', [0, 0, 0]);
  assert.deepEqual(await call('profile:rekey', { profiles: 1, screenLock: true }, entry), { ok: false, error: 'invalid request' });
  assert.deepEqual((await call('app:state')).value.roomScreenLock, { on: false, pending: false, toggles: true });
});
