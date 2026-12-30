import { bytesFrom } from './roomReference.mjs';

export const HEAD_EVENTS = Object.freeze(['stop before head', 'head torn', 'head lands, stop before scrub', 'head lands, scrub torn', 'head and scrub land']);
export const CURSOR_EVENTS = Object.freeze([
  'commit: stop before owe', 'commit: owe torn', 'commit: owe lands, stop before head', 'commit: owe and head land',
  'pass write: stop', 'pass write: torn', 'pass write: lands',
]);
export const PASS = Object.freeze({ blocks: 4, every: 2 });
const DONE = 2;
const FINISH = 0;

export function* sequences(events, maxLength = 3) {
  for (let length = 1; length <= maxLength; length += 1) {
    const total = events.length ** length;
    for (let n = 0; n < total; n += 1) {
      const picked = [];
      for (let k = 0, rest = n; k < length; k += 1, rest = Math.floor(rest / events.length)) picked.push(events[rest % events.length]);
      yield picked;
    }
  }
}

const invalid = () => ({ valid: false });

export function headRun(events) {
  const id = (k) => bytesFrom(`head ${events.join('|')} ${k}`, 16);
  let fresh = 0;
  const slots = [{ valid: true, sid: id(fresh++), pred: id('create pred') }, invalid()];
  let truth = 0;
  const steps = [];
  for (const event of events) {
    const target = 1 - truth;
    const written = { valid: true, sid: id(fresh++), pred: slots[truth].sid };
    if (event === 'head torn') slots[target] = invalid();
    if (event.startsWith('head lands') || event === 'head and scrub land') {
      slots[target] = written;
      if (event !== 'head lands, stop before scrub') slots[truth] = invalid();
      truth = target;
    }
    steps.push({ event, slots: slots.map((s) => ({ ...s })), expected: truth });
  }
  return steps;
}

function passStep({ phase, direction, next }) {
  if (next + PASS.every < PASS.blocks) return { phase, direction, next: next + PASS.every };
  return { phase: DONE, direction: 1 - direction, next: 0 };
}

export function cursorRun(events) {
  const id = (k) => bytesFrom(`cursor ${events.join('|')} ${k}`, 16);
  let fresh = 0;
  let fsid = id('fsid 0');
  const cells = [{ valid: true, cid: id(fresh++), pred: id('create pred'), owe: fsid, phase: DONE, direction: 0, next: 0 }, invalid()];
  let truth = 0;
  const steps = [];
  for (const event of events) {
    const counting = cells[truth];
    const target = 1 - truth;
    const write = (fields) => ({ valid: true, cid: id(fresh++), pred: counting.cid, ...fields });
    if (event.startsWith('commit')) {
      const sid = id(`sid ${fresh}`);
      const fields = counting.phase !== DONE
        ? { owe: sid, phase: counting.phase, direction: counting.direction, next: counting.next }
        : { owe: sid, phase: FINISH, direction: counting.direction, next: 0 };
      if (event === 'commit: owe torn') cells[target] = invalid();
      if (event === 'commit: owe lands, stop before head' || event === 'commit: owe and head land') cells[target] = write(fields);
      if (event === 'commit: owe and head land') {
        fsid = sid;
        truth = target;
      }
    } else if (counting.phase !== DONE) {
      if (event === 'pass write: torn') cells[target] = invalid();
      if (event === 'pass write: lands') {
        cells[target] = write({ owe: fsid, ...passStep(counting) });
        truth = target;
      }
    }
    steps.push({ event, cells: cells.map((c) => ({ ...c })), fsid, expected: truth });
  }
  return steps;
}
