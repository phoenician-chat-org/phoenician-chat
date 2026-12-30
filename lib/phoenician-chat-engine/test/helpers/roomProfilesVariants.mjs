import assert from 'node:assert/strict';
import { RoomUnlockError, refusalOf, unlockBoth } from '../../src/session/roomProfiles.js';

const CASES = Object.freeze([
  { slot: 'reject', room: 'wrong', want: 'reject' },
  { slot: 'normal', room: 'wrong', want: 'slot' },
  { slot: 'duress', room: 'wrong', want: 'slot' },
  { slot: 'reject', room: 'open', want: 'room' },
  { slot: 'normal', room: 'open', want: 'room' },
  { slot: 'reject', room: 'corrupt', want: 'refused' },
  { slot: 'normal', room: 'reboot', want: 'refused' },
  { slot: 'duress', room: 'error', want: 'refused' },
  { slot: 'normal', room: 'unwritable', want: 'refused' },
]);

export async function checkUnlockOrder(compose = unlockBoth) {
  for (const c of CASES) {
    const calls = [];
    const run = compose('pin', {
      async scanSlots() {
        calls.push('scan');
        return { outcome: c.slot };
      },
      async attemptRoom() {
        calls.push('room');
        return c.room === 'open' ? { screen: 'open', session: { room: true } } : { screen: c.room };
      },
      async openSlot(decision) {
        calls.push('openSlot');
        return { outcome: decision.outcome, session: { slot: true } };
      },
    });
    const where = `${c.slot}/${c.room}`;
    if (c.want === 'refused') {
      await assert.rejects(run, (err) => err instanceof RoomUnlockError && err.code === refusalOf(c.room).code, where);
      assert.deepEqual(calls, ['scan', 'room'], where);
      continue;
    }
    const result = await run;
    if (c.want === 'reject') assert.deepEqual(result, { outcome: 'reject' }, where);
    if (c.want === 'room') assert.equal(result.session.room, true, where);
    if (c.want === 'slot') assert.equal(result.session.slot, true, where);
    assert.deepEqual(calls, c.want === 'slot' ? ['scan', 'room', 'openSlot'] : ['scan', 'room'], where);
  }
}

export const UNLOCK_ORDER_VARIANTS = Object.freeze({
  async roomFirst(pin, { scanSlots, attemptRoom, openSlot }) {
    const room = await attemptRoom(pin);
    const decision = await scanSlots(pin);
    if (room?.session) return { outcome: 'open', session: room.session, room: true };
    const refusal = refusalOf(room.screen);
    if (refusal) throw refusal;
    return decision.outcome === 'reject' ? { outcome: 'reject' } : openSlot(decision);
  },
  async noRoomAfterSlotMatch(pin, { scanSlots, attemptRoom, openSlot }) {
    const decision = await scanSlots(pin);
    if (decision.outcome !== 'reject') return openSlot(decision);
    const room = await attemptRoom(pin);
    if (room?.session) return { outcome: 'open', session: room.session, room: true };
    const refusal = refusalOf(room.screen);
    if (refusal) throw refusal;
    return { outcome: 'reject' };
  },
  async slotOverRefusal(pin, { scanSlots, attemptRoom, openSlot }) {
    const decision = await scanSlots(pin);
    const room = await attemptRoom(pin);
    if (room?.session) return { outcome: 'open', session: room.session, room: true };
    if (decision.outcome !== 'reject') return openSlot(decision);
    const refusal = refusalOf(room.screen);
    if (refusal) throw refusal;
    return { outcome: 'reject' };
  },
  async slotOverRoom(pin, { scanSlots, attemptRoom, openSlot }) {
    const decision = await scanSlots(pin);
    const room = await attemptRoom(pin);
    if (decision.outcome !== 'reject') return openSlot(decision);
    if (room?.session) return { outcome: 'open', session: room.session, room: true };
    const refusal = refusalOf(room.screen);
    if (refusal) throw refusal;
    return { outcome: 'reject' };
  },
});
