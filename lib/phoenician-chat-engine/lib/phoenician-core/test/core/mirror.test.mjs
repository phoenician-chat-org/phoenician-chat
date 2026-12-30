import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  MIRROR_FRAME_PREFIX, MIRROR_VERSION, MIRROR_FRAME_MAX_BYTES, MIRROR_KINDS, MIRROR_ROLES, MIRROR_REMOVED_MAX,
  MIRROR_ANSWER_CODES, MIRROR_DEVICE_KINDS, MIRROR_LIST_MAX_BYTES, MirrorFrameError, isMirrorFrame, encodeMirrorFrame, decodeMirrorFrame,
  encodeManifestList, decodeManifestList, manifestDigest, sealManifestList, openManifestList,
} from '../../js/core/mirror.js';
import { MAX_MESSAGE_BYTES } from '../../js/lib/envelope.js';
import { VAULT_MIME_TYPES, VAULT_CHUNKED_BODY_MAX_BYTES } from '../../js/lib/vault.js';
import { toHex, toBase64 } from '../../js/lib/bytes.js';
import { decodeGroupFrame, isGroupFrameText, encodeGroupFrame, newGroupId } from '../../js/core/group.js';
import { decodeReaction, isReactionFrame, encodeReaction } from '../../js/core/reaction.js';
import { decodeRouteOffer, isRouteFrame, encodeRouteOffer } from '../../js/core/route.js';
import { mediaFrameKind, encodeFetch, newMediaId } from '../../js/core/media.js';

const randomHex = (bytes) => toHex(crypto.getRandomValues(new Uint8Array(bytes)));
const id = () => randomHex(16);
const hash = () => randomHex(32);
const key = () => toBase64(crypto.getRandomValues(new Uint8Array(32)));
const refused = (code) => (err) => err instanceof MirrorFrameError && (code === undefined || err.code === code);

const hello = () => ({ k: 'hello', v: MIRROR_VERSION, role: 'vault' });
const manifest = () => ({ k: 'manifest', digest: hash(), list: { id: id(), h: hash(), n: 1000, key: key() } });
const add = () => ({ k: 'add', id: id(), h: hash(), n: 65_600, mime: 'image/png', key: key(), title: 'Lease' });
const answer = () => ({ k: 'answer', id: id(), code: 'ok', kind: 'messenger' });

const frameText = (object) => MIRROR_FRAME_PREFIX + JSON.stringify(object);
const assertRefusedText = (text) => assert.throws(() => decodeMirrorFrame(text), refused());
const assertRefused = (frame) => {
  assert.throws(() => encodeMirrorFrame(frame), refused());
  assertRefusedText(frameText(frame));
};

test('the constants have their fixed values', () => {
  assert.equal(MIRROR_FRAME_PREFIX, 'mr1');
  assert.equal(MIRROR_VERSION, 1);
  assert.equal(MIRROR_FRAME_MAX_BYTES, MAX_MESSAGE_BYTES);
  assert.deepEqual([...MIRROR_KINDS], ['hello', 'manifest', 'add', 'answer']);
  assert.deepEqual([...MIRROR_ROLES], ['vault', 'source']);
  assert.deepEqual([...MIRROR_ANSWER_CODES], ['ok', 'type', 'size', 'unsupported']);
  assert.deepEqual([...MIRROR_DEVICE_KINDS], ['vault', 'messenger']);
  assert.equal(MIRROR_REMOVED_MAX, 4096);
  assert.equal(MIRROR_LIST_MAX_BYTES, 16_777_216);
});

test('each kind round-trips', () => {
  const untitled = add();
  delete untitled.title;
  for (const frame of [hello(), { ...hello(), role: 'source' }, manifest(), add(), untitled]) {
    const text = encodeMirrorFrame(frame);
    assert.ok(isMirrorFrame(text));
    assert.deepEqual(decodeMirrorFrame(text), frame);
  }
});

test('an answer round-trips for every code and kind', () => {
  for (const code of MIRROR_ANSWER_CODES) {
    for (const kind of MIRROR_DEVICE_KINDS) {
      const frame = { ...answer(), code, kind };
      const text = encodeMirrorFrame(frame);
      assert.ok(isMirrorFrame(text));
      assert.deepEqual(decodeMirrorFrame(text), frame);
    }
  }
});

