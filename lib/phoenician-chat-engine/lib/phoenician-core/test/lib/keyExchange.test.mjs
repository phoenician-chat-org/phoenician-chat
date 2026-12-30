import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  encodeHandshakeJson, encodeOfferRecord, encodeCiphertextRecord, encodeQrText, decodeHandshakePayload,
  OFFER_RECORD_BYTES, CIPHERTEXT_RECORD_BYTES, QR_RECORD_PREFIX, HANDSHAKE_VERSION, HandshakeError,
} from '../../js/lib/keyExchange.js';
import { generateExchangeKeyPairV6, generateExchangeKeyPair, exportJwk } from '../../js/lib/crypto.js';
import { generateKemSeed, kemPublicKey, kem1024PublicKey, KEM_1024_PUBLIC_KEY_BYTES } from '../../js/lib/kem.js';
import { toBase64Url, toBase45 } from '../../js/lib/bytes.js';

let offer;
let ciphertext;
let confirmation;
let privateJwk;
let v5Offer;

before(async () => {
  const pair = await generateExchangeKeyPairV6();
  const { kty, crv, x, y } = await exportJwk(pair.publicKey);
  privateJwk = await exportJwk(pair.privateKey);
  offer = { publicKey: { kty, crv, x, y }, kemPublicKey: kem1024PublicKey(generateKemSeed()), replyWanted: true };
  ciphertext = {
    to: crypto.getRandomValues(new Uint8Array(8)),
    tag: crypto.getRandomValues(new Uint8Array(48)),
    confirmation: false,
    kemCiphertext: crypto.getRandomValues(new Uint8Array(1568)),
  };
  confirmation = { ...ciphertext, confirmation: true };
  const v5Pair = await generateExchangeKeyPair();
  const v5Key = await exportJwk(v5Pair.publicKey);
  v5Offer = { publicKey: { kty: v5Key.kty, crv: v5Key.crv, x: v5Key.x, y: v5Key.y }, kemPublicKey: kemPublicKey(generateKemSeed()), replyWanted: true };
});

const json = () => JSON.parse(encodeHandshakeJson({ offer, ciphertext }));
const refuses = (input, code) => assert.throws(() => decodeHandshakePayload(input), (err) => err instanceof HandshakeError && err.code === code);

test('v6 binary records: 1,668-byte offer and 1,627-byte ciphertext with the 48-byte tag and its flag', () => {
  assert.equal(HANDSHAKE_VERSION, 6);
  assert.equal(OFFER_RECORD_BYTES, 3 + 97 + 1568);
  assert.equal(OFFER_RECORD_BYTES, 1668);
  assert.equal(CIPHERTEXT_RECORD_BYTES, 3 + 8 + 48 + 1568);
  assert.equal(CIPHERTEXT_RECORD_BYTES, 1627);
  assert.equal(encodeOfferRecord(offer).length, 1668);
  assert.equal(encodeCiphertextRecord(ciphertext).length, 1627);
  assert.deepEqual([...encodeOfferRecord(offer).slice(0, 3)], [6, 1, 1]);
  assert.deepEqual([...encodeOfferRecord({ ...offer, replyWanted: false }).slice(0, 3)], [6, 1, 0]);
  assert.deepEqual([...encodeCiphertextRecord(ciphertext).slice(0, 3)], [6, 2, 0]);
  assert.deepEqual([...encodeCiphertextRecord(confirmation).slice(0, 3)], [6, 2, 2]);
  assert.equal(encodeQrText(encodeOfferRecord(offer)).length, 2506);
  assert.equal(encodeQrText(encodeCiphertextRecord(ciphertext)).length, 2445);
});

