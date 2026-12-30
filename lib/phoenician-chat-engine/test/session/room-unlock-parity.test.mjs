import test from 'node:test';
import { checkEqualIo, checkEqualWork } from '../helpers/roomUnlockBranches.mjs';

for (const containers of [1, 2, 3]) {
  const rooms = `${containers} container${containers > 1 ? 's' : ''}`;
  for (const duressRho of ['same', 'other']) {
    const where = `duress region ${duressRho === 'same' ? 'the same as' : 'other than'} the real one`;
    test(`the order of the reads, writes, syncs and key calls of an unlock (${rooms}, ${where})`, async () => {
      await checkEqualIo(containers, { duressRho });
    });

    test(`the order of the core work of an unlock (${rooms}, ${where})`, async () => {
      await checkEqualWork(containers, { duressRho });
    });
  }
}
