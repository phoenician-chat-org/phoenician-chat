import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  SealError, createSealIdentity, sealIdentityOffer, parseSealRecipient, sealSecret, encodeDeviceCard, parseDeviceCard,
} from '../../js/lib/seal.js';
import { fromBase45, toBase45, fromBase64, toBase64 } from '../../js/lib/bytes.js';
import { publicJwkFromRawV6, rawFromPublicJwkV6, isP384PointV6, generateExchangeKeyPairV6, exportJwk } from '../../js/lib/crypto.js';

const RECORD_HEADER_BYTES = 3;
const LAST_Y_BYTE = RECORD_HEADER_BYTES + 96;
const CARD_LENGTH_BYTES = 2;

const isSealError = (code) => (error) => error instanceof SealError && error.code === code;

async function offCurveRecipientRecord() {
  const bytes = fromBase45((await sealIdentityOffer(await createSealIdentity())).slice(4));
  bytes[LAST_Y_BYTE] ^= 0x01;
  return bytes;
}

test('a seal recipient record whose P-384 point is off the curve is INVALID_EC_KEY when parsed', async () => {
  const bytes = await offCurveRecipientRecord();
  for (const input of [bytes, `PH4:${toBase45(bytes)}`]) {
    assert.throws(() => parseSealRecipient(input), isSealError('INVALID_EC_KEY'));
  }
});

test('a seal recipient record whose x coordinate is not below p is INVALID_EC_KEY', async () => {
  const bytes = await offCurveRecipientRecord();
  bytes.fill(0xff, RECORD_HEADER_BYTES + 1, RECORD_HEADER_BYTES + 49);
  assert.throws(() => parseSealRecipient(bytes), isSealError('INVALID_EC_KEY'));
});

test('a valid seal recipient record still parses after the curve check', async () => {
  const offer = parseSealRecipient(await sealIdentityOffer(await createSealIdentity()));
  assert.equal(offer.publicKey.crv, 'P-384');
});

test('a device card whose P-384 point is off the curve is BAD_CARD', async () => {
  const offer = parseSealRecipient(await sealIdentityOffer(await createSealIdentity()));
  const card = fromBase64(encodeDeviceCard({ offer, label: 'X', purpose: ['run', '{X}'] }).slice(5));
  card[CARD_LENGTH_BYTES + LAST_Y_BYTE] ^= 0x01;
  assert.throws(() => parseDeviceCard(`PHD1:${toBase64(card)}`), isSealError('BAD_CARD'));
});

test('sealing to an off-curve recipient offer is a SealError INVALID_EC_KEY, not a WebCrypto error', async () => {
  const bytes = await offCurveRecipientRecord();
  const offer = parseSealRecipient(await sealIdentityOffer(await createSealIdentity()));
  const offCurve = { ...offer, publicKey: publicJwkFromRawV6(bytes.slice(RECORD_HEADER_BYTES, RECORD_HEADER_BYTES + 97)) };
  await assert.rejects(
    sealSecret({ offer: offCurve, secret: new Uint8Array([1]), label: 'X', purpose: ['a'] }),
    isSealError('INVALID_EC_KEY'),
  );
});

test('isP384PointV6 agrees with WebCrypto: generated points pass, a flipped y bit and all-zero coordinates fail', async () => {
  for (let round = 0; round < 8; round += 1) {
    const raw = rawFromPublicJwkV6(await exportJwk((await generateExchangeKeyPairV6()).publicKey));
    assert.equal(isP384PointV6(raw), true);
    raw[96] ^= 0x01;
    assert.equal(isP384PointV6(raw), false);
    await assert.rejects(crypto.subtle.importKey('raw', raw, { name: 'ECDH', namedCurve: 'P-384' }, true, []));
  }
  assert.equal(isP384PointV6(Uint8Array.of(0x04, ...new Uint8Array(96))), false);
});
