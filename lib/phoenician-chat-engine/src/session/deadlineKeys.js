import { createHash, randomBytes } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import {
  DEADLINE_EXPIRED, DEADLINE_GONE, DEADLINE_KEY, DEADLINE_KEY_BYTES, DEADLINE_NOT_NOW, RING_MARK_BYTES, RingNotReadyError,
  createDeadlineKeyCache, createRingMark, deadlineAlias, deadlineKeysToDelete, deadlinePassed, effectiveTime, encodeRingMark,
  decodeRingMark, markMade, parseDeadlineAlias, startRingMark, tendDeadlineKeys,
} from '../../lib/phoenician-core/js/lib/deadline.js';
import { CHAIN_SPECS, CLASSES } from '../../lib/phoenician-core/js/lib/chain.js';
import { KEY_OPS, KEY_STATUS, askKeystore } from './deviceKeys.js';

export const RING_FILE = 'ring';
export const RING_MARK_FILE = 'ring-mark';
export const RING_CELL_BYTES = 128;

const RING_TMP = `${RING_FILE}.tmp`;
const RING_MARK_TMP = `${RING_MARK_FILE}.tmp`;
const CELL_FIELDS_BYTES = 4 + 1 + 8 + DEADLINE_KEY_BYTES;
const CELL_CHECK_BYTES = 32;
const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));
const NOT_NOW = Object.freeze({ status: DEADLINE_NOT_NOW });
const ANSWER_KEY = 'key';
const ANSWER_ABSENT = 'absent';
const ANSWER_ERROR = 'error';
const coded = (err) => typeof err?.code === 'string' && /^(E[A-Z]+|KEY_[A-Z_]+)$/.test(err.code);

export function ringCellCounts() {
  return Object.freeze(Object.fromEntries(CLASSES.map((cls) => [cls, CHAIN_SPECS[cls].graceSlots + CHAIN_SPECS[cls].leadSlots + 1])));
}

const COUNTS = ringCellCounts();
const OFFSETS = Object.freeze(Object.fromEntries(CLASSES.map((cls, i) => [cls, CLASSES.slice(0, i).reduce((n, c) => n + COUNTS[c], 0)])));
export const RING_FILE_BYTES = CLASSES.reduce((n, cls) => n + COUNTS[cls], 0) * RING_CELL_BYTES;

export function ringCellIndex(cls, slot) {
  return OFFSETS[cls] + (slot % COUNTS[cls]);
}

function cellFields(g, cls, slot, key) {
  const out = new Uint8Array(CELL_FIELDS_BYTES);
  const view = new DataView(out.buffer);
  view.setUint32(0, g);
  out[4] = CLASSES.indexOf(cls);
  view.setBigUint64(5, BigInt(slot));
  out.set(key, 13);
  return out;
}

const cellCheck = (fields) => new Uint8Array(createHash('sha256').update(fields).digest());

export function encodeRingCell({ g, cls, slot, key }, fill) {
  const fields = cellFields(g, cls, slot, key);
  const out = new Uint8Array(RING_CELL_BYTES);
  out.set(fields, 0);
  out.set(cellCheck(fields), CELL_FIELDS_BYTES);
  out.set(fill.subarray(0, RING_CELL_BYTES - CELL_FIELDS_BYTES - CELL_CHECK_BYTES), CELL_FIELDS_BYTES + CELL_CHECK_BYTES);
  return out;
}

export function decodeRingCell(bytes) {
  const fields = bytes.subarray(0, CELL_FIELDS_BYTES);
  const check = cellCheck(fields);
  let differs = 0;
  for (let i = 0; i < CELL_CHECK_BYTES; i++) differs |= check[i] ^ bytes[CELL_FIELDS_BYTES + i];
  if (differs !== 0) return null;
  const view = new DataView(fields.buffer, fields.byteOffset, fields.byteLength);
  const cls = CLASSES[fields[4]];
  const slot = Number(view.getBigUint64(5));
  if (!cls || !Number.isSafeInteger(slot)) return null;
  return { g: view.getUint32(0), cls, slot, key: fields.slice(13, 13 + DEADLINE_KEY_BYTES) };
}

