import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  ROOM_BLOCK_BYTES, ROOM_BLOCK_PAYLOAD_BYTES, ROOM_CELL_STATE, ROOM_CURSOR_CELL_BYTES, ROOM_DIRECTION,
  ROOM_DRAW_LABELS, ROOM_HEAD_SLOT_BYTES, ROOM_PHASE, RoomError,
  blockPosition, cellKeyForStep, checkHeadSlot, countingCell, currentHeadSlot, cursorWriteTarget, drawIndexedValue,
  drawValue, encodeCursorCell, encodeHeadSlot, headPlain, historyAliasName, linuxCursorCheck, linuxHeadBody,
  linuxHeadPlain, linuxHeadTag, openCellBlock, openHeadBody, openStageBlock, openStateBlock, oweCellFields,
  parseCursorCell, parseHeadSlot, passCursorWrites, passOwed, passPhases, passPositions, regionLayout, roomKey,
  sealCellBlock, sealFillerBlock, sealHeadBody, sealStageBlock, sealStateBlock, sparePositions, splitHeadPlain,
  stateBlockIndex, cellBlockIndex, ctSelect,
} from '../../lib/phoenician-core/js/lib/room.js';
import { concatBytes, fromHex, toHex } from '../../lib/phoenician-core/js/lib/bytes.js';
import { ROOM_CRYPTO, nodeRoomCrypto } from './roomCrypto.js';

export const ROOMS_DIR = 'rooms';
export const DB_DIR = 'db';
export const DB_SETS = Object.freeze(['a', 'b']);
export const DB_HALVES = Object.freeze(['direct', 'tor']);
export const ROOM_FILE_NAMES = Object.freeze(['head', 'r0', 'r1', 'stage', 'cursor']);
export const FAIL_MARK_NAME = 'fail-mark';
export const FAIL_MARK_BYTES = 4096;
export const ROOM_MIN_FREE_BYTES = 100 * 1024 * 1024;

const H = ROOM_HEAD_SLOT_BYTES;
const CELL = ROOM_CURSOR_CELL_BYTES;
const BLOCK = ROOM_BLOCK_BYTES;
const PAYLOAD = ROOM_BLOCK_PAYLOAD_BYTES;
const L = ROOM_DRAW_LABELS;
const ENV_BYTES = 84;
const HEAD_FILL_BYTES = 2784;
const CURSOR_FILL_BYTES = 3999;
const BOOT_ID_BYTES = 16;
const NONCE_BYTES = 8;
const FILLER_PAYLOAD_BYTES = 32;
const ZERO_ID = new Uint8Array(16);
const TMP_NAME = /^(.+)\.([0-9a-f]{16})\.tmp$/;

export class RoomStoreError extends Error {
  constructor(code, cause) {
    super(code, cause ? { cause } : undefined);
    this.name = 'RoomStoreError';
    this.code = code;
  }
}

const fail = (code, cause) => { throw new RoomStoreError(code, cause); };
export const COPY_CHUNK_BYTES = 1 << 20;
const isIoError = (err) => typeof err?.code === 'string' && !(err instanceof RoomError) && !(err instanceof RoomStoreError);

export function roomFileSizes(layout = regionLayout()) {
  const region = layout.positions * BLOCK;
  return Object.freeze({ head: 2 * H, r0: region, r1: region, stage: 2 * layout.stateBlocks * BLOCK, cursor: 2 * CELL });
}

export function roomDir(id) {
  return `${ROOMS_DIR}/${id}`;
}

export function newRoomPred(D, opts = ROOM_CRYPTO) {
  return drawIndexedValue(D, L.scrub, 0, 16, opts);
}

export function linuxRoomKeys() {
  return Object.freeze({
    platform: 'linux',
    headTag: (covered) => linuxHeadTag(covered, ROOM_CRYPTO),
    cursorCheck: (fields) => linuxCursorCheck(fields, ROOM_CRYPTO),
  });
}

function ioError(code, message) {
  return Object.assign(new Error(message), { code });
}

