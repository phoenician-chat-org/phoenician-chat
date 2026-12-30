import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { performance } from 'node:perf_hooks';
import { createContactRecord, shareHandshakePayload, shareHandshakeRecords } from '../../js/core/contact.js';
import { pairContacts } from '../helpers/handshake.mjs';
import { sealRawPayload } from '../helpers/seal-raw.mjs';
import {
  encodeMessage, decodeMessage, decodeFromContacts, openSentMessage, encodeMessageWire, decodeMessageWire, openSentMessageWire,
  MessageError,
} from '../../js/core/message.js';
import { encodeGroupFrame, decodeGroupFrame, isGroupFrameText, newGroupId, GROUP_FRAME_MAX_BYTES } from '../../js/core/group.js';
import {
  MediaError, newMediaId, generateMediaKey, readImageHeader, sealMedia, openMedia, encodeAnnounce, decodeAnnounce, encodeFetch, decodeFetch,
  encodePiece, decodePiece, mediaFrameKind, encodeExport, decodeExport, encodeExportRequest, decodeExportRequest,
} from '../../js/core/media.js';
import { encodeReaction, decodeReaction, isReactionFrame } from '../../js/core/reaction.js';
import { encodeRouteOffer, decodeRouteOffer, isRouteFrame } from '../../js/core/route.js';
import {
  MirrorFrameError, MIRROR_FRAME_MAX_BYTES, MIRROR_LIST_MAX_BYTES, encodeMirrorFrame, decodeMirrorFrame, isMirrorFrame,
  encodeManifestList, decodeManifestList, sealManifestList, openManifestList,
} from '../../js/core/mirror.js';
import { decodeGlyphs, PHOENICIAN, SEPARATORS } from '../../js/lib/phoenician.js';
import { parsePayload, buildPayload, lifetimeClass, MAX_WIRE_BYTES, MAX_MESSAGE_BYTES } from '../../js/lib/envelope.js';
import { decodeHandshakePayload, encodeQrText, HandshakeError } from '../../js/lib/keyExchange.js';
import { openMessage, openBytes, sealMessage, sealBytes, generateHistoryKey, MESSAGE_OVERHEAD_BYTES } from '../../js/lib/crypto.js';
import {
  sealVaultFile, openVaultFile, readVaultHeader, VaultError, sealVaultFileFor, openVaultFileWith,
  createChunkSealer, createChunkOpener, chunkedVaultHeader, chunkedDeviceHeader, openChunkedHeader, openChunkedHeaderWith, VAULT_BODY_KIND,
} from '../../js/lib/vault.js';
import {
  createSealIdentity, encodeDeviceCard, parseDeviceCard, SealError,
} from '../../js/lib/seal.js';
import { kem1024PublicKey as kemPublicKeyOfSeed } from '../../js/lib/kem.js';
import { fromBase64 as bytesFromBase64 } from '../../js/lib/bytes.js';
import { createRing, tendRing } from '../../js/lib/ring.js';
import { slotAt, CHAIN_SPECS } from '../../js/lib/chain.js';
import {
  splitHandshakeRecord, splitGlyphRun, createPartJoiner, createGlyphJoiner, isHandshakePart, MAX_MESSAGE_GLYPHS,
} from '../../js/lib/parts.js';

const SEED = Number(process.env.PARSER_FUZZ_SEED ?? 20261119);
const RANDOM_CASES = 150;
const SAMPLED_CUTS = 60;
const MUTATIONS = 60;
const STEP_MS = 1000;
const SLOW_RUNS_TO_FAIL = 3;
const ONE_MIB = 1 << 20;

function makeRng(seed) {
  let s = (seed >>> 0) || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 2 ** 32;
  };
}
const rand = makeRng(SEED);
const below = (n) => Math.floor(rand() * n);
const pick = (list) => list[below(list.length)];

const randomBytes = (n) => Uint8Array.from({ length: n }, () => below(256));
const glyphRun = (n) => Array.from({ length: n }, () => pick(PHOENICIAN)).join('');
const CHAR_CLASSES = [
  () => pick(PHOENICIAN),
  () => pick(Object.values(SEPARATORS)),
  () => String.fromCharCode(0x20 + below(0x5f)),
  () => String.fromCharCode(below(0x20)),
  () => String.fromCharCode(below(0x10000)),
  () => String.fromCodePoint(0x10000 + below(0x100000)),
  () => pick(['{', '}', '[', ']', '"', ':', ',', '\\', 'PH4:', 'PH4P:', 'PH9:', 'g1', 'm1', '=', '႑f']),
];
const randomText = (n) => Array.from({ length: n }, () => pick(CHAR_CLASSES)()).join('');

