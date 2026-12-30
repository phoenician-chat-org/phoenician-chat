import { CHAIN_SPECS, CLASSES, keyDeletionTime, slotAt } from './chain.js';
import { DEADLINE_NOT_NOW } from './deadline.js';

export const INBOX_BYTES = 256 * 1024;
export const INBOX_OPENED = 'opened';
export const INBOX_KEEP = DEADLINE_NOT_NOW;
export const INBOX_LOST = 'lost';

export function createInbox() {
  return { entries: [], dropped: 0, expired: 0, lost: 0 };
}

export function inboxShare(capacityBytes, contactCount) {
  if (!Number.isSafeInteger(capacityBytes) || capacityBytes <= 0) throw new RangeError('inbox: invalid capacity');
  if (!Number.isSafeInteger(contactCount) || contactCount < 1) throw new RangeError('inbox: invalid contact count');
  return Math.floor(capacityBytes / contactCount);
}

function usedBy(entries, contact) {
  return entries.reduce((sum, entry) => sum + (entry.contact === contact ? entry.bytes.length : 0), 0);
}

export function inboxAdd(inbox, { contact, arrival, bytes }, { contactCount, capacityBytes = INBOX_BYTES }) {
  if (typeof contact !== 'string' || !Number.isFinite(arrival) || !(bytes instanceof Uint8Array)) throw new TypeError('inbox: invalid entry');
  const share = inboxShare(capacityBytes, contactCount);
  if (bytes.length > share) return { ...inbox, dropped: inbox.dropped + 1 };
  const entries = [...inbox.entries];
  let dropped = inbox.dropped;
  while (usedBy(entries, contact) + bytes.length > share) {
    const oldest = entries.reduce((best, entry, index) => (
      entry.contact === contact && (best < 0 || entry.arrival < entries[best].arrival) ? index : best
    ), -1);
    entries.splice(oldest, 1);
    dropped++;
  }
  entries.push({ contact, arrival, bytes });
  return { ...inbox, entries, dropped };
}

export function arrivalTrialOrder(arrivalSeconds, lastClass = 'd') {
  if (!Number.isFinite(arrivalSeconds)) throw new RangeError('inbox: invalid arrival');
  const order = [];
  for (const cls of [lastClass, ...['d', 'h', 'w'].filter((other) => other !== lastClass)]) {
    const spec = CHAIN_SPECS[cls];
    const at = slotAt(arrivalSeconds, spec);
    for (let slot = at + spec.aheadSlots; slot >= at - spec.graceSlots; slot--) order.push({ class: cls, slot });
  }
  return order;
}

export function arrivalExpired(arrivalSeconds, nowSeconds) {
  return CLASSES.every((cls) => {
    const spec = CHAIN_SPECS[cls];
    return keyDeletionTime(slotAt(arrivalSeconds, spec) + spec.aheadSlots, spec) <= nowSeconds;
  });
}

export function openedTooLate(cls, slot, nowSeconds) {
  return keyDeletionTime(slot, CHAIN_SPECS[cls]) <= nowSeconds;
}

export async function inboxRetry(inbox, nowSeconds, tryOpen) {
  if (!Number.isFinite(nowSeconds)) throw new RangeError('inbox: invalid time');
  const entries = [];
  const opened = [];
  let { expired, lost } = inbox;
  for (const entry of inbox.entries) {
    if (arrivalExpired(entry.arrival, nowSeconds)) {
      expired++;
      continue;
    }
    const result = await tryOpen(entry, arrivalTrialOrder(entry.arrival));
    if (result?.status === INBOX_OPENED) {
      if (openedTooLate(result.class, result.slot, nowSeconds)) expired++;
      else opened.push({ entry, result });
    } else if (result?.status === INBOX_LOST && result.expired === true) {
      expired++;
    } else if (result?.status === INBOX_LOST) {
      lost++;
    } else {
      entries.push(entry);
    }
  }
  return { inbox: { ...inbox, entries, expired, lost }, opened };
}