export function nodeRoomFiles(root) {
  const at = (p) => path.join(root, ...p.split('/').filter(Boolean));
  return Object.freeze({
    openFile: (p, { write = true } = {}) => fs.promises.open(at(p), write ? 'r+' : 'r'),
    createFile: (p, { exclusive = true } = {}) => fs.promises.open(
      at(p), fs.constants.O_RDWR | fs.constants.O_CREAT | (exclusive ? fs.constants.O_EXCL : 0), 0o600,
    ),
    async read(h, offset, length) {
      const out = new Uint8Array(length);
      let done = 0;
      while (done < length) {
        const { bytesRead } = await h.read(out, done, length - done, offset + done);
        if (bytesRead === 0) throw ioError('EIO', 'short read');
        done += bytesRead;
      }
      return out;
    },
    async write(h, offset, bytes) {
      let done = 0;
      while (done < bytes.length) {
        const { bytesWritten } = await h.write(bytes, done, bytes.length - done, offset + done);
        done += bytesWritten;
      }
    },
    sync: (h) => h.datasync(),
    close: (h) => h.close(),
    async syncDir(p) {
      if (process.platform === 'win32') return;
      const h = await fs.promises.open(at(p), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY);
      try {
        await h.sync();
      } finally {
        await h.close();
      }
    },
    mkdir: (p) => fs.promises.mkdir(at(p), { mode: 0o700 }),
    rename: (from, to) => fs.promises.rename(at(from), at(to)),
    link: (from, to) => fs.promises.link(at(from), at(to)),
    unlink: (p) => fs.promises.unlink(at(p)),
    rmdir: (p) => fs.promises.rmdir(at(p)),
    list: async (p) => (await fs.promises.readdir(at(p))).sort(),
    async exists(p) {
      try {
        await fs.promises.lstat(at(p));
        return true;
      } catch (err) {
        if (err.code === 'ENOENT') return false;
        throw err;
      }
    },
    async stat(p) {
      const s = await fs.promises.lstat(at(p));
      return { type: s.isDirectory() ? 'dir' : 'file', size: s.size };
    },
    async testWritableDir(p) {
      const s = await fs.promises.stat(at(p));
      if (!s.isDirectory()) throw ioError('ENOTDIR', p);
      await fs.promises.access(at(p), fs.constants.W_OK);
    },
    async freeBytes(p) {
      const s = await fs.promises.statfs(at(p));
      return s.bavail * s.bsize;
    },
  });
}

