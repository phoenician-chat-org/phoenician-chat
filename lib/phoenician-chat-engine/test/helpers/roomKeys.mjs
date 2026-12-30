import { createCipheriv, createDecipheriv, createHash, createHmac } from 'node:crypto';
import {
  ENVELOPE_BYTES, KEY_OPS, KEY_STATUS, KH_ALIAS, androidRoomKeys, envelopeAliasName,
} from '../../src/session/deviceKeys.js';
import { FakeIoError } from './roomFakeFs.mjs';

function seededBytes(seed) {
  let n = 0;
  return (length) => {
    const out = new Uint8Array(length);
    for (let at = 0; at < length; at += 32) {
      out.set(createHash('sha256').update(`${seed}:${n++}`).digest().subarray(0, Math.min(32, length - at)), at);
    }
    return out;
  };
}

const STATUS = KEY_STATUS;
const answer = (status, value = new Uint8Array(0)) => new Uint8Array([status, ...value]);
const asciiText = (bytes) => String.fromCharCode(...bytes);
const DEADLINE_LABEL = new TextEncoder().encode('v1 deadline');
const STEP_OF = Object.freeze({
  [KEY_OPS.khHmac]: 'hmac', [KEY_OPS.khPresent]: 'present', [KEY_OPS.khMake]: 'generate',
  [KEY_OPS.wrap]: 'wrap', [KEY_OPS.unwrap]: 'unwrap', [KEY_OPS.deleteHistory]: 'delete',
  [KEY_OPS.bindPresent]: 'present', [KEY_OPS.bindMake]: 'generate', [KEY_OPS.bindDelete]: 'delete',
  [KEY_OPS.deadlineKey]: 'hmac', [KEY_OPS.deadlineMake]: 'generate', [KEY_OPS.deadlineDelete]: 'delete',
  [KEY_OPS.deadlineList]: 'list', [KEY_OPS.deleteEvery]: 'delete-every', [KEY_OPS.deleteRing]: 'delete',
});
const RING_PREFIX = 'ringkey-';

export function bindingAliasOf(id, legacyAuth) {
  if (id === 0) return legacyAuth ? 'pin-binding-auth' : 'pin-binding';
  return `bind-${id}`;
}

