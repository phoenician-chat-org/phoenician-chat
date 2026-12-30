import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MEDIA_MAX_PIXELS, MEDIA_MAX_SIDE, MEDIA_MAX_BYTES, MEDIA_TEXT_PIECE_BYTES, MEDIA_TEXT_PIECE_BYTES_FOR, MEDIA_TEXT_MAX_PIECES, MEDIA_TEXT_MAX_BYTES, MEDIA_AAD,
  createPieceCollector,
  MEDIA_KEY_BYTES, generateMediaKey,
  MediaError, newMediaId, readImageHeader, sealMedia, openMedia, encodeAnnounce, decodeAnnounce, encodeFetch,
  decodeFetch, encodePiece, decodePiece, splitIntoPieces, mediaFrameKind,
  encodeExport, decodeExport, encodeExportRequest, decodeExportRequest,
} from '../../js/core/media.js';
import { sealMessage, openMessage, sealBytes, openBytes, MESSAGE_OVERHEAD_BYTES } from '../../js/lib/crypto.js';
import { paddedLength, buildPayload, bucketLength, PAYLOAD_HEADER_BYTES, MAX_MESSAGE_BYTES } from '../../js/lib/envelope.js';
import { toBase64, fromBase64 } from '../../js/lib/bytes.js';

const u16 = (n) => [(n >> 8) & 0xff, n & 0xff];
const u32 = (n) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

function jpeg({ width = 64, height = 48, sof = 0xc0, frames = 1, trailing = [] } = {}) {
  const app0 = [0xff, 0xe0, ...u16(16), ...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
  const sofSegment = [0xff, sof, ...u16(17), 8, ...u16(height), ...u16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  const sos = [0xff, 0xda, ...u16(12), 3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0];
  const entropy = [0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56];
  const sofs = Array.from({ length: frames }, () => sofSegment).flat();
  return new Uint8Array([0xff, 0xd8, ...app0, ...sofs, ...sos, ...entropy, 0xff, 0xd9, ...trailing]);
}

const chunk = (type, data = []) => [...u32(data.length), ...ascii(type), ...data, 0, 0, 0, 0];

function png({ width = 64, height = 48, extra = [], trailing = [] } = {}) {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk('IHDR', [...u32(width), ...u32(height), 8, 2, 0, 0, 0]),
    ...extra,
    ...chunk('IDAT', [1, 2, 3, 4]),
    ...chunk('IEND'),
    ...trailing,
  ]);
}

const code = (c) => (error) => error instanceof MediaError && error.code === c;