test('an answer with an unknown code or kind, a missing or extra key, or a bad id is FRAME_INVALID', () => {
  const invalid = [
    { ...answer(), code: 'full' },
    { ...answer(), code: 'OK' },
    { ...answer(), code: 0 },
    { ...answer(), kind: 'source' },
    { ...answer(), kind: 'phone' },
    { ...answer(), kind: null },
    { ...answer(), id: id().slice(1) },
    { ...answer(), id: id().toUpperCase().replace(/^./, 'A') },
    { ...answer(), id: 7 },
    { ...answer(), reason: 'no room' },
    { ...answer(), at: 1_790_000_000 },
    { ...answer(), n: 65_600 },
    { ...answer(), free: 3 },
    { ...answer(), o: 1 },
    { ...answer(), v: 1 },
  ];
  for (const field of ['id', 'code', 'kind']) {
    const missing = answer();
    delete missing[field];
    invalid.push(missing);
  }
  for (const frame of invalid) {
    assert.throws(() => encodeMirrorFrame(frame), refused('FRAME_INVALID'));
    assert.throws(() => decodeMirrorFrame(frameText(frame)), refused('FRAME_INVALID'));
  }
});

test('an add round-trips with the export permission and without it', () => {
  const untitled = add();
  delete untitled.title;
  for (const frame of [add(), { ...add(), o: 1 }, untitled, { ...untitled, o: 1 }]) {
    assert.deepEqual(decodeMirrorFrame(encodeMirrorFrame(frame)), frame);
  }
  assert.equal(Object.hasOwn(decodeMirrorFrame(encodeMirrorFrame(add())), 'o'), false);
});

test('an export permission on an add that is not the number 1 is FRAME_INVALID', () => {
  for (const o of [0, true, '1', 2, false, null, -1, 1.5, [1], { o: 1 }]) {
    assert.throws(() => encodeMirrorFrame({ ...add(), o }), refused('FRAME_INVALID'));
    assert.throws(() => decodeMirrorFrame(frameText({ ...add(), o })), refused('FRAME_INVALID'));
  }
});

test('no other kind takes an export permission', () => {
  assertRefused({ ...hello(), o: 1 });
  assertRefused({ ...manifest(), o: 1 });
});

test('a hello with a role outside the mirror roles is refused, a device kind among them', () => {
  for (const role of ['messenger', 'answer', 'phone', '', 1, null]) {
    assert.throws(() => encodeMirrorFrame({ ...hello(), role }), refused('FRAME_INVALID'));
    assert.throws(() => decodeMirrorFrame(frameText({ ...hello(), role })), refused('FRAME_INVALID'));
  }
  for (const role of MIRROR_ROLES) assert.equal(decodeMirrorFrame(frameText({ ...hello(), role })).role, role);
});

test('a hello and a manifest written before the answer kind decode to the same frames', () => {
  const list = { id: '00112233445566778899aabbccddeeff', h: 'ab'.repeat(32), n: 1000, key: `${'A'.repeat(43)}=` };
  assert.deepEqual(
    decodeMirrorFrame('mr1{"k":"hello","v":1,"role":"source"}'),
    { k: 'hello', v: 1, role: 'source' },
  );
  assert.deepEqual(
    decodeMirrorFrame(`mr1{"k":"manifest","digest":"${'cd'.repeat(32)}","list":${JSON.stringify(list)}}`),
    { k: 'manifest', digest: 'cd'.repeat(32), list },
  );
  assert.equal(encodeMirrorFrame({ k: 'hello', v: 1, role: 'source' }), 'mr1{"k":"hello","v":1,"role":"source"}');
});

test('a hello of another version decodes', () => {
  assert.deepEqual(decodeMirrorFrame(encodeMirrorFrame({ ...hello(), v: 2 })), { ...hello(), v: 2 });
  assert.equal(decodeMirrorFrame(encodeMirrorFrame({ ...hello(), v: 65_535 })).v, 65_535);
});

test('delete, ack and unknown kinds or roles are refused', () => {
  assertRefused({ k: 'delete', id: id() });
  assertRefused({ k: 'ack', id: id() });
  assertRefused({ k: 'sync' });
  assertRefused({ k: 'toString' });
  assertRefused({ ...hello(), role: 'phone' });
  assertRefused({ v: 1, role: 'vault' });
});

