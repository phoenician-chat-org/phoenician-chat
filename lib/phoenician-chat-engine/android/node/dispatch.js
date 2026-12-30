// Secret bytes are zeroed here or by host.js on every path.

import { VAULT_FILE_MAX_BYTES } from '../../lib/phoenician-core/js/lib/vault.js';
import { MAX_BINDING_IDS, MAX_REKEY_PROFILES } from '../../desktop/host.js';

const PIN_CHANNELS = new Set(['profile:create', 'profile:unlock', 'profile:change-credentials', 'profile:new-identity', 'profile:rekey', 'profile:keep-wipe-pin']);
export const MAX_JSON_CHARS = 64 * 1024;
const IMAGE_JSON_SLACK = 1024;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const refuse = (error) => ({ ok: false, error });
const BOUND_CHANNELS = new Map([
  ['profile:unlock', 1], ['profile:new-identity', 1], ['profile:keep-wipe-pin', 1], ['profile:create', 2], ['profile:change-credentials', 3],
]);

export const SEALED_FILE_JSON_CHARS = imageJsonChars(VAULT_FILE_MAX_BYTES);

export function imageJsonChars(maxImageBytes) {
  if (!Number.isSafeInteger(maxImageBytes) || maxImageBytes <= 0) return MAX_JSON_CHARS;
  const needed = Math.ceil(maxImageBytes / 3) * 4 + IMAGE_JSON_SLACK;
  let chars = MAX_JSON_CHARS;
  while (chars < needed) chars *= 2;
  return chars;
}

function imageArg(arg) {
  if (arg === null || typeof arg !== 'object' || typeof arg.bytes !== 'string' || !BASE64_RE.test(arg.bytes)) return null;
  return {
    contactId: arg.contactId, bytes: new Uint8Array(Buffer.from(arg.bytes, 'base64')), ...(arg.expiring === undefined ? {} : { expiring: arg.expiring }),
  };
}

function sealedFileArg(arg) {
  if (arg === null || typeof arg !== 'object' || typeof arg.bytes !== 'string' || !BASE64_RE.test(arg.bytes)) return null;
  return { bytes: new Uint8Array(Buffer.from(arg.bytes, 'base64')) };
}

export function encodeEvent(event) {
  return JSON.stringify(event, (_key, value) => (value instanceof Uint8Array ? Buffer.from(value).toString('base64') : value));
}

export function splitSecrets(secret, count) {
  const fields = [];
  const refuseWiped = () => {
    for (const field of fields) field.fill(0);
    return null;
  };
  let at = 0;
  for (let i = 0; i < count - 1; i += 1) {
    if (at + 2 > secret.length) return refuseWiped();
    const n = (secret[at] << 8) | secret[at + 1];
    if (at + 2 + n > secret.length) return refuseWiped();
    fields.push(secret.slice(at + 2, at + 2 + n));
    at += 2 + n;
  }
  fields.push(secret.slice(at));
  return fields;
}

const present = (field) => (field.length > 0 ? field : undefined);

function bindingsOf(arg) {
  const ids = arg?.bindings;
  if (ids === undefined) return null;
  const valid = Array.isArray(ids) && ids.length > 0 && ids.length <= MAX_BINDING_IDS
    && ids.every((id) => Number.isInteger(id) && id >= 0 && id <= 255) && new Set(ids).size === ids.length;
  return valid ? ids : undefined;
}

export function splitBoundSecrets(secret, count, ids) {
  if (ids === null) {
    const fields = splitSecrets(secret, count);
    return fields && fields.map((field) => ({ pin: field, bound: null }));
  }
  const parts = splitSecrets(secret, count * ids.length);
  if (!parts) return null;
  const groups = Array.from({ length: count }, (_, i) => parts.slice(i * ids.length, (i + 1) * ids.length));
  if (groups.some((group) => group.some((field) => field.length === 0) && group.some((field) => field.length > 0))) {
    parts.forEach((field) => field.fill(0));
    return null;
  }
  const scanAt = Math.max(ids.indexOf(0), 0);
  return groups.map((group) => ({ pin: Uint8Array.from(group[scanAt]), bound: new Map(ids.map((id, j) => [id, group[j]])) }));
}

function wipeFields(fields) {
  for (const { pin, bound } of fields ?? []) {
    pin.fill(0);
    for (const value of bound?.values() ?? []) value.fill(0);
  }
}

function rekeyEntries(secret, count) {
  if (!Number.isInteger(count) || count < 0 || count > MAX_REKEY_PROFILES) return null;
  if (count === 0) return secret.length === 0 ? [] : null;
  const parts = splitSecrets(secret, 3 * count);
  return parts && Array.from({ length: count }, (_, i) => ({
    current: parts[3 * i], normal: parts[3 * i + 1], duress: present(parts[3 * i + 2]),
  }));
}

