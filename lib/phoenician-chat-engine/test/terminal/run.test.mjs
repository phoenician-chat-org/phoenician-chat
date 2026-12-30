import test from 'node:test';
import assert from 'node:assert/strict';
import { SAVE_FAILED_TEXT, START_FAILED_TEXT, roomUnlockText } from '../../src/text/warnings.js';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import {
  parseTerminalOptions, usage, overlayFor, observeEngine, OVERLAY_EVENTS, EXIT, exitWith, chat, NO_PROXY, PROXY_NEEDS_TOR, TOR_FLAGS_NEED_TOR, TOR_BRIDGE_USAGE, promptNewPassphrase, unlockByPin, askKeepWipePin, showNotMoved,
} from '../../terminal/run.js';
import { RoomUnlockError } from '../../src/session/roomProfiles.js';
import { CREDENTIAL_WORDS, MOVE_NOTICE_WORDS } from '../../src/text/credentials.js';
import { validatePassphraseCredential } from '../../lib/phoenician-core/js/lib/strength.js';
import { scoreTypedPassphrase } from '../../src/session/strength.js';
import { MODES, makeUser, connect, settle } from '../engine/helpers.mjs';
import { tempDir } from '../helpers.mjs';
import { runTerminal, openSlotProfiles } from '../fast-kdf.mjs';

const STRONG = 'tundra violin pepper kettle orbit';
const coreRefusal = async (pass, confirm) => (await validatePassphraseCredential({ pass, confirm, scoreFn: async () => ({ score: 4, warning: '' }) })).message;

const NOTICE ='Test Phoenician\nCopyright (C) 2026 Phoenician\nIt comes with ABSOLUTELY NO WARRANTY.';

function brandOver(driver, patch = {}) {
  return {
    id: 'test-phoenician',
    dataDirName: 'test-phoenician',
    legalNotice: NOTICE,
    drivers: [{ id: driver.id, create: () => driver }],
    carrier: 'the fake network',
    bridgeName: 'testPhoenician',
    ...patch,
  };
}

const TOX_BRAND = brandOver(MODES['tox-like']().driver);
const OTHER_BRAND = Object.freeze({ ...TOX_BRAND, id: 'other-brand', dataDirName: 'other-brand', legalNotice: 'Other notice' });
const PROXY_BRAND = brandOver(MODES['tox-like']().driver, {
  network: ({ tor, proxy }) => {
    if (tor && proxy) throw new Error('--tor and --proxy cannot be used together. Pick one.');
    if (tor) return { status: { mode: 'tor', proxy: '127.0.0.1:9050' }, probe: async () => false };
    return proxy ? { status: { mode: 'proxy', proxy }, probe: async () => true } : { status: { mode: 'direct', proxy: null }, probe: async () => true };
  },
});

const tick = () => new Promise((resolve) => { setImmediate(resolve); });

test('options default the data dir from the brand', () => {
  assert.equal(path.basename(parseTerminalOptions([], TOX_BRAND).dataDir), 'test-phoenician');
  assert.equal(path.basename(parseTerminalOptions([], OTHER_BRAND).dataDir), 'other-brand');
  assert.equal(parseTerminalOptions(['--data-dir', '/x'], OTHER_BRAND).dataDir, '/x');
});

test('--no-anim is accepted and off by default; --idle-lock is strict', () => {
  assert.equal(parseTerminalOptions([], TOX_BRAND).noAnim, false);
  assert.equal(parseTerminalOptions(['--no-anim'], TOX_BRAND).noAnim, true);
  assert.equal(parseTerminalOptions(['--idle-lock', '0'], TOX_BRAND).idleMs, 0);
  assert.equal(parseTerminalOptions([], TOX_BRAND).idleMs, 600_000);
  for (const bad of ['soon', '-1', '1e3', '', 'Infinity']) assert.throws(() => parseTerminalOptions([`--idle-lock=${bad}`], TOX_BRAND), /--idle-lock takes minutes/, bad);
});

test('--tor chooses the Tor half, --proxy names where Tor listens, and a brand without a network refuses both', () => {
  assert.equal(parseTerminalOptions([], PROXY_BRAND).half, 'direct');
  assert.equal(parseTerminalOptions(['--tor'], PROXY_BRAND).half, 'tor');
  assert.deepEqual(parseTerminalOptions(['--tor'], PROXY_BRAND).torFlags, { tor: true });
  assert.deepEqual(parseTerminalOptions(['--tor', '--proxy', '10.0.0.1:1080'], PROXY_BRAND).torFlags, { proxy: '10.0.0.1:1080' });
  assert.throws(() => parseTerminalOptions(['--proxy', '10.0.0.1:1080'], PROXY_BRAND), { message: PROXY_NEEDS_TOR });
  assert.throws(() => parseTerminalOptions(['--tor'], TOX_BRAND), { message: NO_PROXY });
  assert.throws(() => parseTerminalOptions(['--proxy', '10.0.0.1:1080'], TOX_BRAND), { message: NO_PROXY });
});

