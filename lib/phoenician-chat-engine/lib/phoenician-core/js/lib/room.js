import { concatBytes, equalBytes, toHex, utf8Bytes } from './bytes.js';

export const ROOM_HEAD_SLOT_BYTES = 4096;
export const ROOM_RECORD_BYTES = 512;
export const ROOM_PAYLOAD_BYTES = 456;
export const ROOM_HEAD_PLAIN_BYTES = 2 * ROOM_RECORD_BYTES + 64;
export const ROOM_HEAD_BODY_BYTES = ROOM_HEAD_PLAIN_BYTES + 16;
export const ROOM_HEAD_COVERED_BYTES = 1280;
export const ROOM_CURSOR_CELL_BYTES = 4096;
export const ROOM_CURSOR_FIELDS_BYTES = 65;
export const ROOM_BLOCK_BYTES = 65536;
export const ROOM_BLOCK_PAYLOAD_BYTES = ROOM_BLOCK_BYTES - 32;
export const ROOM_STATE_BLOCKS = 32;
export const ROOM_STATE_BYTES = ROOM_STATE_BLOCKS * ROOM_BLOCK_BYTES;
export const ROOM_CELL_COUNT = 64;
export const ROOM_CELL_BLOCKS = 5;
export const ROOM_SPARE_BLOCKS = 16;
export const ROOM_CURSOR_EVERY = 16;
export const ROOM_CELL_ENTRY_BYTES = 81;
export const ROOM_VERSION = 1;
export const ROOM_KDF_TABLE = 0;
export const ROOM_PHASE = Object.freeze({ finish: 0, d17: 1, done: 2 });
export const ROOM_MODE = Object.freeze({ room: 0, freshAtOpen: 1 });
export const ROOM_DIRECTION = Object.freeze({ up: 0, down: 1 });
export const ROOM_CELL_STATE = Object.freeze({ free: 0, referenced: 1, damaged: 2 });
export const ROOM_PART = Object.freeze({ stateA: 0, stateB: 1, spare: 2 });

export const ROOM_DRAW_LABELS = Object.freeze({
  sid: 'v1 sid',
  X: 'v1 X',
  envKey: 'v1 env',
  envNonce: 'v1 env nonce',
  headFill: 'v1 head fill',
  headTail: 'v1 head tail',
  cursorCid: 'v1 cursor cid',
  cursorFill: 'v1 cursor fill',
  fresh: 'v1 fresh',
  ownM: 'v1 own M',
  ownY: 'v1 own Y',
  ownSlotP: 'v1 own slotP',
  ownVP: 'v1 own vP',
  ownS: 'v1 own S',
  ownZ: 'v1 own Z',
  ownFill: 'v1 own fill',
  ownNonce: 'v1 nonce own',
  otherY: 'v1 other Y',
  otherSlotP: 'v1 other slotP',
  otherVP: 'v1 other vP',
  otherS: 'v1 other S',
  otherZ: 'v1 other Z',
  otherFill: 'v1 other fill',
  otherNonce: 'v1 nonce other',
  deadKEK: 'v1 dead KEK',
  deadKC: 'v1 dead KC',
  deadM: 'v1 dead M',
  deadMode: 'v1 dead mode',
  deadRho: 'v1 dead rho',
  cellKey: 'v1 cell key',
  blockSalt: 'v1 block salt',
  fillerKey: 'v1 filler key',
  fillerPayload: 'v1 filler payload',
  scrub: 'v1 scrub',
});

export const ROOM_STATE_SECTIONS = Object.freeze([
  Object.freeze({ name: 'cells', bytes: 8192 }),
  Object.freeze({ name: 'flags', bytes: 64 }),
  Object.freeze({ name: 'contacts', bytes: 21 * 65536 }),
  Object.freeze({ name: 'history', bytes: 262144 }),
  Object.freeze({ name: 'vaultIndex', bytes: 32768 }),
  Object.freeze({ name: 'groups', bytes: 65536 }),
  Object.freeze({ name: 'identities', bytes: 65536 }),
  Object.freeze({ name: 'containerRecord', bytes: 4096 }),
  Object.freeze({ name: 'deadlines', bytes: 65536 }),
  Object.freeze({ name: 'databaseSalts', bytes: 4096 }),
  Object.freeze({ name: 'devices', bytes: 16384 }),
  Object.freeze({ name: 'profile', bytes: 4096 }),
]);

export class RoomError extends Error {
  constructor(code) {
    super(code);
    this.name = 'RoomError';
    this.code = code;
  }
}

const fail = (code) => { throw new RoomError(code); };
const subtle = () => globalThis.crypto.subtle;
const ZERO_SALT = new Uint8Array(32);
const ZERO_NONCE = new Uint8Array(12);
const MAGIC = utf8Bytes('PHV1HEAD');
const HEAD = Object.freeze({
  magic: 0, version: 8, kdfTable: 9, salt: 10, sid: 42, pred: 58, stg: 74, fsid: 75, env: 91, body: 175,
  bindingId: 1279, tag: 1280, fill: 1312,
});
const CELL = Object.freeze({ cid: 0, pred: 16, direction: 32, next: 33, zero: 41, owe: 48, phase: 64, check: 65, fill: 97 });
const PAYLOAD = Object.freeze({
  M: 0, Y: 32, mode: 64, keepOther: 65, rho: 66, slotP: 67, vP: 68, sid: 100, pred: 116, S: 132, Z: 388, fill: 452,
});
const RECORD = Object.freeze({ n: 0, e: 24, t: 480 });
const ENTRY = Object.freeze({ id: 0, current: 16, next: 48, state: 80 });

const isBytes = (value, length) => value instanceof Uint8Array && (length === undefined || value.length === length);
const need = (value, length) => { if (!isBytes(value, length)) fail('BAD_INPUT'); return value; };
const isByte = (value) => Number.isInteger(value) && value >= 0 && value <= 0xff;
const label = (text) => utf8Bytes(text);
const tallyOf = (opts) => opts?.count ?? (() => {});
const ownBytes = (value) => (value === null || value.constructor === Uint8Array ? value : new Uint8Array(value));

