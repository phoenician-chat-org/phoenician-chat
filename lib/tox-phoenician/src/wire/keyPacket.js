import { concatBytes } from '../../lib/phoenician-chat-engine/lib/phoenician-core/js/lib/bytes.js';

export const KEY_PACKET_ID = 0xac;
export const KEY_CONTINUATION_ID = 0xad;
export const MAX_KEY_PACKET_BYTES = 1373;
export const FIRST_FRAGMENT_BYTES = MAX_KEY_PACKET_BYTES - 1;
export const CONTINUATION_FRAGMENT_BYTES = MAX_KEY_PACKET_BYTES - 2;
export const MAX_KEY_RECORD_BYTES = 4096;
export const KEY_REASSEMBLY_TIMEOUT_MS = 30_000;

export function isKeyPacket(bytes) {
  return bytes instanceof Uint8Array && bytes.length > 0 && bytes[0] === KEY_PACKET_ID;
}

export function isKeyContinuation(bytes) {
  return bytes instanceof Uint8Array && bytes.length >= 2 && bytes[0] === KEY_CONTINUATION_ID;
}

export function encodeKeyPackets(record) {
  if (!(record instanceof Uint8Array) || record.length === 0) throw new Error('encodeKeyPackets: expected a handshake record');
  if (record.length > MAX_KEY_RECORD_BYTES) throw new Error(`encodeKeyPackets: a handshake record is at most ${MAX_KEY_RECORD_BYTES} bytes`);
  const packets = [concatBytes(new Uint8Array([KEY_PACKET_ID]), record.subarray(0, FIRST_FRAGMENT_BYTES))];
  if (record.length < FIRST_FRAGMENT_BYTES) return packets;
  for (let offset = FIRST_FRAGMENT_BYTES, index = 1; ; offset += CONTINUATION_FRAGMENT_BYTES, index += 1) {
    const rest = record.subarray(offset, offset + CONTINUATION_FRAGMENT_BYTES);
    packets.push(concatBytes(new Uint8Array([KEY_CONTINUATION_ID, index]), rest));
    if (rest.length < CONTINUATION_FRAGMENT_BYTES) return packets;
  }
}

export function keyPacketRecord(bytes) {
  if (!isKeyPacket(bytes)) throw new Error('not a key packet');
  return bytes.slice(1);
}

export function createKeyReassembler({ now = Date.now, timeoutMs = KEY_REASSEMBLY_TIMEOUT_MS } = {}) {
  let pending = null;

  function begin(fragment) {
    pending = null;
    if (fragment.length < FIRST_FRAGMENT_BYTES) return fragment;
    pending = {
      type: fragment[1], parts: [fragment], length: fragment.length, nextIndex: 1, startedAt: now(),
    };
    return null;
  }

  function extend(index, rest) {
    if (pending === null) return null;
    const stale = now() - pending.startedAt > timeoutMs;
    if (stale || index !== pending.nextIndex || pending.length + rest.length > MAX_KEY_RECORD_BYTES) {
      pending = null;
      return null;
    }
    pending.parts.push(rest);
    pending.length += rest.length;
    pending.nextIndex += 1;
    if (rest.length === CONTINUATION_FRAGMENT_BYTES) return null;
    const record = concatBytes(...pending.parts);
    pending = null;
    return record;
  }

  return {
    accept(bytes) {
      if (!(bytes instanceof Uint8Array) || bytes.length > MAX_KEY_PACKET_BYTES) return null;
      if (isKeyPacket(bytes)) return begin(bytes.slice(1));
      if (isKeyContinuation(bytes)) return extend(bytes[1], bytes.slice(2));
      return null;
    },
    get pendingType() {
      return pending === null ? null : pending.type;
    },
    reset() {
      pending = null;
    },
  };
}