export function fakeKeystoreBridge(disk, {
  seed = 'keys', kh: givenKh, aliases: givenAliases = null, device: givenDevice = null, force = null, shared = null,
} = {}) {
  const random = seededBytes(seed);
  const aliases = new Map(givenAliases ?? []);
  const device = new Map(givenDevice ?? [[KH_ALIAS, { key: givenKh ?? random(32) }]]);
  if (givenKh === null) device.delete(KH_ALIAS);
  const decoy = random(32);
  const calls = [];
  const hmac = (key, data) => new Uint8Array(createHmac('sha256', key).update(data).digest());

  function run(op, input) {
    if (op === KEY_OPS.khHmac || op === KEY_OPS.deadlineKey) {
      const name = op === KEY_OPS.khHmac ? KH_ALIAS : asciiText(input);
      const entry = device.get(name);
      if (!entry) return answer(STATUS.absent);
      if (entry.invalid) return answer(STATUS.invalidated);
      return answer(STATUS.ok, hmac(entry.key, op === KEY_OPS.khHmac ? input : DEADLINE_LABEL));
    }
    if (op === KEY_OPS.khPresent) return answer(STATUS.ok, [device.has(KH_ALIAS) ? 1 : 0]);
    if (op === KEY_OPS.khMake) {
      if (!device.has(KH_ALIAS)) device.set(KH_ALIAS, { key: random(32) });
      return answer(STATUS.ok);
    }
    if (op === KEY_OPS.wrap) {
      const name = asciiText(input.subarray(0, 24));
      const key = random(32);
      aliases.set(name, key);
      const iv = random(12);
      const cipher = createCipheriv('aes-256-gcm', key, iv);
      const sealed = [...cipher.update(input.subarray(24)), ...cipher.final(), ...cipher.getAuthTag()];
      return answer(STATUS.ok, [...input.subarray(0, 24), ...iv, ...sealed]);
    }
    if (op === KEY_OPS.unwrap) {
      const name = envelopeAliasName(input);
      const key = (name && aliases.get(name)) ?? decoy;
      const env = input.length === ENVELOPE_BYTES ? input : new Uint8Array(ENVELOPE_BYTES);
      try {
        const decipher = createDecipheriv('aes-256-gcm', key, env.subarray(24, 36));
        decipher.setAuthTag(env.subarray(68, 84));
        return answer(STATUS.ok, [...decipher.update(env.subarray(36, 68)), ...decipher.final()]);
      } catch {
        return answer(STATUS.ok);
      }
    }
    if (op === KEY_OPS.deleteHistory) {
      const name = input.length ? asciiText(input) : 'decoy-delete';
      aliases.delete(name);
      shared?.delete(name);
      return answer(STATUS.ok);
    }
    if (op === KEY_OPS.deleteRing) {
      for (const name of [...(shared?.keys() ?? [])]) if (name.startsWith(RING_PREFIX)) shared.delete(name);
      return answer(STATUS.ok);
    }
    if (op === KEY_OPS.bindPresent || op === KEY_OPS.bindMake || op === KEY_OPS.bindDelete) {
      const name = bindingAliasOf(input[0], input[1] === 1);
      if (op === KEY_OPS.bindPresent) return answer(STATUS.ok, [device.has(name) ? 1 : 0]);
      if (op === KEY_OPS.bindMake) {
        if (!device.has(name)) device.set(name, { key: random(32), perUseAuth: input[2] === 1 });
      }
      else device.delete(name);
      return answer(STATUS.ok);
    }
    if (op === KEY_OPS.deadlineMake) {
      const name = asciiText(input);
      if (device.has(name)) return answer(STATUS.ok, [0]);
      device.set(name, { key: random(32) });
      return answer(STATUS.ok, [1]);
    }
    if (op === KEY_OPS.deadlineDelete) {
      device.delete(asciiText(input));
      return answer(STATUS.ok);
    }
    if (op === KEY_OPS.deadlineList) {
      const names = [...device.keys()].filter((name) => name.startsWith('rk-')).sort();
      return answer(STATUS.ok, new TextEncoder().encode(names.join('\n')));
    }
    if (op === KEY_OPS.deleteEvery) {
      aliases.clear();
      device.clear();
      shared?.clear();
      return answer(STATUS.ok);
    }
    return answer(STATUS.failed);
  }

  function bindPin(id, legacyAuth, pin) {
    const name = bindingAliasOf(id, legacyAuth);
    calls.push(['bind', name]);
    const entry = device.get(name);
    if (!entry) return { status: STATUS.absent };
    if (entry.invalid) return { status: STATUS.invalidated };
    return { status: STATUS.ok, bound: hmac(entry.key, pin) };
  }

  const bridge = {
    aliases,
    device,
    shared,
    decoy,
    calls,
    force,
    bindPin,
    invalidate: (name) => { device.get(name).invalid = true; },
    cloneFor: (other, cloneSeed = `${seed}+`) => fakeKeystoreBridge(other, {
      seed: cloneSeed, aliases, device: [...device].map(([k, v]) => [k, { ...v }]), force: bridge.force, shared: shared && new Map(shared),
    }),
    async hwKey(op, input) {
      calls.push([op]);
      try {
        disk?.step(`keys:${STEP_OF[op] ?? op}`, op);
      } catch (err) {
        if (err instanceof FakeIoError) return answer(STATUS.failed);
        throw err;
      }
      const forced = typeof bridge.force === 'function' ? bridge.force(op, input) : undefined;
      if (forced !== undefined) return answer(forced);
      return run(op, input);
    },
  };
  return bridge;
}

export function fakeAndroidKeys(disk, { seed = 'keys', kh = undefined, aliases = null, bridge = null, layer = androidRoomKeys } = {}) {
  const keystore = bridge ?? fakeKeystoreBridge(disk, { seed, kh, aliases });
  return {
    ...layer(keystore),
    aliases: keystore.aliases,
    keystore,
    cloneFor: (other, cloneSeed = `${seed}+`) => fakeAndroidKeys(other, { seed: cloneSeed, bridge: keystore.cloneFor(other, cloneSeed), layer }),
  };
}

export function recordingFiles(files, log) {
  const push = (entry) => { const sink = typeof log === 'function' ? log() : log; if (sink) sink.push(entry); };
  const pathOf = (h) => h?.path ?? h?.recordedPath ?? String(h);
  const wrapped = {};
  for (const [name, fn] of Object.entries(files)) {
    wrapped[name] = async (...args) => {
      if (name === 'read' || name === 'write') push([name, pathOf(args[0]), args[1], name === 'read' ? args[2] : args[2].length]);
      else if (name === 'sync' || name === 'close') push([name, pathOf(args[0])]);
      else push([name, ...args.filter((a) => typeof a === 'string')]);
      const out = await fn(...args);
      if ((name === 'openFile' || name === 'createFile') && out && typeof out === 'object' && !('path' in out)) out.recordedPath = args[0];
      return out;
    };
  }
  return wrapped;
}

export function recordingKeys(keys, log) {
  const push = (entry) => { const sink = typeof log === 'function' ? log() : log; if (sink) sink.push(entry); };
  const wrapped = { platform: keys.platform };
  for (const [name, fn] of Object.entries(keys)) {
    if (typeof fn !== 'function') continue;
    wrapped[name] = async (...args) => {
      push(['keys', name]);
      return fn(...args);
    };
  }
  return wrapped;
}
