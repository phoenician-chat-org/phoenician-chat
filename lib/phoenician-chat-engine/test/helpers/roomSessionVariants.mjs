import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDirSync } from '../helpers.mjs';

const SOURCES = Object.freeze({
  unlock: fileURLToPath(new URL('../../src/session/roomUnlock.js', import.meta.url)),
  session: fileURLToPath(new URL('../../src/session/roomSession.js', import.meta.url)),
});
const SESSION = pathToFileURL(fileURLToPath(new URL('../../src/session/', import.meta.url))).href;
const CORE = pathToFileURL(fileURLToPath(new URL('../../lib/phoenician-core/js/', import.meta.url))).href;

export const SESSION_VARIANTS = Object.freeze({
  saveSkipsHeldKeys: {
    rule: 'expired held keys are tombstoned at save time',
    check: 'heldKeysWalkedAtSave',
    source: 'unlock',
    find: 'const walked = await expireHeldKeys(state, await effectiveNow(), format);',
    replace: 'const walked = state;',
  },
  saveSkipsRecordCheck: {
    rule: 'a save checks the re-opened record against memory',
    check: 'changedRecordEndsSession',
    source: 'unlock',
    find: "    if (!same) throw new RoomStoreError('CHANGED');\n",
    replace: '',
  },
  claimsCellsFreedInSession: {
    rule: 'a session writes only cells the last commit left free',
    check: 'cellsOnlyFreeAtCommit',
    source: 'session',
    find: 'const writableCell = (cell) => committedFree.has(cell) && ',
    replace: 'const writableCell = (cell) => ',
  },
  noBatching: {
    rule: 'saves inside the batching window make one commit',
    check: 'savesBatched',
    source: 'session',
    find: '    timer ??= timers.set(() => {\n      timer = null;\n      commitNow();\n    }, batchMs);\n',
    replace: '    commitNow();\n',
  },
  lockKeepsMemory: {
    rule: 'the lock clears the session from memory',
    check: 'lockEndsSession',
    source: 'session',
    find: '        dirty = false;\n        wipeMemory();\n',
    replace: '        dirty = false;\n',
  },
  commitBesideCellCalls: {
    rule: 'a commit and the cell calls run one at a time',
    check: 'cellCallsWaitForCommit',
    source: 'session',
    find: '  const commitNow = () => queued(commitInQueue);\n',
    replace: '  const commits = serialized();\n  const commitNow = () => commits(commitInQueue);\n',
  },
  writesUnclaimedCells: {
    rule: 'a write goes only to a claimed or free cell',
    check: 'claimedCellsOnly',
    source: 'session',
    find: "    if (!claimed.has(cell) && !writableCell(cell)) throw new RoomSessionError('CELL_NOT_CLAIMED');\n",
    replace: '',
  },
  failureKeepsSession: {
    rule: 'a failed save ends the session',
    check: 'failureEndsSession',
    source: 'session',
    find: '    if (locked) return;\n    locked = true;\n',
    replace: '    if (locked) return;\n',
  },
});

const loaded = new Map();

export async function variantModules(name) {
  if (loaded.has(name)) return loaded.get(name);
  const { find, replace, source } = SESSION_VARIANTS[name];
  const dir = tempDirSync('room-session-variant-');
  const target = (which) => pathToFileURL(path.join(dir, `${which}.mjs`)).href;
  for (const which of ['unlock', 'session']) {
    const text = fs.readFileSync(SOURCES[which], 'utf8').replace(/\r\n/g, '\n');
    if (which === source && !text.includes(find)) throw new Error(`variant ${name} no longer matches the ${which} source`);
    const patched = (which === source ? text.replace(find, replace) : text)
      .replaceAll("'../../lib/phoenician-core/js/", `'${CORE}`)
      .replaceAll("from './roomUnlock.js'", `from '${target('unlock')}'`)
      .replaceAll("from './", `from '${SESSION}`);
    fs.writeFileSync(path.join(dir, `${which}.mjs`), patched);
  }
  const unlock = await import(target('unlock'));
  const session = await import(target('session'));
  const mods = { createUnlock: unlock.createRoomUnlock, make: session.makeRoomSession };
  loaded.set(name, mods);
  return mods;
}