export function createRoomStore({
  files, keys, bootId, layout = regionLayout(), minFree = ROOM_MIN_FREE_BYTES,
  random = (n) => new Uint8Array(randomBytes(n)), count, crypto = nodeRoomCrypto,
} = {}) {
  if (!files || !keys || typeof bootId !== 'function') throw new TypeError('createRoomStore needs files, keys and bootId');
  const opts = { count, crypto };
  const android = keys.platform === 'android';
  const sizes = roomFileSizes(layout);
  const S = layout.stateBlocks;
  const stageSlotBytes = S * BLOCK;
  let syncFailed = false;

  async function setMark() {
    syncFailed = true;
    try {
      const id = await bootId();
      const h = await files.openFile(FAIL_MARK_NAME);
      try {
        await files.write(h, 0, id);
        await files.sync(h);
      } finally {
        await close(h);
      }
    } catch (err) {
      if (!isIoError(err)) throw err;
    }
  }

  async function io(run, { isSync = false } = {}) {
    try {
      return await run();
    } catch (err) {
      if (!isIoError(err)) throw err;
      if (isSync) await setMark();
      fail('STORAGE', err);
    }
  }

  async function keyCall(run) {
    try {
      return await run();
    } catch (err) {
      if (!isIoError(err)) throw err;
      fail('KEYS', err);
    }
  }

  const headTag = (covered) => keyCall(() => keys.headTag(covered));
  const cursorCheck = (fields) => keyCall(() => keys.cursorCheck(fields));
  const write = (h, offset, bytes) => io(() => files.write(h, offset, bytes));
  const readAt = (h, offset, length) => io(() => files.read(h, offset, length));
  const sync = (h) => io(() => files.sync(h), { isSync: true });
  const syncDir = (p) => io(() => files.syncDir(p), { isSync: true });
  const exists = (p) => io(() => files.exists(p));
  const list = (p) => io(() => files.list(p));

  async function close(h) {
    try {
      await files.close(h);
    } catch (err) {
      if (!isIoError(err)) throw err;
    }
  }

  async function withRoom(dir, names, run) {
    const handles = {};
    try {
      for (const name of names) handles[name] = await io(() => files.openFile(`${dir}/${name}`));
      return await run(handles);
    } finally {
      for (const h of Object.values(handles)) await close(h);
    }
  }

  function drawer(D) {
    const counts = new Map();
    return {
      value: (name, length = 32) => drawValue(D, name, length, opts),
      next(name, length = 32) {
        const k = counts.get(name) ?? 0;
        counts.set(name, k + 1);
        return drawIndexedValue(D, name, k, length, opts);
      },
    };
  }

  async function fillerBlock(draw) {
    const salt = await draw.next(L.blockSalt, 16);
    const key = await draw.next(L.fillerKey, 32);
    const payload = await draw.next(L.fillerPayload, FILLER_PAYLOAD_BYTES);
    return sealFillerBlock({ key, payload, salt }, opts);
  }

  async function fillerBlocks(n, draw) {
    const out = [];
    for (let i = 0; i < n; i += 1) out.push(await fillerBlock(draw));
    return concatBytes(...out);
  }

  const contentBlock = (content, b) => content.subarray(b * PAYLOAD, (b + 1) * PAYLOAD);

  function checkContent(content) {
    if (!(content instanceof Uint8Array) || content.length !== S * PAYLOAD) fail('BAD_PLAN');
    return content;
  }

  async function sealStageSlot(room, content, draw) {
    const blocks = [];
    for (let b = 0; b < S; b += 1) {
      const salt = await draw.next(L.blockSalt, 16);
      blocks.push(await sealStageBlock({ room, index: b, payload: contentBlock(content, b), salt }, opts));
    }
    return concatBytes(...blocks);
  }

  async function headSlotBytes({ fields, records, aliasName, draw }) {
    const X = await draw.value(L.X, 64);
    const plain = headPlain(records, X);
    let env;
    let body;
    let fill;
    if (android) {
      const dataKey = await draw.value(L.envKey, 32);
      const nonce = await drawValue(dataKey, L.envNonce, 12, opts);
      env = await keyCall(() => keys.wrap(aliasName, dataKey));
      if (!(env instanceof Uint8Array) || env.length !== ENV_BYTES) fail('KEYS');
      body = await sealHeadBody({ plain, dataKey, nonce }, opts);
      fill = await draw.value(L.headFill, HEAD_FILL_BYTES);
    } else {
      const both = await draw.value(L.headFill, ENV_BYTES + HEAD_FILL_BYTES);
      env = both.slice(0, ENV_BYTES);
      fill = both.slice(ENV_BYTES);
      body = linuxHeadBody(plain, await draw.value(L.headTail, 16));
    }
    return encodeHeadSlot({ ...fields, env, body }, { tag: headTag, fill });
  }

  async function prepareCommitHead(read, { sid, records, stg, fsid, bindingId, salt }, draw) {
    const cur = read.slots[read.current];
    const overwritten = read.slots[1 - read.current];
    const aliasName = await historyAliasName(cur.sid, opts);
    if (android) await keyCall(() => keys.deleteEnvAlias(overwritten.env, { except: aliasName }));
    return headSlotBytes({
      fields: { salt: salt ?? cur.salt, sid, pred: cur.sid, stg, fsid, bindingId: bindingId ?? cur.bindingId },
      records, aliasName, draw,
    });
  }

  async function writeCursorCell(h, cells, counting, fields, draw) {
    const { target, pred } = cursorWriteTarget(cells, counting);
    const cid = await draw.next(L.cursorCid, 16);
    const fill = await draw.next(L.cursorFill, CURSOR_FILL_BYTES);
    const cell = { cid, pred, ...fields };
    const bytes = await encodeCursorCell(cell, { check: cursorCheck, fill });
    await write(h.cursor, target * CELL, bytes);
    await sync(h.cursor);
    const next = cells.slice();
    next[target] = { ...cell, valid: true, raw: bytes };
    return next;
  }

  async function resync(h, read) {
    await write(h.head, read.current * H, read.slots[read.current].raw);
    await sync(h.head);
    await write(h.cursor, read.counting * CELL, read.cells[read.counting].raw);
    await sync(h.cursor);
  }

  async function writeHeadAndScrub(h, read, head, draw, { onScrubFailure = null } = {}) {
    const cur = read.slots[read.current];
    await write(h.head, (1 - read.current) * H, head);
    await sync(h.head);
    if (android) await keyCall(() => keys.deleteEnvAlias(cur.env, { except: null }));
    const scrub = await draw.next(L.scrub, H);
    try {
      await write(h.head, read.current * H, scrub);
      await sync(h.head);
    } catch (err) {
      if (onScrubFailure && err instanceof RoomStoreError) await onScrubFailure();
      throw err;
    }
  }

  function regionHandle(h, region) {
    return region === 0 ? h.r0 : h.r1;
  }

  async function rewriteBlock({ region, index, step, phase, from, old, ctx, damaged, draw }) {
    const salt = await draw.next(L.blockSalt, 16);
    const fillerKey = await draw.next(L.fillerKey, 32);
    const fillerPayload = await draw.next(L.fillerPayload, FILLER_PAYLOAD_BYTES);
    const own = region === ctx.seal.rho;
    if (own && index < 2 * S) {
      const part = index < S ? 0 : 1;
      await openStateBlock({ room: ctx.oldRoom, part, vP: ctx.open.vP, index, block: old }, opts);
      if (part === ctx.seal.slotP) {
        return sealStateBlock({
          room: ctx.newRoom, part, vP: ctx.seal.vP, index, payload: contentBlock(ctx.regionContent, index - part * S), salt,
        }, opts);
      }
      return sealFillerBlock({ key: fillerKey, payload: fillerPayload, salt }, opts);
    }
    const cell = index >= 2 * S ? Math.floor((index - 2 * S) / layout.cellBlocks) : -1;
    const entry = cell >= 0 ? ctx.table[cell] : null;
    if (own && entry && entry.state === ROOM_CELL_STATE.referenced) {
      const which = cellKeyForStep({ phase, next: from, step });
      const payload = await openCellBlock({ cellKey: which === 'next' ? entry.next : entry.current, id: entry.id, index, block: old }, opts);
      const opened = payload ? 1 : 0;
      if (!opened) damaged.add(cell);
      const cellKey = ctSelect(opened, entry.next, fillerKey);
      return sealCellBlock({ cellKey, id: entry.id, index, payload: payload ?? fillerPayload, salt }, opts);
    }
    await openCellBlock({ cellKey: fillerKey, id: ZERO_ID, index, block: old }, opts);
    return sealFillerBlock({ key: fillerKey, payload: fillerPayload, salt }, opts);
  }

  async function runPass(h, ctx) {
    const { draw } = ctx;
    const damaged = new Set();
    let { cells } = ctx;
    const counting = () => countingCell(cells, ctx.sid);
    for (const spec of ctx.phases) {
      const writes = passCursorWrites(spec, layout);
      let w = 0;
      for (let step = spec.from; step < layout.blocks; step += 1) {
        const { index, read: from, write: to } = passPositions(spec.direction, layout, step);
        for (const region of [0, 1]) {
          const rh = regionHandle(h, region);
          const old = await readAt(rh, from * BLOCK, BLOCK);
          const out = await rewriteBlock({ region, index, step, phase: spec.phase, from: spec.from, old, ctx, damaged, draw });
          await write(rh, to * BLOCK, out);
        }
        const done = step + 1;
        if (done % layout.cursorEvery !== 0 && done !== layout.blocks) continue;
        await sync(h.r0);
        await sync(h.r1);
        cells = await writeCursorCell(h, cells, counting(), { owe: ctx.sid, ...writes[w] }, draw);
        w += 1;
      }
      for (const region of [0, 1]) {
        for (const position of sparePositions({ direction: 1 - spec.direction, next: 0 }, layout)) {
          await write(regionHandle(h, region), position * BLOCK, await fillerBlock(draw));
        }
      }
      await sync(h.r0);
      await sync(h.r1);
    }
    return [...damaged].sort((a, b) => a - b);
  }

  function requireReadable(read) {
    if (!read || !read.readable) fail('UNREADABLE');
  }

  function checkRecords(records) {
    if (!Array.isArray(records) || records.length !== 2) fail('BAD_PLAN');
    return records;
  }

  function cursorPosition(cell) {
    return { direction: cell.direction, next: cell.next, owed: passOwed(cell) };
  }

  async function readStatePart(h, room, { region, part, vP, position }) {
    const blocks = [];
    let ok = 1;
    for (let b = 0; b < S; b += 1) {
      const index = stateBlockIndex(layout, part, b);
      const block = await readAt(regionHandle(h, region), blockPosition(position, layout, index) * BLOCK, BLOCK);
      const payload = await openStateBlock({ room, part, vP, index, block }, opts);
      ok &= payload ? 1 : 0;
      blocks.push(payload ?? new Uint8Array(PAYLOAD));
    }
    return { ok, content: concatBytes(...blocks) };
  }

  async function removeTree(p) {
    let removedDir = false;
    for (const name of await list(p)) {
      const child = `${p}/${name}`;
      const { type } = await io(() => files.stat(child));
      if (type === 'dir') {
        await removeTree(child);
        removedDir = true;
      } else {
        await io(() => files.unlink(child));
      }
    }
    if (removedDir) await syncDir(p);
    await io(() => files.rmdir(p));
  }

  async function readHeadEnvs(headPath) {
    const envs = [new Uint8Array(ENV_BYTES), new Uint8Array(ENV_BYTES)];
    if (!(await exists(headPath))) return envs;
    const { size } = await io(() => files.stat(headPath));
    const h = await io(() => files.openFile(headPath));
    try {
      for (const j of [0, 1]) {
        const start = j * H + 91;
        if (size >= start + ENV_BYTES) envs[j] = await readAt(h, start, ENV_BYTES);
      }
    } finally {
      await close(h);
    }
    return envs;
  }

  async function removeTmp(name) {
    const dir = `${ROOMS_DIR}/${name}`;
    const match = TMP_NAME.exec(name);
    const x = match ? match[1] : name.slice(0, -'.tmp'.length);
    if (android) {
      if (match) {
        const alias = await historyAliasName(fromHex(match[2]), opts);
        await keyCall(() => keys.deleteAlias(alias));
      }
      for (const env of await readHeadEnvs(`${dir}/head`)) await keyCall(() => keys.deleteEnvAlias(env, { except: null }));
    }
    if (x && !(await exists(roomDir(x))) && (await exists(`${DB_DIR}/${x}`))) {
      await removeTree(`${DB_DIR}/${x}`);
      await syncDir(DB_DIR);
    }
    for (const f of await list(dir)) await io(() => files.unlink(`${dir}/${f}`));
    await io(() => files.rmdir(dir));
    await syncDir(ROOMS_DIR);
  }

  async function markHoldsThisBoot() {
    if (!(await exists(FAIL_MARK_NAME))) return false;
    const { size } = await io(() => files.stat(FAIL_MARK_NAME));
    if (size !== FAIL_MARK_BYTES) return false;
    const h = await io(() => files.openFile(FAIL_MARK_NAME, { write: false }));
    let held;
    try {
      held = await readAt(h, 0, BOOT_ID_BYTES);
    } finally {
      await close(h);
    }
    const boot = await io(() => bootId());
    if (!(boot instanceof Uint8Array) || boot.length !== BOOT_ID_BYTES) fail('STORAGE');
    return held.every((byte, i) => byte === boot[i]);
  }

  async function ensureMark() {
    if (await exists(FAIL_MARK_NAME)) {
      const { size } = await io(() => files.stat(FAIL_MARK_NAME));
      if (size === FAIL_MARK_BYTES) return;
      await io(() => files.unlink(FAIL_MARK_NAME));
    }
    const h = await io(() => files.createFile(FAIL_MARK_NAME, { exclusive: false }));
    try {
      await write(h, 0, random(FAIL_MARK_BYTES));
      await sync(h);
    } finally {
      await close(h);
    }
    await syncDir('');
  }

  async function writable(ids) {
    try {
      for (const id of ids) {
        for (const name of ROOM_FILE_NAMES) await files.close(await files.openFile(`${roomDir(id)}/${name}`));
        for (const set of DB_SETS) {
          await files.testWritableDir(`${DB_DIR}/${id}/${set}`);
          for (const half of DB_HALVES) await files.testWritableDir(`${DB_DIR}/${id}/${set}/${half}`);
        }
      }
      return (await files.freeBytes('')) >= minFree;
    } catch (err) {
      if (!isIoError(err)) throw err;
      return false;
    }
  }

  async function makeDir(p) {
    if (!(await exists(p))) await io(() => files.mkdir(p));
  }

  async function makeDatabaseDirs(id) {
    await makeDir(DB_DIR);
    await syncDir('');
    await makeDir(`${DB_DIR}/${id}`);
    await syncDir(DB_DIR);
    for (const set of DB_SETS) await makeDir(`${DB_DIR}/${id}/${set}`);
    await syncDir(`${DB_DIR}/${id}`);
    for (const set of DB_SETS) {
      for (const half of DB_HALVES) await makeDir(`${DB_DIR}/${id}/${set}/${half}`);
      await syncDir(`${DB_DIR}/${id}/${set}`);
    }
  }

  function cellBlocksAt(cells) {
    const at = new Map();
    for (const { cell, id, key, payloads } of cells) {
      if (!Number.isInteger(cell) || cell < 0 || cell >= layout.cellCount || payloads?.length !== layout.cellBlocks) fail('BAD_PLAN');
      for (let k = 0; k < layout.cellBlocks; k += 1) at.set(cellBlockIndex(layout, cell, k), { id, key, payload: payloads[k] });
    }
    return at;
  }

  async function copyFile(from, to) {
    const { size } = await io(() => files.stat(from));
    const source = await io(() => files.openFile(from, { write: false }));
    try {
      const target = await io(() => files.createFile(to, { exclusive: true }));
      try {
        for (let at = 0; at < size; at += COPY_CHUNK_BYTES) {
          const chunk = await io(() => files.read(source, at, Math.min(COPY_CHUNK_BYTES, size - at)));
          await io(() => files.write(target, at, chunk));
        }
        await sync(target);
      } finally {
        await close(target);
      }
    } finally {
      await close(source);
    }
  }

  async function linkOrCopy(from, to) {
    try {
      await files.link(from, to);
    } catch (err) {
      if (!isIoError(err) || err.code === 'ENOENT' || err.code === 'EEXIST') await io(async () => { throw err; });
      await copyFile(from, to);
    }
  }

  async function linkDatabases(id, rho, links) {
    if (links.length === 0) return;
    const set = DB_SETS[rho & 1];
    for (const { from, half, name } of links) {
      if (!DB_HALVES.includes(half)) fail('BAD_PLAN');
      await linkOrCopy(from, `${DB_DIR}/${id}/${set}/${half}/${name}`);
    }
    for (const half of DB_HALVES) await syncDir(`${DB_DIR}/${id}/${set}/${half}`);
  }

  async function newRegion(region, {
    content, rho, slotP, vP, room, cells,
  }, draw) {
    const blocks = [];
    for (let position = 0; position < layout.positions; position += 1) {
      const index = position;
      const part = index < S ? 0 : 1;
      const cell = region === rho ? cells.get(index) : undefined;
      const salt = await draw.next(L.blockSalt, 16);
      const key = await draw.next(L.fillerKey, 32);
      const payload = await draw.next(L.fillerPayload, FILLER_PAYLOAD_BYTES);
      if (region === rho && index < 2 * S && part === slotP) {
        blocks.push(await sealStateBlock({ room, part, vP, index, payload: contentBlock(content, index - part * S), salt }, opts));
      } else if (cell) {
        blocks.push(await sealCellBlock({ cellKey: cell.key, id: cell.id, index, payload: cell.payload, salt }, opts));
      } else {
        blocks.push(await sealFillerBlock({ key, payload, salt }, opts));
      }
    }
    return concatBytes(...blocks);
  }

  return Object.freeze({
    layout,
    failed: () => syncFailed,

    async start({ afterTmp = null } = {}) {
      try {
        if (syncFailed) return { status: 'reboot', ids: [] };
        let held;
        try {
          held = await markHoldsThisBoot();
        } catch (err) {
          if (!(err instanceof RoomStoreError)) throw err;
          return { status: 'reboot', ids: [] };
        }
        if (held) return { status: 'reboot', ids: [] };
        await ensureMark();
        const hasRooms = await exists(ROOMS_DIR);
        if (hasRooms) {
          await syncDir(ROOMS_DIR);
          for (const name of await list(ROOMS_DIR)) if (name.endsWith('.tmp')) await removeTmp(name);
        }
        if (afterTmp) await afterTmp();
        const ids = hasRooms ? (await list(ROOMS_DIR)).filter((name) => !name.endsWith('.tmp')) : [];
        if (!(await writable(ids))) return { status: 'unwritable', ids };
        return { status: 'ok', ids };
      } catch (err) {
        if (!(err instanceof RoomStoreError)) throw err;
        return { status: syncFailed ? 'reboot' : 'failed', ids: [], error: err.code };
      }
    },

    async read(id) {
      const dir = roomDir(id);
      const [headBytes, cursorBytes] = await withRoom(dir, ['head', 'cursor'], async (h) => [
        await readAt(h.head, 0, 2 * H), await readAt(h.cursor, 0, 2 * CELL),
      ]);
      const slots = [];
      for (const j of [0, 1]) {
        const raw = headBytes.slice(j * H, (j + 1) * H);
        const valid = await checkHeadSlot(raw, headTag, opts);
        slots.push({ ...parseHeadSlot(raw), valid, raw });
      }
      const cells = [];
      for (const j of [0, 1]) {
        const raw = cursorBytes.slice(j * CELL, (j + 1) * CELL);
        cells.push({ ...(await parseCursorCell(raw, cursorCheck, opts)), raw });
      }
      const bodies = [];
      for (const slot of slots) {
        if (android) {
          const unwrapped = await keyCall(() => keys.unwrap(slot.env));
          const usable = unwrapped instanceof Uint8Array && unwrapped.length === 32;
          const dataKey = usable ? unwrapped : new Uint8Array(32);
          const nonce = await drawValue(dataKey, L.envNonce, 12, opts);
          const plain = await openHeadBody({ body: slot.body, dataKey, nonce }, opts);
          bodies.push({ opened: Boolean(plain) && usable, ...splitHeadPlain(plain ?? new Uint8Array(slot.body.length - 16)) });
        } else {
          bodies.push({ opened: true, ...splitHeadPlain(linuxHeadPlain(slot.body)) });
        }
      }
      const current = currentHeadSlot(slots);
      const counting = current >= 0 ? countingCell(cells, slots[current].fsid) : -1;
      let readable = current >= 0 && counting >= 0;
      if (readable) {
        try {
          blockPosition(cursorPosition(cells[counting]), layout, 0);
        } catch (err) {
          if (!(err instanceof RoomError)) throw err;
          readable = false;
        }
      }
      return { id, slots, cells, bodies, current, counting, readable };
    },

    async resync(read) {
      requireReadable(read);
      await withRoom(roomDir(read.id), ['head', 'cursor'], (h) => resync(h, read));
    },

    async readStates(read, { M, vP, rho, slotP }) {
      requireReadable(read);
      const position = cursorPosition(read.cells[read.counting]);
      const stg = read.slots[read.current].stg;
      return withRoom(roomDir(read.id), ['r0', 'r1', 'stage'], async (h) => {
        const room = await roomKey(M, opts);
        let content = new Uint8Array(S * PAYLOAD);
        let ok = 0;
        for (const region of [0, 1]) {
          for (const part of [0, 1]) {
            const found = await readStatePart(h, room, { region, part, vP, position });
            const pick = 1 ^ (((region ^ rho) | (part ^ slotP)) & 1);
            content = ctSelect(pick, found.content, content);
            ok |= pick & found.ok;
          }
        }
        const stageBytes = await readAt(h.stage, stg * stageSlotBytes, stageSlotBytes);
        const blocks = [];
        let stageOk = 1;
        for (let b = 0; b < S; b += 1) {
          const payload = await openStageBlock({ room, index: b, block: stageBytes.subarray(b * BLOCK, (b + 1) * BLOCK) }, opts);
          stageOk &= payload ? 1 : 0;
          blocks.push(payload ?? new Uint8Array(PAYLOAD));
        }
        return { region: { ok, content }, stage: { ok: stageOk, content: concatBytes(...blocks) } };
      });
    },

    async readCell(read, { rho, cell, id, key }) {
      requireReadable(read);
      if (!Number.isInteger(cell) || cell < 0 || cell >= layout.cellCount) fail('BAD_PLAN');
      const position = cursorPosition(read.cells[read.counting]);
      return withRoom(roomDir(read.id), [`r${rho}`], async (h) => {
        const payloads = [];
        for (let k = 0; k < layout.cellBlocks; k += 1) {
          const index = cellBlockIndex(layout, cell, k);
          const block = await readAt(h[`r${rho}`], blockPosition(position, layout, index) * BLOCK, BLOCK);
          const payload = await openCellBlock({ cellKey: key, id, index, block }, opts);
          if (!payload) return null;
          payloads.push(payload);
        }
        return concatBytes(...payloads);
      });
    },

    async commit(read, plan) {
      requireReadable(read);
      const records = checkRecords(plan.records);
      checkContent(plan.stageContent);
      checkContent(plan.regionContent);
      const cur = read.slots[read.current];
      const draw = drawer(plan.D);
      return withRoom(roomDir(read.id), ROOM_FILE_NAMES, async (h) => {
        const stg = 1 - cur.stg;
        const newRoom = await roomKey(plan.seal.M, opts);
        await write(h.stage, stg * stageSlotBytes, await sealStageSlot(newRoom, plan.stageContent, draw));
        await sync(h.stage);
        const head = await prepareCommitHead(read, {
          sid: plan.sid, records, stg, fsid: plan.sid, bindingId: plan.bindingId, salt: plan.salt,
        }, draw);
        const cells = await writeCursorCell(h, read.cells, read.counting, oweCellFields(read.cells[read.counting], plan.sid), draw);
        const databaseCheck = async () => { if (plan.databaseCheck) await plan.databaseCheck({ sync, syncDir }); };
        await writeHeadAndScrub(h, read, head, draw, { onScrubFailure: databaseCheck });
        await databaseCheck();
        const damagedCells = await runPass(h, {
          cells, phases: passPhases(read.cells[read.counting]), sid: plan.sid, table: plan.table, regionContent: plan.regionContent, open: plan.open, seal: plan.seal,
          oldRoom: await roomKey(plan.open.M, opts), newRoom, draw,
        });
        for (const slot of [0, 1]) await write(h.stage, slot * stageSlotBytes, await fillerBlocks(S, draw));
        await sync(h.stage);
        return { damagedCells };
      });
    },

    async sessionCommit(read, plan) {
      requireReadable(read);
      const records = checkRecords(plan.records);
      checkContent(plan.content);
      const counting = read.cells[read.counting];
      if (passOwed(counting)) fail('PASS_OWED');
      const newCells = plan.newCells ?? [];
      for (const { cell } of newCells) {
        if (!plan.table[cell] || plan.table[cell].state !== ROOM_CELL_STATE.free) fail('BAD_PLAN');
      }
      const cur = read.slots[read.current];
      const draw = drawer(plan.D);
      const position = { direction: counting.direction, next: counting.next, owed: false };
      const at = (index) => blockPosition(position, layout, index) * BLOCK;
      return withRoom(roomDir(read.id), ['head', 'cursor', `r${plan.rho}`], async (h) => {
        await resync(h, read);
        const rh = h[`r${plan.rho}`];
        const room = await roomKey(plan.M, opts);
        const part = 1 - plan.slotP;
        for (let b = 0; b < S; b += 1) {
          const index = stateBlockIndex(layout, part, b);
          const salt = await draw.next(L.blockSalt, 16);
          await write(rh, at(index), await sealStateBlock({ room, part, vP: plan.vP, index, payload: contentBlock(plan.content, b), salt }, opts));
        }
        for (const { cell, id, key, payloads } of newCells) {
          for (let k = 0; k < layout.cellBlocks; k += 1) {
            const index = cellBlockIndex(layout, cell, k);
            const salt = await draw.next(L.blockSalt, 16);
            await write(rh, at(index), await sealCellBlock({ cellKey: key, id, index, payload: payloads[k], salt }, opts));
          }
        }
        await sync(rh);
        const head = await prepareCommitHead(read, { sid: plan.sid, records, stg: cur.stg, fsid: cur.fsid, bindingId: plan.bindingId }, draw);
        await writeHeadAndScrub(h, read, head, draw);
        for (let b = 0; b < S; b += 1) await write(rh, at(stateBlockIndex(layout, plan.slotP, b)), await fillerBlock(draw));
        await sync(rh);
      });
    },

    async create(id, plan) {
      const records = checkRecords(plan.records);
      checkContent(plan.content);
      if (await exists(roomDir(id))) fail('EXISTS');
      const nonce = random(NONCE_BYTES);
      const aliasName = await historyAliasName(nonce, opts);
      if (!(await exists(ROOMS_DIR))) {
        await io(() => files.mkdir(ROOMS_DIR));
        await syncDir('');
      }
      const tmp = `${ROOMS_DIR}/${id}.${toHex(nonce)}.tmp`;
      await io(() => files.mkdir(tmp));
      await syncDir(ROOMS_DIR);
      const draw = drawer(plan.D);
      const slot = await headSlotBytes({
        fields: { salt: plan.salt, sid: plan.sid, pred: await draw.next(L.scrub, 16), stg: 0, fsid: plan.sid, bindingId: plan.bindingId ?? 0 },
        records, aliasName, draw,
      });
      const head = concatBytes(slot, await draw.next(L.scrub, H));
      const cell = await encodeCursorCell({
        cid: await draw.next(L.cursorCid, 16), pred: await draw.next(L.scrub, 16), direction: ROOM_DIRECTION.up, next: 0,
        owe: plan.sid, phase: ROOM_PHASE.done,
      }, { check: cursorCheck, fill: await draw.next(L.cursorFill, CURSOR_FILL_BYTES) });
      const cursor = concatBytes(cell, await draw.next(L.scrub, CELL));
      const room = await roomKey(plan.M, opts);
      const state = {
        content: plan.content, rho: plan.rho, slotP: plan.slotP, vP: plan.vP, room, cells: cellBlocksAt(plan.cells ?? []),
      };
      const contents = {
        head, cursor,
        r0: await newRegion(0, state, draw),
        r1: await newRegion(1, state, draw),
        stage: await fillerBlocks(2 * S, draw),
      };
      for (const name of ROOM_FILE_NAMES) {
        const h = await io(() => files.createFile(`${tmp}/${name}`));
        try {
          await write(h, 0, contents[name]);
          await sync(h);
        } finally {
          await close(h);
        }
      }
      await syncDir(tmp);
      await makeDatabaseDirs(id);
      await linkDatabases(id, plan.rho, plan.links ?? []);
      await io(() => files.rename(tmp, roomDir(id)));
      await syncDir(ROOMS_DIR);
      return { nonce, sizes };
    },

    async removeOld({
      unlinks = [], envs = [], syncs = [], last = null, strict = true,
    }) {
      const dirOf = (p) => p.split('/').slice(0, -1).join('/');
      const unsynced = new Set();
      const unlinkOrStop = async (p) => {
        try {
          if (!(await exists(p))) return 'absent';
          await io(() => files.unlink(p));
          unsynced.add(dirOf(p));
          return 'unlinked';
        } catch (err) {
          if (strict || syncFailed || !(err instanceof RoomStoreError)) throw err;
          return null;
        }
      };
      for (const p of unlinks) if (!(await unlinkOrStop(p))) return false;
      if (android) for (const env of envs) await keyCall(() => keys.deleteEnvAlias(env, { except: null }));
      for (const dir of syncs) {
        unsynced.delete(dir);
        if (await exists(dir)) await syncDir(dir);
      }
      const done = last === null ? 'absent' : await unlinkOrStop(last);
      for (const dir of [...unsynced].sort()) await syncDir(dir);
      return done !== null;
    },

    async remove(id) {
      const name = `${id}.${toHex(random(NONCE_BYTES))}.tmp`;
      await io(() => files.rename(roomDir(id), `${ROOMS_DIR}/${name}`));
      await syncDir(ROOMS_DIR);
      await removeTmp(name);
    },
  });
}
