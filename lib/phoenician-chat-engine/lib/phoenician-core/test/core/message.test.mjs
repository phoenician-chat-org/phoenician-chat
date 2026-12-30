// Tests js/core/message.js end to end at the protocol level: two contact
// records that have exchanged public keys, sealing and opening v3 messages
// through the real crypto, padding and glyph codec - no DOM.
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { createContactRecord } from '../../js/core/contact.js';
import { pairContacts, pairContactsAt } from '../helpers/handshake.mjs';
import { sealRawPayload } from '../helpers/seal-raw.mjs';
import { codedError } from '../helpers/coded-error.mjs';
import { MAX_TRIAL_DECRYPTS, CHAIN_SPECS } from '../../js/lib/chain.js';
import { createRing, tendRing } from '../../js/lib/ring.js';
import { createStore } from '../../js/lib/store.js';
import { createMemoryBackend } from '../../js/lib/backends/memory.js';
import {
  encodeMessage, decodeMessage, decodeFromContacts, openSentMessage, separatorFor,
  encodeMessageWire, decodeMessageWire, openSentMessageWire, MessageError, MESSAGE_FORMAT,
  keyLifeEnd,
} from '../../js/core/message.js';
import { MESSAGE_OVERHEAD_BYTES } from '../../js/lib/crypto.js';
import { MAX_MESSAGE_GLYPHS } from '../../js/lib/parts.js';
import {
  MAX_MESSAGE_BYTES, MAX_WIRE_BYTES, PAYLOAD_HEADER_BYTES, bucketLength, paddingStep, DEFAULT_FRESHNESS_WINDOW_SECONDS,
  MESSAGE_LIFETIMES, NO_LIFETIME, buildPayload,
  messageCacheKey,
} from '../../js/lib/envelope.js';
import {
  countPhoenicianGlyphs, glyphCountForBytes, decodeGlyphs, encodeGlyphs, addNaturalSpacing, PHOENICIAN, SEPARATORS,
} from '../../js/lib/phoenician.js';

let alice; // Alice's record for Bob
let bob; // Bob's record for Alice

const pair = pairContacts;

before(async () => {
  [alice, bob] = await pair('Alice', 'Bob');
});

function glyphRange(messageBytes) {
  const bucket = bucketLength(PAYLOAD_HEADER_BYTES + messageBytes + 1);
  return [
    glyphCountForBytes(MESSAGE_OVERHEAD_BYTES + bucket),
    glyphCountForBytes(MESSAGE_OVERHEAD_BYTES + bucket + paddingStep(bucket) - 1),
  ];
}

test('a message round trips in both directions with format v5 and no warnings', async () => {
  const now = Date.now();
  const there = await encodeMessage({ contact: alice, message: 'meet at the dock', now });
  assert.equal(there.format, 'v5');
  assert.deepEqual(await decodeMessage({ contact: bob, text: there.glyphs }), { plaintext: 'meet at the dock', format: 'v5', warnings: [], lifetime: 0, sentAt: Math.floor(now / 1000) * 1000, expiresAt: null, classIn: 'w' });

  const back = await encodeMessage({ contact: bob, message: 'on my way' });
  assert.equal((await decodeMessage({ contact: alice, text: back.glyphs })).plaintext, 'on my way');
});

test('"ok" is 108-164 glyphs', async () => {
  assert.deepEqual(glyphRange(2), [108, 164]);
  const low = await encodeMessage({ contact: alice, message: 'ok', separator: SEPARATORS.NONE, randomBelow: () => 0 });
  const high = await encodeMessage({ contact: alice, message: 'ok', separator: SEPARATORS.NONE, randomBelow: (n) => n - 1 });
  assert.equal(countPhoenicianGlyphs(low.glyphs), 108);
  assert.equal(countPhoenicianGlyphs(high.glyphs), 164);
});

test('messages of 50, 190, 500 and 1,000 bytes stay in their glyph ranges', () => {
  assert.deepEqual(glyphRange(50), [166, 221]);
  assert.deepEqual(glyphRange(190), [453, 508]);
  assert.deepEqual(glyphRange(500), [969, 1025]);
  assert.deepEqual(glyphRange(1000), [1888, 2001]);
});

test('messages of different lengths in one bucket produce the same glyph-length range', async () => {
  // 0-22 bytes all share the 32-byte bucket.
  for (const message of ['', 'a', 'ok', 'x'.repeat(22)]) {
    const low = await encodeMessage({ contact: alice, message, separator: SEPARATORS.NONE, randomBelow: () => 0 });
    const high = await encodeMessage({ contact: alice, message, separator: SEPARATORS.NONE, randomBelow: (n) => n - 1 });
    assert.equal(countPhoenicianGlyphs(low.glyphs), 108, JSON.stringify(message));
    assert.equal(countPhoenicianGlyphs(high.glyphs), 164, JSON.stringify(message));
  }
});

test('round trips at bucket boundaries, at the size cap, and for non-Latin text', async () => {
  const lengths = [0, 1, 22, 23, 54, 55, 982, 983, 1013, 1014, 2038, 2039, MAX_MESSAGE_BYTES - 1, MAX_MESSAGE_BYTES];
  for (const n of lengths) {
    const message = 'm'.repeat(n);
    const { glyphs } = await encodeMessage({ contact: alice, message });
    const [min, max] = glyphRange(n);
    const count = countPhoenicianGlyphs(glyphs);
    assert.ok(count >= min && count <= max, `n=${n}: ${count} not in ${min}-${max}`);
    assert.equal((await decodeMessage({ contact: bob, text: glyphs })).plaintext, message, `n=${n}`);
  }
  for (const message of ['שלום, נפגש בנמל', '今晚在码头见', 'Встретимся в порту', '🔐 ok 🔐']) {
    const { glyphs } = await encodeMessage({ contact: bob, message });
    assert.equal((await decodeMessage({ contact: alice, text: glyphs })).plaintext, message);
  }
  // NUL bytes inside the message survive the zero padding after it (the
  // 0x80 delimiter marks the end), and are then shown as U+FFFD.
  const { glyphs } = await encodeMessage({ contact: bob, message: 'a\u0000b\u0000' });
  const decoded = await decodeMessage({ contact: alice, text: glyphs });
  assert.equal(decoded.plaintext, 'a�b�');
  assert.deepEqual(decoded.warnings, [{ code: 'HIDDEN_CHARACTERS' }]);
});

test('a message over MAX_MESSAGE_BYTES is refused before anything is sealed', async () => {
  await assert.rejects(encodeMessage({ contact: alice, message: 'x'.repeat(MAX_MESSAGE_BYTES + 1) }), /Message too long/);
});