export const ROOM_CRYPTO_METHODS = Object.freeze(['hmacSha256', 'hkdfSha256', 'sha256', 'aesGcmSeal', 'aesGcmOpen']);

const WEB_CRYPTO = Object.freeze({
  async hmacSha256(key, data) {
    const k = await subtle().importKey('raw', key, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    return new Uint8Array(await subtle().sign('HMAC', k, data));
  },
  async hkdfSha256(ikm, info, length) {
    const k = await subtle().importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    return new Uint8Array(await subtle().deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: ZERO_SALT, info }, k, length * 8));
  },
  async sha256(data) {
    return new Uint8Array(await subtle().digest('SHA-256', data));
  },
  async aesGcmSeal(rawKey, plain, nonce = ZERO_NONCE) {
    const key = await subtle().importKey('raw', rawKey, 'AES-GCM', false, ['encrypt']);
    return new Uint8Array(await subtle().encrypt({ name: 'AES-GCM', iv: nonce }, key, plain));
  },
  async aesGcmOpen(rawKey, sealed, nonce = ZERO_NONCE) {
    const key = await subtle().importKey('raw', rawKey, 'AES-GCM', false, ['decrypt']);
    try {
      return new Uint8Array(await subtle().decrypt({ name: 'AES-GCM', iv: nonce }, key, sealed));
    } catch {
      return null;
    }
  },
});

function cryptoOf(opts) {
  const backend = opts?.crypto;
  if (backend === undefined || backend === null) return WEB_CRYPTO;
  if (!ROOM_CRYPTO_METHODS.every((name) => typeof backend[name] === 'function')) fail('BAD_INPUT');
  return backend;
}

const toolsOf = (opts) => ({ count: tallyOf(opts), crypto: cryptoOf(opts) });

function bytesOf(...parts) {
  return concatBytes(...parts.map((part) => (typeof part === 'string' ? label(part) : typeof part === 'number' ? Uint8Array.of(part) : part)));
}

function u32(value) {
  const out = new Uint8Array(4);
  new DataView(out.buffer).setUint32(0, value);
  return out;
}

function u64(value) {
  const out = new Uint8Array(8);
  new DataView(out.buffer).setBigUint64(0, BigInt(value));
  return out;
}

async function hmac(key, data, tools) {
  tools.count('hmac');
  return ownBytes(await tools.crypto.hmacSha256(key, data));
}

async function hkdf(ikm, info, length, tools) {
  tools.count('hkdf');
  return ownBytes(await tools.crypto.hkdfSha256(ikm, info, length));
}

async function hkdfExpand(prk, info, length, tools) {
  const out = new Uint8Array(length);
  let previous = new Uint8Array(0);
  for (let i = 1, at = 0; at < length; i += 1) {
    previous = await hmac(prk, concatBytes(previous, info, Uint8Array.of(i)), tools);
    out.set(previous.subarray(0, Math.min(32, length - at)), at);
    at += 32;
  }
  return out;
}

async function sha256(data, tools) {
  tools.count('sha256');
  return ownBytes(await tools.crypto.sha256(data));
}

async function aesSeal(rawKey, plain, tools, nonce = ZERO_NONCE) {
  tools.count('aes');
  return ownBytes(await tools.crypto.aesGcmSeal(rawKey, plain, nonce));
}

async function aesOpen(rawKey, sealed, tools, nonce = ZERO_NONCE) {
  tools.count('aes');
  return ownBytes(await tools.crypto.aesGcmOpen(rawKey, sealed, nonce));
}

function ctEqual(a, b, count) {
  count('compare');
  let difference = a.length ^ b.length;
  for (let i = 0; i < a.length; i += 1) difference |= a[i] ^ b[i % b.length];
  return ((difference | -difference) >>> 31) ^ 1;
}

export function ctSelect(bit, a, b) {
  need(a);
  need(b, a.length);
  const mask = -(bit & 1) & 0xff;
  const out = new Uint8Array(a.length);
  for (let i = 0; i < a.length; i += 1) out[i] = (a[i] & mask) | (b[i] & ~mask & 0xff);
  return out;
}

const ctBit = (bit, a, b) => ((a & -(bit & 1)) | (b & ~-(bit & 1))) & 1;

export async function drawValue(D, name, length = 32, opts) {
  return hkdf(need(D, 32), label(name), length, toolsOf(opts));
}

export async function drawIndexedValue(D, name, k, length = 32, opts) {
  if (!Number.isSafeInteger(k) || k < 0) fail('BAD_INPUT');
  return drawValue(D, `${name} ${k}`, length, opts);
}

export function drawDeviceInput(D0) {
  return bytesOf(0x00, 'v1 draw', need(D0, 64));
}

export async function drawSeed({ D0, A, nonces = new Uint8Array(48), deviceTag = new Uint8Array(0) }, opts) {
  need(D0, 64);
  need(A, 32);
  need(nonces, 48);
  if (!isBytes(deviceTag) || (deviceTag.length !== 0 && deviceTag.length !== 32)) fail('BAD_INPUT');
  return hkdf(concatBytes(D0, A, nonces, deviceTag), label('v1 draw'), 32, toolsOf(opts));
}

export function saltDeviceInput(r, id) {
  return bytesOf(0x04, 'v1 salt', need(r, 32), label(id));
}

export async function linuxSalt({ r, machineId, id, clockNs }, opts) {
  if (typeof machineId !== 'string' || !/^[0-9a-f]{32}$/.test(machineId)) fail('BAD_INPUT');
  return sha256(bytesOf('v1 salt', need(r, 32), label(machineId), label(id), u64(clockNs)), toolsOf(opts));
}

export async function historyAliasName(seed, opts) {
  need(seed);
  return `history-${toHex(await hkdf(seed, label('v1 alias'), 8, toolsOf(opts)))}`;
}