test('JSON, binary and QR forms decode to the same objects, reply and confirmation tags alike', () => {
  const expectedOffer = { offer, ciphertext: null };
  assert.deepEqual(decodeHandshakePayload(encodeHandshakeJson({ offer })), expectedOffer);
  assert.deepEqual(decodeHandshakePayload(encodeOfferRecord(offer)), expectedOffer);
  assert.deepEqual(decodeHandshakePayload(encodeQrText(encodeOfferRecord(offer))), expectedOffer);
  assert.deepEqual(decodeHandshakePayload(` \n${encodeHandshakeJson({ offer })}\n `), expectedOffer);

  for (const ct of [ciphertext, confirmation]) {
    assert.deepEqual(decodeHandshakePayload(encodeHandshakeJson({ offer, ciphertext: ct })), { offer, ciphertext: ct });
    assert.deepEqual(decodeHandshakePayload(encodeHandshakeJson({ ciphertext: ct })), { offer: null, ciphertext: ct });
    assert.deepEqual(decodeHandshakePayload(encodeCiphertextRecord(ct)), { offer: null, ciphertext: ct });
    assert.deepEqual(decodeHandshakePayload(encodeQrText(encodeCiphertextRecord(ct))), { offer: null, ciphertext: ct });
  }
});

test('the JSON form carries only the public fields, the reply flag only when wanted and the confirm flag only on a confirmation', () => {
  const merged = json();
  assert.deepEqual(Object.keys(merged).sort(), ['ct', 'kem', 'key', 'phoenician', 'reply', 'tag', 'to', 'type']);
  assert.equal(merged.phoenician, 6);
  assert.equal(merged.type, 'public-key');
  assert.deepEqual(Object.keys(merged.key).sort(), ['crv', 'kty', 'x', 'y']);
  assert.equal(JSON.parse(encodeHandshakeJson({ offer, ciphertext: confirmation })).confirm, true);
  const quiet = JSON.parse(encodeHandshakeJson({ offer: { ...offer, publicKey: { ...privateJwk }, replyWanted: false } }));
  assert.equal(quiet.reply, undefined);
  assert.equal(quiet.key.d, undefined);
});

test('an offer-only and a ciphertext-only JSON text each stay under 4,096 characters', () => {
  const offerText = encodeHandshakeJson({ offer });
  const ciphertextText = encodeHandshakeJson({ ciphertext: confirmation });
  assert.deepEqual(Object.keys(JSON.parse(ciphertextText)).sort(), ['confirm', 'ct', 'phoenician', 'tag', 'to', 'type']);
  assert.equal(JSON.parse(ciphertextText).type, 'ciphertext');
  assert.ok(offerText.length < 4096, `${offerText.length}`);
  assert.ok(ciphertextText.length < 4096, `${ciphertextText.length}`);
  assert.throws(() => encodeHandshakeJson({}), TypeError);
});

test('the QR text is PH4: and base45, alphanumeric-mode safe', () => {
  const text = encodeQrText(encodeOfferRecord(offer));
  assert.ok(text.startsWith(QR_RECORD_PREFIX));
  assert.match(text, /^[0-9A-Z $%*+\-./:]+$/);
});

test('unknown JSON fields are ignored', () => {
  assert.deepEqual(decodeHandshakePayload(JSON.stringify({ ...json(), note: 'hi', key: { ...json().key, ext: true } })), { offer, ciphertext });
});