test('output is only Phoenician glyphs and the chosen separator, and every separator decodes', async () => {
  for (const pref of ['glyph', 'space', 'none']) {
    const separator = separatorFor(pref);
    const { glyphs } = await encodeMessage({ contact: alice, message: 'spacing', separator });
    for (const ch of glyphs) assert.ok(PHOENICIAN.includes(ch) || ch === separator, `unexpected ${JSON.stringify(ch)}`);
    assert.equal((await decodeMessage({ contact: bob, text: glyphs })).plaintext, 'spacing');
  }
});

test('the same message sealed twice looks completely different', async () => {
  const a = await encodeMessage({ contact: alice, message: 'yes', separator: SEPARATORS.NONE, randomBelow: () => 0 });
  const b = await encodeMessage({ contact: alice, message: 'yes', separator: SEPARATORS.NONE, randomBelow: () => 0 });
  assert.equal([...a.glyphs].length, [...b.glyphs].length);
  assert.notEqual(a.glyphs, b.glyphs);
});

test('a message decoded by its own sender is rejected (direction keys)', async () => {
  const { glyphs } = await encodeMessage({ contact: alice, message: 'reflect me' });
  await assert.rejects(decodeMessage({ contact: alice, text: glyphs }), /failed authentication/);
});

test('openSentMessage reads back my own message, with its timestamp and no freshness check', async () => {
  const sentAt = Date.UTC(2020, 0, 2, 3, 4, 5); // years ago: no stale warning, none possible
  const { glyphs } = await encodeMessage({ contact: alice, message: 'kept for later', now: sentAt });
  assert.deepEqual(await openSentMessage({ contact: alice, text: glyphs }), {
    plaintext: 'kept for later', timestampSeconds: Math.floor(sentAt / 1000), lifetime: 0, expiresAt: null,
  });
  // Bob still reads it normally; Alice's decodeMessage still refuses it.
  assert.equal((await decodeMessage({ contact: bob, text: glyphs, now: sentAt })).plaintext, 'kept for later');
  await assert.rejects(decodeMessage({ contact: alice, text: glyphs }), /failed authentication/);
});

test('openSentMessage refuses received, third-party and altered messages', async () => {
  const fromBob = await encodeMessage({ contact: bob, message: 'from bob' });
  await assert.rejects(openSentMessage({ contact: alice, text: fromBob.glyphs }), /failed authentication/);

  const [aliceForCarol] = await pair('Alice', 'Carol');
  const toBob = await encodeMessage({ contact: alice, message: 'for bob', separator: SEPARATORS.NONE });
  await assert.rejects(openSentMessage({ contact: aliceForCarol, text: toBob.glyphs }), /failed authentication/);

  const chars = [...toBob.glyphs];
  chars[5] = PHOENICIAN[(PHOENICIAN.indexOf(chars[5]) + 1) % 22];
  await assert.rejects(openSentMessage({ contact: alice, text: chars.join('') }), /failed authentication/);
});

test('openSentMessage makes control and bidi characters safe, like decodeMessage', async () => {
  const { glyphs } = await encodeMessage({ contact: alice, message: 'a‮b\u0007c' });
  assert.equal((await openSentMessage({ contact: alice, text: glyphs })).plaintext, 'a�b�c');
});

test('a third contact cannot decode it, from either side', async () => {
  const [aliceForCarol, carolForAlice] = await pair('Alice', 'Carol');
  const { glyphs } = await encodeMessage({ contact: alice, message: 'for bob only' });
  await assert.rejects(decodeMessage({ contact: aliceForCarol, text: glyphs }), /failed authentication/);
  await assert.rejects(decodeMessage({ contact: carolForAlice, text: glyphs }), /failed authentication/);
});

test('truncated, extended and altered glyph text fails, never yielding a partial plaintext', async () => {
  const { glyphs } = await encodeMessage({ contact: alice, message: 'do not tamper', separator: SEPARATORS.NONE });
  const chars = [...glyphs];

  for (const cut of [1, 2, 5, 40]) {
    await assert.rejects(decodeMessage({ contact: bob, text: chars.slice(0, -cut).join('') }), `cut ${cut} from the end`);
    await assert.rejects(decodeMessage({ contact: bob, text: chars.slice(cut).join('') }), `cut ${cut} from the start`);
  }
  for (const extra of [1, 2, 5]) {
    await assert.rejects(decodeMessage({ contact: bob, text: glyphs + PHOENICIAN[3].repeat(extra) }), `extended by ${extra}`);
  }
  for (const i of [0, 1, 10, Math.floor(chars.length / 2), chars.length - 1]) {
    const altered = [...chars];
    altered[i] = PHOENICIAN[(PHOENICIAN.indexOf(altered[i]) + 1) % 22];
    await assert.rejects(decodeMessage({ contact: bob, text: altered.join('') }), /failed authentication/, `glyph ${i}`);
  }
});

test('non-Phoenician input and invalid glyph counts are rejected', async () => {
  await assert.rejects(decodeMessage({ contact: bob, text: 'hello there' }), /No Phoenician glyphs/);
  await assert.rejects(decodeMessage({ contact: bob, text: PHOENICIAN[0] }), /not a valid message length/);
});

test('input longer than the largest possible message is refused quickly, without decoding', async () => {
  // The largest message, widest tail: still accepted.
  const biggest = await encodeMessage({
    contact: alice, message: 'z'.repeat(MAX_MESSAGE_BYTES), separator: SEPARATORS.NONE, randomBelow: (n) => n - 1,
  });
  assert.equal((await decodeMessage({ contact: bob, text: biggest.glyphs })).plaintext.length, MAX_MESSAGE_BYTES);

  const started = Date.now();
  await assert.rejects(decodeMessage({ contact: bob, text: biggest.glyphs + PHOENICIAN[1] }), /too long/);
  await assert.rejects(decodeMessage({ contact: bob, text: PHOENICIAN[2].repeat(500_000) }), /too long/);
  assert.ok(Date.now() - started < 2000, 'rejection should not do the BigInt decode');
});

test('stale and future timestamps are flagged; the window boundaries are honoured', async () => {
  const now = Date.now();
  const day = 86400 * 1000;

  const stale = await encodeMessage({ contact: alice, message: 'old', now: now - 10 * day });
  assert.deepEqual((await decodeMessage({ contact: bob, text: stale.glyphs, now })).warnings, [{ code: 'TIMESTAMP_STALE', days: 10 }]);

  const edge = await encodeMessage({ contact: alice, message: 'edge', now: now - DEFAULT_FRESHNESS_WINDOW_SECONDS * 1000 });
  assert.deepEqual((await decodeMessage({ contact: bob, text: edge.glyphs, now })).warnings, []);

  const future = await encodeMessage({ contact: alice, message: 'soon', now: now + 3600 * 1000 });
  assert.deepEqual((await decodeMessage({ contact: bob, text: future.glyphs, now })).warnings, [{ code: 'TIMESTAMP_FUTURE' }]);
});

