import test from 'node:test';
import assert from 'node:assert/strict';
import { imageMaxBytes, largestImageMaxBytes } from '../../src/engine/media.js';
import { createPastedBridges } from '../../src/tor/bridgeLine.js';
import {
  makeHost, png, twoDriverNets, until, withCapabilities, withSendGate,
} from '../desktop/helpers.mjs';
import {
  createDispatcher, encodeEvent, splitSecrets, splitBoundSecrets, imageJsonChars, MAX_JSON_CHARS,
} from '../../android/node/dispatch.js';
import { MODES, modesFor } from '../engine/helpers.mjs';
import { tempDir } from '../helpers.mjs';
import { networkTerms } from '../../src/text/networkTerms.js';
import { openSlotProfiles, createDesktopHost } from '../fast-kdf.mjs';
import { MEDIA_TEXT_PIECE_BYTES_FOR } from '../../lib/phoenician-core/js/core/media.js';

const utf8 = (s) => new TextEncoder().encode(s);
const zeroed = (bytes) => bytes.every((b) => b === 0);

function createSecret(pin, confirm) {
  const [p, c] = [utf8(pin), utf8(confirm)];
  const out = new Uint8Array(2 + p.length + c.length);
  out[0] = p.length >> 8;
  out[1] = p.length & 0xff;
  out.set(p, 2);
  out.set(c, 2 + p.length);
  return out;
}

function framed(...fields) {
  const parts = fields.map(utf8);
  const out = [];
  parts.forEach((p, i) => {
    if (i < parts.length - 1) out.push(p.length >> 8, p.length & 0xff);
    out.push(...p);
  });
  return new Uint8Array(out);
}

