import {
  ROOM_CELL_STATE, ROOM_DRAW_LABELS, cellBlockIndex, commitRecords, drawSeed, drawValue, duressS, pinKeys, regionLayout,
} from '../../lib/phoenician-core/js/lib/room.js';
import { DEFAULT_KDF, stretchSecret } from '../../lib/phoenician-core/js/lib/kdf.js';
import { concatBytes, utf8Bytes } from '../../lib/phoenician-core/js/lib/bytes.js';
import { createRoomStore } from '../../src/session/roomStore.js';
import { linuxDeviceKeys } from '../../src/session/deviceKeys.js';
import { createRoomUnlock } from '../../src/session/roomUnlock.js';
import {
  ROOM_DATABASE_FILES, encodePackedRoomSession, openRoomSession, packRoomSession,
} from '../../src/session/roomState.js';
import { databaseDir, liveDatabaseSet, recordDatabaseSalts } from '../../src/session/roomDatabases.js';
import { seedSealedClassChains } from '../../lib/phoenician-core/js/lib/chain.js';
import { fakeDeadlineKeys } from '../../lib/phoenician-core/test/helpers/deadlineKeys.mjs';
import { FakeDisk, fakeRoomFiles } from './roomFakeFs.mjs';
import { fakeAndroidKeys, recordingFiles, recordingKeys } from './roomKeys.mjs';
import { seeded } from './roomDriver.mjs';

export const UNLOCK_LAYOUT = regionLayout({ stateBlocks: 32, cellCount: 3, cellBlocks: 1, spares: 2, cursorEvery: 2 });
export const TEST_KDF = Object.freeze({ ...DEFAULT_KDF, m: 8, t: 1 });
export const CLOCK = 1_797_000_000;
export const DAY = 86_400;
export const DRIVERS = Object.freeze(['tox', 'simplex']);
const L = ROOM_DRAW_LABELS;

export class UnlockWorld {
  constructor({
    seed = 'unlock', disk = null, createUnlock = createRoomUnlock, android = false, keystore = null, crypto = undefined,
  } = {}) {
    this.seed = seed;
    this.crypto = crypto;
    this.disk = disk ?? new FakeDisk();
    this.createUnlock = createUnlock;
    this.android = android;
    this.keystore = android ? (keystore ?? fakeAndroidKeys(this.disk, { seed: `${seed} keystore` }).keystore) : null;
    this.random = seeded(`${seed} test`);
    this.log = null;
    this.count = null;
    this.processes = 0;
    this.newProcess();
  }

  clone(seed = `${this.seed}+`) {
    const disk = this.disk.clone();
    return new UnlockWorld({
      seed, disk, createUnlock: this.createUnlock, android: this.android, keystore: this.keystore?.cloneFor(disk, `${seed} keystore`), crypto: this.crypto,
    });
  }

  newProcess() {
    this.processes += 1;
    const tag = `${this.seed} p${this.processes}`;
    this.files = recordingFiles(fakeRoomFiles(this.disk), () => this.log);
    const keys = this.android
      ? fakeAndroidKeys(this.disk, { bridge: this.keystore })
      : linuxDeviceKeys({ machineId: async () => 'ab'.repeat(16), clockNs: () => 1n });
    this.keys = recordingKeys(keys, () => this.log);
    const count = (kind) => this.count?.(kind);
    this.store = createRoomStore({
      files: this.files, keys: this.keys, layout: UNLOCK_LAYOUT, minFree: 0, bootId: async () => this.disk.bootId(),
      random: seeded(`${tag} store`), count, crypto: this.crypto,
    });
    this.unlock = this.createUnlock({
      store: this.store, files: this.files, keys: this.keys, drivers: DRIVERS, kdf: TEST_KDF,
      random: seeded(`${tag} unlock`), clock: () => CLOCK, count, crypto: this.crypto,
    });
    return this.unlock;
  }

  async traced(run) {
    this.log = [];
    try {
      await run(this);
      return this.log;
    } finally {
      this.log = null;
    }
  }

  async counted(run) {
    const seen = [];
    this.count = (kind) => seen.push(kind);
    try {
      await run(this);
      return seen;
    } finally {
      this.count = null;
    }
  }

