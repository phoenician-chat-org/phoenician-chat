import crypto from 'node:crypto';
import { HARDWARE_BLOB_BYTES } from '../../src/session/session.js';

const ALIAS_BYTES = 24;
const HISTORY_PREFIX = 'history-';
const RING_PREFIX = 'ringkey-';
export const PIN_ALIAS = 'pin-binding';
export const DECOY_ALIAS = 'decoy-unwrap';
const NO_KEY = new Uint8Array(0);

export function createFakeHardware() {
  const keys = new Map();
  const ops = [];
  const ringOps = [];
  const tally = {
    unwrap: 0, wrap: 0, generate: 0, delete: 0,
  };
  const ringTally = {
    wrap: 0, unwrap: 0, generate: 0, delete: 0,
  };

  const generate = (alias) => {
    if (alias.startsWith(RING_PREFIX)) ringTally.generate += 1;
    else tally.generate += 1;
    const key = crypto.randomBytes(32);
    keys.set(alias, key);
    return key;
  };
  const decoy = () => keys.get(DECOY_ALIAS) ?? generate(DECOY_ALIAS);

  const aliasOf = (blob) => Buffer.from(blob).subarray(0, ALIAS_BYTES).toString('ascii');
  const wrapUnder = (prefix, dataKey) => {
    const alias = `${prefix}${crypto.randomBytes(8).toString('hex')}`;
    const key = generate(alias);
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const body = Buffer.concat([cipher.update(dataKey), cipher.final(), cipher.getAuthTag()]);
    const blob = new Uint8Array(Buffer.concat([Buffer.from(alias, 'ascii'), iv, body]));
    if (blob.length !== HARDWARE_BLOB_BYTES) throw new Error('fake hardware: bad blob size');
    return blob;
  };
  const unwrapUnder = (prefix, blob) => {
    const buf = Buffer.from(blob);
    const alias = buf.subarray(0, ALIAS_BYTES).toString('ascii');
    const key = (alias.startsWith(prefix) ? keys.get(alias) : undefined) ?? decoy();
    try {
      return cipherOpen(key, buf.subarray(ALIAS_BYTES, ALIAS_BYTES + 12), buf.subarray(ALIAS_BYTES + 12));
    } catch {
      return NO_KEY;
    }
  };

  const cipherOpen = (key, iv, body) => {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(body.subarray(32));
    return new Uint8Array(Buffer.concat([decipher.update(body.subarray(0, 32)), decipher.final()]));
  };

  return {
    keys,
    ops,
    ringOps,
    counts: () => ({ ...tally }),
    ringCounts: () => ({ ...ringTally }),
    historyAliases: () => [...keys.keys()].filter((alias) => alias.startsWith(HISTORY_PREFIX)),
    ringAliases: () => [...keys.keys()].filter((alias) => alias.startsWith(RING_PREFIX)),
    ring: {
      wrap(dataKey) {
        ringOps.push('ringWrap');
        ringTally.wrap += 1;
        return wrapUnder(RING_PREFIX, dataKey);
      },
      unwrap(blob) {
        ringOps.push('ringUnwrap');
        ringTally.unwrap += 1;
        return unwrapUnder(RING_PREFIX, blob);
      },
      commit(blob) {
        ringOps.push('ringCommit');
        const kept = aliasOf(blob);
        if (!kept.startsWith(RING_PREFIX)) return;
        for (const alias of [...keys.keys()]) {
          if (alias.startsWith(RING_PREFIX) && alias !== kept && keys.delete(alias)) ringTally.delete += 1;
        }
      },
    },
    prepare() {
      if (!keys.has(PIN_ALIAS)) generate(PIN_ALIAS);
      decoy();
    },
    wrap(dataKey) {
      ops.push('wrap');
      tally.wrap += 1;
      const alias = `${HISTORY_PREFIX}${crypto.randomBytes(8).toString('hex')}`;
      const key = generate(alias);
      const iv = crypto.randomBytes(12);
      const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([cipher.update(dataKey), cipher.final(), cipher.getAuthTag()]);
      const blob = new Uint8Array(Buffer.concat([Buffer.from(alias, 'ascii'), iv, body]));
      if (blob.length !== HARDWARE_BLOB_BYTES) throw new Error('fake hardware: bad blob size');
      return blob;
    },
    unwrap(blob) {
      ops.push('unwrap');
      tally.unwrap += 1;
      const buf = Buffer.from(blob);
      const alias = buf.subarray(0, ALIAS_BYTES).toString('ascii');
      const key = (alias.startsWith(HISTORY_PREFIX) ? keys.get(alias) : undefined) ?? decoy();
      try {
        return cipherOpen(key, buf.subarray(ALIAS_BYTES, ALIAS_BYTES + 12), buf.subarray(ALIAS_BYTES + 12));
      } catch {
        return NO_KEY;
      }
    },
    commit(newBlob, previousBlob = null) {
      ops.push('commit');
      if (previousBlob === null) return;
      const aliasOf = (blob) => Buffer.from(blob).subarray(0, ALIAS_BYTES).toString('ascii');
      const previous = aliasOf(previousBlob);
      if (previous.startsWith(HISTORY_PREFIX) && previous !== aliasOf(newBlob) && keys.delete(previous)) tally.delete += 1;
    },
  };
}
