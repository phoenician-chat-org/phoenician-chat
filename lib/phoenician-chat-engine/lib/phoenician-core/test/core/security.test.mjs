import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FAST_KDF, createSecurityConfig, rotateSecurityConfig } from '../helpers/fast-kdf.mjs';
import { countingStretch } from '../helpers/count-stretch.mjs';
import { decideUnlock, deriveUnlockVaultKey } from '../../js/core/security.js';
import { hashPin } from '../../js/lib/pin.js';
import { deriveVaultKey, encryptVault, decryptVault } from '../../js/lib/crypto.js';
import { stretchSecret, vaultKeyFromCredential } from '../../js/lib/kdf.js';
import { fromHex } from '../../js/lib/bytes.js';

test('createSecurityConfig(normal, duress) hashes both real credentials', async () => {
  const { security } = await createSecurityConfig('normal-pass', 'duress-pass');
  assert.equal(await hashPin('normal-pass', security.salt, security.kdf), security.normalHash);
  assert.equal(await hashPin('duress-pass', security.salt, security.kdf), security.duressHash);
});

test('createSecurityConfig(normal, null) fills duressHash with a hash that neither the normal credential nor an empty one gives', async () => {
  const { security } = await createSecurityConfig('normal-pass', null);
  assert.equal(typeof security.duressHash, 'string');
  assert.equal(security.duressHash.length, 64); // 256-bit hash, hex-encoded
  assert.notEqual(security.duressHash, security.normalHash);
  assert.notEqual(await hashPin('', security.salt, security.kdf), security.duressHash);
});

test('createSecurityConfig(normal) without a duress credential fills duressHash too', async () => {
  const { security } = await createSecurityConfig('normal-pass');
  assert.equal(typeof security.duressHash, 'string');
  assert.equal(security.duressHash.length, 64);
});

test('decideUnlock rejects a wrong credential', async () => {
  const { security } = await createSecurityConfig('normal-pass', 'duress-pass');
  const result = await decideUnlock({ security, pin: 'wrong-pass' });
  assert.equal(result.outcome, 'reject');
});

test('decideUnlock resolves the normal credential to outcome "normal"', async () => {
  const { security } = await createSecurityConfig('normal-pass', 'duress-pass');
  const result = await decideUnlock({ security, pin: 'normal-pass' });
  assert.equal(result.outcome, 'normal');
  assert.ok(result.vaultKey);
});

test('decideUnlock resolves the duress credential to outcome "duress" when duress was set', async () => {
  const { security } = await createSecurityConfig('normal-pass', 'duress-pass');
  const result = await decideUnlock({ security, pin: 'duress-pass' });
  assert.equal(result.outcome, 'duress');
  assert.ok(result.vaultKey);
});

test('decideUnlock never returns "duress" for a profile created with duressPin: null, for any pin tried', async () => {
  const { security } = await createSecurityConfig('normal-pass', null);

  const candidates = ['', 'normal-pass', 'duress-pass', 'null', 'undefined', '0'.repeat(32), 'a'.repeat(64)];
  for (const pin of candidates) {
    const result = await decideUnlock({ security, pin });
    assert.notEqual(result.outcome, 'duress', `pin ${JSON.stringify(pin)} unexpectedly triggered duress`);
  }

  // The normal credential still works.
  const normalResult = await decideUnlock({ security, pin: 'normal-pass' });
  assert.equal(normalResult.outcome, 'normal');
});

test('rotateSecurityConfig(duressPin: undefined) keeps salt and duressHash and rotates vaultSalt', async () => {
  const { security: current } = await createSecurityConfig('1234', '9999');
  const { security } = await rotateSecurityConfig(current, '4321', undefined);
  assert.equal(security.salt, current.salt);
  assert.equal(security.duressHash, current.duressHash);
  assert.notEqual(security.vaultSalt, current.vaultSalt);
  assert.equal(security.normalHash, await hashPin('4321', current.salt, current.kdf));
});

