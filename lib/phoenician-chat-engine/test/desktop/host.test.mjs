import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { HALVES } from '../../src/session/session.js';
import {
  hostCapabilities, buildCapabilities, historyImageView, sealShape, HOST_CAPABILITY_NAMES, MIN_NEW_PIN_LENGTH,
  CHANNEL_CAPABILITY, STORE_READ_MAX_BYTES, CONTAINER_SIZE_CHOICES,
} from '../../desktop/host.js';
import { CONTAINER_SIZES } from '../../lib/phoenician-core/js/lib/container.js';
import { TEST_BLOCKS } from '../helpers/containerFiles.mjs';
import { VAULT_FILE_MAX_BYTES } from '../../lib/phoenician-core/js/lib/vault.js';
import { imageMaxBytes } from '../../src/engine/media.js';
import { CREDENTIAL_WORDS } from '../../src/text/credentials.js';
import { MIN_PIN_LENGTH } from '../../lib/phoenician-core/js/lib/pin.js';
import { validatePassphraseCredential } from '../../lib/phoenician-core/js/lib/strength.js';
import { tempDir, pbkdf2Profile } from '../helpers.mjs';
import { createFakeHardware } from '../helpers/fakeHardware.mjs';
import {
  MODES, modesFor, makeHost, quiet, pair, png, withConnection, ownDevicePair,
} from './helpers.mjs';
import { openSlotProfiles, createDesktopHost } from '../fast-kdf.mjs';

const utf8 = (s) => new TextEncoder().encode(s);
const zeroed = (...buffers) => buffers.every((bytes) => bytes.every((b) => b === 0));
const coreRefusal = async (pass, confirm) => (await validatePassphraseCredential({ pass, confirm, scoreFn: async () => ({ score: 4, warning: '' }) })).message;

function recordSlotWrites(t) {
  const writes = [];
  const realRename = fs.rename;
  fs.rename = async function recordedRename(from, to) {
    if (path.basename(path.dirname(String(to))) === 'slots') {
      const doc = JSON.parse(await fs.readFile(from, 'utf8'));
      writes.push(Object.entries(doc).map(([field, value]) => [field, JSON.stringify(value).length]));
    }
    return realRename.call(this, from, to);
  };
  t.after(() => { fs.rename = realRename; });
  return writes;
}

async function profileWithDuress(net, halves = ['direct']) {
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers: [net.driver], halves });
  (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
  await profiles.close();
  return dataDir;
}