test('usage names the brand and ends with its legal notice; --no-anim only with an overlay', () => {
  const plain = usage(TOX_BRAND);
  assert.match(plain, /^Usage: test-phoenician \[options\]/);
  assert.ok(plain.endsWith(`\n\n${NOTICE}`));
  assert.doesNotMatch(plain, /--no-anim|--tor|--proxy/);
  for (const flag of ['--tor ', '--proxy IP:PORT', '--tor-bridge KIND', '--tor-forget-state']) assert.ok(usage(PROXY_BRAND).includes(`\n  ${flag}`), flag);
  const animated = usage(OTHER_BRAND, { withAnimations: true });
  assert.match(animated, /^Usage: other-brand/);
  assert.match(animated, /--no-anim/);
  assert.ok(animated.endsWith('Other notice'));
  assert.doesNotMatch(usage(PROXY_BRAND, { withAnimations: true }), /Tox|SimpleX/);
});

test('the overlay runs only on a TTY and without --no-anim', () => {
  const overlay = {};
  assert.equal(overlayFor(overlay, { noAnim: false, stdout: { isTTY: true } }), overlay);
  assert.equal(overlayFor(overlay, { noAnim: true, stdout: { isTTY: true } }), null);
  assert.equal(overlayFor(overlay, { noAnim: false, stdout: { isTTY: false } }), null);
  assert.equal(overlayFor(overlay, { noAnim: false, stdout: {} }), null);
  assert.equal(overlayFor(null, { noAnim: false, stdout: { isTTY: true } }), null);
});

class FakeEngine extends EventEmitter {
  #contacts = [{ id: 'c1', name: 'Mal\u001b[31mlory‮' }];

  sent = [];

  async contacts() {
    return this.#contacts;
  }

  async send(contactId, text) {
    this.sent.push({ contactId, text });
    return { localId: 7, status: 'sent', historyId: null };
  }
}

test('the overlay gets engine events with a safe name and never the message text', async () => {
  const engine = new FakeEngine();
  const seen = [];
  const { detach } = observeEngine(engine, (event) => seen.push(event));
  engine.emit('message', { contactId: 'c1', text: 'secret words', at: 1 });
  engine.emit('presence', { contactId: 'c1', online: false });
  await tick();
  assert.equal(seen.length, 2);
  assert.deepEqual(Object.keys(seen[0]).sort(), ['contactId', 'localId', 'name', 'online', 'type']);
  assert.equal(seen[0].type, 'message');
  assert.equal(seen[1].online, false);
  for (const event of seen) {
    assert.doesNotMatch(event.name, /[\u001b‮]/);
    assert.doesNotMatch(JSON.stringify(event), /secret words/);
  }
  detach();
  for (const type of OVERLAY_EVENTS) assert.equal(engine.listenerCount(type), 0, type);
});

test('the observed engine reports sends and otherwise behaves like the engine', async () => {
  const engine = new FakeEngine();
  const seen = [];
  const observer = observeEngine(engine, (event) => seen.push(event));
  const result = await observer.engine.send('c1', 'hello');
  assert.deepEqual(result, { localId: 7, status: 'sent', historyId: null });
  assert.deepEqual(engine.sent, [{ contactId: 'c1', text: 'hello' }]);
  assert.equal((await observer.engine.contacts()).length, 1, 'private fields still work through the proxy');
  await tick();
  assert.equal(seen.length, 1);
  assert.equal(seen[0].type, 'send');
  assert.equal(seen[0].localId, 7);
  observer.detach();
});

test('the overlay events and exit codes are both apps\'', () => {
  assert.deepEqual(OVERLAY_EVENTS, ['online', 'presence', 'handshake', 'keyChanged', 'message', 'sent', 'receipt']);
  assert.deepEqual(EXIT, { OK: 0, ERROR: 1, USAGE: 2, WRONG_CREDENTIAL: 3 });
  assert.ok(Object.isFrozen(OVERLAY_EVENTS));
});

function sink() {
  const stream = new PassThrough();
  let text = '';
  stream.on('data', (chunk) => { text += chunk; });
  return { stream, text: () => text };
}

function scriptedIo(pins = []) {
  const input = new PassThrough();
  const output = sink();
  const errors = sink();
  const prompts = [];
  const queue = [...pins];
  return {
    io: {
      input,
      output: output.stream,
      errors: errors.stream,
      readSecret: async (prompt) => {
        prompts.push(prompt);
        if (queue.length === 0) throw new Error('no more PINs scripted');
        return new TextEncoder().encode(queue.shift());
      },
    },
    input,
    prompts,
    out: output.text,
    err: errors.text,
  };
}