export function headCoveredBytes({ version = ROOM_VERSION, kdfTable = ROOM_KDF_TABLE, salt, sid, pred, stg, fsid, env, body, bindingId }) {
  if (!isByte(version) || !isByte(kdfTable) || !isByte(bindingId) || (stg !== 0 && stg !== 1)) fail('BAD_INPUT');
  const out = new Uint8Array(ROOM_HEAD_COVERED_BYTES);
  out.set(MAGIC, HEAD.magic);
  out[HEAD.version] = version;
  out[HEAD.kdfTable] = kdfTable;
  out.set(need(salt, 32), HEAD.salt);
  out.set(need(sid, 16), HEAD.sid);
  out.set(need(pred, 16), HEAD.pred);
  out[HEAD.stg] = stg;
  out.set(need(fsid, 16), HEAD.fsid);
  out.set(need(env, 84), HEAD.env);
  out.set(need(body, ROOM_HEAD_BODY_BYTES), HEAD.body);
  out[HEAD.bindingId] = bindingId;
  return out;
}

export function headTagInput(covered) {
  return bytesOf(0x01, 'v1 head', need(covered, ROOM_HEAD_COVERED_BYTES));
}

export async function linuxHeadTag(covered, opts) {
  return sha256(headTagInput(covered), toolsOf(opts));
}

export function deviceHeadTag(hmacKh) {
  return async (covered) => hmacKh(headTagInput(covered));
}

export async function encodeHeadSlot(fields, { tag, fill }) {
  const covered = headCoveredBytes(fields);
  const t = need(await tag(covered), 32);
  return concatBytes(covered, t, need(fill, ROOM_HEAD_SLOT_BYTES - HEAD.fill));
}

export function parseHeadSlot(bytes) {
  need(bytes, ROOM_HEAD_SLOT_BYTES);
  const at = (start, length) => bytes.slice(start, start + length);
  return {
    hasMagic: equalBytes(bytes.subarray(0, 8), MAGIC),
    version: bytes[HEAD.version],
    kdfTable: bytes[HEAD.kdfTable],
    salt: at(HEAD.salt, 32),
    sid: at(HEAD.sid, 16),
    pred: at(HEAD.pred, 16),
    stg: bytes[HEAD.stg],
    fsid: at(HEAD.fsid, 16),
    env: at(HEAD.env, 84),
    body: at(HEAD.body, ROOM_HEAD_BODY_BYTES),
    bindingId: bytes[HEAD.bindingId],
    tag: at(HEAD.tag, 32),
  };
}

export async function checkHeadSlot(bytes, tag, opts) {
  need(bytes, ROOM_HEAD_SLOT_BYTES);
  const expected = need(await tag(bytes.subarray(0, ROOM_HEAD_COVERED_BYTES)), 32);
  const tagOk = ctEqual(expected, bytes.subarray(HEAD.tag, HEAD.tag + 32), tallyOf(opts));
  const magicOk = equalBytes(bytes.subarray(0, 8), MAGIC) ? 1 : 0;
  return (tagOk & magicOk) === 1;
}

export function headPlain(records, X) {
  if (!Array.isArray(records) || records.length !== 2) fail('BAD_INPUT');
  return concatBytes(need(records[0], ROOM_RECORD_BYTES), need(records[1], ROOM_RECORD_BYTES), need(X, 64));
}

export function splitHeadPlain(plain) {
  need(plain, ROOM_HEAD_PLAIN_BYTES);
  return {
    records: [plain.slice(0, ROOM_RECORD_BYTES), plain.slice(ROOM_RECORD_BYTES, 2 * ROOM_RECORD_BYTES)],
    X: plain.slice(2 * ROOM_RECORD_BYTES),
  };
}

export async function sealHeadBody({ plain, dataKey, nonce }, opts) {
  need(plain, ROOM_HEAD_PLAIN_BYTES);
  return aesSeal(need(dataKey, 32), plain, toolsOf(opts), need(nonce, 12));
}

export async function openHeadBody({ body, dataKey, nonce }, opts) {
  return aesOpen(need(dataKey, 32), need(body, ROOM_HEAD_BODY_BYTES), toolsOf(opts), need(nonce, 12));
}

export function linuxHeadBody(plain, tail) {
  return concatBytes(need(plain, ROOM_HEAD_PLAIN_BYTES), need(tail, 16));
}

export function linuxHeadPlain(body) {
  return need(body, ROOM_HEAD_BODY_BYTES).slice(0, ROOM_HEAD_PLAIN_BYTES);
}

function currentByPred(entries) {
  const live = entries.map((entry) => (entry && entry.valid ? entry : null));
  const count = live.filter(Boolean).length;
  if (count === 0) return -1;
  if (count === 1) return live.findIndex(Boolean);
  const oneFollowsZero = equalBytes(live[1].pred, live[0].sid);
  const zeroFollowsOne = equalBytes(live[0].pred, live[1].sid);
  if (oneFollowsZero === zeroFollowsOne) return -1;
  return oneFollowsZero ? 1 : 0;
}

export function currentHeadSlot(slots) {
  if (!Array.isArray(slots) || slots.length !== 2) fail('BAD_INPUT');
  return currentByPred(slots);
}

export function currentStageSlot(head) {
  if (head.stg !== 0 && head.stg !== 1) fail('BAD_HEAD');
  return { current: head.stg, next: 1 - head.stg };
}

export async function pinKeys(A, opts) {
  need(A, 32);
  const tools = toolsOf(opts);
  return { KEK: await hkdf(A, label('v1 kek'), 32, tools), KC: await hkdf(A, label('v1 tag'), 32, tools) };
}

