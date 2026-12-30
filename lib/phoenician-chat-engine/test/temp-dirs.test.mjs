import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { tempDir } from './helpers.mjs';

const HELPERS = new URL('./helpers.mjs', import.meta.url).href;
const HELPER_DIR = fileURLToPath(new URL('./helpers/', import.meta.url));

test('a temp dir from tempDir or tempDirSync is gone when its test file ends', async () => {
  const work = await tempDir();
  const probe = path.join(work, 'probe.test.mjs');
  const record = path.join(work, 'made.json');
  fs.writeFileSync(probe, `import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import { tempDir, tempDirSync } from ${JSON.stringify(HELPERS)};
test('makes two', async () => {
  const made = [tempDirSync('probe-variant-'), await tempDir()];
  for (const dir of made) fs.writeFileSync(path.join(dir, 'file'), 'x');
  fs.writeFileSync(${JSON.stringify(record)}, JSON.stringify(made));
});
`);
  const { NODE_TEST_CONTEXT, ...env } = process.env;
  await promisify(execFile)(process.execPath, [probe], { env });
  const made = JSON.parse(fs.readFileSync(record, 'utf8'));
  assert.equal(made.length, 2);
  for (const dir of made) assert.equal(fs.existsSync(dir), false, dir);
});

test('no test helper makes a temp dir that nothing removes', () => {
  for (const name of fs.readdirSync(HELPER_DIR).filter((n) => n.endsWith('.mjs'))) {
    assert.doesNotMatch(fs.readFileSync(path.join(HELPER_DIR, name), 'utf8'), /mkdtemp/, name);
  }
});
