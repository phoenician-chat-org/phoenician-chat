import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { toHex, utf8Bytes } from '../../js/lib/bytes.js';
import {
  DEFAULT_KDF, KDF_FLOOR, KDF_LIMITS, checkedKdf, deriveCredential, isSupportedKdf, kdfForNewRecords, setKdfForNewRecords,
  stretchSecret, upgradeStoredHash, vaultKeyFromCredential, vaultKeyFromPin,
} from '../../js/lib/kdf.js';
import { deriveVaultKey, encryptVault, decryptVault } from '../../js/lib/crypto.js';
import { createSecurityConfig, decideUnlock } from '../../js/core/security.js';

const fixture = JSON.parse(readFileSync(new URL('../fixtures/security-record-pbkdf2.json', import.meta.url), 'utf8'));
const SMALL_KDF = { ...DEFAULT_KDF, m: 8, t: 1 };

const ARGON2ID_REFERENCE_VECTORS = [
  { t: 2, m: 65536, p: 1, password: 'password', salt: 'somesalt', tag: '09316115d5cf24ed5a15a31a3ba326e5cf32edc24702987c02b6566f61913cf7' },
  { t: 2, m: 256, p: 1, password: 'password', salt: 'somesalt', tag: '9dfeb910e80bad0311fee20f9c0e2b12c17987b4cac90c2ef54d5b3021c68bfe' },
  { t: 2, m: 256, p: 2, password: 'password', salt: 'somesalt', tag: '6d093c501fd5999645e0ea3bf620d7b8be7fd2db59c20d9fff9539da2bf57037' },
  { t: 1, m: 65536, p: 1, password: 'password', salt: 'somesalt', tag: 'f6a5adc1ba723dddef9b5ac1d464e180fcd9dffc9d1cbf76cca2fed795d9ca98' },
  { t: 4, m: 65536, p: 1, password: 'password', salt: 'somesalt', tag: '9025d48e68ef7395cca9079da4c4ec3affb3c8911fe4f86d1a2520856f63172c' },
  { t: 2, m: 65536, p: 1, password: 'differentpassword', salt: 'somesalt', tag: '0b84d652cf6b0c4beaef0dfe278ba6a80df6696281d7e0d2891b817d8c458fde' },
  { t: 2, m: 65536, p: 1, password: 'password', salt: 'diffsalt', tag: 'bdf32b05ccc42eb15d58fd19b1f856b113da1e9a5874fdcc544308565aa8141c' },
];

for (const { t, m, p, password, salt, tag } of ARGON2ID_REFERENCE_VECTORS) {
  test(`Argon2id v19 reference vector: t=${t} m=${m} p=${p} ${password}/${salt}`, async () => {
    const out = await stretchSecret(utf8Bytes(password), utf8Bytes(salt), { alg: 'argon2id', v: 19, m, t, p });
    assert.equal(toHex(out), tag);
  });
}

test('the default for new records is Argon2id v19 at 64 MiB, 3 passes, 1 lane', () => {
  assert.deepEqual({ ...DEFAULT_KDF }, { alg: 'argon2id', v: 19, m: 65536, t: 3, p: 1 });
  assert.deepEqual(kdfForNewRecords(), DEFAULT_KDF);
});

test('a record made with the defaults stores them and opens normal, duress and reject', async () => {
  const { security, vaultKey } = await createSecurityConfig('482193', '739055');
  assert.deepEqual(security.kdf, { alg: 'argon2id', v: 19, m: 65536, t: 3, p: 1 });

  const normal = await decideUnlock({ security, pin: '482193' });
  assert.equal(normal.outcome, 'normal');
  assert.equal(await decryptVault(normal.vaultKey, await encryptVault(vaultKey, 'sealed at create')), 'sealed at create');
  assert.equal((await decideUnlock({ security, pin: '739055' })).outcome, 'duress');
  assert.equal((await decideUnlock({ security, pin: '000000' })).outcome, 'reject');
});