async function aesKey(raw = crypto.getRandomValues(new Uint8Array(32))) {
  return crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

test('readImageHeader reads JPEG SOF and PNG IHDR dimensions', () => {
  assert.deepEqual(readImageHeader(jpeg({ width: 640, height: 480 })), { mime: 'image/jpeg', width: 640, height: 480 });
  assert.deepEqual(readImageHeader(jpeg({ sof: 0xc2 })), { mime: 'image/jpeg', width: 64, height: 48 });
  assert.deepEqual(readImageHeader(png({ width: 300, height: 200 })), { mime: 'image/png', width: 300, height: 200 });
});

test('readImageHeader checks an announcement against the real bytes', () => {
  const bytes = png({ width: 30, height: 20 });
  const announced = { mime: 'image/png', bytes: bytes.length, w: 30, h: 20 };
  assert.equal(readImageHeader(bytes, announced).width, 30);
  for (const lie of [{ w: 31 }, { h: 19 }, { mime: 'image/jpeg' }, { bytes: bytes.length + 1 }]) {
    assert.throws(() => readImageHeader(bytes, { ...announced, ...lie }), code('MISMATCH'));
  }
});

test('readImageHeader refuses trailing bytes, truncation, APNG and over-cap sizes', () => {
  assert.throws(() => readImageHeader(jpeg({ trailing: [0] })), code('TRAILING_BYTES'));
  assert.throws(() => readImageHeader(png({ trailing: [0] })), code('TRAILING_BYTES'));
  assert.throws(() => readImageHeader(jpeg().slice(0, -2)), code('TRUNCATED'));
  assert.throws(() => readImageHeader(png().slice(0, -12)), code('TRUNCATED'));
  assert.throws(() => readImageHeader(png({ extra: chunk('acTL', [...u32(2), ...u32(0)]) })), code('ANIMATED'));
  assert.throws(() => readImageHeader(jpeg({ frames: 2 })), code('FORMAT'));
  assert.throws(() => readImageHeader(jpeg({ width: MEDIA_MAX_SIDE + 1, height: 10 })), code('TOO_LARGE'));
  assert.throws(() => readImageHeader(png({ width: 1600, height: 1600 })), code('TOO_LARGE'));
  assert.ok(1600 * 1250 <= MEDIA_MAX_PIXELS);
  assert.equal(readImageHeader(png({ width: 1600, height: 1250 })).height, 1250);
  assert.throws(() => readImageHeader(png({ width: 0, height: 10 })), code('TOO_LARGE'));
});

test('readImageHeader refuses other formats', () => {
  const others = [
    new Uint8Array([...ascii('GIF89a'), 1, 0, 1, 0]),
    new Uint8Array([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBPVP8 ')]),
    new Uint8Array(ascii('<svg xmlns="http://www.w3.org/2000/svg"/>')),
    new Uint8Array([0, 0, 0, 0x1c, ...ascii('ftypavif')]),
    new Uint8Array(),
  ];
  for (const bytes of others) assert.throws(() => readImageHeader(bytes), code('FORMAT'));
  assert.throws(() => readImageHeader('not bytes'), code('NOT_BYTES'));
});

test('sealMedia round-trips a 100 KB blob and its length is paddedLength of the plaintext', async () => {
  const raw = generateMediaKey();
  const key = await aesKey(raw);
  const bytes = new Uint8Array(100_000);
  for (let at = 0; at < bytes.length; at += 65_536) crypto.getRandomValues(bytes.subarray(at, at + 65_536));
  const fixedTail = () => 7;
  const wire = await sealMedia(raw, { mime: 'image/jpeg', bytes }, fixedTail);
  assert.equal(wire.length, MESSAGE_OVERHEAD_BYTES + paddedLength(5 + bytes.length + 1, fixedTail));
  const opened = await openMedia(raw, wire);
  assert.equal(opened.mime, 'image/jpeg');
  assert.deepEqual(opened.bytes, bytes);
});

test('a media blob never opens as a message, and a message never opens as media', async () => {
  const raw = generateMediaKey();
  const key = await aesKey(raw);
  const media = await sealMedia(raw, { mime: 'image/png', bytes: png() });
  await assert.rejects(openMessage(key, media));
  const message = await sealMessage(key, buildPayload('hello', 1_800_000_000));
  await assert.rejects(openMedia(raw, message), code('SEALED_INVALID'));
  assert.equal(MEDIA_AAD, 'phoenician/media/1');
});

test('openMedia refuses another key, tampering, bad structure and oversize input', async () => {
  const raw = generateMediaKey();
  const key = await aesKey(raw);
  const wire = await sealMedia(raw, { mime: 'image/png', bytes: png() });
  await assert.rejects(openMedia(generateMediaKey(), wire), code('SEALED_INVALID'));
  const tampered = wire.slice();
  tampered[20] ^= 1;
  await assert.rejects(openMedia(raw, tampered), code('SEALED_INVALID'));
  await assert.rejects(openMedia(raw, new Uint8Array(MEDIA_MAX_BYTES.tox * 2)), code('TOO_LARGE'));
  const badType = await sealBytes(key, new Uint8Array([9, 0, 0, 0, 1, 0xaa, 0x80, 0]), MEDIA_AAD);
  await assert.rejects(openMedia(raw, badType), code('SEALED_INVALID'));
  const badPadding = await sealBytes(key, new Uint8Array([1, 0, 0, 0, 1, 0xaa, 0x80, 1]), MEDIA_AAD);
  await assert.rejects(openMedia(raw, badPadding), code('SEALED_INVALID'));
  const overlong = await sealBytes(key, new Uint8Array([1, 0, 0, 0, 9, 0xaa, 0x80, 0]), MEDIA_AAD);
  await assert.rejects(openMedia(raw, overlong), code('SEALED_INVALID'));
});

test('sealMedia refuses unknown types, empty and oversize blobs', async () => {
  const raw = generateMediaKey();
  const key = await aesKey(raw);
  await assert.rejects(sealMedia(raw, { mime: 'image/webp', bytes: new Uint8Array(4) }), code('FORMAT'));
  await assert.rejects(sealMedia(raw, { mime: 'image/png', bytes: new Uint8Array() }), code('TOO_LARGE'));
  await assert.rejects(sealMedia(raw, { mime: 'image/png', bytes: new Uint8Array(MEDIA_MAX_BYTES.tox + 1) }), code('TOO_LARGE'));
});

test('sealBytes binds the additional data', async () => {
  const raw = generateMediaKey();
  const key = await aesKey(raw);
  const wire = await sealBytes(key, new Uint8Array([1, 2, 3]), 'label-a');
  assert.deepEqual(await openBytes(key, wire, 'label-a'), new Uint8Array([1, 2, 3]));
  await assert.rejects(openBytes(key, wire, 'label-b'));
  await assert.rejects(openBytes(key, wire.slice(0, MESSAGE_OVERHEAD_BYTES), 'label-a'));
});

test('frames round-trip and mediaFrameKind classifies them', () => {
  const id = newMediaId();
  assert.match(id, /^[A-Za-z0-9_-]{22}$/);
  const k = generateMediaKey();
  const announce = { id, mime: 'image/jpeg', bytes: 4000, w: 640, h: 480, k };
  const announceText = encodeAnnounce(announce);
  assert.equal(announceText, `m1{"t":"a","id":"${id}","mime":"image/jpeg","bytes":4000,"w":640,"h":480,"k":"${toBase64(k)}"}`);
  assert.deepEqual(decodeAnnounce(announceText), announce);
  assert.deepEqual(decodeFetch(encodeFetch({ id })), { id });
  const data = crypto.getRandomValues(new Uint8Array(100));
  assert.deepEqual(decodePiece(encodePiece({ id, i: 1, n: 2, data })), { id, i: 1, n: 2, data });
  assert.equal(mediaFrameKind(announceText), 'announce');
  assert.equal(mediaFrameKind(encodeFetch({ id })), 'fetch');
  assert.equal(mediaFrameKind(encodePiece({ id, i: 0, n: 1, data })), 'piece');
  assert.equal(mediaFrameKind('hello'), null);
  assert.equal(mediaFrameKind('m1 is a motorway'), null);
  assert.equal(mediaFrameKind('m1[]'), null);
  assert.throws(() => decodeFetch(announceText), code('FRAME_INVALID'));
});

test('frames with bad JSON, unknown or missing keys or bad values throw MediaError', () => {
  const id = newMediaId();
  const bad = [
    'm1{not json',
    'm1{"t":"g"',
    `m1{"t":"z","id":"${id}"}`,
    ...['"constructor"', '"toString"', '"__proto__"', '"hasOwnProperty"', '["g"]', '["x"]', '["q"]', '7', 'null']
      .map((tag) => `m1{"t":${tag},"id":"${id}"}`),
    `m1{"t":"g","id":"${id}","extra":1}`,
    `m1{"t":"g","id":"${id}","__proto__":{}}`,
    'm1{"t":"g"}',
    'm1{"t":"g","id":"short"}',
    `m1{"t":"a","id":"${id}","mime":"image/gif","bytes":10,"w":1,"h":1}`,
    `m1{"t":"a","id":"${id}","mime":"image/png","bytes":1.5,"w":1,"h":1}`,
    `m1{"t":"a","id":"${id}","mime":"image/png","bytes":10,"w":1600,"h":1600}`,
    `m1{"t":"a","id":"${id}","mime":"image/png","bytes":${MEDIA_MAX_BYTES.tox + 1},"w":1,"h":1}`,
    `m1{"t":"p","id":"${id}","i":1,"n":1,"data":"AAAA"}`,
    `m1{"t":"p","id":"${id}","i":0,"n":${MEDIA_TEXT_MAX_PIECES + 1},"data":"AAAA"}`,
    `m1{"t":"p","id":"${id}","i":0,"n":2,"data":"AAAA"}`,
    `m1{"t":"p","id":"${id}","i":0,"n":1,"data":"AB=="}`,
    `m1{"t":"p","id":"${id}","i":0,"n":1,"data":"<b>"}`,
    `m1{"t":"p","id":"${id}","i":0,"n":1,"data":""}`,
    `m1{"t":"g","id":"${id}","pad":"${'x'.repeat(5000)}"}`,
  ];
  for (const text of bad) assert.throws(() => mediaFrameKind(text), code('FRAME_INVALID'), text.slice(0, 80));
  assert.throws(() => encodeFetch({ id: 'nope' }), code('FRAME_INVALID'));
  assert.throws(() => encodeAnnounce({ id, mime: 'image/svg+xml', bytes: 1, w: 1, h: 1, k: generateMediaKey() }), code('FRAME_INVALID'));
});

const ID_ONLY_KINDS = [
  { kind: 'export', tag: 'x', encode: encodeExport, decode: decodeExport },
  { kind: 'request', tag: 'q', encode: encodeExportRequest, decode: decodeExportRequest },
  { kind: 'fetch', tag: 'g', encode: encodeFetch, decode: decodeFetch },
];

for (const { kind, tag, encode, decode } of ID_ONLY_KINDS.slice(0, 2)) {
  test(`the ${kind} frame round-trips its id and is classified as ${kind}`, () => {
    const id = newMediaId();
    const text = encode({ id });
    assert.deepEqual(decode(text), { id });
    assert.equal(mediaFrameKind(text), kind);
  });

  test(`the ${kind} frame is refused by every other decoder, and its decoder refuses theirs`, () => {
    const id = newMediaId();
    const text = encode({ id });
    for (const other of ID_ONLY_KINDS.filter((o) => o.kind !== kind)) {
      assert.throws(() => other.decode(text), code('FRAME_INVALID'), other.kind);
      assert.throws(() => decode(other.encode({ id })), code('FRAME_INVALID'), other.kind);
    }
    assert.throws(() => decodeAnnounce(text), code('FRAME_INVALID'));
    assert.throws(() => decodePiece(text), code('FRAME_INVALID'));
  });

  test(`the ${kind} frame with an extra key, no id, a bad id or the announce tag is refused`, () => {
    const id = newMediaId();
    const bad = [
      `m1{"t":"${tag}","id":"${id}","mime":"image/png"}`,
      `m1{"t":"${tag}","id":"${id}","to":"someone"}`,
      `m1{"t":"${tag}"}`,
      `m1{"t":"${tag}","id":"short"}`,
      `m1{"t":"${tag}","id":7}`,
      `m1{"t":"${tag}","id":"${id}="}`,
      `m1{"t":"${tag.toUpperCase()}","id":"${id}"}`,
      `m1{"t":"a","id":"${id}"}`,
    ];
    for (const text of bad) {
      assert.throws(() => mediaFrameKind(text), code('FRAME_INVALID'), text);
      assert.throws(() => decode(text), code('FRAME_INVALID'), text);
    }
    assert.throws(() => encode({ id: 'nope' }), code('FRAME_INVALID'));
    assert.throws(() => encode({}), code('FRAME_INVALID'));
    assert.throws(() => encode(), code('FRAME_INVALID'));
    assert.deepEqual(decode(encode({ id, mime: 'image/png' })), { id });
  });
}

test('splitIntoPieces cuts full pieces and a shorter last one, up to the piece cap', () => {
  const bytes = crypto.getRandomValues(new Uint8Array(MEDIA_TEXT_MAX_BYTES.bluesky));
  const pieces = splitIntoPieces(bytes, MEDIA_TEXT_MAX_BYTES.bluesky);
  assert.equal(pieces.length, 4);
  assert.ok(pieces.every((p) => p.length === MEDIA_TEXT_PIECE_BYTES));
  const id = newMediaId();
  const texts = pieces.map((data, i) => encodePiece({ id, i, n: pieces.length, data }));
  assert.ok(texts.every((t) => new TextEncoder().encode(t).length <= 4096));
  const rejoined = texts.map(decodePiece).flatMap((p) => [...p.data]);
  assert.deepEqual(new Uint8Array(rejoined), bytes);
  assert.deepEqual(splitIntoPieces(new Uint8Array(2049)).map((p) => p.length), [2048, 1]);
  assert.throws(() => splitIntoPieces(new Uint8Array(MEDIA_TEXT_MAX_BYTES.bluesky + 1), MEDIA_TEXT_MAX_BYTES.bluesky), code('TOO_LARGE'));
  assert.equal(splitIntoPieces(new Uint8Array(MEDIA_TEXT_MAX_BYTES.simplex)).length, MEDIA_TEXT_MAX_PIECES);
  assert.equal(MEDIA_TEXT_MAX_PIECES, 32);
  assert.throws(() => splitIntoPieces(new Uint8Array(MEDIA_TEXT_MAX_BYTES.simplex + 1)), code('TOO_LARGE'));
  assert.throws(() => splitIntoPieces(new Uint8Array()), code('TOO_LARGE'));
  assert.equal(toBase64(pieces[0]).length, 2732);
});

function pngOfSize(size) {
  const base = png().length;
  const filler = size - base - 12;
  return png({ extra: chunk('tEXt', new Array(filler).fill(0x41)) });
}

function announceFor(bytes, id = newMediaId()) {
  const { width, height, mime } = readImageHeader(bytes);
  return { id, mime, bytes: bytes.length, w: width, h: height, k: generateMediaKey() };
}

function pieceFrames(bytes, id, pieceBytes) {
  const pieces = splitIntoPieces(bytes, undefined, pieceBytes);
  return pieces.map((data, i) => ({ id, i, n: pieces.length, data }));
}

test('the piece collector joins 32 pieces in either order and hands the image over once', () => {
  const bytes = pngOfSize(MEDIA_TEXT_MAX_BYTES.simplex);
  assert.equal(bytes.length, MEDIA_TEXT_MAX_BYTES.simplex);
  for (const reverse of [false, true]) {
    const collector = createPieceCollector({ maxBytes: MEDIA_TEXT_MAX_BYTES.simplex });
    const announce = announceFor(bytes);
    assert.deepEqual(collector.announce('c1', announce), { accepted: true, dropped: null });
    const frames = pieceFrames(bytes, announce.id);
    if (reverse) frames.reverse();
    const statuses = frames.map((f) => collector.add('c1', f).status);
    assert.equal(statuses.at(-1), 'complete');
    assert.ok(statuses.slice(0, -1).every((s) => s === 'partial'));
    const taken = collector.take('c1', announce.id);
    assert.deepEqual(taken.bytes, bytes);
    assert.equal(taken.mime, 'image/png');
    assert.equal(collector.take('c1', announce.id), null);
  }
});

test('the piece collector refuses bad pieces and keeps peers apart', () => {
  const bytes = pngOfSize(5000);
  const collector = createPieceCollector({ maxBytes: MEDIA_TEXT_MAX_BYTES.bluesky });
  const announce = announceFor(bytes);
  collector.announce('c1', announce);
  const [first, second, third] = pieceFrames(bytes, announce.id);
  assert.equal(collector.add('c2', first).status, 'unknown');
  assert.equal(collector.add('c1', { ...first, id: newMediaId() }).status, 'unknown');
  assert.equal(collector.add('c1', first).status, 'partial');
  assert.equal(collector.add('c1', first).status, 'duplicate');
  assert.equal(collector.add('c1', { ...second, n: 2 }).status, 'invalid');
  assert.equal(collector.add('c1', second).status, 'unknown');
  collector.announce('c1', announce);
  assert.equal(collector.add('c1', { ...third, i: 3 }).status, 'invalid');
});

test('the piece collector drops a set whose bytes do not match the announcement', () => {
  const bytes = pngOfSize(5000);
  const collector = createPieceCollector({ maxBytes: MEDIA_TEXT_MAX_BYTES.bluesky });
  const announce = { ...announceFor(bytes), w: 63 };
  collector.announce('c1', announce);
  const statuses = pieceFrames(bytes, announce.id).map((f) => collector.add('c1', f).status);
  assert.equal(statuses.at(-1), 'invalid');
  assert.equal(collector.take('c1', announce.id), null);
});

test('the piece collector refuses an announcement over its byte cap and needs a cap', () => {
  const collector = createPieceCollector({ maxBytes: MEDIA_TEXT_MAX_BYTES.bluesky });
  const big = announceFor(pngOfSize(MEDIA_TEXT_MAX_BYTES.bluesky + 1));
  assert.deepEqual(collector.announce('c1', big), { accepted: false, dropped: null });
  assert.throws(() => createPieceCollector(), code('NOT_CONFIGURED'));
});

test('piece sizes are per network and the default stays 2,048', () => {
  assert.equal(MEDIA_TEXT_PIECE_BYTES, 2048);
  assert.deepEqual(MEDIA_TEXT_PIECE_BYTES_FOR, { bluesky: 2048, simplex: 3000 });
  assert.ok(Object.isFrozen(MEDIA_TEXT_PIECE_BYTES_FOR));
  assert.equal(MEDIA_TEXT_MAX_PIECES, 32);
  assert.throws(() => splitIntoPieces(new Uint8Array(10), undefined, 2500), code('NOT_CONFIGURED'));
  assert.throws(() => createPieceCollector({ maxBytes: MEDIA_TEXT_MAX_BYTES.simplex, pieceBytes: 3001 }), code('NOT_CONFIGURED'));
});

test('splitIntoPieces at 3,000 bytes cuts 64 KB into 22 pieces that rejoin', () => {
  const bytes = crypto.getRandomValues(new Uint8Array(MEDIA_TEXT_MAX_BYTES.simplex));
  const pieces = splitIntoPieces(bytes, MEDIA_TEXT_MAX_BYTES.simplex, MEDIA_TEXT_PIECE_BYTES_FOR.simplex);
  assert.equal(pieces.length, 22);
  assert.ok(pieces.slice(0, -1).every((p) => p.length === 3000));
  assert.equal(pieces.at(-1).length, MEDIA_TEXT_MAX_BYTES.simplex - 21 * 3000);
  const id = newMediaId();
  const rejoined = pieces.map((data, i) => decodePiece(encodePiece({ id, i, n: pieces.length, data }))).flatMap((p) => [...p.data]);
  assert.deepEqual(new Uint8Array(rejoined), bytes);
});

test('a full 3,000-byte piece frame fits one message and pads in the 4,096 bucket', () => {
  const frameOf = (size) => encodePiece({
    id: newMediaId(), i: MEDIA_TEXT_MAX_PIECES - 2, n: MEDIA_TEXT_MAX_PIECES, data: new Uint8Array(size),
  });
  const frameBytes = new TextEncoder().encode(frameOf(3000)).length;
  assert.ok(frameBytes <= MAX_MESSAGE_BYTES, `${frameBytes}`);
  assert.equal(bucketLength(PAYLOAD_HEADER_BYTES + frameBytes + 1), 4096);
});

test('the frame check refuses a 3,001-byte piece', () => {
  const id = newMediaId();
  const data = toBase64(new Uint8Array(3001));
  for (const [i, n] of [[0, 1], [0, 2], [1, 2]]) {
    const text = `m1{"t":"p","id":"${id}","i":${i},"n":${n},"data":"${data}"}`;
    assert.ok(new TextEncoder().encode(text).length <= MAX_MESSAGE_BYTES);
    assert.throws(() => mediaFrameKind(text), code('FRAME_INVALID'));
  }
  assert.throws(() => encodePiece({ id, i: 0, n: 1, data: new Uint8Array(3001) }), code('FRAME_INVALID'));
  assert.equal(decodePiece(encodePiece({ id, i: 0, n: 2, data: new Uint8Array(3000) })).data.length, 3000);
});

test('a 3,000-byte piece collector joins 64 KB in either order', () => {
  const bytes = pngOfSize(MEDIA_TEXT_MAX_BYTES.simplex);
  for (const reverse of [false, true]) {
    const collector = createPieceCollector({ maxBytes: MEDIA_TEXT_MAX_BYTES.simplex, pieceBytes: MEDIA_TEXT_PIECE_BYTES_FOR.simplex });
    const announce = announceFor(bytes);
    collector.announce('c1', announce);
    const frames = pieceFrames(bytes, announce.id, MEDIA_TEXT_PIECE_BYTES_FOR.simplex);
    assert.equal(frames.length, 22);
    if (reverse) frames.reverse();
    const statuses = frames.map((f) => collector.add('c1', f).status);
    assert.equal(statuses.at(-1), 'complete');
    assert.ok(statuses.slice(0, -1).every((s) => s === 'partial'));
    assert.deepEqual(collector.take('c1', announce.id).bytes, bytes);
  }
});

test('a collector refuses pieces cut for the other network', () => {
  const bytes = pngOfSize(MEDIA_TEXT_MAX_BYTES.bluesky);
  const bluesky = createPieceCollector({ maxBytes: MEDIA_TEXT_MAX_BYTES.bluesky, pieceBytes: MEDIA_TEXT_PIECE_BYTES_FOR.bluesky });
  const blueskyAnnounce = announceFor(bytes);
  bluesky.announce('c1', blueskyAnnounce);
  const n = Math.ceil(bytes.length / 2048);
  assert.equal(bluesky.add('c1', { id: blueskyAnnounce.id, i: 0, n, data: bytes.slice(0, 3000) }).status, 'invalid');
  bluesky.announce('c1', blueskyAnnounce);
  assert.equal(bluesky.add('c1', { id: blueskyAnnounce.id, i: n - 1, n, data: bytes.slice(0, 3000) }).status, 'invalid');

  const simplex = createPieceCollector({ maxBytes: MEDIA_TEXT_MAX_BYTES.simplex, pieceBytes: MEDIA_TEXT_PIECE_BYTES_FOR.simplex });
  const simplexAnnounce = announceFor(bytes);
  simplex.announce('c1', simplexAnnounce);
  const total = Math.ceil(bytes.length / 3000);
  assert.equal(simplex.add('c1', { id: simplexAnnounce.id, i: 0, n: total, data: bytes.slice(0, 2048) }).status, 'invalid');
  simplex.announce('c1', simplexAnnounce);
  assert.equal(simplex.add('c1', { id: simplexAnnounce.id, i: total - 1, n: total, data: new Uint8Array(3001) }).status, 'invalid');
  simplex.announce('c1', simplexAnnounce);
  for (const frame of pieceFrames(bytes, simplexAnnounce.id, MEDIA_TEXT_PIECE_BYTES_FOR.bluesky).slice(0, 1)) {
    assert.equal(simplex.add('c1', frame).status, 'invalid');
  }
});

test('a fifth pending announcement drops the oldest of that peer only', () => {
  let t = 0;
  const collector = createPieceCollector({ now: () => t, maxBytes: MEDIA_TEXT_MAX_BYTES.bluesky });
  const bytes = pngOfSize(3000);
  const ids = Array.from({ length: 5 }, () => announceFor(bytes));
  collector.announce('other', ids[0]);
  ids.slice(0, 4).forEach((a, i) => { t = i; collector.announce('c1', a); });
  t = 10;
  const result = collector.announce('c1', ids[4]);
  assert.deepEqual(result, { accepted: true, dropped: ids[0].id });
  assert.equal(collector.add('c1', pieceFrames(bytes, ids[0].id)[0]).status, 'unknown');
  assert.equal(collector.add('other', pieceFrames(bytes, ids[0].id)[0]).status, 'partial');
});

test('the piece collector expires sets after the timeout and drop/clear remove them', () => {
  let t = 0;
  const collector = createPieceCollector({ now: () => t, timeoutMs: 1000, maxBytes: MEDIA_TEXT_MAX_BYTES.bluesky });
  const bytes = pngOfSize(5000);
  const a = announceFor(bytes);
  collector.announce('c1', a);
  collector.add('c1', pieceFrames(bytes, a.id)[0]);
  t = 1000;
  assert.deepEqual(collector.expire(), []);
  t = 1001;
  assert.deepEqual(collector.expire(), [{ peer: 'c1', id: a.id }]);
  const b = announceFor(bytes);
  collector.announce('c1', b);
  collector.announce('c2', b);
  collector.drop('c1');
  assert.equal(collector.add('c1', pieceFrames(bytes, b.id)[0]).status, 'unknown');
  assert.equal(collector.add('c2', pieceFrames(bytes, b.id)[0]).status, 'partial');
  collector.clear();
  assert.equal(collector.add('c2', pieceFrames(bytes, b.id)[1]).status, 'unknown');
});

test('generateMediaKey returns 32 fresh random bytes, and an image round-trips under it', async () => {
  assert.equal(MEDIA_KEY_BYTES, 32);
  const key = generateMediaKey();
  assert.ok(key instanceof Uint8Array);
  assert.equal(key.length, 32);
  assert.notDeepEqual(generateMediaKey(), key);
  const bytes = png();
  const wire = await sealMedia(key, { mime: 'image/png', bytes });
  assert.deepEqual(await openMedia(key, wire), { mime: 'image/png', bytes });
  const { k } = decodeAnnounce(encodeAnnounce({ ...announceFor(bytes), k: key }));
  assert.deepEqual(await openMedia(k, wire), { mime: 'image/png', bytes });
});

test('a wrong key is SEALED_INVALID; a key that is not 32 bytes or a CryptoKey is KEY_INVALID', async () => {
  const key = generateMediaKey();
  const wire = await sealMedia(key, { mime: 'image/png', bytes: png() });
  const oneBitOff = key.slice();
  oneBitOff[0] ^= 1;
  await assert.rejects(openMedia(oneBitOff, wire), code('SEALED_INVALID'));
  await assert.rejects(openMedia(generateMediaKey(), wire), code('SEALED_INVALID'));
  for (const bad of [key.slice(0, 31), new Uint8Array(33), new Uint8Array(0), [...key], toBase64(key), await aesKey(key), null, undefined]) {
    await assert.rejects(sealMedia(bad, { mime: 'image/png', bytes: png() }), code('KEY_INVALID'));
    await assert.rejects(openMedia(bad, wire), code('KEY_INVALID'));
  }
});

test('an announce without k, with a short or long k, or with non-canonical base64 is FRAME_INVALID', () => {
  const id = newMediaId();
  const head = `m1{"t":"a","id":"${id}","mime":"image/png","bytes":10,"w":1,"h":1`;
  const good = toBase64(generateMediaKey());
  assert.equal(good.length, 44);
  assert.deepEqual(decodeAnnounce(`${head},"k":"${good}"}`).k, fromBase64(good));
  const canonicalZero = toBase64(new Uint8Array(32));
  const nonCanonical = `${canonicalZero.slice(0, 42)}B=`;
  assert.deepEqual(fromBase64(nonCanonical), new Uint8Array(32));
  const bad = [
    `${head}}`,
    `${head},"k":""}`,
    `${head},"k":"${toBase64(new Uint8Array(31))}"}`,
    `${head},"k":"${toBase64(new Uint8Array(33))}"}`,
    `${head},"k":"${toBase64(new Uint8Array(16))}"}`,
    `${head},"k":"${nonCanonical}"}`,
    `${head},"k":"${good.slice(0, 43)}"}`,
    `${head},"k":"${good.replace(/.$/, '')} "}`,
    `${head},"k":"${good.replaceAll('+', '-').replaceAll('/', '_').replace('=', '')}"}`,
    `${head},"k":123}`,
    `${head},"k":null}`,
    `${head},"k":[1,2,3]}`,
    `${head},"k":"${good}","data":"AAAA"}`,
  ];
  for (const text of bad) assert.throws(() => decodeAnnounce(text), code('FRAME_INVALID'), text.slice(60));
  const fields = { id, mime: 'image/png', bytes: 10, w: 1, h: 1 };
  for (const k of [undefined, null, good, new Uint8Array(31), new Uint8Array(33), [...generateMediaKey()]]) {
    assert.throws(() => encodeAnnounce({ ...fields, k }), code('FRAME_INVALID'));
  }
  assert.throws(() => encodeFetch({ id, k: generateMediaKey() }) && decodeFetch(`m1{"t":"g","id":"${id}","k":"${good}"}`), code('FRAME_INVALID'));
});

test('the largest announce with a key is at most 160 bytes of text', () => {
  const text = encodeAnnounce({ id: newMediaId(), mime: 'image/jpeg', bytes: 262_144, w: 1600, h: 1250, k: generateMediaKey() });
  assert.ok(new TextEncoder().encode(text).length <= 160, String(text.length));
});
