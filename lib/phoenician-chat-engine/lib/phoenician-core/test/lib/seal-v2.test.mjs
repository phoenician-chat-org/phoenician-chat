import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import nodeCrypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  SEAL_VERSION, SEAL_VERSION_V1, SEAL_RECIPIENT_RECORD_VERSION, SEAL_COMBINER_LABEL, SEAL_KEY_BYTES, MAX_DEVICE_CARD_CHARS,
  SealError, createSealIdentity, sealIdentityOffer, parseSealRecipient, recipientFingerprint, sealSecret, openSecret,
  readSealHeader, encodeSealText, decodeSealText, encodeDeviceCard, parseDeviceCard, deviceFingerprint, sealCombinerV2,
} from '../../js/lib/seal.js';
import { ml_kem1024 } from '../../js/lib/vendor/mlkem.js';
import { fromBase45, fromBase64, toBase64 } from '../../js/lib/bytes.js';
import {
  encodeOfferRecord, encodeQrText, decodeHandshakePayload, RECORD_TYPE_OFFER, RECORD_TYPE_SEAL_RECIPIENT,
} from '../../js/lib/keyExchange.js';
import { createContactRecord, applyHandshakePayload, shareHandshakePayload, shareHandshakeRecords } from '../../js/core/contact.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const V1 = JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures/seal-v1.json'), 'utf8'));
const ARGV = ['phoenician-release', '--key', '{RELEASE_KEY}'];
const SECRET = new TextEncoder().encode('a v2 secret');
const LABEL_BYTES = new TextEncoder().encode('phoenician/seal/v2 MLKEM1024-P384-SHA384');
const FIXED_VECTOR_KEY = '703b9ccb1383417e615465897ae770d70eb24191d374650297d2328ec87b5c2e';

const pattern = (length, start) => Uint8Array.from({ length }, (_, i) => (start + i) & 0xff);
const point = (start) => Uint8Array.of(0x04, ...pattern(96, start));
const fromB64Url = (text) => new Uint8Array(Buffer.from(text, 'base64url'));
const rawOfJwk = (jwk) => Uint8Array.of(0x04, ...fromB64Url(jwk.x), ...fromB64Url(jwk.y));
const sha384 = (...parts) => new Uint8Array(nodeCrypto.createHash('sha384').update(Buffer.concat(parts)).digest());

function referenceKey({ mlkemSS, tradSS, tradCT, tradPK }) {
  return sha384(mlkemSS, tradSS, tradCT, tradPK, LABEL_BYTES).slice(0, 32);
}

function referenceOpen(identity, record) {
  const labelLen = record[7];
  const purposeLen = (record[8] << 8) | record[9];
  const trailer = 10 + labelLen + purposeLen;
  const tradCT = record.slice(trailer, trailer + 97);
  const keyId = record.slice(trailer + 97, trailer + 105);
  const kemCiphertext = record.slice(trailer + 105, trailer + 105 + 1568);
  const headerEnd = trailer + 105 + 1568;
  const seed = new Uint8Array(Buffer.from(identity.kemSeed, 'base64'));
  const { publicKey: ek, secretKey: dk } = ml_kem1024.keygen(seed.slice());
  assert.deepEqual(keyId, sha384(ek).slice(0, 8));
  const ecdh = nodeCrypto.createECDH('secp384r1');
  ecdh.setPrivateKey(Buffer.from(fromB64Url(identity.privateKey.d)));
  const tradSS = new Uint8Array(ecdh.computeSecret(Buffer.from(tradCT)));
  assert.equal(tradSS.length, 48);
  const mlkemSS = ml_kem1024.decapsulate(kemCiphertext, dk);
  const key = referenceKey({ mlkemSS, tradSS, tradCT, tradPK: rawOfJwk(identity.publicKey) });
  const body = record.slice(headerEnd);
  const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, body.slice(0, 12));
  decipher.setAAD(record.slice(0, headerEnd));
  decipher.setAuthTag(body.slice(body.length - 16));
  return new Uint8Array(Buffer.concat([decipher.update(body.slice(12, body.length - 16)), decipher.final()]));
}

async function codeOf(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof SealError, `expected a SealError, got ${error?.constructor?.name}: ${error?.message}`);
    return error.code;
  }
  return assert.fail('expected a SealError');
}

let identity;
let offer;
let record;

before(async () => {
  identity = await createSealIdentity();
  offer = parseSealRecipient(await sealIdentityOffer(identity));
  record = await sealSecret({ offer, secret: SECRET, label: 'RELEASE_KEY', purpose: ARGV });
});

test('constants name seal v2 and its combiner', () => {
  assert.equal(SEAL_VERSION, 2);
  assert.equal(SEAL_VERSION_V1, 1);
  assert.equal(SEAL_RECIPIENT_RECORD_VERSION, 6);
  assert.equal(SEAL_KEY_BYTES, 32);
  assert.deepEqual(new TextEncoder().encode(SEAL_COMBINER_LABEL), LABEL_BYTES);
});