for (const [mode, makeNet] of modesFor()) {
  for (const how of ['request', 'invitation']) {
    test(`${mode}, ${how}: onboarding, then chat between two desktop hosts`, async (t) => {
      const {
        net, a, b, bobId, aliceId,
      } = await pair(t, makeNet, how);
      assert.ok(a.events.some((e) => e.type === 'handshake' && e.contactId === bobId && e.name === 'Bob'));
      assert.ok(b.events.some((e) => e.type === 'handshake' && e.contactId === aliceId && e.name === 'Alice'));

      const sent = await a.value('chat:send', { contactId: bobId, text: 'meet at the harbour' });
      assert.equal(sent.status, 'sent');
      await quiet(net, a, b);
      const got = b.events.find((e) => e.type === 'message');
      assert.equal(typeof got.historyId, 'number');
      assert.equal(got.target, sent.target);
      assert.deepEqual({
        ...got, at: 0, historyId: 0, target: '',
      }, {
        type: 'message', contactId: aliceId, name: 'Alice', text: 'meet at the harbour', warnings: [], at: 0, historyId: 0, target: '',
      });
      assert.ok(a.events.some((e) => e.type === 'receipt' && e.localId === sent.localId));

      const [mine, theirs] = await Promise.all([
        a.value('chat:safety', { contactId: bobId }), b.value('chat:safety', { contactId: aliceId }),
      ]);
      assert.deepEqual(mine, theirs);
      assert.equal((await a.value('chat:verify', { contactId: bobId })).verified, true);
    });
  }

  test(`${mode}: views crossing to the renderer carry no keys`, async (t) => {
    const { a } = await pair(t, makeNet);
    const json = JSON.stringify(await a.value('chat:overview'));
    for (const field of ['myPublicKey', 'myPrivateKey', 'theirPublicKey', 'privateKey', 'PublicKey', '"d":', 'secret']) {
      assert.ok(!json.includes(field), `overview leaks ${field}`);
    }
  });

  test(`${mode}: peer text is sanitised before it reaches the renderer`, async (t) => {
    const {
      net, a, b, aliceId,
    } = await pair(t, makeNet);
    await b.value('chat:send', { contactId: aliceId, text: 'hi\u001b[2J‮evil\u0007' });
    await quiet(net, a, b);
    assert.equal(a.events.find((e) => e.type === 'message').text, 'hi�[2J�evil�');
  });

  test(`${mode}: kept messages come back after a lock with the live ids, sanitised like live ones`, async (t) => {
    const {
      net, a, b, bobId, aliceId,
    } = await pair(t, makeNet);
    const sent = await a.value('chat:send', { contactId: bobId, text: 'plain' });
    await quiet(net, a, b);
    await b.value('chat:send', { contactId: aliceId, text: 'hi\u001b[2J‮evil' });
    await quiet(net, a, b);
    const live = a.events.find((e) => e.type === 'message');
    let lines = await a.value('chat:history', { contactId: bobId });
    assert.deepEqual(lines.map((l) => [l.id, l.kind, l.status]), [
      [sent.historyId, 'out', 'delivered'],
      [live.historyId, 'in', undefined],
    ]);
    for (const line of lines) {
      assert.deepEqual(Object.keys(line).sort(), line.kind === 'out'
        ? ['at', 'expiresAt', 'id', 'kind', 'status', 'target', 'text', 'warnings'] : ['at', 'expiresAt', 'id', 'kind', 'target', 'text', 'warnings']);
      assert.ok(line.expiresAt > line.at && line.expiresAt <= line.at + 24 * 60 * 60 * 1000 + 1000, 'a day by default');
    }

    await a.value('session:lock');
    await a.value('profile:unlock', { pin: 'alice-pin-1' });
    lines = await a.value('chat:history', { contactId: bobId });
    assert.deepEqual(lines.map(({ kind, text, status }) => [kind, text, status]), [
      ['out', 'plain', 'delivered'],
      ['in', live.text, undefined],
    ]);
    assert.equal(lines[1].text, 'hi�[2J�evil');

    assert.equal((await a.value('chat:retention', { contactId: bobId, retention: 'off' })).retention, 'off');
    assert.deepEqual(await a.value('chat:history', { contactId: bobId }), []);
    assert.equal(await b.value('chat:clear', { contactId: aliceId }), true);
    assert.deepEqual(await b.value('chat:history', { contactId: aliceId }), []);
    assert.equal(await a.value('chat:clear-all'), true);
  });

  test(`${mode}: the overview says how the app connects, and whether the proxy answers`, async (t) => {
    const net = makeNet();
    const direct = await makeHost(t, net);
    await direct.value('profile:create', { pin: 'some-pin-1', confirm: 'some-pin-1' });
    assert.deepEqual((await direct.value('chat:overview')).network, { mode: 'direct', proxy: null, reachable: null });

    let answers = false;
    let probes = 0;
    let clock = 0;
    const viaTor = await makeHost(t, net, {
      now: () => clock,
      network: { mode: 'tor', proxy: '127.0.0.1:9050', setOn: 'pin-screen' },
      probe: async () => { probes += 1; return answers; },
    });
    await viaTor.value('profile:create', { pin: 'tor-pin-1', confirm: 'tor-pin-1' });
    const status = async () => (await viaTor.value('chat:overview')).network;
    assert.deepEqual(await status(), {
      mode: 'tor', proxy: '127.0.0.1:9050', setOn: 'pin-screen', reachable: false,
    });
    answers = true;
    assert.equal((await status()).reachable, false, 'cached for a few seconds');
    clock += 6000;
    assert.equal((await status()).reachable, true);
    assert.equal(probes, 2);
  });

  test(`${mode}: profile:create refuses a short or mismatched native PIN in the native words`, async (t) => {
    const words = CREDENTIAL_WORDS.native;
    const a = await makeHost(t, makeNet(), { nativeCredentials: true });
    assert.equal(await a.failure('profile:create', { pin: 'abc', confirm: 'abc' }), words.tooShort(MIN_NEW_PIN_LENGTH));
    assert.equal(await a.failure('profile:create', { pin: utf8('abc'), confirm: utf8('abc') }), words.tooShort(MIN_NEW_PIN_LENGTH));
    assert.equal(await a.failure('profile:create', { pin: 'abcd-1', confirm: 'abcd-2' }), words.mismatch);
  });

  for (const form of ['string', 'bytes']) {
    const given = (pin) => (form === 'bytes' ? utf8(pin) : pin);
    test(`${mode}: a native profile:create as ${form} refuses a 5-digit PIN and makes a profile from 6 digits`, async (t) => {
      const a = await makeHost(t, makeNet(), { nativeCredentials: true });
      await a.failure('profile:create', { pin: given('12345'), confirm: given('12345') });
      assert.deepEqual(await a.value('app:state'), {
        hasProfiles: false, unlocked: false, credentials: 'native', profileCount: 0, screenLockAtUnlock: false,
      });
      assert.equal(await a.value('profile:create', { pin: given('123456'), confirm: given('123456') }), true);
      await a.value('session:lock');
      assert.equal(await a.value('profile:unlock', { pin: given('12345') }), false);
      assert.equal(await a.value('profile:unlock', { pin: given('123456') }), true);
    });
  }

  test(`${mode}: a native profile:create makes a profile from a strong passphrase, which then unlocks it`, async (t) => {
    const scorer = async () => { throw new Error('a native create never scores'); };
    const a = await makeHost(t, makeNet(), { nativeCredentials: true, scorePassphrase: scorer });
    const passphrase = 'tundra violin pepper kettle orbit';
    assert.equal(await a.value('profile:create', { pin: utf8(passphrase), confirm: utf8(passphrase) }), true);
    await a.value('session:lock');
    assert.equal(await a.value('profile:unlock', { pin: utf8(passphrase) }), true);
  });

  test(`${mode}: profile:change-credentials refuses a 5-digit new PIN on either side and changes nothing; 6 digits and a passphrase change it`, async (t) => {
    const { host, value } = await makeHost(t, makeNet(), { nativeCredentials: true });
    const change = (arg) => host.handlers['profile:change-credentials'](arg);
    await value('profile:create', { pin: '111111', confirm: '111111' });
    const words = CREDENTIAL_WORDS.native;

    const shortNormal = [utf8('111111'), utf8('22222')];
    assert.deepEqual(await change({ current: shortNormal[0], normal: shortNormal[1], duressMode: 'keep' }), { ok: false, error: words.tooShort(MIN_NEW_PIN_LENGTH) });
    const shortDuress = [utf8('111111'), utf8('33333')];
    assert.deepEqual(await change({ current: shortDuress[0], duress: shortDuress[1], duressMode: 'set' }), { ok: false, error: words.tooShort(MIN_NEW_PIN_LENGTH) });
    assert.ok(zeroed(...shortNormal, ...shortDuress));
    await value('session:lock');
    for (const refused of ['22222', '33333']) assert.equal(await value('profile:unlock', { pin: refused }), false);
    assert.equal(await value('profile:unlock', { pin: '111111' }), true);

    assert.deepEqual(await change({
      current: utf8('111111'), normal: utf8('222222'), duress: utf8('333333'), duressMode: 'set',
    }), { ok: true, value: true });
    assert.deepEqual(await change({ current: utf8('222222'), normal: utf8('tundra violin pepper'), duressMode: 'keep' }), { ok: true, value: true });
    await value('session:lock');
    assert.equal(await value('profile:unlock', { pin: '111111' }), false);
    for (const pin of ['tundra violin pepper', '333333']) {
      assert.equal(await value('profile:unlock', { pin }), true);
      await value('session:lock');
    }
  });

  test(`${mode}: profile:create refuses a short or mismatched typed passphrase with core's message`, async (t) => {
    const a = await makeHost(t, makeNet());
    for (const [pin, confirm] of [['abc', 'abc'], ['abcd-long-1', 'abcd-long-2']]) {
      const expected = await coreRefusal(pin, confirm);
      assert.equal(await a.failure('profile:create', { pin, confirm }), expected);
      assert.equal(await a.failure('profile:create', { pin: utf8(pin), confirm: utf8(confirm) }), expected);
    }
    assert.equal(await a.failure('profile:create', { pin: utf8('abcd-long-1'), confirm: 'abcd-long-1' }), await coreRefusal('abcd-long-1', null));
  });

  test(`${mode}: wrong PIN, lock, unlock; nothing works while locked`, async (t) => {
    const net = makeNet();
    const a = await makeHost(t, net);
    assert.deepEqual(await a.value('app:state'), { hasProfiles: false, unlocked: false });
    assert.equal(await a.failure('profile:create', { pin: 'abc', confirm: 'abc' }), await coreRefusal('abc', 'abc'));
    await a.value('profile:create', { pin: 'right-pin-1', confirm: 'right-pin-1' });
    const address = (await a.value('chat:overview')).myToxId;

    assert.equal(await a.value('session:lock'), true);
    assert.deepEqual(await a.value('app:state'), { hasProfiles: true, unlocked: false });
    assert.deepEqual(await a.call('chat:overview'), { ok: false, error: 'locked' });
    assert.equal(await a.value('profile:unlock', { pin: 'wrong-pin-1' }), false);
    assert.equal(await a.value('profile:unlock', { pin: 'right-pin-1' }), true);
    assert.equal((await a.value('chat:overview')).myToxId, address);
    assert.match(await a.failure('profile:unlock', { pin: 'right-pin-1' }), /Already unlocked/);
  });

  test(`${mode}: PINs as bytes: create, unlock, and the caller buffers are wiped`, async (t) => {
    const net = makeNet();
    const a = await makeHost(t, net);

    const short = utf8('abc');
    assert.equal(await a.failure('profile:create', { pin: short, confirm: utf8('abc') }), await coreRefusal('abc', 'abc'));
    assert.ok(zeroed(short));
    const [p1, p2] = [utf8('abcd-long-1'), utf8('abcd-long-2')];
    assert.equal(await a.failure('profile:create', { pin: p1, confirm: p2 }), await coreRefusal('abcd-long-1', 'abcd-long-2'));
    assert.ok(zeroed(p1, p2));

    const [pin, confirm] = [utf8('right-pin-1'), utf8('right-pin-1')];
    assert.equal(await a.value('profile:create', { pin, confirm }), true);
    assert.ok(zeroed(pin, confirm));
    const address = (await a.value('chat:overview')).myToxId;
    await a.value('session:lock');

    const wrong = utf8('wrong-pin-1');
    assert.equal(await a.value('profile:unlock', { pin: wrong }), false);
    assert.ok(zeroed(wrong));
    assert.equal(await a.value('profile:unlock', { pin: utf8('right-pin-1') }), true);
    assert.equal((await a.value('chat:overview')).myToxId, address);
    const again = utf8('right-pin-1');
    assert.match(await a.failure('profile:unlock', { pin: again }), /Already unlocked/);
    assert.ok(zeroed(again));
    await a.value('session:lock');
    assert.equal(await a.value('profile:unlock', { pin: 'right-pin-1' }), true);

    for (const bad of [new Uint8Array(0), new Uint8Array(2000)]) {
      await a.value('session:lock');
      await a.failure('profile:unlock', { pin: bad });
    }
  });

  test(`${mode}: chat:react sends a reaction that arrives as a reaction event and a history row with r`, async (t) => {
    const {
      net, a, b, bobId, aliceId,
    } = await pair(t, makeNet);
    const { target } = await a.value('chat:send', { contactId: bobId, text: 'harbour at noon' });
    await quiet(net, a, b);
    await b.value('chat:react', { contactId: aliceId, target, gesture: 'thanks' });
    await quiet(net, a, b);

    assert.deepEqual(a.events.filter((e) => e.type === 'reaction'), [{
      type: 'reaction', contactId: bobId, name: 'Bob', target, gesture: 'thanks', self: false,
    }]);
    assert.equal(a.events.filter((e) => e.type === 'message').length, 0);
    assert.deepEqual(b.events.filter((e) => e.type === 'reaction').map((e) => e.self), [true]);
    const history = await a.value('chat:history', { contactId: bobId });
    assert.deepEqual(history.map((l) => (l.r ? ['r', l.kind, l.r.gesture] : [l.kind, l.text, l.target === target])), [
      ['out', 'harbour at noon', true], ['r', 'in', 'thanks'],
    ]);
  });

  test(`${mode}: chat:react refuses a gesture outside GESTURES and a malformed target`, async (t) => {
    const { a, bobId } = await pair(t, makeNet);
    const { target } = await a.value('chat:send', { contactId: bobId, text: 'x' });
    for (const arg of [
      { contactId: bobId, target, gesture: 'fire' },
      { contactId: bobId, target, gesture: 'constructor' },
      { contactId: bobId, target, gesture: undefined },
      { contactId: bobId, target: 'short', gesture: 'heart' },
      { contactId: bobId, target: `${target}x`, gesture: 'heart' },
      { contactId: '../x', target, gesture: 'heart' },
    ]) await a.failure('chat:react', arg);
    assert.equal(a.events.filter((e) => e.type === 'reaction').length, 0);
  });

  test(`${mode}: malformed arguments are refused, not passed on`, async (t) => {
    const { a, bobId } = await pair(t, makeNet);
    for (const [channel, arg] of [
      ['chat:send', { contactId: '../../etc/passwd', text: 'x' }],
      ['chat:send', { contactId: bobId, text: 42 }],
      ['chat:send', { contactId: bobId, text: 'x'.repeat(9000) }],
      ['chat:send', null],
      ['chat:safety', 'not an object'],
      ['chat:add', { toxId: ['array'], name: 'x' }],
      ['chat:connect', { link: 'x'.repeat(5000), name: 'A' }],
      ['chat:invite', { name: '' }],
      ['chat:decline', { requestId: -1 }],
      ['chat:accept', { requestId: 'one', name: 'Bob' }],
      ['profile:unlock', { pin: 'x'.repeat(300) }],
      ['chat:history', { contactId: '../x' }],
      ['chat:clear', {}],
      ['chat:delete', { contactId: '../x', historyId: 1 }],
      ['chat:delete', { contactId: bobId, historyId: 0 }],
      ['chat:delete', { contactId: bobId, historyId: '1' }],
      ['chat:delete', { contactId: bobId, historyId: 1.5 }],
      ['chat:delete', { contactId: bobId, imageId: '../../etc/passwd' }],
      ['chat:delete', { contactId: bobId, imageId: 7 }],
      ['group:delete', { groupId: '../x', historyId: 1 }],
      ['group:delete', { groupId: 'x'.repeat(5000), historyId: 1 }],
      ['chat:retention', { contactId: bobId, retention: 'a week' }],
      ['chat:retention', { contactId: bobId, retention: { toString: () => '1d' } }],
      ['chat:retention', { contactId: bobId, retention: 'hasOwnProperty' }],
    ]) await a.failure(channel, arg);
    assert.match(await a.failure('chat:add', { toxId: 'nonsense', name: 'X' }), /not an address this network knows/);
    assert.match(await a.failure('chat:accept', { requestId: 'one', name: 'Bob' }), /invalid request/);
    assert.match(await a.failure('chat:accept', { requestId: 5, name: 'Bob' }), /No such pending request/);
  });

  test(`${mode}: the rekey channel exists only with nativeCredentials, the scanner only as a state`, async (t) => {
    const net = makeNet();
    const { host, value } = await makeHost(t, net);
    assert.equal(host.channels.includes('profile:rekey'), false);
    assert.equal('credentials' in await value('app:state'), false);
    assert.equal('scanner' in await value('app:state'), false);
    assert.equal(host.channels.includes('scan:open'), false);
    const android = await makeHost(t, net, { nativeScanner: true });
    assert.equal((await android.value('app:state')).scanner, 'native');
    assert.equal(android.host.channels.includes('scan:open'), false);
    assert.equal('scan:open' in android.host.handlers, false);
  });

  test(`${mode}: app:state carries imageSave only with nativeImageSave, and no channel saves an image`, async (t) => {
    const net = makeNet();
    const { host, value } = await makeHost(t, net);
    assert.equal('imageSave' in await value('app:state'), false);
    const android = await makeHost(t, net, { nativeImageSave: true });
    assert.equal((await android.value('app:state')).imageSave, 'native');
    for (const h of [host, android.host]) assert.equal('image:save' in h.handlers, false);
  });

  test(`${mode}: profile:change-credentials: locked, wrong, collision and success paths, with every buffer zeroed`, async (t) => {
    const net = makeNet();
    const { host } = await makeHost(t, net, { nativeCredentials: true, rooms: false });
    const change = (arg) => host.handlers['profile:change-credentials'](arg);

    assert.equal((await host.handlers['app:state']()).value.credentials, 'native');
    await host.handlers['profile:create']({ pin: 'right-pin-1', confirm: 'right-pin-1' });

    const wrong = utf8('wrong-pin-1');
    assert.deepEqual(await change({ current: wrong, duress: utf8('duress-1'), duressMode: 'set' }), { ok: true, value: false });
    assert.ok(zeroed(wrong));

    const same = [utf8('right-pin-1'), utf8('right-pin-1')];
    assert.deepEqual(await change({ current: same[0], duress: same[1], duressMode: 'set' }), { ok: false, error: 'Choose a different PIN.' });
    assert.ok(zeroed(...same));

    assert.equal((await change({ current: utf8('right-pin-1'), duressMode: 'keep' })).error, 'Nothing to change.');
    assert.equal((await change({ current: utf8('right-pin-1'), duressMode: 'set' })).error, 'invalid request');
    assert.equal((await change({ current: utf8('right-pin-1'), duress: utf8('x-1234'), duressMode: 'remove' })).error, 'invalid request');
    assert.equal((await change({ current: utf8('right-pin-1'), duressMode: 'constructor' })).error, 'invalid request');
    assert.equal((await change({ current: 'right-pin-1', duressMode: 'remove' })).error, 'invalid request');

    const ok = [utf8('right-pin-1'), utf8('newer-pin-2'), utf8('duress-9')];
    assert.deepEqual(await change({
      current: ok[0], normal: ok[1], duress: ok[2], duressMode: 'set',
    }), { ok: true, value: true });
    assert.ok(zeroed(...ok));

    await host.handlers['session:lock']();
    const locked = utf8('newer-pin-2');
    assert.deepEqual(await change({ current: locked, duressMode: 'remove' }), { ok: false, error: 'Locked.' });
    assert.ok(zeroed(locked));
    assert.equal((await host.handlers['profile:unlock']({ pin: 'newer-pin-2' })).value, true);
  });

  test(`${mode}: profile:change-credentials refuses a second change while one runs, wipes its buffers, and takes one again after either ends`, async (t) => {
    const net = makeNet();
    const { host } = await makeHost(t, net, { nativeCredentials: true, rooms: false });
    const change = (arg) => host.handlers['profile:change-credentials'](arg);
    await host.handlers['profile:create']({ pin: 'right-pin-1', confirm: 'right-pin-1' });

    const first = change({ current: utf8('right-pin-1'), normal: utf8('newer-pin-2'), duressMode: 'keep' });
    const second = [utf8('right-pin-1'), utf8('other-pin-3')];
    assert.deepEqual(await change({ current: second[0], normal: second[1], duressMode: 'keep' }), { ok: false, error: CREDENTIAL_WORDS.native.alreadyChanging });
    assert.ok(zeroed(...second));
    assert.deepEqual(await first, { ok: true, value: true });

    assert.deepEqual(await change({ current: utf8('wrong-pin-1'), normal: utf8('other-pin-3'), duressMode: 'keep' }), { ok: true, value: false });
    assert.deepEqual(await change({ current: utf8('newer-pin-2'), normal: utf8('other-pin-3'), duressMode: 'keep' }), { ok: true, value: true });
  });

  test(`${mode}: every contact view the host returns carries a safe name, whoever chose it`, async (t) => {
    const net = makeNet();
    const a = await makeHost(t, net);
    const b = await makeHost(t, net);
    const c = await makeHost(t, net);
    for (const h of [a, b, c]) await h.value('profile:create', { pin: 'pin-123456', confirm: 'pin-123456' });
    const hostile = 'B‮ob\u001b[2J';
    const unsafe = /[\u001b‮]/;
    const invited = await a.value('chat:invite', { name: hostile });
    assert.doesNotMatch(invited.contact.name, unsafe);
    assert.doesNotMatch((await b.value('chat:connect', { link: invited.link, name: hostile })).name, unsafe);
    await quiet(net, a, b);
    assert.doesNotMatch((await c.value('chat:add', { toxId: await a.value('chat:address'), name: hostile })).name, unsafe);
    await quiet(net, a, c);
    const [request] = (await a.value('chat:overview')).requests;
    assert.doesNotMatch((await a.value('chat:accept', { publicKey: request.requester, name: hostile })).name, unsafe);
    await quiet(net, a, c);
    const { contacts } = await a.value('chat:overview');
    assert.equal(contacts.length, 2);
    for (const contact of contacts) assert.doesNotMatch(contact.name, unsafe);
    assert.doesNotMatch((await a.value('chat:retention', { contactId: invited.contact.id, retention: 'forever' })).name, unsafe);
    for (const channel of ['chat:verify', 'chat:rotate', 'chat:reject-key', 'chat:undo-refusal']) {
      assert.doesNotMatch((await a.value(channel, { contactId: invited.contact.id })).name, unsafe, channel);
    }
  });

  test(`${mode}: the image channels refuse malformed arguments and work only unlocked`, async (t) => {
    const { net, a, bobId } = await pair(t, makeNet);
    const good = png(2000);
    for (const [channel, arg] of [
      ['image:send', { contactId: bobId, bytes: Array.from(good) }],
      ['image:send', { contactId: bobId, bytes: 'iVBORw0KGgo=' }],
      ['image:send', { contactId: bobId, bytes: new Uint8Array(0) }],
      ['image:send', { contactId: bobId, bytes: new Uint8Array(imageMaxBytes(net.driver) + 1) }],
      ['image:send', { contactId: '../x', bytes: good }],
      ['image:send', { contactId: bobId, bytes: new TextEncoder().encode('GIF89a not an image') }],
      ['image:send', null],
      ['image:send', { contactId: bobId, bytes: good, expiring: 'yes' }],
      ['image:send', { contactId: bobId, bytes: good, expiring: 1 }],
      ['image:fetch', { contactId: bobId, id: '../../etc/passwd' }],
      ['image:fetch', { contactId: bobId, id: 'A'.repeat(23) }],
      ['image:fetch', { contactId: bobId, id: 'AAAAAAAAAAAAAAAAAAAAAB' }],
      ['image:fetch', { contactId: bobId, id: { toString: () => 'AAAAAAAAAAAAAAAAAAAAAA' } }],
      ['image:fetch', { contactId: bobId }],
    ]) await a.failure(channel, arg);
    await a.failure('image:fetch', { contactId: bobId, id: 'AAAAAAAAAAAAAAAAAAAAAA' });
    await a.value('session:lock');
    assert.deepEqual(await a.call('image:send', { contactId: bobId, bytes: good }), { ok: false, error: 'locked' });
  });

  test(`${mode}: vault:seal takes exactly one shape and vault:open takes a sealed file's bytes; both are refused while locked`, async (t) => {
    const {
      net, a, b, bobId, aliceId,
    } = await pair(t, makeNet);
    const bytes = png(20_000, { w: 800, h: 600 });
    const { id } = await a.value('image:send', { contactId: bobId, bytes, expiring: false });
    await quiet(net, a, b);
    await b.value('image:fetch', { contactId: aliceId, id });
    await quiet(net, a, b);
    const [line] = await b.value('chat:history', { contactId: aliceId });
    for (const arg of [
      {}, { contactId: aliceId }, { contactId: aliceId, historyId: line.id, imageId: id }, { vaultId: 'v1', contactId: aliceId },
      { contactId: aliceId, historyId: line.id, extra: 1 }, null,
    ]) await b.failure('vault:seal', arg);
    const byHistory = await b.value('vault:seal', { contactId: aliceId, historyId: line.id });
    const byImage = await b.value('vault:seal', { contactId: aliceId, imageId: id });
    for (const sealed of [byHistory, byImage]) {
      const opened = await b.value('vault:open', { bytes: sealed });
      assert.deepEqual({ ...opened, bytes: [...opened.bytes] }, {
        status: 'opened', mime: 'image/png', bytes: [...bytes], expiresAt: null,
      });
    }
    assert.deepEqual(await a.value('vault:open', { bytes: byHistory }), { status: 'refused', reason: 'other-profile' });
    assert.deepEqual(await b.value('vault:open', { bytes: png(2000) }), { status: 'refused', reason: 'not-sealed' });
    for (const arg of [{ bytes: 'UEhWMQ==' }, { bytes: new Uint8Array(0) }, { bytes: new Uint8Array(VAULT_FILE_MAX_BYTES + 1) }, {}]) await b.failure('vault:open', arg);
    await b.value('session:lock');
    assert.deepEqual(await b.call('vault:open', { bytes: byHistory }), { ok: false, error: 'locked' });
    assert.deepEqual(await b.call('vault:seal', { contactId: aliceId, historyId: line.id }), { ok: false, error: 'locked' });
    assert.deepEqual(await b.call('ring:reset'), { ok: false, error: 'locked' });
  });
}

