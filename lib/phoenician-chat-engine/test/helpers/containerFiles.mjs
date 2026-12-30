import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { CONTAINER_DIR } from '../../src/session/container.js';
import { tempDir, toxLikeDriver } from '../helpers.mjs';
import { openProfiles } from '../fast-kdf.mjs';
import {
  CONTAINER_BLOCK_BYTES, CONTAINER_SIZES, CONTAINER_SPARE_BLOCKS, openBlock, openContainerRecord,
} from '../../lib/phoenician-core/js/lib/container.js';
import { deriveUnlockVaultKey } from '../../lib/phoenician-core/js/core/security.js';
import { decryptVault } from '../../lib/phoenician-core/js/lib/crypto.js';
import { readSlot } from '../../lib/phoenician-core/node/slots.js';

export const NORMAL = 'correct horse 1';
export const FIXED_NOW = Date.UTC(2027, 0, 1, 12, 5);
export const DURESS = 'duress horse 2';
export const TEST_BLOCKS = 320;
export const TEST_FILE_BYTES = (TEST_BLOCKS + CONTAINER_SPARE_BLOCKS) * CONTAINER_BLOCK_BYTES;

export class Stopped extends Error {}

function seededChoice(seed) {
  let state = seed >>> 0;
  return (choices) => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) % choices;
  };
}

export function watchContainerFiles(t, dataDir, { stopAt = null, seed = 1 } = {}) {
  const root = path.resolve(dataDir, CONTAINER_DIR);
  const names = new Map();
  const events = [];
  const unsynced = [];
  const choose = seededChoice(seed);
  let stopped = false;
  const real = Object.fromEntries(['openSync', 'writeSync', 'fdatasyncSync', 'fsyncSync', 'renameSync', 'closeSync'].map((name) => [name, fs[name]]));
  const nameOf = (file) => path.relative(path.resolve(dataDir), path.resolve(String(file))).split(path.sep).join('/');
  const watched = (file) => path.resolve(String(file)).startsWith(root);

  function loseUnsyncedWork() {
    for (const pending of unsynced.reverse()) {
      const fate = choose(3);
      if (fate === 0) continue;
      if (pending.rename) {
        if (pending.before === null) fs.rmSync(pending.to, { force: true });
        else fs.writeFileSync(pending.to, pending.before);
        continue;
      }
      const kept = fate === 1 ? 0 : Math.floor(pending.before.length / 2);
      const fd = real.openSync(pending.file, 'r+');
      real.writeSync(fd, pending.before, kept, pending.before.length - kept, pending.position + kept);
      real.closeSync(fd);
    }
    unsynced.length = 0;
  }

  function record(event) {
    if (stopped) throw new Stopped('stopped');
    if (events.length === stopAt) {
      stopped = true;
      loseUnsyncedWork();
      throw new Stopped('stopped');
    }
    events.push(event);
  }

  const settle = (file) => {
    for (let i = unsynced.length - 1; i >= 0; i -= 1) {
      const pending = unsynced[i];
      if (pending.rename ? path.dirname(pending.to) === file : pending.file === file) unsynced.splice(i, 1);
    }
  };

  const writeOnly = new Set();
  fs.openSync = function openSync(file, flags, ...rest) {
    if (stopped && watched(file)) throw new Stopped('stopped');
    const fd = real.openSync.call(this, file, flags, ...rest);
    if (watched(file)) names.set(fd, path.resolve(String(file)));
    if (flags === 'w') writeOnly.add(fd);
    return fd;
  };
  fs.writeSync = function writeSync(fd, buffer, offset, length, position) {
    const file = names.get(fd);
    if (file === undefined) return real.writeSync.call(this, fd, buffer, offset, length, position);
    record({ op: 'write', file: nameOf(file), position, length });
    const before = Buffer.alloc(length);
    const had = writeOnly.has(fd) ? 0 : fs.readSync(fd, before, 0, length, position);
    if (!writeOnly.has(fd)) unsynced.push({ file, position, before: before.subarray(0, had) });
    return real.writeSync.call(this, fd, buffer, offset, length, position);
  };
  fs.fdatasyncSync = function fdatasyncSync(fd) {
    const file = names.get(fd);
    if (file === undefined) return real.fdatasyncSync.call(this, fd);
    record({ op: 'datasync', file: nameOf(file) });
    settle(file);
    return real.fdatasyncSync.call(this, fd);
  };
  fs.fsyncSync = function fsyncSync(fd) {
    const file = names.get(fd);
    if (file === undefined) return real.fsyncSync.call(this, fd);
    record({ op: 'sync', file: nameOf(file) });
    settle(file);
    return real.fsyncSync.call(this, fd);
  };
  fs.renameSync = function renameSync(from, to) {
    if (!watched(to)) return real.renameSync.call(this, from, to);
    record({ op: 'rename', from: nameOf(from), to: nameOf(to) });
    const before = fs.existsSync(to) ? fs.readFileSync(to) : null;
    unsynced.push({ rename: true, to: path.resolve(String(to)), before });
    return real.renameSync.call(this, from, to);
  };
  fs.closeSync = function closeSync(fd) {
    names.delete(fd);
    writeOnly.delete(fd);
    return real.closeSync.call(this, fd);
  };

  const inDataDir = (file) => path.resolve(String(file)).startsWith(path.resolve(dataDir) + path.sep);
  const whereOf = (file) => (watched(file) ? { file: nameOf(file) } : { dir: path.dirname(nameOf(file)) });
  function noted(owner, name, op, isWrite = () => true) {
    const original = owner[name];
    owner[name] = function recorded(file, ...rest) {
      if (inDataDir(file) && isWrite(...rest) && !(stopped && !watched(file))) record({ op, ...whereOf(file) });
      return original.call(this, file, ...rest);
    };
    return () => { owner[name] = original; };
  }
  const opensForWriting = (flags = 'r') => flags !== 'r';
  const undo = [
    noted(fs, 'rmSync', 'rm'), noted(fs, 'unlinkSync', 'rm'), noted(fs, 'mkdirSync', 'mkdir'), noted(fs, 'writeFileSync', 'writeFile'),
    noted(fs.promises, 'rm', 'rm'), noted(fs.promises, 'unlink', 'rm'), noted(fs.promises, 'mkdir', 'mkdir'),
    noted(fs.promises, 'writeFile', 'writeFile'), noted(fs.promises, 'open', 'open', opensForWriting),
    noted(fs.promises, 'truncate', 'truncate'),
  ];
  const realPromisedRename = fs.promises.rename;
  fs.promises.rename = function rename(from, to) {
    if (inDataDir(to) && !stopped) record({ op: 'rename', ...whereOf(to) });
    return realPromisedRename.call(this, from, to);
  };

  let restored = false;
  const restore = () => {
    if (restored) return;
    restored = true;
    Object.assign(fs, real);
    for (const put of undo.reverse()) put();
    fs.promises.rename = realPromisedRename;
  };
  t.after(restore);
  return { events, restore, get stopped() { return stopped; } };
}

