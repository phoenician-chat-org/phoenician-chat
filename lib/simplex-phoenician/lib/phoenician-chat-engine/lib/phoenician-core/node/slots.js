import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';

const SLOT_ID_RE = /^[0-9a-f]{16}$/;
const FORMAT_CONTENTS = '1\n';

export function defaultDataDir() {
  const base = process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share');
  return path.join(base, 'phoenician');
}

function slotsDir(root) {
  return path.join(root, 'slots');
}

function slotPath(root, id) {
  if (!SLOT_ID_RE.test(id)) throw new Error(`invalid slot id: ${JSON.stringify(id)}`);
  return path.join(slotsDir(root), id);
}

function newSlotId() {
  return crypto.randomBytes(8).toString('hex');
}

async function atomicWriteFile(dir, targetPath, contents) {
  const tmpPath = path.join(dir, `.tmp-${crypto.randomBytes(8).toString('hex')}`);
  try {
    const fh = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await fh.chmod(0o600);
      await fh.writeFile(contents);
      await fh.sync();
    } finally {
      await fh.close();
    }
    await renameOver(tmpPath, targetPath);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }

  await fsyncDir(dir);
}

const WINDOWS_RENAME_HELD = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WINDOWS_RENAME_ATTEMPTS = 8;
const WINDOWS_RENAME_FIRST_WAIT_MS = 10;

async function renameOver(from, to) {
  for (let attempt = 1, wait = WINDOWS_RENAME_FIRST_WAIT_MS; ; attempt += 1, wait *= 2) {
    try {
      return await fs.rename(from, to);
    } catch (err) {
      const held = process.platform === 'win32' && WINDOWS_RENAME_HELD.has(err?.code);
      if (!held || attempt === WINDOWS_RENAME_ATTEMPTS) throw err;
      await new Promise((resume) => { setTimeout(resume, wait); });
    }
  }
}

async function fsyncDir(dir) {
  let dirHandle;
  try {
    dirHandle = await fs.open(dir, 'r');
    await dirHandle.sync();
  } catch {
    // ignored on purpose: best effort, and Windows cannot sync a directory (REFINEMENTS.md §13)
  } finally {
    await dirHandle?.close().catch(() => {});
  }
}

export async function ensureDataDir(root) {
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  await fs.mkdir(slotsDir(root), { recursive: true, mode: 0o700 });

  const formatPath = path.join(root, 'format');
  const exists = await fs.access(formatPath).then(() => true, () => false);
  if (!exists) await atomicWriteFile(root, formatPath, FORMAT_CONTENTS);
}

export async function readSlot(root, id) {
  const raw = await fs.readFile(slotPath(root, id), 'utf8');
  return JSON.parse(raw);
}

export async function listSlots(root) {
  await ensureDataDir(root);
  const names = (await fs.readdir(slotsDir(root))).filter((name) => SLOT_ID_RE.test(name));

  const slots = [];
  for (const id of names) {
    try {
      slots.push({ id, doc: await readSlot(root, id) });
    } catch {
      // skipped on purpose: the other profiles still open (REFINEMENTS.md §13)
    }
  }
  return slots;
}

export async function createSlot(root, doc) {
  await ensureDataDir(root);
  const id = newSlotId();
  const stored = { ...doc, v: 1, seq: 0 };
  await atomicWriteFile(slotsDir(root), slotPath(root, id), JSON.stringify(stored));
  return { id, doc: stored };
}

export async function writeSlot(root, id, doc) {
  const current = await readSlot(root, id).catch(() => null);
  if (!current) throw new Error(`slot ${id} does not exist`);
  if (doc.seq !== current.seq) {
    throw new Error(`slot ${id} was modified by another writer (expected seq ${doc.seq}, found ${current.seq})`);
  }

  const stored = { ...doc, seq: current.seq + 1 };
  await atomicWriteFile(slotsDir(root), slotPath(root, id), JSON.stringify(stored));
  return stored;
}

export async function deleteSlot(root, id) {
  await fs.unlink(slotPath(root, id));
}

const LOCK_ACQUIRE_TIMEOUT_MS = 10_000;
const LOCK_RETRY_INTERVAL_MS = 100;
const LOCK_STALE_SAME_HOST_MS = 30_000;
const LOCK_STALE_ANY_HOST_MS = 60 * 60 * 1000;

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === 'EPERM'; // the process runs as another user (REFINEMENTS.md §13)
  }
}

function wasTakenBeforeThisBoot(holder) {
  const bootedAt = Date.now() - os.uptime() * 1000;
  return holder.startedAt < bootedAt - LOCK_STALE_SAME_HOST_MS;
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function isLockStale(lockPath) {
  const holder = await fs.readFile(lockPath, 'utf8').then((raw) => JSON.parse(raw)).catch(() => null);
  if (!holder) {
    const modifiedAt = await fs.stat(lockPath).then((s) => s.mtimeMs).catch(() => null);
    return modifiedAt !== null && Date.now() - modifiedAt > LOCK_STALE_SAME_HOST_MS;
  }

  const age = Date.now() - holder.startedAt;
  if (holder.hostname === os.hostname()) {
    if (age <= LOCK_STALE_SAME_HOST_MS) return false;
    return wasTakenBeforeThisBoot(holder) || !isPidAlive(holder.pid);
  }
  return age > LOCK_STALE_ANY_HOST_MS;
}

export async function acquireLock(root, { timeoutMs = LOCK_ACQUIRE_TIMEOUT_MS } = {}) {
  await ensureDataDir(root);
  const lockPath = path.join(root, 'lock');
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    try {
      const fh = await fs.open(lockPath, 'wx', 0o600);
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, hostname: os.hostname(), startedAt: Date.now() }));
      } finally {
        await fh.close();
      }
      let released = false;
      return {
        release: async () => {
          if (released) return;
          released = true;
          await fs.unlink(lockPath).catch(() => {});
        },
      };
    } catch (err) {
      if (err.code !== 'EEXIST') throw err;

      if (await isLockStale(lockPath)) {
        await fs.unlink(lockPath).catch(() => {});
        continue;
      }

      if (Date.now() > deadline) {
        throw new Error('Another Phoenician instance is already using this profile.');
      }
      await sleep(LOCK_RETRY_INTERVAL_MS);
    }
  }
}