test('sealShape accepts exactly one of the three shapes', () => {
  assert.deepEqual(sealShape({ contactId: 'c', historyId: 1 }), ['contactId', 'historyId']);
  assert.deepEqual(sealShape({ contactId: 'c', imageId: 'i' }), ['contactId', 'imageId']);
  assert.deepEqual(sealShape({ vaultId: 'v' }), ['vaultId']);
  for (const bad of [{}, { contactId: 'c' }, { historyId: 1 }, { contactId: 'c', historyId: 1, imageId: 'i' }, { vaultId: 'v', imageId: 'i' }]) assert.equal(sealShape(bad), null);
});

test('simplex-like: image:fetch of an image still arriving answers arriving, then kept once every piece is in', async (t) => {
  const net = MODES['simplex-like']();
  const held = [];
  let passing = Infinity;
  const holding = withConnection(net.driver, (conn) => {
    const emit = conn.emit.bind(conn);
    conn.emit = (name, ...rest) => {
      if (name !== 'text') return emit(name, ...rest);
      if (passing <= 0) {
        held.push(() => emit(name, ...rest));
        return true;
      }
      passing -= 1;
      return emit(name, ...rest);
    };
    return conn;
  });
  const a = await makeHost(t, net);
  const b = await makeHost(t, net, { drivers: [holding] });
  for (const h of [a, b]) await h.value('profile:create', { pin: 'pin-123456', confirm: 'pin-123456' });
  const invited = await a.value('chat:invite', { name: 'Bob' });
  const aliceAtB = (await b.value('chat:connect', { link: invited.link, name: 'Alice' })).id;
  await quiet(net, a, b);

  passing = 2;
  const { id } = await a.value('image:send', { contactId: invited.contact.id, bytes: png(20_000) });
  await quiet(net, a, b);
  assert.ok(held.length > 0);
  assert.ok(b.events.some((e) => e.type === 'image:announced' && e.id === id));
  assert.deepEqual(await b.value('image:fetch', { contactId: aliceAtB, id }), { id, status: 'arriving' });
  assert.equal(b.events.some((e) => e.type === 'image:failed' || e.type === 'image:data'), false);

  passing = Infinity;
  for (const release of held.splice(0)) release();
  await quiet(net, a, b);
  assert.deepEqual(await b.value('image:fetch', { contactId: aliceAtB, id }), { id, status: 'kept' });
  await quiet(net, a, b);
  assert.equal(b.events.filter((e) => e.type === 'image:data').length, 1);
});

