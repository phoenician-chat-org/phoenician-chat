import fs from 'node:fs/promises';
import path from 'node:path';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { createRing, tendRing, isRing } from '../../lib/phoenician-core/js/lib/ring.js';
import { KEY_STORE_NO_ANSWER, unwrapDataKey } from './envelope.js';

export const RING_FILE = 'ring.json';
export const RING_LOCK_FILE = 'ring.lock';
export const RING_LOCK_WAIT_MS = 2000;
const RING_LOCK_STALE_MS = 30_000;
const DATA_KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;

const tendsInProcess = new Map();

const ringPath = (dataDir) => path.join(dataDir, RING_FILE);

const isSealedFile = (value) => value?.v === 1 && value.hw === 1
  && typeof value.blob === 'string' && typeof value.iv === 'string' && typeof value.ciphertext === 'string';

function openSealed(keyStore, file) {
  const dataKey = unwrapDataKey(keyStore, new Uint8Array(Buffer.from(file.blob, 'base64')));
  if (!dataKey) return null;
  try {
    const body = Buffer.from(file.ciphertext, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', dataKey, Buffer.from(file.iv, 'base64'));
    decipher.setAuthTag(body.subarray(body.length - TAG_BYTES));
    return JSON.parse(Buffer.concat([decipher.update(body.subarray(0, body.length - TAG_BYTES)), decipher.final()]).toString('utf8'));
  } catch {
    return null;
  } finally {
    dataKey.fill(0);
  }
}

function sealRing(keyStore, ring) {
  const dataKey = randomBytes(DATA_KEY_BYTES);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', dataKey, iv);
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(ring), 'utf8'), cipher.final(), cipher.getAuthTag()]);
  const blob = keyStore.wrap(Uint8Array.from(dataKey));
  dataKey.fill(0);
  if (!(blob instanceof Uint8Array)) throw new Error('hardware key store refused');
  return {
    blob,
    text: JSON.stringify({
      v: 1, hw: 1, blob: Buffer.from(blob).toString('base64'), iv: iv.toString('base64'), ciphertext: ciphertext.toString('base64'),
    }),
  };
}

async function readRingFile(dataDir, keyStore) {
  try {
    const value = JSON.parse(await fs.readFile(ringPath(dataDir), 'utf8'));
    const ring = keyStore ? (isSealedFile(value) ? openSealed(keyStore, value) : null) : value;
    return { answered: true, onDisk: isRing(ring) ? ring : null };
  } catch (err) {
    return { answered: err?.code !== KEY_STORE_NO_ANSWER, onDisk: null };
  }
}

async function writeRingFile(dataDir, ring, keyStore) {
  const tmpPath = path.join(dataDir, `.ring-${randomBytes(8).toString('hex')}`);
  const sealed = keyStore ? sealRing(keyStore, ring) : null;
  try {
    const fh = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await fh.writeFile(sealed ? sealed.text : JSON.stringify(ring));
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, ringPath(dataDir));
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
  if (sealed) keyStore.commit(sealed.blob);
}

async function isStale(lockPath) {
  const modifiedAt = await fs.stat(lockPath).then((s) => s.mtimeMs).catch(() => null);
  return modifiedAt !== null && Date.now() - modifiedAt > RING_LOCK_STALE_MS;
}

const nextTurn = () => new Promise((resolve) => { setImmediate(resolve); });

async function takeRingLock(dataDir, waitMs) {
  const lockPath = path.join(dataDir, RING_LOCK_FILE);
  const deadline = performance.now() + waitMs;
  for (;;) {
    try {
      await (await fs.open(lockPath, 'wx', 0o600)).close();
      return () => fs.unlink(lockPath).catch(() => {});
    } catch (err) {
      if (err.code !== 'EEXIST') return null;
      if (await isStale(lockPath)) {
        await fs.unlink(lockPath).catch(() => {});
        continue;
      }
      if (performance.now() > deadline) return null;
      await nextTurn();
    }
  }
}

function inProcessTurn(dataDir, fn) {
  const key = path.resolve(dataDir);
  const result = (tendsInProcess.get(key) ?? Promise.resolve()).then(fn);
  const settled = result.catch(() => {});
  tendsInProcess.set(key, settled);
  settled.then(() => {
    if (tendsInProcess.get(key) === settled) tendsInProcess.delete(key);
  });
  return result;
}

export function ringTended(dataDir) {
  return tendsInProcess.get(path.resolve(dataDir)) ?? Promise.resolve();
}

export async function openRing(dataDir, hardware = null, {
  lockWaitMs = RING_LOCK_WAIT_MS, monotonic = () => performance.now(),
} = {}) {
  const keyStore = hardware?.ring ?? null;
  let { answered, onDisk: ring } = await readRingFile(dataDir, keyStore);
  ring ??= createRing();
  let markedAt = monotonic();
  let knownSeen = ring.seen;
  let closed = false;
  const remark = (seen) => {
    markedAt = monotonic();
    knownSeen = seen;
  };
  return {
    get: () => ring,
    get answered() { return answered; },
    tend: (now = Date.now()) => inProcessTurn(dataDir, async () => {
      if (closed) return false;
      const release = await takeRingLock(dataDir, lockWaitMs);
      if (!release) return false;
      try {
        const read = await readRingFile(dataDir, keyStore);
        if (!read.answered) return false;
        const { onDisk } = read;
        const base = onDisk ?? ring;
        if (base.seen !== knownSeen) remark(base.seen);
        const elapsedSeconds = Math.max(0, Math.floor((monotonic() - markedAt) / 1000));
        const { ring: next, changed } = tendRing(base, Math.floor(now / 1000), { elapsedSeconds });
        const writes = changed || !onDisk;
        if (writes) {
          await writeRingFile(dataDir, next, keyStore);
          remark(next.seen);
        }
        ring = next;
        answered = true;
        return writes;
      } finally {
        await release();
      }
    }),
    reset: () => inProcessTurn(dataDir, async () => {
      if (closed) throw new Error('ring: closed');
      const release = await takeRingLock(dataDir, lockWaitMs);
      if (!release) throw new Error('ring: the ring is busy; try again');
      try {
        const next = createRing();
        await writeRingFile(dataDir, next, keyStore);
        ring = next;
        answered = true;
        remark(next.seen);
        return next;
      } finally {
        await release();
      }
    }),
    close() {
      closed = true;
    },
  };
}