test('the replay check is keyed on the exact wire message', async () => {
  const seen = new Set();
  const replay = async (key, windowSeconds) => {
    assert.match(key, /^[0-9a-f]{32}$/);
    assert.equal(windowSeconds, 10 * 86400);
    const isReplay = seen.has(key);
    seen.add(key);
    return isReplay;
  };

  const first = await encodeMessage({ contact: alice, message: 'once' });
  assert.deepEqual((await decodeMessage({ contact: bob, text: first.glyphs, replay })).warnings, []);

  // Re-spacing the same paste is still the same message.
  const respaced = first.glyphs.replaceAll(SEPARATORS.GLYPH, ' ');
  assert.deepEqual((await decodeMessage({ contact: bob, text: respaced, replay })).warnings, [{ code: 'REPLAY' }]);

  // The same words sent again are a new message.
  const again = await encodeMessage({ contact: alice, message: 'once' });
  assert.deepEqual((await decodeMessage({ contact: bob, text: again.glyphs, replay })).warnings, []);
});

test('the replay check is skipped when no replay function is given, and never runs for a forgery', async () => {
  const { glyphs } = await encodeMessage({ contact: alice, message: 'dry run' });
  assert.deepEqual((await decodeMessage({ contact: bob, text: glyphs })).warnings, []);

  let called = false;
  await assert.rejects(decodeMessage({ contact: alice, text: glyphs, replay: async () => { called = true; return false; } }));
  assert.equal(called, false);
});

test('encode and decode refuse a contact with no completed handshake, or still on RSA keys', async () => {
  const pending = await createContactRecord('Pending');
  await assert.rejects(encodeMessage({ contact: pending, message: 'hi' }), /handshake/);
  await assert.rejects(decodeMessage({ contact: pending, text: PHOENICIAN.join('') }), /handshake/);

  const legacy = { name: 'Old', myPublicKey: { kty: 'RSA', n: 'n', e: 'AQAB' }, myPrivateKey: { kty: 'RSA' }, theirPublicKey: { kty: 'RSA' } };
  const v5 = { ...pending, format: 5, theirPublicKey: pending.myPublicKey };
  await assert.rejects(encodeMessage({ contact: v5, message: 'hi' }), /older key format/);
  const unminted = { ...pending, myPublicKey: null, myKemPublicKey: null, needsIdentity: true };
  await assert.rejects(encodeMessage({ contact: unminted, message: 'hi' }), /handshake/);
  await assert.rejects(encodeMessage({ contact: legacy, message: 'hi' }), /older key format/);
  await assert.rejects(decodeMessage({ contact: legacy, text: PHOENICIAN.join('') }), /older key format/);
});

test('decodeFromContacts finds the sender among several contacts and reports which one', async () => {
  const [carolForMe, meForCarol] = await pair('Me', 'Carol');
  const { glyphs } = await encodeMessage({ contact: meForCarol, message: 'from carol' });

  // alice, bob and carolForMe are all completed handshakes; only carolForMe
  // can open a message Carol sealed to me.
  const result = await decodeFromContacts({ contacts: [alice, bob, carolForMe], text: glyphs });
  assert.equal(result.plaintext, 'from carol');
  assert.equal(result.contact, carolForMe);
  assert.equal(result.format, 'v5');
});

test('decodeFromContacts runs the replay check only for the matching contact', async () => {
  const [carolForMe, meForCarol] = await pair('Me', 'Carol');
  const { glyphs } = await encodeMessage({ contact: meForCarol, message: 'hi' });

  const checked = [];
  await decodeFromContacts({
    contacts: [alice, carolForMe],
    text: glyphs,
    replayFor: (c) => async () => { checked.push(c.name); return false; },
  });
  // alice fails AES-GCM before reaching the replay check; only carolForMe does.
  assert.deepEqual(checked, [carolForMe.name]);
});

test('decodeFromContacts throws with per-contact reasons when nobody can open it', async () => {
  const [carolForMe, meForCarol] = await pair('Me', 'Carol');
  const { glyphs } = await encodeMessage({ contact: meForCarol, message: 'secret' });

  await assert.rejects(
    decodeFromContacts({ contacts: [alice, bob], text: glyphs }),
    (err) => {
      assert.match(err.message, /any of your 2 contacts/);
      assert.equal(err.perContact.length, 2);
      // One entry per attempted contact (alice/bob are named after the
      // other party by the pair() helper, hence 'Bob'/'Alice').
      assert.deepEqual(err.perContact.map((e) => e.name).sort(), ['Alice', 'Bob']);
      assert.ok(err.perContact.every((e) => typeof e.message === 'string' && e.message.length > 0));
      return true;
    },
  );
});

test('control and bidi-override characters are replaced for display, with a HIDDEN_CHARACTERS warning', async () => {
  const sent = 'pay ‮exe.txt‬ now\u0007\u001b[2J';
  const { glyphs } = await encodeMessage({ contact: alice, message: sent });
  const { plaintext, warnings } = await decodeMessage({ contact: bob, text: glyphs });
  assert.equal(plaintext, 'pay �exe.txt� now��[2J');
  assert.deepEqual(warnings, [{ code: 'HIDDEN_CHARACTERS' }]);
});

test('tabs, newlines and ordinary right-to-left letters are left alone, with no warning', async () => {
  const now = Date.now();
  const sent = 'line one\n\tשלום عربي 𐤀𐤁𐤂';
  const { glyphs } = await encodeMessage({ contact: alice, message: sent, now });
  assert.deepEqual(await decodeMessage({ contact: bob, text: glyphs }), { plaintext: sent, format: 'v5', warnings: [], lifetime: 0, sentAt: Math.floor(now / 1000) * 1000, expiresAt: null, classIn: 'w' });
});

test('openSentMessage refuses input longer than the largest possible message, without decoding', async () => {
  const biggest = await encodeMessage({
    contact: alice, message: 'z'.repeat(MAX_MESSAGE_BYTES), separator: SEPARATORS.NONE, randomBelow: (n) => n - 1,
  });
  assert.equal((await openSentMessage({ contact: alice, text: biggest.glyphs })).plaintext.length, MAX_MESSAGE_BYTES);
  await assert.rejects(openSentMessage({ contact: alice, text: biggest.glyphs + PHOENICIAN[1] }), /too long/);
  await assert.rejects(openSentMessage({ contact: alice, text: PHOENICIAN[2].repeat(500_000) }), /too long/);
});