test('the desktop host takes at least one driver; two switched on share the build capabilities', () => {
  const tox = MODES['tox-like']().driver;
  const simplex = MODES['simplex-like']().driver;
  for (const drivers of [[], undefined]) {
    assert.throws(() => createDesktopHost({ dataDir: '/nowhere', drivers, send: () => {} }), /at least one driver/);
  }
  const both = createDesktopHost({ dataDir: '/nowhere', drivers: [tox, simplex], send: () => {} });
  assert.deepEqual(both.capabilities, { ...buildCapabilities([tox, simplex]), store: false });
  const host = createDesktopHost({
    dataDir: '/nowhere', drivers: [tox, simplex], switches: { tox: false, simplex: true }, send: () => {},
  });
  assert.deepEqual(host.capabilities, { ...hostCapabilities(simplex), store: false });
});

test('historyImageView passes a well-formed kept image line and drops a bad id, type, size or state', () => {
  const good = {
    id: 'AAAAAAAAAAAAAAAAAAAAAA', mime: 'image/png', bytes: 20, w: 2, h: 3, state: 'gone', expiring: false, exportable: false, own: false,
  };
  assert.deepEqual(historyImageView({ ...good, extra: '<b>' }), good);
  assert.deepEqual(historyImageView({ ...good, exportable: true, own: true }), { ...good, exportable: true, own: true });
  for (const loose of [1, 'true', {}, undefined, null]) {
    const view = historyImageView({ ...good, exportable: loose, own: loose });
    assert.deepEqual([view.exportable, view.own], [false, false], JSON.stringify(loose));
  }
  assert.equal(historyImageView({ ...good, expiring: undefined }).expiring, true);
  for (const bad of [
    { id: '../../etc/passwd' }, { id: 'A'.repeat(23) }, { mime: 'text/html' }, { bytes: -1 }, { w: 1.5 }, { state: 'ready' },
  ]) assert.equal(historyImageView({ ...good, ...bad }), null, JSON.stringify(bad));
  assert.equal(historyImageView(null), null);
});