function* cuts(length) {
  if (length <= 300) {
    for (let i = 0; i < length; i += 1) yield i;
  } else {
    for (let i = 0; i < SAMPLED_CUTS; i += 1) yield below(length);
  }
}
function* truncations(valid) {
  const units = typeof valid === 'string' ? Array.from(valid) : valid;
  for (const i of cuts(units.length)) yield typeof valid === 'string' ? units.slice(0, i).join('') : units.slice(0, i);
}
function* mutations(valid) {
  for (let m = 0; m < MUTATIONS; m += 1) {
    if (typeof valid === 'string') {
      const units = Array.from(valid);
      const at = below(units.length);
      const edit = below(3);
      if (edit === 0) units[at] = pick(CHAR_CLASSES)();
      else if (edit === 1) units.splice(at, 0, pick(CHAR_CLASSES)());
      else units.splice(at, 1);
      yield units.join('');
    } else {
      const copy = Uint8Array.from(valid);
      const at = below(copy.length);
      copy[at] = (copy[at] + 1 + below(255)) & 0xff;
      yield copy;
    }
  }
}

const describe = (input) => {
  if (input instanceof Uint8Array) return `${input.length} bytes [${Array.from(input.slice(0, 12)).join(' ')}${input.length > 12 ? ' …' : ''}]`;
  const text = String(input);
  return `${Array.from(text).length} chars ${JSON.stringify(text.slice(0, 48))}${text.length > 48 ? '…' : ''}`;
};

const plainError = (err) => err instanceof Error && err.constructor === Error;
const errorOf = (Class, codes = null) => (err) => err instanceof Class && (codes === null || codes.includes(err.code));
const plainOrUnreadable = (err) => plainError(err) || errorOf(MessageError, ['MESSAGE_UNREADABLE'])(err);
const neverThrows = () => false;

async function timeCall(parser, input) {
  const started = performance.now();
  try {
    await parser.call(input);
  } catch {}
  return performance.now() - started;
}

async function probe(parser, input) {
  const started = performance.now();
  let result;
  let error = null;
  try {
    result = await parser.call(input);
  } catch (err) {
    error = err;
  }
  let ms = performance.now() - started;
  for (let run = 1; run < SLOW_RUNS_TO_FAIL && ms >= STEP_MS; run += 1) {
    ms = Math.min(ms, await timeCall(parser, input));
  }
  const where = `${parser.name} on ${describe(input)} (seed ${SEED})`;
  assert.ok(ms < STEP_MS, `${where}: took ${ms.toFixed(0)} ms`);
  if (error) {
    assert.ok(parser.accepts(error), `${where}: unexpected ${error?.constructor?.name ?? typeof error}: ${error?.message}`);
  } else if (parser.result) {
    assert.ok(parser.result(result), `${where}: unexpected result ${JSON.stringify(result)?.slice(0, 120)}`);
  }
}

async function fuzz(parser, { random, fixtures = [], oversized = [] }) {
  const inputs = [];
  for (let i = 0; i < RANDOM_CASES; i += 1) inputs.push(random());
  for (const fixture of fixtures) {
    inputs.push(...truncations(fixture), ...mutations(fixture));
  }
  inputs.push(...oversized);
  for (const input of inputs) await probe(parser, input);
  return inputs.length;
}

let alice;
let bob;
let aesKey;
let mediaKey;
let vaultKey;
let vaultRing;
let chunkedKey;
let chunkedId;
let deviceIdentity;
const DEVICE_COMMAND = ['phoenician-view', '{PHV_FILE}'];
const valid = {};

async function importAesKey() {
  return crypto.subtle.importKey('raw', crypto.getRandomValues(new Uint8Array(32)), 'AES-GCM', false, ['encrypt', 'decrypt']);
}

