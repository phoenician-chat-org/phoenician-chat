import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  toBase64, fromBase64, toBase64Url, fromBase64Url, toBase45, fromBase45, equalBytes, utf8Bytes, utf8Text,
} from '../../js/lib/bytes.js';

test('base64 matches Node over lengths that cross the chunk size, and round trips', () => {
  for (const length of [0, 1, 2, 3, 0x8000 - 1, 0x8000, 0x8000 + 1, 200_001]) {
    const bytes = Uint8Array.from({ length }, (_, i) => (i * 131 + 7) & 0xff);
    const text = toBase64(bytes);
    assert.equal(text, Buffer.from(bytes).toString('base64'));
    assert.deepEqual(fromBase64(text), bytes);
  }
});

test('base64 takes a plain array of byte values, a subarray view and every byte value', () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  assert.equal(toBase64([...all]), toBase64(all));
  const view = new Uint8Array(new Uint8Array([9, 1, 2, 3, 9]).buffer, 1, 3);
  assert.equal(toBase64(view), 'AQID');
  assert.deepEqual(fromBase64(toBase64(all)), all);
});

test('base45 matches the RFC 9285 examples', () => {
  for (const [text, encoded] of [['AB', 'BB8'], ['Hello!!', '%69 VD92EX0'], ['base-45', 'UJCLQE7W581'], ['ietf!', 'QED8WEX0']]) {
    assert.equal(toBase45(utf8Bytes(text)), encoded);
    assert.equal(utf8Text(fromBase45(encoded)), text);
  }
});

test('base45 round trips every byte value and odd lengths', () => {
  const all = Uint8Array.from({ length: 256 }, (_, i) => i);
  assert.deepEqual(fromBase45(toBase45(all)), all);
  assert.deepEqual(fromBase45(toBase45(all.slice(0, 255))), all.slice(0, 255));
  assert.deepEqual(fromBase45(''), new Uint8Array(0));
});

test('base45 refuses characters outside its alphabet, impossible lengths and overflowing triples', () => {
  assert.throws(() => fromBase45('abc'), /base45/);
  assert.throws(() => fromBase45('BB8B'), /base45/);
  assert.throws(() => fromBase45(':::'), /base45/);
  assert.throws(() => fromBase45('::'), /base45/);
});

test('base64url is unpadded and round trips', () => {
  const bytes = Uint8Array.from([0xfb, 0xff, 0xbf, 0x01]);
  assert.equal(toBase64Url(bytes), '-_-_AQ');
  assert.deepEqual(fromBase64Url('-_-_AQ'), bytes);
  assert.throws(() => fromBase64Url('a+b/'), /base64url/);
  assert.throws(() => fromBase64Url('abcde'), /base64url/);
  assert.throws(() => fromBase64Url(42), /base64url/);
});

test('equalBytes compares length and content', () => {
  assert.equal(equalBytes(new Uint8Array([1, 2]), new Uint8Array([1, 2])), true);
  assert.equal(equalBytes(new Uint8Array([1, 2]), new Uint8Array([1, 3])), false);
  assert.equal(equalBytes(new Uint8Array([1]), new Uint8Array([1, 0])), false);
});
