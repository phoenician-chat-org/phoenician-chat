import { drawIndexedValue } from '../../lib/phoenician-core/js/lib/room.js';
import { equalBytes } from '../../lib/phoenician-core/js/lib/bytes.js';
import { DB_DIR, DB_HALVES, DB_SETS, RoomStoreError } from './roomStore.js';
import { ROOM_DATABASE_FILES, ROOM_DATABASE_SALT_BYTES, databaseKey } from './roomState.js';
import { ROOM_CRYPTO, aesCtrZeroCounter } from './roomCrypto.js';

export const ROOM_TOUCH_NAME = '.v1-touch';
export const ROOM_DUMMY_BYTES = 65536;
export const ROOM_DUMMY_LABEL = 'v1 dummy';

const isIoError = (err) => typeof err?.code === 'string' && !(err instanceof RoomStoreError);

async function io(run) {
  try {
    return await run();
  } catch (err) {
    if (!isIoError(err)) throw err;
    throw new RoomStoreError('STORAGE', err);
  }
}

export function databaseDir(id, set, half) {
  return `${DB_DIR}/${id}/${set}/${half}`;
}

export function liveDatabaseSet(rho) {
  return DB_SETS[rho & 1];
}

export async function dummyDatabaseBytes(D, k) {
  return aesCtrZeroCounter(await drawIndexedValue(D, ROOM_DUMMY_LABEL, k, 32, ROOM_CRYPTO), new Uint8Array(ROOM_DUMMY_BYTES));
}

async function readSalt(files, path) {
  const { size } = await io(() => files.stat(path));
  const h = await io(() => files.openFile(path, { write: false }));
  try {
    const bytes = await io(() => files.read(h, 0, Math.min(size, ROOM_DATABASE_SALT_BYTES)));
    return bytes.length === ROOM_DATABASE_SALT_BYTES ? bytes : null;
  } finally {
    await files.close(h).catch(() => {});
  }
}

async function readSalts(files, id, listed) {
  const found = {};
  for (const set of DB_SETS) {
    for (const half of DB_HALVES) {
      const dir = databaseDir(id, set, half);
      const salts = {};
      for (const file of ROOM_DATABASE_FILES) {
        salts[file] = listed[databaseKey(set, half)].includes(file) ? await readSalt(files, `${dir}/${file}`) : null;
      }
      found[databaseKey(set, half)] = salts;
    }
  }
  return found;
}

export async function closeHeldDatabases(files, held) {
  for (const h of held.splice(0)) await files.close(h).catch(() => {});
}

export async function checkRoomDatabases({
  files, id, rho, salts, D, syncDir, held = [], keepLive = false,
}) {
  const listed = {};
  for (const set of DB_SETS) {
    for (const half of DB_HALVES) {
      const dir = databaseDir(id, set, half);
      listed[databaseKey(set, half)] = await io(() => files.list(dir));
      for (const name of listed[databaseKey(set, half)]) held.push(await io(() => files.openFile(`${dir}/${name}`, { write: false })));
    }
  }
  const found = await readSalts(files, id, listed);
  const live = liveDatabaseSet(rho);
  for (const half of DB_HALVES) {
    const dir = databaseDir(id, live, half);
    const entries = listed[databaseKey(live, half)];
    const rec = salts?.[databaseKey(live, half)] ?? { started: 0, salts: {} };
    let differs = false;
    for (const file of ROOM_DATABASE_FILES) {
      if (!entries.includes(file)) continue;
      const kept = rec.salts?.[file] ?? null;
      const now = found[databaseKey(live, half)][file];
      if (kept && !(now && equalBytes(now, kept))) differs = true;
    }
    if (!keepLive && (!rec.started || differs)) for (const name of entries) await io(() => files.unlink(`${dir}/${name}`));
  }
  let k = 0;
  for (const set of DB_SETS) {
    if (set === live) continue;
    for (const half of DB_HALVES) {
      const dir = databaseDir(id, set, half);
      for (const name of listed[databaseKey(set, half)]) await io(() => files.unlink(`${dir}/${name}`));
      for (const file of ROOM_DATABASE_FILES) {
        const bytes = await dummyDatabaseBytes(D, k);
        k += 1;
        const h = await io(() => files.createFile(`${dir}/${file}`));
        try {
          await io(() => files.write(h, 0, bytes));
        } finally {
          await files.close(h).catch(() => {});
        }
      }
    }
  }
  for (const set of DB_SETS) {
    for (const half of DB_HALVES) {
      const path = `${databaseDir(id, set, half)}/${ROOM_TOUCH_NAME}`;
      const h = await io(() => files.createFile(path, { exclusive: false }));
      await files.close(h).catch(() => {});
      await io(() => files.unlink(path));
    }
  }
  for (const set of DB_SETS) for (const half of DB_HALVES) await syncDir(databaseDir(id, set, half));
  return { held: held.length };
}

export async function recordDatabaseSalts({ files, id, rho, salts }) {
  const live = liveDatabaseSet(rho);
  const out = structuredClone(salts);
  for (const half of DB_HALVES) {
    const dir = databaseDir(id, live, half);
    const entries = await io(() => files.list(dir));
    const rec = out[databaseKey(live, half)];
    for (const file of ROOM_DATABASE_FILES) rec.salts[file] = entries.includes(file) ? await readSalt(files, `${dir}/${file}`) : null;
    rec.started = ROOM_DATABASE_FILES.some((file) => rec.salts[file]) ? 1 : rec.started;
  }
  return out;
}

const sameSalt = (a, b) => (a === null || b === null ? a === b : equalBytes(a, b));

export function databaseSaltsEqual(a, b) {
  const keys = Object.keys(a);
  if (keys.length !== Object.keys(b).length) return false;
  return keys.every((key) => b[key] !== undefined && a[key].started === b[key].started
    && ROOM_DATABASE_FILES.every((file) => sameSalt(a[key].salts[file] ?? null, b[key].salts[file] ?? null)));
}
