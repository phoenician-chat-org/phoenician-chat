import { test } from 'node:test';
import assert from 'node:assert/strict';
import { validateBackupPassphrase } from '../../js/core/policy.js';
import { MIN_BACKUP_PASSPHRASE_LENGTH } from '../../js/lib/crypto.js';

const long = 'x'.repeat(MIN_BACKUP_PASSPHRASE_LENGTH);

test('a passphrase shorter than the minimum is refused as TOO_SHORT, even when it matches its confirmation', () => {
  const short = long.slice(1);
  const result = validateBackupPassphrase({ pass: short, confirm: short });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TOO_SHORT');
  assert.match(result.message, new RegExp(String(MIN_BACKUP_PASSPHRASE_LENGTH)));
});

test('an empty passphrase is TOO_SHORT before it is compared with the confirmation', () => {
  assert.equal(validateBackupPassphrase({ pass: '', confirm: 'something else' }).code, 'TOO_SHORT');
});

test('a long enough passphrase that differs from its confirmation is refused as MISMATCH', () => {
  const result = validateBackupPassphrase({ pass: long, confirm: `${long}!` });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MISMATCH');
});

test('a passphrase of exactly the minimum length that matches its confirmation is accepted', () => {
  assert.deepEqual(validateBackupPassphrase({ pass: long, confirm: long }), { ok: true });
});

test('the confirmation comparison is exact: case and trailing space count', () => {
  assert.equal(validateBackupPassphrase({ pass: 'Abcdefgh', confirm: 'abcdefgh' }).code, 'MISMATCH');
  assert.equal(validateBackupPassphrase({ pass: 'abcdefgh', confirm: 'abcdefgh ' }).code, 'MISMATCH');
});
