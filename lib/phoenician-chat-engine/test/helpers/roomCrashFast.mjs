import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MODES, baseline, sample, singleFailure, singleStop, stopThenRecoveryStop } from './roomCrash.mjs';

const STOP_STRIDE = 6;
const FAILURE_STRIDE = 12;
const PAIRS = 4;

export function crashTier(platform, flows) {
  flows.forEach((flow, f) => {
    test(`${platform} ${flow}: sampled stops, failures and stop-in-recovery pairs leave a state the next start reads`, async () => {
      const { base, ops, recoveryOps } = await baseline(flow, platform);
      const problems = [];
      for (let k = f % STOP_STRIDE; k < ops; k += STOP_STRIDE) {
        const mode = MODES[(k / STOP_STRIDE | 0) % MODES.length];
        const r = await singleStop(base, flow, k, mode);
        if (r.problem) problems.push(`stop ${k} ${mode}: ${r.problem}`);
      }
      for (let k = (f * 5) % FAILURE_STRIDE; k < ops; k += FAILURE_STRIDE) {
        const r = await singleFailure(base, flow, k, MODES[k % MODES.length]);
        if (r.problem) problems.push(`failure ${k}: ${r.problem}`);
      }
      for (const n of sample(ops * recoveryOps, PAIRS, `${platform} ${flow} fast pairs`)) {
        const [k, j] = [Math.floor(n / recoveryOps), n % recoveryOps];
        const r = await stopThenRecoveryStop(base, flow, k, j, 'torn', 0);
        if (r.problem) problems.push(`pair ${k}/${j}: ${r.problem}`);
      }
      assert.deepEqual(problems, []);
    });
  });
}