const u16 = (n) => [(n >> 8) & 0xff, n & 0xff];
const u32 = (n) => [(n >>> 24) & 0xff, (n >> 16) & 0xff, (n >> 8) & 0xff, n & 0xff];
const ascii = (s) => [...s].map((c) => c.charCodeAt(0));
const pngChunk = (type, data = []) => [...u32(data.length), ...ascii(type), ...data, 0, 0, 0, 0];
const samplePng = () => new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  ...pngChunk('IHDR', [...u32(64), ...u32(48), 8, 2, 0, 0, 0]),
  ...pngChunk('IDAT', [1, 2, 3, 4]),
  ...pngChunk('IEND'),
]);
const sampleJpeg = () => new Uint8Array([
  0xff, 0xd8,
  0xff, 0xe0, ...u16(16), ...ascii('JFIF'), 0, 1, 1, 0, 0, 1, 0, 1, 0, 0,
  0xff, 0xc0, ...u16(17), 8, ...u16(48), ...u16(64), 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1,
  0xff, 0xda, ...u16(12), 3, 1, 0, 2, 0x11, 3, 0x11, 0, 0x3f, 0,
  0x12, 0xff, 0x00, 0x34, 0xff, 0xd0, 0x56,
  0xff, 0xd9,
]);

before(async () => {
  [alice, bob] = await pairContacts('Alice', 'Bob');
  aesKey = await importAesKey();

  valid.messageGlyphs = (await encodeMessage({ contact: alice, message: 'meet at the dock' })).glyphs;
  valid.messageWire = (await encodeMessageWire({ contact: alice, message: 'meet at the dock' })).wire;
  valid.messageWire = decodeGlyphs(valid.messageGlyphs);
  valid.payload = buildPayload('meet at the dock', Math.floor(Date.now() / 1000));
  valid.sealed = await sealMessage(aesKey, valid.payload);
  valid.sealedBytes = await sealBytes(aesKey, randomBytes(40), 'fuzz/aad');

  const fresh = await createContactRecord('Fresh');
  valid.handshakeJson = await shareHandshakePayload(fresh);
  valid.offerRecord = (await shareHandshakeRecords(fresh)).offer;
  valid.handshakeQr = encodeQrText(valid.offerRecord);
  valid.handshakeParts = await splitHandshakeRecord(valid.offerRecord, 400);

  const groupId = newGroupId();
  valid.groups = [{ id: groupId }];
  valid.inviteFrame = encodeGroupFrame({
    k: 'invite', g: groupId, h: 'Crew', p: 'owner-contacts', r: 1, y: newGroupId(),
    m: [{ i: newGroupId(), d: 'Owner' }, { i: newGroupId(), d: 'Bo', a: 'addr' }],
  });
  valid.msgFrame = encodeGroupFrame({ k: 'msg', g: groupId, n: 1, r: 1, t: 'hello' });
  valid.reaction = encodeReaction({ target: 'LPJNul-wow4m6Dsqxbning', gesture: 'thumbs-up' });
  valid.retraction = encodeReaction({ target: 'LPJNul-wow4m6Dsqxbning', gesture: null });
  valid.toxRoute = encodeRouteOffer({ transport: 'tox', address: '56A1ADE4B65B86BCD51CC73E2CD4E542179F47959FE3E0E21B4B0ACDADE51855D34D34D37CB5' });
  valid.simplexRoute = encodeRouteOffer({ transport: 'simplex', address: 'https://smp12.simplex.im/a#lXUjJW6vHcvQ2uyN3BO8mEtU7vNpRKXr0Cxjg2lwBHI' });

  const hexOf = (n) => Array.from(randomBytes(n), (b) => b.toString(16).padStart(2, '0')).join('');
  const mirrorList = {
    live: [hexOf(16), hexOf(16)].sort().map((id) => ({ id, h: hexOf(32) })),
    removed: [hexOf(16)],
  };
  valid.mirrorListBytes = encodeManifestList(mirrorList);
  valid.mirrorSealed = await sealManifestList(mirrorList);
  valid.mirrorHello = encodeMirrorFrame({ k: 'hello', v: 1, role: 'vault' });
  valid.mirrorManifest = encodeMirrorFrame({ k: 'manifest', digest: hexOf(32), list: valid.mirrorSealed.list });
  valid.mirrorAdd = encodeMirrorFrame({
    k: 'add', id: hexOf(16), h: hexOf(32), n: 70_000, mime: 'application/pdf', key: valid.mirrorSealed.list.key, title: 'Lease',
  });
  valid.mirrorExportableAdd = encodeMirrorFrame({
    k: 'add', id: hexOf(16), h: hexOf(32), n: 70_000, mime: 'image/jpeg', key: valid.mirrorSealed.list.key, o: 1,
  });
  valid.mirrorAnswer = encodeMirrorFrame({ k: 'answer', id: hexOf(16), code: 'size', kind: 'messenger' });

  valid.png = samplePng();
  valid.jpeg = sampleJpeg();
  mediaKey = generateMediaKey();
  valid.mediaWire = await sealMedia(mediaKey, { mime: 'image/png', bytes: valid.png });
  const mediaId = newMediaId();
  valid.announce = encodeAnnounce({ id: mediaId, mime: 'image/png', bytes: valid.png.length, w: 64, h: 48, k: mediaKey });
  valid.fetch = encodeFetch({ id: mediaId });
  valid.piece = encodePiece({ id: mediaId, i: 0, n: 1, data: valid.png });
  valid.export = encodeExport({ id: mediaId });
  valid.exportRequest = encodeExportRequest({ id: mediaId });

  valid.glyphChunks = splitGlyphRun(glyphRun(1000), 343);

  vaultKey = generateHistoryKey();
  const nowSeconds = Math.floor(Date.now() / 1000);
  vaultRing = tendRing(createRing(), nowSeconds).ring;
  valid.vaultFile = await sealVaultFile({ historyKey: vaultKey, ring: vaultRing, mime: 'image/png', bytes: valid.png, cls: 'h', slot: slotAt(nowSeconds, CHAIN_SPECS.h), expiresAt: nowSeconds + 3600 });
  valid.plainVaultFile = await sealVaultFile({ historyKey: vaultKey, ring: vaultRing, mime: 'image/jpeg', bytes: valid.jpeg });
  deviceIdentity = await createSealIdentity();
  valid.deviceCard = encodeDeviceCard({
    offer: { publicKey: deviceIdentity.publicKey, kemPublicKey: kemPublicKeyOfSeed(bytesFromBase64(deviceIdentity.kemSeed)) },
    label: 'PHV_FILE',
    purpose: DEVICE_COMMAND,
  });
  valid.deviceFile = await sealVaultFileFor({ card: valid.deviceCard, mime: 'image/png', bytes: valid.png });
  chunkedKey = crypto.getRandomValues(new Uint8Array(32));
  chunkedId = crypto.getRandomValues(new Uint8Array(16));
  valid.chunkedBody = await createChunkSealer({ fileKey: chunkedKey, fileId: chunkedId, mime: 'application/pdf', size: 0 }).end();
  valid.chunkedHeader = await chunkedVaultHeader({ historyKey: vaultKey, fileId: chunkedId, fileKey: chunkedKey, bodyKind: VAULT_BODY_KIND.chunkedV2 });
  valid.chunkedDeviceHeader = await chunkedDeviceHeader({ card: valid.deviceCard, fileId: chunkedId, fileKey: chunkedKey, bodyKind: VAULT_BODY_KIND.chunkedV2 });
  valid.chunkedFile = Uint8Array.from([...valid.chunkedHeader, ...valid.chunkedBody]);
  valid.chunkedDeviceFile = Uint8Array.from([...valid.chunkedDeviceHeader, ...valid.chunkedBody]);
});