test('not parseable: bad JSON, bad encodings, wrong lengths, unknown flags, partial ciphertext fields, the v5 check field', () => {
  for (const input of ['not json', '', 'null', '42', '[]', JSON.stringify({ phoenician: 6, type: 'other' })]) refuses(input, 'NOT_PARSEABLE');
  refuses(JSON.stringify({ ...json(), kem: 'not base64url!' }), 'NOT_PARSEABLE');
  refuses(JSON.stringify({ ...json(), kem: toBase64Url(offer.kemPublicKey.slice(1)) }), 'NOT_PARSEABLE');
  refuses(JSON.stringify({ ...json(), ct: toBase64Url(ciphertext.kemCiphertext.slice(1)) }), 'NOT_PARSEABLE');
  refuses(JSON.stringify({ ...json(), tag: toBase64Url(ciphertext.tag.slice(1)) }), 'NOT_PARSEABLE');
  refuses(JSON.stringify({ ...json(), confirm: 'yes' }), 'NOT_PARSEABLE');
  const { to, ...withoutTo } = json();
  refuses(JSON.stringify(withoutTo), 'NOT_PARSEABLE');
  const { tag, ...withoutTag } = json();
  refuses(JSON.stringify(withoutTag), 'NOT_PARSEABLE');
  refuses(JSON.stringify({ ...withoutTag, check: toBase64Url(new Uint8Array(8)) }), 'NOT_PARSEABLE');
  const ciphertextOnly = JSON.parse(encodeHandshakeJson({ ciphertext }));
  refuses(JSON.stringify({ ...ciphertextOnly, key: offer.publicKey }), 'NOT_PARSEABLE');
  const { ct, ...emptyCiphertext } = ciphertextOnly;
  refuses(JSON.stringify(emptyCiphertext), 'NOT_PARSEABLE');
  refuses(JSON.stringify({ phoenician: 6, type: 'ciphertext' }), 'NOT_PARSEABLE');

  refuses(encodeOfferRecord(offer).slice(0, -1), 'NOT_PARSEABLE');
  refuses(encodeCiphertextRecord(ciphertext).slice(0, -1), 'NOT_PARSEABLE');
  refuses(new Uint8Array([6, 1]), 'NOT_PARSEABLE');
  refuses(new Uint8Array([6, 9, 0]), 'NOT_PARSEABLE');
  refuses(new Uint8Array([3, 1, 0]), 'NOT_PARSEABLE');
  const flagged = encodeOfferRecord(offer);
  flagged[2] = 0x02;
  refuses(flagged, 'NOT_PARSEABLE');
  for (const flag of [0x01, 0x04, 0x80]) {
    const flaggedCt = encodeCiphertextRecord(ciphertext);
    flaggedCt[2] = flag;
    refuses(flaggedCt, 'NOT_PARSEABLE');
  }
  refuses(`${QR_RECORD_PREFIX}abc`, 'NOT_PARSEABLE');
  refuses(`${QR_RECORD_PREFIX}${toBase45(encodeOfferRecord(offer).slice(0, 100))}`, 'NOT_PARSEABLE');
});

test('older version: phoenician 3, a bare v3 JWK, or an RSA payload', () => {
  refuses(JSON.stringify({ phoenician: 3, type: 'public-key', key: offer.publicKey }), 'OLDER_VERSION');
  refuses(JSON.stringify(v5Offer.publicKey), 'OLDER_VERSION');
  refuses(JSON.stringify({ phoenician: 2, type: 'public-key', key: { kty: 'RSA', n: 'n', e: 'AQAB' } }), 'OLDER_VERSION');
  refuses(JSON.stringify({ kty: 'RSA', n: 'n', e: 'AQAB' }), 'OLDER_VERSION');
  assert.throws(() => decodeHandshakePayload(JSON.stringify(v5Offer.publicKey)), /older version of Phoenician/);
});

test('newer version, in JSON, binary and QR form', () => {
  refuses(JSON.stringify({ ...json(), phoenician: 7 }), 'NEWER_VERSION');
  refuses(JSON.stringify({ ...JSON.parse(encodeHandshakeJson({ ciphertext })), phoenician: 7 }), 'NEWER_VERSION');
  const record = encodeOfferRecord(offer);
  record[0] = 7;
  refuses(record, 'NEWER_VERSION');
  refuses(`${QR_RECORD_PREFIX}${toBase45(record)}`, 'NEWER_VERSION');
  refuses(`PH5:${toBase45(record)}`, 'NEWER_VERSION');
  assert.throws(() => decodeHandshakePayload(JSON.stringify({ ...json(), phoenician: 7 })), /newer version/);
});