test('rotateSecurityConfig refuses a normal PIN equal to the kept duress PIN with code DURESS_COLLISION', async () => {
  const { security: current } = await createSecurityConfig('1234', '9999');
  await assert.rejects(rotateSecurityConfig(current, '9999', undefined), { code: 'DURESS_COLLISION' });
});

test('rotateSecurityConfig with a new duress PIN builds a fresh record that decides it as duress', async () => {
  const { security: current } = await createSecurityConfig('1234', null);
  const { security } = await rotateSecurityConfig(current, '1234', '5555');
  assert.notEqual(security.salt, current.salt);
  assert.equal((await decideUnlock({ security, pin: '5555' })).outcome, 'duress');
  assert.equal((await decideUnlock({ security, pin: '1234' })).outcome, 'normal');
});

const pbkdf2Fixture = JSON.parse(readFileSync(new URL('../fixtures/security-record-pbkdf2.json', import.meta.url), 'utf8'));

test('a 0.2.0 record without kdf decides normal, duress and reject, and mints no vault salt', async () => {
  const { security } = pbkdf2Fixture.doc;
  const normal = await decideUnlock({ security, pin: pbkdf2Fixture.normalPin });
  assert.equal(normal.outcome, 'normal');
  assert.equal(normal.newVaultSalt, null);
  const sealed = await encryptVault(await deriveVaultKey(pbkdf2Fixture.normalPin, security.vaultSalt), 'text');
  assert.equal(await decryptVault(normal.vaultKey, sealed), 'text');

  assert.equal((await decideUnlock({ security, pin: pbkdf2Fixture.duressPin })).outcome, 'duress');
  assert.equal((await decideUnlock({ security, pin: '0000' })).outcome, 'reject');
});

test('createSecurityConfig and a full rotation write the kdf for new records', async () => {
  const { security } = await createSecurityConfig('482193', '739055');
  assert.deepEqual(security.kdf, FAST_KDF);
  const { security: rotated } = await rotateSecurityConfig(pbkdf2Fixture.doc.security, '482193', '739055');
  assert.deepEqual(rotated.kdf, FAST_KDF);
  assert.equal((await decideUnlock({ security: rotated, pin: '482193' })).outcome, 'normal');
  assert.equal((await decideUnlock({ security: rotated, pin: '739055' })).outcome, 'duress');
});

test('a normal-only change of a 0.2.0 record re-derives the kept duressHash under the kdf it writes', async () => {
  const current = pbkdf2Fixture.doc.security;
  const { security, vaultKey } = await rotateSecurityConfig(current, '482193', undefined);

  assert.deepEqual(security.kdf, FAST_KDF);
  assert.equal(security.salt, current.salt);
  assert.notEqual(security.duressHash, current.duressHash);
  assert.equal(security.duressHash, await hashPin(pbkdf2Fixture.duressPin, security.salt, security.kdf));
  assert.equal(security.normalHash, await hashPin('482193', security.salt, security.kdf));

  const normal = await decideUnlock({ security, pin: '482193' });
  assert.equal(normal.outcome, 'normal');
  assert.equal(await decryptVault(normal.vaultKey, await encryptVault(vaultKey, 'text')), 'text');
  assert.equal((await decideUnlock({ security, pin: pbkdf2Fixture.duressPin })).outcome, 'duress');
  assert.equal((await decideUnlock({ security, pin: pbkdf2Fixture.normalPin })).outcome, 'reject');
});

test('a normal-only change of a 0.2.0 record still refuses the kept duress credential as the new normal one', async () => {
  await assert.rejects(
    rotateSecurityConfig(pbkdf2Fixture.doc.security, pbkdf2Fixture.duressPin, undefined),
    { code: 'DURESS_COLLISION' },
  );
});

test('a normal-only change of a record with a kdf keeps that kdf and the duressHash', async () => {
  const kdf = { ...FAST_KDF, t: 2 };
  const { security: current } = await createSecurityConfig('482193', '739055', { kdf });
  const { security } = await rotateSecurityConfig(current, '111222', undefined);
  assert.deepEqual(security.kdf, kdf);
  assert.equal(security.duressHash, current.duressHash);
  assert.equal((await decideUnlock({ security, pin: '739055' })).outcome, 'duress');
  assert.equal((await decideUnlock({ security, pin: '111222' })).outcome, 'normal');
});

