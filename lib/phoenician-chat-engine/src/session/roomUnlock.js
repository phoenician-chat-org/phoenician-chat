import { randomBytes, timingSafeEqual } from 'node:crypto';
import {
  ROOM_CELL_COUNT, ROOM_DRAW_LABELS, ROOM_MODE, RoomError, commitRecords, ctSelect, decodePayload, drawCellKeys, drawIndexedValue,
  drawSeed, drawValue, duressKeysOf, duressS, moveCellKeys, nextCellKeys, passOwed, pinKeys, roomPinTaken, scanRooms, trialOpenRecords,
} from '../../lib/phoenician-core/js/lib/room.js';
import { DEFAULT_KDF, deriveCredential } from '../../lib/phoenician-core/js/lib/kdf.js';
import {
  concatBytes, equalBytes, fromHex, toHex, utf8Bytes,
} from '../../lib/phoenician-core/js/lib/bytes.js';
import { DB_HALVES, RoomStoreError, newRoomPred } from './roomStore.js';
import { DeviceKeyError, judgeCreateKeys } from './deviceKeys.js';
import {
  ROOM_SESSION_FORMAT, RoomStateError, decodeRoomSession, encodePackedRoomSession, encodeRoomSession, expireHeldKeys, genRoomSession,
  markDamagedCells, restoreDuressOf, withRestoreDuress,
} from './roomState.js';
import { freshBindingId, readRoomBinding, writeRoomBinding } from './roomBinding.js';
import { checkRoomDatabases, closeHeldDatabases } from './roomDatabases.js';
import { nodeRoomCrypto, nodeStretch, stretchFor } from './roomCrypto.js';

export const ROOM_UNLOCK_SCREENS = Object.freeze({
  wrong: 'wrong',
  open: 'open',
  corrupt: 'corrupt',
  error: 'error',
  reboot: 'reboot',
  unwritable: 'unwritable',
  ready: 'ready',
  created: 'created',
  taken: 'taken',
  pending: 'pending',
});
export const ROOM_UNLOCK_LABELS = Object.freeze({
  moved: 'v1 cell moved',
  createRho: 'v1 create rho',
  createPosition: 'v1 create position',
  createS: 'v1 create S',
  duressM: 'v1 duress M',
  duressRho: 'v1 duress rho',
  duressFill: 'v1 duress fill',
});

const S = ROOM_UNLOCK_SCREENS;
const L = ROOM_DRAW_LABELS;
const START_SCREENS = Object.freeze({ ok: S.ready, unwritable: S.unwritable, reboot: S.reboot, failed: S.error });
const ZERO_SALT = new Uint8Array(32);
const NONCE_PREFIX_BYTES = 24;

const bit = (value) => (value ? 1 : 0);
const pickNumber = (b, a, c) => (a & -b) | (c & ~-b);
const wipeKeys = ({ A, keys: { KEK, KC } }) => {
  A.fill(0);
  KEK.fill(0);
  KC.fill(0);
};
const keysEqual = (a, b) => timingSafeEqual(concatBytes(a.KEK, a.KC), concatBytes(b.KEK, b.KC));
const UNBOUND = Object.freeze({ has: () => true });
const secretsUnder = (unbound) => (pin, bound) => (bindingId) => {
  if (!bound) return unbound.has(bindingId) ? utf8Bytes(pin) : new Uint8Array(randomBytes(32));
  return bound.get?.(bindingId) ?? new Uint8Array(randomBytes(32));
};
const boundUnder = (unbound) => (bound, bindingId) => (bound ?? unbound).has?.(bindingId) === true;
const headOf = (read) => read.slots[read.current];
const isFailure = (err) => err instanceof RoomStoreError || err instanceof DeviceKeyError
  || (typeof err?.code === 'string' && !(err instanceof RoomStateError) && !(err instanceof RoomError));

function recordNonces(read) {
  const records = read.bodies[read.current].records;
  return concatBytes(records[0].subarray(0, NONCE_PREFIX_BYTES), records[1].subarray(0, NONCE_PREFIX_BYTES));
}

