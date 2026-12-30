import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import nodeCrypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  sealVaultFile, openVaultFile, readVaultHeader, maskKey, deadlineMaskKey, remaskKey, sealVaultFileFor, openVaultFileWith, VaultError,
  VAULT_SLOT_KIND, VAULT_BODY_KIND, createChunkSealer, createChunkOpener, newChunkedFile,
  chunkedVaultHeader, chunkedDeviceHeader, openChunkedHeader, openChunkedHeaderWith,
} from '../../js/lib/vault.js';
import { createRing, tendRing } from '../../js/lib/ring.js';
import { CHAIN_SPECS, FS_EPOCH_SECONDS, FS_ORIGIN_EPOCH, slotAt } from '../../js/lib/chain.js';
import { generateHistoryKey } from '../../js/lib/crypto.js';
import { openMedia, sealMedia } from '../../js/core/media.js';
import { DEADLINE_KEY } from '../../js/lib/deadline.js';
import { createSealIdentity, sealIdentityOffer, parseSealRecipient, encodeDeviceCard, openSecret } from '../../js/lib/seal.js';
import { fromBase64, concatBytes } from '../../js/lib/bytes.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const fixture = (name) => JSON.parse(fs.readFileSync(path.join(root, 'test/fixtures', name), 'utf8'));
const V384 = fixture('phv1-sha384.json');
const V256 = fixture('phv1-sha256.json');
const V1 = fixture('seal-v1.json');

const HEADER_AAD_BYTES = 51;
const KEY_SLOT_AT = 53;
const CHUNK_BYTES = 65_536;
const VIEWER = ['phoenician-view', '--image', '{PHV_FILE}'];
const NOW_SECONDS = FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS + 20 * 86400 + 7 * 3600 + 1234;
const SLOT = slotAt(NOW_SECONDS, CHAIN_SPECS.h);
const ring = tendRing(createRing(), NOW_SECONDS).ring;

const code = (c) => (error) => error instanceof VaultError && error.code === c;
const keySlotOf = (file) => file.slice(KEY_SLOT_AT, KEY_SLOT_AT + ((file[51] << 8) | file[52]));
const bodyOf = (file) => file.slice(KEY_SLOT_AT + ((file[51] << 8) | file[52]));
const u32 = (n) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const pngChunk = (type, data = []) => [...u32(data.length), ...ascii(type), ...data, 0, 0, 0, 0];
const png = () => new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ...pngChunk('IHDR', [...u32(30), ...u32(20), 8, 2, 0, 0, 0]), ...pngChunk('IDAT', [1, 2, 3, 4]), ...pngChunk('IEND'),
]);

const referenceHkdf = (ikm, label, ...parts) => new Uint8Array(nodeCrypto.hkdfSync('sha384', ikm, Buffer.alloc(48), Buffer.concat([Buffer.from(label), ...parts]), 32));
const referenceHkdf256 = (ikm, label, ...parts) => new Uint8Array(nodeCrypto.hkdfSync('sha256', ikm, Buffer.alloc(32), Buffer.concat([Buffer.from(label), ...parts]), 32));
const slotBytes = (slot) => { const bytes = Buffer.alloc(8); bytes.writeBigUInt64BE(BigInt(slot)); return bytes; };
const lending = (key) => async () => ({ status: DEADLINE_KEY, key });

function referenceGcmOpen(key, nonce, sealed, aad) {
  const decipher = nodeCrypto.createDecipheriv('aes-256-gcm', key, nonce);
  if (aad) decipher.setAAD(aad);
  decipher.setAuthTag(sealed.subarray(sealed.length - 16));
  return new Uint8Array(Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]));
}

function referenceVaultSlot(historyKey, file) {
  const fileId = file.subarray(19, 35);
  const slot = keySlotOf(file);
  return referenceGcmOpen(referenceHkdf(historyKey, 'phoenician/vault/1', fileId), slot.subarray(0, 12), slot.subarray(12), file.subarray(0, HEADER_AAD_BYTES));
}