test('runTerminal answers --help with the brand\'s usage and a bad flag with the usage code', async () => {
  const help = scriptedIo();
  assert.equal(await runTerminal({
    brand: OTHER_BRAND, argv: ['--help'], overlay: {}, io: help.io,
  }), EXIT.OK);
  assert.match(help.err(), /^Usage: other-brand \[options\][\s\S]*--no-anim[\s\S]*Other notice\n/);
  const bad = scriptedIo();
  assert.equal(await runTerminal({ brand: TOX_BRAND, argv: ['--bogus'], io: bad.io }), EXIT.USAGE);
  assert.match(bad.err(), /Error: [^\n]*bogus[\s\S]*Usage: test-phoenician/);
  const idle = scriptedIo();
  assert.equal(await runTerminal({ brand: TOX_BRAND, argv: ['--idle-lock', 'soon'], io: idle.io }), EXIT.USAGE);
  assert.match(idle.err(), /Error: --idle-lock takes minutes/);
  const proxyAlone = scriptedIo();
  assert.equal(await runTerminal({ brand: PROXY_BRAND, argv: ['--proxy', '1.2.3.4:5'], io: proxyAlone.io }), EXIT.USAGE);
  assert.match(proxyAlone.err(), /Error: --proxy names where Tor listens; use it with --tor\.\n[\s\S]*Usage:/);
});

test('runTerminal reports a driver the brand cannot build and stops', async () => {
  const run = scriptedIo();
  const broken = brandOver(MODES['tox-like']().driver, {
    drivers: [{ id: 'tox', create: () => { throw new Error('The network library is not built.\u001b[2J'); } }],
  });
  assert.equal(await runTerminal({ brand: broken, argv: ['--data-dir', await tempDir()], io: run.io }), EXIT.ERROR);
  assert.equal(run.err(), 'Error: The network library is not built.�[2J\n');
});

test('runTerminal reports a brand policy with an unknown key and stops before opening profiles', async () => {
  const run = scriptedIo();
  const dataDir = await tempDir();
  const broken = brandOver(MODES['tox-like']().driver, { policy: { lastSeen: true } });
  assert.equal(await runTerminal({ brand: broken, argv: ['--data-dir', dataDir], io: run.io }), EXIT.ERROR);
  assert.equal(run.err(), 'Error: unknown policy key lastSeen\n');
});

test('exitWith sets the exit code from the result or reports the error', async (t) => {
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  const lines = [];
  const write = process.stderr.write;
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
  try {
    exitWith(Promise.resolve(EXIT.WRONG_CREDENTIAL));
    await tick();
    assert.equal(process.exitCode, EXIT.WRONG_CREDENTIAL);
    exitWith(Promise.reject(new Error('boom')));
    await tick();
    assert.equal(process.exitCode, EXIT.ERROR);
  } finally {
    process.stderr.write = write;
  }
  assert.equal(lines.join(''), 'Error: boom\n');
});

test('exitWith ends the process at once on a fatal error, and not on any other', async (t) => {
  const exitCode = process.exitCode;
  t.after(() => { process.exitCode = exitCode; });
  const exit = t.mock.method(process, 'exit', () => {});
  t.mock.method(process.stderr, 'write', () => true);
  exitWith(Promise.reject(new Error('boom')));
  await tick();
  assert.equal(exit.mock.callCount(), 0);
  exitWith(Promise.reject(Object.assign(new Error('not stopped'), { fatal: true })));
  await tick();
  assert.deepEqual(exit.mock.calls.map((call) => call.arguments), [[EXIT.ERROR]]);
});

function recordingOverlay() {
  const calls = [];
  return {
    calls,
    attach: ({ rl, stdout }) => calls.push({ type: 'attach', rl: Boolean(rl), stdout: Boolean(stdout) }),
    event: (event) => calls.push(event),
    detach: () => calls.push({ type: 'detach' }),
  };
}

