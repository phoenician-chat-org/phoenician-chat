import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  sealVaultFile, openVaultFile, readVaultHeader, maskKey, VaultError, sealVaultFileFor, openVaultFileWith, VAULT_DEVICE_FILE_MAX_BYTES,
  VAULT_FILE_MAGIC, VAULT_SLOT_KIND, VAULT_BODY_KIND, VAULT_NONCE_BYTES, VAULT_FILE_MAX_BYTES,
  VAULT_MIME_TYPES, VAULT_CHUNK_BYTES, VAULT_CHUNKS_MAX, VAULT_CHUNKED_MEMORY_MAX_BYTES, chunkedBodyBytes, createChunkSealer, createChunkOpener, newChunkedFile,
  chunkedVaultHeader, chunkedDeviceHeader, openChunkedHeader, openChunkedHeaderWith,
} from '../../js/lib/vault.js';
import { createRing, tendRing } from '../../js/lib/ring.js';
import { CHAIN_SPECS, FS_EPOCH_SECONDS, FS_ORIGIN_EPOCH, keyDeletionTime, slotAt } from '../../js/lib/chain.js';
import { generateHistoryKey } from '../../js/lib/crypto.js';
import { sealMedia, openMedia, generateMediaKey, MediaError, MEDIA_SEALED_MAX_BYTES } from '../../js/core/media.js';
import { toHex, fromBase64, concatBytes, utf8Bytes } from '../../js/lib/bytes.js';
import { bucketLength } from '../../js/lib/envelope.js';
import { createSealIdentity, parseDeviceCard, encodeDeviceCard, sealIdentityOffer, parseSealRecipient } from '../../js/lib/seal.js';

const u16 = (n) => [(n >> 8) & 0xff, n & 0xff];
const u32 = (n) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));

function jpeg({ width = 64, height = 48 } = {}) {
  const app0 = [0xff, 0xe0, ...u16(16), ...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0];
  const sof = [0xff, 0xc0, ...u16(17), 8, ...u16(height), ...u16(width), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1];
  const sos = [0xff, 0xda, ...u16(12), 3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof, ...sos, 0x12, 0xff, 0x00, 0x34, 0xff, 0xd9]);
}

const chunk = (type, data = []) => [...u32(data.length), ...ascii(type), ...data, 0, 0, 0, 0];

function png({ width = 64, height = 48 } = {}) {
  return new Uint8Array([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ...chunk('IHDR', [...u32(width), ...u32(height), 8, 2, 0, 0, 0]),
    ...chunk('IDAT', [1, 2, 3, 4]),
    ...chunk('IEND'),
  ]);
}

const ORIGIN_SECONDS = FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS;
const NOW_SECONDS = ORIGIN_SECONDS + 20 * 86400 + 7 * 3600 + 1234;
const NOW_MS = NOW_SECONDS * 1000;
const H = CHAIN_SPECS.h;
const SLOT = slotAt(NOW_SECONDS, H);
const EXPIRES_AT = NOW_SECONDS + 3600;
const HEADER_BYTES = 53;
const KEY_SLOT_BYTES = 60;
const FIELD_BOUNDARIES = [0, 4, 5, 6, 7, 15, 19, 35, 51, 53, 53 + KEY_SLOT_BYTES, 53 + KEY_SLOT_BYTES + 28];

const code = (c) => (error) => error instanceof VaultError && error.code === c;
const ring = tendRing(createRing(), NOW_SECONDS).ring;
const historyKey = generateHistoryKey();

const expiring = (bytes = jpeg(), mime = 'image/jpeg') => sealVaultFile({ historyKey, ring, mime, bytes, cls: 'h', slot: SLOT, expiresAt: EXPIRES_AT });
const nonExpiring = (bytes = jpeg(), mime = 'image/jpeg') => sealVaultFile({ historyKey, ring, mime, bytes });
const open = (file, overrides = {}) => openVaultFile({ historyKey, ring, file, now: NOW_MS, ...overrides });

test('a JPEG and a PNG round-trip, expiring and non-expiring', async () => {
  for (const [mime, bytes] of [['image/jpeg', jpeg({ width: 320, height: 200 })], ['image/png', png({ width: 30, height: 20 })]]) {
    const timed = await expiring(bytes, mime);
    assert.deepEqual(await open(timed), { mime, bytes, cls: 'h', expiresAt: EXPIRES_AT }, mime);
    const plain = await nonExpiring(bytes, mime);
    assert.deepEqual(await open(plain), { mime, bytes, cls: null, expiresAt: 0 }, mime);
    assert.deepEqual(await open(plain, { ring: null, now: NOW_MS + 365 * 86400 * 1000 }), { mime, bytes, cls: null, expiresAt: 0 });
  }
});

test('readVaultHeader gives the public fields', async () => {
  const header = readVaultHeader(await expiring());
  assert.equal(header.slotKind, VAULT_SLOT_KIND.vaultV2);
  assert.equal(header.bodyKind, VAULT_BODY_KIND.media);
  assert.equal(header.cls, 'h');
  assert.equal(header.slot, SLOT);
  assert.equal(header.expiresAt, EXPIRES_AT);
  assert.equal(header.fileId.length, 16);
  assert.deepEqual({ ...readVaultHeader(await nonExpiring()), fileId: null }, { slotKind: 4, bodyKind: 1, cls: null, slot: 0, expiresAt: 0, fileId: null });
});

test('maskKey twice gives the key back, and null without the ring key', async () => {
  const key = generateMediaKey();
  const nonce = new Uint8Array(VAULT_NONCE_BYTES).fill(7);
  const masked = await maskKey(ring, 'h', SLOT, nonce, key);
  assert.notEqual(toHex(masked), toHex(key));
  assert.equal(toHex(await maskKey(ring, 'h', SLOT, nonce, masked)), toHex(key));
  assert.equal(await maskKey(ring, 'h', SLOT + 10_000, nonce, key), null);
  assert.equal(await maskKey(null, 'h', SLOT, nonce, key), null);
  await assert.rejects(maskKey(ring, 'h', SLOT, nonce, new Uint8Array(31)), TypeError);
});

