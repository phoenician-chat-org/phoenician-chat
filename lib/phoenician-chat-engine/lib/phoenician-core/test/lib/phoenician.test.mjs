import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  PHOENICIAN,
  SEPARATORS,
  countPhoenicianGlyphs,
  addNaturalSpacing,
  derivePseudonym,
  encodeGlyphs,
  decodeGlyphs,
  glyphCountForBytes,
  byteCountForGlyphs,
} from '../../js/lib/phoenician.js';

const sampleBytes = Uint8Array.from({ length: 40 }, (_, i) => i * 6);

test('countPhoenicianGlyphs counts only Phoenician characters, ignoring noise', () => {
  const glyphs = encodeGlyphs(new Uint8Array([5, 200, 13]));
  const chars = [...glyphs];
  const noisy = `  ${chars.slice(0, 2).join('')}
some text
${chars.slice(2).join('')}  `;
  assert.equal(countPhoenicianGlyphs(noisy), chars.length);
});

test('countPhoenicianGlyphs returns 0 when no Phoenician glyphs are present', () => {
  assert.equal(countPhoenicianGlyphs('just plain text'), 0);
});

test('countPhoenicianGlyphs returns 0 for an empty string', () => {
  assert.equal(countPhoenicianGlyphs(''), 0);
});

test('addNaturalSpacing round trips through decodeGlyphs for every separator', () => {
  const glyphs = encodeGlyphs(sampleBytes);
  for (const separator of [SEPARATORS.GLYPH, SEPARATORS.SPACE, SEPARATORS.NONE]) {
    const spaced = addNaturalSpacing(glyphs, separator);
    assert.deepEqual(decodeGlyphs(spaced), sampleBytes);
  }
});

test('addNaturalSpacing inserts the glyph separator by default', () => {
  assert.ok(addNaturalSpacing(encodeGlyphs(sampleBytes)).includes(SEPARATORS.GLYPH));
});

test('addNaturalSpacing inserts plain spaces when asked', () => {
  assert.ok(addNaturalSpacing(encodeGlyphs(sampleBytes), SEPARATORS.SPACE).includes(' '));
});

test('addNaturalSpacing with SEPARATORS.NONE returns the input unchanged', () => {
  const glyphs = encodeGlyphs(sampleBytes);
  assert.equal(addNaturalSpacing(glyphs, SEPARATORS.NONE), glyphs);
});

test('addNaturalSpacing of empty input is empty', () => {
  assert.equal(addNaturalSpacing('', SEPARATORS.GLYPH), '');
});

test('countPhoenicianGlyphs ignores the glyph separator (U+1091F)', () => {
  const glyphs = encodeGlyphs(sampleBytes);
  assert.equal(countPhoenicianGlyphs(addNaturalSpacing(glyphs, SEPARATORS.GLYPH)), [...glyphs].length);
});

test('derivePseudonym returns 5 glyphs from the Phoenician alphabet, deterministically', async () => {
  const jwk = { kty: 'EC', crv: 'P-256', x: 'x-value', y: 'y-value' };
  const first = await derivePseudonym(jwk);

  assert.equal(first, await derivePseudonym({ ...jwk }));
  assert.equal([...first].length, 5);
  for (const ch of first) assert.ok(PHOENICIAN.includes(ch));
});

test('derivePseudonym depends on both x and y', async () => {
  const ec = { kty: 'EC', crv: 'P-256', x: 'x-value', y: 'y-value' };
  const pseudonym = await derivePseudonym(ec);
  assert.notEqual(pseudonym, await derivePseudonym({ ...ec, y: 'other-y' }));
  assert.notEqual(pseudonym, await derivePseudonym({ ...ec, x: 'other-x' }));
});


// --- Dense codec ------------------------------------------------------------------

function exactGlyphCount(n) {
  // Independent reference: smallest k with 22^k >= 256^n, counted up from 1.
  let k = 1;
  let p = 22n;
  const target = 256n ** BigInt(n);
  while (p < target) { p *= 22n; k += 1; }
  return k;
}

test('glyphCountForBytes matches the definition and the verified reference points', () => {
  for (const n of [1, 2, 3, 7, 28, 60, 91, 256, 325, 1000]) {
    assert.equal(glyphCountForBytes(n), exactGlyphCount(n), `n=${n}`);
  }
  assert.equal(glyphCountForBytes(7), 13); // 7 bytes fit in 13 glyphs ...
  assert.ok(22n ** 12n < 256n ** 7n); // ... and not in 12
  assert.equal(glyphCountForBytes(256), 460); // the legacy sizes under the dense codec
  assert.equal(glyphCountForBytes(325), 584);
  assert.equal(glyphCountForBytes(60), 108); // "ok": 60-91 bytes on the wire
  assert.equal(glyphCountForBytes(91), 164);
});

