import test from 'node:test';
import assert from 'node:assert/strict';
import {
  parseSavedata, keepIdentity, STATE_TYPE, MAX_KEPT_SAVEDATA_BYTES,
} from '../../src/tox/savedata.js';

function savedata(sections) {
  const parts = [[0, 0, 0, 0, 0x1f, 0x1b, 0xed, 0x15]];
  for (const [type, length] of [...sections, [STATE_TYPE.END, 0]]) {
    const head = new Uint8Array(8);
    const view = new DataView(head.buffer);
    view.setUint32(0, length, true);
    view.setUint16(4, type, true);
    view.setUint16(6, 0x01ce, true);
    parts.push(head, new Uint8Array(length).fill(type));
  }
  return Uint8Array.from(parts.flatMap((p) => [...p]));
}

const IDENTITY = [STATE_TYPE.NOSPAMKEYS, 68];

test('keeps the identity and bounded network hints, drops everything else', () => {
  const full = savedata([
    IDENTITY, [STATE_TYPE.DHT, 5000], [STATE_TYPE.FRIENDS, 2211 * 40], [STATE_TYPE.NAME, 5],
    [STATE_TYPE.STATUSMESSAGE, 9], [STATE_TYPE.STATUS, 1], [STATE_TYPE.TCP_RELAY, 408],
    [STATE_TYPE.PATH_NODE, 408], [STATE_TYPE.CONFERENCES, 0], [STATE_TYPE.GROUPS, 0],
  ]);
  const kept = keepIdentity(full);
  assert.deepEqual(parseSavedata(kept).map(({ type, data }) => [type, data.length]), [
    IDENTITY, [STATE_TYPE.TCP_RELAY, 408], [STATE_TYPE.PATH_NODE, 408],
  ]);
  assert.equal(kept.length, MAX_KEPT_SAVEDATA_BYTES);
  assert.equal(MAX_KEPT_SAVEDATA_BYTES, 924);
  assert.deepEqual(keepIdentity(kept), kept, 'idempotent');
});

test('refuses malformed or unexpected savedata', () => {
  assert.throws(() => keepIdentity(new Uint8Array(4)), /not toxcore savedata/);
  assert.throws(() => keepIdentity(savedata([[STATE_TYPE.FRIENDS, 10]])), /identity/);
  assert.throws(() => keepIdentity(savedata([[STATE_TYPE.NOSPAMKEYS, 67]])), /identity/);
  assert.throws(() => keepIdentity(savedata([IDENTITY, [STATE_TYPE.TCP_RELAY, 409]])), /too large/);
  assert.throws(() => keepIdentity(savedata([IDENTITY, IDENTITY])), /identity|duplicate/);
  const truncated = savedata([IDENTITY]).slice(0, 30);
  assert.throws(() => keepIdentity(truncated), /truncated/);
});

test('bytes after the last section that are too short for a section header are refused', () => {
  const withoutEnd = savedata([IDENTITY]).slice(0, -8);
  const trailing = Uint8Array.from([...withoutEnd, 1, 2, 3]);
  assert.throws(() => parseSavedata(trailing), /trailing bytes/);
});