test('the combiner matches a fixed vector and an independent SHA-384 over the LAMPS input order', async () => {
  const inputs = { mlkemSS: pattern(32, 0), tradSS: pattern(48, 0x40), tradCT: point(0x80), tradPK: point(0xc0) };
  const expected = referenceKey(inputs);
  assert.equal(Buffer.from(expected).toString('hex'), FIXED_VECTOR_KEY);
  const key = await sealCombinerV2({
    mlkemSharedSecret: inputs.mlkemSS, ecdhSecret: inputs.tradSS, ephemeralEcRaw: inputs.tradCT, recipientEcRaw: inputs.tradPK,
  });
  assert.equal(Buffer.from(key).toString('hex'), FIXED_VECTOR_KEY);
});

test('the combiner refuses inputs of the wrong length, so a 32-byte ECDH secret cannot stand in for P-384', async () => {
  const good = { mlkemSharedSecret: pattern(32, 0), ecdhSecret: pattern(48, 1), ephemeralEcRaw: point(2), recipientEcRaw: point(3) };
  for (const [field, bad] of [['mlkemSharedSecret', pattern(31, 0)], ['ecdhSecret', pattern(32, 1)], ['ephemeralEcRaw', pattern(65, 2)], ['recipientEcRaw', pattern(98, 3)]]) {
    await assert.rejects(sealCombinerV2({ ...good, [field]: bad }), RangeError, field);
  }
});

test('a new identity is version 2 on P-384 and ML-KEM-1024, and offers a 1,668-byte version-6 record of type 3, not the contact offer\'s 1', async () => {
  assert.equal(identity.version, 2);
  assert.equal(identity.publicKey.crv, 'P-384');
  const text = await sealIdentityOffer(identity);
  assert.ok(text.startsWith('PH4:'));
  const bytes = fromBase45(text.slice(4));
  assert.equal(bytes.length, 1668);
  assert.deepEqual([...bytes.slice(0, 3)], [6, 3, 0]);
  assert.equal(RECORD_TYPE_SEAL_RECIPIENT, 3);
  const { publicKey: ek } = ml_kem1024.keygen(new Uint8Array(Buffer.from(identity.kemSeed, 'base64')));
  assert.deepEqual(bytes.slice(3, 100), rawOfJwk(identity.publicKey));
  assert.deepEqual(bytes.slice(100), ek);
  assert.deepEqual(offer.kemPublicKey, ek);
  assert.match(await recipientFingerprint(offer), /^[0-9a-f]{32}$/);
});

test('a new seal is version 2 and an independent reference opener recovers the secret', async () => {
  assert.equal(record[0], 2);
  assert.equal(readSealHeader(record).version, 2);
  assert.deepEqual(referenceOpen(identity, record), SECRET);
  const opened = await openSecret({ identity, record, argv: ARGV });
  assert.deepEqual(opened.secret, SECRET);
  assert.ok(encodeSealText(record).startsWith('PHS1:'));
});

test('the v1 fixture made by the v1 code still opens with its v1 identity', async () => {
  const v1Record = decodeSealText(V1.sealText);
  assert.equal(readSealHeader(v1Record).version, 1);
  const opened = await openSecret({ identity: V1.identity, record: v1Record, argv: V1.argv });
  assert.equal(new TextDecoder().decode(opened.secret), V1.secret);
});

test('nothing seals under v1: a v1 recipient parses but sealing to it is OLDER_VERSION', async () => {
  const v1Offer = parseSealRecipient(V1.recipient);
  assert.equal(v1Offer.publicKey.crv, 'P-256');
  assert.match(await recipientFingerprint(v1Offer), /^[0-9a-f]{32}$/);
  assert.equal(await codeOf(sealSecret({ offer: v1Offer, secret: SECRET, label: 'X', purpose: ['a'] })), 'OLDER_VERSION');
  const v1Card = parseDeviceCard(V1.card);
  assert.equal(await codeOf(sealSecret({ offer: v1Card, secret: SECRET, label: v1Card.label, purpose: v1Card.purpose })), 'OLDER_VERSION');
});

test('an identity opens only seals of its own version, before any decapsulation', async () => {
  assert.equal(await codeOf(openSecret({ identity: V1.identity, record, argv: ARGV })), 'WRONG_RECIPIENT');
  assert.equal(await codeOf(openSecret({ identity, record: decodeSealText(V1.sealText), argv: V1.argv })), 'WRONG_RECIPIENT');
});

test('a version byte above 2 is NEWER_VERSION and a recipient record above 6 too', async () => {
  const newer = record.slice();
  newer[0] = 3;
  assert.equal(await codeOf(openSecret({ identity, record: newer, argv: ARGV })), 'NEWER_VERSION');
  const text = await sealIdentityOffer(identity);
  const bytes = fromBase45(text.slice(4));
  bytes[0] = 7;
  assert.equal(await codeOf(Promise.resolve().then(() => parseSealRecipient(bytes))), 'NEWER_VERSION');
});

