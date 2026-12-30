import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeAvailable, setAddonPath } from '../../src/tox/binding.js';

const BUILT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../build/tox.node');

test('setting the path the addon was loaded from again changes nothing; another path is refused', { skip: process.platform === 'linux' ? false : 'Linux only: the addon loads by an absolute POSIX path' }, async (t) => {
  setAddonPath(BUILT);
  if (!nativeAvailable()) {
    t.skip('build/tox.node not built (npm run build:native, Linux)');
    return;
  }
  assert.doesNotThrow(() => setAddonPath(BUILT));
  assert.throws(() => setAddonPath(`${BUILT}.other`), /already loaded/);
  assert.equal(nativeAvailable(), true);
});
