import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const readme = readFileSync(new URL('../../README.md', import.meta.url), 'utf8').replaceAll('\r\n', '\n');

function onlyBlock(language) {
  const blocks = [...readme.matchAll(new RegExp(`^\`\`\`${language}\\n([\\s\\S]*?)^\`\`\`$`, 'gm'))].map(([, body]) => body);
  assert.equal(blocks.length, 1, `the README has one ${language} block`);
  return blocks[0];
}

test('the README example runs from the top folder and prints what the README shows', () => {
  const run = spawnSync(process.execPath, ['--input-type=module', '-'], { cwd: root, input: onlyBlock('js'), encoding: 'utf8', timeout: 60_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, onlyBlock('text'));
});