test('another history key is WRONG_VAULT', async () => {
  await assert.rejects(open(await expiring(), { historyKey: generateHistoryKey() }), code('WRONG_VAULT'));
  await assert.rejects(open(await nonExpiring(), { historyKey: generateHistoryKey() }), code('WRONG_VAULT'));
});

test('the ring key removed by a tend past its deletion time is EXPIRED, also before the header expiry', async () => {
  const file = await sealVaultFile({ historyKey, ring, mime: 'image/jpeg', bytes: jpeg(), cls: 'h', slot: SLOT, expiresAt: 0 });
  const tended = tendRing(ring, keyDeletionTime(SLOT, H)).ring;
  assert.ok(!(String(SLOT) in tended.keys.h));
  await assert.rejects(open(file, { ring: tended }), code('EXPIRED'));
  await assert.rejects(open(await expiring(), { ring: tended }), code('EXPIRED'));
  await assert.rejects(sealVaultFile({ historyKey, ring: tended, mime: 'image/jpeg', bytes: jpeg(), cls: 'h', slot: SLOT }), code('EXPIRED'));
});

test('now past expiresAt with the ring key present is EXPIRED', async () => {
  const file = await expiring();
  assert.ok((await open(file, { now: EXPIRES_AT * 1000 + 999 })).bytes);
  await assert.rejects(open(file, { now: (EXPIRES_AT + 1) * 1000 }), code('EXPIRED'));
});

test('each flipped header or key-slot byte gives a VaultError, never bytes', async () => {
  for (const make of [expiring, nonExpiring]) {
    const file = await make();
    for (let at = 0; at < HEADER_BYTES + KEY_SLOT_BYTES; at++) {
      const bad = file.slice();
      bad[at] ^= 0xff;
      await assert.rejects(open(bad), (error) => error instanceof VaultError, `byte ${at}`);
    }
    const body = file.slice();
    body[body.length - 1] ^= 1;
    await assert.rejects(open(body), code('CORRUPT'));
  }
});

test('a file truncated at every field boundary is CORRUPT', async () => {
  const file = await expiring();
  for (const at of FIELD_BOUNDARIES) {
    await assert.rejects(open(file.slice(0, at)), code('CORRUPT'), `at ${at}`);
    assert.throws(() => readVaultHeader(file.slice(0, at)), code('CORRUPT'), `header at ${at}`);
  }
  await assert.rejects(open(file.slice(0, file.length - 1)), code('CORRUPT'));
  await assert.rejects(open('PHV1'), code('CORRUPT'));
});

test('an unknown slotKind or bodyKind is NEWER_VERSION; 0, an unknown class and an expiring recipient file CORRUPT', async () => {
  const file = await expiring();
  const withByte = (at, value) => { const bad = file.slice(); bad[at] = value; return bad; };
  await assert.rejects(open(withByte(4, 5)), code('NEWER_VERSION'));
  await assert.rejects(open(withByte(4, VAULT_SLOT_KIND.recipient)), code('CORRUPT'));
  await assert.rejects(open(withByte(5, 4)), code('NEWER_VERSION'));
  await assert.rejects(open(withByte(4, 0)), code('CORRUPT'));
  await assert.rejects(open(withByte(5, 0)), code('CORRUPT'));
  await assert.rejects(open(withByte(6, 4)), code('CORRUPT'));
  assert.throws(() => readVaultHeader(withByte(4, 5)), code('NEWER_VERSION'));
  assert.throws(() => readVaultHeader(withByte(5, 4)), code('NEWER_VERSION'));
});

test('an oversized file is TOO_LARGE before any key work', async () => {
  const file = await expiring();
  const big = new Uint8Array(VAULT_FILE_MAX_BYTES + 1);
  big.set(file);
  await assert.rejects(open(big, { historyKey: generateHistoryKey() }), code('TOO_LARGE'));
  assert.equal(VAULT_FILE_MAX_BYTES, HEADER_BYTES + KEY_SLOT_BYTES + MEDIA_SEALED_MAX_BYTES);
});

test('two seals of one image differ in fileId, mask nonce, key slot and body', async () => {
  const [a, b] = [await expiring(), await expiring()];
  assert.notEqual(toHex(a.slice(19, 35)), toHex(b.slice(19, 35)));
  assert.notEqual(toHex(a.slice(35, 51)), toHex(b.slice(35, 51)));
  assert.notEqual(toHex(a.slice(53, 113)), toHex(b.slice(53, 113)));
  assert.notEqual(toHex(a.slice(113)), toHex(b.slice(113)));
  assert.deepEqual([...a.slice(0, 4)], VAULT_FILE_MAGIC);
});

test('a media blob never opens as a vault file and the reverse', async () => {
  const key = generateMediaKey();
  const blob = await sealMedia(key, { mime: 'image/jpeg', bytes: jpeg() });
  await assert.rejects(open(blob), code('CORRUPT'));
  await assert.rejects(openMedia(key, await nonExpiring()), (error) => error instanceof MediaError);
});

test('sealVaultFile refuses bad input', async () => {
  await assert.rejects(sealVaultFile({ historyKey: new Uint8Array(31), ring, mime: 'image/jpeg', bytes: jpeg() }), TypeError);
  await assert.rejects(sealVaultFile({ historyKey, ring, mime: 'image/png', bytes: jpeg() }), RangeError);
  await assert.rejects(sealVaultFile({ historyKey, ring, mime: 'image/jpeg', bytes: jpeg(), slot: 5 }), RangeError);
  await assert.rejects(sealVaultFile({ historyKey, ring, mime: 'image/jpeg', bytes: jpeg(), expiresAt: 5 }), RangeError);
  await assert.rejects(sealVaultFile({ historyKey, ring, mime: 'image/jpeg', bytes: jpeg(), cls: 'x', slot: SLOT }), RangeError);
  await assert.rejects(sealVaultFile({ historyKey, ring, mime: 'image/jpeg', bytes: jpeg(), cls: 'h', slot: -1 }), RangeError);
  await assert.rejects(sealVaultFile({ historyKey, ring, mime: 'image/jpeg', bytes: new Uint8Array([1, 2, 3]) }), MediaError);
});