test('unknown fields are refused, times and expiries among them', () => {
  assertRefused({ ...hello(), lan: '192.168.1.2:4000' });
  assertRefused({ ...hello(), sk: key() });
  assertRefused({ ...manifest(), count: 3 });
  assertRefused({ ...manifest(), list: { ...manifest().list, count: 3 } });
  for (const field of ['at', 'ts', 'time', 'expiresAt', 'lifetime']) {
    assertRefused({ ...hello(), [field]: 1_790_000_000 });
    assertRefused({ ...manifest(), [field]: 1_790_000_000 });
    assertRefused({ ...add(), [field]: 1_790_000_000 });
  }
  assertRefusedText(`${MIRROR_FRAME_PREFIX}{"k":"hello","v":1,"role":"vault","__proto__":{"x":1}}`);
});

test('wrong types and versions out of range are refused', () => {
  for (const v of [0, -1, 65_536, 1.5, '1', null]) assertRefused({ ...hello(), v });
  assertRefused({ ...add(), n: '65600' });
  assertRefused({ ...add(), n: 0 });
  assertRefused({ ...add(), title: 7 });
  assertRefused({ ...manifest(), list: [] });
  assertRefused({ ...manifest(), list: { ...manifest().list, n: 1.5 } });
  assertRefusedText(`${MIRROR_FRAME_PREFIX}[]`);
  assertRefusedText(`${MIRROR_FRAME_PREFIX}null`);
  assertRefusedText(`${MIRROR_FRAME_PREFIX}{`);
  assertRefusedText('g1{"k":"hello","v":1,"role":"vault"}');
  assert.throws(() => decodeMirrorFrame(42), refused());
});

test('an id, hash or key of another length, case or alphabet is refused', () => {
  const badIds = [id().slice(1), `${id()}0`, id().toUpperCase().replace(/^./, 'A'), `${id().slice(1)}g`];
  const badHashes = [hash().slice(2), `${hash()}00`, `A${hash().slice(1)}`, `${hash().slice(1)}z`];
  const badKeys = [key().slice(4), `${key()}AAAA`, `${key().slice(0, 43)}A`, `-${key().slice(1)}`, `${key().slice(0, 42)}B=`];
  for (const bad of badIds) {
    assertRefused({ ...add(), id: bad });
    assertRefused({ ...manifest(), list: { ...manifest().list, id: bad } });
  }
  for (const bad of badHashes) {
    assertRefused({ ...add(), h: bad });
    assertRefused({ ...manifest(), digest: bad });
    assertRefused({ ...manifest(), list: { ...manifest().list, h: bad } });
  }
  for (const bad of badKeys) {
    assertRefused({ ...add(), key: bad });
    assertRefused({ ...manifest(), list: { ...manifest().list, key: bad } });
  }
});

test('a type outside the vault types, an empty title and a title over 80 characters are refused', () => {
  for (const mime of VAULT_MIME_TYPES) assert.equal(decodeMirrorFrame(encodeMirrorFrame({ ...add(), mime })).mime, mime);
  assertRefused({ ...add(), mime: 'image/gif' });
  assertRefused({ ...add(), mime: 'text/html' });
  assert.equal(decodeMirrorFrame(encodeMirrorFrame({ ...add(), title: '🦊'.repeat(80) })).title, '🦊'.repeat(80));
  assertRefused({ ...add(), title: 'x'.repeat(81) });
  assertRefused({ ...add(), title: '' });
});

test('an add body up to the largest sealed chunked body is accepted and one byte more is refused', () => {
  assert.equal(decodeMirrorFrame(encodeMirrorFrame({ ...add(), n: VAULT_CHUNKED_BODY_MAX_BYTES })).n, VAULT_CHUNKED_BODY_MAX_BYTES);
  assertRefused({ ...add(), n: VAULT_CHUNKED_BODY_MAX_BYTES + 1 });
  assertRefused({ ...add(), n: 0 });
});

test('a list longer than the limit is refused in a manifest', () => {
  assertRefused({ ...manifest(), list: { ...manifest().list, n: MIRROR_LIST_MAX_BYTES + 1 } });
});

