import test from 'node:test';
import assert from 'node:assert/strict';
import { splitTextRun, createTextJoiner } from '../../lib/phoenician-core/js/lib/parts.js';
import { COMPACT64, CHUNK_MARK } from '../../lib/phoenician-core/js/lib/wire-text.js';
import { MAX_WIRE_BYTES } from '../../lib/phoenician-core/js/lib/envelope.js';
import { modesFor, pair, pubOf } from './helpers.mjs';

const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const WIRE_TEXT = /^[A-Za-z0-9+/=]+$/;
const MAX_WIRE_CHARS = 6180;
const PINNED = {
  'tox-like': { maxTextBytes: 1372, timeoutMs: 120_000, lengths: [1371, 1372, 1372, 1372, 701] },
  'simplex-like': { maxTextBytes: 12000, timeoutMs: 600_000, lengths: [MAX_WIRE_CHARS] },
};

function wireRun(n, seed = 0) {
  let out = '';
  for (let i = 0; i < n; i += 1) out += ALPHABET[(i * 7 + seed) % ALPHABET.length];
  return out;
}

const bytes = (text) => Buffer.byteLength(text, 'utf8');

test('the longest wire is 6,180 base64 characters', () => {
  assert.equal(COMPACT64.charsForBytes(MAX_WIRE_BYTES), MAX_WIRE_CHARS);
  assert.equal(CHUNK_MARK, '=');
});