const VIEWER = ['phoenician-view', '--image', '{PHV_FILE}'];

async function device(purpose = VIEWER) {
  const identity = await createSealIdentity();
  const offer = parseSealRecipient(await sealIdentityOffer(identity));
  return { identity, card: parseDeviceCard(encodeDeviceCard({ offer, label: 'PHV_FILE', purpose })) };
}

test('a file sealed for a device opens with that identity and the card\'s command, and nowhere else', async () => {
  const { identity, card } = await device();
  const image = png();
  const file = await sealVaultFileFor({ card, mime: 'image/png', bytes: image });
  assert.ok(file.length <= VAULT_DEVICE_FILE_MAX_BYTES);
  const header = readVaultHeader(file);
  assert.deepEqual([header.slotKind, header.cls, header.expiresAt, header.label, header.purpose], [VAULT_SLOT_KIND.recipientV2, null, 0, 'PHV_FILE', VIEWER]);
  const opened = await openVaultFileWith({ identity, file, argv: VIEWER });
  assert.deepEqual([opened.mime, [...opened.bytes], opened.label], ['image/png', [...image], 'PHV_FILE']);
  await assert.rejects(openVaultFileWith({ identity, file, argv: ['cat', '{PHV_FILE}'] }), code('SCOPE_MISMATCH'));
  const other = await device();
  await assert.rejects(openVaultFileWith({ identity: other.identity, file, argv: VIEWER }), code('WRONG_RECIPIENT'));
  await assert.rejects(openVaultFile({ historyKey: generateHistoryKey(), ring: createRing(), file, now: NOW_MS }), code('WRONG_VAULT'));
  const profileFile = await sealVaultFile({ historyKey: generateHistoryKey(), ring: null, mime: 'image/png', bytes: image });
  await assert.rejects(openVaultFileWith({ identity, file: profileFile, argv: VIEWER }), code('WRONG_RECIPIENT'));
});

test('no flipped header byte of a device file yields bytes', async () => {
  const { identity, card } = await device();
  const file = await sealVaultFileFor({ card, mime: 'image/png', bytes: png() });
  for (let at = 0; at < HEADER_BYTES; at += 1) {
    const bad = file.slice();
    bad[at] ^= 0x01;
    await assert.rejects(openVaultFileWith({ identity, file: bad, argv: VIEWER }), (error) => error instanceof VaultError, `byte ${at}`);
  }
});

const TAG_BYTES = 16;
const SEALED_CHUNK_BYTES = VAULT_CHUNK_BYTES + TAG_BYTES;
const CHUNKED_SIZES = [0, 1, VAULT_CHUNK_BYTES - 1, VAULT_CHUNK_BYTES, VAULT_CHUNK_BYTES + 1, 3 * VAULT_CHUNK_BYTES + 5];
const anyVaultError = (error) => error instanceof VaultError;
const newFileKey = () => crypto.getRandomValues(new Uint8Array(32));
const newFileId = () => crypto.getRandomValues(new Uint8Array(16));
const u64 = (n) => [...u32(Math.floor(n / 2 ** 32)), ...u32(n % 2 ** 32)];
const sameBytes = (a, b) => Buffer.from(a).equals(b);

function filler(size, seed = 1) {
  const bytes = new Uint8Array(size);
  let state = seed;
  for (let i = 0; i < size; i += 1) {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    bytes[i] = state >>> 24;
  }
  return bytes;
}

async function sealBody({ fileKey, fileId, mime, bytes, pieceBytes = 50_000 }) {
  const sealer = createChunkSealer({ fileKey, fileId, mime, size: bytes.length });
  const parts = [];
  for (let at = 0; at < bytes.length; at += pieceBytes) parts.push(await sealer.next(bytes.subarray(at, at + pieceBytes)));
  parts.push(await sealer.end());
  return concatBytes(...parts);
}

async function chunkedFile({ mime = 'application/pdf', bytes = filler(3 * VAULT_CHUNK_BYTES + 5), fileKey = newFileKey(), fileId = newFileId() } = {}) {
  const header = await chunkedVaultHeader({ historyKey, fileId, fileKey, bodyKind: VAULT_BODY_KIND.chunkedV2 });
  const body = await sealBody({ fileKey, fileId, mime, bytes });
  return { file: concatBytes(header, body), header, body, fileKey, fileId, mime, bytes };
}

const sealedChunks = (body) => Array.from(
  { length: Math.ceil(body.length / SEALED_CHUNK_BYTES) },
  (_, i) => body.subarray(i * SEALED_CHUNK_BYTES, (i + 1) * SEALED_CHUNK_BYTES),
);

function streamOf(mime, size, data, paddedBytes) {
  const stream = new Uint8Array(paddedBytes);
  stream.set([mime.length, ...ascii(mime), ...u64(size)]);
  stream.set(data, 1 + mime.length + 8);
  return stream;
}

async function handBodyKey(fileKey, fileId, usage) {
  const ikm = await crypto.subtle.importKey('raw', fileKey, 'HKDF', false, ['deriveBits']);
  const info = concatBytes(utf8Bytes('phoenician/vault/chunked/1'), fileId, Uint8Array.from(u32(65_536)));
  const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-384', salt: new Uint8Array(48), info }, ikm, 256);
  return crypto.subtle.importKey('raw', bits, { name: 'AES-GCM' }, false, [usage]);
}

const handNonce = (index, final) => Uint8Array.from([0, 0, 0, 0, 0, 0, 0, ...u32(index), final ? 1 : 0]);

async function handSeal(fileKey, fileId, stream, isFinal = (index, count) => index === count - 1) {
  const key = await handBodyKey(fileKey, fileId, 'encrypt');
  const count = Math.ceil(stream.length / 65_536);
  const sealed = [];
  for (let index = 0; index < count; index += 1) {
    const plain = stream.subarray(index * 65_536, (index + 1) * 65_536);
    sealed.push(new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: handNonce(index, isFinal(index, count)) }, key, plain)));
  }
  return concatBytes(...sealed);
}