test('vault devices: a card\'s command reaches the renderer through safeLine, a name that exists answers both fingerprints, and every device channel is refused while locked', async (t) => {
  const { a } = await pair(t, MODES['tox-like']);
  const { makeDevice } = await import('../helpers/device.mjs');
  const hostile = await makeDevice(['view\u0007‮', '{PHV_FILE}']);
  const checked = await a.value('vault:device-check', { card: hostile.card });
  assert.deepEqual(checked.purpose, ['view��', '{PHV_FILE}']);
  await a.value('vault:device-add', { name: 'laptop', card: hostile.card });
  const [listed] = await a.value('vault:devices');
  assert.deepEqual(listed.purpose, ['view��', '{PHV_FILE}']);
  const other = await makeDevice();
  const exists = await a.value('vault:device-add', { name: 'laptop', card: other.card });
  assert.deepEqual([exists.exists, exists.previous], [true, listed.fingerprint]);
  for (const [channel, arg] of [
    ['vault:device-add', { name: 'Laptop', card: other.card }],
    ['vault:device-add', { name: 'laptop', card: other.card, replace: 'yes' }],
    ['vault:device-remove', { name: '../x' }],
    ['vault:seal-for', { vaultId: '../x', name: 'laptop' }],
  ]) await a.failure(channel, arg);
  await a.value('session:lock');
  for (const [channel, arg] of [
    ['vault:devices'], ['vault:device-check', { card: other.card }], ['vault:device-add', { name: 'tablet', card: other.card }],
    ['vault:device-remove', { name: 'laptop' }], ['vault:seal-for', { vaultId: 'AAAAAAAAAAAAAAAAAAAAAA', name: 'laptop' }],
  ]) assert.deepEqual(await a.call(channel, arg), { ok: false, error: 'locked' }, channel);
});

for (const [mode, makeNet] of modesFor('media')) {
  test(`${mode}: image:send and image:fetch carry an image across, as placeholder events first and bytes only on image:data`, async (t) => {
    const {
      net, a, b, bobId, aliceId,
    } = await pair(t, makeNet);
    const pieces = net.driver.capabilities.media === 'pieces';
    const bytes = png(20_000, { w: 800, h: 600 });
    const sent = await a.value('image:send', { contactId: bobId, bytes });
    const { id } = sent;
    if (pieces) assert.equal(typeof sent.total, 'number');
    await quiet(net, a, b);

    assert.deepEqual(b.events.filter((e) => e.type === 'image:announced'), [{
      type: 'image:announced', contactId: aliceId, name: 'Alice', id, mime: 'image/png', bytes: 20_000, w: 800, h: 600, expiring: true,
    }]);
    assert.equal(b.events.some((e) => e.type === 'image:data'), false, 'nothing is shown before the tap');

    const fetched = await b.value('image:fetch', { contactId: aliceId, id });
    if (pieces) assert.deepEqual(fetched, { id, status: 'kept' }, 'a complete image is kept, and opens from its cell');
    else assert.equal(fetched.id, id);
    await quiet(net, a, b);
    const data = b.events.filter((e) => e.type === 'image:data');
    assert.deepEqual(data, [{
      type: 'image:data', contactId: aliceId, id, mime: 'image/png', bytes,
    }]);
    const progress = b.events.filter((e) => e.type === 'image:progress');
    assert.ok(progress.length > 0);
    assert.deepEqual(Object.keys(progress.at(-1)).sort(), ['contactId', 'id', 'received', 'total', 'type']);
    assert.ok(a.events.some((e) => e.type === 'image:progress' && e.id === id && e.sent === e.total));
    for (const event of b.events.filter((e) => e.type.startsWith('image:') && e.type !== 'image:data')) {
      assert.equal(Object.values(event).some((v) => v instanceof Uint8Array), false, `${event.type} carries no bytes`);
    }

    const again = await b.value('image:fetch', { contactId: aliceId, id });
    assert.deepEqual(again, { id, status: 'kept' });
    await quiet(net, a, b);
    assert.deepEqual(b.events.filter((e) => e.type === 'image:data').map((e) => e.bytes), [bytes, bytes], 'the kept copy opens again');

    const [line] = await b.value('chat:history', { contactId: aliceId });
    assert.deepEqual({ ...line, id: undefined, at: undefined, expiresAt: undefined }, {
      id: undefined,
      kind: 'in',
      image: {
        id, mime: 'image/png', bytes: 20_000, w: 800, h: 600, state: 'kept', expiring: true, exportable: false, own: false,
      },
      at: undefined,
      expiresAt: undefined,
    });
    assert.equal(typeof line.expiresAt, 'number');
  });
}

for (const [mode, makeNet] of modesFor('presence')) {
  test(`${mode}: the overview declares the driver's capabilities, under either PIN`, async (t) => {
    const net = makeNet();
    const a = await makeHost(t, net, { dataDir: await profileWithDuress(net), rooms: false });
    const seen = [];
    for (const pin of ['normal-pin-1', 'duress-pin-1']) {
      assert.equal(await a.value('profile:unlock', { pin }), true);
      seen.push((await a.value('chat:overview')).capabilities);
      await a.value('session:lock');
    }
    const expected = {
      presence: net.driver.capabilities.presence, history: true, retention: true, addById: true, invite: true, address: true, images: true, reactions: true, store: false,
    };
    assert.deepEqual(seen, [expected, expected]);
    assert.deepEqual(a.host.capabilities, expected);
    assert.ok(Object.isFrozen(a.host.capabilities));
    assert.deepEqual(Object.keys(hostCapabilities(net.driver)), [...HOST_CAPABILITY_NAMES]);
  });
}