function referenceChunk(fileKey, fileId, index, final, sealed) {
  const key = referenceHkdf(fileKey, 'phoenician/vault/chunked/1', fileId, Buffer.from(u32(CHUNK_BYTES)));
  return referenceGcmOpen(key, Uint8Array.from([0, 0, 0, 0, 0, 0, 0, ...u32(index), final ? 1 : 0]), sealed);
}

async function device() {
  const identity = await createSealIdentity();
  const offer = parseSealRecipient(await sealIdentityOffer(identity));
  return { identity, card: encodeDeviceCard({ offer, label: 'PHV_FILE', purpose: VIEWER }) };
}

const kindsOf = (bytes) => [bytes[4], bytes[5]];

test('the SHA-384 kinds have their numbers', () => {
  assert.deepEqual({ ...VAULT_SLOT_KIND }, { vault: 1, recipient: 2, recipientV2: 3, vaultV2: 4 });
  assert.deepEqual({ ...VAULT_BODY_KIND }, { media: 1, chunked: 2, chunkedV2: 3 });
});

test('the 48-byte zero salt is the same HKDF-SHA-384 as no salt', () => {
  const ikm = Buffer.alloc(32, 9);
  assert.deepEqual(nodeCrypto.hkdfSync('sha384', ikm, Buffer.alloc(48), 'x', 32), nodeCrypto.hkdfSync('sha384', ikm, Buffer.alloc(0), 'x', 32));
});

test('every new file is written under a SHA-384 kind', async () => {
  const historyKey = generateHistoryKey();
  const { card } = await device();
  const { fileKey, fileId } = newChunkedFile();
  assert.deepEqual(kindsOf(await sealVaultFile({ historyKey, mime: 'image/png', bytes: png() })), [VAULT_SLOT_KIND.vaultV2, VAULT_BODY_KIND.media]);
  assert.deepEqual(kindsOf(await sealVaultFile({ historyKey, ring, mime: 'image/png', bytes: png(), cls: 'h', slot: SLOT })), [VAULT_SLOT_KIND.vaultV2, VAULT_BODY_KIND.media]);
  assert.deepEqual(kindsOf(await sealVaultFileFor({ card, mime: 'image/png', bytes: png() })), [VAULT_SLOT_KIND.recipientV2, VAULT_BODY_KIND.media]);
  const bodyKind = VAULT_BODY_KIND.chunkedV2;
  assert.deepEqual(kindsOf(await chunkedVaultHeader({ historyKey, fileId, fileKey, bodyKind })), [VAULT_SLOT_KIND.vaultV2, VAULT_BODY_KIND.chunkedV2]);
  assert.deepEqual(kindsOf(await chunkedDeviceHeader({ card, fileId, fileKey, bodyKind })), [VAULT_SLOT_KIND.recipientV2, VAULT_BODY_KIND.chunkedV2]);
});

test('the fixed SHA-384 vector opens: a profile file, a chunked file and a device file', async () => {
  const historyKey = fromBase64(V384.historyKey);
  const media = fromBase64(V384.vaultMediaFile);
  assert.deepEqual(await openVaultFile({ historyKey, file: media }), { mime: 'image/png', bytes: fromBase64(V384.png), cls: null, expiresAt: 0 });

  const header = fromBase64(V384.chunkedHeader);
  const body = fromBase64(V384.chunkedBody);
  assert.deepEqual(await openVaultFile({ historyKey, file: concatBytes(header, body) }), { mime: 'application/pdf', bytes: fromBase64(V384.pdf), cls: null, expiresAt: 0 });
  const opened = await openChunkedHeader({ historyKey, header });
  assert.deepEqual([opened.fileKey, opened.fileId, opened.bodyKind], [fromBase64(V384.chunkedFileKey), fromBase64(V384.chunkedFileId), VAULT_BODY_KIND.chunkedV2]);
  const opener = createChunkOpener({ fileKey: opened.fileKey, fileId: opened.fileId, bodyBytes: body.length, bodyKind: opened.bodyKind });
  await opener.open(0, body);
  assert.equal(opener.head().size, fromBase64(V384.pdf).length);

  const deviceFile = fromBase64(V384.deviceFile);
  const fromDevice = await openVaultFileWith({ identity: V384.identity, file: deviceFile, argv: V384.argv });
  assert.deepEqual([fromDevice.mime, fromDevice.bytes, fromDevice.label], ['image/png', fromBase64(V384.png), 'PHV_FILE']);
});

