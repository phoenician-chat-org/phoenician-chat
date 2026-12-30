import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  generateKemSeed, kemPublicKey, isValidKemPublicKey, encapsulate,
  kem1024PublicKey, isValidKem1024PublicKey, kem1024Encapsulate, kem1024Decapsulate,
  KEM_SEED_BYTES, KEM_SHARED_SECRET_BYTES, KEM_1024_PUBLIC_KEY_BYTES, KEM_1024_CIPHERTEXT_BYTES,
} from '../../js/lib/kem.js';
import { ml_kem1024 } from '../../js/lib/vendor/mlkem.js';
import { fromHex, toHex, concatBytes } from '../../js/lib/bytes.js';

const acvp = JSON.parse(readFileSync(new URL('../fixtures/acvp-ml-kem-1024.json', import.meta.url)));
const sha256Hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

test('sizes are those of ML-KEM-1024, with the same seed and secret sizes as ML-KEM-768', () => {
  assert.equal(KEM_1024_PUBLIC_KEY_BYTES, 1568);
  assert.equal(KEM_1024_CIPHERTEXT_BYTES, 1568);
  assert.equal(KEM_SEED_BYTES, 64);
  assert.equal(KEM_SHARED_SECRET_BYTES, 32);
});

for (const vector of acvp.keyGen) {
  test(`ACVP ML-KEM-1024 keyGen tcId ${vector.tcId}: the seed d | z gives the expected encapsulation and decapsulation keys`, () => {
    const seed = concatBytes(fromHex(vector.d), fromHex(vector.z));
    assert.equal(sha256Hex(kem1024PublicKey(seed)), vector.ekSha256);
    assert.equal(sha256Hex(ml_kem1024.keygen(seed.slice()).secretKey), vector.dkSha256);
  });
}

for (const vector of acvp.encapsulation) {
  test(`ACVP ML-KEM-1024 encapsulation tcId ${vector.tcId}`, () => {
    const { cipherText, sharedSecret } = ml_kem1024.encapsulate(fromHex(vector.ek), fromHex(vector.m));
    assert.equal(sha256Hex(cipherText), vector.cSha256);
    assert.equal(toHex(sharedSecret), vector.k);
  });
}

test('the ACVP ML-KEM-1024 decapsulation set carries modified ciphertexts with their implicit-rejection secrets', () => {
  const reasons = acvp.decapsulation.map((vector) => vector.reason);
  assert.ok(reasons.filter((reason) => reason === 'modified ciphertext').length >= 3);
  assert.ok(reasons.includes('valid decapsulation'));
});

for (const vector of acvp.decapsulation) {
  test(`ACVP ML-KEM-1024 decapsulation tcId ${vector.tcId} (${vector.reason})`, () => {
    assert.equal(toHex(ml_kem1024.decapsulate(fromHex(vector.c), fromHex(vector.dk))), vector.k);
  });
}

for (const vector of acvp.encapsulationKeyCheck) {
  test(`ACVP ML-KEM-1024 encapsulation key check tcId ${vector.tcId}: ${vector.testPassed ? 'valid' : 'invalid'}`, () => {
    const ek = fromHex(vector.ek);
    assert.equal(isValidKem1024PublicKey(ek), vector.testPassed);
    if (vector.testPassed) assert.equal(kem1024Encapsulate(ek).ciphertext.length, KEM_1024_CIPHERTEXT_BYTES);
    else assert.throws(() => kem1024Encapsulate(ek), /ML-KEM-1024/);
  });
}

test('kem1024Encapsulate and kem1024Decapsulate agree, and leave their inputs untouched', () => {
  const seed = generateKemSeed();
  const seedCopy = seed.slice();
  const publicKey = kem1024PublicKey(seed);
  const publicKeyCopy = publicKey.slice();
  assert.equal(publicKey.length, KEM_1024_PUBLIC_KEY_BYTES);
  const { ciphertext, sharedSecret } = kem1024Encapsulate(publicKey);
  const ciphertextCopy = ciphertext.slice();
  assert.equal(ciphertext.length, KEM_1024_CIPHERTEXT_BYTES);
  assert.equal(sharedSecret.length, KEM_SHARED_SECRET_BYTES);
  assert.deepEqual(kem1024Decapsulate(ciphertext, seed), sharedSecret);
  assert.deepEqual(seed, seedCopy);
  assert.deepEqual(publicKey, publicKeyCopy);
  assert.deepEqual(ciphertext, ciphertextCopy);
  assert.deepEqual(kem1024PublicKey(seed), publicKey);
});

test('kem1024Decapsulate gives the same secret as the vendored decapsulation from the seed\'s key pair', () => {
  const seed = generateKemSeed();
  const { ciphertext } = kem1024Encapsulate(kem1024PublicKey(seed));
  ciphertext[7] ^= 0x20;
  assert.deepEqual(kem1024Decapsulate(ciphertext, seed), ml_kem1024.decapsulate(ciphertext, ml_kem1024.keygen(seed.slice()).secretKey));
});

test('a corrupted ML-KEM-1024 ciphertext decapsulates to a different secret without throwing (implicit rejection)', () => {
  const seed = generateKemSeed();
  const { ciphertext, sharedSecret } = kem1024Encapsulate(kem1024PublicKey(seed));
  ciphertext[100] ^= 1;
  assert.notDeepEqual(kem1024Decapsulate(ciphertext, seed), sharedSecret);
});

test('one seed gives different ML-KEM-768 and ML-KEM-1024 keys, and neither size passes the other\'s check', () => {
  const seed = generateKemSeed();
  const key768 = kemPublicKey(seed);
  const key1024 = kem1024PublicKey(seed);
  assert.equal(isValidKemPublicKey(key1024), false);
  assert.equal(isValidKem1024PublicKey(key768), false);
  assert.throws(() => encapsulate(key1024));
  assert.throws(() => kem1024Encapsulate(key768), /ML-KEM-1024/);
});

test('wrong ML-KEM-1024 lengths are refused', () => {
  assert.throws(() => kem1024PublicKey(new Uint8Array(32)), /seed must be 64 bytes/);
  assert.equal(isValidKem1024PublicKey(new Uint8Array(KEM_1024_PUBLIC_KEY_BYTES - 1)), false);
  assert.equal(isValidKem1024PublicKey('not bytes'), false);
  assert.throws(() => kem1024Decapsulate(new Uint8Array(1088), generateKemSeed()), /ciphertext must be 1568 bytes/);
  assert.throws(() => kem1024Decapsulate(new Uint8Array(KEM_1024_CIPHERTEXT_BYTES), new Uint8Array(32)), /seed must be 64 bytes/);
});
