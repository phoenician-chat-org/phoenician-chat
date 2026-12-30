import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  generateKemSeed, kemPublicKey, isValidKemPublicKey, encapsulate, decapsulate,
  KEM_SEED_BYTES, KEM_PUBLIC_KEY_BYTES, KEM_CIPHERTEXT_BYTES, KEM_SHARED_SECRET_BYTES,
} from '../../js/lib/kem.js';
import { ml_kem768 } from '../../js/lib/vendor/mlkem.js';
import { fromHex, toHex, concatBytes } from '../../js/lib/bytes.js';

const acvp = JSON.parse(readFileSync(new URL('../fixtures/acvp-ml-kem-768.json', import.meta.url)));
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('sizes are those of ML-KEM-768', () => {
  assert.equal(KEM_SEED_BYTES, 64);
  assert.equal(KEM_PUBLIC_KEY_BYTES, 1184);
  assert.equal(KEM_CIPHERTEXT_BYTES, 1088);
  assert.equal(KEM_SHARED_SECRET_BYTES, 32);
});

for (const vector of acvp.keyGen) {
  test(`ACVP keyGen tcId ${vector.tcId}: the seed d | z gives the expected encapsulation and decapsulation keys`, () => {
    const seed = concatBytes(fromHex(vector.d), fromHex(vector.z));
    assert.equal(sha256Hex(kemPublicKey(seed)), vector.ekSha256);
    assert.equal(sha256Hex(ml_kem768.keygen(seed.slice()).secretKey), vector.dkSha256);
  });
}

for (const vector of acvp.encapsulation) {
  test(`ACVP encapsulation tcId ${vector.tcId}`, () => {
    const { cipherText, sharedSecret } = ml_kem768.encapsulate(fromHex(vector.ek), fromHex(vector.m));
    assert.equal(sha256Hex(cipherText), vector.cSha256);
    assert.equal(toHex(sharedSecret), vector.k);
  });
}

for (const vector of acvp.decapsulation) {
  test(`ACVP decapsulation tcId ${vector.tcId} (${vector.reason})`, () => {
    assert.equal(toHex(ml_kem768.decapsulate(fromHex(vector.c), fromHex(vector.dk))), vector.k);
  });
}

for (const vector of acvp.encapsulationKeyCheck) {
  test(`ACVP encapsulation key check tcId ${vector.tcId}: ${vector.testPassed ? 'valid' : 'invalid'}`, () => {
    const ek = fromHex(vector.ek);
    assert.equal(isValidKemPublicKey(ek), vector.testPassed);
    if (!vector.testPassed) assert.throws(() => encapsulate(ek), /not a valid ML-KEM-768 encapsulation key/);
  });
}

test('encapsulate and decapsulate agree, and leave their inputs untouched', () => {
  const seed = generateKemSeed();
  const seedCopy = seed.slice();
  const publicKey = kemPublicKey(seed);
  const publicKeyCopy = publicKey.slice();
  const { ciphertext, sharedSecret } = encapsulate(publicKey);
  const ciphertextCopy = ciphertext.slice();
  assert.equal(ciphertext.length, KEM_CIPHERTEXT_BYTES);
  assert.deepEqual(decapsulate(ciphertext, seed), sharedSecret);
  assert.deepEqual(seed, seedCopy);
  assert.deepEqual(publicKey, publicKeyCopy);
  assert.deepEqual(ciphertext, ciphertextCopy);
  assert.deepEqual(kemPublicKey(seed), publicKey);
});

test('a corrupted ciphertext decapsulates to a different secret without throwing (implicit rejection)', () => {
  const seed = generateKemSeed();
  const { ciphertext, sharedSecret } = encapsulate(kemPublicKey(seed));
  ciphertext[100] ^= 1;
  assert.notDeepEqual(decapsulate(ciphertext, seed), sharedSecret);
});

test('wrong lengths are refused', () => {
  assert.throws(() => kemPublicKey(new Uint8Array(32)), /seed must be 64 bytes/);
  assert.equal(isValidKemPublicKey(new Uint8Array(KEM_PUBLIC_KEY_BYTES - 1)), false);
  assert.equal(isValidKemPublicKey('not bytes'), false);
  assert.throws(() => decapsulate(new Uint8Array(10), generateKemSeed()), /ciphertext must be 1088 bytes/);
});