const oversizedText = () => [glyphRun(MAX_MESSAGE_GLYPHS * 2), randomText(ONE_MIB / 16), 'x'.repeat(ONE_MIB), `{"a":${'['.repeat(ONE_MIB / 64)}`];
const oversizedBytes = () => [randomBytes(MAX_WIRE_BYTES * 4), randomBytes(ONE_MIB)];
const randomTextCase = () => randomText(below(2000));
const randomBytesCase = () => randomBytes(below(MAX_WIRE_BYTES));

test('decodeGlyphs refuses anything that is not a complete glyph block with one message', async () => {
  await fuzz(
    { name: 'decodeGlyphs', call: decodeGlyphs, accepts: (e) => plainError(e) && /No Phoenician glyphs|Malformed Phoenician ciphertext/.test(e.message), result: (r) => r instanceof Uint8Array },
    { random: randomTextCase, fixtures: [valid.messageGlyphs], oversized: oversizedText() },
  );
});

test('parsePayload refuses bytes without the padding marker or with invalid UTF-8', async () => {
  await fuzz(
    { name: 'parsePayload', call: parsePayload, accepts: (e) => (plainError(e) && /Malformed message payload/.test(e.message)) || e instanceof TypeError, result: (r) => typeof r.message === 'string' },
    { random: randomBytesCase, fixtures: [valid.payload], oversized: oversizedBytes() },
  );
});

