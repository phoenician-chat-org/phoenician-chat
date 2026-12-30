import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MIN_PIN_LENGTH, generateSalt, hashPin } from '../../js/lib/pin.js';

test('MIN_PIN_LENGTH is 4', () => {
  assert.equal(MIN_PIN_LENGTH, 4);
});

test('generateSalt returns a 16-byte hex string', () => {
  const salt = generateSalt();
  assert.match(salt, /^[0-9a-f]{32}$/);
});

test('generateSalt returns a different value each call', () => {
  assert.notEqual(generateSalt(), generateSalt());
});

test('hashPin returns a 256-bit hex digest', async () => {
  const hash = await hashPin('1234', generateSalt());
  assert.match(hash, /^[0-9a-f]{64}$/);
});

test('hashPin is deterministic for the same PIN and salt', async () => {
  const salt = generateSalt();
  const a = await hashPin('1234', salt);
  const b = await hashPin('1234', salt);
  assert.equal(a, b);
});

test('hashPin differs for different PINs with the same salt', async () => {
  const salt = generateSalt();
  const normal = await hashPin('1234', salt);
  const duress = await hashPin('9999', salt);
  assert.notEqual(normal, duress);
});

test('hashPin differs for the same PIN with different salts', async () => {
  const a = await hashPin('1234', generateSalt());
  const b = await hashPin('1234', generateSalt());
  assert.notEqual(a, b);
});
