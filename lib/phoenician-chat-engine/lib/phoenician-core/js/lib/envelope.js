import { MESSAGE_OVERHEAD_BYTES, sha256Bytes } from './crypto.js';
import { toHex, utf8Bytes } from './bytes.js';

export const FRAME_TYPE_BYTES = 1;
export const TIMESTAMP_BYTES = 4;
export const LIFETIME_BYTES = 4;
export const PAYLOAD_HEADER_BYTES = FRAME_TYPE_BYTES + TIMESTAMP_BYTES + LIFETIME_BYTES;

export const FRAME_TYPE_MESSAGE = 0;
export const NO_LIFETIME = 0;
export const MESSAGE_LIFETIMES = Object.freeze({ '1h': 3600, '1d': 86400, '1w': 604800 });

const CLASS_BY_LIFETIME = Object.freeze({
  [MESSAGE_LIFETIMES['1h']]: 'h',
  [MESSAGE_LIFETIMES['1d']]: 'd',
  [MESSAGE_LIFETIMES['1w']]: 'w',
  [NO_LIFETIME]: 'w',
});

export function isMessageLifetime(lifetime) {
  return Number.isInteger(lifetime) && Object.hasOwn(CLASS_BY_LIFETIME, lifetime);
}

export function lifetimeClass(lifetime) {
  return isMessageLifetime(lifetime) ? CLASS_BY_LIFETIME[lifetime] : null;
}

export function checkExpiry(timestampSeconds, lifetime, nowSeconds = Math.floor(Date.now() / 1000)) {
  const expiresAt = lifetime ? timestampSeconds + lifetime : null;
  return { expired: expiresAt !== null && nowSeconds > expiresAt, expiresAt };
}

export const DEFAULT_FRESHNESS_WINDOW_SECONDS = 7 * 24 * 60 * 60;

const FUTURE_TOLERANCE_SECONDS = 60;


export function checkFreshness(timestampSeconds, now = Math.floor(Date.now() / 1000), windowSeconds = DEFAULT_FRESHNESS_WINDOW_SECONDS) {
  const ageSeconds = now - timestampSeconds;
  if (ageSeconds < -FUTURE_TOLERANCE_SECONDS) return { status: 'future', ageSeconds };
  if (ageSeconds > windowSeconds) return { status: 'stale', ageSeconds };
  return { status: 'ok', ageSeconds };
}

export async function messageCacheKey(wireBytes) {
  return toHex((await sha256Bytes(wireBytes)).slice(0, 16));
}

export const MAX_MESSAGE_BYTES = 4096;

const PAD_MARKER = 0x80;

const MIN_PADDED_BYTES = 32;

export function randomBelow(n) {
  if (!Number.isInteger(n) || n < 1 || n > 2 ** 32) {
    throw new RangeError(`randomBelow: n must be an integer in [1, 2^32], got ${n}`);
  }
  if (n === 1) return 0;
  const limit = Math.floor(2 ** 32 / n) * n;
  const buf = new Uint32Array(1);
  for (;;) {
    crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % n;
  }
}

function floorLog2(x) {
  return 31 - Math.clz32(x);
}

export function paddingStep(x) {
  if (x < 2) return MIN_PADDED_BYTES;
  const e = floorLog2(x);
  const s = floorLog2(e) + 1;
  return Math.max(MIN_PADDED_BYTES, 2 ** (e - s));
}

export function bucketLength(contentLength) {
  const step = paddingStep(contentLength);
  return Math.max(MIN_PADDED_BYTES, Math.ceil(contentLength / step) * step);
}

export function paddedLength(contentLength, rand = randomBelow) {
  const bucket = bucketLength(contentLength);
  return bucket + rand(paddingStep(bucket));
}

export function buildPayload(message, timestampSeconds, rand = randomBelow, { frameType = FRAME_TYPE_MESSAGE, lifetime = NO_LIFETIME } = {}) {
  if (frameType !== FRAME_TYPE_MESSAGE) throw new RangeError(`buildPayload: unsupported frame type ${frameType}`);
  if (!isMessageLifetime(lifetime)) throw Object.assign(new RangeError(`buildPayload: invalid lifetime ${lifetime}`), { code: 'BAD_LIFETIME' });
  const messageBytes = utf8Bytes(message);
  if (messageBytes.length > MAX_MESSAGE_BYTES) {
    throw Object.assign(new Error(`Message too long: ${messageBytes.length} bytes (max ${MAX_MESSAGE_BYTES}).`), { code: 'MESSAGE_TOO_LONG' });
  }
  const contentLength = PAYLOAD_HEADER_BYTES + messageBytes.length + 1;
  const payload = new Uint8Array(paddedLength(contentLength, rand));
  const view = new DataView(payload.buffer);
  payload[0] = frameType;
  view.setUint32(FRAME_TYPE_BYTES, timestampSeconds, false);
  view.setUint32(FRAME_TYPE_BYTES + TIMESTAMP_BYTES, lifetime, false);
  payload.set(messageBytes, PAYLOAD_HEADER_BYTES);
  payload[PAYLOAD_HEADER_BYTES + messageBytes.length] = PAD_MARKER;
  return payload;
}

export function parsePayload(bytes) {
  let end = bytes.length - 1;
  while (end >= 0 && bytes[end] === 0) end -= 1;
  if (end < PAYLOAD_HEADER_BYTES || bytes[end] !== PAD_MARKER) {
    throw Object.assign(new Error('Malformed message payload (padding marker not found).'), { code: 'MALFORMED_PAYLOAD' });
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, PAYLOAD_HEADER_BYTES);
  const frameType = bytes[0];
  const timestampSeconds = view.getUint32(FRAME_TYPE_BYTES, false);
  const lifetime = view.getUint32(FRAME_TYPE_BYTES + TIMESTAMP_BYTES, false);
  const message = new TextDecoder('utf-8', { fatal: true }).decode(bytes.slice(PAYLOAD_HEADER_BYTES, end));
  return { frameType, timestampSeconds, lifetime, message };
}

const MAX_PADDED_BYTES = bucketLength(PAYLOAD_HEADER_BYTES + MAX_MESSAGE_BYTES + 1);
export const MAX_WIRE_BYTES = MESSAGE_OVERHEAD_BYTES + MAX_PADDED_BYTES + paddingStep(MAX_PADDED_BYTES) - 1;
