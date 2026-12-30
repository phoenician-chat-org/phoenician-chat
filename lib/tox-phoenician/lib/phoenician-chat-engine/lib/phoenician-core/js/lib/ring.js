import { utf8Bytes, toBase64, fromBase64, concatBytes } from './bytes.js';
import { CHAIN_SPECS, CLASSES, FS_EPOCH_SECONDS, FS_ORIGIN_EPOCH, keyDeletionTime, slotAt } from './chain.js';

export const RING_VERSION = 1;
export const RING_ID_BYTES = 16;
export const RING_KEY_BYTES = 32;

const MASK_LABEL = utf8Bytes('phoenician/ring/1');
const HKDF_SALT = new Uint8Array(32);
const SLOT_NAME = /^(0|[1-9][0-9]*)$/;

function randomBase64(length) {
  return toBase64(crypto.getRandomValues(new Uint8Array(length)));
}

function isBase64Of(value, length) {
  if (typeof value !== 'string') return false;
  try {
    const bytes = fromBase64(value);
    return bytes.length === length && toBase64(bytes) === value;
  } catch {
    return false;
  }
}

function isSlotName(name) {
  return SLOT_NAME.test(name) && Number.isSafeInteger(Number(name));
}

function isSeen(value) {
  return value === undefined || (Number.isSafeInteger(value) && value >= 0);
}

export function isRing(value) {
  if (!value || typeof value !== 'object' || value.v !== RING_VERSION) return false;
  if (!isBase64Of(value.id, RING_ID_BYTES) || !isSeen(value.seen)) return false;
  const { keys } = value;
  if (!keys || typeof keys !== 'object' || Object.keys(keys).length !== CLASSES.length) return false;
  return CLASSES.every((cls) => {
    const slots = keys[cls];
    if (!slots || typeof slots !== 'object' || Array.isArray(slots)) return false;
    return Object.entries(slots).every(([name, key]) => isSlotName(name) && isBase64Of(key, RING_KEY_BYTES));
  });
}

export function createRing() {
  return { v: RING_VERSION, id: randomBase64(RING_ID_BYTES), keys: { h: {}, d: {}, w: {} } };
}

export function tendRing(ring, nowSeconds, { elapsedSeconds = 0 } = {}) {
  if (!Number.isFinite(nowSeconds)) throw new RangeError('ring: invalid time');
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) throw new RangeError('ring: invalid elapsed time');
  if (nowSeconds < FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS) return { ring, changed: false };
  const effective = Math.floor(Math.max(nowSeconds, (ring.seen ?? 0) + elapsedSeconds));
  let changed = false;
  const keys = {};
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const kept = {};
    for (const [name, key] of Object.entries(ring.keys[cls])) {
      if (keyDeletionTime(Number(name), spec) <= effective) changed = true;
      else kept[name] = key;
    }
    const now = slotAt(nowSeconds, spec);
    const lowest = Math.max(now - spec.graceSlots, slotAt(FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS, spec));
    for (let slot = lowest; slot <= now + spec.leadSlots; slot++) {
      if (keyDeletionTime(slot, spec) <= effective) continue;
      if (!(String(slot) in kept)) {
        kept[slot] = randomBase64(RING_KEY_BYTES);
        changed = true;
      }
    }
    keys[cls] = kept;
  }
  return changed ? { ring: { v: RING_VERSION, id: ring.id, seen: effective, keys }, changed } : { ring, changed };
}

function slotBytes(slot) {
  const bytes = new Uint8Array(8);
  new DataView(bytes.buffer).setBigUint64(0, BigInt(slot));
  return bytes;
}

export async function ringMask(ring, cls, slot, nonce) {
  const ringKey = ring?.keys?.[cls]?.[String(slot)];
  if (!ringKey) return null;
  const key = await crypto.subtle.importKey('raw', fromBase64(ringKey), 'HKDF', false, ['deriveBits']);
  const info = concatBytes(MASK_LABEL, nonce, slotBytes(slot));
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info }, key, RING_KEY_BYTES * 8));
}
