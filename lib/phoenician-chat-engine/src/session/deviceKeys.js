import {
  deviceCursorCheck, deviceHeadTag, drawDeviceInput, linuxCursorCheck, linuxHeadTag, linuxSalt, saltDeviceInput,
} from '../../lib/phoenician-core/js/lib/room.js';
import { concatBytes } from '../../lib/phoenician-core/js/lib/bytes.js';
import { ROOM_CRYPTO } from './roomCrypto.js';

export const KH_ALIAS = 'kh';
export const ENVELOPE_BYTES = 84;
export const KEY_STATUS = Object.freeze({ ok: 0, absent: 1, invalidated: 2, failed: 3 });
export const KEY_OPS = Object.freeze({
  khHmac: 'kh.hmac',
  khPresent: 'kh.present',
  khMake: 'kh.make',
  wrap: 'history.wrap',
  unwrap: 'history.unwrap',
  deleteHistory: 'history.delete',
  bindPresent: 'bind.present',
  bindMake: 'bind.make',
  bindDelete: 'bind.delete',
  deadlineKey: 'rk.key',
  deadlineMake: 'rk.make',
  deadlineDelete: 'rk.delete',
  deadlineList: 'rk.list',
  deleteEvery: 'all.delete',
  deleteRing: 'ring.delete',
});

const ERROR_CODES = Object.freeze({
  [KEY_STATUS.absent]: 'KEY_ABSENT',
  [KEY_STATUS.invalidated]: 'KEY_INVALIDATED',
  [KEY_STATUS.failed]: 'KEY_FAILED',
});
const HISTORY_ALIAS = /^history-[0-9a-f]{16}$/;
const ALIAS_BYTES = 24;
const KEY_BYTES = 32;
const EMPTY = new Uint8Array(0);
const ascii = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));

export class DeviceKeyError extends Error {
  constructor(code, op) {
    super(`${code}: ${op}`);
    this.name = 'DeviceKeyError';
    this.code = code;
    this.op = op;
  }
}

export async function askKeystore(bridge, op, input = EMPTY) {
  const out = await bridge.hwKey(op, input);
  if (!(out instanceof Uint8Array)) return { status: KEY_STATUS.failed, value: EMPTY };
  const known = out.length > 0 && (out[0] in ERROR_CODES || out[0] === KEY_STATUS.ok);
  const answer = known ? { status: out[0], value: out.slice(1) } : { status: KEY_STATUS.failed, value: EMPTY };
  out.fill(0);
  return answer;
}

export async function keystoreValue(bridge, op, input = EMPTY) {
  const { status, value } = await askKeystore(bridge, op, input);
  if (status !== KEY_STATUS.ok) throw new DeviceKeyError(ERROR_CODES[status], op);
  return value;
}

export function envelopeAliasName(env) {
  if (!(env instanceof Uint8Array) || env.length !== ENVELOPE_BYTES) return null;
  const name = String.fromCharCode(...env.subarray(0, ALIAS_BYTES));
  return HISTORY_ALIAS.test(name) ? name : null;
}

function historyAliasBytes(name) {
  if (typeof name !== 'string' || !HISTORY_ALIAS.test(name)) throw new TypeError('not a history alias name');
  return ascii(name);
}

function bindingInput(id, { legacyAuth = false, perUseAuth = false } = {}) {
  if (!Number.isInteger(id) || id < 0 || id > 255) throw new TypeError('binding id is one byte');
  return Uint8Array.of(id, legacyAuth ? 1 : 0, perUseAuth ? 1 : 0);
}

const sized = (bytes, length, op) => {
  if (bytes.length !== length) throw new DeviceKeyError('KEY_FAILED', op);
  return bytes;
};