async function makeDispatch(t, net, { dataDir, ...options } = {}) {
  const events = [];
  const host = createDesktopHost({
    dataDir: dataDir ?? await tempDir(), drivers: [net.driver], send: (e) => events.push(e), unlockFailureDelayMs: 0, ...options,
  });
  t.after(() => host.close());
  return { dispatch: createDispatcher(host, { maxImageJsonChars: imageJsonChars(imageMaxBytes(net.driver)) }), events };
}

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: create and unlock with native PIN bytes; the secrets are wiped`, async (t) => {
    const { dispatch } = await makeDispatch(t, makeNet());
    assert.deepEqual(await dispatch('app:state', ''), { ok: true, value: { hasProfiles: false, unlocked: false } });

    const mismatch = createSecret('right-pin-1', 'right-pin-2');
    assert.match((await dispatch('profile:create', '', mismatch)).error, /do not match/);
    assert.ok(zeroed(mismatch));

    const secret = createSecret('right-pin-1', 'right-pin-1');
    assert.deepEqual(await dispatch('profile:create', '', secret), { ok: true, value: true });
    assert.ok(zeroed(secret));
    assert.equal((await dispatch('session:lock', '')).value, true);

    const wrong = utf8('wrong-pin-1');
    assert.deepEqual(await dispatch('profile:unlock', '', wrong), { ok: true, value: false });
    assert.ok(zeroed(wrong));
    const right = utf8('right-pin-1');
    assert.deepEqual(await dispatch('profile:unlock', '', right), { ok: true, value: true });
    assert.ok(zeroed(right));
    const { contacts, requests } = (await dispatch('chat:overview', '')).value;
    assert.deepEqual({ contacts, requests }, { contacts: [], requests: [] });
  });

  test(`${mode}: the WebView cannot create or unlock: PIN channels need a native secret`, async (t) => {
    const { dispatch } = await makeDispatch(t, makeNet());
    assert.equal((await dispatch('profile:create', JSON.stringify({ pin: 'right-pin-1', confirm: 'right-pin-1' }))).ok, false);
    assert.equal((await dispatch('app:state', '')).value.hasProfiles, false);
    await dispatch('profile:create', '', createSecret('right-pin-1', 'right-pin-1'));
    await dispatch('session:lock', '');
    assert.deepEqual(await dispatch('profile:unlock', JSON.stringify({ pin: 'right-pin-1' })), { ok: false, error: 'invalid request' });
    assert.equal((await dispatch('app:state', '')).value.unlocked, false);
  });

  test(`${mode}: a secret on any other channel is refused and wiped`, async (t) => {
    const { dispatch } = await makeDispatch(t, makeNet());
    const secret = utf8('right-pin-1');
    assert.equal((await dispatch('app:state', '', secret)).ok, false);
    assert.ok(zeroed(secret));
  });

  test(`${mode}: unknown channels, bad JSON and malformed create secrets are refused`, async (t) => {
    const { dispatch } = await makeDispatch(t, makeNet());
    for (const [channel, json, secret] of [
      ['nope', ''],
      ['__proto__', ''],
      ['constructor', ''],
      ['credentials:open', ''],
      ['scan:open', ''],
      [42, ''],
      ['chat:overview', '{not json'],
      ['chat:overview', 'x'.repeat(70000)],
      ['profile:create', '', new Uint8Array([0])],
      ['profile:create', '', new Uint8Array([0, 9, 1, 2])],
      ['profile:create', '', 'not bytes'],
    ]) {
      const result = await dispatch(channel, json, secret);
      assert.equal(result.ok, false, `${String(channel)} ${String(json).slice(0, 20)}`);
    }
  });

  test(`${mode}: a create beside an existing profile is refused and its secret wiped; New Identity then reports create`, async (t) => {
    const net = makeNet();
    const dataDir = await tempDir();
    const profiles = await openSlotProfiles(dataDir, { drivers: [net.driver] });
    (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
    await profiles.close();

    const { dispatch } = await makeDispatch(t, net, { dataDir });
    const secret = createSecret('duress-pin-1', 'duress-pin-1');
    assert.equal((await dispatch('profile:create', '', secret)).ok, false);
    assert.ok(zeroed(secret));
    assert.deepEqual(await dispatch('app:state', ''), { ok: true, value: { hasProfiles: true, unlocked: false } });

    await dispatch('profile:unlock', '', utf8('normal-pin-1'));
    assert.notEqual((await dispatch('profile:new-identity', '', utf8('normal-pin-1'))).value, false);
    assert.deepEqual(await dispatch('app:state', ''), { ok: true, value: { hasProfiles: false, unlocked: false, create: true } });
  });

  test(`${mode}: profile:change-credentials needs a native secret, rejects bad framing and wipes every secret`, async (t) => {
    const { dispatch } = await makeDispatch(t, makeNet(), { nativeCredentials: true });
    await dispatch('profile:create', '', createSecret('right-pin-1', 'right-pin-1'));

    assert.equal((await dispatch('profile:change-credentials', JSON.stringify({ duressMode: 'remove' }))).error, 'invalid request');
    for (const bad of [new Uint8Array([0, 200, 1]), new Uint8Array([0, 1, 7, 0, 50])]) {
      assert.equal((await dispatch('profile:change-credentials', JSON.stringify({ duressMode: 'remove' }), bad)).error, 'invalid request');
      assert.ok(zeroed(bad));
    }
    const tooMany = framed('right-pin-1', 'newer-pin-2', 'duress-9');
    assert.equal((await dispatch('profile:change-credentials', JSON.stringify({ duressMode: 'remove' }), tooMany)).error, 'invalid request');
    assert.ok(zeroed(tooMany));

    const secret = framed('right-pin-1', '', 'duress-9');
    assert.deepEqual(await dispatch('profile:change-credentials', JSON.stringify({ duressMode: 'set' }), secret), { ok: true, value: true });
    assert.ok(zeroed(secret));

    await dispatch('session:lock', '');
    assert.equal((await dispatch('profile:unlock', '', utf8('duress-9'))).value, true);
  });

  test(`${mode}: the duress screen's set and remove, with no normal PIN: set opens the duress branch, remove stops it, a wrong current PIN waits the unlock delay`, async (t) => {
    const failureDelayMs = 437;
    const { dispatch } = await makeDispatch(t, makeNet(), { nativeCredentials: true, unlockFailureDelayMs: failureDelayMs });
    await dispatch('profile:create', '', createSecret('right-pin-1', 'right-pin-1'));
    const address = (await dispatch('chat:address', '')).value;
    const delays = [];
    const realTimeout = globalThis.setTimeout;
    t.mock.method(globalThis, 'setTimeout', function recordedTimeout(fn, ms, ...rest) {
      delays.push(ms);
      return realTimeout.call(this, fn, ms, ...rest);
    });
    const duressScreen = async (duressMode, current, duress) => {
      const secret = framed(current, '', duress);
      const reply = await dispatch('profile:change-credentials', JSON.stringify({ duressMode }), secret);
      assert.ok(zeroed(secret));
      return reply;
    };
    const unlockAfterLock = async (pin) => {
      await dispatch('session:lock', '');
      return (await dispatch('profile:unlock', '', utf8(pin))).value;
    };

    for (const [duressMode, duress] of [['set', 'duress-9'], ['remove', '']]) {
      delays.length = 0;
      assert.deepEqual(await duressScreen(duressMode, 'wrong-pin-1', duress), { ok: true, value: false }, duressMode);
      assert.ok(delays.includes(failureDelayMs), duressMode);
    }

    delays.length = 0;
    assert.deepEqual(await duressScreen('set', 'right-pin-1', 'duress-9'), { ok: true, value: true });
    assert.equal(delays.includes(failureDelayMs), false);
    assert.equal(await unlockAfterLock('right-pin-1'), true);
    assert.equal((await dispatch('chat:address', '')).value, address);

    assert.deepEqual(await duressScreen('remove', 'right-pin-1', ''), { ok: true, value: true });
    assert.equal(await unlockAfterLock('duress-9'), false);
    assert.equal((await dispatch('profile:unlock', '', utf8('right-pin-1'))).value, true);
    assert.equal((await dispatch('chat:address', '')).value, address);

    assert.deepEqual(await duressScreen('set', 'right-pin-1', 'duress-9'), { ok: true, value: true });
    assert.equal(await unlockAfterLock('duress-9'), true);
    assert.notEqual((await dispatch('chat:address', '')).value, address);
  });

  test(`${mode}: profile:new-identity needs a native secret, wipes it, and deletes the profile on the right PIN`, async (t) => {
    const { dispatch } = await makeDispatch(t, makeNet(), { nativeCredentials: true });
    await dispatch('profile:create', '', createSecret('right-pin-1', 'right-pin-1'));

    assert.equal((await dispatch('profile:new-identity', JSON.stringify({ pin: 'right-pin-1' }))).error, 'invalid request');
    const wrong = utf8('wrong-pin-9');
    assert.deepEqual(await dispatch('profile:new-identity', '', wrong), { ok: true, value: false });
    assert.ok(zeroed(wrong));
    assert.equal((await dispatch('app:state', '')).value.unlocked, true);

    const right = utf8('right-pin-1');
    const reply = await dispatch('profile:new-identity', '', right);
    assert.equal(reply.ok, true);
    assert.notEqual(reply.value, false);
    assert.ok(zeroed(right));
    const state = (await dispatch('app:state', '')).value;
    assert.equal(state.hasProfiles, false);
    assert.equal(state.unlocked, false);
  });
}

