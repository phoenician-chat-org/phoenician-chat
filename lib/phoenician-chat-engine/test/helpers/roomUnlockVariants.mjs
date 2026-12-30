import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDirSync } from '../helpers.mjs';

const SOURCES = Object.freeze({
  unlock: fileURLToPath(new URL('../../src/session/roomUnlock.js', import.meta.url)),
  databases: fileURLToPath(new URL('../../src/session/roomDatabases.js', import.meta.url)),
});
const SESSION = pathToFileURL(fileURLToPath(new URL('../../src/session/', import.meta.url))).href;
const CORE = pathToFileURL(fileURLToPath(new URL('../../lib/phoenician-core/js/lib/', import.meta.url))).href;

export const UNLOCK_VARIANTS = Object.freeze({
  genOnlyForFreshRooms: {
    rule: 'a fresh room is made on every branch',
    check: 'work',
    find: 'const gen = encodeRoomSession(await genRoomSession(D, { drivers: driverIds, halves, clock: effective, format }, opts), format);',
    replace: 'const gen = fresh ? encodeRoomSession(await genRoomSession(D, { drivers: driverIds, halves, clock: effective, format }, opts), format) : states.region.content;',
  },
  freshRoomSkipsDecode: {
    rule: 'the kept state is decoded on every branch',
    check: 'work',
    find: 'const decoded = decodeRoomSession(ctSelect(fresh, gen, stored), format, opts);',
    replace: 'const decoded = fresh ? decodeRoomSession(gen, format) : decodeRoomSession(stored, format, opts);',
  },
  freshRoomSkipsHeldKeys: {
    rule: 'the expired-key walk covers every contact record on every branch',
    check: 'work',
    find: 'const state = await expireHeldKeys(decoded.state, effective, format, opts);',
    replace: 'const state = fresh ? decoded.state : await expireHeldKeys(decoded.state, effective, format, opts);',
  },
  freshRoomSkipsDatabaseCheck: {
    rule: 'the database check runs on every branch',
    check: 'io',
    find: '      databaseCheck: async ({ syncDir }) => {',
    replace: '      databaseCheck: fresh ? null : async ({ syncDir }) => {',
  },
  saltsOfLiveSetOnly: {
    rule: 'the salt reads cover both sets on every branch',
    check: 'io',
    source: 'databases',
    options: { duressRho: 'other' },
    find: 'const found = await readSalts(files, id, listed);',
    replace: 'const found = await readSalts(files, id, Object.fromEntries(Object.entries(listed).map(([k, v]) => [k, k.startsWith(`${liveDatabaseSet(rho)}/`) ? v : []])));',
  },
});

export const TOGGLE_VARIANTS = Object.freeze({
  toggleForwardWhilePending: {
    rule: 'a toggle while one is pending only goes back, and makes no key',
    find: '        if (pending.length === 1) {',
    replace: '        if (pending.length === 1 && pending.length > 1) {',
  },
  toggleKeepsUnusedKeys: {
    rule: 'a forward toggle first deletes the keys of earlier toggles that no head names',
    find: `        await pruneBindingKeys();
        const made = new Set(binding?.made ?? []);`,
    replace: `        const made = new Set(binding?.made ?? []);`,
  },
});

const VARIANTS = Object.freeze({ ...UNLOCK_VARIANTS, ...TOGGLE_VARIANTS });
const loaded = new Map();

export async function variantUnlock(name) {
  if (loaded.has(name)) return loaded.get(name);
  const { find, replace, source = 'unlock' } = VARIANTS[name];
  const dir = tempDirSync('room-unlock-variant-');
  const write = (which, edit) => {
    const text = fs.readFileSync(SOURCES[which], 'utf8').replace(/\r\n/g, '\n');
    if (edit && !text.includes(edit.find)) throw new Error(`variant ${name} no longer matches the ${which} source`);
    const patched = (edit ? text.replace(edit.find, edit.replace) : text)
      .replaceAll("'../../lib/phoenician-core/js/lib/", `'${CORE}`)
      .replaceAll("from './roomDatabases.js'", `from '${pathToFileURL(path.join(dir, 'databases.mjs')).href}'`)
      .replaceAll("from './", `from '${SESSION}`);
    fs.writeFileSync(path.join(dir, `${which}.mjs`), patched);
  };
  write('databases', source === 'databases' ? { find, replace } : null);
  write('unlock', source === 'unlock' ? { find, replace } : null);
  const mod = await import(pathToFileURL(path.join(dir, 'unlock.mjs')).href);
  loaded.set(name, mod.createRoomUnlock);
  return mod.createRoomUnlock;
}