async function withFile(files, name, write, run) {
  const h = await files.openFile(name, { write });
  try {
    return await run(h);
  } finally {
    await files.close(h);
  }
}

async function replaceWhole(files, name, tmp, bytes) {
  const h = await files.createFile(tmp, { exclusive: false });
  try {
    await files.write(h, 0, bytes);
    await files.sync(h);
  } finally {
    await files.close(h);
  }
  await files.rename(tmp, name);
  await files.syncDir('');
}

export function androidDeadlineDevice(bridge) {
  const aliasBytes = (g, cls, slot) => ascii(deadlineAlias(g, cls, slot));
  const must = async (op, input) => {
    const { status, value } = await askKeystore(bridge, op, input);
    if (status !== KEY_STATUS.ok) throw Object.assign(new Error(`deadline key ${op}`), { code: 'KEY_FAILED' });
    return value;
  };
  return Object.freeze({
    platform: 'android',
    ringPresent: async (present) => present.length > 0,
    async present() {
      const text = String.fromCharCode(...(await must(KEY_OPS.deadlineList)));
      return text.split('\n').map(parseDeadlineAlias).filter(Boolean);
    },
    async make(g, cls, slot) {
      await must(KEY_OPS.deadlineMake, aliasBytes(g, cls, slot));
    },
    async key(g, cls, slot) {
      const { status, value } = await askKeystore(bridge, KEY_OPS.deadlineKey, aliasBytes(g, cls, slot));
      if (status === KEY_STATUS.ok && value.length === DEADLINE_KEY_BYTES) return { answer: ANSWER_KEY, key: value };
      return { answer: status === KEY_STATUS.absent ? ANSWER_ABSENT : ANSWER_ERROR };
    },
    async remove(g, cls, slot) {
      await must(KEY_OPS.deadlineDelete, aliasBytes(g, cls, slot));
    },
  });
}

export function linuxDeadlineDevice(files, { random = (n) => new Uint8Array(randomBytes(n)) } = {}) {
  const readCell = (index) => withFile(files, RING_FILE, false, (h) => files.read(h, index * RING_CELL_BYTES, RING_CELL_BYTES));
  const writeCell = (index, bytes) => withFile(files, RING_FILE, true, async (h) => {
    await files.write(h, index * RING_CELL_BYTES, bytes);
    await files.sync(h);
  });
  const holds = (cell, g, cls, slot) => cell && cell.g === g && cell.cls === cls && cell.slot === slot;
  return Object.freeze({
    platform: 'linux',
    ringPresent: () => files.exists(RING_FILE),
    async present() {
      if (!(await files.exists(RING_FILE))) return [];
      const all = await withFile(files, RING_FILE, false, (h) => files.read(h, 0, RING_FILE_BYTES));
      const out = [];
      for (let i = 0; i < RING_FILE_BYTES / RING_CELL_BYTES; i++) {
        const cell = decodeRingCell(all.subarray(i * RING_CELL_BYTES, (i + 1) * RING_CELL_BYTES));
        if (cell && ringCellIndex(cell.cls, cell.slot) === i) out.push({ g: cell.g, cls: cell.cls, slot: cell.slot });
      }
      return out;
    },
    async ensure() {
      if (await files.exists(RING_FILE)) return;
      await replaceWhole(files, RING_FILE, RING_TMP, random(RING_FILE_BYTES));
    },
    async make(g, cls, slot, effective) {
      const index = ringCellIndex(cls, slot);
      const held = decodeRingCell(await readCell(index));
      if (holds(held, g, cls, slot)) return;
      if (held && held.g === g && !deadlinePassed(held.cls, held.slot, effective)) {
        throw Object.assign(new Error('ring cell in use'), { code: 'EBUSY' });
      }
      await writeCell(index, encodeRingCell({ g, cls, slot, key: random(DEADLINE_KEY_BYTES) }, random(RING_CELL_BYTES)));
    },
    async key(g, cls, slot) {
      let cell;
      try {
        cell = decodeRingCell(await readCell(ringCellIndex(cls, slot)));
      } catch (err) {
        if (!coded(err)) throw err;
        return { answer: ANSWER_ERROR };
      }
      return holds(cell, g, cls, slot) ? { answer: ANSWER_KEY, key: cell.key } : { answer: ANSWER_ABSENT };
    },
    async remove(g, cls, slot) {
      const index = ringCellIndex(cls, slot);
      if (!holds(decodeRingCell(await readCell(index)), g, cls, slot)) return;
      await writeCell(index, random(RING_CELL_BYTES));
    },
  });
}