test('profile:create hands the host the JSON switches and half beside the PIN pair, and the PINs come only from the secret', async () => {
  const seen = [];
  const host = {
    channels: ['profile:create'],
    handlers: {
      'profile:create': async (arg) => {
        const text = (b) => new TextDecoder().decode(b);
        seen.push({
          keys: Object.keys(arg).sort(), pin: text(arg.pin), confirm: text(arg.confirm), switches: arg.switches, half: arg.half,
        });
        return { ok: true, value: true };
      },
    },
  };
  const dispatch = createDispatcher(host);
  const switches = { tox: true, simplex: true };
  const json = JSON.stringify({
    switches, half: 'tor', pin: 'json-pin-1', confirm: 'json-pin-1',
  });
  assert.deepEqual(await dispatch('profile:create', json, createSecret('right-pin-1', 'right-pin-1')), { ok: true, value: true });
  assert.deepEqual(await dispatch('profile:create', '', createSecret('right-pin-1', 'right-pin-1')), { ok: true, value: true });
  const keys = ['confirm', 'half', 'pin', 'switches'];
  assert.deepEqual(seen, [
    {
      keys, pin: 'right-pin-1', confirm: 'right-pin-1', switches, half: 'tor',
    },
    {
      keys, pin: 'right-pin-1', confirm: 'right-pin-1', switches: undefined, half: undefined,
    },
  ]);
});

test('profile:unlock hands the host the JSON half beside the PIN, and the PIN comes only from the secret', async () => {
  const seen = [];
  const host = {
    channels: ['profile:unlock'],
    handlers: {
      'profile:unlock': async (arg) => {
        seen.push({ keys: Object.keys(arg).sort(), pin: new TextDecoder().decode(arg.pin), half: arg.half });
        return { ok: true, value: true };
      },
    },
  };
  const dispatch = createDispatcher(host);
  assert.deepEqual(await dispatch('profile:unlock', JSON.stringify({ half: 'direct', pin: 'json-pin-1' }), utf8('right-pin-1')), { ok: true, value: true });
  assert.deepEqual(await dispatch('profile:unlock', '', utf8('right-pin-1')), { ok: true, value: true });
  assert.deepEqual(seen, [
    { keys: ['half', 'pin'], pin: 'right-pin-1', half: 'direct' },
    { keys: ['half', 'pin'], pin: 'right-pin-1', half: undefined },
  ]);
});