test('a reference opener on node:crypto HKDF-SHA-384 opens what the new code seals', async () => {
  const historyKey = generateHistoryKey();
  const image = png();
  const plain = await sealVaultFile({ historyKey, mime: 'image/png', bytes: image });
  assert.deepEqual((await openMedia(referenceVaultSlot(historyKey, plain), bodyOf(plain))).bytes, image);

  const timed = await sealVaultFile({ historyKey, ring, mime: 'image/png', bytes: image, cls: 'h', slot: SLOT });
  const fileKey = await maskKey(ring, 'h', SLOT, timed.subarray(35, 51), referenceVaultSlot(historyKey, timed));
  assert.deepEqual((await openMedia(fileKey, bodyOf(timed))).bytes, image);

  const chunked = newChunkedFile();
  const data = new Uint8Array(CHUNK_BYTES + 10).fill(7);
  const sealer = createChunkSealer({ ...chunked, mime: 'application/pdf', size: data.length });
  const body = concatBytes(await sealer.next(data), await sealer.end());
  const first = referenceChunk(chunked.fileKey, chunked.fileId, 0, false, body.subarray(0, CHUNK_BYTES + 16));
  const last = referenceChunk(chunked.fileKey, chunked.fileId, 1, true, body.subarray(CHUNK_BYTES + 16));
  assert.deepEqual(concatBytes(first, last).subarray(24, 24 + data.length), data);

  const { identity, card } = await device();
  const deviceFile = await sealVaultFileFor({ card, mime: 'image/png', bytes: image });
  const { secret } = await openSecret({ identity, record: keySlotOf(deviceFile), argv: VIEWER });
  const bodyKey = referenceHkdf(secret, 'phoenician/vault/recipient/1', deviceFile.subarray(0, HEADER_AAD_BYTES));
  assert.deepEqual((await openMedia(bodyKey, bodyOf(deviceFile))).bytes, image);
});

test('the fixed vector re-derives with the reference opener', async () => {
  const historyKey = fromBase64(V384.historyKey);
  const media = fromBase64(V384.vaultMediaFile);
  assert.deepEqual(referenceVaultSlot(historyKey, media), fromBase64(V384.vaultMediaFileKey));
  assert.deepEqual(referenceVaultSlot(historyKey, fromBase64(V384.chunkedHeader)), fromBase64(V384.chunkedFileKey));
  const stream = referenceChunk(fromBase64(V384.chunkedFileKey), fromBase64(V384.chunkedFileId), 0, true, fromBase64(V384.chunkedBody));
  assert.deepEqual(stream.subarray(24, 24 + fromBase64(V384.pdf).length), fromBase64(V384.pdf));

  const deviceFile = fromBase64(V384.deviceFile);
  const { secret } = await openSecret({ identity: V384.identity, record: keySlotOf(deviceFile), argv: V384.argv });
  assert.deepEqual(secret, fromBase64(V384.deviceFileKey));
  const bodyKey = referenceHkdf(fromBase64(V384.deviceFileKey), 'phoenician/vault/recipient/1', deviceFile.subarray(0, HEADER_AAD_BYTES));
  assert.deepEqual(await openMedia(bodyKey, bodyOf(deviceFile)), { mime: 'image/png', bytes: fromBase64(V384.png) });
});