test('a v2 recipient record with a bad flag, type, length, point prefix or KEM key is NOT_PARSEABLE', async () => {
  const bytes = fromBase45((await sealIdentityOffer(identity)).slice(4));
  const broken = [
    (b) => { b[1] = 2; },
    (b) => { b[1] = 1; },
    (b) => { b[2] = 1; },
    (b) => { b[3] = 0x02; },
    (b) => { b.fill(0xff, 100, 103); },
  ];
  for (const breakIt of broken) {
    const copy = bytes.slice();
    breakIt(copy);
    assert.equal(await codeOf(Promise.resolve().then(() => parseSealRecipient(copy))), 'NOT_PARSEABLE');
  }
  assert.equal(await codeOf(Promise.resolve().then(() => parseSealRecipient(bytes.slice(0, -1)))), 'NOT_PARSEABLE');
});

test('a seal recipient record and a contact offer are told apart both ways: each parser refuses the other\'s record', async () => {
  const contact = await createContactRecord('Peer');
  for (const replyWanted of [false, true]) {
    const offerRecord = encodeOfferRecord({ publicKey: identity.publicKey, kemPublicKey: offer.kemPublicKey, replyWanted });
    for (const input of [offerRecord, encodeQrText(offerRecord)]) {
      assert.equal(await codeOf(Promise.resolve().then(() => parseSealRecipient(input))), 'NOT_PARSEABLE', `reply ${replyWanted}`);
    }
  }
  const contactQr = encodeQrText((await shareHandshakeRecords(contact)).offer);
  assert.equal(await codeOf(Promise.resolve().then(() => parseSealRecipient(contactQr))), 'NOT_PARSEABLE');
  const contactJson = await shareHandshakePayload(contact);
  assert.equal(await codeOf(Promise.resolve().then(() => parseSealRecipient(contactJson))), 'NEWER_VERSION');
  const recipientText = await sealIdentityOffer(identity);
  const recipientRecord = fromBase45(recipientText.slice(4));
  for (const input of [recipientText, recipientRecord]) {
    assert.throws(() => decodeHandshakePayload(input), { name: 'HandshakeError', code: 'NOT_PARSEABLE' });
    await assert.rejects(applyHandshakePayload(contact, input), { name: 'HandshakeError', code: 'NOT_PARSEABLE' });
  }
  const card = fromBase64(encodeDeviceCard({ offer, label: 'X', purpose: ['run', '{X}'] }).slice(5));
  card[3] = RECORD_TYPE_OFFER;
  assert.equal(await codeOf(Promise.resolve().then(() => parseDeviceCard(`PHD1:${toBase64(card)}`))), 'BAD_CARD');
  card[3] = RECORD_TYPE_SEAL_RECIPIENT;
  assert.deepEqual(parseDeviceCard(`PHD1:${toBase64(card)}`).kemPublicKey, offer.kemPublicKey);
});

test('a v2 device card round-trips under the unchanged 2,600-character cap; its label and pattern budget is smaller', async () => {
  assert.equal(MAX_DEVICE_CARD_CHARS, 2600);
  const card = encodeDeviceCard({ offer, label: 'PHV_FILE', purpose: ['phoenician-view', '{PHV_FILE}'] });
  assert.ok(card.length <= MAX_DEVICE_CARD_CHARS);
  const parsed = parseDeviceCard(card);
  assert.deepEqual([parsed.publicKey, parsed.kemPublicKey], [offer.publicKey, offer.kemPublicKey]);
  assert.match(await deviceFingerprint(parsed), /^[0-9a-f]{32}$/);
  const longest = (n) => ['p'.repeat(n), '{X}'];
  let fits = 0;
  while (fits < 4096) {
    try {
      encodeDeviceCard({ offer, label: 'X', purpose: longest(fits + 1) });
      fits += 1;
    } catch (error) {
      assert.equal(error.code, 'BAD_CARD');
      break;
    }
  }
  assert.ok(fits > 200 && fits < 300, `a v2 card holds a pattern of ${fits} characters`);
});

test('a P-384 key with an ML-KEM-768 key is not a v2 recipient', async () => {
  const v1Offer = parseSealRecipient(V1.recipient);
  assert.throws(() => encodeDeviceCard({ offer: { publicKey: offer.publicKey, kemPublicKey: v1Offer.kemPublicKey }, label: 'X', purpose: ['a', '{X}'] }), RangeError);
});

test('the v1 device card made by the v1 code still parses and fingerprints', async () => {
  const card = parseDeviceCard(V1.card);
  assert.equal(card.publicKey.crv, 'P-256');
  assert.equal(card.label, 'RELEASE_KEY');
  assert.match(await deviceFingerprint(card), /^[0-9a-f]{32}$/);
});