for (const [mode, makeNet] of modesFor()) {
  test(`${mode}: the half reaches a two-half host through the dispatcher, and a half that is not one is refused there`, async (t) => {
    const net = makeNet();
    const opened = [];
    const loggedSet = (half) => [{ ...net.driver, open: (context) => { opened.push(half); return net.driver.open(context); } }];
    const host = createDesktopHost({
      dataDir: await tempDir(),
      drivers: loggedSet('direct'),
      torDrivers: loggedSet('tor'),
      torProbe: async () => false,
      send: () => {},
      unlockFailureDelayMs: 0,
    });
    t.after(() => host.close());
    const dispatch = createDispatcher(host);
    for (const half of [1, ['tor'], { tor: true }, 'onion']) {
      assert.deepEqual(await dispatch('profile:create', JSON.stringify({ half }), createSecret('right-pin-1', 'right-pin-1')), { ok: false, error: 'invalid half' });
    }
    assert.deepEqual(await dispatch('profile:create', JSON.stringify({ half: 'tor' }), createSecret('right-pin-1', 'right-pin-1')), { ok: true, value: true });
    assert.equal((await dispatch('chat:overview', '')).value.half, 'tor');
    await dispatch('session:lock', '');
    assert.deepEqual(await dispatch('profile:unlock', JSON.stringify({ half: 7 }), utf8('right-pin-1')), { ok: false, error: 'invalid half' });
    assert.deepEqual(await dispatch('profile:unlock', JSON.stringify({ half: 'direct' }), utf8('right-pin-1')), { ok: true, value: true });
    assert.equal((await dispatch('chat:overview', '')).value.half, 'direct');
    assert.deepEqual(opened, ['tor', 'direct']);
  });
}

test('profile:create switches reach a two-driver host through the dispatcher', async (t) => {
  const host = createDesktopHost({
    dataDir: await tempDir(),
    drivers: [MODES['tox-like']().driver, MODES['simplex-like']().driver],
    switches: { tox: false, simplex: true },
    send: () => {},
    unlockFailureDelayMs: 0,
  });
  t.after(() => host.close());
  const dispatch = createDispatcher(host);
  const json = JSON.stringify({ switches: { tox: true, simplex: true } });
  assert.deepEqual(await dispatch('profile:create', json, createSecret('right-pin-1', 'right-pin-1')), { ok: true, value: true });
  assert.deepEqual((await dispatch('chat:overview', '')).value.transports.map(({ id }) => id), ['tox', 'simplex']);
});

test('splitSecrets: length-prefixed fields with the last one as the rest; create framing unchanged', () => {
  const text = (b) => new TextDecoder().decode(b);
  assert.deepEqual(splitSecrets(framed('cur', '', 'duress'), 3).map(text), ['cur', '', 'duress']);
  assert.deepEqual(splitSecrets(createSecret('pin-1', 'pin-2'), 2).map(text), ['pin-1', 'pin-2']);
  assert.equal(splitSecrets(new Uint8Array([0, 9, 1, 2]), 3), null);
  assert.equal(splitSecrets(new Uint8Array([0]), 2), null);
});

test('imageJsonChars keeps both apps\' caps: 512 KB for 256 KB images, 128 KB for 64 KB, 64 KB without images', () => {
  assert.equal(imageJsonChars(262_144), 512 * 1024);
  assert.equal(imageJsonChars(65_536), 128 * 1024);
  assert.equal(imageJsonChars(null), MAX_JSON_CHARS);
  assert.equal(imageJsonChars(0), MAX_JSON_CHARS);
});

function stubHost() {
  const seen = [];
  const echo = async (arg) => {
    seen.push(arg && typeof arg === 'object' ? { ...arg, bytes: arg.bytes instanceof Uint8Array ? Uint8Array.from(arg.bytes) : arg.bytes } : arg);
    return { ok: true, value: true };
  };
  return { seen, host: { channels: ['image:send', 'chat:send'], handlers: { 'image:send': echo, 'chat:send': echo } } };
}

test('image:send takes the bytes as base64 and hands the host a Uint8Array', async () => {
  const { seen, host } = stubHost();
  const dispatch = createDispatcher(host, { maxImageJsonChars: imageJsonChars(262_144) });
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]);
  const json = JSON.stringify({ contactId: 'c1', bytes: Buffer.from(bytes).toString('base64'), extra: 'dropped' });
  assert.deepEqual(await dispatch('image:send', json), { ok: true, value: true });
  assert.deepEqual(seen, [{ contactId: 'c1', bytes }]);
  assert.ok(seen[0].bytes instanceof Uint8Array);
});

