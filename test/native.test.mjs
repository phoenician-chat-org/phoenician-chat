import test from 'node:test';
import assert from 'node:assert/strict';
import { brandDrivers } from '../lib/phoenician-chat-engine/desktop/brand.js';
import { nativeAvailable as toxNativeAvailable } from '../lib/tox-phoenician/src/tox/binding.js';
import { nativeAvailable as simplexNativeAvailable } from '../lib/simplex-phoenician/src/simplex/binding.js';
import { PHOENICIAN_BRAND } from '../src/brand.js';
import { tempDir } from './helpers.mjs';

const skip = toxNativeAvailable() && simplexNativeAvailable() ? false
  : 'native addons not built (npm run build:native in lib/tox-phoenician; scripts/fetch-libsimplex.sh && npm run build:native in lib/simplex-phoenician, Linux)';

test('the brand builds both drivers over their native libraries and each mints an identity', { skip }, async () => {
  const drivers = brandDrivers(PHOENICIAN_BRAND, { dataDir: await tempDir(), network: {} });
  assert.deepEqual(drivers.map((d) => d.id), ['simplex', 'tox']);
  for (const driver of drivers) {
    const identity = await driver.mintIdentity();
    assert.ok(identity, driver.id);
  }
});
