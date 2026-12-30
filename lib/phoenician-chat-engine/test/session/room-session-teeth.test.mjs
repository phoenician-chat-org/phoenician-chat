import test from 'node:test';
import assert from 'node:assert/strict';
import { sessionChecks } from '../helpers/roomSessionChecks.mjs';
import { SESSION_VARIANTS, variantModules } from '../helpers/roomSessionVariants.mjs';

for (const [name, { rule, check }] of Object.entries(SESSION_VARIANTS)) {
  test(`the session checks catch a session that breaks "${rule}" (${name})`, async () => {
    const checks = sessionChecks(await variantModules(name));
    await assert.rejects(checks[check](), assert.AssertionError);
  });
}