test('the largest valid add fits the limit and a frame over the limit is refused', () => {
  const largest = { ...add(), mime: 'application/pdf', n: VAULT_CHUNKED_BODY_MAX_BYTES, title: '\u0000'.repeat(80), o: 1 };
  assert.ok(new TextEncoder().encode(encodeMirrorFrame(largest)).length <= MIRROR_FRAME_MAX_BYTES);
  const padded = `${frameText(hello()).slice(0, -1)},"pad":"${'x'.repeat(MIRROR_FRAME_MAX_BYTES)}"}`;
  assert.throws(() => decodeMirrorFrame(padded), refused('FRAME_TOO_LARGE'));
});

const sortedIds = (n) => Array.from({ length: n }, id).sort();
const filledList = () => ({ live: sortedIds(3).map((i) => ({ id: i, h: hash() })), removed: sortedIds(2) });

test('a list round-trips with each part empty and filled', () => {
  const filled = filledList();
  for (const list of [{ live: [], removed: [] }, { live: filled.live, removed: [] }, { live: [], removed: filled.removed }, filled]) {
    const bytes = encodeManifestList(list);
    assert.equal(bytes.length, 8 + list.live.length * 48 + list.removed.length * 16);
    assert.deepEqual(decodeManifestList(bytes), list);
  }
});

test('the digest ignores the order given and changes with every entry', async () => {
  const list = filledList();
  const digest = await manifestDigest(list);
  assert.match(digest, /^[0-9a-f]{64}$/);
  assert.equal(await manifestDigest({ live: [...list.live].reverse(), removed: [...list.removed].reverse() }), digest);
  const changed = [
    { ...list, live: list.live.map((e, i) => (i === 1 ? { ...e, id: id() } : e)) },
    { ...list, live: list.live.map((e, i) => (i === 1 ? { ...e, h: hash() } : e)) },
    { ...list, removed: [list.removed[0], id()] },
    { live: list.live.slice(1), removed: [...list.removed, list.live[0].id] },
  ];
  for (const other of changed) assert.notEqual(await manifestDigest(other), digest);
});

test('a list that repeats an id or names one in both parts cannot be encoded', () => {
  const list = filledList();
  assert.throws(() => encodeManifestList({ ...list, live: [...list.live, list.live[0]] }), refused());
  assert.throws(() => encodeManifestList({ ...list, removed: [...list.removed, list.removed[0]] }), refused());
  assert.throws(() => encodeManifestList({ ...list, removed: [...list.removed, list.live[0].id] }), refused());
  assert.throws(() => encodeManifestList({ live: [], removed: sortedIds(MIRROR_REMOVED_MAX + 1) }), refused());
  assert.throws(() => encodeManifestList({ live: [{ id: id() }], removed: [] }), refused());
});

const counts = (live, removed) => {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setUint32(0, live);
  new DataView(out.buffer).setUint32(4, removed);
  return out;
};
const fromHexBytes = (hex) => Uint8Array.from(hex.match(/../g), (b) => parseInt(b, 16));
const rawList = (liveEntries, removedIds, { liveCount = liveEntries.length, removedCount = removedIds.length } = {}) => Uint8Array.from([
  ...counts(liveCount, removedCount),
  ...liveEntries.flatMap((e) => [...fromHexBytes(e.id), ...fromHexBytes(e.h)]),
  ...removedIds.flatMap((i) => [...fromHexBytes(i)]),
]);

test('a list out of order, with repeats, overlaps, partial entries, wrong counts or too many removed ids is refused', () => {
  const { live, removed } = filledList();
  assert.deepEqual(decodeManifestList(rawList(live, removed)), { live, removed });
  const bad = [
    rawList([...live].reverse(), removed),
    rawList(live, [...removed].reverse()),
    rawList([live[0], live[0]], removed),
    rawList(live, [removed[0], removed[0]]),
    rawList(live, [live[2].id]),
    rawList(live, removed).subarray(0, 8 + 48 * 3 + 16 + 8),
    rawList(live, removed).subarray(0, 8 + 48 + 20),
    rawList(live, removed, { liveCount: 2 }),
    rawList(live, removed, { removedCount: 3 }),
    rawList(live, removed, { liveCount: 0xffffffff }),
    new Uint8Array(7),
  ];
  for (const bytes of bad) assert.throws(() => decodeManifestList(bytes), refused(), `refused ${bytes.length} bytes`);
  assert.throws(() => decodeManifestList(rawList([], sortedIds(MIRROR_REMOVED_MAX + 1))), refused());
  assert.equal(decodeManifestList(rawList([], sortedIds(MIRROR_REMOVED_MAX))).removed.length, MIRROR_REMOVED_MAX);
});

