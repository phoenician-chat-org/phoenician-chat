import { DEADLINE_KEY, DEADLINE_NOT_NOW, DEADLINE_GONE, DEADLINE_EXPIRED, deadlinePassed } from '../../js/lib/deadline.js';
import { CHAIN_SPECS, CLASSES, slotAt } from '../../js/lib/chain.js';

export function fakeDeadlineKeys({ nowSeconds }) {
  const keys = new Map();
  const notNow = new Set();
  const asked = [];
  const name = (cls, slot) => `${cls}:${slot}`;
  const store = {
    now: nowSeconds,
    asked,
    make(cls, slot) {
      if (!keys.has(name(cls, slot))) keys.set(name(cls, slot), crypto.getRandomValues(new Uint8Array(32)));
    },
    makeAround(seconds, { behind = true } = {}) {
      for (const cls of CLASSES) {
        const spec = CHAIN_SPECS[cls];
        const at = slotAt(seconds, spec);
        for (let slot = behind ? at - spec.graceSlots : at; slot <= at + spec.leadSlots; slot++) store.make(cls, slot);
      }
    },
    replace(cls, slot) {
      keys.set(name(cls, slot), crypto.getRandomValues(new Uint8Array(32)));
    },
    lose(cls, slot) {
      keys.delete(name(cls, slot));
    },
    block(cls, slot) {
      notNow.add(name(cls, slot));
    },
    blockAll() {
      store.blocked = true;
    },
    unblock() {
      store.blocked = false;
      notNow.clear();
    },
    async ask(cls, slot) {
      asked.push(name(cls, slot));
      if (store.blocked || notNow.has(name(cls, slot))) return { status: DEADLINE_NOT_NOW };
      if (deadlinePassed(cls, slot, store.now)) return { status: DEADLINE_EXPIRED };
      const key = keys.get(name(cls, slot));
      if (!key) return { status: DEADLINE_GONE };
      return { status: DEADLINE_KEY, key: key.slice() };
    },
  };
  store.keys = (cls, slot) => store.ask(cls, slot);
  return store;
}
