import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  INBOX_BYTES, INBOX_OPENED, INBOX_LOST, INBOX_KEEP,
  createInbox, inboxShare, inboxAdd, arrivalTrialOrder, arrivalExpired, openedTooLate, inboxRetry,
} from '../../js/lib/inbox.js';
import { CHAIN_SPECS, FS_EPOCH_SECONDS, MAX_TRIAL_DECRYPTS, slotAt, keyDeletionTime } from '../../js/lib/chain.js';

const NOW = 20800 * FS_EPOCH_SECONDS + 5 * 3600 + 123;
const HOUR = 3600;

const bytesOf = (length, fill = 1) => new Uint8Array(length).fill(fill);

test('each contact gets an equal share of a fixed inbox', () => {
  assert.equal(INBOX_BYTES, 256 * 1024);
  assert.equal(inboxShare(1000, 4), 250);
  assert.throws(() => inboxShare(1000, 0), RangeError);
});

test('a full share drops that contact\'s own oldest entry first, counted; others keep theirs', () => {
  let inbox = createInbox();
  const limits = { contactCount: 2, capacityBytes: 200 };
  inbox = inboxAdd(inbox, { contact: 'b', arrival: NOW, bytes: bytesOf(90, 9) }, limits);
  for (let i = 0; i < 4; i++) inbox = inboxAdd(inbox, { contact: 'a', arrival: NOW + i, bytes: bytesOf(40, i) }, limits);
  assert.equal(inbox.dropped, 2);
  assert.deepEqual(inbox.entries.filter((e) => e.contact === 'a').map((e) => e.arrival), [NOW + 2, NOW + 3]);
  assert.equal(inbox.entries.filter((e) => e.contact === 'b').length, 1);
});

test('an entry larger than a share is dropped and counted, and nothing else moves', () => {
  const inbox = inboxAdd(createInbox(), { contact: 'a', arrival: NOW, bytes: bytesOf(300) }, { contactCount: 1, capacityBytes: 200 });
  assert.equal(inbox.entries.length, 0);
  assert.equal(inbox.dropped, 1);
});

test('candidate slots come from the arrival time, within the trial limit', () => {
  const order = arrivalTrialOrder(NOW - 5 * HOUR);
  assert.ok(order.length <= MAX_TRIAL_DECRYPTS);
  const spec = CHAIN_SPECS.d;
  const slots = order.filter((entry) => entry.class === 'd').map((entry) => entry.slot);
  assert.equal(slots[0], slotAt(NOW - 5 * HOUR, spec) + spec.aheadSlots);
  assert.equal(slots.at(-1), slotAt(NOW - 5 * HOUR, spec) - spec.graceSlots);
  assert.equal(order[0].class, 'd');
});

test('the expiry check uses the real time, never the arrival time', () => {
  const spec = CHAIN_SPECS.h;
  const slot = slotAt(NOW, spec);
  assert.equal(openedTooLate('h', slot, keyDeletionTime(slot, spec) - 1), false);
  assert.equal(openedTooLate('h', slot, keyDeletionTime(slot, spec)), true);
  assert.equal(arrivalExpired(NOW, NOW + HOUR), false);
  assert.equal(arrivalExpired(NOW, NOW + 30 * FS_EPOCH_SECONDS), true);
});

test('retry keeps "not now", opens what is in time, and drops late or lost texts, counted', async () => {
  let inbox = createInbox();
  const limits = { contactCount: 1 };
  for (const arrival of [NOW, NOW + 1, NOW + 2, NOW + 3]) inbox = inboxAdd(inbox, { contact: 'a', arrival, bytes: bytesOf(10) }, limits);
  inbox = inboxAdd(inbox, { contact: 'a', arrival: NOW - 40 * FS_EPOCH_SECONDS, bytes: bytesOf(10) }, limits);
  const spec = CHAIN_SPECS.h;
  const slot = slotAt(NOW, spec);
  const later = keyDeletionTime(slot, spec);
  const outcomes = {
    [NOW]: { status: INBOX_OPENED, class: 'h', slot },
    [NOW + 1]: { status: INBOX_OPENED, class: 'w', slot: slotAt(NOW, CHAIN_SPECS.w) },
    [NOW + 2]: { status: INBOX_LOST },
    [NOW + 3]: { status: INBOX_KEEP },
  };
  const tried = [];
  const { inbox: after, opened } = await inboxRetry(inbox, later, async (entry, order) => {
    tried.push(entry.arrival);
    assert.deepEqual(order, arrivalTrialOrder(entry.arrival));
    return outcomes[entry.arrival];
  });
  assert.equal(tried.includes(NOW - 40 * FS_EPOCH_SECONDS), false);
  assert.deepEqual(opened.map(({ entry }) => entry.arrival), [NOW + 1]);
  assert.deepEqual(after.entries.map((entry) => entry.arrival), [NOW + 3]);
  assert.equal(after.expired, 2);
  assert.equal(after.lost, 1);
});
