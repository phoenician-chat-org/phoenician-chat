import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDirSync } from '../helpers.mjs';

const SRC = new URL('../../src/', import.meta.url);
const CORE = pathToFileURL(fileURLToPath(new URL('../../lib/phoenician-core/js/', import.meta.url))).href;
const sourceOf = (name) => fileURLToPath(new URL(`${name}.js`, SRC));

export const CARRY_VARIANTS = Object.freeze({
  convertsBeforeScreen: {
    rule: 'before the screen each contact\'s old masked chains are carried in place, not converted',
    source: 'session/migrate',
    via: ['session/roomProfiles'],
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    edits: [
      ["import { packRoomContact } from './roomState.js';\n", "import { packRoomContact } from './roomState.js';\nimport { convertCarriedChains } from './carriedChains.js';\n"],
      [
        '    const moved = await carriedContact(contact ?? null, {\n      ring, effective, dummies, count,\n    });\n',
        '    const one = await carriedContact(contact ?? null, {\n      ring, effective, dummies, count,\n    });\n    const moved = contact && one?.carried ? fitRoomContact({ ...(({ carried, pendingSeed, ...rest }) => rest)(one), ...(await convertCarriedChains(one.carried, { ring, keys, effectiveSeconds: effective })) }) : one;\n',
      ],
    ],
  },
  carriedSkipsK1a: {
    rule: 'every save tombstones carried rows past their deadline',
    source: 'session/roomState',
    exportName: 'expireHeldKeys',
    option: 'expireHeldKeys',
    edits: [[
      '        chains[direction][cls] = { flag, chain: tombstoneSealedChain(chain, effectiveSeconds, CHAIN_SPECS[cls]) };',
      '        chains[direction][cls] = { flag, chain: flag === 2 ? chain : tombstoneSealedChain(chain, effectiveSeconds, CHAIN_SPECS[cls]) };',
    ]],
  },
  notNowAsGone: {
    rule: 'a deadline key that is not ready at the move refuses the move',
    source: 'session/migrate',
    via: ['session/roomProfiles'],
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    edits: [['    if (answer.status === DEADLINE_NOT_NOW) ready = false;\n', '']],
  },
  noTendAgain: {
    rule: 'a move whose key window is not ready tends once and asks again',
    source: 'session/roomProfiles',
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    edits: [['    await deadlines.tend({ headExists: unlock.ids.length > 0 });\n    effective = await effectiveNow();\n', '    effective = await effectiveNow();\n']],
  },
  seenFromNow: {
    rule: 'a new ring-mark starts at the old ring\'s highest time when that is later than now',
    source: 'session/deadlineKeys',
    exportName: 'createDeadlineKeys',
    option: 'createDeadlineKeys',
    edits: [[', await floorOf(seenFloor));', ');']],
  },
  noCompareAndSet: {
    rule: 'a conversion lands only on a contact that still carries the chains it converted',
    source: 'session/roomSession',
    via: ['session/roomProfiles'],
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    edits: [
      ['      if (locked || carried.get(id) !== sets) return;\n', '      if (locked) return;\n'],
      ['      if (index < 0 || !isCarriedContact(contacts[index])) return;\n', '      if (index < 0) return;\n'],
    ],
  },
  packsWithoutCarried: {
    rule: 'a save before the conversion keeps the carried chains in place',
    source: 'session/roomSession',
    via: ['session/roomProfiles'],
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    edits: [[
      '    const contactTable = contacts.map((c) => (isCarriedContact(c) ? { ...c, carried: carried.get(c.id) } : c));',
      '    const contactTable = [...contacts];',
    ]],
  },
  rowRingIgnored: {
    rule: 'a carried row converts only under the ring whose id it records',
    source: 'session/carriedChains',
    via: ['session/roomSession', 'session/roomProfiles'],
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    edits: [
      ['  return rings.find((ring) => equalBytes(fromBase64(ring.id), id)) ?? null;\n', '  return rings[0] ?? null;\n'],
      [' && equalBytes(rowRingId(held, from - 1), id)) from -= 1;', ') from -= 1;'],
    ],
  },
  unsealedRemoval: {
    rule: 'ring.json is unlinked only after its keys are sealed',
    source: 'session/migrate',
    via: ['session/roomProfiles'],
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    edits: [[
      "      if (typeof err?.code !== 'string') throw err;\n      return false;\n    }\n  }\n  if (!(await deleteRingAliases(keys))) return false;\n",
      "      if (typeof err?.code !== 'string') throw err;\n    }\n  }\n  if (!(await deleteRingAliases(keys))) return false;\n",
    ]],
  },
  sealOverwrites: {
    rule: 'a newer ring.json is never sealed over a sealed ring with live cells, and stays',
    source: 'session/sealedOldRing',
    via: ['session/roomProfiles'],
    exportName: 'createRoomProfiles',
    option: 'createProfiles',
    edits: [["  if (held && readSealedRing(held)?.id !== ring.id && sealedRingLive(held, effective)) {\n", '  if (false) {\n']],
  },
  seedsCarried: {
    rule: 'the pending-seed pass leaves carried contacts to their conversion',
    source: 'engine/engine',
    exportName: 'startEngine',
    option: 'startEngine',
    edits: [[
      '.filter((c) => isPendingSeed(c) && !isCarriedContact(c))',
      '.filter(isPendingSeed)',
    ]],
  },
});

const loaded = new Map();

function writeModule(name, source) {
  const dir = tempDirSync('carry-variant-');
  const file = path.join(dir, `${name.replace('/', '-')}.mjs`);
  fs.writeFileSync(file, source);
  return pathToFileURL(file).href;
}

function pointImports(source, name) {
  const here = new URL(`${path.posix.dirname(name)}/`, SRC).href;
  const up = SRC.href;
  return source
    .replaceAll("'../../lib/phoenician-core/js/", `'${CORE}`)
    .replaceAll("from './", `from '${here}`)
    .replaceAll("from '../", `from '${up}`);
}

const readSource = (name) => fs.readFileSync(sourceOf(name), 'utf8').replace(/\r\n/g, '\n');

export async function carryVariant(name) {
  if (loaded.has(name)) return loaded.get(name);
  const variant = CARRY_VARIANTS[name];
  let source = readSource(variant.source);
  for (const [find, replace] of variant.edits) {
    if (!source.includes(find)) throw new Error(`variant ${name} no longer matches ${variant.source}.js`);
    source = source.replace(find, replace);
  }
  let url = writeModule(name, pointImports(source, variant.source));
  let base = path.posix.basename(variant.source);
  for (const importer of variant.via ?? []) {
    const text = readSource(importer).replace(`from './${base}.js'`, `from '${url}'`);
    url = writeModule(`${name}-${path.posix.basename(importer)}`, pointImports(text, importer));
    base = path.posix.basename(importer);
  }
  const mod = await import(url);
  const out = { [variant.option]: mod[variant.exportName] };
  loaded.set(name, out);
  return out;
}