for (const maxBytes of [262_144, 65_536]) {
  test(`image:send refuses anything but base64 and only it may exceed 64 KB of JSON (${maxBytes}-byte images)`, async () => {
    const { seen, host } = stubHost();
    const maxImageJsonChars = imageJsonChars(maxBytes);
    const dispatch = createDispatcher(host, { maxImageJsonChars });
    for (const bytes of ['not base64!', 'abc', { 0: 1 }, [1, 2], null]) {
      assert.deepEqual(await dispatch('image:send', JSON.stringify({ contactId: 'c1', bytes })), { ok: false, error: 'invalid request' }, JSON.stringify(bytes));
    }
    const big = Buffer.alloc(maxBytes, 7).toString('base64');
    assert.equal((await dispatch('image:send', JSON.stringify({ contactId: 'c1', bytes: big }))).ok, true);
    assert.equal(seen.at(-1).bytes.length, maxBytes);
    assert.equal((await dispatch('chat:send', JSON.stringify({ contactId: 'c1', text: 'x'.repeat(70 * 1024) }))).ok, false);
    assert.equal((await dispatch('image:send', 'x'.repeat(maxImageJsonChars + 1))).ok, false);
  });
}

test('without a cap, image:send gets the ordinary 64 KB', async () => {
  const { host } = stubHost();
  const dispatch = createDispatcher(host);
  const big = Buffer.alloc(65_536, 7).toString('base64');
  assert.equal((await dispatch('image:send', JSON.stringify({ contactId: 'c1', bytes: big }))).ok, false);
});

test('events cross the bridge with their bytes as base64, and nothing else changes', () => {
  const bytes = new Uint8Array([1, 2, 3, 250]);
  assert.deepEqual(JSON.parse(encodeEvent({
    type: 'image:data', contactId: 'c1', id: 'x', mime: 'image/png', bytes,
  })), {
    type: 'image:data', contactId: 'c1', id: 'x', mime: 'image/png', bytes: 'AQID+g==',
  });
  assert.equal(encodeEvent({ type: 'message', text: 'hi' }), JSON.stringify({ type: 'message', text: 'hi' }));
});

test('app:state networks carry the brand\'s labels on Android, and nothing else changes', async (t) => {
  const host = createDesktopHost({
    dataDir: await tempDir(),
    drivers: [MODES['tox-like']().driver, MODES['simplex-like']().driver],
    switches: { tox: false, simplex: true },
    send: () => {},
    unlockFailureDelayMs: 0,
  });
  t.after(() => host.close());
  const plain = await host.handlers['app:state']();
  const dispatch = createDispatcher(host, { networkLabels: { tox: 'Tox', simplex: 'SimpleX' } });
  const labelled = await dispatch('app:state', '');
  assert.deepEqual(labelled.value.networks.map(({ id, label }) => [id, label]), [['tox', 'Tox'], ['simplex', 'SimpleX']]);
  assert.deepEqual(labelled.value.networks.map(({ label, ...rest }) => rest), plain.value.networks);
  assert.deepEqual({ ...labelled.value, networks: null }, { ...plain.value, networks: null });
  assert.deepEqual((await createDispatcher(host, { networkLabels: {} })('app:state', '')).value.networks.map(({ label }) => label), ['tox', 'simplex']);
  assert.deepEqual(await dispatch('profile:create', '', createSecret('right-pin-1', 'right-pin-1')), { ok: true, value: true });
  assert.equal((await dispatch('app:state', '')).value.networks, undefined);
});

test('app:state carries the network conditions of use while locked, for the create screen, and not once unlocked', async (t) => {
  const host = createDesktopHost({
    dataDir: await tempDir(),
    drivers: [MODES['tox-like']().driver, MODES['simplex-like']().driver],
    switches: { tox: true, simplex: true },
    send: () => {},
    unlockFailureDelayMs: 0,
  });
  t.after(() => host.close());
  const terms = [{ id: 'simplex', ...networkTerms('simplex', 'SimpleX') }];
  const dispatch = createDispatcher(host, { networkLabels: { tox: 'Tox', simplex: 'SimpleX' }, networkTerms: terms });
  const locked = (await dispatch('app:state', '')).value;
  assert.deepEqual(locked.networkTerms, terms);
  assert.equal(locked.networkTerms[0].address, 'https://github.com/simplex-chat/simplex-chat/blob/stable/PRIVACY.md');
  assert.equal((await createDispatcher(host)('app:state', '')).value.networkTerms, undefined, 'a brand without such a network carries none');
  assert.deepEqual(await dispatch('profile:create', '', createSecret('right-pin-1', 'right-pin-1')), { ok: true, value: true });
  assert.equal((await dispatch('app:state', '')).value.networkTerms, undefined);
});

