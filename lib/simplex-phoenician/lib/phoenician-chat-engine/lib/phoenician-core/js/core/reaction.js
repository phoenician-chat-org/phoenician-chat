import { toBase64Url, utf8Bytes } from '../lib/bytes.js';
import { sha256Bytes } from '../lib/crypto.js';

export const REACTION_FRAME_PREFIX = 'r1';
export const GESTURES = Object.freeze(['heart', 'laugh', 'surprise', 'sad', 'thanks', 'thumbs-up']);

const TARGET_BYTES = 16;
const TARGET_PATTERN = /^[A-Za-z0-9_-]{21}[AQgw]$/;
const FRAME_KEYS = Object.freeze(['t', 'g']);
const REACTION_FRAME_MAX_BYTES = 64;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validTarget = (value) => typeof value === 'string' && TARGET_PATTERN.test(value);
const validGesture = (value) => value === null || GESTURES.includes(value);

export async function reactionTarget(wireText) {
  return toBase64Url((await sha256Bytes(wireText)).slice(0, TARGET_BYTES));
}

export function isReactionFrame(text) {
  return typeof text === 'string' && text.startsWith(`${REACTION_FRAME_PREFIX}{`);
}

export function encodeReaction(reaction) {
  if (!isPlainObject(reaction) || !validTarget(reaction.target) || !validGesture(reaction.gesture)) {
    throw new RangeError('REACTION_INVALID');
  }
  return REACTION_FRAME_PREFIX + JSON.stringify({ t: reaction.target, g: reaction.gesture });
}

export function decodeReaction(text) {
  if (!isReactionFrame(text) || utf8Bytes(text).length > REACTION_FRAME_MAX_BYTES) return null;
  let frame;
  try {
    frame = JSON.parse(text.slice(REACTION_FRAME_PREFIX.length));
  } catch {
    return null;
  }
  if (!isPlainObject(frame)) return null;
  const keys = Object.keys(frame);
  if (keys.length !== FRAME_KEYS.length || !FRAME_KEYS.every((key) => keys.includes(key))) return null;
  if (!validTarget(frame.t) || !validGesture(frame.g)) return null;
  return { target: frame.t, gesture: frame.g };
}
