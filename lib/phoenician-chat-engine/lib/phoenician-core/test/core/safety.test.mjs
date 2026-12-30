import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  safetyNumber, isVerified, SAFETY_NUMBER_LABEL, SAFETY_NUMBER_BYTES, SAFETY_NUMBER_DIGITS, SAFETY_NUMBER_GLYPHS,
} from '../../js/core/safety.js';
import { decodeGlyphs } from '../../js/lib/phoenician.js';
import { contactSafetyNumber } from '../../js/core/contact.js';
import { countPhoenicianGlyphs } from '../../js/lib/phoenician.js';
import { toBase64Url } from '../../js/lib/bytes.js';
import { rawFromPublicJwk, generateExchangeKeyPair, exportJwk } from '../../js/lib/crypto.js';
import { pairContacts } from '../helpers/handshake.mjs';

const fill = (length, value) => new Uint8Array(length).fill(value);
const fixedParty = (value) => ({
  publicKey: { kty: 'EC', crv: 'P-256', x: toBase64Url(fill(32, value)), y: toBase64Url(fill(32, value + 1)) },
  kemKeyHash: fill(32, value + 2),
});

async function party(name) {
  return { publicKey: await exportJwk((await generateExchangeKeyPair()).publicKey), kemKeyHash: fill(32, name.length) };
}

test('the label is phoenician/safety/v2, and both forms carry the same 128 bits', () => {
  assert.equal(SAFETY_NUMBER_LABEL, 'phoenician/safety/v2');
  assert.equal(SAFETY_NUMBER_BYTES * 8, 128);
  assert.ok(10n ** BigInt(SAFETY_NUMBER_DIGITS) > 2n ** 128n);
  assert.ok(22 ** SAFETY_NUMBER_GLYPHS > 2 ** 128);
});

test('fixed vector', async () => {
  assert.deepEqual(await safetyNumber(fixedParty(1), fixedParty(16)), {
    digits: '02708 11455 93462 14685 45740 29307 52202 63993',
    glyphs: '𐤆𐤕𐤓 𐤔𐤇𐤏 𐤂𐤎𐤂 𐤓𐤓𐤊 𐤏𐤔𐤍 𐤓𐤈𐤑 𐤊𐤂𐤇 𐤊𐤑𐤑 𐤑𐤇𐤁 𐤑𐤇',
  });
});

test('the digest is SHA-256(label | the two (ecdhRaw | H(kemPk)) pairs in byte order)', async () => {
  const pairs = [fixedParty(16), fixedParty(1)].map((p) => Buffer.concat([rawFromPublicJwk(p.publicKey), p.kemKeyHash]));
  pairs.sort(Buffer.compare);
  const digest = createHash('sha256').update(Buffer.concat([Buffer.from(SAFETY_NUMBER_LABEL), ...pairs])).digest();
  const fingerprint = digest.subarray(0, 16);
  const number = await safetyNumber(fixedParty(1), fixedParty(16));
  assert.equal(number.digits.replace(/ /g, ''), BigInt(`0x${fingerprint.toString('hex')}`).toString().padStart(40, '0'));
  assert.deepEqual(Buffer.from(decodeGlyphs(number.glyphs.replace(/ /g, ''))), fingerprint, 'the glyphs are the same 128 bits');
});

test('both sides see the same number (argument order does not matter)', async () => {
  const a = await party('A');
  const b = await party('Bb');
  assert.deepEqual(await safetyNumber(a, b), await safetyNumber(b, a));
});

test('a different ECDH key or a different KEM key gives a different number, in the expected format', async () => {
  const a = await party('A');
  const b = await party('B');
  const c = await party('C');
  const ab = await safetyNumber(a, b);
  assert.notEqual(ab.digits, (await safetyNumber(a, c)).digits);
  assert.notEqual(ab.digits, (await safetyNumber(a, { ...b, kemKeyHash: fill(32, 99) })).digits);
  assert.match(ab.digits, /^\d{5}( \d{5}){7}$/);
  assert.equal(countPhoenicianGlyphs(ab.glyphs), SAFETY_NUMBER_GLYPHS);
  assert.equal(ab.glyphs.split(' ').length, 10);
});

test('contactSafetyNumber is the same v3 number on both sides of a real handshake', async () => {
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  assert.deepEqual(await contactSafetyNumber(alice), await contactSafetyNumber(bob));
  assert.match((await contactSafetyNumber(alice)).digits, /^\d{5}( \d{5}){11}$/);
});

test('isVerified needs both a key and an explicit true', () => {
  assert.equal(isVerified({ theirPublicKey: { x: 'x' }, verified: true }), true);
  assert.equal(isVerified({ theirPublicKey: { x: 'x' }, verified: false }), false);
  assert.equal(isVerified({ theirPublicKey: { x: 'x' }, verified: 'yes' }), false);
  assert.equal(isVerified({ theirPublicKey: null, verified: true }), false);
  assert.equal(isVerified({ theirPublicKey: { x: 'x' } }), false);
});