  async headSalt(id) {
    const read = await this.store.read(id);
    return read.slots[read.current].salt;
  }

  async keysFor(id, pin) {
    return pinKeys(await stretchSecret(utf8Bytes(pin), await this.headSalt(id), TEST_KDF));
  }

  values(room) {
    return room.state.streams ? openRoomSession(room.state) : room.state;
  }

  async sessionCommit(room, { state = room.state, keepOther = room.keepOther, S = room.S, newCells = [] } = {}) {
    const packed = state.streams ? state : packRoomSession(state);
    const read = await this.store.read(room.id);
    const records0 = read.bodies[read.current].records;
    const D = await drawSeed({ D0: this.random(64), A: room.A, nonces: concatBytes(records0[0].subarray(0, 24), records0[1].subarray(0, 24)) });
    const sid = await drawValue(D, L.sid, 16);
    const { records, own } = await commitRecords({
      keys: room.keys, D, position: room.position, keepOther, rho: room.rho, S, sid,
      pred: read.slots[read.current].sid, M: room.M, slotP: 1 - room.slotP,
    });
    await this.store.sessionCommit(read, {
      D, sid, records, content: encodePackedRoomSession(packed), table: room.state.cells,
      M: room.M, rho: room.rho, slotP: room.slotP, vP: own.vP, newCells, bindingId: room.bindingId,
    });
    Object.assign(room, { slotP: own.slotP, vP: own.vP, keepOther, S: own.S, state: packed });
    return room;
  }

  async addDuress(room, duressPin, { rho = this.random(1)[0] & 1 } = {}) {
    const dk = await this.keysFor(room.id, duressPin);
    const S = duressS({ KEK: dk.KEK, KC: dk.KC, M: this.random(32), rho, fill: this.random(158) });
    return this.sessionCommit(room, { keepOther: 1, S });
  }

  async addContacts(room, count, { lagSeconds = 10 * DAY } = {}) {
    const at = CLOCK - lagSeconds;
    const deadlines = fakeDeadlineKeys({ nowSeconds: at });
    deadlines.makeAround(at);
    const contacts = [];
    for (let i = 0; i < count; i += 1) {
      contacts.push({
        id: `c${i}`,
        name: `contact ${i}`,
        fsSend: await seedSealedClassChains(this.random(32), at, deadlines.keys),
        fsReceive: await seedSealedClassChains(this.random(32), at, deadlines.keys),
      });
    }
    return this.sessionCommit(room, { state: { ...this.values(room), contacts } });
  }

  async addDatabases(room, { half = 'direct', bytes = 4096 } = {}) {
    const dir = databaseDir(room.id, liveDatabaseSet(room.rho), half);
    for (const file of ROOM_DATABASE_FILES) {
      const h = await this.files.createFile(`${dir}/${file}`, { exclusive: false });
      await this.files.write(h, 0, this.random(bytes));
      await this.files.close(h);
    }
    const databaseSalts = await recordDatabaseSalts({ files: this.files, id: room.id, rho: room.rho, salts: room.state.databaseSalts });
    return this.sessionCommit(room, { state: { ...this.values(room), databaseSalts } });
  }

  async populate(room) {
    await this.addContacts(room, 3);
    await this.addCell(room, 0, 'kept');
    return this.addDatabases(room);
  }

  async addCell(room, cell, text) {
    const key = this.random(32);
    const id = this.random(16);
    const cells = room.state.cells.map((e) => ({ ...e }));
    cells[cell] = { id, current: key, next: this.random(32), state: ROOM_CELL_STATE.referenced };
    const payloads = Array.from({ length: UNLOCK_LAYOUT.cellBlocks }, (_, k) => utf8Bytes(`${text} ${k}`));
    await this.sessionCommit(room, { state: { ...this.values(room), cells }, newCells: [{ cell, id, key, payloads }] });
    return cellBlockIndex(UNLOCK_LAYOUT, cell, 0);
  }
}

export async function settled(run) {
  try {
    return await run();
  } catch (err) {
    return { thrown: err };
  }
}