test('the deadline-key mask is HKDF-SHA-384: the fixed vector masks, re-derives and opens', async () => {
  const deadlineKey = fromBase64(V384.deadlineKey);
  const nonce = fromBase64(V384.deadlineNonce);
  const fileKey = fromBase64(V384.deadlineFileKey);
  const slot = V384.deadlineSlot;
  const masked = await deadlineMaskKey(lending(deadlineKey), 'h', slot, nonce, fileKey);
  assert.deepEqual(masked, { status: DEADLINE_KEY, key: fromBase64(V384.deadlineMaskedKey) });
  const mask = referenceHkdf(deadlineKey, 'phoenician/v1/file-mask', nonce, slotBytes(slot));
  assert.deepEqual(fileKey.map((byte, i) => byte ^ mask[i]), fromBase64(V384.deadlineMaskedKey));

  const file = fromBase64(V384.deadlineFile);
  assert.deepEqual(referenceVaultSlot(fromBase64(V384.historyKey), file), fromBase64(V384.deadlineMaskedKey));
  const opened = await openVaultFile({ historyKey: fromBase64(V384.historyKey), keys: lending(deadlineKey), file, now: (V384.deadlineExpiresAt - 60) * 1000 });
  assert.deepEqual(opened, { mime: 'image/png', bytes: fromBase64(V384.png), cls: 'h', expiresAt: V384.deadlineExpiresAt });
});

test('remaskKey moves a ring-masked key to the SHA-384 deadline-key mask', async () => {
  const ringKey = new Uint8Array(32).fill(5);
  const slot = V384.deadlineSlot;
  const ringOf = { v: 1, id: 'vector', seen: 0, keys: { h: { [String(slot)]: Buffer.from(ringKey).toString('base64') } } };
  const nonce = fromBase64(V384.deadlineNonce);
  const fileKey = fromBase64(V384.deadlineFileKey);
  const ringMasked = await maskKey(ringOf, 'h', slot, nonce, fileKey);
  const ringMask = referenceHkdf256(ringKey, 'phoenician/ring/1', nonce, slotBytes(slot));
  assert.deepEqual(ringMasked, fileKey.map((byte, i) => byte ^ ringMask[i]));
  const moved = await remaskKey(ringOf, lending(fromBase64(V384.deadlineKey)), 'h', slot, nonce, ringMasked);
  assert.deepEqual(moved, { status: DEADLINE_KEY, key: fromBase64(V384.deadlineMaskedKey) });
});

test('a device file of slot kind 3 with a SHA-256 body key is CORRUPT', async () => {
  const { identity, card } = await device();
  const sealed = await sealVaultFileFor({ card, mime: 'image/png', bytes: png() });
  const { secret } = await openSecret({ identity, record: keySlotOf(sealed), argv: VIEWER });
  const oldBodyKey = referenceHkdf256(secret, 'phoenician/vault/recipient/1', sealed.subarray(0, HEADER_AAD_BYTES));
  const c4File = concatBytes(sealed.subarray(0, KEY_SLOT_AT + keySlotOf(sealed).length), await sealMedia(oldBodyKey, { mime: 'image/png', bytes: png() }));
  assert.deepEqual(kindsOf(c4File), [VAULT_SLOT_KIND.recipientV2, VAULT_BODY_KIND.media]);
  await assert.rejects(openVaultFileWith({ identity, file: c4File, argv: VIEWER }), code('CORRUPT'));
});