test('an authentic message with a random or mutated payload (frame type, timestamp, lifetime, body) throws only a payload Error or a MessageError', async () => {
  const MESSAGE_CODES = ['UNSUPPORTED_FRAME', 'LIFETIME_MISMATCH', 'EXPIRED'];
  const lifetimePayload = buildPayload('meet at the dock', Math.floor(Date.now() / 1000), undefined, { lifetime: 3600 });
  const classFor = (payload) => {
    const named = payload.length >= 9 ? lifetimeClass(new DataView(payload.buffer, payload.byteOffset).getUint32(5, false)) : null;
    return named && below(2) ? named : pick(['h', 'd', 'w']);
  };
  const parser = {
    name: 'decodeMessageWire (authentic payload)',
    call: async (payload) => decodeMessageWire({ contact: bob, wire: await sealRawPayload(alice, payload, classFor(payload)) }),
    accepts: (e) => errorOf(MessageError, MESSAGE_CODES)(e) || e instanceof TypeError
      || (plainError(e) && /Malformed message payload|too short to be complete/.test(e.message)),
    result: (r) => typeof r.plaintext === 'string' && ['h', 'd', 'w'].includes(r.classIn),
  };
  const headed = () => {
    const payload = randomBytes(10 + below(60));
    payload[0] = pick([0, 0, 0, 1, 2, below(256)]);
    new DataView(payload.buffer).setUint32(5, pick([0, 3600, 86400, 604800, below(2 ** 31)]), false);
    payload[payload.length - 1] = 0x80;
    return payload;
  };
  const expiredPayload = buildPayload('too late', Math.floor(Date.now() / 1000) - 9000, undefined, { lifetime: 3600 });
  await fuzz(parser, { random: () => (below(2) ? headed() : randomBytes(below(80))), fixtures: [valid.payload, lifetimePayload, expiredPayload] });

  const open = (payload, cls) => async () => decodeMessageWire({ contact: bob, wire: await sealRawPayload(alice, payload, cls) });
  const typed = lifetimePayload.slice();
  typed[0] = 1;
  await assert.rejects(open(typed, 'h'), errorOf(MessageError, ['UNSUPPORTED_FRAME']));
  await assert.rejects(open(lifetimePayload, 'd'), errorOf(MessageError, ['LIFETIME_MISMATCH']));
  await assert.rejects(open(expiredPayload, 'h'), errorOf(MessageError, ['EXPIRED']));
  assert.equal((await open(lifetimePayload, 'h')()).classIn, 'h');
});

test('openMessage and openBytes fail authentication cleanly on any altered or random wire', async () => {
  await fuzz(
    { name: 'openMessage', call: (b) => openMessage(aesKey, b), accepts: plainError, result: () => false },
    { random: randomBytesCase, fixtures: [valid.sealed], oversized: oversizedBytes() },
  );
  await fuzz(
    { name: 'openBytes', call: (b) => openBytes(aesKey, b, 'fuzz/aad'), accepts: plainError, result: () => false },
    { random: randomBytesCase, fixtures: [valid.sealedBytes], oversized: oversizedBytes() },
  );
});

test('decodeMessage, decodeFromContacts and openSentMessage throw only a plain Error or MESSAGE_UNREADABLE on hostile text', async () => {
  const shaped = () => (below(2) ? randomTextCase() : glyphRun(below(MAX_MESSAGE_GLYPHS + 2)));
  await fuzz(
    { name: 'decodeMessage', call: (text) => decodeMessage({ contact: bob, text }), accepts: plainOrUnreadable, result: (r) => typeof r.plaintext === 'string' },
    { random: shaped, fixtures: [valid.messageGlyphs], oversized: oversizedText() },
  );
  await fuzz(
    { name: 'decodeFromContacts', call: (text) => decodeFromContacts({ contacts: [alice, bob], text }), accepts: (e) => plainError(e) && Array.isArray(e.perContact), result: (r) => typeof r.plaintext === 'string' },
    { random: shaped, fixtures: [valid.messageGlyphs] },
  );
  await fuzz(
    { name: 'openSentMessage', call: (text) => openSentMessage({ contact: alice, text }), accepts: plainOrUnreadable, result: (r) => typeof r.plaintext === 'string' },
    { random: shaped, fixtures: [valid.messageGlyphs] },
  );
});

test('decodeMessageWire and openSentMessageWire throw only a plain Error or MESSAGE_UNREADABLE on hostile bytes', async () => {
  await fuzz(
    { name: 'decodeMessageWire', call: (wire) => decodeMessageWire({ contact: bob, wire }), accepts: plainOrUnreadable, result: (r) => typeof r.plaintext === 'string' },
    { random: randomBytesCase, fixtures: [valid.messageWire], oversized: oversizedBytes() },
  );
  await fuzz(
    { name: 'openSentMessageWire', call: (wire) => openSentMessageWire({ contact: alice, wire }), accepts: plainOrUnreadable, result: (r) => typeof r.plaintext === 'string' },
    { random: randomBytesCase, fixtures: [valid.messageWire], oversized: oversizedBytes() },
  );
});