function scanContainer(read) {
  const current = read.current >= 0 ? read.current : 0;
  return {
    id: read.id,
    readable: bit(read.readable),
    current,
    slots: read.slots.map((slot, j) => ({ sid: slot.sid, pred: slot.pred, records: read.bodies[j].records })),
    read,
  };
}

async function drawMoved(D, untallied) {
  const out = [];
  for (let i = 0; i < ROOM_CELL_COUNT; i += 1) out.push(await drawIndexedValue(D, ROOM_UNLOCK_LABELS.moved, i, 32, untallied));
  return out;
}

export function createRoomUnlock({
  store, files, keys, deadlines = null, drivers = [], halves = DB_HALVES, kdf = DEFAULT_KDF,
  random = (n) => new Uint8Array(randomBytes(n)), clock = null, format = ROOM_SESSION_FORMAT, count = null, afterTmp = null, crypto = nodeRoomCrypto,
  stretchSecret = nodeStretch, unboundBindingId = null,
} = {}) {
  if (!store || !files || !keys) throw new TypeError('createRoomUnlock needs store, files and keys');
  const unbound = unboundBindingId === null ? UNBOUND : Object.freeze({ has: (bindingId) => bindingId === unboundBindingId });
  const secretsOf = secretsUnder(unbound);
  const boundFor = boundUnder(unbound);
  const driverIds = drivers.map((d) => (typeof d === 'string' ? d : d.id));
  const opts = { count: count ?? undefined, crypto };
  const untallied = { crypto };
  let ids = [];
  let binding = null;
  let pruned = false;
  let needsStart = true;
  const heldDatabases = [];

  const afterScreen = () => closeHeldDatabases(files, heldDatabases);
  const stretchUnderKdf = stretchFor(kdf, stretchSecret);
  const stretch = (secret, salt) => {
    opts.count?.('derive');
    return stretchUnderKdf(secret, salt);
  };

  const effectiveNow = async () => {
    if (clock) return clock();
    if (deadlines) return deadlines.effective();
    return Math.floor(Date.now() / 1000);
  };

  const deviceTag = async (D0) => (keys.drawTag ? keys.drawTag(D0) : new Uint8Array(0));

  async function seedFor(A, nonces) {
    const D0 = random(64);
    return drawSeed({ D0, A, nonces, deviceTag: await deviceTag(D0) }, opts);
  }

  async function start() {
    const st = await store.start({ afterTmp });
    const screen = START_SCREENS[st.status] ?? S.error;
    if (screen !== S.ready) return { screen };
    ids = st.ids;
    binding = await readRoomBinding(files);
    if (!pruned) {
      pruned = true;
      await pruneBindingKeys();
    }
    if (deadlines) await deadlines.tend({ headExists: ids.length > 0 });
    needsStart = false;
    return { screen };
  }

  async function guarded(run) {
    await afterScreen();
    try {
      if (needsStart) {
        const started = await start();
        if (started.screen !== S.ready) return started;
      }
      return await run();
    } catch (err) {
      if (!isFailure(err)) throw err;
      needsStart = true;
      return { screen: S.error };
    }
  }

  async function readAll() {
    const reads = [];
    for (const id of ids) reads.push(await store.read(id));
    return reads;
  }

  const targetId = () => binding?.target ?? null;

  async function headBindingIds() {
    const reads = await readAll();
    if (reads.some((read) => !read.readable)) return null;
    return new Set(reads.map((read) => headOf(read).bindingId));
  }

  function pendingOf(inHeads, oldSlots) {
    const target = targetId() ?? 0;
    const named = new Set(oldSlots ? [...inHeads, 0] : inHeads);
    return { target, targetNamed: named.has(target), pending: [...named].filter((id) => id !== target).sort((a, b) => a - b) };
  }

  async function pruneBindingKeys() {
    if (!binding || typeof keys.deleteBindingKey !== 'function') return;
    const unused = [...binding.made].filter((id) => id !== 0 && id !== binding.target);
    if (unused.length === 0) return;
    const inHeads = await headBindingIds();
    if (!inHeads) return;
    const made = new Set(binding.made);
    for (const id of unused.filter((n) => !inHeads.has(n))) {
      try {
        await keys.deleteBindingKey(id);
        made.delete(id);
      } catch (err) {
        if (!isFailure(err)) throw err;
      }
    }
    if (made.size === binding.made.size) return;
    const next = { ...binding, made };
    try {
      await writeRoomBinding(files, next);
      binding = next;
    } catch (err) {
      if (!isFailure(err)) throw err;
    }
  }

  async function freshDerivation(container, bindingId, secretOf) {
    const r = random(32);
    const salt = keys.saltTag ? await keys.saltTag(r, container.id) : r;
    return { salt, A: await stretch(secretOf(bindingId), salt) };
  }

  function deriveWith(secretOf, derived) {
    return async (container) => {
      const head = container.read.slots[container.current];
      const salt = ctSelect(container.readable, head.salt, ZERO_SALT);
      const bindingId = pickNumber(container.readable, head.bindingId, 0);
      const A = await stretchUnderKdf(secretOf(bindingId), salt);
      derived.push(A);
      return A;
    };
  }

  async function pinTaken(secretOf) {
    if (ids.length === 0) return false;
    const derived = [];
    const taken = await roomPinTaken({ containers: (await readAll()).map(scanContainer), derive: deriveWith(secretOf, derived) }, opts);
    for (const A of derived) A.fill(0);
    return Boolean(taken);
  }

  async function duressSOf(D, duress) {
    return duressS({
      KEK: duress.KEK,
      KC: duress.KC,
      M: await drawValue(D, ROOM_UNLOCK_LABELS.duressM, 32, untallied),
      rho: (await drawValue(D, ROOM_UNLOCK_LABELS.duressRho, 1, untallied))[0] & 1,
      fill: await drawValue(D, ROOM_UNLOCK_LABELS.duressFill, 158, untallied),
    });
  }

  async function commit(read, {
    A, keys: pinKeysOf, position, fields, keepLive = false, recreate = null,
  }) {
    const cur = read.slots[read.current];
    const D = await seedFor(A, recordNonces(read));
    await store.resync(read);
    const states = await store.readStates(read, { M: fields.M, vP: fields.vP, rho: fields.rho, slotP: fields.slotP });
    const owed = bit(passOwed(read.cells[read.counting]));
    const fresh = bit(fields.mode === ROOM_MODE.freshAtOpen);
    const effective = await effectiveNow();
    const gen = encodeRoomSession(await genRoomSession(D, { drivers: driverIds, halves, clock: effective, format }, opts), format);
    const stored = ctSelect(owed, states.stage.content, states.region.content);
    const storedOk = pickNumber(owed, states.stage.ok, states.region.ok);
    const decoded = decodeRoomSession(ctSelect(fresh, gen, stored), format, opts);
    const regionOk = fresh | (storedOk & decoded.ok);
    if (!regionOk) return { screen: S.corrupt };

    const state = await expireHeldKeys(decoded.state, effective, format, opts);
    const table = nextCellKeys({ table: state.cells, drawn: await drawCellKeys(D, opts), passOwed: owed & (fresh ^ 1) });
    const moved = moveCellKeys(table, await drawMoved(D, untallied));
    const sid = await drawValue(D, L.sid, 16, untallied);
    const recreating = bit(recreate);
    const keptOther = fields.keepOther & (fresh ^ 1);
    const keepOther = keptOther & (recreating ^ 1);
    // a Wipe-opened move sets it as the Login one does (duress)
    withRestoreDuress(state.flags, recreate ? (keptOther | fresh) : (fields.restore ?? restoreDuressOf(state.flags)));
    const kept = fields.duress ? await duressSOf(D, fields.duress) : fields.S;
    const { records, own } = await commitRecords({
      keys: pinKeysOf, D, position, keepOther, rho: fields.rho, S: kept, sid, pred: cur.sid,
    }, opts);
    const bindingId = recreate?.bindingId ?? cur.bindingId;
    const { damagedCells } = await store.commit(read, {
      D, sid, records, table,
      stageContent: encodePackedRoomSession({ ...state, cells: table }, format),
      regionContent: encodePackedRoomSession({ ...state, cells: moved }, format),
      open: { M: fields.M, vP: fields.vP },
      seal: { M: own.M, rho: own.rho, slotP: own.slotP, vP: own.vP },
      bindingId,
      ...(recreate ? { salt: recreate.salt } : {}),
      databaseCheck: async ({ syncDir }) => {
        await checkRoomDatabases({
          files, id: read.id, rho: own.rho, salts: state.databaseSalts, D, syncDir, held: heldDatabases, keepLive,
        });
      },
    });
    const room = {
      id: read.id, A, keys: pinKeysOf, position, M: own.M, rho: own.rho, slotP: own.slotP, vP: own.vP,
      keepOther, S: own.S, bindingId, state: { ...state, cells: moved },
    };
    if (recreate) {
      room.restore = {
        salt: cur.salt.slice(), bindingId: cur.bindingId, KEK: ctSelect(fresh, random(32), duressKeysOf(fields.S).KEK),
      };
    }
    if (damagedCells.length > 0) {
      await saveRoom(room, { ...room.state, cells: markDamagedCells(moved, damagedCells) });
      return { screen: S.corrupt };
    }
    return { screen: S.open, room };
  }

  async function ownSecretKeys(read, secretOf) {
    const head = headOf(read);
    const A = await stretch(secretOf(head.bindingId), head.salt);
    return { A, keys: await pinKeys(A, untallied) };
  }

  async function ownRead(room) {
    const read = await store.read(room.id);
    if (!read.readable) throw new RoomStoreError('UNREADABLE');
    return read;
  }

  async function opensEither(read, secretOf) {
    const own = await ownSecretKeys(read, secretOf);
    const trial = await trialOpenRecords({
      keys: own.keys, current: read.current,
      slots: read.slots.map((slot, j) => ({ sid: slot.sid, pred: slot.pred, records: read.bodies[j].records })),
    }, untallied);
    wipeKeys(own);
    return bit(trial.matched);
  }

  async function newPinFree(pin, secretOf, slotTaken) {
    const roomTaken = bit(await pinTaken(secretOf));
    const oldTaken = bit(await slotTaken(pin));
    return (roomTaken | oldTaken) ^ 1;
  }

  function commitInSession(room, read, { next = room, duressKeys = null, keepOther, restore }) {
    return commit(read, {
      A: next.A,
      keys: next.keys,
      position: room.position,
      keepLive: true,
      fields: {
        M: room.M, vP: room.vP, rho: room.rho, slotP: room.slotP, mode: ROOM_MODE.room, keepOther, S: room.S,
        duress: duressKeys?.keys ?? null, restore,
      },
    }).finally(() => {
      if (duressKeys) wipeKeys(duressKeys);
    });
  }

  async function changeRoom(room, {
    currentPin, normalPin = null, duressPin, slotTaken = async () => false, bound = null,
  }, phase) {
    const read = await ownRead(room);
    const secrets = {
      current: secretsOf(currentPin, bound?.current), normal: secretsOf(normalPin, bound?.normal), duress: secretsOf(duressPin, bound?.duress),
    };
    const current = await ownSecretKeys(read, secrets.current);
    let ok = bit(keysEqual(current.keys, room.keys));
    wipeKeys(current);
    const isPin = (p) => p instanceof Uint8Array || typeof p === 'string';
    if (isPin(normalPin)) ok &= await newPinFree(normalPin, secrets.normal, slotTaken);
    if (isPin(duressPin)) ok &= await newPinFree(duressPin, secrets.duress, slotTaken);
    if (isPin(normalPin) && isPin(duressPin)) ok &= bit(!equalBytes(utf8Bytes(normalPin), utf8Bytes(duressPin)));
    if (!ok) return { screen: S.wrong };
    const next = normalPin === null ? room : await ownSecretKeys(read, secrets.normal);
    const settingDuress = duressPin !== undefined && duressPin !== null;
    const duressKeys = settingDuress ? await ownSecretKeys(read, secrets.duress) : null;
    const keepOther = duressPin === undefined ? room.keepOther : bit(settingDuress);
    phase.committing = true;
    const done = await commitInSession(room, read, {
      next, duressKeys, keepOther, restore: duressPin === undefined ? undefined : 0,
    });
    if (done.screen !== S.open && normalPin !== null) wipeKeys(next);
    return done;
  }

  async function keepRoomDuress(room, restore, { pin, bound = null, slotTaken = async () => false }, phase) {
    const read = await ownRead(room);
    const secretOf = secretsOf(pin, bound);
    let ok = await newPinFree(pin, secretOf, slotTaken);
    const A = await stretch(secretOf(restore.bindingId), restore.salt);
    const tried = { A, keys: await pinKeys(A, untallied) };
    ok &= bit(timingSafeEqual(tried.keys.KEK, restore.KEK));
    wipeKeys(tried);
    if (!ok) return { screen: S.wrong };
    const duressKeys = await ownSecretKeys(read, secretOf);
    phase.committing = true;
    return commitInSession(room, read, { duressKeys, keepOther: 1, restore: 0 });
  }

  async function keepOldDuress(room, restore, { pin, bound = null, slotTaken = async () => false }, phase) {
    const read = await ownRead(room);
    const secretOf = secretsOf(pin, bound);
    let ok = await newPinFree(pin, secretOf, slotTaken);
    opts.count?.('derive');
    const tried = await deriveCredential(pin, restore.salt, restore.kdf, stretchSecret);
    tried.secret?.fill(0);
    const hash = fromHex(tried.hash);
    ok &= bit(hash.length === restore.hash.length && timingSafeEqual(hash, restore.hash));
    if (!ok) return { screen: S.wrong };
    const duressKeys = await ownSecretKeys(read, secretOf);
    phase.committing = true;
    return commitInSession(room, read, { duressKeys, keepOther: 1, restore: 0 });
  }

  async function inSession(run) {
    const phase = { committing: false };
    const done = await guarded(async () => {
      try {
        return await run(phase);
      } finally {
        await afterScreen();
      }
    });
    return { ...done, committing: phase.committing };
  }

  async function saveRoom(room, state, newCells = []) {
    const read = await store.read(room.id);
    if (!read.readable) throw new RoomStoreError('UNREADABLE');
    const trial = await trialOpenRecords({
      keys: room.keys, current: read.current,
      slots: read.slots.map((slot, j) => ({ sid: slot.sid, pred: slot.pred, records: read.bodies[j].records })),
    }, untallied);
    if (!trial.matched) throw new RoomStoreError('UNREADABLE');
    const { fields } = trial;
    const same = trial.position === room.position && fields.slotP === room.slotP && equalBytes(fields.vP, room.vP) && equalBytes(fields.M, room.M);
    if (!same) throw new RoomStoreError('CHANGED');
    const walked = await expireHeldKeys(state, await effectiveNow(), format);
    const D = await seedFor(room.A, recordNonces(read));
    const cur = read.slots[read.current];
    const sid = await drawValue(D, L.sid, 16, untallied);
    const { records, own } = await commitRecords({
      keys: room.keys, D, position: room.position, keepOther: room.keepOther, rho: room.rho, S: room.S,
      sid, pred: cur.sid, M: room.M, slotP: 1 - room.slotP,
    }, untallied);
    await store.sessionCommit(read, {
      D, sid, records, content: encodePackedRoomSession(walked, format), table: room.state.cells,
      M: room.M, rho: room.rho, slotP: room.slotP, vP: own.vP, newCells, bindingId: room.bindingId,
    });
    Object.assign(room, { slotP: own.slotP, vP: own.vP, state: walked });
    return room;
  }

  return Object.freeze({
    format,
    start,
    afterScreen,

    async bindingIds() {
      await afterScreen();
      try {
        if (needsStart) {
          const started = await start();
          if (started.screen !== S.ready) return null;
        }
        const found = new Set();
        for (const read of await readAll()) if (read.current >= 0) found.add(read.slots[read.current].bindingId);
        if (targetId() !== null) found.add(targetId());
        return [...found].sort((a, b) => a - b);
      } catch (err) {
        if (!isFailure(err)) throw err;
        needsStart = true;
        return null;
      }
    },

    attempt(pin, { bound = null } = {}) {
      return guarded(async () => {
        if (ids.length === 0) return { screen: S.wrong };
        const reads = await readAll();
        const target = targetId();
        const moving = target !== null && reads.some((read) => read.readable && headOf(read).bindingId !== target);
        const derived = [];
        const fresh = [];
        const secretOf = secretsOf(pin, bound);
        const derive = deriveWith(secretOf, derived);
        const deriveTwice = async (container) => {
          const A = await derive(container);
          if (moving) fresh.push(await freshDerivation(container, target, secretOf));
          return A;
        };
        const scan = await scanRooms({ containers: reads.map(scanContainer), derive: deriveTwice }, opts);
        const read = scan.matched ? reads[scan.index] : null;
        const moves = Boolean(read) && moving && headOf(read).bindingId !== target && boundFor(bound, target);
        for (let i = 0; i < fresh.length; i += 1) if (!(moves && i === scan.index)) fresh[i].A.fill(0);
        if (!scan.matched) return { screen: S.wrong };
        const fields = decodePayload(scan.payload);
        if (!moves) {
          return commit(read, {
            A: derived[scan.index], keys: scan.keys, position: scan.position, fields,
          });
        }
        const moved = fresh[scan.index];
        derived[scan.index].fill(0);
        scan.keys.KEK.fill(0);
        scan.keys.KC.fill(0);
        return commit(read, {
          A: moved.A, keys: await pinKeys(moved.A, untallied), position: scan.position, fields, recreate: { salt: moved.salt, bindingId: target },
        });
      });
    },

    taken(pin, { bound = null } = {}) {
      return guarded(async () => ({ screen: (await pinTaken(secretsOf(pin, bound))) ? S.taken : S.ready }));
    },

    create({
      pin, name = '', id = null, bound = null,
    } = {}) {
      return guarded(async () => {
        const secretOf = secretsOf(pin, bound);
        if (await pinTaken(secretOf)) return { screen: S.taken };
        const bindingId = targetId() ?? 0;
        if (!boundFor(bound, bindingId)) return { screen: S.error };
        await judgeCreateKeys({ files, keys, bindingId, perUseAuth: binding?.perUseAuth ?? false });
        const roomId = id ?? toHex(random(8));
        const r = random(32);
        const salt = keys.saltTag ? await keys.saltTag(r, roomId) : r;
        const A = await stretchUnderKdf(secretOf(bindingId), salt);
        const D = await seedFor(A, new Uint8Array(2 * NONCE_PREFIX_BYTES));
        const sid = await drawValue(D, L.sid, 16, untallied);
        const pred = await newRoomPred(D, untallied);
        const rho = (await drawValue(D, ROOM_UNLOCK_LABELS.createRho, 1, untallied))[0] & 1;
        const position = (await drawValue(D, ROOM_UNLOCK_LABELS.createPosition, 1, untallied))[0] & 1;
        const { records, own } = await commitRecords({
          keys: await pinKeys(A, untallied), D, position, keepOther: 0, rho, S: await drawValue(D, ROOM_UNLOCK_LABELS.createS, 256, untallied), sid, pred,
        }, untallied);
        const state = await genRoomSession(D, { drivers: driverIds, halves, clock: await effectiveNow(), format }, untallied);
        state.profile.name = name;
        await store.create(roomId, {
          D, salt, sid, records, content: encodeRoomSession(state, format), rho: own.rho, slotP: own.slotP, vP: own.vP, M: own.M, bindingId,
        });
        ids = [...ids, roomId].sort();
        return { screen: S.created, id: roomId };
      });
    },

    change(room, request) {
      return inSession((phase) => changeRoom(room, request, phase));
    },

    keepDuress(room, restore, request) {
      const keep = restore.old ? keepOldDuress : keepRoomDuress;
      return inSession((phase) => keep(room, restore, request, phase));
    },

    migrate({
      pin, id, build, restoreDuress = 0, links = [], bound = null,
    }) {
      return guarded(async () => {
        const secretOf = secretsOf(pin, bound);
        const bindingId = boundFor(bound, targetId() ?? 0) ? targetId() ?? 0 : 0;
        if (!boundFor(bound, bindingId)) return { screen: S.error };
        await judgeCreateKeys({ files, keys, bindingId, perUseAuth: binding?.perUseAuth ?? false });
        const r = random(32);
        const salt = keys.saltTag ? await keys.saltTag(r, id) : r;
        const A = await stretch(secretOf(bindingId), salt);
        const D = await seedFor(A, new Uint8Array(2 * NONCE_PREFIX_BYTES));
        const sid = await drawValue(D, L.sid, 16, untallied);
        const pred = await newRoomPred(D, untallied);
        const rho = (await drawValue(D, ROOM_UNLOCK_LABELS.createRho, 1, untallied))[0] & 1;
        const position = (await drawValue(D, ROOM_UNLOCK_LABELS.createPosition, 1, untallied))[0] & 1;
        const { records, own } = await commitRecords({
          keys: await pinKeys(A, untallied), D, position, keepOther: 0, rho, S: await drawValue(D, ROOM_UNLOCK_LABELS.createS, 256, untallied), sid, pred,
        }, opts);
        A.fill(0);
        const gen = await genRoomSession(D, { drivers: driverIds, halves, clock: await effectiveNow(), format }, opts);
        const { state, cells } = await build(gen, { rho: own.rho });
        withRestoreDuress(state.flags, restoreDuress);
        await store.create(id, {
          D, salt, sid, records, content: encodeRoomSession(state, format), rho: own.rho, slotP: own.slotP, vP: own.vP, M: own.M, bindingId,
          cells, links,
        });
        ids = [...ids, id].sort();
        return { screen: S.created, id };
      });
    },

    opens(room, pin, { bound = null } = {}) {
      return guarded(async () => ({ screen: (await opensEither(await ownRead(room), secretsOf(pin, bound))) ? S.open : S.wrong }));
    },

    screenLock() {
      return binding?.perUseAuth ?? false;
    },

    bindingState({ oldSlots = false } = {}) {
      return guarded(async () => {
        const inHeads = await headBindingIds();
        if (!inHeads) return { screen: S.error };
        return { screen: S.ready, ...pendingOf(inHeads, oldSlots), perUseAuth: binding?.perUseAuth ?? false };
      });
    },

    toggleBinding({ perUseAuth = false, oldSlots = false } = {}) {
      if (typeof keys.makeBindingKey !== 'function') throw new TypeError('no binding keys on this device');
      return guarded(async () => {
        const inHeads = await headBindingIds();
        if (!inHeads) return { screen: S.error };
        const { pending } = pendingOf(inHeads, oldSlots);
        if (pending.length > 1) return { screen: S.pending };
        if (pending.length === 1) {
          const back = { target: pending[0], perUseAuth, made: new Set(binding?.made ?? []) };
          await writeRoomBinding(files, back);
          binding = back;
          return { screen: S.ready, bindingId: back.target };
        }
        await pruneBindingKeys();
        const made = new Set(binding?.made ?? []);
        if ([...made].some((id) => id !== 0 && id !== binding.target)) return { screen: S.error };
        const id = freshBindingId(new Set([0, ...inHeads, ...made, ...(binding ? [binding.target] : [])]));
        made.add(id);
        await writeRoomBinding(files, { target: binding?.target ?? 0, perUseAuth: binding?.perUseAuth ?? false, made });
        await keys.makeBindingKey(id, { perUseAuth });
        binding = { target: id, perUseAuth, made };
        await writeRoomBinding(files, binding);
        return { screen: S.ready, bindingId: id };
      });
    },

    remove(room) {
      return guarded(async () => {
        await store.remove(room.id);
        ids = ids.filter((id) => id !== room.id);
        return { screen: S.ready };
      });
    },

    save(room, state, { newCells = [] } = {}) {
      return guarded(async () => ({ screen: S.open, room: await saveRoom(room, state, newCells) }));
    },

    get ids() {
      return [...ids];
    },

    get started() {
      return !needsStart;
    },

    abandon() {
      needsStart = true;
    },
  });
}