export function encodePayload(fields) {
  const { M, Y, mode, keepOther, rho, slotP, vP, sid, pred, S, Z, fill } = fields;
  if (![mode, keepOther, rho, slotP].every(isByte)) fail('BAD_INPUT');
  const out = new Uint8Array(ROOM_PAYLOAD_BYTES);
  out.set(need(M, 32), PAYLOAD.M);
  out.set(need(Y, 32), PAYLOAD.Y);
  out[PAYLOAD.mode] = mode;
  out[PAYLOAD.keepOther] = keepOther;
  out[PAYLOAD.rho] = rho;
  out[PAYLOAD.slotP] = slotP;
  out.set(need(vP, 32), PAYLOAD.vP);
  out.set(need(sid, 16), PAYLOAD.sid);
  out.set(need(pred, 16), PAYLOAD.pred);
  out.set(need(S, 256), PAYLOAD.S);
  out.set(need(Z, 64), PAYLOAD.Z);
  out.set(need(fill, 4), PAYLOAD.fill);
  return out;
}

export function decodePayload(bytes) {
  need(bytes, ROOM_PAYLOAD_BYTES);
  const at = (start, length) => bytes.slice(start, start + length);
  return {
    M: at(PAYLOAD.M, 32), Y: at(PAYLOAD.Y, 32), mode: bytes[PAYLOAD.mode], keepOther: bytes[PAYLOAD.keepOther],
    rho: bytes[PAYLOAD.rho], slotP: bytes[PAYLOAD.slotP], vP: at(PAYLOAD.vP, 32), sid: at(PAYLOAD.sid, 16),
    pred: at(PAYLOAD.pred, 16), S: at(PAYLOAD.S, 256), Z: at(PAYLOAD.Z, 64), fill: at(PAYLOAD.fill, 4),
  };
}

export function duressKeysOf(S) {
  need(S, 256);
  return { KEK: S.slice(0, 32), KC: S.slice(32, 64), M: S.slice(64, 96), rho: S[96] };
}

export function duressS({ KEK, KC, M, rho, fill }) {
  if (!isByte(rho)) fail('BAD_INPUT');
  return concatBytes(need(KEK, 32), need(KC, 32), need(M, 32), Uint8Array.of(rho, ROOM_MODE.freshAtOpen), need(fill, 158));
}

export async function recordNonce(D, name, payload, opts) {
  const tools = toolsOf(opts);
  const digest = await sha256(need(payload, ROOM_PAYLOAD_BYTES), tools);
  return hkdf(need(D, 32), concatBytes(label(name), digest), 24, tools);
}

export async function sealRecord(keys, payload, n, opts) {
  const tools = toolsOf(opts);
  need(payload, ROOM_PAYLOAD_BYTES);
  need(n, 24);
  const stream = await hkdfExpand(need(keys.KEK, 32), bytesOf('v1 enc', n), ROOM_PAYLOAD_BYTES, tools);
  const e = new Uint8Array(ROOM_PAYLOAD_BYTES);
  for (let i = 0; i < e.length; i += 1) e[i] = payload[i] ^ stream[i];
  const t = await hmac(need(keys.KC, 32), bytesOf('v1 tag', n, e), tools);
  return concatBytes(n, e, t);
}

export async function openRecord(keys, record, opts) {
  const tools = toolsOf(opts);
  need(record, ROOM_RECORD_BYTES);
  const n = record.subarray(RECORD.n, RECORD.e);
  const e = record.subarray(RECORD.e, RECORD.t);
  const t = record.subarray(RECORD.t);
  const expected = await hmac(need(keys.KC, 32), bytesOf('v1 tag', n, e), tools);
  const stream = await hkdfExpand(need(keys.KEK, 32), bytesOf('v1 enc', n), ROOM_PAYLOAD_BYTES, tools);
  const payload = new Uint8Array(ROOM_PAYLOAD_BYTES);
  for (let i = 0; i < payload.length; i += 1) payload[i] = e[i] ^ stream[i];
  return { ok: ctEqual(expected, t, tools.count), payload };
}

export async function trialOpenRecords({ keys, slots, current }, opts) {
  if (!Array.isArray(slots) || slots.length !== 2 || (current !== 0 && current !== 1)) fail('BAD_INPUT');
  const count = tallyOf(opts);
  const results = [];
  for (const slot of slots) {
    need(slot.sid, 16);
    need(slot.pred, 16);
    if (!Array.isArray(slot.records) || slot.records.length !== 2) fail('BAD_INPUT');
    for (const record of slot.records) {
      const { ok, payload } = await openRecord(keys, record, opts);
      const sidOk = ctEqual(payload.subarray(PAYLOAD.sid, PAYLOAD.sid + 16), slot.sid, count);
      const predOk = ctEqual(payload.subarray(PAYLOAD.pred, PAYLOAD.pred + 16), slot.pred, count);
      results.push({ match: ok & sidOk & predOk, payload });
    }
  }
  const match0 = ctBit(current, results[2].match, results[0].match);
  const match1 = ctBit(current, results[3].match, results[1].match);
  const payload0 = ctSelect(current, results[2].payload, results[0].payload);
  const payload1 = ctSelect(current, results[3].payload, results[1].payload);
  const payload = ctSelect(match1, payload1, payload0);
  return { matched: match0 | match1, position: match1, payload, fields: decodePayload(payload) };
}

