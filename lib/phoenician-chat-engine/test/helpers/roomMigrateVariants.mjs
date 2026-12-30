import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDirSync } from '../helpers.mjs';

const SESSION = pathToFileURL(fileURLToPath(new URL('../../src/session/', import.meta.url))).href;
const CORE = pathToFileURL(fileURLToPath(new URL('../../lib/phoenician-core/js/', import.meta.url))).href;
const sourceOf = (name) => fileURLToPath(new URL(`../../src/session/${name}.js`, import.meta.url));

export const MIGRATE_VARIANTS = Object.freeze({
  duressSkipsLinks: {
    rule: 'both branches link the old database files into the live set',
    source: 'roomUnlock',
    exportName: 'createRoomUnlock',
    option: 'createUnlock',
    find: '          cells, links,\n',
    replace: '          cells, links: cells.length > 0 ? links : [],\n',
  },
  renamesDatabases: {
    rule: 'the old database files are linked, not renamed, before the room is renamed into place',
    source: 'roomStore',
    exportName: 'createRoomStore',
    option: 'createStore',
    find: '      await linkOrCopy(from, `${DB_DIR}/${id}/${set}/${half}/${name}`);',
    replace: '      await io(() => files.rename(from, `${DB_DIR}/${id}/${set}/${half}/${name}`));',
  },
  fillerDrawsOnly: {
    rule: 'every new block draws the same values, so the order of core work follows neither the live region nor the cells',
    source: 'roomStore',
    exportName: 'createRoomStore',
    option: 'createStore',
    find: '      const key = await draw.next(L.fillerKey, 32);\n      const payload = await draw.next(L.fillerPayload, FILLER_PAYLOAD_BYTES);\n      if (region === rho',
    replace: '      const fillerDraws = async () => ({ key: await draw.next(L.fillerKey, 32), payload: await draw.next(L.fillerPayload, FILLER_PAYLOAD_BYTES) });\n      const { key, payload } = region === rho && ((index < 2 * S && part === slotP) || cell) ? {} : await fillerDraws();\n      if (region === rho',
  },
  ringJournalLast: {
    rule: 'ring.json is unlinked last of the old ring files, then its directory synced',
    source: 'migrate',
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    find: 'unlinks: OLD_RING_FILES.slice(0, -1), last: OLD_RING_FILES.at(-1)',
    replace: 'unlinks: OLD_RING_FILES.slice(1), last: OLD_RING_FILES[0]',
  },
  syncsAfterSlot: {
    rule: 'the cell and database directories are synced before the old slot is unlinked',
    source: 'roomStore',
    exportName: 'createRoomStore',
    option: 'createStore',
    find: '      for (const dir of syncs) {\n        unsynced.delete(dir);\n        if (await exists(dir)) await syncDir(dir);\n      }\n      const done = last === null ? \'absent\' : await unlinkOrStop(last);\n',
    replace: '      const done = last === null ? \'absent\' : await unlinkOrStop(last);\n      for (const dir of syncs) {\n        unsynced.delete(dir);\n        if (await exists(dir)) await syncDir(dir);\n      }\n',
  },
  linksUnsynced: {
    rule: 'the live set directories are synced after the links and before the room is renamed into place',
    source: 'roomStore',
    exportName: 'createRoomStore',
    option: 'createStore',
    find: '    for (const half of DB_HALVES) await syncDir(`${DB_DIR}/${id}/${set}/${half}`);\n',
    replace: '',
  },
  lenientStart: {
    rule: 'the start finishes the old names strictly',
    source: 'migrate',
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    find: 'await finishMigration(store, files, id, { strict: true, keys });',
    replace: 'await finishMigration(store, files, id, { strict: false, keys });',
  },
  duressComparesRealHash: {
    rule: 'the value the one-time screen compares with',
    source: 'migrate',
    exportName: 'oldRestore',
    option: 'oldRestore',
    find: 'hash: duress ? random(duressHash.length) : duressHash,',
    replace: 'hash: duressHash,',
  },
  referencedCellsOnly: {
    rule: 'all 64 old cells are opened on both branches',
    source: 'migrate',
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    find: '        await counted(count, `${W.open} ${bytes.length}`, () => tryOpen(ref?.key ?? dummy, bytes));\n',
    replace: '        if (ref) await counted(count, `${W.open} ${bytes.length}`, () => tryOpen(ref.key ?? dummy, bytes));\n',
  },
  referencedAtLength: {
    rule: 'every old cell is opened at its full size',
    source: 'migrate',
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    find: '        await counted(count, `${W.open} ${bytes.length}`, () => tryOpen(ref?.key ?? dummy, bytes));\n',
    replace: '        const opened = ref ? bytes.slice(0, ref.length) : bytes;\n        await counted(count, `${W.open} ${opened.length}`, () => tryOpen(ref?.key ?? dummy, opened));\n',
  },
  noDummyContacts: {
    rule: 'every contact slot carries two chain sets, real or dummy',
    source: 'migrate',
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    find: '      sets[direction] = counted(count, W.carry, () => carriedClassChains(real ?? dummies.chains, real ? ring : dummies.ring, effective));\n',
    replace: '      if (real) sets[direction] = counted(count, W.carry, () => carriedClassChains(real, ring, effective));\n',
  },
  slotFirst: {
    rule: 'the old slot is unlinked last',
    source: 'roomStore',
    exportName: 'createRoomStore',
    option: 'createStore',
    find: '      for (const p of unlinks) if (!(await unlinkOrStop(p))) return false;\n',
    replace: '      if (last !== null && !(await unlinkOrStop(last))) return false;\n      for (const p of unlinks) if (!(await unlinkOrStop(p))) return false;\n',
  },
  oldAliasAfterSlot: {
    rule: "the old slot's envelope alias is deleted before the old directories are synced and the slot is unlinked",
    source: 'roomStore',
    exportName: 'createRoomStore',
    option: 'createStore',
    find: '      if (android) for (const env of envs) await keyCall(() => keys.deleteEnvAlias(env, { except: null }));\n'
      + '      for (const dir of syncs) {\n        unsynced.delete(dir);\n        if (await exists(dir)) await syncDir(dir);\n      }\n'
      + "      const done = last === null ? 'absent' : await unlinkOrStop(last);\n",
    replace: '      for (const dir of syncs) {\n        unsynced.delete(dir);\n        if (await exists(dir)) await syncDir(dir);\n      }\n'
      + "      const done = last === null ? 'absent' : await unlinkOrStop(last);\n"
      + '      if (android) for (const env of envs) await keyCall(() => keys.deleteEnvAlias(env, { except: null }));\n',
  },
  ringAliasesLast: {
    rule: 'the ringkey- aliases are deleted before the old ring files are unlinked',
    source: 'migrate',
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    find: '  if (!(await deleteRingAliases(keys))) return false;\n  try {\n    return await store.removeOld(',
    replace: '  try {\n    return (await store.removeOld(',
    then: ['strict: false });\n  } catch', 'strict: false })) && deleteRingAliases(keys);\n  } catch'],
  },
  copyUnsynced: {
    rule: 'a database file copied in place of a link is synced before the room is renamed into place',
    source: 'roomStore',
    exportName: 'createRoomStore',
    option: 'createStore',
    find: '        await sync(target);\n',
    replace: '',
  },
});

