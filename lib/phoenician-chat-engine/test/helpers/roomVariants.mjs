import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDirSync } from '../helpers.mjs';

const STORE = fileURLToPath(new URL('../../src/session/roomStore.js', import.meta.url));
const ROOM_CRYPTO_MODULE = new URL('../../src/session/roomCrypto.js', import.meta.url).href;
const CORE = pathToFileURL(fileURLToPath(new URL('../../lib/phoenician-core/js/lib/', import.meta.url))).href;

export const VARIANTS = Object.freeze({
  headBeforeOweCell: {
    rule: 'the head is written only after the owe cell is synced',
    find: `        const cells = await writeCursorCell(h, read.cells, read.counting, oweCellFields(read.cells[read.counting], plan.sid), draw);
        const databaseCheck = async () => { if (plan.databaseCheck) await plan.databaseCheck({ sync, syncDir }); };
        await writeHeadAndScrub(h, read, head, draw, { onScrubFailure: databaseCheck });`,
    replace: `        const databaseCheck = async () => { if (plan.databaseCheck) await plan.databaseCheck({ sync, syncDir }); };
        await writeHeadAndScrub(h, read, head, draw, { onScrubFailure: databaseCheck });
        const cells = await writeCursorCell(h, read.cells, read.counting, oweCellFields(read.cells[read.counting], plan.sid), draw);`,
  },
  phasesFromOweCell: {
    rule: 'the pass phases come from the counting cell as it was read, before the owe cell',
    find: 'cells, phases: passPhases(read.cells[read.counting]), sid: plan.sid,',
    replace: 'cells, phases: passPhases(cells[countingCell(cells, plan.sid)]), sid: plan.sid,',
  },
  cursorOverCounting: {
    rule: 'a cursor write never goes over the counting cell outside step 0',
    find: '    const { target, pred } = cursorWriteTarget(cells, counting);',
    replace: '    const { pred } = cursorWriteTarget(cells, counting);\n    const target = counting;',
  },
  oneRegionSynced: {
    rule: 'both region files are synced before every cursor write',
    find: `        await sync(h.r0);
        await sync(h.r1);
        cells = await writeCursorCell(`,
    replace: `        await sync(h.r0);
        cells = await writeCursorCell(`,
  },
  goesOnAfterFailedSync: {
    rule: 'a failed sync ends the commit',
    find: '  const sync = (h) => io(() => files.sync(h), { isSync: true });',
    replace: '  const sync = (h) => io(() => files.sync(h), { isSync: true }).catch(() => {});',
  },
  markerBeforeTree: {
    rule: 'the .tmp directory stays until its tree is gone',
    find: `    if (x && !(await exists(roomDir(x))) && (await exists(\`\${DB_DIR}/\${x}\`))) {
      await removeTree(\`\${DB_DIR}/\${x}\`);
      await syncDir(DB_DIR);
    }
    for (const f of await list(dir)) await io(() => files.unlink(\`\${dir}/\${f}\`));
    await io(() => files.rmdir(dir));
    await syncDir(ROOMS_DIR);`,
    replace: `    for (const f of await list(dir)) await io(() => files.unlink(\`\${dir}/\${f}\`));
    await io(() => files.rmdir(dir));
    await syncDir(ROOMS_DIR);
    if (x && !(await exists(roomDir(x))) && (await exists(\`\${DB_DIR}/\${x}\`))) {
      await removeTree(\`\${DB_DIR}/\${x}\`);
      await syncDir(DB_DIR);
    }`,
  },
  listsBeforeSync: {
    rule: 'the start syncs rooms/ before acting on its listing',
    find: `        if (hasRooms) {
          await syncDir(ROOMS_DIR);`,
    replace: `        if (hasRooms) {`,
  },
  skipsUnopenableBlocks: {
    rule: 'every block gets one open attempt, whatever the branch',
    find: '    await openCellBlock({ cellKey: fillerKey, id: ZERO_ID, index, block: old }, opts);\n',
    replace: '',
  },
});

const loaded = new Map();

export async function variantStore(name) {
  if (loaded.has(name)) return loaded.get(name);
  const { find, replace } = VARIANTS[name];
  const source = fs.readFileSync(STORE, 'utf8').replace(/\r\n/g, '\n');
  if (!source.includes(find)) throw new Error(`variant ${name} no longer matches the store's source`);
  const patched = source.replace(find, replace).replaceAll("'../../lib/phoenician-core/js/lib/", `'${CORE}`)
    .replaceAll("'./roomCrypto.js'", `'${ROOM_CRYPTO_MODULE}'`);
  const dir = tempDirSync('room-variant-');
  const file = path.join(dir, `${name}.mjs`);
  fs.writeFileSync(file, patched);
  const mod = await import(pathToFileURL(file).href);
  loaded.set(name, mod.createRoomStore);
  return mod.createRoomStore;
}