export async function commitRecords({ keys, D, position, keepOther, rho, S, sid, pred, M = null, slotP = null, vP = null }, opts) {
  if ((position !== 0 && position !== 1) || (keepOther !== 0 && keepOther !== 1) || !isByte(rho)) fail('BAD_INPUT');
  need(S, 256);
  const L = ROOM_DRAW_LABELS;
  const draw = (name, length) => drawValue(D, name, length, opts);
  const own = {
    M: M ? need(M, 32) : await draw(L.ownM),
    Y: await draw(L.ownY),
    mode: ROOM_MODE.room,
    keepOther,
    rho,
    slotP: slotP === null ? (await draw(L.ownSlotP, 1))[0] & 1 : slotP,
    vP: vP ? need(vP, 32) : await draw(L.ownVP),
    sid: need(sid, 16),
    pred: need(pred, 16),
    S: ctSelect(keepOther, S, await draw(L.ownS, 256)),
    Z: await draw(L.ownZ, 64),
    fill: await draw(L.ownFill, 4),
  };
  const ownPayload = encodePayload(own);
  const ownRecord = await sealRecord(keys, ownPayload, await recordNonce(D, L.ownNonce, ownPayload, opts), opts);

  const duress = duressKeysOf(own.S);
  const shared = {
    Y: await draw(L.otherY),
    keepOther: 0,
    slotP: (await draw(L.otherSlotP, 1))[0] & 1,
    vP: await draw(L.otherVP),
    sid,
    pred,
    S: await draw(L.otherS, 256),
    Z: await draw(L.otherZ, 64),
    fill: await draw(L.otherFill, 4),
  };
  const rewritePayload = encodePayload({ ...shared, M: duress.M, mode: ROOM_MODE.freshAtOpen, rho: duress.rho });
  const deadPayload = encodePayload({
    ...shared, M: await draw(L.deadM), mode: (await draw(L.deadMode, 1))[0], rho: (await draw(L.deadRho, 1))[0] & 1,
  });
  const deadKeys = { KEK: await draw(L.deadKEK), KC: await draw(L.deadKC) };
  const rewriteRecord = await sealRecord(duress, rewritePayload, await recordNonce(D, L.otherNonce, rewritePayload, opts), opts);
  const deadRecord = await sealRecord(deadKeys, deadPayload, await recordNonce(D, L.otherNonce, deadPayload, opts), opts);
  const otherRecord = ctSelect(keepOther, rewriteRecord, deadRecord);
  return {
    records: [ctSelect(position, otherRecord, ownRecord), ctSelect(position, ownRecord, otherRecord)],
    own,
  };
}

export async function roomKey(M, opts) {
  return hkdf(need(M, 32), label('v1 room'), 32, toolsOf(opts));
}

function padPayload(payload) {
  if (!isBytes(payload) || payload.length > ROOM_BLOCK_PAYLOAD_BYTES) fail('BAD_INPUT');
  const plain = new Uint8Array(ROOM_BLOCK_PAYLOAD_BYTES);
  plain.set(payload);
  return plain;
}

async function sealUnder(root, info, salt, payload, tools) {
  const key = await hkdf(root, info, 32, tools);
  return concatBytes(salt, await aesSeal(key, padPayload(payload), tools));
}

async function openUnder(root, info, block, tools) {
  const key = await hkdf(root, info, 32, tools);
  return aesOpen(key, block.subarray(16), tools);
}

const stateInfo = (part, vP, index, salt) => bytesOf('v1 block', part, need(vP, 32), u32(index), need(salt, 16));
const stageInfo = (index, salt) => bytesOf('v1 stage', u32(index), need(salt, 16));
const cellInfo = (id, index, salt) => bytesOf('v1 cell', need(id, 16), u32(index), need(salt, 16));
const fillerInfo = (salt) => bytesOf('v1 filler', need(salt, 16));
const checkPart = (part) => { if (part !== ROOM_PART.stateA && part !== ROOM_PART.stateB) fail('BAD_INPUT'); return part; };
const saltOf = (block) => need(block, ROOM_BLOCK_BYTES).subarray(0, 16);

export async function sealStateBlock({ room, part, vP, index, payload, salt }, opts) {
  return sealUnder(need(room, 32), stateInfo(checkPart(part), vP, index, salt), salt, payload, toolsOf(opts));
}

export async function openStateBlock({ room, part, vP, index, block }, opts) {
  return openUnder(need(room, 32), stateInfo(checkPart(part), vP, index, saltOf(block)), block, toolsOf(opts));
}

export async function sealStageBlock({ room, index, payload, salt }, opts) {
  return sealUnder(need(room, 32), stageInfo(index, salt), salt, payload, toolsOf(opts));
}

export async function openStageBlock({ room, index, block }, opts) {
  return openUnder(need(room, 32), stageInfo(index, saltOf(block)), block, toolsOf(opts));
}

export async function sealCellBlock({ cellKey, id, index, payload, salt }, opts) {
  return sealUnder(need(cellKey, 32), cellInfo(id, index, salt), salt, payload, toolsOf(opts));
}

export async function openCellBlock({ cellKey, id, index, block }, opts) {
  return openUnder(need(cellKey, 32), cellInfo(id, index, saltOf(block)), block, toolsOf(opts));
}

export async function sealFillerBlock({ key, payload, salt }, opts) {
  return sealUnder(need(key, 32), fillerInfo(salt), salt, payload, toolsOf(opts));
}

export function encodeCellKeyTable(entries) {
  if (!Array.isArray(entries) || entries.length !== ROOM_CELL_COUNT) fail('BAD_INPUT');
  const out = new Uint8Array(ROOM_CELL_COUNT * ROOM_CELL_ENTRY_BYTES);
  entries.forEach((entry, i) => {
    if (!Object.values(ROOM_CELL_STATE).includes(entry.state)) fail('BAD_INPUT');
    const at = i * ROOM_CELL_ENTRY_BYTES;
    out.set(need(entry.id, 16), at + ENTRY.id);
    out.set(need(entry.current, 32), at + ENTRY.current);
    out.set(need(entry.next, 32), at + ENTRY.next);
    out[at + ENTRY.state] = entry.state;
  });
  return out;
}

export function decodeCellKeyTable(bytes) {
  need(bytes, ROOM_CELL_COUNT * ROOM_CELL_ENTRY_BYTES);
  return Array.from({ length: ROOM_CELL_COUNT }, (_, i) => {
    const at = i * ROOM_CELL_ENTRY_BYTES;
    return {
      id: bytes.slice(at + ENTRY.id, at + ENTRY.id + 16),
      current: bytes.slice(at + ENTRY.current, at + ENTRY.current + 32),
      next: bytes.slice(at + ENTRY.next, at + ENTRY.next + 32),
      state: bytes[at + ENTRY.state],
    };
  });
}