async function readMark(files) {
  try {
    if (!(await files.exists(RING_MARK_FILE))) return { markBytes: null, markReadable: true };
    const { size } = await files.stat(RING_MARK_FILE);
    if (size !== RING_MARK_BYTES) return { markBytes: null, markReadable: true };
    const markBytes = await withFile(files, RING_MARK_FILE, false, (h) => files.read(h, 0, RING_MARK_BYTES));
    return { markBytes, markReadable: true };
  } catch (err) {
    if (!coded(err)) throw err;
    return { markBytes: null, markReadable: false };
  }
}

function sameMark(a, b) {
  if (!a || !b) return false;
  const left = encodeRingMark(a);
  const right = encodeRingMark(b);
  return left.every((byte, i) => byte === right[i]);
}

async function floorOf(seenFloor) {
  try {
    const seen = await seenFloor();
    return Number.isSafeInteger(seen) && seen > 0 ? seen : 0;
  } catch {
    return 0;
  }
}

function floorFromKeys(present) {
  const times = present.map(({ cls, slot }) => (slot - CHAIN_SPECS[cls].leadSlots) * CHAIN_SPECS[cls].slotSeconds);
  return Math.max(0, ...times.filter(Number.isSafeInteger));
}

export function createDeadlineKeys({
  device, files, now = () => Date.now() / 1000, monotonic = () => performance.now() / 1000, seenFloor = async () => 0,
} = {}) {
  if (!device || !files) throw new TypeError('createDeadlineKeys needs device and files');
  const cache = createDeadlineKeyCache();
  let mark = null;
  let readAt = 0;
  let tending = Promise.resolve();
  const elapsed = () => Math.max(0, monotonic() - readAt);

  async function writeMark(next) {
    await replaceWhole(files, RING_MARK_FILE, RING_MARK_TMP, encodeRingMark(next));
    mark = next;
  }

  async function removeKeys(keys) {
    let removed = 0;
    for (const { g, cls, slot } of keys) {
      try {
        await device.remove(g, cls, slot);
        cache.forget(g, cls, slot);
        removed++;
      } catch (err) {
        if (!coded(err)) throw err;
        continue;
      }
    }
    return removed;
  }

  return Object.freeze({
    tend(options) {
      const run = tending.then(() => tendOnce(options));
      tending = run.catch(() => {});
      return run;
    },

    async ask(cls, slot) {
      await tending;
      return askNow(cls, slot);
    },

    reset(options) {
      const run = tending.then(() => resetOnce(options));
      tending = run.catch(() => {});
      return run;
    },

    async effective() {
      await tending;
      return mark ? effectiveTime(mark, now(), elapsed()) : Math.floor(now());
    },

    forget: (g, cls, slot) => cache.forget(g, cls, slot),
    clear: () => cache.clear(),
    get cached() {
      return cache.size;
    },
  });

  async function tendOnce({ headExists = false } = {}) {
    const nowSeconds = now();
    const { markBytes, markReadable } = await readMark(files);
    let present = null;
    try {
      present = await device.present();
    } catch (err) {
      if (!coded(err)) throw err;
      present = null;
    }
    readAt = monotonic();
    const decoded = markBytes ? decodeRingMark(markBytes) : null;
    if (present === null) {
      mark = decoded;
      return { branch: DEADLINE_NOT_NOW, made: 0, removed: 0 };
    }
    const ringPresent = await device.ringPresent(present).catch((err) => { if (!coded(err)) throw err; return true; });
    const start = startRingMark({
      markBytes: decoded ? markBytes : null, markReadable, present, ringPresent, headExists, nowSeconds,
    });
    if (!start.mark) {
      mark = null;
      const removed = await removeKeys(present.filter(({ cls, slot }) => deadlinePassed(cls, slot, nowSeconds)));
      return { branch: start.branch, made: 0, removed };
    }
    if (start.branch === 'fresh' || start.branch === 'rebuilt') {
      start.mark.seen = Math.max(start.mark.seen, floorFromKeys(present), await floorOf(seenFloor));
    }
    const { mark: tended, effective, make } = tendDeadlineKeys(start.mark, nowSeconds);
    const removed = await removeKeys(deadlineKeysToDelete(present, tended, effective));
    mark = decoded;
    let current = tended;
    let made = 0;
    try {
      if (device.ensure) await device.ensure();
      if (start.branch !== 'read' || !sameMark(tended, decoded)) await writeMark(tended);
      else mark = tended;
      for (const { cls, slot } of make) {
        current = markMade(current, cls, slot);
        await writeMark(current);
        try {
          await device.make(current.g, cls, slot, effective);
          made++;
        } catch (err) {
          if (!coded(err)) throw err;
          continue;
        }
      }
    } catch (err) {
      if (!coded(err)) throw err;
      return { branch: start.branch, made, removed, stopped: true };
    }
    return { branch: start.branch, made, removed };
  }

  async function resetOnce({ headExists = true } = {}) {
    await tendOnce({ headExists });
    if (!mark) throw new RingNotReadyError(null);
    await writeMark({ ...createRingMark(mark.g + 1), seen: mark.seen });
    cache.clear();
    const present = Math.max(0, Math.floor(now()));
    if (present < mark.seen && await deleteOlderKeys()) await moveTimeBack(present);
    return tendOnce({ headExists });
  }

  async function olderKeys() {
    return (await device.present()).filter(({ g }) => g !== mark.g);
  }

  async function deleteOlderKeys() {
    try {
      const old = await olderKeys();
      const removed = await removeKeys(old);
      return removed === old.length && (await olderKeys()).length === 0;
    } catch (err) {
      if (!coded(err)) throw err;
      return false;
    }
  }

  async function moveTimeBack(seen) {
    try {
      await writeMark({ ...mark, seen });
    } catch (err) {
      if (!coded(err)) throw err;
    }
  }

  async function askNow(cls, slot) {
    if (!mark) return NOT_NOW;
    const effective = effectiveTime(mark, now(), elapsed());
    if (deadlinePassed(cls, slot, effective)) return { status: DEADLINE_EXPIRED };
    const cached = cache.get(mark.g, cls, slot);
    if (cached) return { status: DEADLINE_KEY, key: cached };
    let found;
    try {
      found = await device.key(mark.g, cls, slot);
    } catch (err) {
      if (!coded(err)) throw err;
      return NOT_NOW;
    }
    if (found.answer === ANSWER_KEY) {
      const key = new Uint8Array(found.key);
      cache.put(mark.g, cls, slot, key);
      return { status: DEADLINE_KEY, key };
    }
    if (found.answer === ANSWER_ABSENT && mark.made[cls] !== null && slot <= mark.made[cls]) return { status: DEADLINE_GONE };
    return NOT_NOW;
  }
}
