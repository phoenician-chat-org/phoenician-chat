import { createHash } from 'node:crypto';
import {
  ROOM_BLOCK_BYTES, ROOM_CELL_COUNT, ROOM_CELL_STATE, ROOM_DRAW_LABELS, ROOM_MODE,
  blockPosition, cellBlockIndex, commitRecords, decodeCellKeyTable, decodeRoomState, drawCellKeys, drawSeed, drawValue,
  duressS, encodeCellKeyTable, encodeRoomState, moveCellKeys, nextCellKeys, openCellBlock, passOwed, pinKeys,
  regionLayout, trialOpenRecords,
} from '../../lib/phoenician-core/js/lib/room.js';
import { concatBytes, equalBytes, utf8Bytes, utf8Text } from '../../lib/phoenician-core/js/lib/bytes.js';
import { createRoomStore, linuxRoomKeys, newRoomPred, RoomStoreError } from '../../src/session/roomStore.js';
import { FakeDisk, fakeRoomFiles, Stop } from './roomFakeFs.mjs';
import { fakeAndroidKeys, recordingFiles, recordingKeys } from './roomKeys.mjs';

export const SMALL_LAYOUT = regionLayout({ stateBlocks: 2, cellCount: 3, cellBlocks: 1, spares: 2, cursorEvery: 2 });
export const SMALL_SECTIONS = Object.freeze([
  Object.freeze({ name: 'cells', bytes: 8192 }),
  Object.freeze({ name: 'flags', bytes: 64 }),
  Object.freeze({ name: 'history', bytes: 4096 }),
]);
const L = ROOM_DRAW_LABELS;

export function seeded(seed) {
  let n = 0;
  return (length) => {
    const out = new Uint8Array(length);
    for (let at = 0; at < length; at += 32) {
      out.set(createHash('sha256').update(`${seed}:${n++}`).digest().subarray(0, Math.min(32, length - at)), at);
    }
    return out;
  };
}

export const pinA = (pin) => new Uint8Array(createHash('sha256').update(`pin:${pin}`).digest());

async function freshTable(D) {
  const seed = seeded(Buffer.from(await drawValue(D, 'v1 fresh')).toString('hex'));
  return Array.from({ length: ROOM_CELL_COUNT }, () => ({ id: seed(16), current: seed(32), next: seed(32), state: ROOM_CELL_STATE.free }));
}

export function encodeState({ table, history = '', flags = new Uint8Array(0) }, layout) {
  return encodeRoomState({ cells: encodeCellKeyTable(table), flags, history: utf8Bytes(history) },
    { sections: SMALL_SECTIONS, stateBlocks: layout.stateBlocks });
}

export function decodeState(content, layout) {
  const { ok, sections } = decodeRoomState(content, { sections: SMALL_SECTIONS, stateBlocks: layout.stateBlocks });
  return { ok, table: decodeCellKeyTable(sections.cells.length ? sections.cells : new Uint8Array(ROOM_CELL_COUNT * 81)), history: utf8Text(sections.history), flags: sections.flags };
}

export async function genState(D, layout, clockTag = 'clock') {
  return encodeState({ table: await freshTable(D), flags: (await drawValue(D, L.fresh, 32)).slice(0, 16), history: `gen ${clockTag}` }, layout);
}

export class World {
  constructor({ platform = 'linux', layout = SMALL_LAYOUT, seed = 'world', disk = null, keys = null, createStore = createRoomStore, files = null, keysLayer = undefined } = {}) {
    this.createStore = createStore;
    this.files = files;
    this.platform = platform;
    this.layout = layout;
    this.seed = seed;
    this.disk = disk ?? new FakeDisk();
    this.keys = keys ?? (platform === 'android' ? fakeAndroidKeys(this.disk, { seed: `${seed} keys`, layer: keysLayer }) : linuxRoomKeys());
    this.random = seeded(`${seed} os`);
    this.log = null;
    this.count = null;
    this.databaseCheck = null;
    this.store = null;
  }

  clone(seed = `${this.seed}+`) {
    const disk = this.disk.clone();
    const keys = this.platform === 'android' ? this.keys.cloneFor(disk, `${seed} keys`) : this.keys;
    const w = new World({ platform: this.platform, layout: this.layout, seed, disk, keys, createStore: this.createStore });
    return w;
  }