test('deriveUnlockVaultKey alone gives the key decideUnlock gives, in both record forms', async () => {
  const { security: withKdf } = await createSecurityConfig('482193', '739055');
  for (const [security, pin] of [[withKdf, '482193'], [withKdf, '739055'], [pbkdf2Fixture.doc.security, pbkdf2Fixture.normalPin]]) {
    const decided = await decideUnlock({ security, pin });
    const { vaultKey, newVaultSalt } = await deriveUnlockVaultKey(pin, security);
    assert.equal(newVaultSalt, null);
    assert.equal(await decryptVault(vaultKey, await encryptVault(decided.vaultKey, 'text')), 'text');
  }
});

test('decideUnlock runs one PBKDF2 and one Argon2id derivation for a record with a kdf, and two PBKDF2 ones for a record without', async () => {
  const { security: withKdf } = await createSecurityConfig('482193', '739055');
  const cases = [
    { security: withKdf, pins: ['482193', '739055', '000000'], expected: { pbkdf2: 1, argon2id: 1 } },
    { security: pbkdf2Fixture.doc.security, pins: [pbkdf2Fixture.normalPin, pbkdf2Fixture.duressPin, '0000'], expected: { pbkdf2: 2, argon2id: 0 } },
  ];
  for (const { security, pins, expected } of cases) {
    const outcomes = [];
    for (const pin of pins) {
      const { counts, stretch } = countingStretch();
      outcomes.push((await decideUnlock({ security, pin, stretch })).outcome);
      assert.deepEqual(counts, expected);
    }
    assert.deepEqual(outcomes, ['normal', 'duress', 'reject']);
  }
});

test('a record with an unsupported kdf is refused, not treated as a wrong credential', async () => {
  const { security } = await createSecurityConfig('482193', '739055');
  await assert.rejects(decideUnlock({ security: { ...security, kdf: { ...security.kdf, alg: 'scrypt' } }, pin: '482193' }), { code: 'KDF_UNSUPPORTED' });
});

test('a change that keeps the normal credential of a 0.2.0 record leaves it in the PBKDF2 form, so its old stored hash opens nothing new', async () => {
  const current = pbkdf2Fixture.doc.security;
  const { security, vaultKey } = await rotateSecurityConfig(current, pbkdf2Fixture.normalPin, undefined);

  assert.deepEqual(Object.keys(security).sort(), ['duressHash', 'normalHash', 'salt', 'vaultSalt']);
  assert.equal(security.salt, current.salt);
  assert.equal(security.normalHash, current.normalHash);
  assert.equal(security.duressHash, current.duressHash);
  assert.notEqual(security.vaultSalt, current.vaultSalt);

  const sealed = await encryptVault(vaultKey, 'text');
  const normal = await decideUnlock({ security, pin: pbkdf2Fixture.normalPin });
  assert.equal(normal.outcome, 'normal');
  assert.equal(await decryptVault(normal.vaultKey, sealed), 'text');
  assert.equal((await decideUnlock({ security, pin: pbkdf2Fixture.duressPin })).outcome, 'duress');

  const secret = await stretchSecret(fromHex(current.normalHash), fromHex(security.salt), FAST_KDF);
  await assert.rejects(decryptVault(await vaultKeyFromCredential({ secret }, security.vaultSalt), sealed));
});

test('after a normal-only change of a 0.2.0 record to a new credential, the old stored normalHash does not give the new vault key', async () => {
  const current = pbkdf2Fixture.doc.security;
  const { security, vaultKey } = await rotateSecurityConfig(current, '482193', undefined);
  const sealed = await encryptVault(vaultKey, 'text');
  const secret = await stretchSecret(fromHex(current.normalHash), fromHex(security.salt), security.kdf);
  await assert.rejects(decryptVault(await vaultKeyFromCredential({ secret }, security.vaultSalt), sealed));
});
