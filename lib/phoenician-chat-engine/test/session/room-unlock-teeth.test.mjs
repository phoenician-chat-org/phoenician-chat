import test from 'node:test';
import assert from 'node:assert/strict';
import { checkEqualIo, checkEqualWork } from '../helpers/roomUnlockBranches.mjs';
import { UNLOCK_VARIANTS, variantUnlock } from '../helpers/roomUnlockVariants.mjs';

for (const [name, { rule, check, options = {} }] of Object.entries(UNLOCK_VARIANTS)) {
  test(`the unlock checks catch an unlock that breaks "${rule}" (${name})`, async () => {
    const createUnlock = await variantUnlock(name);
    const run = check === 'io' ? checkEqualIo : checkEqualWork;
    await assert.rejects(run(1, { ...options, createUnlock, seed: `teeth ${name}` }), assert.AssertionError);
  });
}