export function cellKeyForStep({ phase, next, step }) {
  if (phase === ROOM_PHASE.d17) return 'next';
  if (phase === ROOM_PHASE.finish) return step < next ? 'next' : 'current';
  if (phase === ROOM_PHASE.done) return 'current';
  return fail('BAD_INPUT');
}

export function cellKeyForBlock({ phase, direction, next }, layout, index) {
  return cellKeyForStep({ phase, next, step: stepIndex(direction, layout, index) });
}

export async function drawCellKeys(D, opts) {
  const out = [];
  for (let i = 0; i < ROOM_CELL_COUNT; i += 1) out.push(await drawIndexedValue(D, ROOM_DRAW_LABELS.cellKey, i, 32, opts));
  return out;
}

export function nextCellKeys({ table, drawn, passOwed }) {
  if (!Array.isArray(table) || table.length !== ROOM_CELL_COUNT || !Array.isArray(drawn) || drawn.length !== ROOM_CELL_COUNT) fail('BAD_INPUT');
  const keep = passOwed ? 1 : 0;
  return table.map((entry, i) => ({ ...entry, next: ctSelect(keep, entry.next, need(drawn[i], 32)) }));
}

export function moveCellKeys(table, fresh) {
  if (!Array.isArray(table) || table.length !== ROOM_CELL_COUNT || !Array.isArray(fresh) || fresh.length !== ROOM_CELL_COUNT) fail('BAD_INPUT');
  return table.map((entry, i) => ({ ...entry, current: entry.next, next: need(fresh[i], 32) }));
}

export function cursorCellFields({ cid, pred, direction, next, owe, phase }) {
  if ((direction !== 0 && direction !== 1) || !Object.values(ROOM_PHASE).includes(phase)) fail('BAD_INPUT');
  if (!Number.isSafeInteger(next) || next < 0) fail('BAD_INPUT');
  const out = new Uint8Array(ROOM_CURSOR_FIELDS_BYTES);
  out.set(need(cid, 16), CELL.cid);
  out.set(need(pred, 16), CELL.pred);
  out[CELL.direction] = direction;
  out.set(u64(next), CELL.next);
  out.set(need(owe, 16), CELL.owe);
  out[CELL.phase] = phase;
  return out;
}

export function cursorCheckInput(fields) {
  return bytesOf(0x02, 'v1 cur', need(fields, ROOM_CURSOR_FIELDS_BYTES));
}

export async function linuxCursorCheck(fields, opts) {
  return sha256(need(fields, ROOM_CURSOR_FIELDS_BYTES), toolsOf(opts));
}

export function deviceCursorCheck(hmacKh) {
  return async (fields) => hmacKh(cursorCheckInput(fields));
}

export async function encodeCursorCell(cell, { check, fill }) {
  const fields = cursorCellFields(cell);
  return concatBytes(fields, need(await check(fields), 32), need(fill, ROOM_CURSOR_CELL_BYTES - CELL.fill));
}

export async function parseCursorCell(bytes, check, opts) {
  need(bytes, ROOM_CURSOR_CELL_BYTES);
  const fields = bytes.subarray(0, ROOM_CURSOR_FIELDS_BYTES);
  const expected = need(await check(fields), 32);
  const checkOk = ctEqual(expected, bytes.subarray(CELL.check, CELL.check + 32), tallyOf(opts));
  const next = Number(new DataView(bytes.buffer, bytes.byteOffset + CELL.next, 8).getBigUint64(0));
  const direction = bytes[CELL.direction];
  const phase = bytes[CELL.phase];
  const wellFormed = direction <= 1 && phase <= ROOM_PHASE.done && Number.isSafeInteger(next)
    && bytes.subarray(CELL.zero, CELL.owe).every((b) => b === 0);
  return {
    valid: checkOk === 1 && wellFormed,
    cid: bytes.slice(CELL.cid, CELL.cid + 16),
    pred: bytes.slice(CELL.pred, CELL.pred + 16),
    direction,
    next,
    owe: bytes.slice(CELL.owe, CELL.owe + 16),
    phase,
  };
}

export function countingCell(cells, fsid) {
  if (!Array.isArray(cells) || cells.length !== 2) fail('BAD_INPUT');
  need(fsid, 16);
  const named = cells.map((cell) => (cell && cell.valid && equalBytes(cell.owe, fsid) ? { valid: true, sid: cell.cid, pred: cell.pred } : null));
  return currentByPred(named);
}

export function cursorWriteTarget(cells, counting) {
  if (counting !== 0 && counting !== 1) fail('NO_COUNTING_CELL');
  return { target: 1 - counting, pred: cells[counting].cid };
}

export function passOwed(cell) {
  return cell.phase !== ROOM_PHASE.done;
}

export function oweCellFields(counting, sid) {
  need(sid, 16);
  if (passOwed(counting)) return { owe: sid, phase: counting.phase, direction: counting.direction, next: counting.next };
  return { owe: sid, phase: ROOM_PHASE.finish, direction: counting.direction, next: 0 };
}

export function regionLayout({
  stateBlocks = ROOM_STATE_BLOCKS, cellCount = ROOM_CELL_COUNT, cellBlocks = ROOM_CELL_BLOCKS,
  spares = ROOM_SPARE_BLOCKS, cursorEvery = ROOM_CURSOR_EVERY,
} = {}) {
  const counts = [stateBlocks, cellCount, cellBlocks, spares, cursorEvery];
  if (!counts.every((n) => Number.isSafeInteger(n) && n > 0) || cursorEvery > spares) fail('BAD_INPUT');
  const blocks = 2 * stateBlocks + cellCount * cellBlocks;
  return Object.freeze({ stateBlocks, cellCount, cellBlocks, spares, cursorEvery, blocks, positions: blocks + spares });
}