test('setKdfForNewRecords changes what new records store, down to 19 MiB and 2 passes and no lower', async () => {
  const floor = { ...DEFAULT_KDF, ...KDF_FLOOR };
  assert.deepEqual(floor, { alg: 'argon2id', v: 19, m: 19456, t: 2, p: 1 });
  try {
    setKdfForNewRecords(floor);
    const { security } = await createSecurityConfig('482193');
    assert.deepEqual(security.kdf, floor);
    assert.throws(() => setKdfForNewRecords({ ...DEFAULT_KDF, alg: 'scrypt' }), { code: 'KDF_UNSUPPORTED' });
    assert.throws(() => setKdfForNewRecords(SMALL_KDF), { code: 'KDF_BELOW_FLOOR' });
    assert.throws(() => setKdfForNewRecords({ ...floor, m: floor.m - 1 }), { code: 'KDF_BELOW_FLOOR' });
    assert.throws(() => setKdfForNewRecords({ ...floor, t: 1 }), { code: 'KDF_BELOW_FLOOR' });
    assert.deepEqual(kdfForNewRecords(), floor);
  } finally {
    setKdfForNewRecords(DEFAULT_KDF);
  }
});

test('unsupported kdf fields are refused before any derivation', async () => {
  const unsupported = [
    { ...DEFAULT_KDF, alg: 'argon2i' },
    { ...DEFAULT_KDF, v: 16 },
    { ...DEFAULT_KDF, m: KDF_LIMITS.m + 1 },
    { ...DEFAULT_KDF, t: KDF_LIMITS.t + 1 },
    { ...DEFAULT_KDF, p: KDF_LIMITS.p + 1 },
    { ...DEFAULT_KDF, m: 15, p: 2 },
    { ...DEFAULT_KDF, m: 64.5 },
    { ...DEFAULT_KDF, t: 0 },
    { ...DEFAULT_KDF, p: '1' },
    { alg: 'argon2id', v: 19 },
    'argon2id',
  ];
  for (const kdf of unsupported) {
    assert.equal(isSupportedKdf(kdf), false);
    assert.throws(() => checkedKdf(kdf), { code: 'KDF_UNSUPPORTED' });
    await assert.rejects(stretchSecret(utf8Bytes('482193'), new Uint8Array(16), kdf), { code: 'KDF_UNSUPPORTED' });
    await assert.rejects(createSecurityConfig('482193', null, { kdf }), { code: 'KDF_UNSUPPORTED' });
  }
  assert.equal(isSupportedKdf(DEFAULT_KDF), true);
  assert.deepEqual(checkedKdf({ ...SMALL_KDF, extra: 1 }), SMALL_KDF);
});

test('a record without kdf derives the PBKDF2 hashes a 0.2.0 profile stored', async () => {
  const { salt, normalHash, duressHash } = fixture.doc.security;
  assert.deepEqual(await deriveCredential(fixture.normalPin, salt), { hash: normalHash, secret: null });
  assert.equal((await deriveCredential(utf8Bytes(fixture.duressPin), salt)).hash, duressHash);
});

test('a stored PBKDF2 hash upgrades to the hash its credential derives under the kdf', async () => {
  const { salt, duressHash } = fixture.doc.security;
  const upgraded = await upgradeStoredHash(duressHash, salt, SMALL_KDF);
  assert.equal(upgraded, (await deriveCredential(fixture.duressPin, salt, SMALL_KDF)).hash);
  assert.notEqual(upgraded, duressHash);
  assert.notEqual(upgraded, (await deriveCredential(fixture.normalPin, salt, SMALL_KDF)).hash);
  assert.notEqual(upgraded, await upgradeStoredHash(duressHash, salt, { ...SMALL_KDF, t: 2 }));
});

test('one credential gives a verifier and a vault key bound to the vault salt', async () => {
  const { salt, vaultSalt } = fixture.doc.security;
  const credential = await deriveCredential('482193', salt, SMALL_KDF);
  assert.equal(credential.hash.length, 64);
  assert.notEqual(credential.hash, toHex(credential.secret));

  const sealed = await encryptVault(await vaultKeyFromCredential(credential, vaultSalt), 'text');
  assert.equal(await decryptVault(await vaultKeyFromCredential(credential, vaultSalt), sealed), 'text');
  await assert.rejects(decryptVault(await vaultKeyFromCredential(credential, salt), sealed));
  const other = await deriveCredential('482194', salt, SMALL_KDF);
  await assert.rejects(decryptVault(await vaultKeyFromCredential(other, vaultSalt), sealed));
});

test('the PBKDF2 vault key is the one deriveVaultKey makes', async () => {
  const { vaultSalt } = fixture.doc.security;
  const sealed = await encryptVault(await deriveVaultKey(fixture.normalPin, vaultSalt), 'text');
  assert.equal(await decryptVault(await vaultKeyFromPin(utf8Bytes(fixture.normalPin), vaultSalt), sealed), 'text');
});
