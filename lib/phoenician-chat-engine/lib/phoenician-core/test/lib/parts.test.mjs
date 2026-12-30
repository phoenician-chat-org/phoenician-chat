import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  splitHandshakeRecord, isHandshakePart, createPartJoiner, splitGlyphRun, createGlyphJoiner,
  splitTextRun, createTextJoiner, MAX_MESSAGE_GLYPHS, MAX_PARTS, PART_PREFIX,
} from '../../js/lib/parts.js';
import {
  encodeOfferRecord, encodeCiphertextRecord, encodeQrText, decodeHandshakePayload, QR_RECORD_PREFIX,
} from '../../js/lib/keyExchange.js';
import { generateExchangeKeyPairV6, exportJwk } from '../../js/lib/crypto.js';
import { generateKemSeed, kem1024PublicKey } from '../../js/lib/kem.js';
import { PHOENICIAN, SEPARATORS, encodeGlyphs, decodeGlyphs } from '../../js/lib/phoenician.js';
import { COMPACT64, CHUNK_MARK } from '../../js/lib/wire-text.js';
import { MAX_WIRE_BYTES } from '../../js/lib/envelope.js';
import { codedError } from '../helpers/coded-error.mjs';

let offerRecord;
let ciphertextRecord;

before(async () => {
  const pair = await generateExchangeKeyPairV6();
  const { kty, crv, x, y } = await exportJwk(pair.publicKey);
  offerRecord = encodeOfferRecord({ publicKey: { kty, crv, x, y }, kemPublicKey: kem1024PublicKey(generateKemSeed()), replyWanted: true });
  ciphertextRecord = encodeCiphertextRecord({
    to: crypto.getRandomValues(new Uint8Array(8)),
    tag: crypto.getRandomValues(new Uint8Array(48)),
    confirmation: true,
    kemCiphertext: crypto.getRandomValues(new Uint8Array(1568)),
  });
});

const graphemes = (text) => [...new Intl.Segmenter(undefined, { granularity: 'grapheme' }).segment(text)].length;

async function joinAll(parts, joiner = createPartJoiner()) {
  let result;
  for (const part of parts) result = await joiner.add(part);
  return result;
}

