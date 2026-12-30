import { utf8Bytes } from '../lib/bytes.js';

export const ROUTE_FRAME_PREFIX = 'ro1';
export const ROUTE_TRANSPORTS = Object.freeze(['tox', 'simplex']);
export const ROUTE_ADDRESS_MAX_BYTES = 512;

const FRAME_KEYS = Object.freeze(['t', 'a']);
const JSON_ESCAPE_FACTOR = 2;
const CONTROL_CHARACTER = /[\u0000-\u001f\u007f]/;

const emptyFrameLength = (transport) => (ROUTE_FRAME_PREFIX + JSON.stringify({ t: transport, a: '' })).length;
export const ROUTE_FRAME_MAX_BYTES = Math.max(...ROUTE_TRANSPORTS.map(emptyFrameLength)) + JSON_ESCAPE_FACTOR * ROUTE_ADDRESS_MAX_BYTES;

const isPlainObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const validTransport = (value) => ROUTE_TRANSPORTS.includes(value);
const validAddress = (value) => typeof value === 'string'
  && value.length > 0
  && value.isWellFormed()
  && !CONTROL_CHARACTER.test(value)
  && utf8Bytes(value).length <= ROUTE_ADDRESS_MAX_BYTES;

export function isRouteFrame(text) {
  return typeof text === 'string' && text.startsWith(`${ROUTE_FRAME_PREFIX}{`);
}

export function encodeRouteOffer(offer) {
  if (!isPlainObject(offer) || !validTransport(offer.transport) || !validAddress(offer.address)) {
    throw new RangeError('ROUTE_INVALID');
  }
  return ROUTE_FRAME_PREFIX + JSON.stringify({ t: offer.transport, a: offer.address });
}

export function decodeRouteOffer(text) {
  if (!isRouteFrame(text) || utf8Bytes(text).length > ROUTE_FRAME_MAX_BYTES) return null;
  let frame;
  try {
    frame = JSON.parse(text.slice(ROUTE_FRAME_PREFIX.length));
  } catch {
    return null;
  }
  if (!isPlainObject(frame)) return null;
  const keys = Object.keys(frame);
  if (keys.length !== FRAME_KEYS.length || !FRAME_KEYS.every((key) => keys.includes(key))) return null;
  if (!validTransport(frame.t) || !validAddress(frame.a)) return null;
  return { transport: frame.t, address: frame.a };
}