test('decodeHandshakePayload throws only HandshakeError on random, truncated or oversized input', async () => {
  const parser = { name: 'decodeHandshakePayload', call: decodeHandshakePayload, accepts: errorOf(HandshakeError), result: (r) => r && typeof r === 'object' && 'offer' in r };
  await fuzz(parser, { random: randomTextCase, fixtures: [valid.handshakeJson, valid.handshakeQr], oversized: oversizedText() });
  await fuzz(parser, { random: randomBytesCase, fixtures: [valid.offerRecord], oversized: oversizedBytes() });
});

test('handshake parts and glyph chunk joiners never throw and keep their result shape', async () => {
  const partShape = (r) => (r.text === null || typeof r.text === 'string') && Number.isInteger(r.have) && Number.isInteger(r.need) && typeof r.dropped === 'boolean';
  await fuzz(
    { name: 'createPartJoiner().add', call: (t) => createPartJoiner().add(t), accepts: neverThrows, result: partShape },
    { random: randomTextCase, fixtures: valid.handshakeParts, oversized: oversizedText() },
  );
  const shared = createPartJoiner();
  await fuzz(
    { name: 'shared part joiner', call: (t) => shared.add(t), accepts: neverThrows, result: partShape },
    { random: randomTextCase, fixtures: valid.handshakeParts },
  );
  await fuzz(
    { name: 'isHandshakePart', call: isHandshakePart, accepts: neverThrows, result: (r) => typeof r === 'boolean' },
    { random: randomTextCase, fixtures: valid.handshakeParts, oversized: oversizedText() },
  );
  const statuses = new Set(['invalid', 'orphan', 'partial', 'complete', 'oversize']);
  await fuzz(
    { name: 'createGlyphJoiner().add', call: (t) => createGlyphJoiner().add(t), accepts: neverThrows, result: (r) => statuses.has(r.status) && typeof r.dropped === 'boolean' },
    { random: randomTextCase, fixtures: valid.glyphChunks, oversized: oversizedText() },
  );
  const joiner = createGlyphJoiner();
  await fuzz(
    { name: 'shared glyph joiner', call: (t) => joiner.add(t), accepts: neverThrows, result: (r) => statuses.has(r.status) },
    { random: randomTextCase, fixtures: valid.glyphChunks },
  );
});

test('group frames decode to null or a frame and never throw', async () => {
  await fuzz(
    { name: 'decodeGroupFrame', call: (t) => decodeGroupFrame(t, valid.groups), accepts: neverThrows, result: (r) => r === null || typeof r.k === 'string' },
    { random: randomTextCase, fixtures: [valid.inviteFrame, valid.msgFrame], oversized: oversizedText() },
  );
  await fuzz(
    { name: 'isGroupFrameText', call: isGroupFrameText, accepts: neverThrows, result: (r) => typeof r === 'boolean' },
    { random: randomTextCase, fixtures: [valid.msgFrame] },
  );
});

test('reaction frames decode to null or a reaction and never throw', async () => {
  await fuzz(
    { name: 'decodeReaction', call: decodeReaction, accepts: neverThrows, result: (r) => r === null || typeof r.target === 'string' },
    { random: randomTextCase, fixtures: [valid.reaction, valid.retraction], oversized: oversizedText() },
  );
  await fuzz(
    { name: 'isReactionFrame', call: isReactionFrame, accepts: neverThrows, result: (r) => typeof r === 'boolean' },
    { random: randomTextCase, fixtures: [valid.reaction] },
  );
});

test('route frames decode to null or an offer and never throw', async () => {
  await fuzz(
    { name: 'decodeRouteOffer', call: decodeRouteOffer, accepts: neverThrows, result: (r) => r === null || (typeof r.transport === 'string' && typeof r.address === 'string') },
    { random: randomTextCase, fixtures: [valid.toxRoute, valid.simplexRoute], oversized: oversizedText() },
  );
  await fuzz(
    { name: 'isRouteFrame', call: isRouteFrame, accepts: neverThrows, result: (r) => typeof r === 'boolean' },
    { random: randomTextCase, fixtures: [valid.toxRoute] },
  );
});

