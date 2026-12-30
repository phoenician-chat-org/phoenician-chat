import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { blake2b512, BLAKE2B_512_BYTES } from '../../js/lib/blake2b.js';
import { fromHex, toHex, utf8Bytes } from '../../js/lib/bytes.js';

const RFC_7693_APPENDIX_A_ABC =
  'ba80a53f981c4d0d6a2797b69f12f6e94c212f14685ac4b74b12bb6fdbffa2d1'
  + '7d87c5392aab792dc252d5de4533cc9518d38aa8dbf1925ab92386edd4009923';

const nativeBlake2b512 = (bytes) => new Uint8Array(createHash('blake2b512').update(bytes).digest());

function patternedBytes(length) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 131 + 7) & 0xff;
  return bytes;
}

test('BLAKE2b-512 of "abc" is the RFC 7693 Appendix A digest', () => {
  assert.deepEqual(blake2b512(utf8Bytes('abc')), fromHex(RFC_7693_APPENDIX_A_ABC));
});

test('the digest is a plain 64-byte Uint8Array', () => {
  const digest = blake2b512(new Uint8Array(0));
  assert.equal(BLAKE2B_512_BYTES, 64);
  assert.equal(Object.getPrototypeOf(digest), Uint8Array.prototype);
  assert.equal(digest.length, 64);
});

for (const length of [0, 1, 127, 128, 129, 10_000]) {
  test(`equals node:crypto blake2b512 on ${length} bytes`, () => {
    const input = patternedBytes(length);
    assert.equal(toHex(blake2b512(input)), toHex(nativeBlake2b512(input)));
  });
}

test('a Buffer hashes like the same bytes in a Uint8Array', () => {
  const input = patternedBytes(300);
  assert.deepEqual(blake2b512(Buffer.from(input)), blake2b512(input));
});

test('the input is left unchanged', () => {
  const input = patternedBytes(200);
  blake2b512(input);
  assert.deepEqual(input, patternedBytes(200));
});

test('anything but bytes is refused', () => {
  for (const input of ['abc', null, undefined, [1, 2, 3], new ArrayBuffer(4)]) {
    assert.throws(() => blake2b512(input), TypeError);
  }
});
