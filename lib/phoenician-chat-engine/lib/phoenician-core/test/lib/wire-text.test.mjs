import { test } from 'node:test';
import assert from 'node:assert/strict';
import { COMPACT64, COMPACT15, CHUNK_MARK, COMPACT15_RANGES } from '../../js/lib/wire-text.js';
import { MAX_WIRE_BYTES } from '../../js/lib/envelope.js';
import { MAX_MESSAGE_GLYPHS } from '../../js/lib/parts.js';
import { glyphCountForBytes } from '../../js/lib/phoenician.js';
import { fromHex } from '../../js/lib/bytes.js';

const CODECS = [COMPACT64, COMPACT15];

function seededBytes(seed) {
  let state = seed >>> 0;
  return (length) => {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
      state = (state + 0x6D2B79F5) >>> 0;
      let t = state;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      out[i] = ((t ^ (t >>> 14)) >>> 0) & 0xff;
    }
    return out;
  };
}

function codePoints(...values) {
  return String.fromCodePoint(...values);
}

function compact15Alphabet() {
  const symbols = [];
  for (const [first, last] of COMPACT15_RANGES) {
    for (let cp = first; cp <= last; cp += 1) symbols.push(cp);
  }
  return symbols;
}

function chiSquareCritical999(df) {
  const z = 3.0902;
  const a = 2 / (9 * df);
  return df * (1 - a + z * Math.sqrt(a)) ** 3;
}

test('MAX_WIRE_BYTES is the largest sealed wire, the bound MAX_MESSAGE_GLYPHS is built from', () => {
  assert.equal(MAX_WIRE_BYTES, 4635);
  assert.equal(glyphCountForBytes(MAX_WIRE_BYTES), MAX_MESSAGE_GLYPHS);
});

test('CHUNK_MARK is outside both alphabets', () => {
  assert.equal(CHUNK_MARK, '=');
  assert.throws(() => COMPACT64.decode(`AA${CHUNK_MARK}`));
  assert.throws(() => COMPACT15.decode(`${codePoints(0x3400)}${CHUNK_MARK}`));
});

test('codec shapes', () => {
  assert.equal(COMPACT64.name, 'base64');
  assert.equal(COMPACT64.charBytes, 1);
  assert.equal(COMPACT15.name, '15-bit');
  assert.equal(COMPACT15.charBytes, 3);
  assert.ok(Object.isFrozen(COMPACT64) && Object.isFrozen(COMPACT15) && Object.isFrozen(COMPACT15_RANGES));
});

test('COMPACT64 fixed vectors match Node base64 without padding', () => {
  const vectors = [
    ['00', 'AA'],
    ['ff', '/w'],
    ['0001', 'AAE'],
    ['fffe', '//4'],
    ['000102', 'AAEC'],
    ['deadbeef', '3q2+7w'],
    ['00112233445566778899aabbccddeeff', 'ABEiM0RVZneImaq7zN3u/w'],
  ];
  for (const [hex, text] of vectors) {
    const bytes = fromHex(hex);
    assert.equal(COMPACT64.encode(bytes), text);
    assert.equal(Buffer.from(bytes).toString('base64').replace(/=+$/, ''), text);
    assert.deepEqual(COMPACT64.decode(text), bytes);
  }
});

test('COMPACT15 fixed vectors', () => {
  const vectors = [
    ['00', [0x3440]],
    ['ff', [0xC05A]],
    ['0001', [0x3400, 0x9440]],
    ['fffe', [0xC099, 0x5440]],
    ['000102', [0x3400, 0x74E0]],
    ['deadbeef', [0xAFF0, 0xB055, 0xB09A]],
    ['00112233445566778899aabbccddeeff', [0x3408, 0x7CCC, 0x9CCA, 0x8AA7, 0x7084, 0x9AEA, 0xB833, 0x922E, 0xC05A]],
    ['ffffffffffffffffffffffffffffff', [...Array(8).fill(0xC099), 0x7440]],
  ];
  for (const [hex, symbols] of vectors) {
    const bytes = fromHex(hex);
    const text = codePoints(...symbols);
    assert.equal(COMPACT15.encode(bytes), text);
    assert.deepEqual(COMPACT15.decode(text), bytes);
  }
});

test('round trip for lengths 1-200 and MAX_WIRE_BYTES', () => {
  const random = seededBytes(1);
  for (const codec of CODECS) {
    for (const length of [...Array.from({ length: 200 }, (_, i) => i + 1), MAX_WIRE_BYTES]) {
      const bytes = random(length);
      const decoded = codec.decode(codec.encode(bytes));
      assert.ok(decoded instanceof Uint8Array);
      assert.deepEqual(decoded, bytes, `${codec.name} length ${length}`);
    }
  }
});

test('COMPACT15 keeps every byte length apart, including the pairs that share a symbol count', () => {
  for (const [shorter, longer] of [[2, 3], [14, 15], [29, 30], [1, 1]]) {
    const bytes = new Uint8Array(longer).fill(0);
    const text = COMPACT15.encode(bytes);
    assert.equal(COMPACT15.decode(text).length, longer);
    if (shorter !== longer) {
      const shortText = COMPACT15.encode(new Uint8Array(shorter));
      assert.equal(COMPACT15.decode(shortText).length, shorter);
      assert.notEqual(shortText, text);
    }
  }
  const texts = new Map();
  for (let length = 1; length <= 400; length += 1) {
    const text = COMPACT15.encode(new Uint8Array(length));
    assert.equal(texts.has(text), false, `length ${length} collides with ${texts.get(text)}`);
    texts.set(text, length);
    assert.equal(COMPACT15.decode(text).length, length);
  }
});