test('mirror frames and lists throw only MirrorFrameError', async () => {
  await fuzz(
    { name: 'decodeMirrorFrame', call: decodeMirrorFrame, accepts: errorOf(MirrorFrameError), result: (r) => ['hello', 'manifest', 'add', 'answer'].includes(r.k) },
    {
      random: randomTextCase,
      fixtures: [valid.mirrorHello, valid.mirrorManifest, valid.mirrorAdd, valid.mirrorExportableAdd, valid.mirrorAnswer],
      oversized: oversizedText(),
    },
  );
  await fuzz(
    { name: 'isMirrorFrame', call: isMirrorFrame, accepts: neverThrows, result: (r) => typeof r === 'boolean' },
    { random: randomTextCase, fixtures: [valid.mirrorHello] },
  );
  const counted = () => Uint8Array.from([0, 0, 0, below(3), 0, 0, 0, below(3), ...randomBytes(below(200))]);
  await fuzz(
    { name: 'decodeManifestList', call: decodeManifestList, accepts: errorOf(MirrorFrameError), result: (r) => Array.isArray(r.live) && Array.isArray(r.removed) },
    { random: () => (below(2) ? counted() : randomBytesCase()), fixtures: [valid.mirrorListBytes], oversized: oversizedBytes() },
  );
  await fuzz(
    {
      name: 'openManifestList',
      call: (bytes) => openManifestList({ bytes, list: { ...valid.mirrorSealed.list, n: bytes.length } }),
      accepts: errorOf(MirrorFrameError),
      result: (r) => Array.isArray(r.live),
    },
    { random: randomBytesCase, fixtures: [valid.mirrorSealed.bytes], oversized: oversizedBytes() },
  );
});

test('image headers, sealed media and media frames throw only MediaError', async () => {
  await fuzz(
    { name: 'readImageHeader', call: readImageHeader, accepts: errorOf(MediaError), result: (r) => typeof r.mime === 'string' && Number.isInteger(r.width) },
    { random: randomBytesCase, fixtures: [valid.png, valid.jpeg], oversized: oversizedBytes() },
  );
  const headed = () => Uint8Array.from([...(below(2) ? [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] : [0xff, 0xd8, 0xff]), ...randomBytes(below(300))]);
  await fuzz({ name: 'readImageHeader (signed junk)', call: readImageHeader, accepts: errorOf(MediaError), result: () => true }, { random: headed });
  await fuzz(
    { name: 'openMedia', call: (b) => openMedia(mediaKey, b), accepts: errorOf(MediaError), result: (r) => r.bytes instanceof Uint8Array },
    { random: randomBytesCase, fixtures: [valid.mediaWire], oversized: oversizedBytes() },
  );
  for (const [name, call, fixture] of [
    ['decodeAnnounce', decodeAnnounce, valid.announce],
    ['decodeFetch', decodeFetch, valid.fetch],
    ['decodePiece', decodePiece, valid.piece],
    ['decodeExport', decodeExport, valid.export],
    ['decodeExportRequest', decodeExportRequest, valid.exportRequest],
  ]) {
    await fuzz(
      { name, call, accepts: errorOf(MediaError, ['FRAME_INVALID']), result: (r) => r && typeof r === 'object' },
      { random: randomTextCase, fixtures: [fixture], oversized: oversizedText() },
    );
  }
  await fuzz(
    { name: 'mediaFrameKind', call: mediaFrameKind, accepts: errorOf(MediaError, ['FRAME_INVALID']), result: (r) => r === null || ['announce', 'fetch', 'piece', 'export', 'request'].includes(r) },
    { random: randomTextCase, fixtures: [valid.announce, valid.piece, valid.export, valid.exportRequest], oversized: oversizedText() },
  );
});