test('byte length is recovered exactly from glyph length for every size up to 5,000 bytes', () => {
  let previous = 0;
  for (let n = 1; n <= 5000; n += 1) {
    const k = glyphCountForBytes(n);
    assert.ok(k > previous, `glyph count must strictly increase (n=${n})`);
    assert.equal(byteCountForGlyphs(k), n, `n=${n}, k=${k}`);
    previous = k;
  }
});

test('decodeGlyphs rejects glyph counts that no byte length produces', () => {
  const valid = new Set(Array.from({ length: 200 }, (_, i) => glyphCountForBytes(i + 1)));
  let rejected = 0;
  for (let k = 1; k <= glyphCountForBytes(200); k += 1) {
    const text = PHOENICIAN[0].repeat(k);
    if (valid.has(k)) {
      assert.doesNotThrow(() => decodeGlyphs(text), `k=${k} should be valid`);
    } else {
      assert.throws(() => decodeGlyphs(text), /not a valid message length/, `k=${k} should be rejected`);
      rejected += 1;
    }
  }
  assert.ok(rejected > 100, 'roughly 44% of glyph counts correspond to no byte length');
});

test('decodeGlyphs throws when no Phoenician glyphs are present', () => {
  assert.throws(() => decodeGlyphs('just plain text'), /No Phoenician glyphs found/);
});

test('encodeGlyphs refuses empty input', () => {
  assert.throws(() => encodeGlyphs(new Uint8Array()), /Nothing to encode/);
});

test('encodeGlyphs / decodeGlyphs round trip, preserving leading zero bytes', () => {
  const cases = [
    new Uint8Array([0]),
    new Uint8Array([255]),
    new Uint8Array(40), // all zeros
    new Uint8Array(40).fill(255),
    new Uint8Array([0, 0, 0, 1, 2, 3]),
    Uint8Array.from({ length: 256 }, (_, i) => i),
    crypto.getRandomValues(new Uint8Array(1234)),
    crypto.getRandomValues(new Uint8Array(4635)), // the largest v3 wire message
  ];
  for (const bytes of cases) {
    const glyphs = encodeGlyphs(bytes);
    assert.equal([...glyphs].length, glyphCountForBytes(bytes.length));
    for (const ch of glyphs) assert.ok(PHOENICIAN.includes(ch));
    assert.deepEqual(decodeGlyphs(glyphs), bytes);
  }
});

test('encodeGlyphs round trips at every length from 1 to 300 bytes', () => {
  for (let n = 1; n <= 300; n += 1) {
    const bytes = crypto.getRandomValues(new Uint8Array(n));
    assert.deepEqual(decodeGlyphs(encodeGlyphs(bytes)), bytes, `n=${n}`);
  }
});

test('the leading-glyph offset changes the glyphs but never what decodes', () => {
  const bytes = new Uint8Array([0, 0, 7, 42]);
  const k = glyphCountForBytes(bytes.length);
  const multiples = Number((22n ** BigInt(k)) / (256n ** BigInt(bytes.length)));
  assert.ok(multiples > 1, 'this length has room for an offset');

  const seen = new Set();
  for (let m = 0; m < multiples; m += 1) {
    let asked;
    const glyphs = encodeGlyphs(bytes, (n) => { asked = n; return m; });
    assert.equal(asked, multiples, 'the offset is drawn from exactly the multiples that fit');
    assert.deepEqual(decodeGlyphs(glyphs), bytes);
    seen.add(glyphs);
  }
  assert.equal(seen.size, multiples);
});

test('the leading-glyph offset spreads the first glyph across more of the alphabet', () => {
  // Pick a length whose 256^n leaves little room under 22^k, so that
  // without the offset the first glyph is confined to a few letters.
  let n = 1;
  for (let candidate = 1; candidate <= 60; candidate += 1) {
    const k = glyphCountForBytes(candidate);
    if ((22n ** BigInt(k)) / (256n ** BigInt(candidate)) >= 15n) { n = candidate; break; }
  }
  const k = glyphCountForBytes(n);
  const withoutOffset = Number((256n ** BigInt(n) - 1n) / (22n ** BigInt(k - 1))) + 1;
  assert.ok(withoutOffset <= 2, `n=${n}: expected the unflattened top glyph to have very few values`);

  const firsts = new Set();
  for (let i = 0; i < 500; i += 1) {
    firsts.add([...encodeGlyphs(crypto.getRandomValues(new Uint8Array(n)))][0]);
  }
  assert.ok(firsts.size >= 12, `n=${n}: only ${firsts.size} distinct leading glyphs`);
});

test('decodeGlyphs ignores separators and surrounding text', () => {
  const bytes = crypto.getRandomValues(new Uint8Array(64));
  const glyphs = encodeGlyphs(bytes);
  for (const separator of [SEPARATORS.GLYPH, SEPARATORS.SPACE, SEPARATORS.NONE]) {
    assert.deepEqual(decodeGlyphs(`  ${addNaturalSpacing(glyphs, separator)}\n`), bytes);
  }
});
