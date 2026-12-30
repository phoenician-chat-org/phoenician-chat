import test from 'node:test';
import assert from 'node:assert/strict';
import { parseIdleLockMinutes, IDLE_LOCK_USAGE } from '../../src/flags/idleLock.js';

test('--idle-lock accepts minutes, and a literal 0 turns auto-lock off', () => {
  assert.equal(parseIdleLockMinutes('10'), 10);
  assert.equal(parseIdleLockMinutes(' 5 '), 5);
  assert.equal(parseIdleLockMinutes('1.5'), 1.5);
  assert.equal(parseIdleLockMinutes('0'), 0);
});

test('--idle-lock never turns auto-lock off for an empty, non-numeric or negative value', () => {
  for (const value of ['', '   ', 'abc', '-5', '1e3', 'Infinity', 'NaN', '0x10', true, undefined]) {
    assert.throws(() => parseIdleLockMinutes(value), { message: IDLE_LOCK_USAGE }, String(value));
  }
});