const loaded = new Map();

const PROFILES = sourceOf('roomProfiles');

function writeModule(name, source) {
  const dir = tempDirSync('migrate-variant-');
  const file = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(file, source);
  return pathToFileURL(file).href;
}

const pointImports = (source) => source
  .replaceAll("'../../lib/phoenician-core/js/", `'${CORE}`)
  .replaceAll("from './", `from '${SESSION}`);

export async function migrateVariant(name) {
  if (loaded.has(name)) return loaded.get(name);
  const variant = MIGRATE_VARIANTS[name];
  const source = fs.readFileSync(sourceOf(variant.source), 'utf8').replace(/\r\n/g, '\n');
  if (!source.includes(variant.find)) throw new Error(`variant ${name} no longer matches ${variant.source}.js`);
  let patched = source.replace(variant.find, variant.replace);
  if (variant.then) {
    if (!patched.includes(variant.then[0])) throw new Error(`variant ${name} no longer matches ${variant.source}.js`);
    patched = patched.replace(variant.then[0], variant.then[1]);
  }
  const patchedUrl = writeModule(name, pointImports(patched));
  let mod = await import(patchedUrl);
  if (variant.source === 'migrate' && variant.exportName === 'createRoomProfiles') {
    const profiles = fs.readFileSync(PROFILES, 'utf8').replace(/\r\n/g, '\n').replace("from './migrate.js'", `from '${patchedUrl}'`);
    mod = await import(writeModule(`${name}-profiles`, pointImports(profiles)));
  }
  const out = { [variant.option]: mod[variant.exportName] };
  loaded.set(name, out);
  return out;
}