for (const mode of Object.keys(MODES)) {
  test(`${mode}: chat runs commands until /quit and gives the overlay engine events without the text`, async (t) => {
    const net = MODES[mode]();
    const alice = await makeUser(t, net);
    const bob = await makeUser(t, net);
    const { bId } = await connect(net, alice, bob);
    const output = sink();
    const input = new PassThrough();
    const overlay = recordingOverlay();
    const listenersBefore = OVERLAY_EVENTS.map((type) => alice.engine.listenerCount(type));
    const done = chat(alice.engine, 0, overlay, {
      input, output: output.stream, capabilities: net.driver.capabilities, about: NOTICE,
    });
    await bob.engine.send(bId, 'secret words');
    await settle(net, [alice.engine, bob.engine]);
    await tick();
    input.write('/help\n');
    input.write('/about\n');
    input.write('/quit\n');
    assert.equal(await done, 'quit');
    assert.match(output.text(), /Unlocked\./);
    assert.match(output.text(), /\/about/);
    assert.match(output.text(), /NO WARRANTY/);
    assert.deepEqual(overlay.calls[0], { type: 'attach', rl: true, stdout: true });
    assert.deepEqual(overlay.calls.at(-1), { type: 'detach' });
    assert.ok(overlay.calls.some((c) => c.type === 'message' && c.name === 'Bob'));
    assert.doesNotMatch(JSON.stringify(overlay.calls), /secret words/);
    assert.deepEqual(OVERLAY_EVENTS.map((type) => alice.engine.listenerCount(type)), listenersBefore, 'the overlay and controller listeners are removed');
  });

  test(`${mode}: chat ends with lock when idle, and with quit at end of input`, async (t) => {
    const net = MODES[mode]();
    const alice = await makeUser(t, net);
    const idle = sink();
    assert.equal(await chat(alice.engine, 20, null, { input: new PassThrough(), output: idle.stream }), 'lock');
    assert.match(idle.text(), /Idle - locking\./);
    const eof = new PassThrough();
    const done = chat(alice.engine, 0, null, { input: eof, output: sink().stream });
    eof.end();
    assert.equal(await done, 'quit');
  });

  test(`${mode}: chat calls onShown once, after the unlocked line and the prompt are out`, async (t) => {
    const net = MODES[mode]();
    const alice = await makeUser(t, net);
    const out = sink();
    const shownAfter = [];
    const eof = new PassThrough();
    const done = chat(alice.engine, 0, null, { input: eof, output: out.stream, onShown: () => shownAfter.push(out.text()) });
    eof.end();
    assert.equal(await done, 'quit');
    assert.equal(shownAfter.length, 1);
    assert.match(shownAfter[0], /\S/);
    assert.ok(out.text().startsWith(shownAfter[0]));
  });

  test(`${mode}: chat ends with lock and the save-failed line when the session reports a failed save, and stops listening`, async (t) => {
    const net = MODES[mode]();
    const alice = await makeUser(t, net);
    const out = sink();
    let listener = null;
    let stopped = 0;
    const onSessionEnd = (fn) => {
      listener = fn;
      return () => { stopped += 1; };
    };
    const done = chat(alice.engine, 0, null, { input: new PassThrough(), output: out.stream, onSessionEnd });
    listener({ code: 'SAVE_FAILED' });
    assert.equal(await done, 'lock');
    assert.ok(out.text().includes(SAVE_FAILED_TEXT));
    assert.equal(stopped, 1);
  });

  test(`${mode}: chat ends with cut when its signal aborts, and prints nothing after it`, async (t) => {
    const net = MODES[mode]();
    const alice = await makeUser(t, net);
    const out = sink();
    const overlay = recordingOverlay();
    const cut = new AbortController();
    const done = chat(alice.engine, 0, overlay, { input: new PassThrough(), output: out.stream, cut: cut.signal });
    alice.engine.emit('online', { online: true });
    const spoken = out.text();
    cut.abort();
    const callsAtCut = overlay.calls.length;
    alice.engine.emit('online', { online: false });
    alice.engine.emit('warning', { contactId: null, text: 'late words' });
    assert.equal(await done, 'cut');
    await tick();
    assert.doesNotMatch(out.text().slice(spoken.length), /[a-z]{3}/i);
    assert.deepEqual(overlay.calls.slice(callsAtCut).filter(({ type }) => type !== 'detach' && type !== 'online'), []);
    assert.ok(overlay.calls.filter(({ type }) => type === 'online').length <= 1);
  });
}

async function until(check) {
  const deadline = Date.now() + 30_000;
  while (!check() && Date.now() < deadline) await new Promise((resolve) => { setTimeout(resolve, 5); });
  if (!check()) throw new Error('timed out');
}

const SLOT_FORMAT = Object.freeze({ rooms: false });
const unlockedCount = (text) => text.split('Unlocked.').length - 1;

async function session(net, brand, dataDir, pins, sessions, options = {}) {
  const run = scriptedIo(pins);
  const done = runTerminal({
    brand, argv: ['--data-dir', dataDir, '--idle-lock', '0'], io: run.io, ...options,
  });
  for (const [i, lines] of sessions.entries()) {
    await until(() => unlockedCount(run.out()) > i);
    await net.settle();
    await tick();
    for (const line of lines) run.input.write(`${line}
`);
  }
  const code = await done;
  return {
    code, out: run.out(), err: run.err(), prompts: run.prompts,
  };
}