test('files the released core wrote under SHA-256 still open', async () => {
  const historyKey = fromBase64(V256.historyKey);
  const image = fromBase64(V256.png);
  const plain = fromBase64(V256.plainFile);
  const timed = fromBase64(V256.expiringFile);
  assert.deepEqual(kindsOf(plain), [VAULT_SLOT_KIND.vault, VAULT_BODY_KIND.media]);
  assert.deepEqual(await openVaultFile({ historyKey, file: plain }), { mime: 'image/png', bytes: image, cls: null, expiresAt: 0 });
  assert.deepEqual(await openVaultFile({ historyKey, ring: V256.ring, file: timed, now: V256.nowMs }), { mime: 'image/png', bytes: image, cls: 'h', expiresAt: V256.expiresAt });

  const header = fromBase64(V256.chunkedHeader);
  const body = fromBase64(V256.chunkedBody);
  assert.deepEqual(kindsOf(header), [VAULT_SLOT_KIND.vault, VAULT_BODY_KIND.chunked]);
  const pdf = { mime: 'application/pdf', bytes: fromBase64(V256.pdf), cls: null, expiresAt: 0 };
  assert.deepEqual(await openVaultFile({ historyKey, file: concatBytes(header, body) }), pdf);
  const opened = await openChunkedHeader({ historyKey, header });
  assert.equal(opened.bodyKind, VAULT_BODY_KIND.chunked);
  const opener = createChunkOpener({ fileKey: opened.fileKey, fileId: opened.fileId, bodyBytes: body.length, bodyKind: opened.bodyKind });
  await opener.open(0, body);
  assert.equal(opener.head().size, pdf.bytes.length);
  await assert.rejects(createChunkOpener({ fileKey: opened.fileKey, fileId: opened.fileId, bodyBytes: body.length, bodyKind: VAULT_BODY_KIND.chunkedV2 }).open(0, body), code('CORRUPT'));

  const deviceHeader = fromBase64(V256.chunkedDeviceHeader);
  assert.deepEqual(kindsOf(deviceHeader), [VAULT_SLOT_KIND.recipient, VAULT_BODY_KIND.chunked]);
  const fromDevice = await openChunkedHeaderWith({ identity: V1.identity, header: deviceHeader, argv: V1.argv });
  assert.deepEqual([fromDevice.fileKey, fromDevice.bodyKind], [opened.fileKey, VAULT_BODY_KIND.chunked]);
  const whole = await openVaultFileWith({ identity: V1.identity, file: concatBytes(deviceHeader, body), argv: V1.argv });
  assert.deepEqual([whole.mime, whole.bytes], [pdf.mime, pdf.bytes]);
});

test('a released chunked body moves under a new slot without sealing it again', async () => {
  const historyKey = fromBase64(V256.historyKey);
  const body = fromBase64(V256.chunkedBody);
  const { fileKey, fileId, bodyKind } = await openChunkedHeader({ historyKey, header: fromBase64(V256.chunkedHeader) });
  const newProfile = generateHistoryKey();
  const rewrapped = await chunkedVaultHeader({ historyKey: newProfile, fileId, fileKey, bodyKind });
  assert.deepEqual(kindsOf(rewrapped), [VAULT_SLOT_KIND.vaultV2, VAULT_BODY_KIND.chunked]);
  assert.deepEqual((await openVaultFile({ historyKey: newProfile, file: concatBytes(rewrapped, body) })).bytes, fromBase64(V256.pdf));
  const { identity, card } = await device();
  const forDevice = await chunkedDeviceHeader({ card, fileId, fileKey, bodyKind });
  assert.deepEqual(kindsOf(forDevice), [VAULT_SLOT_KIND.recipientV2, VAULT_BODY_KIND.chunked]);
  assert.deepEqual((await openVaultFileWith({ identity, file: concatBytes(forDevice, body), argv: VIEWER })).bytes, fromBase64(V256.pdf));
});

test('a SHA-256 slot kind with the SHA-384 chunked body is CORRUPT, and a body kind that is not chunked is refused', async () => {
  const historyKey = fromBase64(V256.historyKey);
  const file = concatBytes(fromBase64(V256.chunkedHeader), fromBase64(V256.chunkedBody));
  file[5] = VAULT_BODY_KIND.chunkedV2;
  await assert.rejects(openVaultFile({ historyKey, file }), code('CORRUPT'));
  assert.throws(() => readVaultHeader(file), code('CORRUPT'));
  const deviceFile = concatBytes(fromBase64(V256.chunkedDeviceHeader), fromBase64(V256.chunkedBody));
  deviceFile[5] = VAULT_BODY_KIND.chunkedV2;
  await assert.rejects(openVaultFileWith({ identity: V1.identity, file: deviceFile, argv: V1.argv }), code('CORRUPT'));

  const { fileKey, fileId } = newChunkedFile();
  await assert.rejects(chunkedVaultHeader({ historyKey, fileId, fileKey, bodyKind: VAULT_BODY_KIND.media }), RangeError);
  await assert.rejects(chunkedDeviceHeader({ card: (await device()).card, fileId, fileKey, bodyKind: 9 }), RangeError);
  assert.throws(() => createChunkOpener({ fileKey, fileId, bodyBytes: 80, bodyKind: VAULT_BODY_KIND.media }), RangeError);
});

