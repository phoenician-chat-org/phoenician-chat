import * as room from '../../js/lib/room.js';

const byPred = (cells) => room.currentHeadSlot(cells.map((c) => (c ? { valid: c.valid, sid: c.cid, pred: c.pred } : null)));

function decodeContentWith(decodeTable) {
  return (bytes, layout, opts) => {
    const state = room.decodeRoomState(bytes, undefined, opts);
    const sections = { ...state.sections };
    let ok = state.ok;
    let at = 0;
    for (const { name, bytes: size } of room.ROOM_STATE_SECTIONS) {
      const table = room.ROOM_RECORD_TABLES[name];
      if (table) {
        const decoded = decodeTable(bytes.subarray(at + 4, at + 4 + table.count * table.bytes), table, opts?.count ?? (() => {}));
        ok &&= decoded.ok;
        sections[name] = decoded.records;
      }
      at += size;
    }
    return { ok, sections };
  };
}

export const WRONG_VARIANTS = Object.freeze({
  'cursor target is the current cell by pred': {
    rule: 'cursorWriteSparesTheCountingCell',
    impl: {
      ...room,
      cursorWriteTarget(cells) {
        const current = byPred(cells);
        return { target: 1 - current, pred: cells[current].cid };
      },
    },
  },
  'a failed tag call reads as an invalid slot': {
    rule: 'failedTagCallIsNotInvalid',
    impl: {
      ...room,
      async checkHeadSlot(bytes, tag, opts) {
        try {
          return await room.checkHeadSlot(bytes, tag, opts);
        } catch {
          return false;
        }
      },
    },
  },
  'cell key chosen by block index': {
    rule: 'cellKeyFollowsTheStep',
    impl: {
      ...room,
      cellKeyForBlock: ({ phase, next }, layout, index) => room.cellKeyForStep({ phase, next, step: index }),
    },
  },
  'trial open returns at the first match': {
    rule: 'trialOpenDoesEqualWork',
    impl: {
      ...room,
      async trialOpenRecords({ keys, slots, current }, opts) {
        const slot = slots[current];
        for (const [position, record] of slot.records.entries()) {
          const { ok, payload } = await room.openRecord(keys, record, opts);
          if (ok) return { matched: 1, position, payload, fields: room.decodePayload(payload) };
        }
        return { matched: 0, position: 0, payload: new Uint8Array(room.ROOM_PAYLOAD_BYTES), fields: null };
      },
    },
  },
  'a duress commit keeps the other record': {
    rule: 'duressCommitLeavesTheRealRecordDead',
    impl: {
      ...room,
      async commitRecords(args, opts) {
        const result = await room.commitRecords(args, opts);
        const records = [...result.records];
        records[1 - args.position] = args.previousOther;
        return { ...result, records };
      },
    },
  },
  'the other record is the rewrite whatever keepOther says': {
    rule: 'duressCommitLeavesTheRealRecordDead',
    impl: {
      ...room,
      async commitRecords(args, opts) {
        const kept = await room.commitRecords({ ...args, keepOther: 1, S: args.S }, opts);
        const own = await room.commitRecords(args, opts);
        const records = [...own.records];
        const ownS = room.duressKeysOf(own.own.S);
        const rewrite = await room.sealRecord(ownS, room.encodePayload({ ...own.own, mode: 1, M: ownS.M, rho: ownS.rho }), new Uint8Array(24), opts);
        records[1 - args.position] = rewrite;
        return { ...own, records, kept };
      },
    },
  },
  'decode pad check exits at the first non-zero byte': {
    rule: 'decodeDoesEqualWork',
    impl: {
      ...room,
      decodeRoomState(bytes, layout, opts) {
        const count = opts?.count ?? (() => {});
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
        const sections = {};
        let bad = false;
        let at = 0;
        for (const { name, bytes: size } of room.ROOM_STATE_SECTIONS) {
          count('section');
          const room_ = size - 4;
          const used = Math.min(view.getUint32(at), room_);
          const copy = bytes.slice(at + 4, at + size);
          for (let j = used; j < room_ && !bad; j += 1) {
            count('bytes');
            if (copy[j]) bad = true;
          }
          for (let j = 0; j < used; j += 1) count('bytes');
          sections[name] = copy.subarray(0, used);
          at += size;
        }
        count('section');
        for (let j = at; j < bytes.length; j += 1) count('bytes');
        return { ok: !bad, sections };
      },
    },
  },
  'decode stops at the first empty section': {
    rule: 'decodeDoesEqualWork',
    impl: {
      ...room,
      decodeRoomState(bytes, layout, opts) {
        const count = opts?.count ?? (() => {});
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
        const sections = {};
        let at = 0;
        for (const { name, bytes: size } of room.ROOM_STATE_SECTIONS) {
          count('section');
          const used = view.getUint32(at);
          if (used === 0) break;
          count('bytes', size - 4);
          sections[name] = bytes.slice(at + 4, at + 4 + Math.min(used, size - 4));
          at += size;
        }
        return { ok: true, sections };
      },
    },
  },
  'record table stops at the first empty record': {
    rule: 'contentDecodeDoesEqualWork',
    impl: {
      ...room,
      decodeRoomContent: decodeContentWith((bytes, table, count) => {
        const records = [];
        for (let r = 0; r < table.count; r += 1) {
          count('record');
          const at = r * table.bytes;
          const used = (bytes[at] << 8) | bytes[at + 1];
          if (used === 0) break;
          count('bytes', table.bytes - 2);
          records.push(bytes.slice(at + 2, at + 2 + Math.min(used, table.bytes - 2)));
        }
        return { ok: true, records };
      }),
    },
  },
  'record pad check exits at the first non-zero byte': {
    rule: 'contentDecodeDoesEqualWork',
    impl: {
      ...room,
      decodeRoomContent: decodeContentWith((bytes, table, count) => {
        const records = [];
        let bad = false;
        for (let r = 0; r < table.count; r += 1) {
          count('record');
          const at = r * table.bytes;
          const room_ = table.bytes - 2;
          const used = Math.min((bytes[at] << 8) | bytes[at + 1], room_);
          for (let j = used; j < room_ && !bad; j += 1) {
            count('bytes');
            if (bytes[at + 2 + j]) bad = true;
          }
          for (let j = 0; j < used; j += 1) count('bytes');
          records.push(bytes.slice(at + 2, at + 2 + used));
        }
        return { ok: !bad, records };
      }),
    },
  },
});
