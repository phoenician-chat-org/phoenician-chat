import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import {
  createNativeSimplex, databaseFiles, nativeAvailable,
} from '../../src/simplex/binding.js';
import { createSimplexDriver, simplexDbPrefix, SIMPLEX_DB_KEY_BYTES } from '../../src/simplex/driver.js';
import { createFakeNetwork } from '../../src/simplex/fake.js';

const skip = nativeAvailable() ? false : 'addon not built (scripts/fetch-libsimplex.sh && npm run build:native)';
const MAIN_FILES = ['_chat.db', '_agent.db'];
const SALT_BYTES = 16;

const scratch = path.join(process.cwd(), 'build', 'test-tmp');
const nativeScratch = path.join(os.tmpdir(), `room-database-${process.pid}`);
after(() => Promise.all([scratch, nativeScratch].map((dir) => fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }))));

async function scratchDir(name, root = scratch) {
  await fs.mkdir(root, { recursive: true });
  return fs.mkdtemp(path.join(root, `${name}-`));
}

const rooted = (p) => `/${path.relative(path.parse(p).root, p).split(path.sep).join('/')}`;

async function halfDir(name = 'room', root = nativeScratch) {
  const dir = path.join(await scratchDir(name, root), 'db', 'r', 'a', 'direct');
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

function capturing() {
  const network = createFakeNetwork();
  const seen = [];
  const createSimplex = (options) => {
    seen.push(options);
    return network.createSimplex(options);
  };
  return { seen, driver: createSimplexDriver({ createSimplex }) };
}

const salt = async (file) => (await fs.readFile(file)).subarray(0, SALT_BYTES);

test('a room context opens the half directory under the room\'s key, never fresh, and makes no directory', async () => {
  const { seen, driver } = capturing();
  const identity = await driver.mintIdentity();
  const key = randomBytes(SIMPLEX_DB_KEY_BYTES);
  const dir = '/room/db/r/a/direct';
  driver.open({
    identity, fresh: true, dataDir: '/room', slotId: 'r', half: 'direct', database: { dir, key },
  }).start().catch(() => {});
  const options = seen.at(-1);
  assert.equal(options.dbPrefix, `${dir}/`);
  assert.deepEqual(Buffer.from(options.dbKey), Buffer.from(key));
  assert.notDeepEqual(Buffer.from(options.dbKey), Buffer.from(identity.dbKey));
  assert.equal(options.fresh, false);
  assert.equal(options.makeDirectory, false);
});

test('a slot context keeps today\'s path, the identity\'s key and fresh', async () => {
  const { seen, driver } = capturing();
  const identity = await driver.mintIdentity();
  driver.open({
    identity, fresh: true, dataDir: '/slots', slotId: 's', half: 'tor',
  }).start().catch(() => {});
  const options = seen.at(-1);
  assert.equal(options.dbPrefix, simplexDbPrefix('/slots', 's', 'tor'));
  assert.deepEqual(Buffer.from(options.dbKey), Buffer.from(identity.dbKey));
  assert.equal(options.fresh, true);
  assert.notEqual(options.makeDirectory, false);
});

test('a room context with a bad directory or key is refused before SimpleX is created', async () => {
  const { seen, driver } = capturing();
  const identity = await driver.mintIdentity();
  for (const database of [
    { dir: 'relative/dir', key: randomBytes(SIMPLEX_DB_KEY_BYTES) },
    { dir: '/room/db/r/a/direct', key: randomBytes(SIMPLEX_DB_KEY_BYTES - 1) },
    { dir: '/room/db/r/a/direct', key: 'not bytes' },
  ]) {
    await assert.rejects(driver.open({ identity, dataDir: '/room', slotId: 'r', database }).start());
  }
  assert.equal(seen.length, 0);
});

test('the binding without makeDirectory refuses a missing directory before it opens anything', async () => {
  const opened = [];
  const addon = { open: async (prefix) => { opened.push(prefix); throw new Error('stop here'); } };
  const missing = path.join(await scratchDir('missing'), 'absent');
  const sx = createNativeSimplex({
    dbPrefix: `${rooted(missing)}/`, dbKey: randomBytes(32), makeDirectory: false, addon,
  });
  await assert.rejects(sx.start(), (err) => err.code === 'noDatabaseDirectory');
  assert.deepEqual(opened, []);
  await assert.rejects(fs.access(missing));
});

test('the binding without makeDirectory opens an existing directory as given', async () => {
  const opened = [];
  const addon = { open: async (prefix) => { opened.push(prefix); throw new Error('stop here'); } };
  const dir = await halfDir('present', scratch);
  const sx = createNativeSimplex({
    dbPrefix: `${rooted(dir)}/`, dbKey: randomBytes(32), makeDirectory: false, addon,
  });
  await assert.rejects(sx.start(), /stop here/);
  assert.deepEqual(opened, [`${rooted(dir)}/`]);
});

test('the deletion list covers the backup and export copies of both main files', () => {
  const files = databaseFiles('/p/s');
  for (const main of MAIN_FILES) {
    for (const extra of ['.bak', '.exported']) assert.ok(files.includes(`/p/s${main}${extra}`), `${main}${extra}`);
  }
});

test('a fresh slot start removes a backup copy the library left', { skip }, async () => {
  const dbPrefix = path.join(await scratchDir('bak', nativeScratch), 'p');
  const backup = `${dbPrefix}_chat.db.bak`;
  await fs.writeFile(backup, randomBytes(64));
  const sx = createNativeSimplex({ dbPrefix, dbKey: randomBytes(32), fresh: true });
  await sx.start();
  await sx.stop();
  await assert.rejects(fs.access(backup));
});

test('native: a room start makes both main files in the half directory, each with its salt when start returns', { skip }, async () => {
  const dir = await halfDir();
  const key = randomBytes(32);
  const sx = createNativeSimplex({ dbPrefix: `${dir}/`, dbKey: key, makeDirectory: false });
  await sx.start();
  try {
    for (const main of MAIN_FILES) {
      const { size } = await fs.stat(path.join(dir, main));
      assert.ok(size >= SALT_BYTES, `${main} is ${size} bytes at start`);
    }
  } finally {
    await sx.stop();
  }
  const names = await fs.readdir(dir);
  for (const name of names) assert.ok(MAIN_FILES.some((main) => name.startsWith(main)), `unexpected entry ${name}`);
  const parent = await fs.readdir(path.dirname(dir));
  assert.deepEqual(parent, ['direct'], 'nothing is made beside the half directory');
});

test('native: salts are not the plain SQLite header, differ per file and survive a reopen under the same key', { skip }, async () => {
  const dir = await halfDir();
  const key = randomBytes(32);
  let sx = createNativeSimplex({ dbPrefix: `${dir}/`, dbKey: key, makeDirectory: false });
  await sx.start();
  const address = await sx.address();
  await sx.stop();
  const before = await Promise.all(MAIN_FILES.map((main) => salt(path.join(dir, main))));
  for (const s of before) assert.notEqual(s.toString('latin1'), 'SQLite format 3\0');
  assert.notDeepEqual(before[0], before[1]);
  sx = createNativeSimplex({ dbPrefix: `${dir}/`, dbKey: key, makeDirectory: false });
  await sx.start();
  assert.equal(await sx.address(), address);
  await sx.stop();
  const again = await Promise.all(MAIN_FILES.map((main) => salt(path.join(dir, main))));
  assert.deepEqual(again, before);
});

test('native: another key is refused and the room\'s files are left as they were', { skip }, async () => {
  const dir = await halfDir();
  const sx = createNativeSimplex({ dbPrefix: `${dir}/`, dbKey: randomBytes(32), makeDirectory: false });
  await sx.start();
  await sx.stop();
  const before = await Promise.all(MAIN_FILES.map((main) => fs.readFile(path.join(dir, main))));
  const other = createNativeSimplex({ dbPrefix: `${dir}/`, dbKey: randomBytes(32), makeDirectory: false });
  await assert.rejects(other.start(), /not a database/);
  const after = await Promise.all(MAIN_FILES.map((main) => fs.readFile(path.join(dir, main))));
  assert.deepEqual(after, before);
});

test('native: the driver runs both halves of a room, each in its own directory under its own key', { skip }, async () => {
  const root = await scratchDir('halves', nativeScratch);
  const driver = createSimplexDriver({ createSimplex: createNativeSimplex });
  const addresses = {};
  for (const half of ['direct', 'tor']) {
    const dir = path.join(root, 'db', 'r', 'b', half);
    await fs.mkdir(dir, { recursive: true });
    const conn = driver.open({
      identity: await driver.mintIdentity(), fresh: true, dataDir: root, slotId: 'r', half,
      database: { dir, key: randomBytes(SIMPLEX_DB_KEY_BYTES) },
    });
    await conn.start();
    await conn.reconcile([]);
    addresses[half] = await conn.address();
    await conn.stop();
    for (const main of MAIN_FILES) await fs.access(path.join(dir, main));
  }
  assert.notEqual(addresses.direct, addresses.tor);
  assert.deepEqual((await fs.readdir(path.join(root, 'db'))), ['r']);
});
