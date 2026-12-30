import { advanceContactChains, isHandshakeComplete } from '../core/contact.js';
import { CHAIN_SPECS, CLASSES, FS_ORIGIN_EPOCH, keyDeletionTime, slotAt } from '../lib/chain.js';
import { lifetimeClass } from '../lib/envelope.js';
import { fail } from './errors.js';

const CLOCK_GUARD_DAYS = 30;
const LONGEST_WAIT_MS = 24 * 60 * 60 * 1000;

const nowSeconds = () => Math.floor(Date.now() / 1000);
const today = () => slotAt(nowSeconds(), CHAIN_SPECS.w);

export function clockHasJumped(record) {
  return isHandshakeComplete(record) && today() - record.fsReceive.w.epoch > CLOCK_GUARD_DAYS;
}

export function requireNoClockJump(record) {
  if (clockHasJumped(record)) fail('CLOCK_JUMPED');
}

export function requireClockPastFirstKeyDay() {
  if (today() < FS_ORIGIN_EPOCH) fail('CLOCK_BEHIND');
}

export function requireSendClockNotBehind(record, lifetimeSeconds) {
  const cls = lifetimeClass(lifetimeSeconds);
  const spec = CHAIN_SPECS[cls];
  if (record.fsSend[cls].epoch - slotAt(nowSeconds(), spec) > spec.aheadSlots) fail('CLOCK_BEHIND');
}

export function withoutDueKeys(record) {
  return advanceContactChains(record, nowSeconds());
}

export function nextKeyDropAt(record) {
  if (!isHandshakeComplete(record)) return null;
  const dropTimes = [record.fsSend, record.fsReceive]
    .flatMap((chains) => CLASSES.map((cls) => keyDeletionTime(chains[cls].first, CHAIN_SPECS[cls]) * 1000));
  return Math.min(...dropTimes, Date.now() + LONGEST_WAIT_MS);
}