  newProcess() {
    const files = recordingFiles(this.files ?? fakeRoomFiles(this.disk), () => this.log);
    const keys = recordingKeys(this.keys, () => this.log);
    this.filesLayer = files;
    this.store = this.createStore({
      files, keys, layout: this.layout, minFree: 0, bootId: async () => this.disk.bootId(),
      random: (n) => this.random(n), count: this.count ?? undefined,
    });
    return this.store;
  }

  async start() {
    const store = this.newProcess();
    return store.start();
  }

  async create(id, pin) {
    const st = await this.start();
    if (st.status !== 'ok') return { screen: st.status };
    const A = pinA(pin);
    const D = await drawSeed({ D0: this.random(64), A });
    const sid = await drawValue(D, L.sid, 16);
    const pred = await newRoomPred(D);
    const rho = this.random(1)[0] & 1;
    const position = this.random(1)[0] & 1;
    const { records, own } = await commitRecords({ keys: await pinKeys(A), D, position, keepOther: 0, rho, S: this.random(256), sid, pred });
    const content = await genState(D, this.layout, 'create');
    await this.store.create(id, {
      D, salt: this.random(32), sid, records, content, rho: own.rho, slotP: own.slotP, vP: own.vP, M: own.M,
    });
    return { screen: 'created' };
  }

  async remove(id) {
    const st = await this.start();
    if (st.status !== 'ok') return { screen: st.status };
    await this.store.remove(id);
    return { screen: 'removed' };
  }

  async match(pin, st) {
    const keys = await pinKeys(pinA(pin));
    for (const id of st.ids) {
      const read = await this.store.read(id);
      if (!read.readable) continue;
      const trial = await trialOpenRecords({
        keys, current: read.current,
        slots: read.slots.map((slot, j) => ({ sid: slot.sid, pred: slot.pred, records: read.bodies[j].records })),
      });
      if (trial.matched) return { read, trial, keys };
    }
    return null;
  }

  async unlock(pin, { duressPin = null, history = null } = {}) {
    const st = await this.start();
    if (st.status !== 'ok') return { screen: st.status };
    const found = await this.match(pin, st);
    if (!found) return { screen: 'wrong' };
    const { read, trial, keys } = found;
    const own = trial.fields;
    const cur = read.slots[read.current];
    const records0 = read.bodies[read.current].records;
    const A = pinA(pin);
    const D = await drawSeed({ D0: this.random(64), A, nonces: concatBytes(records0[0].subarray(0, 24), records0[1].subarray(0, 24)) });
    await this.store.resync(read);
    const states = await this.store.readStates(read, { M: own.M, vP: own.vP, rho: own.rho, slotP: own.slotP });
    const owed = passOwed(read.cells[read.counting]);
    const fresh = own.mode === ROOM_MODE.freshAtOpen;
    const genContent = await genState(D, this.layout, 'unlock');
    const kept = fresh ? { ok: 1, content: genContent } : owed ? states.stage : states.region;
    if (!kept.ok) return { screen: 'corrupt' };
    const state = decodeState(kept.content, this.layout);
    const table = nextCellKeys({ table: state.table, drawn: await drawCellKeys(D), passOwed: owed && !fresh });
    const moved = moveCellKeys(table, await Promise.all(Array.from({ length: ROOM_CELL_COUNT }, (_, i) => drawValue(D, `test moved ${i}`))));
    const nextHistory = history ?? state.history;
    const sid = await drawValue(D, L.sid, 16);
    let keepOther = fresh ? 0 : own.keepOther;
    let S = own.S;
    if (duressPin) {
      const dk = await pinKeys(pinA(duressPin));
      keepOther = 1;
      S = duressS({ KEK: dk.KEK, KC: dk.KC, M: this.random(32), rho: this.random(1)[0] & 1, fill: this.random(158) });
    }
    const { records, own: own2 } = await commitRecords({ keys, D, position: trial.position, keepOther, rho: own.rho, S, sid, pred: cur.sid });
    const result = await this.store.commit(read, {
      D, sid, records, table,
      stageContent: encodeState({ table, history: nextHistory, flags: state.flags }, this.layout),
      regionContent: encodeState({ table: moved, history: nextHistory, flags: state.flags }, this.layout),
      open: { M: own.M, vP: own.vP }, seal: { M: own2.M, rho: own2.rho, slotP: own2.slotP, vP: own2.vP },
      databaseCheck: this.databaseCheck ? (marked) => this.databaseCheck({ fresh, files: this.filesLayer, marked, id: read.id }) : null,
    });
    const session = {
      id: read.id, pin, keys, position: trial.position, M: own2.M, rho: own2.rho, slotP: own2.slotP, vP: own2.vP,
      keepOther, S: own2.S, table: moved, history: nextHistory, flags: state.flags,
    };
    return { screen: fresh ? 'fresh' : 'room', history: nextHistory, damagedCells: result.damagedCells, session };
  }