test('two drivers, SimpleX-like pieces: image:send answers { id, total } over the bridge before any piece goes, then each sent count crosses as an event', async (t) => {
  const nets = twoDriverNets();
  const { gate, driver: gatedSimplex } = withSendGate(withCapabilities(nets.simplex.driver, { addById: false, reactions: false }));
  const drivers = [withCapabilities(nets.tox.driver, { invite: false, address: false }), gatedSimplex];
  const events = [];
  const alice = createDesktopHost({
    dataDir: await tempDir(), drivers, send: (e) => events.push(JSON.parse(encodeEvent(e))), unlockFailureDelayMs: 0,
  });
  t.after(() => alice.close());
  const bob = await makeHost(t, nets.simplex, { drivers: [nets.tox.driver, nets.simplex.driver] });
  const dispatch = createDispatcher(alice, { maxImageJsonChars: imageJsonChars(largestImageMaxBytes(drivers)) });
  const quiet = async () => {
    for (let round = 0; round < 50; round += 1) {
      await nets.settle();
      await Promise.all([alice.idle(), bob.host.idle()]);
    }
  };
  const answer = async (channel, arg) => {
    const reply = JSON.parse(JSON.stringify(await dispatch(channel, arg === undefined ? '' : JSON.stringify(arg))));
    assert.equal(reply.ok, true, `${channel}: ${reply.error}`);
    return reply.value;
  };
  assert.equal((await dispatch('profile:create', '', createSecret('alice-pin-1', 'alice-pin-1'))).ok, true);
  await bob.value('profile:create', { pin: 'bob-pin-1', confirm: 'bob-pin-1' });
  const { contact, link } = await answer('chat:invite', { name: 'Bob' });
  await bob.value('chat:connect', { link, name: 'Alice', transport: 'simplex' });
  await quiet();

  const bytes = png(8000);
  const pieces = Math.ceil(bytes.length / MEDIA_TEXT_PIECE_BYTES_FOR.simplex);
  gate.held = true;
  const reply = await answer('image:send', { contactId: contact.id, bytes: Buffer.from(bytes).toString('base64') });
  assert.deepEqual(Object.keys(reply).sort(), ['expiring', 'id', 'total']);
  assert.equal(reply.total, pieces);
  const sentCounts = () => events.filter((e) => e.type === 'image:progress' && e.sent !== undefined);
  assert.deepEqual(sentCounts(), []);
  await until(() => gate.waiting.length === 1, 'the announce waiting at the driver');
  gate.release();
  await quiet();
  assert.deepEqual(sentCounts(), Array.from({ length: pieces }, (_, i) => ({
    type: 'image:progress', contactId: contact.id, id: reply.id, sent: i + 1, total: pieces,
  })));
  assert.equal(bob.events.filter((e) => e.type === 'image:progress').at(-1).received, pieces);
});

for (const [mode, makeNet] of modesFor('media')) {
  test(`${mode}: a full-size image fits the driver's image cap as base64, and a larger request does not`, () => {
    const maxBytes = imageMaxBytes(makeNet().driver);
    const cap = imageJsonChars(maxBytes);
    assert.ok(cap >= Math.ceil(maxBytes / 3) * 4 + 1024);
    assert.ok(cap > MAX_JSON_CHARS);
  });
}

