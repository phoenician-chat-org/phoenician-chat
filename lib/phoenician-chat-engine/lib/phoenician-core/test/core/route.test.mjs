import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  ROUTE_FRAME_PREFIX, ROUTE_TRANSPORTS, ROUTE_ADDRESS_MAX_BYTES, ROUTE_FRAME_MAX_BYTES,
  encodeRouteOffer, isRouteFrame, decodeRouteOffer,
} from '../../js/core/route.js';
import { REACTION_FRAME_PREFIX } from '../../js/core/reaction.js';
import { GROUP_FRAME_PREFIX } from '../../js/core/group.js';
import { MEDIA_FRAME_PREFIX } from '../../js/core/media.js';
import { bucketLength, paddingStep, buildPayload, PAYLOAD_HEADER_BYTES } from '../../js/lib/envelope.js';
import { glyphCountForBytes } from '../../js/lib/phoenician.js';
import { MESSAGE_OVERHEAD_BYTES } from '../../js/lib/crypto.js';
import { utf8Bytes } from '../../js/lib/bytes.js';

const TOX_ONE_CHUNK_GLYPHS = 343;
const TOX_ADDRESS = '56A1ADE4B65B86BCD51CC73E2CD4E542179F47959FE3E0E21B4B0ACDADE51855D34D34D37CB5';
const SIMPLEX_INVITATION_SHORT_LINK = 'https://smp12.simplex.im/i#Yq1n6FzL0c9sVd2KxwTq4u8hRa7mEo3PjBfZ5yNgCtW1lXiUe0Hb6sAr9kQvDm2oJpLt8yGfNc4z';
const SIMPLEX_ADDRESS_SHORT_LINK = 'https://smp12.simplex.im/a#lXUjJW6vHcvQ2uyN3BO8mEtU7vNpRKXr0Cxjg2lwBHI';
const SIMPLEX_FULL_ADDRESS = `https://simplex.chat/contact#/?v=2-7&smp=smp%3A%2F%2F${'hpq7_4gGJiilmz5Rf-CswuU5kZGkm_zOIooSw6yALRg%3D'}%40smp12.simplex.im%2F${'Qe5mKr2vXo8TbNcJ'.repeat(14)}%23%2F%3Fv%3D1-3%26dh%3DMCowBQYDK2VuAyEA${'aB3dE6gH9jK2mN5pQ8sT1vW4yZ7'.repeat(3)}`;
const OFFERS = [
  { transport: 'tox', address: TOX_ADDRESS },
  { transport: 'simplex', address: SIMPLEX_INVITATION_SHORT_LINK },
  { transport: 'simplex', address: SIMPLEX_ADDRESS_SHORT_LINK },
  { transport: 'simplex', address: SIMPLEX_FULL_ADDRESS },
];
const frameText = (body) => ROUTE_FRAME_PREFIX + JSON.stringify(body);
const contentLength = (text) => PAYLOAD_HEADER_BYTES + utf8Bytes(text).length + 1;
const wireGlyphs = (paddedBytes) => glyphCountForBytes(MESSAGE_OVERHEAD_BYTES + paddedBytes);
const largestPadding = (text) => {
  const bucket = bucketLength(contentLength(text));
  return bucket + paddingStep(bucket) - 1;
};

test('the prefix is ro1, the transports are tox and simplex, and the address limit is 512 bytes', () => {
  assert.equal(ROUTE_FRAME_PREFIX, 'ro1');
  assert.deepEqual([...ROUTE_TRANSPORTS], ['tox', 'simplex']);
  assert.ok(Object.isFrozen(ROUTE_TRANSPORTS));
  assert.equal(ROUTE_ADDRESS_MAX_BYTES, 512);
});