  async save(session, { history, cellText = null }) {
    const read = await this.store.read(session.id);
    if (!read.readable) return { saved: false };
    const trial = await trialOpenRecords({
      keys: session.keys, current: read.current,
      slots: read.slots.map((slot, j) => ({ sid: slot.sid, pred: slot.pred, records: read.bodies[j].records })),
    });
    if (!trial.matched || !equalBytes(trial.fields.M, session.M) || trial.fields.slotP !== session.slotP) return { saved: false };
    const cur = read.slots[read.current];
    const records0 = read.bodies[read.current].records;
    const D = await drawSeed({ D0: this.random(64), A: pinA(session.pin), nonces: concatBytes(records0[0].subarray(0, 24), records0[1].subarray(0, 24)) });
    const table = session.table.map((e) => ({ ...e }));
    const newCells = [];
    if (cellText != null) {
      const cell = table.findIndex((e, i) => i < this.layout.cellCount && e.state === ROOM_CELL_STATE.free);
      const key = await drawValue(D, 'test cell key', 32);
      const id = await drawValue(D, 'test cell id', 16);
      newCells.push({ cell, id, key, payloads: Array.from({ length: this.layout.cellBlocks }, (_, k) => utf8Bytes(`${cellText} ${k}`)) });
      table[cell] = { id, current: key, next: await drawValue(D, 'test cell next', 32), state: ROOM_CELL_STATE.referenced };
    }
    const sid = await drawValue(D, L.sid, 16);
    const { records, own } = await commitRecords({
      keys: session.keys, D, position: session.position, keepOther: session.keepOther, rho: session.rho, S: session.S,
      sid, pred: cur.sid, M: session.M, slotP: 1 - session.slotP,
    });
    await this.store.sessionCommit(read, {
      D, sid, records, content: encodeState({ table, history, flags: session.flags }, this.layout),
      table: session.table, M: session.M, rho: session.rho, slotP: session.slotP, vP: own.vP, newCells,
    });
    Object.assign(session, { slotP: own.slotP, vP: own.vP, table, history });
    return { saved: true };
  }

  async cellTexts(session) {
    const read = await this.store.read(session.id);
    const cell = read.cells[read.counting];
    const out = [];
    for (let c = 0; c < this.layout.cellCount; c += 1) {
      const entry = session.table[c];
      if (entry.state !== ROOM_CELL_STATE.referenced) continue;
      const texts = [];
      for (let k = 0; k < this.layout.cellBlocks; k += 1) {
        const index = cellBlockIndex(this.layout, c, k);
        const position = blockPosition({ direction: cell.direction, next: cell.next, owed: passOwed(cell) }, this.layout, index);
        const block = this.disk.read(`rooms/${session.id}/r${session.rho}`, position * ROOM_BLOCK_BYTES, ROOM_BLOCK_BYTES);
        const payload = await openCellBlock({ cellKey: entry.current, id: entry.id, index, block });
        texts.push(payload ? utf8Text(payload.subarray(0, payload.indexOf(0) < 0 ? payload.length : payload.indexOf(0))) : null);
      }
      out.push(texts.join('|'));
    }
    return out;
  }
}

export async function settle(run) {
  try {
    return { value: await run() };
  } catch (err) {
    if (err instanceof Stop) return { stopped: true, err };
    if (err?.name === 'RoomStoreError') return { failed: true, err };
    throw err;
  }
}