for (const [mode, makeNet] of Object.entries(MODES)) {
  for (const half of HALVES) {
    test(`${mode}: an unlock into the ${half} half gives one reply and one set of slot writes under either PIN`, async (t) => {
      const net = makeNet();
      const profile = await profileWithDuress(net, HALVES);
      const observe = async (pin) => {
        const dataDir = await tempDir();
        await fs.cp(profile, dataDir, { recursive: true });
        const a = await makeHost(t, net, {
          dataDir, torDrivers: [net.driver], torNetwork: { mode: 'tor', proxy: '127.0.0.1:9050' }, torProbe: async () => false, rooms: false,
        });
        const writes = recordSlotWrites(t);
        const reply = await a.call('profile:unlock', { pin, half });
        await a.host.idle();
        const overview = await a.value('chat:overview');
        const seen = {
          reply,
          writes: [...writes],
          state: await a.value('app:state'),
          overview: [Object.keys(overview).sort(), overview.half, overview.network, overview.capabilities, overview.contacts, overview.requests, overview.groups],
        };
        await a.host.close();
        return seen;
      };
      const normal = await observe('normal-pin-1');
      const duress = await observe('duress-pin-1');
      assert.deepEqual(normal.reply, { ok: true, value: true });
      assert.equal(normal.overview[1], half);
      assert.ok(normal.writes.length > 0);
      assert.deepEqual(duress, normal);
    });
  }

  for (const form of ['string', 'bytes']) {
    test(`${mode}: an unlock with a PIN as ${form} answers true, with one set of overview fields and no event that names duress`, async (t) => {
      const net = makeNet();
      const a = await makeHost(t, net, { dataDir: await profileWithDuress(net), rooms: false });
      const replies = [];
      for (const pin of ['duress-pin-1', 'normal-pin-1']) {
        replies.push(await a.call('profile:unlock', { pin: form === 'bytes' ? utf8(pin) : pin }));
        replies.push(await a.call('app:state'));
        const overview = await a.value('chat:overview');
        replies.push(Object.keys(overview).sort(), overview.capabilities, overview.contacts, overview.requests, overview.groups);
        await a.value('session:lock');
      }
      assert.deepEqual(replies.slice(0, 7), replies.slice(7));
      assert.deepEqual(replies[0], { ok: true, value: true });
      assert.deepEqual(await a.call('profile:unlock', { pin: 'nope-nope-1' }), { ok: true, value: false });
      assert.ok(!a.events.some((e) => JSON.stringify(e).toLowerCase().includes('duress')));
    });
  }

  test(`${mode}: a profile in the 0.2.0 record form opens with both of its 4-digit PINs`, async (t) => {
    const net = makeNet();
    const replies = [];
    for (const which of ['normalPin', 'duressPin']) {
      const fixture = await pbkdf2Profile();
      const a = await makeHost(t, net, { dataDir: fixture.dataDir, nativeCredentials: true });
      assert.equal(fixture[which].length, MIN_PIN_LENGTH);
      replies.push([
        await a.call('profile:unlock', { pin: utf8('9999') }),
        await a.call('profile:unlock', { pin: utf8(fixture[which]) }),
        await a.call('app:state'),
      ]);
    }
    assert.deepEqual(replies[0], [{ ok: true, value: false }, { ok: true, value: true }, {
      ok: true,
      value: {
        hasProfiles: true, unlocked: true, credentials: 'native', profileCount: 1, screenLockAtUnlock: false,
        ...(process.platform === 'linux' ? { keepWipePin: true, wipePinLost: true } : {}),
      },
    }]);
    assert.deepEqual(replies[1], replies[0]);
  });

  test(`${mode}: a host given a hardware wrapper envelopes the slot through it on every unlock`, async (t) => {
    const net = makeNet();
    const hardware = createFakeHardware();
    const { host, dataDir } = await makeHost(t, net, { hardware });
    await host.handlers['profile:create']({ pin: 'pin-123456', confirm: 'pin-123456' });
    await host.lock();
    const before = hardware.ops.length;
    assert.equal((await host.handlers['profile:unlock']({ pin: 'pin-123456' })).value, true);
    const [slot] = await fs.readdir(path.join(dataDir, 'slots'));
    const doc = JSON.parse(await fs.readFile(path.join(dataDir, 'slots', slot), 'utf8'));
    for (const field of ['contacts', 'history', 'groups', 'profile', 'duress', 'historyKey']) {
      assert.deepEqual(Object.keys(doc[field]), ['env', 'iv', 'ciphertext'], field);
    }
    assert.equal(typeof doc.envelope.blob, 'string');
    assert.deepEqual(hardware.ops.slice(before), ['unwrap', 'wrap', 'commit', 'wrap', 'commit']);
    assert.equal(hardware.historyAliases().length, 1);
  });
}

const STORE_PIN = 'normal-pin-1';
const STORE_ID = '0'.repeat(32);
const STORE_MARK = 'plain-store-marker-7f3a';
const storePdf = (copies = 4000) => utf8(`%PDF-1.7\n${STORE_MARK.repeat(copies)}`);

async function vaultHost(t) {
  const net = MODES['tox-like']();
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers: [net.driver], containerBlocks: TEST_BLOCKS });
  const made = await profiles.create({
    normalPin: STORE_PIN, duressPin: 'duress-pin-1', name: 'Me', containerBytes: CONTAINER_SIZES[0],
  });
  made.lock();
  await profiles.close();
  return makeHost(t, net, { dataDir, vaultMode: true, containerBlocks: TEST_BLOCKS });
}

async function filesUnder(dir) {
  const found = [];
  for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    found.push([path.relative(dir, file), (await fs.readFile(file)).toString('base64')]);
  }
  return found.sort(([x], [y]) => x.localeCompare(y));
}

async function filesHolding(dir, needle) {
  const found = [];
  for (const entry of await fs.readdir(dir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath ?? entry.path, entry.name);
    if ((await fs.readFile(file)).includes(needle)) found.push(file);
  }
  return found;
}

const STORE_CALLS = {
  'store:list': undefined,
  'store:add': { mime: 'application/pdf', title: 'Lease', bytes: storePdf(1) },
  'store:read': { id: STORE_ID, from: 0, to: 1 },
  'store:remove': { id: STORE_ID },
  'store:seal': { id: STORE_ID },
  'store:card': undefined,
  'store:upgrade-identity': undefined,
  'store:take': { bytes: new Uint8Array(200) },
  'store:quarantine': undefined,
  'store:accept': { id: STORE_ID },
  'store:discard': { id: STORE_ID },
};

test('every store channel is refused while locked', async (t) => {
  const h = await vaultHost(t);
  assert.deepEqual(Object.keys(STORE_CALLS).sort(), Object.keys(CHANNEL_CAPABILITY).filter((c) => c.startsWith('store:')).sort());
  for (const [channel, arg] of Object.entries(STORE_CALLS)) assert.deepEqual(await h.call(channel, arg), { ok: false, error: 'locked' }, channel);
  assert.equal(await h.value('profile:unlock', { pin: STORE_PIN }), true);
  assert.equal((await h.value('chat:overview')).capabilities.store, true);
  await h.value('session:lock');
  for (const [channel, arg] of Object.entries(STORE_CALLS)) assert.deepEqual(await h.call(channel, arg), { ok: false, error: 'locked' }, channel);
});

test('a file added through the host lists with a clean title and reads back in ranges', async (t) => {
  const h = await vaultHost(t);
  await h.value('profile:unlock', { pin: STORE_PIN });
  const doc = storePdf();
  const id = await h.value('store:add', { mime: 'application/pdf', title: 'Lease\u0007\n<b>2027</b>‮', bytes: doc });
  const [listed] = await h.value('store:list');
  assert.equal(listed.id, id);
  assert.equal(listed.mime, 'application/pdf');
  assert.doesNotMatch(listed.title, /[\u0000-\u001f\u007f‮]/);
  assert.match(listed.title, /^Lease.*<b>2027<\/b>/);
  assert.deepEqual(await h.value('store:read', { id, from: 0, to: doc.length }), { size: doc.length, bytes: doc });
  assert.deepEqual(await h.value('store:read', { id, from: 100, to: 300 }), { size: doc.length, bytes: doc.slice(100, 300) });
  assert.deepEqual(await h.value('store:read', { id, from: doc.length, to: doc.length }), { size: doc.length, bytes: new Uint8Array(0) });
  await h.failure('store:read', { id, from: 0, to: doc.length + 1 });
  await h.failure('store:read', { id, from: doc.length + 1, to: doc.length + 2 });
  await h.value('store:remove', { id });
  assert.deepEqual(await h.value('store:list'), []);
  await h.failure('store:read', { id, from: 0, to: 1 });
});