test('the wire API round trips in both directions with format v5 and no warnings', async () => {
  const now = Date.now();
  const there = await encodeMessageWire({ contact: alice, message: 'meet at the dock', now });
  assert.ok(there.wire instanceof Uint8Array);
  assert.equal(there.format, 'v5');
  assert.deepEqual(await decodeMessageWire({ contact: bob, wire: there.wire }), { plaintext: 'meet at the dock', format: 'v5', warnings: [], lifetime: 0, sentAt: Math.floor(now / 1000) * 1000, expiresAt: null, classIn: 'w' });

  const back = await encodeMessageWire({ contact: bob, message: 'on my way' });
  assert.equal((await decodeMessageWire({ contact: alice, wire: back.wire })).plaintext, 'on my way');
});

test('the glyph functions are the wire functions plus the glyph codec', async () => {
  const fixedRand = (n) => Math.floor(n / 3);
  const now = Date.UTC(2026, 10, 1);
  const { wire } = await encodeMessageWire({ contact: alice, message: 'same bytes', now, randomBelow: fixedRand });
  const { glyphs } = await encodeMessage({ contact: alice, message: 'same bytes', now, randomBelow: fixedRand, separator: SEPARATORS.NONE });
  assert.equal(glyphs.length, encodeGlyphs(wire, fixedRand).length);
  assert.equal(decodeGlyphs(glyphs).length, wire.length);
  assert.equal(countPhoenicianGlyphs(glyphs), glyphCountForBytes(wire.length));

  const viaGlyphs = await decodeMessage({ contact: bob, text: addNaturalSpacing(encodeGlyphs(wire)), now });
  assert.deepEqual(viaGlyphs, await decodeMessageWire({ contact: bob, wire, now }));
  assert.deepEqual(await openSentMessage({ contact: alice, text: encodeGlyphs(wire) }), await openSentMessageWire({ contact: alice, wire }));
});

test('the wire API keeps hidden-character and timestamp warnings', async () => {
  const sentAt = Date.UTC(2020, 0, 2);
  const { wire } = await encodeMessageWire({ contact: alice, message: 'a‮b', now: sentAt });
  const result = await decodeMessageWire({ contact: bob, wire, now: sentAt + 30 * 86400 * 1000 });
  assert.equal(result.plaintext, 'a�b');
  assert.deepEqual(result.warnings.map((w) => w.code), ['TIMESTAMP_STALE', 'HIDDEN_CHARACTERS']);
});

test('decodeMessageWire refuses reflected, third-party and tampered wires', async () => {
  const { wire } = await encodeMessageWire({ contact: alice, message: 'for bob only' });
  await assert.rejects(decodeMessageWire({ contact: alice, wire }), /failed authentication/);

  const [, carolForAlice] = await pair('Alice', 'Carol');
  await assert.rejects(decodeMessageWire({ contact: carolForAlice, wire }), /failed authentication/);

  for (const index of [0, 12, wire.length - 1]) {
    const altered = wire.slice();
    altered[index] ^= 1;
    await assert.rejects(decodeMessageWire({ contact: bob, wire: altered }), /failed authentication/);
  }
  await assert.rejects(decodeMessageWire({ contact: bob, wire: wire.slice(0, -1) }), /failed authentication/);
});

test('decodeMessageWire bounds the wire before any crypto runs', async () => {
  await assert.rejects(decodeMessageWire({ contact: bob, wire: new Uint8Array(MAX_WIRE_BYTES + 1) }), /too long to be a single message/);
  await assert.rejects(decodeMessageWire({ contact: bob, wire: new Uint8Array(1 << 20) }), /too long to be a single message/);
  await assert.rejects(decodeMessageWire({ contact: bob, wire: new Uint8Array(MESSAGE_OVERHEAD_BYTES) }), /too short/);
  await assert.rejects(decodeMessageWire({ contact: bob, wire: new Uint8Array(0) }), /too short/);
  for (const wire of ['abc', [1, 2, 3], null, undefined, new Uint16Array(64)]) {
    await assert.rejects(decodeMessageWire({ contact: bob, wire }), /wire must be a Uint8Array/);
  }
  await assert.rejects(openSentMessageWire({ contact: alice, wire: new Uint8Array(MAX_WIRE_BYTES + 1) }), /too long to be a single message/);
  await assert.rejects(openSentMessageWire({ contact: alice, wire: 'abc' }), /wire must be a Uint8Array/);
});

test('the largest message is exactly MAX_WIRE_BYTES and opens', async () => {
  const { wire } = await encodeMessageWire({ contact: alice, message: 'z'.repeat(MAX_MESSAGE_BYTES), randomBelow: (n) => n - 1 });
  assert.equal(wire.length, MAX_WIRE_BYTES);
  assert.equal((await decodeMessageWire({ contact: bob, wire })).plaintext.length, MAX_MESSAGE_BYTES);
  assert.equal((await openSentMessageWire({ contact: alice, wire })).plaintext.length, MAX_MESSAGE_BYTES);
});

test('the wire replay key is messageCacheKey(wire)', async () => {
  const { wire } = await encodeMessageWire({ contact: alice, message: 'once' });
  const keys = [];
  const replay = async (key, windowSeconds) => {
    keys.push(key);
    assert.equal(windowSeconds, 10 * 86400);
    return keys.length > 1;
  };
  assert.deepEqual((await decodeMessageWire({ contact: bob, wire, replay })).warnings, []);
  assert.deepEqual((await decodeMessageWire({ contact: bob, wire, replay })).warnings, [{ code: 'REPLAY' }]);
  assert.deepEqual(keys, [await messageCacheKey(wire), await messageCacheKey(wire)]);

  const viaGlyphs = [];
  await decodeMessage({ contact: bob, text: encodeGlyphs(wire), replay: async (key) => { viaGlyphs.push(key); return false; } });
  assert.deepEqual(viaGlyphs, [await messageCacheKey(wire)]);
});

test('openSentMessageWire reads back my own wire and refuses received ones', async () => {
  const sentAt = Date.UTC(2020, 0, 2, 3, 4, 5);
  const { wire } = await encodeMessageWire({ contact: alice, message: 'kept', now: sentAt });
  assert.deepEqual(await openSentMessageWire({ contact: alice, wire }), { plaintext: 'kept', timestampSeconds: Math.floor(sentAt / 1000), lifetime: 0, expiresAt: null });
  await assert.rejects(openSentMessageWire({ contact: bob, wire }), /failed authentication/);
});

test('the wire API refuses a contact with no completed handshake', async () => {
  const pending = await createContactRecord('Dana');
  await assert.rejects(encodeMessageWire({ contact: pending, message: 'hi' }));
  await assert.rejects(decodeMessageWire({ contact: pending, wire: new Uint8Array(64) }));
  await assert.rejects(openSentMessageWire({ contact: pending, wire: new Uint8Array(64) }));
});

const DAY_MS = 86400 * 1000;
const isUnreadable = (err) => err instanceof MessageError && err.code === 'MESSAGE_UNREADABLE' && /failed authentication/.test(err.message);