for (const [mode, makeNet] of modesFor('maxTextBytes', 'reassemblyTimeoutMs')) {
  const { maxTextBytes, reassemblyTimeoutMs } = makeNet().driver.capabilities;
  const pinned = PINNED[mode];
  const body = maxTextBytes - 2;
  const split = (run) => splitTextRun(run, { codec: COMPACT64, unit: 'bytes', limit: maxTextBytes });
  const joiner = () => {
    let at = 0;
    const j = createTextJoiner({ codec: COMPACT64, now: () => at, timeoutMs: reassemblyTimeoutMs });
    return { add: (text, now = at) => { at = now; return j.add(text); }, get pending() { return j.pending; } };
  };

  test(`${mode}: the limits are the network's text size in bytes`, () => {
    assert.equal(maxTextBytes, pinned.maxTextBytes);
    assert.equal(reassemblyTimeoutMs, pinned.timeoutMs);
  });

  test(`${mode}: the longest wire goes out in pieces of pinned size and marks`, () => {
    const run = wireRun(MAX_WIRE_CHARS);
    const chunks = split(run);
    assert.deepEqual(chunks.map(bytes), pinned.lengths);
    chunks.forEach((chunk, i) => {
      const expected = (i === 0 ? '' : CHUNK_MARK) + run.slice(i * body, (i + 1) * body) + (i === chunks.length - 1 ? '' : CHUNK_MARK);
      assert.equal(chunk, chunks.length === 1 ? run : expected, `chunk ${i}`);
    });
  });

  test(`${mode}: round trips at every boundary size, each piece within the limit`, () => {
    const sizes = [1, 2, body, body + 1, body + 2, 2 * body - 1, 2 * body, 2 * body + 1, MAX_WIRE_CHARS].filter((n) => n <= MAX_WIRE_CHARS);
    for (const n of sizes) {
      const run = wireRun(n, n);
      const chunks = split(run);
      for (const c of chunks) assert.ok(bytes(c) <= maxTextBytes, `size ${n}: piece is ${bytes(c)} bytes`);
      if (n <= maxTextBytes) assert.deepEqual(chunks, [run]);
      else assert.equal(chunks.length, Math.ceil(n / body));
      const j = joiner();
      const results = chunks.map((c) => j.add(c));
      for (const res of results.slice(0, -1)) assert.equal(res.status, 'partial');
      assert.deepEqual(results.at(-1), { status: 'complete', text: run, dropped: false });
      assert.equal(j.pending, false);
    }
  });

  test(`${mode}: splitting refuses empty, spaced, marked or over-long input`, () => {
    assert.throws(() => split(''));
    assert.throws(() => split('hello there'));
    assert.throws(() => split(wireRun(3) + CHUNK_MARK));
    assert.throws(() => split(wireRun(MAX_WIRE_CHARS + 1)));
  });

  test(`${mode}: a new message drops an unfinished one`, () => {
    const j = joiner();
    assert.equal(j.add(wireRun(10) + CHUNK_MARK, 0).status, 'partial');
    const short = wireRun(10);
    assert.deepEqual(j.add(short, 1), { status: 'complete', text: short, dropped: true });
  });

  test(`${mode}: a lost middle piece is caught, not glued into two messages`, () => {
    const run = wireRun(Math.min(body * 3 + 10, MAX_WIRE_CHARS));
    const chunks = run.length > maxTextBytes ? split(run) : [wireRun(5) + CHUNK_MARK, CHUNK_MARK + wireRun(5) + CHUNK_MARK, CHUNK_MARK + wireRun(5)];
    const j = joiner();
    j.add(chunks[0]);
    j.add(chunks[2]);
    const res = j.add(chunks.at(-1));
    assert.notDeepEqual(res, { status: 'complete', text: run, dropped: false });
    const k = joiner();
    assert.deepEqual(k.add(chunks[1]), { status: 'orphan', dropped: false });
    assert.equal(k.pending, false);
  });

  test(`${mode}: an unfinished message times out after reassemblyTimeoutMs`, () => {
    const j = joiner();
    j.add(wireRun(10) + CHUNK_MARK, 0);
    assert.deepEqual(j.add(CHUNK_MARK + wireRun(10), reassemblyTimeoutMs + 1), { status: 'orphan', dropped: true });
  });

  test(`${mode}: a run longer than any wire is refused`, () => {
    const j = joiner();
    const piece = Math.min(body, 1000);
    assert.equal(j.add(wireRun(piece) + CHUNK_MARK).status, 'partial');
    const statuses = [];
    for (let sent = piece; sent <= MAX_WIRE_CHARS; sent += piece) statuses.push(j.add(CHUNK_MARK + wireRun(piece) + CHUNK_MARK).status);
    assert.equal(statuses.at(-1), 'oversize');
    assert.ok(statuses.slice(0, -1).every((s) => s === 'partial'));
    assert.equal(j.pending, false);
    assert.equal(joiner().add(wireRun(MAX_WIRE_CHARS + 1)).status, 'oversize');
  });

  test(`${mode}: spaced text is invalid and leaves a partial message intact`, () => {
    const j = joiner();
    j.add(wireRun(10) + CHUNK_MARK);
    assert.deepEqual(j.add('hi, are you there?'), { status: 'invalid', dropped: false });
    assert.deepEqual(j.add(CHUNK_MARK), { status: 'invalid', dropped: false });
    assert.deepEqual(j.add(CHUNK_MARK + CHUNK_MARK), { status: 'invalid', dropped: false });
    assert.equal(j.add(CHUNK_MARK + wireRun(10, 1)).text, wireRun(10) + wireRun(10, 1));
  });

  test(`${mode}: messages of 2, 100, 300 and 4,096 bytes cross as base64 within the limit`, async (t) => {
    const net = makeNet();
    const {
      alice, bob, aId, run,
    } = await pair(t, net);
    const alicePub = pubOf(await alice.engine.myAddress());
    for (const size of [2, 100, 300, 4096]) {
      const before = net.wire.length;
      const text = 'm'.repeat(size);
      await alice.engine.send(aId, text);
      await run();
      assert.equal(bob.events.message.at(-1).text, text, `${size} bytes arrive`);
      const texts = net.wire.slice(before).filter((w) => w.kind === 'text' && w.from === alicePub);
      for (const w of texts) {
        assert.match(w.text, WIRE_TEXT);
        assert.ok(bytes(w.text) <= maxTextBytes, `${size}: a text of ${bytes(w.text)} bytes`);
      }
      if (size <= 100) assert.equal(texts.length, 1, `${size} bytes is one text`);
      if (size === 4096) assert.equal(texts.length > 1, maxTextBytes < MAX_WIRE_CHARS, `4,096 bytes is ${texts.length} texts`);
    }
    assert.deepEqual(bob.events.warning, []);
  });
}