function shuffled(items) {
  const copy = [...items];
  for (let i = copy.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

test('both v6 records round-trip through parts at 300, 500 and 1,000 graphemes', async () => {
  for (const record of [offerRecord, ciphertextRecord]) {
    for (const maxChars of [300, 500, 1000]) {
      const parts = await splitHandshakeRecord(record, maxChars);
      assert.ok(parts.length > 1 && parts.length <= MAX_PARTS);
      for (const part of parts) {
        assert.ok(graphemes(part) <= maxChars, `${graphemes(part)} > ${maxChars}`);
        assert.ok(part.startsWith(PART_PREFIX));
        assert.equal(part, part.trim());
      }
      const { text, have, need } = await joinAll(parts);
      assert.equal(have, parts.length);
      assert.equal(need, parts.length);
      assert.equal(text, encodeQrText(record));
      assert.deepEqual(decodeHandshakePayload(text), decodeHandshakePayload(record));
    }
  }
});

test('no part ends in a base45 space, so trimming by the platform is harmless', async () => {
  const spacey = new Uint8Array(1200).map((_, i) => (i % 2 === 0 ? 6 : 120));
  for (const maxChars of [225, 301, 302, 500]) {
    const parts = await splitHandshakeRecord(spacey, maxChars);
    for (const part of parts) assert.equal(part, part.trim());
    const { text } = await joinAll(parts.map((p) => ` ${p}\n`));
    assert.equal(text, encodeQrText(spacey));
  }
});

test('a record that fits is one plain PH4 text', async () => {
  const parts = await splitHandshakeRecord(offerRecord, 4000);
  assert.deepEqual(parts, [encodeQrText(offerRecord)]);
  assert.ok(parts[0].startsWith(QR_RECORD_PREFIX));
  assert.equal(isHandshakePart(parts[0]), false);
});

test('a record needing more than nine parts is refused: a v6 offer needs about 300 graphemes a part', async () => {
  await assert.rejects(splitHandshakeRecord(offerRecord, 293), RangeError);
  await assert.rejects(splitHandshakeRecord(offerRecord, 225), RangeError);
  await assert.rejects(splitHandshakeRecord(offerRecord, 10), RangeError);
});

test('parts join in any order, duplicates ignored, surrounding whitespace tolerated', async () => {
  const parts = await splitHandshakeRecord(offerRecord, 300);
  const joiner = createPartJoiner();
  const arrivals = shuffled([...parts, parts[0], parts[parts.length - 1]]).map((p) => `\n${p} `);
  const results = [];
  for (const part of arrivals) results.push(await joiner.add(part));
  const done = results.filter((r) => r.text !== null);
  assert.equal(done.length, 1);
  assert.equal(done[0].text, encodeQrText(offerRecord));
});

test('interleaved sets from two records both complete', async () => {
  const a = await splitHandshakeRecord(offerRecord, 500);
  const b = await splitHandshakeRecord(ciphertextRecord, 500);
  const joiner = createPartJoiner();
  const texts = [];
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    for (const part of [a[i], b[i]]) {
      if (!part) continue;
      const { text } = await joiner.add(part);
      if (text) texts.push(text);
    }
  }
  assert.deepEqual(texts.sort(), [encodeQrText(offerRecord), encodeQrText(ciphertextRecord)].sort());
});

test('a set whose joined record does not match its id is refused', async () => {
  const parts = await splitHandshakeRecord(offerRecord, 500);
  const other = await splitHandshakeRecord(ciphertextRecord, 500);
  const id = parts[0].slice(PART_PREFIX.length, PART_PREFIX.length + 6);
  const forged = other.map((p) => p.replace(/^PH4P:[0-9a-f]{6}\.(\d)\.\d:/, (_, i) => `PH4P:${id}.${i}.${parts.length}:`)).slice(0, parts.length);
  while (forged.length < parts.length) forged.push(parts[forged.length]);
  const result = await joinAll(forged);
  assert.equal(result.text, null);
  assert.equal(result.dropped, true);
});

test('malformed headers are not parts and never throw', async () => {
  const joiner = createPartJoiner();
  for (const text of [
    'PH4P:abcdef.0.3:ABC', 'PH4P:abcdef.4.3:ABC', 'PH4P:abcdef.1.10:ABC', 'PH4P:ABCDEF.1.2:ABC',
    'PH4P:abcde.1.2:ABC', 'PH4P:abcdef.1.2:', 'PH4P:abcdef.1.2:abc', 'hello', '', null, undefined, 42,
    `PH4P:abcdef.1.2:${'A'.repeat(5000)}`,
  ]) {
    assert.equal(isHandshakePart(text), false, String(text));
    assert.deepEqual(await joiner.add(text), { text: null, have: 0, need: 0, dropped: false });
  }
});

function withHeader(part, { index, count }) {
  return part.replace(/\.(\d)\.(\d):/, (_, i, n) => `.${index ?? i}.${count ?? n}:`);
}

function forgedBody(part) {
  const colon = part.indexOf(':', PART_PREFIX.length);
  return part.slice(0, colon + 1) + 'A'.repeat(part.length - colon - 1);
}

test('a stray part with another part count does not block the real parts', async () => {
  const parts = await splitHandshakeRecord(offerRecord, 500);
  const joiner = createPartJoiner();
  const stray = await joiner.add(withHeader(parts[1], { count: parts.length + 1 }));
  assert.deepEqual(stray, { text: null, have: 1, need: parts.length + 1, dropped: false });
  assert.deepEqual(await joiner.add(parts[0]), { text: null, have: 1, need: parts.length, dropped: false });
  assert.equal((await joinAll(parts.slice(1), joiner)).text, encodeQrText(offerRecord));
});

test('parts of one record split two ways and interleaved both complete', async () => {
  const small = await splitHandshakeRecord(offerRecord, 300);
  const large = await splitHandshakeRecord(offerRecord, 1000);
  assert.notEqual(small.length, large.length);
  const joiner = createPartJoiner();
  const texts = [];
  for (let i = 0; i < small.length; i += 1) {
    for (const part of [small[i], large[i]]) {
      if (part) texts.push((await joiner.add(part)).text);
    }
  }
  const whole = encodeQrText(offerRecord);
  assert.deepEqual(texts.filter((t) => t !== null), [whole, whole]);
  assert.equal(joiner.pending, 0);
});

test('a forged body held at any index is replaced when the real parts are sent', async () => {
  const parts = await splitHandshakeRecord(offerRecord, 500);
  for (const forgedPart of parts.map(forgedBody)) {
    for (const order of [parts, [...parts].reverse()]) {
      const joiner = createPartJoiner();
      await joiner.add(forgedPart);
      const texts = [];
      for (const part of order) texts.push((await joiner.add(part)).text);
      assert.deepEqual(texts.filter((t) => t !== null), [encodeQrText(offerRecord)]);
    }
  }
});

test('a set refused for one forged body completes when that real part is sent again', async () => {
  const parts = await splitHandshakeRecord(offerRecord, 500);
  for (const [i, part] of parts.entries()) {
    const joiner = createPartJoiner();
    const refused = await joinAll(parts.with(i, forgedBody(part)), joiner);
    assert.deepEqual(refused, { text: null, have: parts.length, need: parts.length, dropped: true });
    assert.equal((await joiner.add(part)).text, encodeQrText(offerRecord));
    assert.equal(joiner.pending, 0);
  }
});

test('a forged body that replaces a real one is replaced when the real parts are sent again', async () => {
  const parts = await splitHandshakeRecord(offerRecord, 500);
  const joiner = createPartJoiner();
  await joinAll([parts[0], forgedBody(parts[0]), ...parts.slice(1)], joiner);
  const texts = [];
  for (const part of parts) texts.push((await joiner.add(part)).text);
  assert.deepEqual(texts.filter((t) => t !== null), [encodeQrText(offerRecord)]);
});

test('a refused set is reported as dropped once, not again while the real parts come in or when it expires', async () => {
  const parts = await splitHandshakeRecord(offerRecord, 500);
  let clock = 0;
  const joiner = createPartJoiner({ now: () => clock, timeoutMs: 1000 });
  assert.equal((await joinAll([forgedBody(parts[0]), ...parts.slice(1)], joiner)).dropped, true);
  for (const part of parts.slice(1)) {
    assert.deepEqual(await joiner.add(part), { text: null, have: parts.length, need: parts.length, dropped: false });
  }
  clock = 1001;
  assert.equal((await joiner.add(parts[0])).dropped, false);
});

test('the last part added twice at once gives the joined text once', async () => {
  const parts = await splitHandshakeRecord(offerRecord, 500);
  const joiner = createPartJoiner();
  await joinAll(parts.slice(0, -1), joiner);
  const results = await Promise.all([joiner.add(parts.at(-1)), joiner.add(parts.at(-1))]);
  assert.deepEqual(results.map((r) => r.text).filter((t) => t !== null), [encodeQrText(offerRecord)]);
  assert.ok(results.every((r) => r.dropped === false));
});

test('a flood of part counts and ids never holds more than maxSets', async () => {
  const [part] = await splitHandshakeRecord(offerRecord, 500);
  for (const maxSets of [1, 4, 16]) {
    let clock = 0;
    const joiner = createPartJoiner({ now: () => clock, maxSets });
    for (let id = 0; id < 5; id += 1) {
      for (let count = 1; count <= MAX_PARTS; count += 1) {
        clock += 1;
        await joiner.add(withHeader(part, { index: 1, count }).replace(/^PH4P:[0-9a-f]{6}/, `PH4P:00000${id}`));
        assert.ok(joiner.pending <= maxSets);
      }
    }
    assert.equal(joiner.pending, maxSets);
  }
});

test('every part count of one id at once leaves room for another record at the default maxSets', async () => {
  const parts = await splitHandshakeRecord(offerRecord, 500);
  const other = await splitHandshakeRecord(ciphertextRecord, 500);
  let clock = 0;
  const joiner = createPartJoiner({ now: () => clock });
  await joiner.add(other[0]);
  for (let count = 1; count <= MAX_PARTS; count += 1) {
    clock += 1;
    assert.equal((await joiner.add(withHeader(forgedBody(parts[0]), { count }))).dropped, count === 1);
  }
  assert.equal((await joinAll(other.slice(1), joiner)).text, encodeQrText(ciphertextRecord));
});

test('an expired set is dropped and reported', async () => {
  let clock = 0;
  const joiner = createPartJoiner({ now: () => clock, timeoutMs: 1000 });
  const a = await splitHandshakeRecord(offerRecord, 300);
  const b = await splitHandshakeRecord(ciphertextRecord, 300);
  await joiner.add(a[0]);
  clock = 1001;
  const result = await joiner.add(b[0]);
  assert.equal(result.dropped, true);
  assert.equal(joiner.pending, 1);
  const rest = await joinAll(a.slice(1), joiner);
  assert.equal(rest.text, null);
});

test('starting one set more than maxSets evicts the oldest', async () => {
  let clock = 0;
  const joiner = createPartJoiner({ now: () => clock, maxSets: 2 });
  const sets = [];
  for (let i = 0; i < 3; i += 1) {
    const pair = await generateExchangeKeyPairV6();
    const { kty, crv, x, y } = await exportJwk(pair.publicKey);
    sets.push(await splitHandshakeRecord(encodeOfferRecord({ publicKey: { kty, crv, x, y }, kemPublicKey: kem1024PublicKey(generateKemSeed()) }), 500));
  }
  clock = 1; await joiner.add(sets[0][0]);
  clock = 2; await joiner.add(sets[1][0]);
  clock = 3;
  const third = await joiner.add(sets[2][0]);
  assert.equal(third.dropped, true);
  assert.equal(joiner.pending, 2);
  assert.ok((await joinAll(sets[1].slice(1), joiner)).text.startsWith(QR_RECORD_PREFIX));
  assert.equal((await joinAll(sets[0].slice(1), joiner)).text, null);
});

function randomGlyphs(n) {
  return Array.from({ length: n }, () => PHOENICIAN[Math.floor(Math.random() * PHOENICIAN.length)]).join('');
}

test('a glyph run that fits is sent as it is', () => {
  const run = randomGlyphs(300);
  assert.deepEqual(splitGlyphRun(run, 300), [run]);
});

test('a long glyph run splits with continuation marks and joins back', () => {
  for (const maxChars of [300, 500, 1000, 3000]) {
    const run = randomGlyphs(2 * maxChars + 7);
    const chunks = splitGlyphRun(run, maxChars);
    assert.equal(chunks.length, Math.ceil(run.length / 2 / (maxChars - 2)));
    for (const [i, chunk] of chunks.entries()) {
      const chars = [...chunk];
      assert.ok(chars.length <= maxChars);
      assert.equal(chars[0] === SEPARATORS.GLYPH, i > 0);
      assert.equal(chars[chars.length - 1] === SEPARATORS.GLYPH, i < chunks.length - 1);
    }
    const joiner = createGlyphJoiner();
    const statuses = chunks.map((c) => joiner.add(c));
    assert.deepEqual(statuses.slice(0, -1).map((s) => s.status), Array(chunks.length - 1).fill('partial'));
    assert.equal(statuses.at(-1).status, 'complete');
    assert.equal(statuses.at(-1).glyphs, run);
  }
});

test('joined glyph chunks still decode as one paste', () => {
  const bytes = crypto.getRandomValues(new Uint8Array(900));
  const run = encodeGlyphs(bytes);
  const chunks = splitGlyphRun(run, 300);
  assert.deepEqual(decodeGlyphs(chunks.join('')), bytes);
});

test('splitGlyphRun refuses bad input', () => {
  assert.throws(() => splitGlyphRun('', 300));
  assert.throws(() => splitGlyphRun('abc', 300));
  assert.throws(() => splitGlyphRun(randomGlyphs(10), 2), RangeError);
});

test('glyph joiner: orphan, invalid, oversize, timeout and a restarted message', () => {
  let clock = 0;
  const joiner = createGlyphJoiner({ now: () => clock, timeoutMs: 1000, maxGlyphs: 10 });
  assert.equal(joiner.add('hello').status, 'invalid');
  assert.equal(joiner.add(SEPARATORS.GLYPH + randomGlyphs(3)).status, 'orphan');
  assert.equal(joiner.add(randomGlyphs(11)).status, 'oversize');

  assert.equal(joiner.add(randomGlyphs(3) + SEPARATORS.GLYPH).status, 'partial');
  assert.equal(joiner.pending, true);
  const restarted = joiner.add(randomGlyphs(4));
  assert.deepEqual([restarted.status, restarted.dropped], ['complete', true]);

  joiner.add(randomGlyphs(3) + SEPARATORS.GLYPH);
  clock = 1001;
  const late = joiner.add(SEPARATORS.GLYPH + randomGlyphs(3));
  assert.deepEqual([late.status, late.dropped], ['orphan', true]);
  joiner.reset();
  assert.equal(joiner.pending, false);
});

test('MAX_MESSAGE_GLYPHS bounds a maximal message', () => {
  assert.ok(MAX_MESSAGE_GLYPHS > 7000 && MAX_MESSAGE_GLYPHS < 9000);
});

const CJK_STUB = Object.freeze({
  name: 'cjk-stub',
  charBytes: 3,
  encode: (bytes) => String.fromCharCode(...[...bytes].map((b) => 0x4E00 + b)),
  decode: (text) => Uint8Array.from(text, (c) => c.charCodeAt(0) - 0x4E00),
  charsForBytes: (n) => n,
});

const TINY_STUB = Object.freeze({ ...CJK_STUB, name: 'tiny-stub', charsForBytes: () => 10 });

const TEXT_LIMITS = [100, 343, 500, 1000, 1372, 12000];
const utf8Bytes = (text) => new TextEncoder().encode(text).length;

function randomWire(n) {
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
  return bytes;
}

function joinText(pieces, joiner) {
  let result;
  for (const piece of pieces) result = joiner.add(piece);
  return result;
}

test('text runs split and join back for every wire length at every limit', () => {
  for (const [codec, unit, step] of [[COMPACT64, 'bytes', 1], [COMPACT64, 'graphemes', 7], [CJK_STUB, 'bytes', 7]]) {
    const joiner = createTextJoiner({ codec });
    for (const limit of TEXT_LIMITS) {
      for (let n = 1; n <= MAX_WIRE_BYTES; n = n === MAX_WIRE_BYTES ? n + 1 : Math.min(n + step, MAX_WIRE_BYTES)) {
        const text = codec.encode(randomWire(n));
        const pieces = splitTextRun(text, { codec, limit, unit });
        const size = unit === 'bytes' ? utf8Bytes : (piece) => [...piece].length;
        for (const piece of pieces) assert.ok(size(piece) <= limit, `${codec.name} ${unit} ${limit} ${n}`);
        const result = joinText(pieces, joiner);
        assert.deepEqual(result, { status: 'complete', text, dropped: false }, `${codec.name} ${unit} ${limit} ${n}`);
      }
    }
  }
});

test('graphemes count one per symbol and per mark', () => {
  const text = CJK_STUB.encode(randomWire(MAX_WIRE_BYTES));
  for (const limit of [100, 500, 1000]) {
    const pieces = splitTextRun(text, { codec: CJK_STUB, limit, unit: 'graphemes' });
    for (const piece of pieces) assert.ok(graphemes(piece) <= limit);
    assert.equal(pieces.join('').replaceAll(CHUNK_MARK, ''), text);
  }
});

test('a text run that fits is one piece without marks', () => {
  const text = COMPACT64.encode(randomWire(75));
  assert.deepEqual(splitTextRun(text, { codec: COMPACT64, limit: 100, unit: 'bytes' }), [text]);
  const longer = COMPACT64.encode(randomWire(76));
  const pieces = splitTextRun(longer, { codec: COMPACT64, limit: 100, unit: 'bytes' });
  assert.equal(pieces.length, 2);
  assert.ok(pieces[0].endsWith(CHUNK_MARK) && pieces[1].startsWith(CHUNK_MARK));
});

test('splitTextRun refuses bad input', () => {
  const options = { codec: COMPACT64, limit: 100, unit: 'bytes' };
  assert.throws(() => splitTextRun('', options));
  assert.throws(() => splitTextRun('abc=', options));
  assert.throws(() => splitTextRun('ab cd', options));
  assert.throws(() => splitTextRun(COMPACT64.encode(randomWire(MAX_WIRE_BYTES + 3)), options));
  assert.throws(() => splitTextRun('abcd', { ...options, unit: 'chars' }));
  assert.throws(() => splitTextRun('abcd'.repeat(10), { ...options, limit: 2 }), RangeError);
  assert.throws(() => splitTextRun('abcd'.repeat(10), { codec: CJK_STUB, limit: 4, unit: 'bytes' }), RangeError);
});

test('a lost middle piece loses only that message', () => {
  const joiner = createTextJoiner({ codec: COMPACT64 });
  const options = { codec: COMPACT64, limit: 343, unit: 'bytes' };
  const first = COMPACT64.encode(randomWire(1000));
  const second = COMPACT64.encode(randomWire(1000));
  const firstPieces = splitTextRun(first, options);
  assert.ok(firstPieces.length >= 3);
  const broken = joinText([firstPieces[0], ...firstPieces.slice(2)], joiner);
  assert.notEqual(broken.text, first);
  assert.deepEqual(joinText(splitTextRun(second, options), joiner), { status: 'complete', text: second, dropped: false });
});

test('a stray leading mark never joins pieces from different messages', () => {
  const joiner = createTextJoiner({ codec: COMPACT64 });
  assert.deepEqual(joiner.add(`${CHUNK_MARK}abcd`), { status: 'orphan', dropped: false });
  assert.equal(joiner.add('abcd').status, 'complete');
  assert.deepEqual(joiner.add(`${CHUNK_MARK}efgh`), { status: 'orphan', dropped: false });

  assert.equal(joiner.add(`abcd${CHUNK_MARK}`).status, 'partial');
  const restarted = joiner.add('efgh');
  assert.deepEqual(restarted, { status: 'complete', text: 'efgh', dropped: true });
});

test('text joiner: invalid, oversize, timeout and surrounding whitespace', () => {
  let clock = 0;
  const joiner = createTextJoiner({ codec: TINY_STUB, now: () => clock, timeoutMs: 1000 });
  for (const text of ['', CHUNK_MARK, CHUNK_MARK.repeat(2), 'ab cd', `ab${CHUNK_MARK}cd`, null, 42]) {
    assert.equal(joiner.add(text).status, 'invalid', String(text));
  }
  assert.deepEqual(joiner.add(' abcd \n'), { status: 'complete', text: 'abcd', dropped: false });
  assert.equal(joiner.add('a'.repeat(11)).status, 'oversize');
  assert.equal(joiner.add('a'.repeat(1_000_000)).status, 'oversize');

  assert.equal(joiner.add(`abcdef${CHUNK_MARK}`).status, 'partial');
  assert.deepEqual(joiner.add(`${CHUNK_MARK}ghijk`), { status: 'oversize', dropped: false });
  assert.equal(joiner.pending, false);

  assert.equal(joiner.add(`abc${CHUNK_MARK}`).status, 'partial');
  clock = 1001;
  assert.deepEqual(joiner.add(`${CHUNK_MARK}def`), { status: 'orphan', dropped: true });
  joiner.add(`abc${CHUNK_MARK}`);
  joiner.reset();
  assert.equal(joiner.pending, false);
});

test('the text joiner bound is the codec length of the largest wire', () => {
  const joiner = createTextJoiner({ codec: COMPACT64 });
  const largest = COMPACT64.encode(randomWire(MAX_WIRE_BYTES));
  assert.equal(largest.length, COMPACT64.charsForBytes(MAX_WIRE_BYTES));
  assert.equal(joiner.add(largest).status, 'complete');
  assert.equal(joiner.add(`${largest}AAAA`).status, 'oversize');
  const half = largest.length / 2;
  const pieces = [`${largest.slice(0, half)}${CHUNK_MARK}`, `${CHUNK_MARK}${largest.slice(half)}AAAA`];
  assert.equal(joinText(pieces, joiner).status, 'oversize');
  assert.equal(joiner.pending, false);
});

test('a part size with no room for a body is refused with PART_SIZE_TOO_SMALL', async () => {
  await assert.rejects(
    splitHandshakeRecord(offerRecord, 10),
    codedError(RangeError, 'PART_SIZE_TOO_SMALL', 'splitHandshakeRecord: maxChars too small'),
  );
});

test('a part size that needs more than nine parts is refused with TOO_MANY_PARTS', async () => {
  const maxChars = 100;
  const partHeaderChars = `${PART_PREFIX}000000.1.9:`.length;
  const bodyChars = encodeQrText(ciphertextRecord).length - QR_RECORD_PREFIX.length;
  const fewestParts = Math.ceil(bodyChars / (maxChars - partHeaderChars));
  await assert.rejects(splitHandshakeRecord(ciphertextRecord, maxChars), (error) => {
    const needed = Number(/needs (\d+) parts/.exec(error.message)?.[1]);
    assert.ok(needed >= fewestParts);
    return codedError(RangeError, 'TOO_MANY_PARTS', `splitHandshakeRecord: needs ${needed} parts, more than 9`)(error);
  });
});