test('a message 6 days old still opens; 8 days old is MESSAGE_UNREADABLE', async () => {
  const sentAt = Date.now() + DAY_MS;
  const { glyphs } = await encodeMessage({ contact: alice, message: 'keep for a week', now: sentAt });
  assert.equal((await decodeMessage({ contact: bob, text: glyphs, now: sentAt + 6 * DAY_MS })).plaintext, 'keep for a week');
  assert.equal((await decodeMessage({ contact: bob, text: glyphs, now: sentAt + 7 * DAY_MS })).plaintext, 'keep for a week');
  await assert.rejects(decodeMessage({ contact: bob, text: glyphs, now: sentAt + 8 * DAY_MS }), isUnreadable);
});

function replayCacheAt(clock) {
  let entries = [];
  return async (key, windowSeconds) => {
    const now = Math.floor(clock.ms / 1000);
    entries = entries.filter((entry) => now - entry.ts <= windowSeconds);
    const isReplay = entries.some((entry) => entry.key === key);
    if (!isReplay) entries.push({ key, ts: now });
    return isReplay;
  };
}

test('a message with no lifetime replayed on day 7.5 is REPLAY; on day 8.5 its key is gone and it is refused', async () => {
  const sentAt = (Math.floor((Date.now() + DAY_MS) / DAY_MS) + 1) * DAY_MS;
  const { glyphs } = await encodeMessage({ contact: alice, message: 'once', now: sentAt });
  const clock = { ms: sentAt };
  const replay = replayCacheAt(clock);
  assert.deepEqual((await decodeMessage({ contact: bob, text: glyphs, now: clock.ms, replay })).warnings, []);
  clock.ms = sentAt + 7.5 * DAY_MS;
  assert.deepEqual((await decodeMessage({ contact: bob, text: glyphs, now: clock.ms, replay })).warnings,
    [{ code: 'TIMESTAMP_STALE', days: 7 }, { code: 'REPLAY' }]);
  clock.ms = sentAt + 8.5 * DAY_MS;
  await assert.rejects(decodeMessage({ contact: bob, text: glyphs, now: clock.ms, replay }), isUnreadable);
});

test('the replay window is the longest key life of any class, whatever class opened the message', async () => {
  const now = Date.now();
  for (const lifetime of [NO_LIFETIME, MESSAGE_LIFETIMES['1w'], MESSAGE_LIFETIMES['1d'], MESSAGE_LIFETIMES['1h']]) {
    const { wire } = await encodeMessageWire({ contact: alice, message: 'w', now, lifetime });
    const windows = [];
    await decodeMessageWire({ contact: bob, wire, now, replay: async (key, windowSeconds) => { windows.push(windowSeconds); return false; } });
    assert.deepEqual(windows, [10 * 86400], String(lifetime));
  }
});

test('a day-class message on day 7.2 keeps the day-0 no-lifetime entry, so its replay on day 7.5 is REPLAY', async () => {
  const store = createStore();
  store.setBackend(createMemoryBackend({ supportsWipeByRemoval: false }));
  const contactId = 'replay-contact';
  await store.addContact({ id: contactId, name: 'Alice' });
  const clock = { ms: (Math.floor((Date.now() + DAY_MS) / DAY_MS) + 1) * DAY_MS };
  const replay = (key, windowSeconds) => store.checkAndRecordReplay(contactId, key, windowSeconds, Math.floor(clock.ms / 1000));
  const sentAt = clock.ms;
  const { glyphs } = await encodeMessage({ contact: alice, message: 'once', now: sentAt });
  assert.deepEqual((await decodeMessage({ contact: bob, text: glyphs, now: clock.ms, replay })).warnings, []);
  clock.ms = sentAt + 7.2 * DAY_MS;
  const day = await encodeMessage({ contact: alice, message: 'today', now: clock.ms, lifetime: MESSAGE_LIFETIMES['1d'] });
  assert.deepEqual((await decodeMessage({ contact: bob, text: day.glyphs, now: clock.ms, replay })).warnings, []);
  clock.ms = sentAt + 7.5 * DAY_MS;
  assert.deepEqual((await decodeMessage({ contact: bob, text: glyphs, now: clock.ms, replay })).warnings,
    [{ code: 'TIMESTAMP_STALE', days: 7 }, { code: 'REPLAY' }]);
});

test('a sender one day ahead is readable, two days ahead is MESSAGE_UNREADABLE', async () => {
  const now = Date.now() + DAY_MS;
  const oneAhead = await encodeMessage({ contact: alice, message: 'tomorrow', now: now + DAY_MS });
  assert.equal((await decodeMessage({ contact: bob, text: oneAhead.glyphs, now })).plaintext, 'tomorrow');
  const twoAhead = await encodeMessage({ contact: alice, message: 'later', now: now + 2 * DAY_MS });
  await assert.rejects(decodeMessage({ contact: bob, text: twoAhead.glyphs, now }), isUnreadable);
});

test('openSentMessage opens my message while its key lives and is MESSAGE_UNREADABLE after', async () => {
  const sentAt = Date.now() + DAY_MS;
  const { glyphs } = await encodeMessage({ contact: alice, message: 'mine', now: sentAt });
  assert.equal((await openSentMessage({ contact: alice, text: glyphs, now: sentAt + 6 * DAY_MS })).plaintext, 'mine');
  await assert.rejects(openSentMessage({ contact: alice, text: glyphs, now: sentAt + 8 * DAY_MS }), isUnreadable);
  const { wire } = await encodeMessageWire({ contact: alice, message: 'mine', now: sentAt });
  await assert.rejects(openSentMessageWire({ contact: alice, wire, now: sentAt + 8 * DAY_MS }), isUnreadable);
});

test('encoding and decoding advance the chains in memory only: the contact record is not changed', async () => {
  const later = Date.now() + 3 * DAY_MS;
  const aliceBefore = JSON.stringify(alice);
  const bobBefore = JSON.stringify(bob);
  const { glyphs } = await encodeMessage({ contact: alice, message: 'x', now: later });
  await decodeMessage({ contact: bob, text: glyphs, now: later });
  await openSentMessage({ contact: alice, text: glyphs, now: later });
  assert.equal(JSON.stringify(alice), aliceBefore);
  assert.equal(JSON.stringify(bob), bobBefore);
});