for (const mode of Object.keys(MODES)) {
  test(`${mode}: a new profile is made with a confirmed passphrase, then unlocked, locked and unlocked again`, async () => {
    const net = MODES[mode]();
    const brand = brandOver(net.driver);
    const dataDir = await tempDir();
    const made = await session(net, brand, dataDir, ['ab', 'ab', 'first-pin-1', 'other-pin-1', 'first-pin-1', 'first-pin-1'], [['/quit']]);
    assert.equal(made.code, EXIT.OK);
    const [entry, confirm, again, againConfirm, last, lastConfirm] = made.prompts;
    assert.equal(made.prompts.length, 6);
    assert.deepEqual([again, againConfirm, last, lastConfirm], [entry, confirm, entry, confirm]);
    assert.notEqual(entry, confirm);
    const tooShort = made.err.indexOf(`Error: ${await coreRefusal('ab', 'ab')}\n`);
    const mismatch = made.err.indexOf(`Error: ${await coreRefusal('first-pin-1', 'other-pin-1')}\n`);
    assert.ok(tooShort >= 0 && mismatch > tooShort, made.err);
    assert.ok(made.err.endsWith('\nConnecting…\n'), made.err);

    const locked = await session(net, brand, dataDir, ['first-pin-1', 'first-pin-1'], [['/lock'], ['/quit']]);
    assert.equal(locked.code, EXIT.OK);
    assert.equal(locked.prompts.length, 2);
    assert.equal(locked.prompts[0], locked.prompts[1]);
    assert.ok(!made.prompts.includes(locked.prompts[0]), 'unlock asks with its own prompt');
    assert.equal(locked.err, 'Connecting…\nLocked.\nConnecting…\n');
  });

  test(`${mode}: the new-passphrase prompt re-asks after a short, a mismatched and a weak entry and wipes every rejected buffer`, async () => {
    const entries = ['abc', 'abc', 'first-pin-1', 'other-pin-1', 'password123', 'password123', STRONG, STRONG];
    const given = [];
    const failures = [];
    const io = {
      readSecret: async () => {
        const bytes = new TextEncoder().encode(entries[given.length]);
        given.push(bytes);
        return bytes;
      },
      fail: (text) => failures.push(text),
    };
    const { normalPin, duressPin } = await promptNewPassphrase(io);
    assert.equal(given.length, 8);
    assert.equal(normalPin, given[6]);
    assert.equal(duressPin, null);
    const weak = await validatePassphraseCredential({ pass: 'password123', confirm: 'password123', scoreFn: scoreTypedPassphrase });
    assert.equal(weak.ok, false);
    assert.deepEqual(failures, [await coreRefusal('abc', 'abc'), await coreRefusal('first-pin-1', 'other-pin-1'), weak.message]);
    for (const rejected of [...given.slice(0, 6), given[7]]) assert.ok(rejected.every((b) => b === 0), 'a rejected or confirming buffer is wiped');
    assert.equal(new TextDecoder().decode(normalPin), STRONG);
  });

  test(`${mode}: the new-passphrase prompt scores with the scorer it is given, once per confirmed entry`, async () => {
    const entries = ['first-pin-1', 'first-pin-1'];
    let calls = 0;
    const io = {
      readSecret: async () => new TextEncoder().encode(entries.shift()),
      fail: () => assert.fail('nothing is refused'),
    };
    await promptNewPassphrase(io, { scorePassphrase: async () => { calls += 1; return { score: 4, warning: '' }; } });
    assert.equal(calls, 1);
  });

  test(`${mode}: three wrong PINs end with the credential code`, async () => {
    const net = MODES[mode]();
    const dataDir = await tempDir();
    const profiles = await openSlotProfiles(dataDir, { drivers: [net.driver] });
    (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
    await profiles.close();
    const run = scriptedIo(['wrong-1', 'wrong-2', 'wrong-3']);
    assert.equal(await runTerminal({ brand: brandOver(net.driver), argv: ['--data-dir', dataDir], io: run.io }), EXIT.WRONG_CREDENTIAL);
    assert.equal(run.err(), `Error: ${CREDENTIAL_WORDS.typed.incorrect}\n`.repeat(3));
  });

  test(`${mode}: an unlock prints that the profile is unlocked, under either PIN`, async () => {
    const net = MODES[mode]();
    const brand = brandOver(net.driver);
    const dataDir = await tempDir();
    const profiles = await openSlotProfiles(dataDir, { drivers: [net.driver] });
    (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
    await profiles.close();
    const filled = await session(net, brand, dataDir, ['normal-pin-1'], [['/invite Carol', '/quit']], SLOT_FORMAT);
    assert.match(filled.out, /One-time link for Carol/);

    const normal = await session(net, brand, dataDir, ['normal-pin-1'], [['/quit']], SLOT_FORMAT);
    const duress = await session(net, brand, dataDir, ['duress-pin-1'], [['/quit']], SLOT_FORMAT);
    assert.equal(duress.code, normal.code);
    assert.deepEqual(duress.prompts, normal.prompts);
    assert.equal(duress.err, normal.err);
    assert.equal(duress.out, normal.out);
    assert.match(normal.out, /Unlocked\./);
  });
}

test('the unlock loop never branches on the unlock outcome beyond reject', () => {
  const source = fs.readFileSync(new URL('../../terminal/run.js', import.meta.url), 'utf8');
  assert.doesNotMatch(source, /outcome === ['"](?:duress|normal|created)['"]/);
  assert.match(source, /result\.outcome !== 'reject'/);
  assert.match(source, /groupInvitePolicy: brand\.groupInvitePolicy/);
  assert.doesNotMatch(source.replace(/^.*\/\/.*$/gm, ''), /\bTox\b|SimpleX/);
});

test('a user setting moved with /set is written to settings.json and is in force at the next start', async () => {
  const net = MODES['tox-like']();
  const brand = brandOver(net.driver, { policy: { retentionDefault: '1h' }, userSettings: ['retentionDefault'] });
  const dataDir = await tempDir();
  const settingsFile = path.join(dataDir, 'settings.json');
  const made = await session(net, brand, dataDir, ['first-pin-1', 'first-pin-1'], [['/settings', '/quit']]);
  assert.match(made.out, /retention 1h - .*: Keep 1 hour/);
  assert.equal(fs.existsSync(settingsFile), false, 'creating, unlocking and listing write no settings');

  const moved = await session(net, brand, dataDir, ['first-pin-1'], [['/set retention forever', '/quit']]);
  assert.match(moved.out, /Keep until cleared\. A change takes effect the next time the app starts\./);
  assert.equal(JSON.parse(fs.readFileSync(settingsFile, 'utf8')).settings.retentionDefault, 'forever');

  const next = await session(net, brand, dataDir, ['first-pin-1'], [['/invite Carol', '/chat Carol', '/quit']]);
  assert.match(next.out, /— Carol \(kept until cleared\) —/);
});

test('--tor-bridge and --tor-forget-state override the tor settings for one run, and only with --tor', () => {
  assert.deepEqual(parseTerminalOptions(['--tor'], PROXY_BRAND).torOverride, {});
  assert.equal(parseTerminalOptions(['--tor'], PROXY_BRAND).proxyGiven, false);
  assert.equal(parseTerminalOptions(['--tor', '--proxy', '10.0.0.1:1080'], PROXY_BRAND).proxyGiven, true);
  assert.deepEqual(parseTerminalOptions(['--tor', '--tor-bridge', 'snowflake'], PROXY_BRAND).torOverride, { bridge: 'snowflake' });
  assert.deepEqual(parseTerminalOptions(['--tor', '--tor-forget-state', '--tor-bridge=none'], PROXY_BRAND).torOverride, { bridge: 'none', keepState: false });
  assert.throws(() => parseTerminalOptions(['--tor', '--tor-bridge', 'webtunnel'], PROXY_BRAND), { message: TOR_BRIDGE_USAGE });
  assert.throws(() => parseTerminalOptions(['--tor-bridge', 'obfs4'], PROXY_BRAND), { message: TOR_FLAGS_NEED_TOR });
  assert.throws(() => parseTerminalOptions(['--tor-forget-state'], PROXY_BRAND), { message: TOR_FLAGS_NEED_TOR });
  assert.throws(() => parseTerminalOptions(['--tor-forget-state'], TOX_BRAND), { message: NO_PROXY });
});

test('a room refusal at the terminal prints its sentence and gives the try back', async () => {
  const answers = [new RoomUnlockError('STORAGE_RESTART'), new RoomUnlockError('STORAGE_RESTART'), null, null, null];
  const failed = [];
  let asked = 0;
  const profiles = {
    async unlock() {
      const answer = answers.shift();
      if (answer) throw answer;
      return { outcome: 'reject' };
    },
  };
  const io = {
    readSecret: async () => { asked += 1; return new TextEncoder().encode('4401'); },
    fail: (line) => failed.push(line),
  };
  assert.equal(await unlockByPin(profiles, io), null);
  assert.equal(asked, 5);
  assert.deepEqual(failed.slice(0, 2), [roomUnlockText('STORAGE_RESTART'), roomUnlockText('STORAGE_RESTART')]);
  assert.equal(failed.length, 5);
});

function wipeAskSession({ asked = true, keeps = [] } = {}) {
  const calls = [];
  return {
    calls,
    keepDuressAsked: asked,
    notMoved: null,
    skipDuress() { calls.push('skip'); },
    async keepDuress({ pin }) {
      calls.push(new TextDecoder().decode(pin));
      return keeps.shift() === true;
    },
  };
}

function recordingIo(secrets) {
  const lines = [];
  return {
    lines,
    readSecret: async (prompt) => { lines.push(`? ${prompt}`); return new TextEncoder().encode(secrets.shift()); },
    info: (line) => lines.push(line),
    fail: (line) => lines.push(`! ${line}`),
  };
}

test('after a move the terminal asks for the old Wipe passphrase: a wrong entry asks again after the delay, an empty one skips, a right one keeps it; no ask when none is due', async () => {
  const words = CREDENTIAL_WORDS.typed;
  const skipping = wipeAskSession();
  const io = recordingIo(['wrong words', '']);
  await askKeepWipePin(skipping, io, { delayMs: 0 });
  assert.deepEqual(skipping.calls, ['wrong words', 'skip']);
  const prompt = `? ${words.keepTitle} (empty to skip): `;
  assert.deepEqual(io.lines, [words.keepText, prompt, `! ${words.incorrect}`, prompt]);
  const keeping = wipeAskSession({ keeps: [true] });
  await askKeepWipePin(keeping, recordingIo(['old wipe words']), { delayMs: 0 });
  assert.deepEqual(keeping.calls, ['old wipe words']);
  const none = wipeAskSession({ asked: false });
  const quiet = recordingIo([]);
  await askKeepWipePin(none, quiet, { delayMs: 0 });
  assert.deepEqual([none.calls, quiet.lines], [[], []]);
});

test('the terminal lists once what a move left out, with safe contact names', () => {
  const session = {
    notMoved: {
      contacts: ['Ana\u001b[31m', 'Bo'], identities: 1, images: 0, vaultFiles: 2, groups: 0, devices: 0, name: false, cellFiles: ['media'],
    },
  };
  const io = recordingIo([]);
  showNotMoved(session, io);
  assert.equal(session.notMoved, null);
  assert.equal(io.lines[0], MOVE_NOTICE_WORDS.intro);
  assert.equal(io.lines.length, 5);
  assert.equal(io.lines.some((line) => line.includes('\u001b')), false);
  showNotMoved(session, io);
  assert.equal(io.lines.length, 5);
});

test('every unlocked session meets the one-time ask and the not-moved list before the engine starts', () => {
  const source = fs.readFileSync(new URL('../../terminal/run.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  assert.match(source, /if \(!session\) return EXIT\.WRONG_CREDENTIAL;\n\s+await askKeepWipePin\(session, io\);\n\s+showNotMoved\(session, io\);\n/);
  assert.ok(source.indexOf('await askKeepWipePin(session, io);') < source.indexOf('engine = buildEngine('));
});

function v5Contact() {
  const b64 = (bytes, fill) => Buffer.alloc(bytes, fill).toString('base64').replace(/=+$/, '');
  const p256 = (fill) => ({ kty: 'EC', crv: 'P-256', x: b64(32, fill), y: b64(32, fill + 1) });
  return {
    id: '00000000-0000-4000-8000-000000000001',
    name: 'Old',
    format: 5,
    myPublicKey: p256(1),
    myPrivateKey: { ...p256(1), d: b64(32, 3) },
    myKemSeed: b64(64, 1),
    myKemPublicKey: b64(1184, 1),
    myKemKeyHash: b64(32, 1),
    theirPublicKey: p256(101),
    theirKemKeyHash: b64(32, 101),
    pseudonym: 'old-1',
    verified: true,
    replayCache: [],
    createdAt: 1_700_000_000_000,
    fakeRef: '1'.repeat(32),
  };
}

function brandWithStart(driver, start) {
  const adapted = Object.freeze({
    ...driver,
    open(context) {
      const connection = driver.open(context);
      const startNow = connection.start.bind(connection);
      connection.start = () => start(startNow);
      return connection;
    },
  });
  return brandOver(adapted);
}

async function slotProfileDir(driver) {
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers: [driver] });
  (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
  await profiles.close();
  return dataDir;
}

for (const pin of ['normal-pin-1', 'duress-pin-1']) {
  test(`the unlocked screen shows while a network start is held, a command waits for it and /quit does not (${pin})`, async () => {
    const { driver } = MODES['simplex-like']();
    const dataDir = await slotProfileDir(driver);
    let release;
    const held = new Promise((resolve) => { release = resolve; });
    let starting = false;
    const brand = brandWithStart(driver, async (start) => {
      starting = true;
      await held;
      return start();
    });
    const run = scriptedIo([pin]);
    const done = runTerminal({
      brand, argv: ['--data-dir', dataDir, '--idle-lock', '0'], io: run.io, ...SLOT_FORMAT,
    });
    await until(() => unlockedCount(run.out()) === 1 && starting);
    run.input.write('/invite Carol\n');
    for (let i = 0; i < 20; i += 1) await tick();
    assert.doesNotMatch(run.out(), /One-time link|Error/);
    release();
    await until(() => /One-time link for Carol/.test(run.out()));
    run.input.write('/quit\n');
    assert.equal(await done, EXIT.OK);

    let releaseAgain;
    const heldAgain = new Promise((resolve) => { releaseAgain = resolve; });
    const again = scriptedIo([pin]);
    const quitting = runTerminal({
      brand: brandWithStart(driver, async (start) => {
        await heldAgain;
        return start();
      }),
      argv: ['--data-dir', dataDir, '--idle-lock', '0'],
      io: again.io,
      ...SLOT_FORMAT,
    });
    await until(() => unlockedCount(again.out()) === 1);
    again.input.write('/quit\n');
    releaseAgain();
    assert.equal(await quitting, EXIT.OK);
    assert.doesNotMatch(again.out() + again.err(), /Error/);
  });
}

async function endedByFailedStart(t, pin, failure) {
  const { driver } = MODES['tox-like']();
  const dataDir = await slotProfileDir(driver);
  const run = scriptedIo([pin]);
  const reported = [];
  const exitCode = process.exitCode;
  const exit = t.mock.method(process, 'exit', () => {});
  const stderr = t.mock.method(process.stderr, 'write', (chunk) => { reported.push(String(chunk)); return true; });
  try {
    const done = runTerminal({
      brand: brandWithStart(driver, async () => { throw Object.assign(new Error('network down'), failure); }),
      argv: ['--data-dir', dataDir, '--idle-lock', '0'],
      io: run.io,
      ...SLOT_FORMAT,
    });
    exitWith(done);
    await done.catch(() => {});
    await tick();
    return {
      out: run.out(), err: run.err(), reported: reported.join(''), code: process.exitCode, exits: exit.mock.calls.map((call) => call.arguments),
    };
  } finally {
    process.exitCode = exitCode;
    stderr.mock.restore();
    exit.mock.restore();
  }
}

for (const { name, failure, exits } of [
  { name: 'a failed network start', failure: {}, exits: [] },
  { name: 'a fatal network start failure', failure: { fatal: true }, exits: [[EXIT.ERROR]] },
]) {
  test(`${name} ends the terminal with the fixed line, the same for both PINs`, async (t) => {
    const normal = await endedByFailedStart(t, 'normal-pin-1', failure);
    assert.equal(unlockedCount(normal.out), 1);
    assert.equal(normal.reported, `Error: ${START_FAILED_TEXT}\n`);
    assert.doesNotMatch(normal.out + normal.err + normal.reported, /network down/);
    assert.equal(normal.code, EXIT.ERROR);
    assert.deepEqual(normal.exits, exits);
    assert.deepEqual(await endedByFailedStart(t, 'duress-pin-1', failure), normal);
  });
}

test('runTerminal starts the engine to mint later and mints the upgraded contacts once the unlocked prompt is out', async () => {
  const net = MODES['tox-like']();
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers: [net.driver] });
  const made = await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' });
  await made.store.addContact(v5Contact());
  made.lock();
  await profiles.close();
  let keyPairs = 0;
  let keyPairsAtUnlocked = null;
  const realGenerate = crypto.subtle.generateKey;
  crypto.subtle.generateKey = function countedGenerate(algorithm, ...rest) {
    if (algorithm?.name === 'ECDH') keyPairs += 1;
    return realGenerate.call(this, algorithm, ...rest);
  };
  const run = scriptedIo(['normal-pin-1']);
  const write = run.io.output.write.bind(run.io.output);
  run.io.output.write = (chunk, ...rest) => {
    if (keyPairsAtUnlocked === null && String(chunk).includes('Unlocked.')) keyPairsAtUnlocked = keyPairs;
    return write(chunk, ...rest);
  };
  try {
    const done = runTerminal({
      brand: brandOver(net.driver), argv: ['--data-dir', dataDir, '--idle-lock', '0'], io: run.io, ...SLOT_FORMAT,
    });
    await until(() => keyPairs > 0);
    run.input.write('/quit\n');
    assert.equal(await done, EXIT.OK);
  } finally {
    crypto.subtle.generateKey = realGenerate;
  }
  assert.equal(keyPairsAtUnlocked, 0);
  const after = await openSlotProfiles(dataDir, { drivers: [net.driver] });
  const { session: opened } = await after.unlock('normal-pin-1');
  assert.equal((await opened.store.getContact('00000000-0000-4000-8000-000000000001')).myPublicKey.crv, 'P-384');
  opened.lock();
  await after.close();
});