async function handFile(stream, isFinal) {
  const fileKey = newFileKey();
  const fileId = newFileId();
  return concatBytes(await chunkedVaultHeader({ historyKey, fileId, fileKey, bodyKind: VAULT_BODY_KIND.chunkedV2 }), await handSeal(fileKey, fileId, stream, isFinal));
}

test('the chunked constants have their fixed values', () => {
  assert.deepEqual([...VAULT_MIME_TYPES], ['image/jpeg', 'image/png', 'application/pdf']);
  assert.deepEqual([VAULT_CHUNK_BYTES, VAULT_CHUNKS_MAX, VAULT_CHUNKED_MEMORY_MAX_BYTES], [65_536, 2 ** 24, 67_108_864]);
});

test('a chunked file round-trips at each size, for each type', async () => {
  for (const mime of VAULT_MIME_TYPES) {
    for (const size of CHUNKED_SIZES) {
      const made = await chunkedFile({ mime, bytes: filler(size, size + 3) });
      const opened = await open(made.file, { ring: null });
      assert.deepEqual([opened.mime, opened.cls, opened.expiresAt], [mime, null, 0], `${mime} ${size}`);
      assert.ok(sameBytes(opened.bytes, made.bytes), `${mime} ${size}`);
      assert.equal(made.body.length, chunkedBodyBytes({ mime, size }), `${mime} ${size}`);
      const header = readVaultHeader(made.file);
      assert.deepEqual(
        [header.slotKind, header.bodyKind, header.cls, header.slot, header.expiresAt, toHex(header.fileId)],
        [VAULT_SLOT_KIND.vaultV2, VAULT_BODY_KIND.chunkedV2, null, 0, 0, toHex(made.fileId)],
      );
    }
  }
});

test('the sealer gives the same body whatever the size of the pieces it is fed', async () => {
  const bytes = filler(2 * VAULT_CHUNK_BYTES + 777);
  const [fileKey, fileId] = [newFileKey(), newFileId()];
  const bodies = [];
  for (const pieceBytes of [1000, VAULT_CHUNK_BYTES, bytes.length]) bodies.push(await sealBody({ fileKey, fileId, mime: 'image/png', bytes, pieceBytes }));
  assert.ok(sameBytes(bodies[0], bodies[1]));
  assert.ok(sameBytes(bodies[0], bodies[2]));
});

test('a body sealed by hand from the documented bytes opens, and the sealer body opens by hand', async () => {
  const data = filler(VAULT_CHUNK_BYTES + 100, 9);
  const stream = streamOf('application/pdf', data.length, data, bucketLength(1 + 15 + 8 + data.length));
  const opened = await open(await handFile(stream));
  assert.equal(opened.mime, 'application/pdf');
  assert.ok(sameBytes(opened.bytes, data));

  const [fileKey, fileId] = [newFileKey(), newFileId()];
  const body = await sealBody({ fileKey, fileId, mime: 'application/pdf', bytes: data });
  assert.equal(body.length, stream.length + 2 * TAG_BYTES);
  const key = await handBodyKey(fileKey, fileId, 'decrypt');
  const plain = [];
  for (const [index, chunk] of sealedChunks(body).entries()) {
    plain.push(new Uint8Array(await crypto.subtle.decrypt({ name: 'AES-GCM', iv: handNonce(index, index === 1) }, key, chunk)));
  }
  assert.ok(sameBytes(concatBytes(...plain), stream));
});

test('a sealed chunk is 65,552 bytes and the last one is at most that', async () => {
  const { body } = await chunkedFile();
  const chunks = sealedChunks(body);
  assert.equal(chunks.length, 4);
  assert.ok(chunks.slice(0, -1).every((chunk) => chunk.length === 65_552));
  assert.ok(chunks.at(-1).length < 65_552);
  const whole = await sealBody({ fileKey: newFileKey(), fileId: newFileId(), mime: 'image/png', bytes: filler(VAULT_CHUNK_BYTES - 18) });
  assert.equal(whole.length, 65_552);
});

test('a body cut at a chunk boundary is refused', async () => {
  const { header, body } = await chunkedFile();
  for (let kept = 1; kept < 4; kept += 1) {
    await assert.rejects(open(concatBytes(header, body.subarray(0, kept * SEALED_CHUNK_BYTES))), code('CORRUPT'), `${kept} chunks`);
  }
  await assert.rejects(open(concatBytes(header, body.subarray(SEALED_CHUNK_BYTES))), code('CORRUPT'));
  await assert.rejects(open(concatBytes(header, body.subarray(0, body.length - 1))), code('CORRUPT'));
  await assert.rejects(open(concatBytes(header, body, new Uint8Array(1))), code('CORRUPT'));
  await assert.rejects(open(concatBytes(header, body, body.subarray(0, SEALED_CHUNK_BYTES))), code('CORRUPT'));
});

test('two chunks swapped, or one repeated, are refused', async () => {
  const { header, body } = await chunkedFile();
  const chunks = sealedChunks(body);
  for (const order of [[1, 0, 2, 3], [0, 2, 1, 3], [0, 1, 1, 3], [0, 0, 2, 3]]) {
    await assert.rejects(open(concatBytes(header, ...order.map((i) => chunks[i]))), code('CORRUPT'), order.join());
  }
});

test('a chunk from another file is refused, also under the same file key', async () => {
  const bytes = filler(3 * VAULT_CHUNK_BYTES + 5);
  const mine = await chunkedFile({ bytes });
  const other = await chunkedFile({ bytes });
  const sameKey = await chunkedFile({ bytes, fileKey: mine.fileKey });
  for (const foreign of [other, sameKey]) {
    for (let index = 0; index < 4; index += 1) {
      const chunks = sealedChunks(mine.body);
      chunks[index] = sealedChunks(foreign.body)[index];
      await assert.rejects(open(concatBytes(mine.header, ...chunks)), code('CORRUPT'), `chunk ${index}`);
    }
    await assert.rejects(open(concatBytes(mine.header, foreign.body)), code('CORRUPT'));
  }
});