test('a seeded contact holds no KEM secret, and a wrong, reflected or forged message is MESSAGE_UNREADABLE', async () => {
  assert.equal(MESSAGE_FORMAT, 'v5');
  for (const contact of [alice, bob]) {
    assert.equal(contact.myKemSecret, null);
    assert.equal(contact.theirKemSecret, null);
  }
  const { glyphs, wire } = { ...(await encodeMessage({ contact: alice, message: 'x' })), ...(await encodeMessageWire({ contact: alice, message: 'x' })) };
  await assert.rejects(decodeMessage({ contact: alice, text: glyphs }), isUnreadable);
  const forged = wire.slice();
  forged[forged.length - 1] ^= 1;
  await assert.rejects(decodeMessageWire({ contact: bob, wire: forged }), isUnreadable);
});

const MINUTE_MS = 60 * 1000;
const H_SLOT_MS = 600 * 1000;
const hasCode = (code) => (err) => err instanceof MessageError && err.code === code;
const nextSlotStart = (afterMs) => Math.ceil(afterMs / H_SLOT_MS) * H_SLOT_MS;

async function countingDecrypts(run) {
  const real = crypto.subtle.decrypt;
  let attempts = 0;
  crypto.subtle.decrypt = function (algorithm, ...rest) {
    if (algorithm?.name === 'AES-GCM') attempts += 1;
    return real.call(this, algorithm, ...rest);
  };
  try {
    await run();
  } finally {
    crypto.subtle.decrypt = real;
  }
  return attempts;
}

test('each lifetime round trips under its own class and reports lifetime, expiresAt and classIn', async () => {
  const now = nextSlotStart(Date.now() + DAY_MS);
  const seconds = now / 1000;
  for (const [lifetime, cls] of [[MESSAGE_LIFETIMES['1h'], 'h'], [MESSAGE_LIFETIMES['1d'], 'd'], [MESSAGE_LIFETIMES['1w'], 'w'], [NO_LIFETIME, 'w']]) {
    const { glyphs } = await encodeMessage({ contact: alice, message: 'hi', now, lifetime });
    assert.deepEqual(await decodeMessage({ contact: bob, text: glyphs, now }), {
      plaintext: 'hi', format: 'v5', warnings: [], lifetime, sentAt: now, expiresAt: lifetime ? seconds + lifetime : null, classIn: cls,
    });
    assert.deepEqual(await openSentMessage({ contact: alice, text: glyphs, now }), {
      plaintext: 'hi', timestampSeconds: seconds, lifetime, expiresAt: lifetime ? seconds + lifetime : null,
    });
    const { wire } = await encodeMessageWire({ contact: bob, message: 'yo', now, lifetime });
    assert.equal((await decodeMessageWire({ contact: alice, wire, now })).classIn, cls);
  }
});

test('encodeMessage refuses a lifetime that is not 0, 1 hour, 1 day or 1 week', async () => {
  for (const lifetime of [1, 600, 3601, -3600, '3600', null, 1.5]) {
    await assert.rejects(encodeMessage({ contact: alice, message: 'x', lifetime }), RangeError, String(lifetime));
    await assert.rejects(encodeMessageWire({ contact: alice, message: 'x', lifetime }), RangeError, String(lifetime));
  }
});

test('a 1-hour message opens at +59 minutes, is EXPIRED at +61, and MESSAGE_UNREADABLE at +71 once its key is gone', async () => {
  const sentAt = nextSlotStart(Date.now() + DAY_MS);
  const { glyphs } = await encodeMessage({ contact: alice, message: 'short lived', now: sentAt, lifetime: 3600 });
  assert.equal((await decodeMessage({ contact: bob, text: glyphs, now: sentAt + 59 * MINUTE_MS })).plaintext, 'short lived');
  assert.equal((await decodeMessage({ contact: bob, text: glyphs, now: sentAt + 60 * MINUTE_MS })).plaintext, 'short lived');
  let replayCalls = 0;
  const replay = async () => { replayCalls += 1; return false; };
  await assert.rejects(decodeMessage({ contact: bob, text: glyphs, now: sentAt + 61 * MINUTE_MS, replay }), hasCode('EXPIRED'));
  await assert.rejects(decodeMessage({ contact: bob, text: glyphs, now: sentAt + 60 * MINUTE_MS + 1000, replay }), hasCode('EXPIRED'));
  await assert.rejects(decodeMessage({ contact: bob, text: glyphs, now: sentAt + 71 * MINUTE_MS, replay }), hasCode('MESSAGE_UNREADABLE'));
  assert.equal(replayCalls, 0);
  assert.equal(keyLifeEnd(sentAt / 1000, 3600), sentAt / 1000 + 70 * 60);
});

test('a 1-hour message sealed in the last second of a slot opens with the receiver 15 minutes ahead or behind', async () => {
  const sentAt = nextSlotStart(Date.now() + DAY_MS) - 1000;
  const { glyphs } = await encodeMessage({ contact: alice, message: 'edge', now: sentAt, lifetime: 3600 });
  for (const skew of [15 * MINUTE_MS, -15 * MINUTE_MS]) {
    const opened = await decodeMessage({ contact: bob, text: glyphs, now: sentAt + skew });
    assert.equal(opened.plaintext, 'edge', `skew ${skew}`);
    assert.equal(opened.classIn, 'h');
  }
  assert.equal(keyLifeEnd(Math.floor(sentAt / 1000), 3600), Math.floor(sentAt / 1000) + 1 + 3600);
});

test('keyLifeEnd is the deletion time of the slot key for the lifetime\'s class', () => {
  const slotStart = 1_800_000_000 - (1_800_000_000 % 86400);
  assert.equal(keyLifeEnd(slotStart, 3600), slotStart + 600 + 3600);
  assert.equal(keyLifeEnd(slotStart + 599, 3600), slotStart + 600 + 3600);
  assert.equal(keyLifeEnd(slotStart + 600, 3600), slotStart + 1200 + 3600);
  assert.equal(keyLifeEnd(slotStart, 86400), slotStart + 3600 + 86400);
  assert.equal(keyLifeEnd(slotStart, 604800), slotStart + 86400 + 604800);
  assert.equal(keyLifeEnd(slotStart, NO_LIFETIME), slotStart + 86400 + 604800);
  assert.throws(() => keyLifeEnd(slotStart, 5), RangeError);
});

test('a lifetime that does not match the class that opened it is LIFETIME_MISMATCH and replay is not called', async () => {
  const now = nextSlotStart(Date.now() + DAY_MS);
  const seconds = now / 1000;
  let replayCalls = 0;
  const replay = async () => { replayCalls += 1; return false; };
  for (const [lifetime, cls] of [[86400, 'h'], [3600, 'd'], [NO_LIFETIME, 'h'], [3600, 'w'], [604800, 'd']]) {
    const wire = await sealRawPayload(alice, buildPayload('longer than its key', seconds, undefined, { lifetime }), cls, now);
    await assert.rejects(decodeMessageWire({ contact: bob, wire, now, replay }), hasCode('LIFETIME_MISMATCH'), `${lifetime} under ${cls}`);
    await assert.rejects(openSentMessageWire({ contact: alice, wire, now }), hasCode('LIFETIME_MISMATCH'));
  }
  const unknown = buildPayload('x', seconds);
  new DataView(unknown.buffer).setUint32(5, 7200, false);
  await assert.rejects(decodeMessageWire({ contact: bob, wire: await sealRawPayload(alice, unknown, 'h', now), now, replay }), hasCode('LIFETIME_MISMATCH'));
  assert.equal(replayCalls, 0);
  const matching = await sealRawPayload(alice, buildPayload('fits', seconds, undefined, { lifetime: 3600 }), 'h', now);
  assert.equal((await decodeMessageWire({ contact: bob, wire: matching, now, replay })).plaintext, 'fits');
  assert.equal(replayCalls, 1);
});