export async function treeOf(dataDir) {
  const tree = {};
  for (const entry of await fs.promises.readdir(dataDir, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    tree[path.relative(dataDir, file).split(path.sep).join('/')] = (await fs.promises.stat(file)).size;
  }
  return tree;
}

export async function contentOf(dataDir) {
  const content = {};
  for (const file of Object.keys(await treeOf(dataDir))) {
    content[file] = createHash('sha256').update(await fs.promises.readFile(path.join(dataDir, file))).digest('hex');
  }
  return content;
}

export function changedBetween(before, after) {
  const files = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
  return files.flatMap((file) => {
    if (before[file] === after[file]) return [];
    if (before[file] === undefined) return [`${file}: added`];
    return [`${file}: ${after[file] === undefined ? 'removed' : 'changed'}`];
  });
}

export const openTestProfiles =(dataDir, options = {}) => openProfiles(dataDir, {
  drivers: [toxLikeDriver()], containerBlocks: TEST_BLOCKS, now: () => FIXED_NOW, ...options,
});

export async function makeContainerProfile(t, { files = [], options = {} } = {}) {
  const dataDir = await tempDir(t);
  const profiles = await openTestProfiles(dataDir, options);
  const session = await profiles.create({
    normalPin: NORMAL, duressPin: DURESS, name: 'Papers', containerBytes: CONTAINER_SIZES[0],
  });
  const ids = [];
  for (const file of files) ids.push(await addBytes(session, file));
  await lockAndSettle(session);
  await profiles.close();
  return { dataDir, slotId: session.slotId, ids };
}

export async function copyProfile(t, profile) {
  const dataDir = await tempDir(t);
  await fs.promises.cp(profile.dataDir, dataDir, { recursive: true });
  return { ...profile, dataDir };
}

export function patterned(length, salt = 0) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i += 1) bytes[i] = (i * 31 + salt * 17 + (i >>> 8)) & 0xff;
  return bytes;
}

