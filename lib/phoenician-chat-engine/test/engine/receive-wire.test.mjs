import test from 'node:test';
import assert from 'node:assert/strict';
import { splitTextRun } from '../../lib/phoenician-core/js/lib/parts.js';
import { COMPACT64, CHUNK_MARK } from '../../lib/phoenician-core/js/lib/wire-text.js';
import { encodeMessageWire } from '../../lib/phoenician-core/js/core/message.js';
import { createFakeDriverNetwork } from '../../src/driver/fake.js';
import {
  MODES, pair, pubOf, sentBy, makeUser,
} from './helpers.mjs';

const SHORTEST_SEALED_WIRE_BYTES = 60;

const UNTRUSTED = [
  ['characters outside the alphabet', 'abc*defg', 'UNSEALED_MESSAGE'],
  ['Phoenician glyphs', '\u{10900}\u{10901}\u{10902}\u{10903}', 'UNSEALED_MESSAGE'],
  ['whitespace inside', 'AAAA BBBB', 'UNSEALED_MESSAGE'],
  ['an = inside', 'AAAA=BBBB', 'UNSEALED_MESSAGE'],
  ['padded base64', 'AAAAAA==', 'UNSEALED_MESSAGE'],
  ['a length of 1 mod 4', 'AAAAA', 'UNSEALED_MESSAGE'],
  ['nonzero trailing bits', 'AB', 'UNSEALED_MESSAGE'],
  ['a plain hello', 'hello', 'UNSEALED_MESSAGE'],
  ['6,181 characters', 'A'.repeat(6181), 'OVERSIZE_MESSAGE'],
  ['a stray leading =', `${CHUNK_MARK}AAAA`, 'INCOMPLETE_MESSAGE'],
  ['a peer\'s plain test', 'test', 'UNSEALED_MESSAGE'],
  ['a peer\'s plain okay', 'okay', 'UNSEALED_MESSAGE'],
  ['a peer\'s plain Yes', 'Yes', 'UNSEALED_MESSAGE'],
  ['canonical base64 one byte short of any sealed wire', 'A'.repeat(79), 'UNSEALED_MESSAGE'],
  ['canonical base64 as long as the shortest sealed wire that does not open', 'A'.repeat(80), 'UNDECRYPTABLE'],
];

async function textsFrom(net, user) {
  return sentBy(net, await user.engine.myAddress()).filter((w) => w.kind === 'text');
}

async function pubs(...users) {
  return Promise.all(users.map(async (u) => pubOf(await u.engine.myAddress())));
}

for (const [mode, makeNet] of Object.entries(MODES)) {
  test(`${mode}: each untrusted text gives one warning and no message`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, bId, run,
    } = await pair(t, net);
    const [alicePub, bobPub] = await pubs(alice, bob);
    for (const [name, text, code] of UNTRUSTED) {
      const before = bob.events.warning.length;
      net.inject(alicePub, bobPub, text);
      await run();
      assert.deepEqual(bob.events.warning.slice(before).map((w) => [w.code, w.contactId, w.text]), [[code, bId, undefined]], name);
    }
    assert.deepEqual(bob.events.message, []);
    await alice.engine.send((await alice.engine.contacts())[0].id, 'still readable');
    await run();
    assert.deepEqual(bob.events.message.map((m) => m.text), ['still readable']);
  });

  test(`${mode}: a stray leading = never joins pieces of two messages`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, run,
    } = await pair(t, net);
    const [alicePub, bobPub] = await pubs(alice, bob);
    await alice.engine.send((await alice.engine.contacts())[0].id, 'first');
    await run();
    const [first] = (await textsFrom(net, alice)).slice(-1);
    net.inject(alicePub, bobPub, `${first.text.slice(0, 8)}${CHUNK_MARK}`);
    await run();
    await alice.engine.send((await alice.engine.contacts())[0].id, 'second');
    await run();
    net.inject(alicePub, bobPub, `${CHUNK_MARK}${first.text.slice(8)}`);
    await run();
    assert.deepEqual(bob.events.message.map((m) => m.text), ['first', 'second']);
    assert.deepEqual(bob.events.warning.map((w) => w.code), ['INCOMPLETE_MESSAGE', 'INCOMPLETE_MESSAGE']);
  });

  test(`${mode}: many pieces that together pass the largest wire give one OVERSIZE_MESSAGE and no message`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, run,
    } = await pair(t, net);
    const [alicePub, bobPub] = await pubs(alice, bob);
    net.inject(alicePub, bobPub, `${'A'.repeat(1000)}${CHUNK_MARK}`);
    for (let i = 0; i < 6; i += 1) net.inject(alicePub, bobPub, `${CHUNK_MARK}${'A'.repeat(1000)}${CHUNK_MARK}`);
    await run();
    assert.deepEqual(bob.events.warning.map((w) => w.code), ['OVERSIZE_MESSAGE']);
    assert.deepEqual(bob.events.message, []);
  });

  test(`${mode}: a text ending in one = waits as a piece, then the next text gives INCOMPLETE_MESSAGE`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, run,
    } = await pair(t, net);
    const [alicePub, bobPub] = await pubs(alice, bob);
    net.inject(alicePub, bobPub, 'AAA=');
    await run();
    assert.deepEqual(bob.events.warning, []);
    await alice.engine.send(aId, 'after the padding');
    await run();
    assert.deepEqual(bob.events.warning.map((w) => w.code), ['INCOMPLETE_MESSAGE']);
    assert.deepEqual(bob.events.message.map((m) => m.text), ['after the padding']);
  });

  test(`${mode}: a text ending in one = is dropped with INCOMPLETE_MESSAGE once the timeout passes`, async (t) => {
    const net = makeNet();
    let skew = 0;
    const {
      alice, bob, aId, run,
    } = await pair(t, net, 'request', { now: () => Date.now() + skew });
    const [alicePub, bobPub] = await pubs(alice, bob);
    net.inject(alicePub, bobPub, 'AAA=');
    await run();
    skew = net.driver.capabilities.reassemblyTimeoutMs + 1;
    net.inject(alicePub, bobPub, `${CHUNK_MARK}AAAA`);
    await run();
    assert.deepEqual(bob.events.warning.map((w) => w.code), ['INCOMPLETE_MESSAGE', 'INCOMPLETE_MESSAGE']);
    assert.deepEqual(bob.events.message, []);
  });
}