test('no frame prefix is a prefix of another frame opening', () => {
  const openings = [ROUTE_FRAME_PREFIX, REACTION_FRAME_PREFIX, GROUP_FRAME_PREFIX, MEDIA_FRAME_PREFIX].map((prefix) => `${prefix}{`);
  for (const a of openings) {
    for (const b of openings) if (a !== b) assert.equal(b.startsWith(a), false, `${a} opens ${b}`);
  }
  for (const prefix of [REACTION_FRAME_PREFIX, GROUP_FRAME_PREFIX, MEDIA_FRAME_PREFIX]) {
    assert.equal(ROUTE_FRAME_PREFIX.startsWith(prefix), false, prefix);
    assert.equal(prefix.startsWith(ROUTE_FRAME_PREFIX), false, prefix);
  }
});

test('a Tox address and SimpleX short and full links round-trip', () => {
  assert.equal(TOX_ADDRESS.length, 76);
  assert.equal(SIMPLEX_INVITATION_SHORT_LINK.length, 103);
  assert.ok(utf8Bytes(SIMPLEX_FULL_ADDRESS).length > 400 && utf8Bytes(SIMPLEX_FULL_ADDRESS).length <= ROUTE_ADDRESS_MAX_BYTES);
  for (const offer of OFFERS) {
    const text = encodeRouteOffer(offer);
    assert.equal(text, frameText({ t: offer.transport, a: offer.address }));
    assert.equal(isRouteFrame(text), true);
    assert.deepEqual(decodeRouteOffer(text), offer);
  }
});

test('a non-ASCII address of exactly 512 bytes round-trips and is otherwise opaque', () => {
  const address = '𐤀'.repeat(ROUTE_ADDRESS_MAX_BYTES / 4);
  assert.deepEqual(decodeRouteOffer(encodeRouteOffer({ transport: 'simplex', address })), { transport: 'simplex', address });
  const odd = 'not a url at all, "quoted" \\ and ✓';
  assert.deepEqual(decodeRouteOffer(encodeRouteOffer({ transport: 'tox', address: odd })), { transport: 'tox', address: odd });
});

test('encodeRouteOffer refuses an unknown transport or a bad address', () => {
  const refused = [
    { transport: 'bluesky', address: TOX_ADDRESS },
    { transport: 'Tox', address: TOX_ADDRESS },
    { transport: '', address: TOX_ADDRESS },
    { address: TOX_ADDRESS },
    { transport: 'tox' },
    { transport: 'tox', address: '' },
    { transport: 'tox', address: 42 },
    { transport: 'tox', address: ['a'] },
    { transport: 'tox', address: 'x'.repeat(ROUTE_ADDRESS_MAX_BYTES + 1) },
    { transport: 'tox', address: '𐤀'.repeat(ROUTE_ADDRESS_MAX_BYTES / 4) + 'x' },
    { transport: 'tox', address: `${TOX_ADDRESS}\n` },
    { transport: 'tox', address: `a\u0000b` },
    { transport: 'tox', address: `a\u001fb` },
    { transport: 'tox', address: `a\u007fb` },
    { transport: 'tox', address: `a\ud800b` },
    null,
    'tox',
  ];
  for (const offer of refused) {
    assert.throws(() => encodeRouteOffer(offer), (e) => e instanceof RangeError && e.message === 'ROUTE_INVALID', JSON.stringify(offer));
  }
});