test('the store channels refuse malformed arguments and an unknown id', async (t) => {
  const h = await vaultHost(t);
  await h.value('profile:unlock', { pin: STORE_PIN });
  for (const [channel, arg] of [
    ['store:add', { mime: 'text/html', bytes: storePdf(1) }],
    ['store:add', { mime: 'application/pdf', bytes: [37, 80, 68, 70, 45] }],
    ['store:add', { mime: 'application/pdf', bytes: new Uint8Array(0) }],
    ['store:add', { mime: 'application/pdf', title: 7, bytes: storePdf(1) }],
    ['store:add', { mime: 'application/pdf', title: 'x'.repeat(5000), bytes: storePdf(1) }],
    ['store:add', { mime: 'image/png', bytes: storePdf(1) }],
    ['store:read', { id: STORE_ID, from: -1, to: 1 }],
    ['store:read', { id: STORE_ID, from: 2, to: 1 }],
    ['store:read', { id: STORE_ID, from: 0, to: STORE_READ_MAX_BYTES + 1 }],
    ['store:read', { id: STORE_ID, from: 0.5, to: 1 }],
    ['store:read', { id: '../../etc/passwd', from: 0, to: 1 }],
    ['store:remove', { id: 'ABC' }],
    ['store:seal', {}],
    ['store:take', { bytes: 'PHV1' }],
    ['store:take', { bytes: new Uint8Array(0) }],
    ['store:accept', { id: STORE_ID.toUpperCase() }],
    ['store:discard', undefined],
  ]) await h.failure(channel, arg);
  for (const channel of ['store:read', 'store:remove', 'store:seal', 'store:accept', 'store:discard']) {
    await h.failure(channel, { id: STORE_ID, from: 0, to: 1 });
  }
  assert.deepEqual(await h.value('store:list'), []);
  assert.deepEqual(await h.value('store:quarantine'), []);
});

test('a file sealed through the host is taken back into the quarantine, accepted or discarded, and no channel writes it in plaintext', async (t) => {
  const h = await vaultHost(t);
  await h.value('profile:unlock', { pin: STORE_PIN });
  const doc = storePdf();
  const other = storePdf(3000);
  const sealedFiles = [];
  for (const bytes of [doc, other]) {
    const id = await h.value('store:add', { mime: 'application/pdf', title: 'Lease', bytes });
    await h.value('store:read', { id, from: 0, to: bytes.length });
    const sealed = await h.value('store:seal', { id });
    assert.ok(sealed instanceof Uint8Array);
    assert.equal(Buffer.from(sealed).includes(STORE_MARK), false);
    await h.value('store:remove', { id });
    sealedFiles.push(sealed);
  }
  const { quarantineId: kept } = await h.value('store:take', { bytes: sealedFiles[0] });
  const { quarantineId: dropped } = await h.value('store:take', { bytes: sealedFiles[1] });
  assert.deepEqual((await h.value('store:quarantine')).map((entry) => entry.id).sort(), [kept, dropped].sort());
  assert.deepEqual(await h.value('store:list'), []);
  await h.value('store:accept', { id: kept });
  await h.value('store:discard', { id: dropped });
  assert.deepEqual(await h.value('store:quarantine'), []);
  assert.deepEqual((await h.value('store:list')).map((entry) => entry.id), [kept]);
  assert.deepEqual((await h.value('store:read', { id: kept, from: 0, to: doc.length })).bytes, doc);
  const card = await h.value('store:card');
  assert.match(card.text, /^PHD1:/);
  assert.equal(typeof card.fingerprint, 'string');
  assert.deepEqual(await filesHolding(h.dataDir, STORE_MARK), []);
});

test('a vault-mode host offers the container sizes before the first profile and creates the profile with the chosen one only', async (t) => {
  const net = MODES['tox-like']();
  const h = await makeHost(t, net, { vaultMode: true, containerBlocks: TEST_BLOCKS });
  const offered = (await h.value('app:state')).containerSizes;
  assert.deepEqual(offered, CONTAINER_SIZE_CHOICES.map((choice) => ({ ...choice })));
  assert.deepEqual(offered.map((choice) => choice.bytes), [...CONTAINER_SIZES]);
  assert.deepEqual(offered.filter((choice) => choice.on).map((choice) => choice.bytes), [CONTAINER_SIZES[0]]);
  const before = await filesUnder(h.dataDir);
  for (const containerBytes of [undefined, CONTAINER_SIZES[1], CONTAINER_SIZES[2], 12345, '1073741824']) {
    await h.failure('profile:create', { pin: STORE_PIN, confirm: STORE_PIN, containerBytes });
  }
  assert.deepEqual(await filesUnder(h.dataDir), before, 'a refused create writes nothing');
  assert.equal((await h.value('app:state')).hasProfiles, false);
  assert.equal(await h.value('profile:create', { pin: STORE_PIN, confirm: STORE_PIN, containerBytes: CONTAINER_SIZES[0] }), true);
  assert.equal((await h.value('app:state')).containerSizes, undefined);
  const id = await h.value('store:add', { mime: 'application/pdf', bytes: storePdf(1) });
  assert.deepEqual((await h.value('store:list')).map((entry) => entry.id), [id]);
});

test('a host without vaultMode offers no container size and refuses one at create', async (t) => {
  const net = MODES['tox-like']();
  const h = await makeHost(t, net);
  assert.equal((await h.value('app:state')).containerSizes, undefined);
  const before = await filesUnder(h.dataDir);
  await h.failure('profile:create', { pin: STORE_PIN, confirm: STORE_PIN, containerBytes: CONTAINER_SIZES[0] });
  assert.deepEqual(await filesUnder(h.dataDir), before, 'a refused create writes nothing');
  assert.equal((await h.value('app:state')).hasProfiles, false);
  assert.equal(await h.value('profile:create', { pin: STORE_PIN, confirm: STORE_PIN }), true);
});

for (const [mode, makeNet] of modesFor('media')) {
  test(`${mode}: image:allow-export, image:export and vault:export take one shape, answer bytes only for what the engine allows, and are refused while locked`, async (t) => {
    const {
      net, a, b, bobId, aliceId,
    } = await pair(t, makeNet);
    const bytes = png(20_000, { w: 800, h: 600 });
    const { id } = await a.value('image:send', { contactId: bobId, bytes, expiring: false });
    await quiet(net, a, b);
    await b.value('image:fetch', { contactId: aliceId, id });
    await quiet(net, a, b);
    const lineOf = async (host, contactId) => (await host.value('chat:history', { contactId })).find((l) => l.image?.id === id);
    const line = await lineOf(b, aliceId);
    assert.deepEqual([line.image.exportable, line.image.own], [false, false]);
    assert.deepEqual([(await lineOf(a, bobId)).image.exportable, (await lineOf(a, bobId)).image.own], [false, true]);

    for (const channel of ['image:allow-export', 'image:export']) {
      for (const arg of [
        {}, { contactId: aliceId }, { contactId: aliceId, historyId: line.id, imageId: id }, { vaultId: id }, { contactId: aliceId, imageId: '../x' },
        { contactId: '../x', imageId: id }, { contactId: aliceId, historyId: 'one' }, { contactId: aliceId, imageId: id, extra: 1 }, null,
      ]) await b.failure(channel, arg);
    }
    for (const arg of [{}, { vaultId: '../x' }, { vaultId: 7 }, null]) await b.failure('vault:export', arg);

    const noBytes = (reply) => assert.deepEqual([reply.ok, Object.keys(reply).sort()], [false, ['error', 'ok']]);
    noBytes(await b.call('image:export', { contactId: aliceId, imageId: id }));
    noBytes(await b.call('image:export', { contactId: aliceId, historyId: line.id }));
    noBytes(await b.call('image:allow-export', { contactId: aliceId, imageId: id }));
    const early = await b.value('vault:keep', { contactId: aliceId, imageId: id });
    noBytes(await b.call('vault:export', { vaultId: early }));
    noBytes(await b.call('vault:export', { vaultId: id }));
    assert.deepEqual((await b.value('vault:list')).map((f) => [f.id, f.exportable]), [[early, false]]);

    const own = await a.value('image:export', { contactId: bobId, imageId: id });
    assert.deepEqual([own.mime, [...own.bytes]], ['image/png', [...bytes]]);
    assert.deepEqual(await a.value('image:allow-export', { contactId: bobId, imageId: id }), { id });
    await quiet(net, a, b);
    const out = await b.value('image:export', { contactId: aliceId, historyId: line.id });
    assert.deepEqual([out.mime, [...out.bytes]], ['image/png', [...bytes]]);
    assert.equal((await lineOf(b, aliceId)).image.exportable, true);
    assert.equal((await lineOf(a, bobId)).image.exportable, true);
    const late = await b.value('vault:keep', { contactId: aliceId, imageId: id });
    const fromVault = await b.value('vault:export', { vaultId: late });
    assert.deepEqual([fromVault.mime, [...fromVault.bytes]], ['image/png', [...bytes]]);
    noBytes(await b.call('vault:export', { vaultId: early }));
    assert.deepEqual((await b.value('vault:list')).map((f) => [f.id, f.exportable]), [[early, false], [late, true]]);
    const { digits } = await b.value('chat:safety', { contactId: aliceId });
    await b.value('vault:mark-own', { contactId: aliceId, digits });
    assert.deepEqual(await b.value('vault:send-own', { vaultId: early, contactId: aliceId }), { outcome: 'NOT_EXPORTABLE' });

    const expiring = await a.value('image:send', { contactId: bobId, bytes: png(9000), expiring: true });
    await quiet(net, a, b);
    await b.value('image:fetch', { contactId: aliceId, id: expiring.id });
    await quiet(net, a, b);
    noBytes(await a.call('image:allow-export', { contactId: bobId, imageId: expiring.id }));
    noBytes(await a.call('image:export', { contactId: bobId, imageId: expiring.id }));
    noBytes(await b.call('image:export', { contactId: aliceId, imageId: expiring.id }));

    await b.value('session:lock');
    for (const [channel, arg] of [
      ['image:allow-export', { contactId: aliceId, imageId: id }], ['image:export', { contactId: aliceId, imageId: id }], ['vault:export', { vaultId: late }],
    ]) assert.deepEqual(await b.call(channel, arg), { ok: false, error: 'locked' }, channel);
  });
}