test('the shortest message core can seal is as long as the engine\'s shortest sealed wire', async (t) => {
  const net = MODES['tox-like']();
  const { alice, aId } = await pair(t, net);
  const contact = await alice.session.store.getContact(aId);
  const { wire } = await encodeMessageWire({
    contact, message: '', randomBelow: () => 0, ring: alice.session.ring?.get() ?? null,
  });
  assert.equal(wire.length, SHORTEST_SEALED_WIRE_BYTES);
  assert.equal(COMPACT64.charsForBytes(SHORTEST_SEALED_WIRE_BYTES), 80);
});

test('a driver without maxTextBytes fails at start', async (t) => {
  const net = MODES['tox-like']();
  const { maxTextBytes, ...capabilities } = net.driver.capabilities;
  assert.equal(typeof maxTextBytes, 'number');
  for (const limit of [undefined, 0, 2, 1.5, '1372']) {
    const driver = { ...net.driver, capabilities: { ...capabilities, ...(limit === undefined ? {} : { maxTextBytes: limit }) } };
    await assert.rejects(makeUser(t, net, { drivers: [driver] }), /maxTextBytes/, String(limit));
  }
  const smallest = createFakeDriverNetwork({ id: 'tox', maxTextBytes: 3 });
  await makeUser(t, smallest);
});

test('simplex-like: on one route each copy of a wire as " X", "X" or re-chunked is one message flagged REPLAY', async (t) => {
  const net = MODES['simplex-like']();
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const [alicePub, bobPub] = await pubs(alice, bob);
  await alice.engine.send(aId, 'pay the courier');
  await run();
  assert.deepEqual(bob.events.message.map((m) => [m.text, m.warnings.map((w) => w.code)]), [['pay the courier', []]]);
  const [sent] = (await textsFrom(net, alice)).slice(-1);
  const copies = [[` ${sent.text}`], [sent.text], splitTextRun(sent.text, { codec: COMPACT64, unit: 'bytes', limit: 64 })];
  for (const pieces of copies) {
    const before = bob.events.message.length;
    for (const piece of pieces) net.inject(alicePub, bobPub, piece);
    await run();
    assert.deepEqual(bob.events.message.slice(before).map((m) => [m.text, m.warnings.map((w) => w.code)]), [['pay the courier', ['REPLAY']]]);
  }
  assert.deepEqual(bob.events.warning, []);
});

test('tox-like: the same wire as " X", "X " and re-chunked is shown once', async (t) => {
  const net = MODES['tox-like']();
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const [alicePub, bobPub] = await pubs(alice, bob);
  await alice.engine.send(aId, 'pay the courier');
  await run();
  const [sent] = (await textsFrom(net, alice)).slice(-1);
  net.inject(alicePub, bobPub, ` ${sent.text}`);
  net.inject(alicePub, bobPub, `${sent.text} `);
  for (const piece of splitTextRun(sent.text, { codec: COMPACT64, unit: 'bytes', limit: 64 })) net.inject(alicePub, bobPub, piece);
  await run();
  assert.deepEqual(bob.events.message.map((m) => [m.text, m.warnings.map((w) => w.code)]), [['pay the courier', []]]);
  assert.deepEqual(bob.events.warning, []);
});

test('tox-like: the largest message round-trips in texts of at most 1,372 bytes', async (t) => {
  const net = MODES['tox-like']();
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const text = 'é'.repeat(2048);
  await alice.engine.send(aId, text);
  await run();
  assert.equal(bob.events.message.at(-1).text, text);
  const texts = await textsFrom(net, alice);
  assert.ok(texts.length > 1);
  for (const w of texts) assert.ok(Buffer.byteLength(w.text) <= 1372);
});

test('simplex-like: the largest message is one text of at most 12,000 bytes', async (t) => {
  const net = MODES['simplex-like']();
  const {
    alice, bob, aId, run,
  } = await pair(t, net);
  const text = 'é'.repeat(2048);
  const before = net.wire.length;
  await alice.engine.send(aId, text);
  await run();
  assert.equal(bob.events.message.at(-1).text, text);
  const alicePub = pubOf(await alice.engine.myAddress());
  const texts = net.wire.slice(before).filter((w) => w.kind === 'text' && w.from === alicePub);
  assert.equal(texts.length, 1);
  assert.ok(Buffer.byteLength(texts[0].text) <= 6180);
});