test('a v5 or v4 key is OLDER_VERSION in JSON, binary and QR form', () => {
  const v5Json = JSON.parse(encodeHandshakeJson({ offer: v5Offer }).replace('"phoenician":6', '"phoenician":5'));
  refuses(JSON.stringify(v5Json), 'OLDER_VERSION');
  refuses(JSON.stringify({ ...json(), phoenician: 4 }), 'OLDER_VERSION');
  for (const version of [4, 5]) {
    const v5Record = encodeOfferRecord(v5Offer, { version });
    assert.equal(v5Record.length, 1252);
    for (const record of [v5Record, encodeCiphertextRecord(ciphertext)]) {
      record[0] = version;
      refuses(record, 'OLDER_VERSION');
      refuses(`${QR_RECORD_PREFIX}${toBase45(record)}`, 'OLDER_VERSION');
    }
  }
  assert.throws(() => decodeHandshakePayload(JSON.stringify({ ...json(), phoenician: 5 })), /older version of Phoenician/);
});

test('a caller that pins record version 4 reads version-4 records at the v5 sizes and refuses version 6 as newer', () => {
  const pinned = encodeOfferRecord(v5Offer, { version: 4 });
  assert.deepEqual([...pinned.slice(0, 3)], [4, 1, 1]);
  assert.deepEqual(decodeHandshakePayload(pinned, { version: 4 }).offer.kemPublicKey, v5Offer.kemPublicKey);
  assert.deepEqual(decodeHandshakePayload(encodeQrText(pinned), { version: 4 }).offer.kemPublicKey, v5Offer.kemPublicKey);
  assert.throws(() => decodeHandshakePayload(encodeOfferRecord(offer), { version: 4 }), (err) => err.code === 'NEWER_VERSION');
  const ciphertextAt4 = encodeCiphertextRecord(ciphertext);
  ciphertextAt4[0] = 4;
  assert.throws(() => decodeHandshakePayload(ciphertextAt4, { version: 4 }), (err) => err.code === 'NOT_PARSEABLE');
});

test('a private key is refused: a JWK with d, or a field named like a seed or secret', () => {
  refuses(JSON.stringify(privateJwk), 'PRIVATE_KEY');
  refuses(JSON.stringify({ ...json(), key: privateJwk }), 'PRIVATE_KEY');
  refuses(JSON.stringify({ ...json(), kemSeed: 'x' }), 'PRIVATE_KEY');
  refuses(JSON.stringify({ ...json(), myKemSecret: 'x' }), 'PRIVATE_KEY');
  refuses(JSON.stringify({ ...json(), privateKey: 'x' }), 'PRIVATE_KEY');
  refuses(JSON.stringify({ ...JSON.parse(encodeHandshakeJson({ ciphertext })), seed: 'x' }), 'PRIVATE_KEY');
});

test('an invalid ECDH key is refused, a P-256 key included', () => {
  refuses(JSON.stringify({ ...json(), key: { ...offer.publicKey, crv: 'P-256' } }), 'INVALID_EC_KEY');
  refuses(JSON.stringify({ ...json(), key: v5Offer.publicKey }), 'INVALID_EC_KEY');
  refuses(JSON.stringify({ ...json(), key: { kty: 'EC', crv: 'P-384', x: 'only-x' } }), 'INVALID_EC_KEY');
  refuses(JSON.stringify({ ...json(), key: { kty: 'OKP', crv: 'X25519', x: 'x' } }), 'INVALID_EC_KEY');
  const record = encodeOfferRecord(offer);
  record[3] = 0x02;
  refuses(record, 'INVALID_EC_KEY');
});

test('a KEM key that fails the FIPS 203 modulus check, or an ML-KEM-768 key, is refused', () => {
  const bad = offer.kemPublicKey.slice();
  bad[0] = 0xff;
  bad[1] |= 0x0f;
  assert.equal(bad.length, KEM_1024_PUBLIC_KEY_BYTES);
  refuses(JSON.stringify({ ...json(), kem: toBase64Url(bad) }), 'INVALID_KEM_KEY');
  refuses(encodeOfferRecord({ ...offer, kemPublicKey: bad }), 'INVALID_KEM_KEY');
  refuses(JSON.stringify({ ...json(), kem: toBase64Url(v5Offer.kemPublicKey) }), 'NOT_PARSEABLE');
});