for (const [mode, makeNet] of Object.entries(MODES)) {
  test(`${mode}: an unlock over the bridge gives one answer under either PIN`, async (t) => {
    const net = makeNet();
    const dataDir = await tempDir();
    const profiles = await openSlotProfiles(dataDir, { drivers: [net.driver] });
    (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
    await profiles.close();

    const { dispatch, events } = await makeDispatch(t, net, { dataDir, rooms: false });
    const replies = [];
    for (const pin of ['duress-pin-1', 'normal-pin-1']) {
      replies.push(await dispatch('profile:unlock', '', utf8(pin)));
      replies.push(await dispatch('app:state', ''));
      await dispatch('session:lock', '');
    }
    assert.deepEqual(replies.slice(0, 2), replies.slice(2));
    assert.ok(!events.some((e) => JSON.stringify(e).toLowerCase().includes('duress')));
  });
}

test('image:export and vault:export answer their bytes over the bridge as the host gave them, and a refusal carries none', async () => {
  const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 9, 8, 7]);
  const seen = [];
  const answer = (reply) => async (arg) => {
    seen.push(arg);
    return reply;
  };
  const host = {
    channels: ['image:allow-export', 'image:export', 'vault:export'],
    handlers: {
      'image:allow-export': answer({ ok: true, value: { id: 'AAAAAAAAAAAAAAAAAAAAAA' } }),
      'image:export': answer({ ok: true, value: { mime: 'image/png', bytes } }),
      'vault:export': answer({ ok: false, error: 'refused' }),
    },
  };
  const dispatch = createDispatcher(host);
  const ref = { contactId: 'c1', imageId: 'AAAAAAAAAAAAAAAAAAAAAA' };
  assert.deepEqual(await dispatch('image:allow-export', JSON.stringify(ref)), { ok: true, value: { id: 'AAAAAAAAAAAAAAAAAAAAAA' } });
  const exported = await dispatch('image:export', JSON.stringify(ref));
  assert.deepEqual(JSON.parse(encodeEvent(exported)), { ok: true, value: { mime: 'image/png', bytes: Buffer.from(bytes).toString('base64') } });
  assert.deepEqual(await dispatch('vault:export', JSON.stringify({ vaultId: 'AAAAAAAAAAAAAAAAAAAAAA' })), { ok: false, error: 'refused' });
  assert.deepEqual(seen, [ref, ref, { vaultId: 'AAAAAAAAAAAAAAAAAAAAAA' }]);
});

test('tor settings cross the bridge as JSON while locked, never beside a secret, and an unlock request carries none', async (t) => {
  const { dispatch } = await makeDispatch(t, MODES['tox-like'](), { torAvailable: true });
  const chosen = { provider: 'external', bridge: 'obfs4', keepState: false };
  assert.deepEqual(await dispatch('tor:write', JSON.stringify({ settings: chosen })), { ok: true, value: true });
  assert.deepEqual((await dispatch('tor:read', '')).value, {
    settings: chosen, available: true, active: false, pasted: null,
  });
  const secret = utf8('right-pin-1');
  assert.equal((await dispatch('tor:write', JSON.stringify({ settings: chosen }), secret)).ok, false);
  assert.ok(zeroed(secret));
  assert.equal((await dispatch('tor:write', JSON.stringify({ settings: { ...chosen, bridge: 'webtunnel' } }))).ok, false);
  assert.deepEqual((await dispatch('tor:read', '')).value.settings, chosen);
});

test('a pasted bridge line crosses the bridge without a secret, and is refused beside one', async (t) => {
  const pastedBridges = createPastedBridges();
  const tor = { start: async () => {}, stop: async () => {}, onExit() {}, status: () => ({ running: false, bootstrap: 0, versionWarning: false }) };
  const { dispatch } = await makeDispatch(t, MODES['tox-like'](), { tor, pastedBridges });
  const text = JSON.stringify({ text: 'webtunnel 192.0.2.70:443 url=https://bridge.example.invalid/dispatch-path' });
  const secret = utf8('right-pin-1');
  assert.equal((await dispatch('tor:bridge-set', text, secret)).ok, false);
  assert.ok(zeroed(secret));
  assert.deepEqual(pastedBridges.view(), { count: 0, kinds: [] });
  assert.deepEqual(await dispatch('tor:bridge-set', text), { ok: true, value: true });
  assert.deepEqual((await dispatch('tor:read', '')).value.pasted, { count: 1, kinds: ['webtunnel'] });
  const clearSecret = utf8('right-pin-1');
  assert.equal((await dispatch('tor:bridge-clear', '', clearSecret)).ok, false);
  assert.ok(zeroed(clearSecret));
  assert.deepEqual(await dispatch('tor:bridge-clear', ''), { ok: true, value: true });
  assert.deepEqual(pastedBridges.view(), { count: 0, kinds: [] });
});

test('vault:from-devices and vault:from-devices-accept answer over the bridge as the host gave them', async () => {
  const id = 'a'.repeat(32);
  const listed = [{
    id, contactId: 'c1', name: 'Phone', mime: 'image/png', bytes: 5000,
  }];
  const seen = [];
  const answer = (reply) => async (arg) => {
    seen.push(arg);
    return reply;
  };
  const host = {
    channels: ['vault:from-devices', 'vault:from-devices-accept'],
    handlers: {
      'vault:from-devices': answer({ ok: true, value: listed }),
      'vault:from-devices-accept': answer({ ok: true, value: { code: 'VAULT_FULL' } }),
    },
  };
  const dispatch = createDispatcher(host);
  assert.deepEqual(JSON.parse(encodeEvent(await dispatch('vault:from-devices', ''))), { ok: true, value: listed });
  assert.deepEqual(await dispatch('vault:from-devices-accept', JSON.stringify({ id })), { ok: true, value: { code: 'VAULT_FULL' } });
  assert.deepEqual(seen.at(-1), { id });
});