export function stateBlockIndex(layout, part, block) {
  checkPart(part);
  if (!Number.isInteger(block) || block < 0 || block >= layout.stateBlocks) fail('BAD_INPUT');
  return part * layout.stateBlocks + block;
}

export function cellBlockIndex(layout, cell, block) {
  if (!Number.isInteger(cell) || cell < 0 || cell >= layout.cellCount) fail('BAD_INPUT');
  if (!Number.isInteger(block) || block < 0 || block >= layout.cellBlocks) fail('BAD_INPUT');
  return 2 * layout.stateBlocks + cell * layout.cellBlocks + block;
}

export function stepIndex(direction, layout, step) {
  if (!Number.isInteger(step) || step < 0 || step >= layout.blocks) fail('BAD_INPUT');
  return direction === ROOM_DIRECTION.up ? layout.blocks - 1 - step : step;
}

export function passPositions(direction, layout, step) {
  const index = stepIndex(direction, layout, step);
  return direction === ROOM_DIRECTION.up
    ? { index, read: index, write: index + layout.spares }
    : { index, read: index + layout.spares, write: index };
}

function checkCursor({ direction, next }, layout) {
  if ((direction !== 0 && direction !== 1) || !Number.isSafeInteger(next) || next < 0 || next >= layout.blocks || next % layout.cursorEvery !== 0) fail('BAD_INPUT');
}

export function blockPosition({ direction, next, owed }, layout, index) {
  checkCursor({ direction, next }, layout);
  if (!Number.isInteger(index) || index < 0 || index >= layout.blocks) fail('BAD_INPUT');
  if (!owed) return direction === ROOM_DIRECTION.up ? index : index + layout.spares;
  const step = stepIndex(direction, layout, index);
  const { read, write } = passPositions(direction, layout, step);
  return step < next ? write : read;
}

export function sparePositions({ direction, next }, layout) {
  checkCursor({ direction, next }, layout);
  const first = direction === ROOM_DIRECTION.up ? layout.blocks - next : next;
  return Array.from({ length: layout.spares }, (_, j) => first + j);
}

export function passPhases(counting) {
  const flip = (direction) => 1 - direction;
  if (!passOwed(counting)) {
    return [{ phase: ROOM_PHASE.finish, direction: counting.direction, from: 0, last: ROOM_PHASE.done }];
  }
  return [
    { phase: counting.phase, direction: counting.direction, from: counting.next, last: ROOM_PHASE.d17 },
    { phase: ROOM_PHASE.d17, direction: flip(counting.direction), from: 0, last: ROOM_PHASE.done },
  ];
}

export function passCursorWrites({ phase, direction, from, last }, layout) {
  if (!Number.isInteger(from) || from < 0 || from >= layout.blocks || from % layout.cursorEvery !== 0) fail('BAD_INPUT');
  const writes = [];
  for (let next = from + layout.cursorEvery; next < layout.blocks; next += layout.cursorEvery) writes.push({ phase, direction, next });
  writes.push({ phase: last, direction: 1 - direction, next: 0 });
  return writes;
}

export function roomStateCapacity(stateBlocks = ROOM_STATE_BLOCKS) {
  return stateBlocks * ROOM_BLOCK_PAYLOAD_BYTES;
}

function checkSections(sections, capacity) {
  if (!Array.isArray(sections) || sections.some((s) => !Number.isSafeInteger(s.bytes) || s.bytes <= 4)) fail('BAD_INPUT');
  if (sections.reduce((sum, s) => sum + s.bytes, 0) > capacity) fail('BAD_INPUT');
}

export function encodeRoomState(content, { sections = ROOM_STATE_SECTIONS, stateBlocks = ROOM_STATE_BLOCKS } = {}) {
  const capacity = roomStateCapacity(stateBlocks);
  checkSections(sections, capacity);
  const out = new Uint8Array(capacity);
  let at = 0;
  for (const { name, bytes } of sections) {
    const value = content[name] ?? new Uint8Array(0);
    if (!isBytes(value) || value.length > bytes - 4) fail('BAD_INPUT');
    out.set(u32(value.length), at);
    out.set(value, at + 4);
    at += bytes;
  }
  return out;
}

export function decodeRoomState(bytes, { sections = ROOM_STATE_SECTIONS, stateBlocks = ROOM_STATE_BLOCKS } = {}, opts) {
  const capacity = roomStateCapacity(stateBlocks);
  checkSections(sections, capacity);
  need(bytes, capacity);
  const count = tallyOf(opts);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  let bad = 0;
  let at = 0;
  const out = {};
  for (const { name, bytes: size } of sections) {
    count('section');
    const room = size - 4;
    const used = view.getUint32(at);
    const tooLong = Number(used > room);
    bad |= tooLong;
    const usedOrRoom = Math.min(used, room);
    const copy = bytes.slice(at + 4, at + size);
    for (let j = 0; j < room; j += 1) {
      bad |= copy[j] & (((usedOrRoom - 1 - j) >> 31) & 0xff);
      count('bytes');
    }
    out[name] = copy.subarray(0, usedOrRoom);
    at += size;
  }
  count('section');
  for (let j = at; j < capacity; j += 1) {
    bad |= bytes[j];
    count('bytes');
  }
  return { ok: bad === 0, sections: out };
}

export const ROOM_RECORD_TABLES = Object.freeze({
  contacts: Object.freeze({ count: 64, bytes: 21503 }),
  history: Object.freeze({ count: 255, bytes: 1024 }),
  vaultIndex: Object.freeze({ count: 63, bytes: 512 }),
  groups: Object.freeze({ count: 8, bytes: 8190 }),
  identities: Object.freeze({ count: 4, bytes: 16382 }),
  devices: Object.freeze({ count: 4, bytes: 4095 }),
  profile: Object.freeze({ count: 1, bytes: 4092 }),
});

const RECORD_USED_BYTES = 2;

