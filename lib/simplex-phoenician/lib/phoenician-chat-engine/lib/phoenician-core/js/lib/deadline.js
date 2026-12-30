import { CHAIN_SPECS, CLASSES, FS_EPOCH_SECONDS, FS_ORIGIN_EPOCH, keyDeletionTime, slotAt } from './chain.js';

export const DEADLINE_KEY = 'key';
export const DEADLINE_NOT_NOW = 'not-now';
export const DEADLINE_GONE = 'gone';
export const DEADLINE_EXPIRED = 'expired';
export const DEADLINE_KEY_BYTES = 32;
export const RING_NOT_READY = 'RING_NOT_READY';
export const RING_MARK_VERSION = 1;
export const RING_MARK_BYTES = 1 + 4 + 8 + 8 * 3;

const NOT_NOW = Object.freeze({ status: DEADLINE_NOT_NOW });
const ALIAS = /^rk-(0|[1-9][0-9]*)-([hdw])-(0|[1-9][0-9]*)$/;
const NONE_MADE = -1n;

export class RingNotReadyError extends Error {
  constructor(state = null) {
    super('deadline keys not ready');
    this.code = RING_NOT_READY;
    this.state = state;
  }
}

export async function askDeadlineKey(keys, cls, slot) {
  let result;
  try {
    result = await keys(cls, slot);
  } catch {
    return NOT_NOW;
  }
  if (!result || typeof result !== 'object') return NOT_NOW;
  if (result.status === DEADLINE_KEY) {
    return result.key instanceof Uint8Array && result.key.length === DEADLINE_KEY_BYTES ? { status: DEADLINE_KEY, key: result.key } : NOT_NOW;
  }
  if (result.status === DEADLINE_GONE || result.status === DEADLINE_EXPIRED) return { status: result.status };
  return NOT_NOW;
}

export function effectiveTime(mark, nowSeconds, elapsedSeconds = 0) {
  if (!Number.isFinite(nowSeconds)) throw new RangeError('deadline: invalid time');
  if (!Number.isFinite(elapsedSeconds) || elapsedSeconds < 0) throw new RangeError('deadline: invalid elapsed time');
  return Math.floor(Math.max(nowSeconds, (mark?.seen ?? 0) + elapsedSeconds));
}

export function deadlinePassed(cls, slot, effectiveSeconds) {
  return keyDeletionTime(slot, CHAIN_SPECS[cls]) <= effectiveSeconds;
}

export function deadlineAlias(g, cls, slot) {
  if (!Number.isSafeInteger(g) || g < 0 || !CLASSES.includes(cls) || !Number.isSafeInteger(slot) || slot < 0) {
    throw new RangeError('deadline: invalid alias parts');
  }
  return `rk-${g}-${cls}-${slot}`;
}

export function parseDeadlineAlias(name) {
  const match = typeof name === 'string' ? ALIAS.exec(name) : null;
  if (!match) return null;
  const g = Number(match[1]);
  const slot = Number(match[3]);
  return Number.isSafeInteger(g) && Number.isSafeInteger(slot) ? { g, cls: match[2], slot } : null;
}

export function createRingMark(g = 0) {
  return { v: RING_MARK_VERSION, g, seen: 0, made: { h: null, d: null, w: null } };
}

export function isRingMark(value) {
  if (!value || typeof value !== 'object' || value.v !== RING_MARK_VERSION) return false;
  if (!Number.isSafeInteger(value.g) || value.g < 0 || value.g > 0xffffffff) return false;
  if (!Number.isSafeInteger(value.seen) || value.seen < 0) return false;
  const { made } = value;
  if (!made || typeof made !== 'object' || Object.keys(made).length !== CLASSES.length) return false;
  return CLASSES.every((cls) => made[cls] === null || (Number.isSafeInteger(made[cls]) && made[cls] >= 0));
}

export function encodeRingMark(mark) {
  if (!isRingMark(mark)) throw new TypeError('deadline: invalid ring mark');
  const bytes = new Uint8Array(RING_MARK_BYTES);
  const view = new DataView(bytes.buffer);
  view.setUint8(0, mark.v);
  view.setUint32(1, mark.g);
  view.setBigUint64(5, BigInt(mark.seen));
  CLASSES.forEach((cls, index) => {
    view.setBigInt64(13 + index * 8, mark.made[cls] === null ? NONE_MADE : BigInt(mark.made[cls]));
  });
  return bytes;
}