test('with a list of binding ids each PIN field of the secret is one bound value per id; the host gets id 0\'s value as the PIN and every value by id, and the dispatcher wipes them all', async () => {
  const seen = [];
  const kept = [];
  const capture = (arg) => {
    const map = (m) => (m ? Object.fromEntries([...m].map(([id, v]) => [id, new TextDecoder().decode(v)])) : undefined);
    const text = (v) => (v instanceof Uint8Array ? new TextDecoder().decode(v) : v);
    const roles = arg.bound instanceof Map || arg.bound === undefined ? map(arg.bound) : Object.fromEntries(Object.entries(arg.bound).map(([k, m]) => [k, map(m)]));
    seen.push({
      pin: text(arg.pin), confirm: text(arg.confirm), current: text(arg.current), normal: text(arg.normal), duress: text(arg.duress), bound: roles,
    });
    for (const v of Object.values(arg)) if (v instanceof Uint8Array) kept.push(v);
    for (const m of arg.bound instanceof Map ? [arg.bound] : Object.values(arg.bound ?? {})) kept.push(...m.values());
    return { ok: true, value: true };
  };
  const channels = ['profile:unlock', 'profile:create', 'profile:change-credentials', 'profile:keep-wipe-pin', 'profile:new-identity'];
  const host = { channels, handlers: Object.fromEntries(channels.map((c) => [c, async (arg) => capture(arg)])) };
  const dispatch = createDispatcher(host);
  const bindings = JSON.stringify({ bindings: [3, 0] });
  await dispatch('profile:unlock', bindings, framed('b3', 'b0'));
  await dispatch('profile:create', bindings, framed('p3', 'p0', 'c3', 'c0'));
  await dispatch('profile:change-credentials', JSON.stringify({ bindings: [3, 0], duressMode: 'keep' }), framed('k3', 'k0', 'n3', 'n0', '', ''));
  await dispatch('profile:keep-wipe-pin', bindings, framed('w3', 'w0'));
  assert.deepEqual(seen, [
    { pin: 'b0', bound: { 3: 'b3', 0: 'b0' } },
    { pin: 'p0', confirm: 'c0', bound: { 3: 'p3', 0: 'p0' } },
    { current: 'k0', normal: 'n0', bound: { current: { 3: 'k3', 0: 'k0' }, normal: { 3: 'n3', 0: 'n0' } } },
    { pin: 'w0', bound: { 3: 'w3', 0: 'w0' } },
  ].map((e) => ({ pin: undefined, confirm: undefined, current: undefined, normal: undefined, duress: undefined, ...e })));
  assert.ok(kept.length > 0 && kept.every(zeroed));
  assert.deepEqual(await dispatch('profile:keep-wipe-pin', bindings, new Uint8Array(0)), { ok: true, value: true });
  assert.equal(seen.at(-1).bound, undefined);
});

test('a binding list that is not one, or a field bound under some ids and empty under others, is refused', async () => {
  const host = { channels: ['profile:unlock', 'profile:change-credentials'], handlers: { 'profile:unlock': async () => ({ ok: true }), 'profile:change-credentials': async () => ({ ok: true }) } };
  const dispatch = createDispatcher(host);
  for (const bindings of [[], [1, 1], [256], [-1], ['0'], [0, 1, 2, 3, 4], 'x']) {
    assert.deepEqual(await dispatch('profile:unlock', JSON.stringify({ bindings }), framed('a', 'b')), { ok: false, error: 'invalid request' }, JSON.stringify(bindings));
  }
  assert.deepEqual(await dispatch('profile:change-credentials', JSON.stringify({ bindings: [0, 1], duressMode: 'set' }), framed('k0', 'k1', 'n0', '', '', '')), { ok: false, error: 'invalid request' });
});

test('a frame cut short is refused with every field already split from it wiped', () => {
  const made = [];
  const slice = Uint8Array.prototype.slice;
  Uint8Array.prototype.slice = function sliceAndKeep(...a) {
    const out = slice.apply(this, a);
    made.push(out);
    return out;
  };
  let fields;
  try {
    const whole = Uint8Array.from(framed('a0', 'a1', 'b0', 'b1', 'c0', 'c1'));
    fields = splitBoundSecrets(whole.subarray(0, whole.length - 6), 3, [0, 1]);
  } finally {
    Uint8Array.prototype.slice = slice;
  }
  assert.equal(fields, null);
  assert.ok(made.length > 0 && made.every(zeroed));
});