test('a frame type other than 0 is UNSUPPORTED_FRAME before the lifetime, expiry and replay checks', async () => {
  const now = nextSlotStart(Date.now() + DAY_MS);
  let replayCalls = 0;
  const replay = async () => { replayCalls += 1; return false; };
  for (const frameType of [1, 2, 255]) {
    const payload = buildPayload('a re-key offer from a later release', now / 1000);
    payload[0] = frameType;
    const wire = await sealRawPayload(alice, payload, 'w', now);
    await assert.rejects(decodeMessageWire({ contact: bob, wire, now, replay }), hasCode('UNSUPPORTED_FRAME'), `type ${frameType}`);
    await assert.rejects(openSentMessageWire({ contact: alice, wire, now }), hasCode('UNSUPPORTED_FRAME'));
  }
  const expiredAndWrongClass = buildPayload('x', now / 1000 - 9000, undefined, { lifetime: 3600 });
  expiredAndWrongClass[0] = 1;
  await assert.rejects(decodeMessageWire({ contact: bob, wire: await sealRawPayload(alice, expiredAndWrongClass, 'd', now), now, replay }), hasCode('UNSUPPORTED_FRAME'));
  const mismatchedAndExpired = buildPayload('x', now / 1000 - 9000, undefined, { lifetime: 3600 });
  await assert.rejects(decodeMessageWire({ contact: bob, wire: await sealRawPayload(alice, mismatchedAndExpired, 'd', now), now, replay }), hasCode('LIFETIME_MISMATCH'));
  assert.equal(replayCalls, 0);
});

test('the class the contact used last is tried first, and an unknown lastClassIn falls back to the default', async () => {
  const now = nextSlotStart(Date.now() + DAY_MS);
  const { wire } = await encodeMessageWire({ contact: alice, message: 'x', now, lifetime: 3600 });
  const attempts = {};
  for (const lastClassIn of ['h', 'd', 'w', 'x', undefined, null]) {
    attempts[lastClassIn] = await countingDecrypts(async () => {
      assert.equal((await decodeMessageWire({ contact: bob, wire, now, lastClassIn })).classIn, 'h');
    });
  }
  assert.ok(attempts.h < attempts.d, JSON.stringify(attempts));
  assert.ok(attempts.d < attempts.w, JSON.stringify(attempts));
  assert.equal(attempts.x, attempts.d);
  assert.equal(attempts.undefined, attempts.d);
  assert.equal(attempts.null, attempts.d);
  assert.equal(attempts.h, 3);
  assert.equal(await countingDecrypts(async () => {
    await decodeMessageWire({ contact: { ...bob, lastClassIn: 'h' }, wire, now });
  }), 3);
});

test('an unauthentic wire costs at most 44 tag checks, and exactly 44 once every chain holds a full grace window', async () => {
  const forged = (await encodeMessageWire({ contact: alice, message: 'x' })).wire.slice();
  forged[20] ^= 1;
  const early = await countingDecrypts(async () => {
    await assert.rejects(decodeMessageWire({ contact: bob, wire: forged }), hasCode('MESSAGE_UNREADABLE'));
  });
  assert.ok(early >= 7 && early <= MAX_TRIAL_DECRYPTS, String(early));
  const later = Date.now() + 9 * DAY_MS;
  for (const lastClassIn of ['h', 'd', 'w']) {
    assert.equal(await countingDecrypts(async () => {
      await assert.rejects(decodeMessageWire({ contact: bob, wire: forged, now: later, lastClassIn }), hasCode('MESSAGE_UNREADABLE'));
    }), MAX_TRIAL_DECRYPTS);
  }
  assert.equal(MAX_TRIAL_DECRYPTS, 44);
});

function ringAt(ms, ring = createRing()) {
  return tendRing(ring, Math.floor(ms / 1000)).ring;
}

async function pairWithRings(now) {
  const rings = [ringAt(now), ringAt(now)];
  const [a, b] = await pairContactsAt(now, 'Alice', 'Bob', { rings });
  return { a, b, ringA: rings[0], ringB: rings[1] };
}

const LIFETIME_BY_CLASS = { h: MESSAGE_LIFETIMES['1h'], d: MESSAGE_LIFETIMES['1d'], w: NO_LIFETIME };

test('a pair with a ring each exchanges messages in all three classes, both ways', async () => {
  const now = nextSlotStart(Date.now() + DAY_MS);
  const { a, b, ringA, ringB } = await pairWithRings(now);
  assert.notEqual(a.fsSend.w.ringId, null);
  for (const [cls, lifetime] of Object.entries(LIFETIME_BY_CLASS)) {
    const there = await encodeMessage({ contact: a, message: `to b ${cls}`, now, lifetime, ring: ringA });
    const got = await decodeMessage({ contact: b, text: there.glyphs, now, ring: ringB });
    assert.equal(got.plaintext, `to b ${cls}`);
    assert.equal(got.classIn, cls);
    const back = await encodeMessage({ contact: b, message: `to a ${cls}`, now, lifetime, ring: ringB });
    assert.equal((await decodeMessage({ contact: a, text: back.glyphs, now, ring: ringA })).plaintext, `to a ${cls}`);
    assert.equal((await openSentMessage({ contact: a, text: there.glyphs, now, ring: ringA })).plaintext, `to b ${cls}`);
  }
});

test('a message opens with the ring and is MESSAGE_UNREADABLE with a fresh ring or none', async () => {
  const now = nextSlotStart(Date.now() + DAY_MS);
  const { a, b, ringA, ringB } = await pairWithRings(now);
  const { wire } = await encodeMessageWire({ contact: a, message: 'ringed', now, ring: ringA });
  assert.equal((await decodeMessageWire({ contact: b, wire, now, ring: ringB })).plaintext, 'ringed');
  await assert.rejects(decodeMessageWire({ contact: b, wire, now, ring: ringAt(now) }), hasCode('MESSAGE_UNREADABLE'));
  await assert.rejects(decodeMessageWire({ contact: b, wire, now }), hasCode('MESSAGE_UNREADABLE'));
  await assert.rejects(openSentMessageWire({ contact: a, wire, now, ring: ringAt(now) }), hasCode('MESSAGE_UNREADABLE'));
  await assert.rejects(decodeFromContacts({ contacts: [b], text: encodeGlyphs(wire), now, ring: ringAt(now) }));
  assert.equal((await decodeFromContacts({ contacts: [b], text: encodeGlyphs(wire), now, ring: ringB })).plaintext, 'ringed');
});

