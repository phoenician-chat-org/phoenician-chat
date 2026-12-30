import test from 'node:test';
import assert from 'node:assert/strict';
import { expiryText } from '../../src/text/expiry.js';

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const NOW = Date.UTC(2027, 0, 1);

test('expiryText: nothing for no expiry, minutes under an hour, hours under two days, days after, and expired once past', () => {
  assert.equal(expiryText(null, NOW), '');
  assert.equal(expiryText(undefined, NOW), '');
  assert.equal(expiryText(NOW + 1, NOW), 'expires in 1 min');
  assert.equal(expiryText(NOW + 59 * MINUTE, NOW), 'expires in 59 min');
  assert.equal(expiryText(NOW + HOUR - 1, NOW), 'expires in 60 min');
  assert.equal(expiryText(NOW + HOUR, NOW), 'expires in 1 h');
  assert.equal(expiryText(NOW + 23 * HOUR + 59 * MINUTE, NOW), 'expires in 23 h');
  assert.equal(expiryText(NOW + 2 * DAY - 1, NOW), 'expires in 47 h');
  assert.equal(expiryText(NOW + 2 * DAY, NOW), 'expires in 2 d');
  assert.equal(expiryText(NOW + 7 * DAY, NOW), 'expires in 7 d');
  assert.equal(expiryText(NOW, NOW), 'expired');
  assert.equal(expiryText(NOW - DAY, NOW), 'expired');
  assert.equal(expiryText(NaN, NOW), 'expired');
});