export function decodeRingMark(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== RING_MARK_BYTES) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const made = {};
  for (const [index, cls] of CLASSES.entries()) {
    const value = view.getBigInt64(13 + index * 8);
    made[cls] = value === NONE_MADE ? null : Number(value);
  }
  const mark = { v: view.getUint8(0), g: view.getUint32(1), seen: Number(view.getBigUint64(5)), made };
  return isRingMark(mark) ? mark : null;
}

export function markMade(mark, cls, slot) {
  if (!isRingMark(mark) || !CLASSES.includes(cls) || !Number.isSafeInteger(slot) || slot < 0) {
    throw new RangeError('deadline: invalid made slot');
  }
  if (mark.made[cls] !== null && slot <= mark.made[cls]) throw new RangeError('deadline: slot already made');
  return { ...mark, made: { ...mark.made, [cls]: slot } };
}

function lowestLiveSlot(spec, effectiveSeconds) {
  const origin = slotAt(FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS, spec);
  return Math.max(origin, Math.floor(effectiveSeconds / spec.slotSeconds) - spec.graceSlots);
}

export function tendDeadlineKeys(mark, nowSeconds, { elapsedSeconds = 0 } = {}) {
  if (!isRingMark(mark)) throw new TypeError('deadline: invalid ring mark');
  const effective = effectiveTime(mark, nowSeconds, elapsedSeconds);
  const next = { ...mark, seen: Math.max(mark.seen, effective) };
  const make = [];
  if (nowSeconds >= FS_ORIGIN_EPOCH * FS_EPOCH_SECONDS) {
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      const from = Math.max(mark.made[cls] === null ? 0 : mark.made[cls] + 1, lowestLiveSlot(spec, effective));
      const to = slotAt(nowSeconds, spec) + spec.leadSlots;
      for (let slot = from; slot <= to; slot++) make.push({ cls, slot });
    }
  }
  return { mark: next, effective, make };
}

export function deadlineKeysToDelete(present, mark, effectiveSeconds) {
  return present.filter(({ g, cls, slot }) => g !== mark.g || deadlinePassed(cls, slot, effectiveSeconds));
}

export function ringResetDue({ ringPresent, markPresent, headExists }) {
  return !ringPresent && !markPresent && headExists === true;
}

export function startRingMark({ markBytes, markReadable = true, present = [], ringPresent = present.length > 0, headExists = false, nowSeconds }) {
  if (!markReadable) return { branch: DEADLINE_NOT_NOW, mark: null };
  if (markBytes) {
    const mark = decodeRingMark(markBytes);
    return mark ? { branch: 'read', mark } : { branch: DEADLINE_NOT_NOW, mark: null };
  }
  if (present.length) {
    const g = Math.max(...present.map((key) => key.g));
    const mark = createRingMark(g);
    for (const { g: keyG, cls, slot } of present) {
      if (keyG === g && (mark.made[cls] === null || slot > mark.made[cls])) mark.made[cls] = slot;
    }
    mark.seen = Math.floor(nowSeconds);
    return { branch: 'rebuilt', mark };
  }
  if (ringPresent && headExists) return { branch: DEADLINE_NOT_NOW, mark: null };
  if (ringResetDue({ ringPresent, markPresent: false, headExists })) {
    const mark = createRingMark(0);
    for (const cls of CLASSES) {
      const spec = CHAIN_SPECS[cls];
      mark.made[cls] = slotAt(nowSeconds, spec) + spec.leadSlots;
    }
    mark.seen = Math.floor(nowSeconds);
    return { branch: 'reset', mark };
  }
  return { branch: 'fresh', mark: createRingMark(0) };
}

export function createDeadlineKeyCache() {
  const cached = new Map();
  const nameOf = (g, cls, slot) => deadlineAlias(g, cls, slot);
  const wipe = (key) => key.fill(0);
  return {
    get(g, cls, slot) {
      return cached.get(nameOf(g, cls, slot)) ?? null;
    },
    put(g, cls, slot, key) {
      const name = nameOf(g, cls, slot);
      const old = cached.get(name);
      if (old && old !== key) wipe(old);
      cached.set(name, key);
    },
    forget(g, cls, slot) {
      const name = nameOf(g, cls, slot);
      const key = cached.get(name);
      if (key) wipe(key);
      cached.delete(name);
    },
    clear() {
      for (const key of cached.values()) wipe(key);
      cached.clear();
    },
    get size() {
      return cached.size;
    },
  };
}