test('a sealed list opens with its list values', async () => {
  const list = filledList();
  const sealed = await sealManifestList(list);
  assert.equal(sealed.list.n, sealed.bytes.length);
  assert.equal(sealed.list.h, toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', sealed.bytes))));
  assert.deepEqual(await openManifestList(sealed), list);
  const frame = { k: 'manifest', digest: await manifestDigest(list), list: sealed.list };
  assert.deepEqual(decodeMirrorFrame(encodeMirrorFrame(frame)), frame);
  const empty = await sealManifestList({ live: [], removed: [] });
  assert.deepEqual(await openManifestList(empty), { live: [], removed: [] });
  assert.doesNotThrow(() => encodeMirrorFrame({ k: 'manifest', digest: hash(), list: empty.list }));
});

test('a changed byte, another key, another hash or a length over the limit is refused', async () => {
  const sealed = await sealManifestList(filledList());
  const flipped = sealed.bytes.slice();
  flipped[20] ^= 1;
  await assert.rejects(openManifestList({ bytes: flipped, list: sealed.list }), refused());
  const sameHash = { ...sealed.list, h: toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', flipped))) };
  await assert.rejects(openManifestList({ bytes: flipped, list: sameHash }), refused('LIST_UNREADABLE'));
  await assert.rejects(openManifestList({ bytes: sealed.bytes, list: { ...sealed.list, key: key() } }), refused('LIST_UNREADABLE'));
  await assert.rejects(openManifestList({ bytes: sealed.bytes, list: { ...sealed.list, h: hash() } }), refused());
  await assert.rejects(openManifestList({ bytes: sealed.bytes, list: { ...sealed.list, n: sealed.list.n + 1 } }), refused());
  await assert.rejects(openManifestList({ bytes: new Uint8Array(MIRROR_LIST_MAX_BYTES + 1), list: sealed.list }), refused('LIST_TOO_LARGE'));
  await assert.rejects(openManifestList({ bytes: sealed.bytes, list: { ...sealed.list, n: MIRROR_LIST_MAX_BYTES + 1 } }), refused());
});

test('two seals of one list differ in id, key and bytes', async () => {
  const list = filledList();
  const [a, b] = await Promise.all([sealManifestList(list), sealManifestList(list)]);
  assert.notEqual(a.list.id, b.list.id);
  assert.notEqual(a.list.key, b.list.key);
  assert.notEqual(a.list.h, b.list.h);
  assert.notDeepEqual(a.bytes, b.bytes);
});

test('no other frame parser accepts a mirror frame and the reverse', () => {
  const groupId = newGroupId();
  const mirrorFrames = [encodeMirrorFrame(hello()), encodeMirrorFrame(manifest()), encodeMirrorFrame(add())];
  for (const text of mirrorFrames) {
    assert.equal(isGroupFrameText(text), false);
    assert.equal(decodeGroupFrame(text, [{ id: groupId }]), null);
    assert.equal(isReactionFrame(text), false);
    assert.equal(decodeReaction(text), null);
    assert.equal(isRouteFrame(text), false);
    assert.equal(decodeRouteOffer(text), null);
    assert.equal(mediaFrameKind(text), null);
  }
  const others = [
    encodeGroupFrame({ k: 'msg', g: groupId, n: 1, t: 'hi' }),
    encodeReaction({ target: 'LPJNul-wow4m6Dsqxbning', gesture: 'thumbs-up' }),
    encodeRouteOffer({ transport: 'tox', address: '56A1ADE4B65B86BCD51CC73E2CD4E542179F47959FE3E0E21B4B0ACDADE51855D34D34D37CB5' }),
    encodeFetch({ id: newMediaId() }),
  ];
  for (const text of others) {
    assert.equal(isMirrorFrame(text), false);
    assert.throws(() => decodeMirrorFrame(text), refused());
  }
});