test('malformed frames decode to null', () => {
  const cases = [
    frameText({ t: 'bluesky', a: TOX_ADDRESS }),
    frameText({ t: 'TOX', a: TOX_ADDRESS }),
    frameText({ t: 7, a: TOX_ADDRESS }),
    frameText({ t: 'tox', a: '' }),
    frameText({ t: 'tox', a: 42 }),
    frameText({ t: 'tox', a: null }),
    frameText({ t: 'tox', a: 'x'.repeat(ROUTE_ADDRESS_MAX_BYTES + 1) }),
    frameText({ t: 'tox', a: `${TOX_ADDRESS}\r\n` }),
    frameText({ t: 'tox', a: 'a\u007fb' }),
    `${ROUTE_FRAME_PREFIX}{"t":"tox","a":"a\\ud800b"}`,
    frameText({ t: 'tox', a: TOX_ADDRESS, x: 1 }),
    frameText({ t: 'tox' }),
    frameText({ a: TOX_ADDRESS }),
    frameText({}),
    frameText(['tox', TOX_ADDRESS]),
    `${ROUTE_FRAME_PREFIX}null`,
    `${ROUTE_FRAME_PREFIX}"tox"`,
    `${ROUTE_FRAME_PREFIX}{not json`,
    `${ROUTE_FRAME_PREFIX}{"t":"tox","a":"${TOX_ADDRESS}"} trailing`,
    `r1${JSON.stringify({ t: 'tox', a: TOX_ADDRESS })}`,
    `g1${JSON.stringify({ t: 'tox', a: TOX_ADDRESS })}`,
    `m1${JSON.stringify({ t: 'tox', a: TOX_ADDRESS })}`,
    JSON.stringify({ t: 'tox', a: TOX_ADDRESS }),
    ` ${frameText({ t: 'tox', a: TOX_ADDRESS })}`,
    frameText({ t: 'tox', a: TOX_ADDRESS }) + ' '.repeat(ROUTE_FRAME_MAX_BYTES),
    'hello',
    '',
    undefined,
    null,
    42,
    { t: 'tox', a: TOX_ADDRESS },
  ];
  for (const text of cases) assert.equal(decodeRouteOffer(text), null, String(text).slice(0, 60));
});

test('isRouteFrame is false for text that merely contains ro1', () => {
  for (const text of ['ro1', 'ro1 is a road', 'see ro1{"t":"tox"}', 'RO1{"t":"tox"}', ' ro1{}', 'r1{"t":"x","g":null}', 'ro2{}', null, undefined, 7]) {
    assert.equal(isRouteFrame(text), false, String(text));
  }
  assert.equal(isRouteFrame('ro1{'), true);
});

test('the frame cap is the longest transport with every address byte escaped', () => {
  const longestTransport = ROUTE_TRANSPORTS.reduce((a, b) => (b.length > a.length ? b : a));
  const allEscaped = encodeRouteOffer({ transport: longestTransport, address: '"\\'.repeat(ROUTE_ADDRESS_MAX_BYTES / 2) });
  assert.equal(utf8Bytes(allEscaped).length, ROUTE_FRAME_MAX_BYTES);
  assert.equal(ROUTE_FRAME_MAX_BYTES, 'ro1{"t":"simplex","a":""}'.length + 2 * ROUTE_ADDRESS_MAX_BYTES);
  assert.notEqual(decodeRouteOffer(allEscaped), null);
  assert.equal(decodeRouteOffer(`${allEscaped} `), null);
});

test('a Tox address and a SimpleX address short link fit one Tox chunk at any padding', () => {
  for (const address of [TOX_ADDRESS, SIMPLEX_ADDRESS_SHORT_LINK]) {
    const transport = address === TOX_ADDRESS ? 'tox' : 'simplex';
    const text = encodeRouteOffer({ transport, address });
    assert.ok(wireGlyphs(largestPadding(text)) <= TOX_ONE_CHUNK_GLYPHS, address);
    assert.equal(buildPayload(text, 0, () => 0).length, bucketLength(contentLength(text)));
  }
});

test('a SimpleX invitation short link fits one Tox chunk at its bucket and may need a second at the largest tail', () => {
  const text = encodeRouteOffer({ transport: 'simplex', address: SIMPLEX_INVITATION_SHORT_LINK });
  const bucket = buildPayload(text, 0, () => 0).length;
  assert.equal(bucket, 160);
  assert.ok(wireGlyphs(bucket) <= TOX_ONE_CHUNK_GLYPHS);
  assert.ok(wireGlyphs(largestPadding(text)) > TOX_ONE_CHUNK_GLYPHS);
});