export function androidRoomKeys(bridge, { legacyAuth = async () => false } = {}) {
  const bindingOf = async (id, opts = {}) => bindingInput(id, {
    ...opts, legacyAuth: opts.legacyAuth ?? (id === 0 && (await legacyAuth()) === true),
  });
  const hmacKh = async (data) => sized(await keystoreValue(bridge, KEY_OPS.khHmac, data), KEY_BYTES, KEY_OPS.khHmac);
  const flag = async (op, input) => {
    const value = await keystoreValue(bridge, op, input);
    if (value.length !== 1 || value[0] > 1) throw new DeviceKeyError('KEY_FAILED', op);
    return value[0] === 1;
  };
  return Object.freeze({
    platform: 'android',
    headTag: deviceHeadTag(hmacKh),
    cursorCheck: deviceCursorCheck(hmacKh),
    drawTag: (D0) => hmacKh(drawDeviceInput(D0)),
    saltTag: (r, id) => hmacKh(saltDeviceInput(r, id)),
    async wrap(aliasName, dataKey) {
      const sent = concatBytes(historyAliasBytes(aliasName), sized(dataKey, KEY_BYTES, KEY_OPS.wrap));
      let env;
      try {
        env = await keystoreValue(bridge, KEY_OPS.wrap, sent);
      } finally {
        sent.fill(0);
      }
      if (env.length !== ENVELOPE_BYTES || envelopeAliasName(env) !== aliasName) throw new DeviceKeyError('KEY_FAILED', KEY_OPS.wrap);
      return env;
    },
    async unwrap(env) {
      const dataKey = await keystoreValue(bridge, KEY_OPS.unwrap, env instanceof Uint8Array ? env : EMPTY);
      return dataKey.length === 0 ? null : sized(dataKey, KEY_BYTES, KEY_OPS.unwrap);
    },
    async deleteEnvAlias(env, { except = null } = {}) {
      const name = envelopeAliasName(env);
      await keystoreValue(bridge, KEY_OPS.deleteHistory, name && name !== except ? ascii(name) : EMPTY);
    },
    async deleteAlias(name) {
      await keystoreValue(bridge, KEY_OPS.deleteHistory, historyAliasBytes(name));
    },
    khPresent: () => flag(KEY_OPS.khPresent),
    async makeKh() {
      await keystoreValue(bridge, KEY_OPS.khMake);
    },
    bindingKeyPresent: async (id, opts) => flag(KEY_OPS.bindPresent, await bindingOf(id, opts)),
    async makeBindingKey(id, opts) {
      await keystoreValue(bridge, KEY_OPS.bindMake, await bindingOf(id, opts));
    },
    async deleteBindingKey(id, opts) {
      await keystoreValue(bridge, KEY_OPS.bindDelete, await bindingOf(id, opts));
    },
    async deleteEveryAlias() {
      await keystoreValue(bridge, KEY_OPS.deleteEvery);
    },
    async deleteRingAliases() {
      await keystoreValue(bridge, KEY_OPS.deleteRing);
    },
  });
}

export const MACHINE_ID_UNREADABLE = '0'.repeat(32);

export function parseMachineId(text) {
  const id = typeof text === 'string' ? text.trim() : '';
  return /^[0-9a-f]{32}$/.test(id) ? id : MACHINE_ID_UNREADABLE;
}

export function linuxDeviceKeys({ machineId, clockNs = () => BigInt(Date.now()) * 1_000_000n } = {}) {
  if (typeof machineId !== 'function') throw new TypeError('linuxDeviceKeys needs machineId');
  return Object.freeze({
    platform: 'linux',
    headTag: (covered) => linuxHeadTag(covered, ROOM_CRYPTO),
    cursorCheck: (fields) => linuxCursorCheck(fields, ROOM_CRYPTO),
    drawTag: async () => new Uint8Array(0),
    async saltTag(r, id) {
      let text = null;
      try {
        text = await machineId();
      } catch {
        text = null;
      }
      return linuxSalt({ r, machineId: parseMachineId(text), id, clockNs: clockNs() }, ROOM_CRYPTO);
    },
  });
}

async function hasEntries(files, dir) {
  return (await files.exists(dir)) && (await files.list(dir)).length > 0;
}

export async function judgeCreateKeys({
  files, keys, bindingId, legacyAuth, perUseAuth = false, oldSlotsBound,
}) {
  if (keys.platform !== 'android') return;
  const roomsInUse = await hasEntries(files, 'rooms');
  const slotsBound = oldSlotsBound ?? await hasEntries(files, 'slots');
  const bindingInUse = roomsInUse || (bindingId === 0 && slotsBound);
  const khThere = await keys.khPresent();
  const bindingThere = await keys.bindingKeyPresent(bindingId, { legacyAuth });
  if ((!khThere && roomsInUse) || (!bindingThere && bindingInUse)) {
    throw new DeviceKeyError('DEVICE_KEY_MISSING', khThere ? 'binding key' : KH_ALIAS);
  }
  if (!khThere) await keys.makeKh();
  if (!bindingThere) await keys.makeBindingKey(bindingId, { legacyAuth, perUseAuth });
}

const BOOT_ID = /^([0-9a-f]{8})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{4})-([0-9a-f]{12})$/;

export function parseBootId(text) {
  const match = typeof text === 'string' ? BOOT_ID.exec(text.trim()) : null;
  if (!match) throw Object.assign(new Error('boot id unreadable'), { code: 'EIO' });
  const hex = match.slice(1).join('');
  return Uint8Array.from({ length: 16 }, (_, i) => parseInt(hex.slice(2 * i, 2 * i + 2), 16));
}

export function readBootId(read) {
  return async () => parseBootId(await read('/proc/sys/kernel/random/boot_id'));
}