test('the chunked functions take no default body kind: a caller names the kind of the body', async () => {
  const historyKey = generateHistoryKey();
  const { fileKey, fileId } = newChunkedFile();
  assert.throws(() => createChunkOpener({ fileKey, fileId, bodyBytes: CHUNK_BYTES + 16 }), RangeError);
  await assert.rejects(chunkedVaultHeader({ historyKey, fileId, fileKey }), RangeError);
  await assert.rejects(chunkedDeviceHeader({ card: (await device()).card, fileId, fileKey }), RangeError);
});

test('each kind of vault file takes a fixed number of key calls to open, and to refuse, under SHA-256 and SHA-384', async () => {
  const subtle = crypto.subtle;
  const counted = async (run) => {
    const calls = { deriveBits: 0, importKey: 0, decrypt: 0 };
    const originals = Object.fromEntries(Object.keys(calls).map((name) => [name, subtle[name]]));
    for (const name of Object.keys(calls)) subtle[name] = (...args) => { calls[name] += 1; return originals[name].apply(subtle, args); };
    let outcome;
    try {
      outcome = await run().then(() => 'ok', (error) => error.code ?? error.name);
    } finally {
      Object.assign(subtle, originals);
    }
    return { ...calls, outcome };
  };
  const historyKey = fromBase64(V256.historyKey);
  const other = generateHistoryKey();
  const at = { now: V256.nowMs };
  const plain = { old: fromBase64(V256.plainFile), new: await sealVaultFile({ historyKey, mime: 'image/png', bytes: fromBase64(V256.png) }) };
  const expiring = {
    old: fromBase64(V256.expiringFile),
    new: await sealVaultFile({ historyKey, ring: V256.ring, mime: 'image/png', bytes: fromBase64(V256.png), cls: 'h', slot: V256.slot, expiresAt: V256.expiresAt }),
  };
  const chunked = {
    old: { historyKey, file: concatBytes(fromBase64(V256.chunkedHeader), fromBase64(V256.chunkedBody)) },
    new: { historyKey: fromBase64(V384.historyKey), file: concatBytes(fromBase64(V384.chunkedHeader), fromBase64(V384.chunkedBody)) },
  };
  const opens = { deriveBits: 1, importKey: 3, decrypt: 2, outcome: 'ok' };
  const twoOpens = { deriveBits: 2, importKey: 4, decrypt: 2, outcome: 'ok' };
  const refuses = { deriveBits: 1, importKey: 2, decrypt: 1, outcome: 'WRONG_VAULT' };
  for (const age of ['old', 'new']) {
    assert.deepEqual(await counted(() => openVaultFile({ historyKey, file: plain[age] })), opens, `plain ${age}`);
    assert.deepEqual(await counted(() => openVaultFile({ historyKey: other, file: plain[age] })), refuses, `plain ${age}`);
    assert.deepEqual(await counted(() => openVaultFile({ historyKey, ring: V256.ring, file: expiring[age], ...at })), twoOpens, `expiring ${age}`);
    assert.deepEqual(await counted(() => openVaultFile({ historyKey: other, ring: V256.ring, file: expiring[age], ...at })), refuses, `expiring ${age}`);
    assert.deepEqual(await counted(() => openVaultFile(chunked[age])), twoOpens, `chunked ${age}`);
    assert.deepEqual(await counted(() => openVaultFile({ historyKey: other, file: chunked[age].file })), refuses, `chunked ${age}`);
  }
});