export const readerOf = (bytes) => async (position, length) => bytes.subarray(position, position + length);

export const addBytes = (session, { bytes, mime = 'application/pdf', title = 'a file' }) => session.container.add({
  mime, title, size: bytes.length, read: readerOf(bytes),
});

const opened = new WeakMap();

export async function unlocked(t, profile, pin) {
  if (!opened.has(t)) opened.set(t, new Map());
  const held = opened.get(t);
  if (!held.has(profile.dataDir)) {
    const profiles = await openTestProfiles(profile.dataDir);
    t.after(() => profiles.close());
    held.set(profile.dataDir, profiles);
  }
  const profiles = held.get(profile.dataDir);
  const { outcome, session } = await profiles.unlock(pin);
  return { outcome, session, profiles };
}

export async function containerRootOf(profile) {
  const doc = await readSlot(profile.dataDir, profile.slotId);
  const { vaultKey } = await deriveUnlockVaultKey(NORMAL, doc.security);
  return openContainerRecord(await decryptVault(vaultKey, doc.container)).root;
}

export async function blocksOpeningUnder(profile, root) {
  const file = await fs.promises.readFile(path.join(profile.dataDir, CONTAINER_DIR, profile.slotId));
  let opening = 0;
  for (let position = 0; position * CONTAINER_BLOCK_BYTES < file.length; position += 1) {
    const block = new Uint8Array(file.subarray(position * CONTAINER_BLOCK_BYTES, (position + 1) * CONTAINER_BLOCK_BYTES));
    for (const index of [position, position - CONTAINER_SPARE_BLOCKS]) {
      if (index >= 0 && index < TEST_BLOCKS && await openBlock(root, index, block)) opening += 1;
    }
  }
  return opening;
}

export async function lockAndSettle(session) {
  session.lock();
  await session.container?.list();
}

export function stopPoints(events, slotId) {
  const container = `${CONTAINER_DIR}/${slotId}`;
  const blockWrites = events.flatMap((event, i) => (event.op === 'write' && event.file === container ? [i] : []));
  const first = (matches) => events.findIndex(matches);
  return {
    'inside the first interval': blockWrites[100],
    'at the first data sync': first((event) => event.op === 'datasync'),
    'at the first cursor write': first((event) => event.op === 'write' && event.file.endsWith('.cursor.tmp')),
    'at the first cursor rename': first((event) => event.op === 'rename'),
    'at the first directory sync': first((event) => event.op === 'sync' && event.file === CONTAINER_DIR),
    'inside the second interval': blockWrites[CONTAINER_SPARE_BLOCKS + 20],
    'at the last cursor rename': events.findLastIndex((event) => event.op === 'rename'),
    'inside the closing writes': blockWrites[TEST_BLOCKS + 100],
    'at the last data sync': events.length - 1,
  };
}

export async function observeUnlock(t, profile, pin, { stopAt = null, seed = 1, ...options } = {}) {
  const profiles = await openTestProfiles(profile.dataDir, options);
  const watch = watchContainerFiles(t, profile.dataDir, { stopAt, seed });
  try {
    const { outcome, session } = await profiles.unlock(pin);
    const events = [...watch.events];
    watch.restore();
    const listed = session.container ? await session.container.list() : null;
    const state = session.containerState;
    await lockAndSettle(session);
    return {
      outcome, events, listed, state,
    };
  } catch (error) {
    if (!(error instanceof Stopped)) throw error;
    return { outcome: 'stopped', events: [...watch.events] };
  } finally {
    watch.restore();
    await profiles.close();
  }
}

export const discard = (...profiles) => Promise.all(profiles.map((profile) => fs.promises.rm(profile.dataDir, {
  recursive: true, force: true, maxRetries: 10, retryDelay: 50,
})));