test('sealed files throw only VaultError', async () => {
  const headed = () => Uint8Array.from([0x50, 0x48, 0x56, 0x31, [1, 4][below(2)], 1 + below(3), ...randomBytes(below(400))]);
  await fuzz(
    { name: 'readVaultHeader', call: readVaultHeader, accepts: errorOf(VaultError), result: (r) => [1, 4].includes(r.slotKind) && r.fileId instanceof Uint8Array },
    { random: () => (below(2) ? headed() : randomBytesCase()), fixtures: [valid.vaultFile, valid.plainVaultFile, valid.chunkedFile], oversized: oversizedBytes() },
  );
  await fuzz(
    { name: 'openVaultFile', call: (file) => openVaultFile({ historyKey: vaultKey, ring: vaultRing, file }), accepts: errorOf(VaultError), result: (r) => r.bytes instanceof Uint8Array },
    { random: headed, fixtures: [valid.vaultFile, valid.plainVaultFile, valid.chunkedFile], oversized: oversizedBytes() },
  );
  await fuzz(
    { name: 'openChunkedHeader', call: (header) => openChunkedHeader({ historyKey: vaultKey, header }), accepts: errorOf(VaultError), result: (r) => r.fileKey instanceof Uint8Array },
    { random: headed, fixtures: [valid.chunkedHeader], oversized: oversizedBytes() },
  );
  await fuzz(
    {
      name: 'chunk opener',
      call: (chunk) => createChunkOpener({ fileKey: chunkedKey, fileId: chunkedId, bodyBytes: valid.chunkedBody.length, bodyKind: VAULT_BODY_KIND.chunkedV2 }).open(0, chunk),
      accepts: errorOf(VaultError),
      result: (r) => r instanceof Uint8Array,
    },
    { random: randomBytesCase, fixtures: [valid.chunkedBody], oversized: oversizedBytes() },
  );
  const deviceHeaded = () => Uint8Array.from([0x50, 0x48, 0x56, 0x31, 2 + below(2), 1 + below(3), ...randomBytes(below(400))]);
  await fuzz(
    { name: 'openVaultFileWith', call: (file) => openVaultFileWith({ identity: deviceIdentity, file, argv: DEVICE_COMMAND }), accepts: errorOf(VaultError), result: (r) => r.bytes instanceof Uint8Array },
    { random: deviceHeaded, fixtures: [valid.deviceFile, valid.chunkedDeviceFile], oversized: oversizedBytes() },
  );
  await fuzz(
    {
      name: 'openChunkedHeaderWith',
      call: (header) => openChunkedHeaderWith({ identity: deviceIdentity, header, argv: DEVICE_COMMAND }),
      accepts: errorOf(VaultError),
      result: (r) => r.fileKey instanceof Uint8Array,
    },
    { random: deviceHeaded, fixtures: [valid.chunkedDeviceHeader], oversized: oversizedBytes() },
  );
  await fuzz(
    { name: 'parseDeviceCard', call: parseDeviceCard, accepts: errorOf(SealError, ['BAD_CARD']), result: (r) => r.label === 'PHV_FILE' },
    { random: randomTextCase, fixtures: [valid.deviceCard], oversized: oversizedText() },
  );
});

test('oversized input is refused by a length check before any further work', async () => {
  await assert.rejects(decodeMessage({ contact: bob, text: glyphRun(MAX_MESSAGE_GLYPHS + 1) }), /too long to be a single message/);
  await assert.rejects(openMedia(mediaKey, randomBytes(MESSAGE_OVERHEAD_BYTES + MAX_MESSAGE_BYTES * 80)), errorOf(MediaError, ['TOO_LARGE']));
  assert.throws(() => decodeHandshakePayload('x'.repeat(ONE_MIB)), errorOf(HandshakeError, ['NOT_PARSEABLE']));
  assert.throws(() => decodeAnnounce(`m1{"t":"a","pad":"${'x'.repeat(MAX_MESSAGE_BYTES)}"}`), errorOf(MediaError, ['FRAME_INVALID']));
  assert.equal(decodeGroupFrame(`g1{"k":"msg","g":"x","t":"${'x'.repeat(GROUP_FRAME_MAX_BYTES)}"}`, valid.groups), null);
  assert.equal(decodeReaction(`r1{"t":"${'x'.repeat(ONE_MIB)}","g":null}`), null);
  assert.equal(decodeRouteOffer(`ro1{"t":"tox","a":"${'x'.repeat(ONE_MIB)}"}`), null);
  assert.throws(() => decodeMirrorFrame(`mr1{"k":"hello","pad":"${'x'.repeat(MIRROR_FRAME_MAX_BYTES)}"}`), errorOf(MirrorFrameError, ['FRAME_TOO_LARGE']));
  await assert.rejects(
    openManifestList({ bytes: new Uint8Array(MIRROR_LIST_MAX_BYTES + 1), list: valid.mirrorSealed.list }),
    errorOf(MirrorFrameError, ['LIST_TOO_LARGE']),
  );
  const joiner = createPartJoiner();
  assert.deepEqual(await joiner.add(`PH4P:abcdef.1.2:${'A'.repeat(ONE_MIB / 64)}`), { text: null, have: 0, need: 0, dropped: false });
  assert.equal(joiner.pending, 0);
  assert.equal(createGlyphJoiner().add(glyphRun(MAX_MESSAGE_GLYPHS + 1)).status, 'oversize');
});
