import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const snapshotPath = path.join(root, 'test/api/exports.snapshot.json');
const SOURCE_DIRS = ['js/api', 'js/core', 'js/lib', 'js/lib/backends', 'node'];

function sourceFiles() {
  return SOURCE_DIRS.flatMap((dir) => fs.readdirSync(path.join(root, dir))
    .filter((name) => name.endsWith('.js'))
    .map((name) => `${dir}/${name}`)).sort();
}

async function currentExports() {
  const exportsByFile = {};
  for (const file of sourceFiles()) {
    const module = await import(pathToFileURL(path.join(root, file)).href);
    exportsByFile[file] = Object.keys(module).sort();
  }
  return exportsByFile;
}

test('every export a consumer could import is still exported', async () => {
  const current = await currentExports();
  if (process.env.UPDATE_EXPORT_SNAPSHOT === '1') {
    fs.writeFileSync(snapshotPath, `${JSON.stringify(current, null, 2)}\n`);
  }
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  const missing = [];
  for (const [file, names] of Object.entries(snapshot)) {
    if (!current[file]) {
      missing.push(`${file} (file removed)`);
      continue;
    }
    for (const name of names) if (!current[file].includes(name)) missing.push(`${file}: ${name}`);
  }
  assert.deepEqual(missing, []);
});

test('every source file is in the snapshot, so a new module is covered from its first commit', async () => {
  const snapshot = JSON.parse(fs.readFileSync(snapshotPath, 'utf8'));
  assert.deepEqual(sourceFiles().filter((file) => !(file in snapshot)), []);
});
