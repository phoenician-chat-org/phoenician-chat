import { CHAIN_SPECS, CLASSES, slotAt } from '../lib/chain.js';

const reachedSeconds = (record, nowSeconds) => Math.max(
  nowSeconds,
  ...CLASSES.map((cls) => record.fsReceive[cls].epoch * CHAIN_SPECS[cls].slotSeconds),
);

const mayStillOpen = (record, entry) => CLASSES.some((cls) => {
  const spec = CHAIN_SPECS[cls];
  return record.fsReceive[cls].first <= slotAt(entry.ts, spec) + spec.aheadSlots;
});

export const wasSeen = (record, id) => record.replayCache.some((entry) => entry.key === id);

export function withSeen(record, id, nowSeconds) {
  const kept = record.replayCache.filter((entry) => mayStillOpen(record, entry));
  return [...kept, { key: id, ts: reachedSeconds(record, nowSeconds) }];
}
