import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { readSlot, writeSlot, listSlots } from '../../lib/phoenician-core/node/slots.js';

export const PIN_BINDING_FILE = 'pin-binding.json';
export const REKEY_JOURNAL_FILE = 'rekey-journal.json';

const bindingPath = (dataDir) => path.join(dataDir, PIN_BINDING_FILE);
const journalPath = (dataDir) => path.join(dataDir, REKEY_JOURNAL_FILE);

async function syncDirectory(dataDir) {
  let handle;
  try {
    handle = await fs.open(dataDir, 'r');
    await handle.sync();
  } catch {
    return;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function removeJournal(dataDir) {
  await fs.unlink(journalPath(dataDir));
  await syncDirectory(dataDir);
}

async function writeWhole(dataDir, target, text) {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dataDir, `.tmp-rekey-${crypto.randomBytes(8).toString('hex')}`);
  try {
    const fh = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await fh.writeFile(text, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, target);
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
  await syncDirectory(dataDir);
}

export async function readScreenLockAtUnlock(dataDir) {
  try {
    return JSON.parse(await fs.readFile(bindingPath(dataDir), 'utf8'))?.screenLock === true;
  } catch {
    return false;
  }
}

export function pinBindingText(screenLock) {
  if (typeof screenLock !== 'boolean') throw new TypeError('screenLock is a boolean');
  return `{"v":1,"screenLock":${screenLock ? ' true' : 'false'}}\n`;
}

export async function writeScreenLockAtUnlock(dataDir, screenLock) {
  await writeWhole(dataDir, bindingPath(dataDir), pinBindingText(screenLock));
}

const SLOT_ID_SHAPE = /^[0-9a-f]{16}$/;

const profilesUnreadable = () => Object.assign(new Error('rekey: a profile file is unreadable'), { code: 'PROFILES_UNREADABLE' });

export async function readableProfileIds(dataDir) {
  let names;
  let readable;
  try {
    names = (await fs.readdir(path.join(dataDir, 'slots'))).filter((name) => SLOT_ID_SHAPE.test(name)).sort();
    readable = (await listSlots(dataDir)).map((slot) => slot.id).sort();
  } catch {
    throw profilesUnreadable();
  }
  if (names.length !== readable.length || names.some((name, i) => name !== readable[i])) throw profilesUnreadable();
  return names;
}

export async function beginRekey(dataDir, ids) {
  const slots = await listSlots(dataDir);
  const listed = new Set(slots.map((slot) => slot.id));
  if (ids.some((id) => !listed.has(id))) throw new Error('rekey: a profile changed under the check');
  const journal = {
    v: 1,
    screenLock: await readScreenLockAtUnlock(dataDir),
    slots: Object.fromEntries(slots.map((slot) => [slot.id, slot.doc])),
  };
  await writeWhole(dataDir, journalPath(dataDir), JSON.stringify(journal));
}

// The caller deletes old Keystore keys after this: the unlink must be on disk first (docs/DESIGN.md).
export async function commitRekey(dataDir) {
  await removeJournal(dataDir);
}

async function readJournal(dataDir) {
  let text;
  try {
    text = await fs.readFile(journalPath(dataDir), 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
  const journal = JSON.parse(text);
  if (journal?.v !== 1 || journal.slots === null || typeof journal.slots !== 'object') throw new Error('rekey journal: unknown format');
  return journal;
}

export async function rollBackRekey(dataDir) {
  const journal = await readJournal(dataDir);
  if (!journal) return false;
  for (const [id, doc] of Object.entries(journal.slots)) {
    const current = await readSlot(dataDir, id);
    await writeSlot(dataDir, id, { ...doc, seq: current.seq });
  }
  await writeScreenLockAtUnlock(dataDir, journal.screenLock === true);
  await removeJournal(dataDir);
  return true;
}
