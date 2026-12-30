import test from 'node:test';
import assert from 'node:assert/strict';
import { DEVICE_VARIANTS, variantModule } from '../helpers/deviceVariants.mjs';
import {
  checkCreateJudgement, checkEqualKeystoreCalls, checkFailureEndsAttempt, checkLostIsGone, checkMarkBeforeKey,
  checkOneDeletePerCall, checkResetKeepsTimeOnFailedDelete, checkResetKeepsTimeOnFalseDelete, checkStopsInReset, checkStopsInTend, checkUnwrapTyped,
} from '../helpers/deviceChecks.mjs';

const TEETH = [
  ['unwrapFailureAsDecoy', 'the typed unwrap check', checkUnwrapTyped],
  ['skippedDecoyDelete', 'the one-delete check', checkOneDeletePerCall],
  ['missingKhAsInvalidSlot', 'the failed-attempt check', checkFailureEndsAttempt],
  ['callOnSecretBit', 'the Keystore call order check', async (mod) => { for (const v of ['', ' b']) await checkEqualKeystoreCalls(mod, v); }],
  ['getOrGenerateKh', 'the create check', checkCreateJudgement],
  ['absentIsMade', 'the lost-key check', checkLostIsGone],
  ['keyBeforeMark', 'the mark-before-key check', checkMarkBeforeKey],
  ['keyBeforeMarkOverwrites', 'the Linux stop-in-a-tend check', (mod) => checkStopsInTend(mod, { platforms: ['linux'], modes: ['landed'] })],
  ['removesLiveKeys', 'the stop-in-a-tend check', (mod) => checkStopsInTend(mod, { modes: ['landed'] })],
  ['resetLowersTimeFirst', 'the stop-in-a-reset check', (mod) => checkStopsInReset(mod, { modes: ['landed'] })],
  ['resetIgnoresFailedDelete', 'the failed-delete check', checkResetKeepsTimeOnFailedDelete],
  ['resetTrustsDeleteCount', 'the false-delete check', checkResetKeepsTimeOnFalseDelete],
];

for (const [name, id, check] of TEETH) {
  test(`${id} fails on a copy where ${DEVICE_VARIANTS[name].rule} is broken (${name})`, async () => {
    await assert.rejects(check(await variantModule(name)), assert.AssertionError);
  });
}