test('a body longer or shorter than the size sealed in chunk 0 is refused', async () => {
  const data = filler(VAULT_CHUNK_BYTES, 4);
  data[data.length - 1] = 7;
  const mime = 'image/jpeg';
  const right = bucketLength(1 + mime.length + 8 + data.length);
  assert.ok(sameBytes((await open(await handFile(streamOf(mime, data.length, data, right)))).bytes, data));
  for (const paddedBytes of [right + 2048, right + VAULT_CHUNK_BYTES, right + 1, right + 32]) {
    await assert.rejects(open(await handFile(streamOf(mime, data.length, data, paddedBytes))), code('CORRUPT'), `${paddedBytes}`);
  }
  await assert.rejects(open(await handFile(streamOf(mime, data.length, data.subarray(0, 65_000), right - 2048))), code('CORRUPT'));
  for (const size of [data.length + 5000, data.length - 1, 10, 2 ** 40, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(open(await handFile(streamOf(mime, size, data, right))), code('CORRUPT'), `size ${size}`);
  }
  const huge = streamOf(mime, 0, data, right);
  huge.set(new Uint8Array(8).fill(0xff), 1 + mime.length);
  await assert.rejects(open(await handFile(huge)), code('CORRUPT'));
});

test('padding that is not zero, a wrong final flag and an unknown type in chunk 0 are refused', async () => {
  const data = filler(VAULT_CHUNK_BYTES + 9, 5);
  const mime = 'image/png';
  const right = bucketLength(1 + mime.length + 8 + data.length);
  const dirty = streamOf(mime, data.length, data, right);
  dirty[right - 1] = 1;
  await assert.rejects(open(await handFile(dirty)), code('CORRUPT'));
  const clean = streamOf(mime, data.length, data, right);
  await assert.rejects(open(await handFile(clean, () => false)), code('CORRUPT'));
  await assert.rejects(open(await handFile(clean, () => true)), code('CORRUPT'));
  for (const type of ['text/html', 'image/gif', 'IMAGE/PNG', '']) {
    const stream = streamOf(type, 100, data.subarray(0, 100), bucketLength(1 + type.length + 8 + 100));
    await assert.rejects(open(await handFile(stream)), code('CORRUPT'), type);
  }
});

test('a flipped byte in any chunk is refused', async () => {
  const { header, body } = await chunkedFile();
  const spots = [];
  for (let start = 0; start < body.length; start += SEALED_CHUNK_BYTES) {
    const end = Math.min(start + SEALED_CHUNK_BYTES, body.length);
    spots.push(start, start + 30, end - TAG_BYTES - 1, end - TAG_BYTES, end - 1);
  }
  for (const at of spots) {
    const bad = body.slice();
    bad[at] ^= 0x01;
    await assert.rejects(open(concatBytes(header, bad)), code('CORRUPT'), `byte ${at}`);
  }
});

test('no flipped header or key-slot byte of a chunked file yields bytes', async () => {
  const { file } = await chunkedFile({ bytes: filler(300) });
  for (let at = 0; at < HEADER_BYTES + KEY_SLOT_BYTES; at += 1) {
    const bad = file.slice();
    bad[at] ^= 0xff;
    await assert.rejects(open(bad), anyVaultError, `byte ${at}`);
  }
});

test('one chunk opens given its index once chunk 0 has opened, and under no other index', async () => {
  const made = await chunkedFile();
  const chunks = sealedChunks(made.body);
  const stream = streamOf(made.mime, made.bytes.length, made.bytes, made.body.length - 4 * TAG_BYTES);
  for (const index of [2, 3, 0, 1]) {
    const opener = createChunkOpener({ fileKey: made.fileKey, fileId: made.fileId, bodyBytes: made.body.length, bodyKind: VAULT_BODY_KIND.chunkedV2 });
    if (index !== 0) {
      await assert.rejects(opener.open(index, chunks[index]), `chunk ${index} before chunk 0`);
      await opener.open(0, chunks[0]);
    }
    const plain = await opener.open(index, chunks[index]);
    assert.ok(sameBytes(plain, stream.subarray(index * VAULT_CHUNK_BYTES, (index + 1) * VAULT_CHUNK_BYTES)), `chunk ${index}`);
    for (const wrong of [0, 1, 2, 3, 4, -1, 1.5, 2 ** 32 + index].filter((other) => other !== index)) {
      await assert.rejects(opener.open(wrong, chunks[index]), code('CORRUPT'), `chunk ${index} as ${wrong}`);
    }
  }
});

test('the opener gives the type, the size and where the data starts once chunk 0 has opened', async () => {
  const made = await chunkedFile({ mime: 'image/jpeg', bytes: filler(70_000) });
  const chunks = sealedChunks(made.body);
  const opener = createChunkOpener({ fileKey: made.fileKey, fileId: made.fileId, bodyBytes: made.body.length, bodyKind: VAULT_BODY_KIND.chunkedV2 });
  assert.throws(() => opener.head());
  await assert.rejects(opener.open(1, chunks[1]));
  assert.throws(() => opener.head());
  const first = await opener.open(0, chunks[0]);
  const { mime, size, dataAt } = opener.head();
  assert.deepEqual(opener.head(), { mime: 'image/jpeg', size: 70_000, dataAt: 1 + 'image/jpeg'.length + 8 });
  const stream = concatBytes(first, await opener.open(1, chunks[1]));
  assert.equal(mime, 'image/jpeg');
  assert.ok(sameBytes(stream.subarray(dataAt, dataAt + size), made.bytes));
  assert.ok(stream.subarray(dataAt + size).every((byte) => byte === 0));
});

test('a body cut to fewer chunks gives no bytes from any chunk of a new opener', async () => {
  const made = await chunkedFile({ bytes: filler(4 * VAULT_CHUNK_BYTES + 100) });
  const chunks = sealedChunks(made.body);
  assert.equal(chunks.length, 5);
  for (const kept of [3, 4]) {
    const bodyBytes = kept * SEALED_CHUNK_BYTES;
    for (let index = 0; index < kept; index += 1) {
      const opener = createChunkOpener({ fileKey: made.fileKey, fileId: made.fileId, bodyBytes, bodyKind: VAULT_BODY_KIND.chunkedV2 });
      await assert.rejects(opener.open(index, chunks[index]), `${kept} kept, chunk ${index} first`);
    }
    const opener = createChunkOpener({ fileKey: made.fileKey, fileId: made.fileId, bodyBytes, bodyKind: VAULT_BODY_KIND.chunkedV2 });
    await assert.rejects(opener.open(0, chunks[0]), code('CORRUPT'));
    for (let index = 1; index < kept; index += 1) {
      await assert.rejects(opener.open(index, chunks[index]), `${kept} kept, chunk ${index} after chunk 0`);
    }
    assert.throws(() => opener.head());
  }
});

test('newChunkedFile gives a fresh file key and file id each time', async () => {
  const [a, b] = [newChunkedFile(), newChunkedFile()];
  assert.deepEqual([a.fileKey.length, a.fileId.length], [32, 16]);
  assert.ok(a.fileKey instanceof Uint8Array && a.fileId instanceof Uint8Array);
  assert.notEqual(toHex(a.fileKey), toHex(b.fileKey));
  assert.notEqual(toHex(a.fileId), toHex(b.fileId));
  const bytes = filler(500);
  const made = await chunkedFile({ bytes, ...a });
  assert.ok(sameBytes((await open(made.file)).bytes, bytes));
});

async function chunkKeystreams({ fileKey, fileId, body }) {
  const opener = createChunkOpener({ fileKey, fileId, bodyBytes: body.length, bodyKind: VAULT_BODY_KIND.chunkedV2 });
  const streams = [];
  for (const [index, sealed] of sealedChunks(body).entries()) {
    const plain = await opener.open(index, sealed);
    streams.push(toHex(sealed.subarray(0, plain.length).map((byte, i) => byte ^ plain[i])));
  }
  return streams;
}

test('a file key never seals two bodies: no chunk keystream repeats within a body, across fresh files, or under one file key with another file id', async () => {
  const bytes = filler(3 * VAULT_CHUNK_BYTES + 5);
  const first = newChunkedFile();
  const files = [
    { ...first, bytes },
    { ...first, fileId: newFileId(), bytes },
    { ...newChunkedFile(), bytes },
    { ...newChunkedFile(), bytes },
    { ...newChunkedFile(), bytes: filler(100) },
  ];
  const bodies = [];
  for (const file of files) bodies.push({ ...file, body: await sealBody({ ...file, mime: 'application/pdf' }) });
  const streams = [];
  for (const made of bodies) streams.push(...await chunkKeystreams(made));
  assert.equal(streams.length, 4 * 4 + 1);
  assert.equal(new Set(streams).size, streams.length);
});

test('an opener refuses a body length no sealer gives, and a chunk of the wrong length', async () => {
  const [fileKey, fileId] = [newFileKey(), newFileId()];
  for (const bodyBytes of [0, 16, 17, 47, SEALED_CHUNK_BYTES + 16, SEALED_CHUNK_BYTES + 1, -1, 1.5, VAULT_CHUNKS_MAX * SEALED_CHUNK_BYTES + 48, Number.NaN]) {
    assert.throws(() => createChunkOpener({ fileKey, fileId, bodyBytes, bodyKind: VAULT_BODY_KIND.chunkedV2 }), code('CORRUPT'), `${bodyBytes}`);
  }
  const made = await chunkedFile();
  const opener = createChunkOpener({ fileKey: made.fileKey, fileId: made.fileId, bodyBytes: made.body.length, bodyKind: VAULT_BODY_KIND.chunkedV2 });
  const chunks = sealedChunks(made.body);
  await assert.rejects(opener.open(0, chunks[0].subarray(0, 65_551)), code('CORRUPT'));
  await opener.open(0, chunks[0]);
  await assert.rejects(opener.open(3, chunks[0]), code('CORRUPT'));
  await assert.rejects(opener.open(1, chunks[1].subarray(1)), code('CORRUPT'));
  await assert.rejects(opener.open(0, 'chunk'), code('CORRUPT'));
  assert.throws(() => createChunkOpener({ fileKey: new Uint8Array(31), fileId, bodyBytes: made.body.length, bodyKind: VAULT_BODY_KIND.chunkedV2 }), TypeError);
  assert.throws(() => createChunkOpener({ fileKey, fileId: new Uint8Array(15), bodyBytes: made.body.length, bodyKind: VAULT_BODY_KIND.chunkedV2 }), TypeError);
});

test('two plaintext sizes in one padding bucket give the same body size, and the next bucket another', async () => {
  const bodies = [];
  for (const size of [100_000, 100_001, 104_000]) bodies.push((await chunkedFile({ bytes: filler(size) })).body.length);
  assert.equal(bodies[0], bodies[1]);
  assert.equal(bodies[0], chunkedBodyBytes({ mime: 'application/pdf', size: 100_000 }));
  assert.notEqual(bodies[0], bodies[2]);
});

test('chunkedBodyBytes is the length the sealer emits, around bucket edges and for each type', async () => {
  const edges = [32, 64, 1000, 1024, 2048, 4096, 65_536, 67_584, 131_072, 200_704];
  for (const mime of VAULT_MIME_TYPES) {
    const head = 1 + mime.length + 8;
    const sizes = new Set([0, 1]);
    for (const edge of edges) {
      for (let off = -3; off <= 3; off += 1) {
        for (const size of [edge + off, edge - head + off]) if (size >= 0) sizes.add(size);
      }
    }
    for (const size of sizes) {
      const { fileKey, fileId } = newChunkedFile();
      const body = await sealBody({ fileKey, fileId, mime, bytes: new Uint8Array(size), pieceBytes: 70_000 });
      assert.equal(chunkedBodyBytes({ mime, size }), body.length, `${mime} ${size}`);
    }
  }
});

test('the padding is bucketLength of the head and the data, and goes on past 2^32', () => {
  for (const mime of VAULT_MIME_TYPES) {
    const head = 1 + mime.length + 8;
    for (let length = head; length < 2 ** 31; length = Math.floor(length * 1.07) + 1) {
      for (const size of [length - head, length - head + 1]) {
        const padded = bucketLength(head + size);
        assert.equal(chunkedBodyBytes({ mime, size }), padded + Math.ceil(padded / VAULT_CHUNK_BYTES) * TAG_BYTES, `${mime} ${size}`);
      }
    }
  }
  const mime = 'image/png';
  const head = 1 + mime.length + 8;
  assert.equal(chunkedBodyBytes({ mime, size: 2 ** 40 - 5 - head }), 2 ** 40 + VAULT_CHUNKS_MAX * TAG_BYTES);
  assert.equal(chunkedBodyBytes({ mime, size: 2 ** 33 + 1 - head }), 2 ** 33 + 2 ** 27 + ((2 ** 33 + 2 ** 27) / VAULT_CHUNK_BYTES) * TAG_BYTES);
  for (const size of [-1, 1.5, 2 ** 40, Number.NaN, '100', undefined]) assert.throws(() => chunkedBodyBytes({ mime, size }), RangeError, `${size}`);
  for (const type of ['text/html', '', undefined]) assert.throws(() => chunkedBodyBytes({ mime: type, size: 10 }), RangeError, `${type}`);
  assert.throws(() => chunkedBodyBytes(100));
  assert.throws(() => chunkedBodyBytes());
});

test('the sealer refuses an unknown type, a wrong size and bad keys', async () => {
  const [fileKey, fileId] = [newFileKey(), newFileId()];
  for (const mime of ['text/html', 'image/gif', 'application/zip', '', undefined]) {
    assert.throws(() => createChunkSealer({ fileKey, fileId, mime, size: 10 }), RangeError, `${mime}`);
  }
  for (const size of [-1, 1.5, 2 ** 40, Number.NaN]) assert.throws(() => createChunkSealer({ fileKey, fileId, mime: 'image/png', size }), RangeError, `${size}`);
  assert.throws(() => createChunkSealer({ fileKey: new Uint8Array(16), fileId, mime: 'image/png', size: 10 }), TypeError);
  assert.throws(() => createChunkSealer({ fileKey, fileId: new Uint8Array(8), mime: 'image/png', size: 10 }), TypeError);
  const short = createChunkSealer({ fileKey, fileId, mime: 'image/png', size: 10 });
  await short.next(new Uint8Array(9));
  await assert.rejects(short.end(), RangeError);
  const long = createChunkSealer({ fileKey, fileId, mime: 'image/png', size: 10 });
  await assert.rejects(long.next(new Uint8Array(11)), RangeError);
  await assert.rejects(long.next('0123456789'), TypeError);
  const done = createChunkSealer({ fileKey, fileId, mime: 'image/png', size: 0 });
  await done.end();
  await assert.rejects(done.end());
  await assert.rejects(done.next(new Uint8Array(0)));
});

test('an expiring header with a chunked body is CORRUPT', async () => {
  const timed = await expiring();
  timed[5] = VAULT_BODY_KIND.chunked;
  await assert.rejects(open(timed), code('CORRUPT'));
  assert.throws(() => readVaultHeader(timed), code('CORRUPT'));
  const { file, header } = await chunkedFile({ bytes: filler(300) });
  for (const [at, value] of [[6, 1], [14, 1], [18, 1]]) {
    const bad = file.slice();
    bad[at] = value;
    await assert.rejects(open(bad), code('CORRUPT'), `byte ${at}`);
    assert.throws(() => readVaultHeader(bad), code('CORRUPT'), `byte ${at}`);
    const badHeader = header.slice();
    badHeader[at] = value;
    await assert.rejects(openChunkedHeader({ historyKey, header: badHeader }), code('CORRUPT'), `header byte ${at}`);
  }
});

test('the same body opens under a vault slot and under a recipient slot without sealing again', async () => {
  const { identity, card } = await device();
  const made = await chunkedFile({ mime: 'image/png', bytes: filler(VAULT_CHUNK_BYTES + 1234) });
  const deviceHeader = await chunkedDeviceHeader({ card, fileId: made.fileId, fileKey: made.fileKey, bodyKind: VAULT_BODY_KIND.chunkedV2 });
  const deviceFile = concatBytes(deviceHeader, made.body);

  const viaVault = await open(made.file);
  const viaDevice = await openVaultFileWith({ identity, file: deviceFile, argv: VIEWER });
  assert.deepEqual([viaDevice.mime, viaDevice.label], ['image/png', 'PHV_FILE']);
  assert.ok(sameBytes(viaDevice.bytes, made.bytes));
  assert.ok(sameBytes(viaVault.bytes, made.bytes));

  const described = readVaultHeader(deviceFile);
  assert.deepEqual(
    [described.slotKind, described.bodyKind, described.cls, described.expiresAt, described.label, described.purpose],
    [VAULT_SLOT_KIND.recipientV2, VAULT_BODY_KIND.chunkedV2, null, 0, 'PHV_FILE', VIEWER],
  );

  const fromDevice = await openChunkedHeaderWith({ identity, header: deviceHeader, argv: VIEWER });
  assert.deepEqual([toHex(fromDevice.fileId), toHex(fromDevice.fileKey), fromDevice.label], [toHex(made.fileId), toHex(made.fileKey), 'PHV_FILE']);
  const rewrapped = await chunkedVaultHeader({ historyKey, fileId: fromDevice.fileId, fileKey: fromDevice.fileKey, bodyKind: fromDevice.bodyKind });
  assert.ok(sameBytes((await open(concatBytes(rewrapped, made.body))).bytes, made.bytes));

  await assert.rejects(openVaultFileWith({ identity, file: deviceFile, argv: ['cat', '{PHV_FILE}'] }), code('SCOPE_MISMATCH'));
  await assert.rejects(openVaultFileWith({ identity: (await device()).identity, file: deviceFile, argv: VIEWER }), code('WRONG_RECIPIENT'));
  await assert.rejects(openVaultFileWith({ identity, file: made.file, argv: VIEWER }), code('WRONG_RECIPIENT'));
  await assert.rejects(open(deviceFile), code('WRONG_VAULT'));
  await assert.rejects(open(made.file, { historyKey: generateHistoryKey() }), code('WRONG_VAULT'));
});

test('a chunked header opens to its file id and file key, and only as a whole chunked header of that slot', async () => {
  const { identity, card } = await device();
  const made = await chunkedFile({ bytes: filler(300) });
  const opened = await openChunkedHeader({ historyKey, header: made.header });
  assert.deepEqual([toHex(opened.fileId), toHex(opened.fileKey)], [toHex(made.fileId), toHex(made.fileKey)]);
  const cardText = encodeDeviceCard({ offer: { publicKey: card.publicKey, kemPublicKey: card.kemPublicKey }, label: card.label, purpose: card.purpose });
  const deviceHeader = await chunkedDeviceHeader({ card: cardText, fileId: made.fileId, fileKey: made.fileKey, bodyKind: VAULT_BODY_KIND.chunkedV2 });
  assert.equal(toHex((await openChunkedHeaderWith({ identity, header: deviceHeader, argv: VIEWER })).fileKey), toHex(made.fileKey));

  await assert.rejects(openChunkedHeader({ historyKey: generateHistoryKey(), header: made.header }), code('WRONG_VAULT'));
  await assert.rejects(openChunkedHeader({ historyKey, header: deviceHeader }), code('WRONG_VAULT'));
  await assert.rejects(openChunkedHeaderWith({ identity, header: made.header, argv: VIEWER }), code('WRONG_RECIPIENT'));
  await assert.rejects(openChunkedHeaderWith({ identity, header: deviceHeader, argv: ['cat'] }), code('SCOPE_MISMATCH'));
  await assert.rejects(openChunkedHeader({ historyKey, header: made.file }), code('CORRUPT'));
  await assert.rejects(openChunkedHeader({ historyKey, header: made.header.subarray(0, made.header.length - 1) }), code('CORRUPT'));
  await assert.rejects(openChunkedHeaderWith({ identity, header: concatBytes(deviceHeader, new Uint8Array(1)), argv: VIEWER }), code('CORRUPT'));
  const media = await nonExpiring();
  await assert.rejects(openChunkedHeader({ historyKey, header: media.subarray(0, HEADER_BYTES + KEY_SLOT_BYTES) }), code('CORRUPT'));
  const deviceMedia = await sealVaultFileFor({ card, mime: 'image/png', bytes: png() });
  const deviceMediaHeader = deviceMedia.subarray(0, HEADER_BYTES + ((deviceMedia[51] << 8) | deviceMedia[52]));
  await assert.rejects(openChunkedHeaderWith({ identity, header: deviceMediaHeader, argv: VIEWER }), code('CORRUPT'));
  for (let at = 0; at < made.header.length; at += 1) {
    const bad = made.header.slice();
    bad[at] ^= 0xff;
    await assert.rejects(openChunkedHeader({ historyKey, header: bad }), anyVaultError, `byte ${at}`);
  }
  await assert.rejects(chunkedVaultHeader({ historyKey, fileId: new Uint8Array(15), fileKey: made.fileKey, bodyKind: VAULT_BODY_KIND.chunkedV2 }), TypeError);
  await assert.rejects(chunkedVaultHeader({ historyKey, fileId: made.fileId, fileKey: new Uint8Array(33), bodyKind: VAULT_BODY_KIND.chunkedV2 }), TypeError);
  await assert.rejects(chunkedDeviceHeader({ card, fileId: made.fileId, fileKey: new Uint8Array(31), bodyKind: VAULT_BODY_KIND.chunkedV2 }), TypeError);
});

test('a media body does not open as a chunked one and the reverse', async () => {
  const media = await nonExpiring();
  media[5] = VAULT_BODY_KIND.chunked;
  await assert.rejects(open(media), anyVaultError);
  const { file } = await chunkedFile({ bytes: filler(300) });
  file[5] = VAULT_BODY_KIND.media;
  await assert.rejects(open(file), anyVaultError);
});

test('a chunked file over the in-memory limit is TOO_LARGE before any key work', async () => {
  const { identity, card } = await device();
  const made = await chunkedFile({ bytes: filler(300) });
  const big = new Uint8Array(VAULT_CHUNKED_MEMORY_MAX_BYTES + 1);
  big.set(made.file);
  await assert.rejects(open(big, { historyKey: generateHistoryKey() }), code('TOO_LARGE'));
  await assert.rejects(open(big), code('TOO_LARGE'));
  big.set(await chunkedDeviceHeader({ card, fileId: made.fileId, fileKey: made.fileKey, bodyKind: VAULT_BODY_KIND.chunkedV2 }));
  await assert.rejects(openVaultFileWith({ identity: (await device()).identity, file: big, argv: VIEWER }), code('TOO_LARGE'));
  await assert.rejects(openVaultFileWith({ identity, file: big, argv: VIEWER }), code('TOO_LARGE'));
});

test('a chunked file larger than a media file opens in memory', async () => {
  const bytes = filler(VAULT_DEVICE_FILE_MAX_BYTES + 1, 11);
  const { file } = await chunkedFile({ mime: 'image/jpeg', bytes });
  assert.ok(sameBytes((await open(file)).bytes, bytes));
});

test('a media file still opens beside chunked ones', async () => {
  const image = jpeg({ width: 320, height: 200 });
  assert.deepEqual(await open(await nonExpiring(image)), { mime: 'image/jpeg', bytes: image, cls: null, expiresAt: 0 });
  assert.deepEqual(await open(await expiring(image)), { mime: 'image/jpeg', bytes: image, cls: 'h', expiresAt: EXPIRES_AT });
  const { identity, card } = await device();
  const file = await sealVaultFileFor({ card, mime: 'image/png', bytes: png() });
  assert.deepEqual([...(await openVaultFileWith({ identity, file, argv: VIEWER })).bytes], [...png()]);
});