test('charsForBytes equals the encoded length for every wire length', () => {
  for (const codec of CODECS) {
    for (let length = 1; length <= MAX_WIRE_BYTES; length += 1) {
      assert.equal(codec.encode(new Uint8Array(length).fill(0xa5)).length, codec.charsForBytes(length), `${codec.name} ${length}`);
    }
  }
  assert.equal(COMPACT64.charsForBytes(MAX_WIRE_BYTES), 6180);
  assert.equal(COMPACT15.charsForBytes(MAX_WIRE_BYTES), 2473);
});

test('COMPACT64 refuses non-canonical and foreign text', () => {
  for (const text of [
    '', 'A', 'AAAAA', 'hello', 'AB', 'AAF', '/x', 'AA==', 'AA=', 'AAE=', 'A A', 'AA\n', ' AA', 'AA\t',
    '-_', 'AA\u0000', codePoints(0x10900, 0x10901), codePoints(0x3400), 'aGVsbG8 ',
  ]) {
    assert.throws(() => COMPACT64.decode(text), `${JSON.stringify(text)}`);
  }
  for (const value of [null, undefined, 42, new Uint8Array(3)]) assert.throws(() => COMPACT64.decode(value));
});

test('COMPACT64 refuses text that decodes to more than MAX_WIRE_BYTES', () => {
  assert.throws(() => COMPACT64.decode(COMPACT64.encode(new Uint8Array(MAX_WIRE_BYTES + 1))));
  assert.equal(COMPACT64.decode('A'.repeat(COMPACT64.charsForBytes(MAX_WIRE_BYTES))).length, MAX_WIRE_BYTES);
});

test('COMPACT15 refuses non-canonical and foreign text', () => {
  const zero = codePoints(0x3400);
  for (const text of [
    '', codePoints(0x3401), codePoints(0x3400, 0x7441), codePoints(0x3400, 0x74C1), `${zero}=`, `${zero} ${zero}`,
    `${zero}\n`, codePoints(0x10900, 0x10901), 'AAAA', codePoints(0x33FF), codePoints(0x4DC0), codePoints(0x9FA6),
    codePoints(0xABFF), codePoints(0xC09A), '\uD800', codePoints(0x20000),
  ]) {
    assert.throws(() => COMPACT15.decode(text), `${JSON.stringify(text)}`);
  }
  for (const value of [null, undefined, 42]) assert.throws(() => COMPACT15.decode(value));
});

test('COMPACT15 refuses text that decodes to more than MAX_WIRE_BYTES', () => {
  const over = COMPACT15.encode(new Uint8Array(MAX_WIRE_BYTES + 1));
  assert.ok(over.length >= COMPACT15.charsForBytes(MAX_WIRE_BYTES));
  assert.throws(() => COMPACT15.decode(over));
});

test('the 15-bit alphabet is 32,768 distinct NFC- and NFKC-stable code points', () => {
  const symbols = compact15Alphabet();
  assert.equal(symbols.length, 32768);
  assert.equal(new Set(symbols).size, 32768);
  for (const cp of symbols) {
    const text = codePoints(cp);
    assert.equal(text.normalize('NFC'), text);
    assert.equal(text.normalize('NFKC'), text);
    assert.ok(!/\s/u.test(text) && text !== CHUNK_MARK);
  }
});

test('COMPACT15 maps symbol values to the ranges in order, big-endian', () => {
  const packed = new Uint8Array((32768 * 15) / 8);
  for (let value = 0; value < 32768; value += 1) {
    for (let bit = 0; bit < 15; bit += 1) {
      if ((value >> (14 - bit)) & 1) {
        const position = value * 15 + bit;
        packed[position >> 3] |= 0x80 >> (position & 7);
      }
    }
  }
  assert.deepEqual(Array.from(COMPACT15.encode(packed), (c) => c.codePointAt(0)).slice(0, 32768), compact15Alphabet());
});

test('random wires give uniform symbols (chi-square, p = 0.001)', () => {
  const random = seededBytes(0x5eed);
  const wireLength = 990;
  const wires = Array.from({ length: Math.round(2_000_000 / wireLength) }, () => random(wireLength));
  for (const [codec, buckets, valueOf] of [
    [COMPACT64, 64, (c) => 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'.indexOf(c)],
    [COMPACT15, 32768, (() => {
      const index = new Map(compact15Alphabet().map((cp, i) => [cp, i]));
      return (c) => index.get(c.charCodeAt(0));
    })()],
  ]) {
    const counts = new Float64Array(buckets);
    let total = 0;
    for (const wire of wires) {
      const encoded = codec.encode(wire);
      const text = codec === COMPACT15 ? encoded.slice(0, -1) : encoded;
      for (const c of text) {
        counts[valueOf(c)] += 1;
        total += 1;
      }
    }
    const expected = total / buckets;
    let chiSquare = 0;
    for (const count of counts) chiSquare += (count - expected) ** 2 / expected;
    assert.ok(chiSquare < chiSquareCritical999(buckets - 1), `${codec.name}: chi-square ${chiSquare.toFixed(1)}`);
  }
});
