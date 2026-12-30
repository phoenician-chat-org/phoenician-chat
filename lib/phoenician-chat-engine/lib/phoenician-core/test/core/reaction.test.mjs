import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  REACTION_FRAME_PREFIX, GESTURES, encodeReaction, isReactionFrame, decodeReaction, reactionTarget,
} from '../../js/core/reaction.js';
import { bucketLength, buildPayload, PAYLOAD_HEADER_BYTES } from '../../js/lib/envelope.js';
import { utf8Bytes } from '../../js/lib/bytes.js';

const TARGET = 'LPJNul-wow4m6Dsqxbning';
const frameText = (body) => REACTION_FRAME_PREFIX + JSON.stringify(body);
const contentLength = (text) => PAYLOAD_HEADER_BYTES + utf8Bytes(text).length + 1;

test('the prefix is r1 and there are six gestures', () => {
  assert.equal(REACTION_FRAME_PREFIX, 'r1');
  assert.deepEqual([...GESTURES], ['heart', 'laugh', 'surprise', 'sad', 'thanks', 'thumbs-up']);
  assert.ok(Object.isFrozen(GESTURES));
});

test('every gesture and a retraction round-trip', () => {
  for (const gesture of [...GESTURES, null]) {
    const text = encodeReaction({ target: TARGET, gesture });
    assert.ok(text.startsWith(REACTION_FRAME_PREFIX));
    assert.equal(isReactionFrame(text), true);
    assert.deepEqual(decodeReaction(text), { target: TARGET, gesture });
  }
});

test('encodeReaction refuses an unknown gesture or a malformed target', () => {
  assert.throws(() => encodeReaction({ target: TARGET, gesture: 'wave' }), RangeError);
  assert.throws(() => encodeReaction({ target: TARGET }), RangeError);
  assert.throws(() => encodeReaction({ target: TARGET.slice(1), gesture: 'heart' }), RangeError);
  assert.throws(() => encodeReaction({ target: `${TARGET}A`, gesture: 'heart' }), RangeError);
  assert.throws(() => encodeReaction({ target: `${TARGET.slice(0, 21)}+`, gesture: 'heart' }), RangeError);
  assert.throws(() => encodeReaction(null), RangeError);
});

test('malformed frames decode to null', () => {
  const cases = [
    frameText({ t: TARGET, g: 'wave' }),
    frameText({ t: TARGET, g: 'Heart' }),
    frameText({ t: TARGET.slice(1), g: 'heart' }),
    frameText({ t: `${TARGET}AA`, g: 'heart' }),
    frameText({ t: `${TARGET.slice(0, 21)}B`, g: 'heart' }),
    frameText({ t: 42, g: 'heart' }),
    frameText({ t: TARGET, g: 'heart', x: 1 }),
    frameText({ t: TARGET }),
    frameText({ g: 'heart' }),
    frameText([TARGET, 'heart']),
    `${REACTION_FRAME_PREFIX}null`,
    `${REACTION_FRAME_PREFIX}{not json`,
    `g1${JSON.stringify({ t: TARGET, g: 'heart' })}`,
    `m1${JSON.stringify({ t: TARGET, g: 'heart' })}`,
    JSON.stringify({ t: TARGET, g: 'heart' }),
    ` ${frameText({ t: TARGET, g: 'heart' })}`,
    frameText({ t: TARGET, g: 'heart' }) + ' '.repeat(4096),
    'hello',
    '',
    undefined,
    null,
    42,
  ];
  for (const text of cases) assert.equal(decodeReaction(text), null, String(text).slice(0, 60));
});

test('isReactionFrame is false for text that merely contains r1', () => {
  for (const text of ['r1', 'r1 is my favourite road', 'see r1{"t":"x"}', 'R1{"t":"x"}', ' r1{}', 'hello r1', null, undefined, 7]) {
    assert.equal(isReactionFrame(text), false, String(text));
  }
});

test('reactionTarget is the base64url of the first 16 bytes of SHA-256 over the wire text', async () => {
  assert.equal(await reactionTarget('hello'), TARGET);
  const target = await reactionTarget('𐤀𐤁𐤂 wire text');
  assert.match(target, /^[A-Za-z0-9_-]{22}$/);
  assert.ok(isReactionFrame(encodeReaction({ target, gesture: 'thanks' })));
});

test('every reaction frame lands in one padding bucket, the smallest above a bare short message', () => {
  const buckets = new Set([...GESTURES, null].map((gesture) => bucketLength(contentLength(encodeReaction({ target: TARGET, gesture })))));
  assert.deepEqual([...buckets], [64]);
  const longest = encodeReaction({ target: TARGET, gesture: 'thumbs-up' });
  assert.ok(buildPayload(longest, 0, () => 0).length === 64);
});