for (const [mode, makeNet] of modesFor('media')) {
  test(`${mode}: image:ask-export takes one shape, is refused while locked, and reaches the sender's renderer once with the contact and the id`, async (t) => {
    const {
      net, a, b, bobId, aliceId,
    } = await pair(t, makeNet);
    const { id } = await a.value('image:send', { contactId: bobId, bytes: png(20_000), expiring: false });
    await quiet(net, a, b);
    await b.value('image:fetch', { contactId: aliceId, id });
    await quiet(net, a, b);
    const [line] = await b.value('chat:history', { contactId: aliceId });
    for (const arg of [
      {}, { contactId: aliceId }, { contactId: aliceId, historyId: line.id, imageId: id }, { vaultId: id }, { contactId: aliceId, imageId: '../x' },
      { contactId: '../x', imageId: id }, { contactId: aliceId, imageId: id, extra: 1 }, null,
    ]) await b.failure('image:ask-export', arg);
    await a.failure('image:ask-export', { contactId: bobId, imageId: id });
    assert.deepEqual(await b.value('image:ask-export', { contactId: aliceId, historyId: line.id }), { id });
    assert.deepEqual(await b.value('image:ask-export', { contactId: aliceId, imageId: id }), { already: true });
    await quiet(net, a, b);
    assert.deepEqual(a.events.filter((e) => e.type === 'image:export-asked'), [{
      type: 'image:export-asked', contactId: bobId, name: 'Bob', id,
    }]);
    assert.deepEqual(b.events.filter((e) => e.type === 'image:export-asked' || e.type === 'image:exportable'), []);
    await b.value('session:lock');
    assert.deepEqual(await b.call('image:ask-export', { contactId: aliceId, imageId: id }), { ok: false, error: 'locked' });
  });
}

test('own devices: marking answers a refusal as data, a send to an unmarked contact answers its code, and the three channels are refused while locked or malformed', async (t) => {
  const { a, bobId } = await pair(t, MODES['tox-like']);
  const vaultId = 'AAAAAAAAAAAAAAAAAAAAAA';
  assert.deepEqual(await a.value('vault:own-devices'), []);
  assert.deepEqual(await a.value('vault:send-own', { vaultId, contactId: bobId }), { outcome: 'NOT_OWN_DEVICE' });
  assert.deepEqual(await a.value('vault:mark-own', { contactId: bobId, digits: '0' }), { code: 'WRONG_DIGITS' });
  assert.deepEqual(await a.value('vault:own-devices'), []);
  const { digits } = await a.value('chat:safety', { contactId: bobId });
  const marked = await a.value('vault:mark-own', { contactId: bobId, digits });
  assert.deepEqual(marked, { devices: [{ contactId: bobId, name: 'Bob', keyChangePending: false }] });
  assert.deepEqual(await a.value('vault:own-devices'), marked.devices);
  assert.deepEqual(await a.value('vault:unmark-own', { contactId: bobId }), { devices: [] });
  assert.deepEqual(await a.value('vault:own-devices'), []);
  assert.deepEqual(await a.value('vault:unmark-own', { contactId: bobId }), { devices: [] });
  for (const [channel, arg] of [
    ['vault:unmark-own', {}],
    ['vault:unmark-own', { contactId: 7 }],
    ['vault:mark-own', { contactId: bobId, digits: 7 }],
    ['vault:mark-own', { contactId: bobId, digits: 'x'.repeat(81) }],
    ['vault:mark-own', { contactId: bobId }],
    ['vault:send-own', { vaultId: '../x', contactId: bobId }],
    ['vault:send-own', { vaultId }],
  ]) await a.failure(channel, arg);
  await a.value('session:lock');
  for (const [channel, arg] of [
    ['vault:own-devices'], ['vault:mark-own', { contactId: bobId, digits }], ['vault:unmark-own', { contactId: bobId }], ['vault:send-own', { vaultId, contactId: bobId }],
  ]) assert.deepEqual(await a.call(channel, arg), { ok: false, error: 'locked' }, channel);
});

test('own devices: send-choices and the three from-devices channels reach the engine, names leave the host cleaned, a full Vault leaves the entry, and every channel is refused while locked or malformed', async (t) => {
  const p = await ownDevicePair(t, MODES['tox-like'], { phoneName: 'Phone\u0007\u202e<b>x</b>', homeName: 'Home\u0007' });
  const { phone, home } = p;
  assert.deepEqual(await phone.value('vault:send-choices', { vaultId: p.vaultId }), [{
    contactId: p.homeId, name: 'Home\uFFFD', keyChangePending: false, kind: null, blocked: null,
  }]);
  assert.deepEqual(await home.value('vault:from-devices'), []);
  assert.deepEqual(await p.send(), { outcome: 'accepted' });
  assert.equal((await phone.value('vault:send-choices', { vaultId: p.vaultId }))[0].kind, 'messenger');
  const [waiting] = await home.value('vault:from-devices');
  assert.deepEqual(waiting, {
    id: waiting.id, contactId: p.phoneId, name: 'Phone\uFFFD\uFFFD<b>x</b>', mime: 'image/png', bytes: p.bytes.length,
  });
  assert.match(waiting.id, /^[0-9a-f]{32}$/);

  while ((await home.value('vault:list')).length < 32) await home.value('vault:keep', { contactId: p.phoneId, imageId: p.imageId });
  assert.deepEqual(await home.value('vault:from-devices-accept', { id: waiting.id }), { code: 'VAULT_FULL' });
  assert.deepEqual(await home.value('vault:from-devices'), [waiting]);
  const [first] = await home.value('vault:list');
  await home.value('vault:remove', { vaultId: first.id });
  const { vaultId } = await home.value('vault:from-devices-accept', { id: waiting.id });
  assert.deepEqual(await home.value('vault:from-devices'), []);
  assert.ok((await home.value('vault:list')).some((file) => file.id === vaultId));
  assert.deepEqual(await home.value('vault:from-devices-accept', { id: waiting.id }), { code: 'NOT_AVAILABLE' });

  assert.deepEqual(await p.send(), { outcome: 'accepted' });
  const [again] = await home.value('vault:from-devices');
  assert.equal(await home.value('vault:from-devices-discard', { id: again.id }), true);
  assert.deepEqual(await home.value('vault:from-devices'), []);
  assert.equal(await home.value('vault:from-devices-discard', { id: again.id }), true);

  for (const [channel, arg] of [
    ['vault:send-choices', { vaultId: '../x' }], ['vault:send-choices', {}],
    ['vault:from-devices-accept', { id: 'A'.repeat(32) }], ['vault:from-devices-accept', {}],
    ['vault:from-devices-discard', { id: '../x' }], ['vault:from-devices-discard', null],
  ]) await home.failure(channel, arg);
  await home.value('session:lock');
  for (const [channel, arg] of [
    ['vault:send-choices', { vaultId: p.vaultId }], ['vault:from-devices'], ['vault:from-devices-accept', { id: again.id }], ['vault:from-devices-discard', { id: again.id }],
  ]) assert.deepEqual(await home.call(channel, arg), { ok: false, error: 'locked' }, channel);
});