function checkTable(table) {
  if (!table || !Number.isSafeInteger(table.count) || table.count < 1) fail('BAD_INPUT');
  if (!Number.isSafeInteger(table.bytes) || table.bytes <= RECORD_USED_BYTES || table.bytes - RECORD_USED_BYTES > 0xffff) fail('BAD_INPUT');
  return table.count * table.bytes;
}

export function recordTableBytes(table) {
  return checkTable(table);
}

export function encodeRecordTable(records, table) {
  const length = checkTable(table);
  if (!Array.isArray(records) || records.length > table.count) fail('BAD_INPUT');
  const out = new Uint8Array(length);
  records.forEach((record, r) => {
    if (!isBytes(record) || record.length > table.bytes - RECORD_USED_BYTES) fail('BAD_INPUT');
    const at = r * table.bytes;
    out[at] = record.length >>> 8;
    out[at + 1] = record.length & 0xff;
    out.set(record, at + RECORD_USED_BYTES);
  });
  return out;
}

export function decodeRecordTable(bytes, table, opts) {
  need(bytes, checkTable(table));
  const count = tallyOf(opts);
  const room = table.bytes - RECORD_USED_BYTES;
  const records = [];
  let bad = 0;
  for (let r = 0; r < table.count; r += 1) {
    count('record');
    const at = r * table.bytes;
    const used = (bytes[at] << 8) | bytes[at + 1];
    bad |= Number(used > room);
    const usedOrRoom = Math.min(used, room);
    const copy = bytes.slice(at + RECORD_USED_BYTES, at + table.bytes);
    for (let j = 0; j < room; j += 1) {
      bad |= copy[j] & (((usedOrRoom - 1 - j) >> 31) & 0xff);
      count('bytes');
    }
    records.push(copy.subarray(0, usedOrRoom));
  }
  return { ok: bad === 0, records };
}

function checkTablesFit(sections, tables) {
  for (const [name, table] of Object.entries(tables)) {
    const section = sections.find((s) => s.name === name);
    if (!section || checkTable(table) > section.bytes - 4) fail('BAD_INPUT');
  }
}

export function encodeRoomContent(content, { sections = ROOM_STATE_SECTIONS, tables = ROOM_RECORD_TABLES, stateBlocks = ROOM_STATE_BLOCKS } = {}) {
  checkTablesFit(sections, tables);
  const framed = { ...content };
  for (const [name, table] of Object.entries(tables)) framed[name] = encodeRecordTable(content[name] ?? [], table);
  return encodeRoomState(framed, { sections, stateBlocks });
}

export function decodeRoomContent(bytes, { sections = ROOM_STATE_SECTIONS, tables = ROOM_RECORD_TABLES, stateBlocks = ROOM_STATE_BLOCKS } = {}, opts) {
  checkTablesFit(sections, tables);
  const state = decodeRoomState(bytes, { sections, stateBlocks }, opts);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
  const out = { ...state.sections };
  let bad = Number(!state.ok);
  let at = 0;
  for (const { name, bytes: size } of sections) {
    const table = tables[name];
    if (table) {
      const length = table.count * table.bytes;
      bad |= Number(view.getUint32(at) !== length);
      const decoded = decodeRecordTable(bytes.subarray(at + 4, at + 4 + length), table, opts);
      bad |= Number(!decoded.ok);
      out[name] = decoded.records;
    }
    at += size;
  }
  return { ok: bad === 0, sections: out };
}

const nonZeroBit = (value) => ((value | -value) >>> 31) & 1;
const pickNumber = (bit, a, b) => (a & -bit) | (b & ~-bit);
const isBit = (value) => value === 0 || value === 1;

function checkScanContainers(containers, derive) {
  if (!Array.isArray(containers) || containers.length === 0 || typeof derive !== 'function') fail('BAD_INPUT');
  for (let i = 0; i < containers.length; i += 1) {
    const { id, readable, current } = containers[i];
    if (typeof id !== 'string' || !isBit(readable) || !isBit(current)) fail('BAD_INPUT');
    if (i > 0 && !(containers[i - 1].id < id)) fail('BAD_ORDER');
  }
}

export async function scanRooms({ containers, derive }, opts) {
  checkScanContainers(containers, derive);
  const count = tallyOf(opts);
  let found = 0;
  let foundKept = 0;
  let index = 0;
  let position = 0;
  let payload = null;
  let KEK = null;
  let KC = null;
  for (let i = 0; i < containers.length; i += 1) {
    const container = containers[i];
    count('derive');
    const keys = await pinKeys(need(await derive(container), 32), opts);
    const opened = await trialOpenRecords({ keys, slots: container.slots, current: container.current }, opts);
    const match = opened.matched & container.readable;
    const kept = nonZeroBit(opened.fields.mode ^ ROOM_MODE.freshAtOpen);
    const take = match & ((found ^ 1) | (kept & (foundKept ^ 1)));
    index = pickNumber(take, i, index);
    position = pickNumber(take, opened.position, position);
    payload = ctSelect(take, opened.payload, payload ?? opened.payload);
    KEK = ctSelect(take, keys.KEK, KEK ?? keys.KEK);
    KC = ctSelect(take, keys.KC, KC ?? keys.KC);
    foundKept = pickNumber(take, kept, foundKept);
    found |= match;
  }
  return { matched: found, index, position, payload, keys: { KEK, KC } };
}

export async function roomPinTaken({ containers, derive, oldSlots = [], deriveOld = null }, opts) {
  if (!Array.isArray(containers) || !Array.isArray(oldSlots) || (oldSlots.length > 0 && typeof deriveOld !== 'function')) fail('BAD_INPUT');
  const count = tallyOf(opts);
  let taken = containers.length > 0 ? (await scanRooms({ containers, derive }, opts)).matched : 0;
  for (const slot of oldSlots) {
    if (!Array.isArray(slot.hashes)) fail('BAD_INPUT');
    count('deriveOld');
    const hash = need(await deriveOld(slot));
    for (const known of slot.hashes) taken |= ctEqual(hash, need(known), count);
  }
  return taken;
}