test('sending with a fresh ring is KEYS_UNAVAILABLE until leadSlots later, in every class', async () => {
  const now = Math.ceil((Date.now() + DAY_MS) / DAY_MS) * DAY_MS;
  const { a, b, ringB } = await pairWithRings(now);
  for (const [cls, lifetime] of Object.entries(LIFETIME_BY_CLASS)) {
    const { leadSlots, slotSeconds } = CHAIN_SPECS[cls];
    const fresh = ringAt(now);
    await assert.rejects(encodeMessageWire({ contact: a, message: 'x', now, lifetime, ring: fresh }), hasCode('KEYS_UNAVAILABLE'));
    const almost = now + (leadSlots - 1) * slotSeconds * 1000;
    await assert.rejects(
      encodeMessageWire({ contact: a, message: 'x', now: almost, lifetime, ring: ringAt(almost, fresh) }),
      hasCode('KEYS_UNAVAILABLE'),
    );
    const later = now + leadSlots * slotSeconds * 1000;
    const { wire } = await encodeMessageWire({ contact: a, message: `again ${cls}`, now: later, lifetime, ring: ringAt(later, fresh) });
    const opened = await decodeMessageWire({ contact: b, wire, now: later, ring: ringAt(later, ringB) });
    assert.equal(opened.plaintext, `again ${cls}`);
  }
});

test('with a ring, an unauthentic wire costs at most 44 tag checks, exactly 44 with full grace windows', async () => {
  const now = nextSlotStart(Date.now() + DAY_MS);
  const { a, b, ringA, ringB } = await pairWithRings(now);
  const forged = (await encodeMessageWire({ contact: a, message: 'x', now, ring: ringA })).wire.slice();
  forged[20] ^= 1;
  const early = await countingDecrypts(async () => {
    await assert.rejects(decodeMessageWire({ contact: b, wire: forged, now, ring: ringB }), hasCode('MESSAGE_UNREADABLE'));
  });
  assert.ok(early >= 7 && early <= MAX_TRIAL_DECRYPTS, String(early));
  const later = now + 9 * DAY_MS;
  const laterRing = ringAt(later, ringB);
  for (const lastClassIn of ['h', 'd', 'w']) {
    assert.equal(await countingDecrypts(async () => {
      await assert.rejects(
        decodeMessageWire({ contact: b, wire: forged, now: later, lastClassIn, ring: laterRing }),
        hasCode('MESSAGE_UNREADABLE'),
      );
    }), MAX_TRIAL_DECRYPTS);
  }
});

test('MessageError has a text for each of its five codes', () => {
  for (const code of ['MESSAGE_UNREADABLE', 'UNSUPPORTED_FRAME', 'LIFETIME_MISMATCH', 'EXPIRED', 'KEYS_UNAVAILABLE']) {
    const error = new MessageError(code);
    assert.equal(error.code, code);
    assert.equal(error.name, 'MessageError');
    assert.ok(error.message.length > 10 && error.message !== code);
  }
});

test('a contact in an older key format is refused with KEY_FORMAT_OLD', async () => {
  const v5 = { ...(await createContactRecord('Old')), format: 5 };
  const refused = codedError(Error, 'KEY_FORMAT_OLD', 'Old still uses an older key format - re-handshake with them first');
  await assert.rejects(encodeMessageWire({ contact: v5, message: 'hi' }), refused);
  await assert.rejects(decodeMessageWire({ contact: v5, wire: new Uint8Array(64) }), refused);
});

test('a contact whose handshake is not complete is refused with HANDSHAKE_INCOMPLETE', async () => {
  const pending = await createContactRecord('Pending');
  const refused = codedError(Error, 'HANDSHAKE_INCOMPLETE', "the handshake with Pending isn't complete yet");
  await assert.rejects(encodeMessageWire({ contact: pending, message: 'hi' }), refused);
  await assert.rejects(decodeMessageWire({ contact: pending, wire: new Uint8Array(64) }), refused);
});

test('a lifetime that is not offered is refused with BAD_LIFETIME', async () => {
  const refused = codedError(RangeError, 'BAD_LIFETIME', 'invalid message lifetime 60');
  await assert.rejects(encodeMessageWire({ contact: alice, message: 'hi', lifetime: 60 }), refused);
  assert.throws(() => keyLifeEnd(0, 60), refused);
});

test('a wire with no room for a payload is refused with MESSAGE_TOO_SHORT', async () => {
  await assert.rejects(
    decodeMessageWire({ contact: bob, wire: new Uint8Array(MESSAGE_OVERHEAD_BYTES) }),
    codedError(Error, 'MESSAGE_TOO_SHORT', 'message is too short to be complete'),
  );
});

test('a wire that is not bytes is refused with BAD_WIRE', async () => {
  await assert.rejects(
    decodeMessageWire({ contact: bob, wire: 'abc' }),
    codedError(Error, 'BAD_WIRE', 'wire must be a Uint8Array'),
  );
});

test('a wire or a glyph text over the size of one message is refused with MESSAGE_TOO_LONG', async () => {
  const refused = codedError(Error, 'MESSAGE_TOO_LONG', 'too long to be a single message');
  await assert.rejects(decodeMessageWire({ contact: bob, wire: new Uint8Array(MAX_WIRE_BYTES + 1) }), refused);
  const text = PHOENICIAN[0].repeat(MAX_MESSAGE_GLYPHS + 1);
  await assert.rejects(decodeMessage({ contact: bob, text }), refused);
  await assert.rejects(openSentMessage({ contact: alice, text }), refused);
});

test('sentAt is the sending time in ms, rounded down to the second', async () => {
  const second = Math.floor(Date.now() / 1000) * 1000;
  for (const lifetime of [NO_LIFETIME, MESSAGE_LIFETIMES['1h']]) {
    for (const now of [second, second + 999]) {
      const { wire } = await encodeMessageWire({ contact: alice, message: 'hi', now, lifetime });
      assert.equal((await decodeMessageWire({ contact: bob, wire, now: now + 5000 })).sentAt, second);
      const { glyphs } = await encodeMessage({ contact: alice, message: 'hi', now, lifetime });
      assert.equal((await decodeMessage({ contact: bob, text: glyphs, now: now + 5000 })).sentAt, second);
    }
  }
});