function labelNetworks(result, networkLabels, networkTerms) {
  if (!result?.ok || result.value === null || typeof result.value !== 'object') return result;
  const value = networkTerms.length > 0 && result.value.unlocked === false ? { ...result.value, networkTerms } : result.value;
  if (!Array.isArray(value.networks)) return { ...result, value };
  const labelOf = (id) => (Object.hasOwn(networkLabels, id) ? networkLabels[id] : String(id));
  return { ...result, value: { ...value, networks: value.networks.map((n) => ({ ...n, label: labelOf(n.id) })) } };
}

export function createDispatcher(host, { maxImageJsonChars = MAX_JSON_CHARS, networkLabels = {}, networkTerms = [] } = {}) {
  const jsonCap = (channel) => {
    if (channel === 'image:send') return maxImageJsonChars;
    if (channel === 'vault:open') return SEALED_FILE_JSON_CHARS;
    return MAX_JSON_CHARS;
  };
  const handle = createHandler(host, jsonCap);
  return async function dispatch(channel, json, secret) {
    const result = await handle(channel, json, secret);
    return channel === 'app:state' ? labelNetworks(result, networkLabels, networkTerms) : result;
  };
}

function createHandler(host, jsonCap) {
  return async function handle(channel, json, secret) {
    const wipe = () => secret?.fill(0);
    if (typeof channel !== 'string' || !host.channels.includes(channel)) {
      wipe();
      return refuse('unknown channel');
    }
    if (secret !== undefined && !(secret instanceof Uint8Array)) return refuse('invalid request');
    if (PIN_CHANNELS.has(channel) !== (secret !== undefined)) {
      wipe();
      return refuse('invalid request');
    }
    let arg;
    try {
      if (typeof json !== 'string' || json.length > jsonCap(channel)) throw new Error();
      arg = json === '' ? undefined : JSON.parse(json);
    } catch {
      wipe();
      return refuse('invalid request');
    }
    if (channel === 'image:send') {
      arg = imageArg(arg);
      if (!arg) return refuse('invalid request');
    } else if (channel === 'vault:open') {
      arg = sealedFileArg(arg);
      if (!arg) return refuse('invalid request');
    } else if (BOUND_CHANNELS.has(channel)) {
      const ids = bindingsOf(arg);
      const skip = channel === 'profile:keep-wipe-pin' && secret.length === 0;
      const fields = ids === undefined || skip ? null : splitBoundSecrets(secret, BOUND_CHANNELS.get(channel), ids);
      wipe();
      if (skip) {
        arg = { skip: true };
      } else if (!fields) {
        return refuse('invalid request');
      } else {
        const withBound = (field) => (field.bound ? { bound: field.bound } : {});
        const role = (field) => (field.pin.length > 0 ? field.pin : undefined);
        if (channel === 'profile:unlock') arg = { pin: fields[0].pin, half: arg?.half, ...withBound(fields[0]) };
        else if (channel === 'profile:new-identity' || channel === 'profile:keep-wipe-pin') arg = { pin: fields[0].pin, ...withBound(fields[0]) };
        else if (channel === 'profile:create') {
          wipeFields([{ pin: new Uint8Array(0), bound: fields[1].bound }]);
          arg = {
            pin: fields[0].pin, confirm: fields[1].pin, switches: arg?.switches, half: arg?.half, ...withBound(fields[0]),
          };
        } else {
          const [current, normal, duress] = fields;
          const bound = ids && Object.fromEntries([['current', current], ['normal', normal], ['duress', duress]]
            .filter(([, field]) => field.pin.length > 0).map(([name, field]) => [name, field.bound]));
          for (const field of [normal, duress]) if (field.pin.length === 0) wipeFields([field]);
          arg = {
            current: current.pin, normal: role(normal), duress: role(duress), duressMode: arg?.duressMode, ...(bound ? { bound } : {}),
          };
        }
      }
    } else if (channel === 'profile:rekey') {
      const entries = rekeyEntries(secret, arg?.profiles);
      wipe();
      if (!entries) return refuse('invalid request');
      arg = { entries, screenLock: arg?.screenLock };
    }
    try {
      return await host.handlers[channel](arg);
    } finally {
      if (arg && typeof arg === 'object') {
        for (const v of Object.values(arg)) if (v instanceof Uint8Array) v.fill(0);
        const maps = arg.bound instanceof Map ? [arg.bound] : Object.values(arg.bound ?? {});
        for (const map of maps) for (const v of map?.values?.() ?? []) v.fill(0);
        for (const entry of Array.isArray(arg.entries) ? arg.entries : []) {
          for (const v of Object.values(entry ?? {})) if (v instanceof Uint8Array) v.fill(0);
        }
      }
    }
  };
}
