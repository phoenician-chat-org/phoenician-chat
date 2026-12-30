#!/usr/bin/env node
// Usage: node scripts/smoke-package.mjs --addon ABS_PATH [--js-root DIR]

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const { values } = parseArgs({ options: { addon: { type: 'string' }, 'js-root': { type: 'string' } } });
if (!values.addon) {
  console.error('usage: smoke-package.mjs --addon ABS_PATH [--js-root DIR]');
  process.exit(2);
}
const jsRoot = path.resolve(values['js-root'] ?? path.join(import.meta.dirname, '..'));
const { setAddonPath, createNativeSimplex } = await import(
  pathToFileURL(path.join(jsRoot, 'src/simplex/binding.js')).href
);

const deadline = setTimeout(() => {
  console.error('smoke: timed out');
  process.exit(1);
}, 120_000);

setAddonPath(path.resolve(values.addon));
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-smoke-'));
const dbPrefix = path.join(dir, 'p');
const key = randomBytes(32);
const started = Date.now();
try {
  const first = createNativeSimplex({ dbPrefix, dbKey: key, fresh: true });
  await first.start();
  console.log(`smoke: libsimplex opened a new database in ${Date.now() - started} ms from ${values.addon}`);
  await first.stop();

  const again = createNativeSimplex({ dbPrefix, dbKey: key });
  await again.start();
  await again.stop();

  let refused = false;
  try {
    await createNativeSimplex({ dbPrefix, dbKey: randomBytes(32) }).start();
  } catch (err) {
    refused = /not a database/.test(err.message);
  }
  if (!refused) throw new Error('a wrong database key was not refused');

  const header = fs.readFileSync(`${dbPrefix}_chat.db`).subarray(0, 16).toString('latin1');
  if (header === 'SQLite format 3\0') throw new Error('the database is not encrypted');
  console.log('smoke: reopen with the key, refuse another key, encrypted file: ok');
} finally {
  clearTimeout(deadline);
  fs.rmSync(dir, { recursive: true, force: true });
}
