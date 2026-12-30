import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nativeAvailable, setAddonPath } from '../../src/simplex/binding.js';

const BUILT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../build/simplex.node');

test('setting the path the addon was loaded from again changes nothing; another path is refused', { skip: process.platform === 'linux' ? false : 'Linux only: the addon loads by an absolute POSIX path' }, async (t) => {
  setAddonPath(BUILT);
  if (!nativeAvailable()) {
    t.skip('addon not built (scripts/fetch-libsimplex.sh && npm run build:native)');
    return;
  }
  assert.doesNotThrow(() => setAddonPath(BUILT));
  assert.throws(() => setAddonPath(`${BUILT}.other`), /already loaded/);
  assert.equal(nativeAvailable(), true);
});
