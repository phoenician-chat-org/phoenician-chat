const STATE_COOKIE_GLOBAL = 0x15ed1b1f;
const STATE_COOKIE_TYPE = 0x01ce;
const HEADER_BYTES = 8;
const SECTION_HEADER_BYTES = 8;

export const STATE_TYPE = Object.freeze({
  NOSPAMKEYS: 1,
  DHT: 2,
  FRIENDS: 3,
  NAME: 4,
  STATUSMESSAGE: 5,
  STATUS: 6,
  GROUPS: 7,
  TCP_RELAY: 10,
  PATH_NODE: 11,
  CONFERENCES: 20,
  END: 255,
});

const PACKED_NODE_MAX_BYTES = 1 + 16 + 2 + 32;
const KEPT = new Map([
  [STATE_TYPE.NOSPAMKEYS, 4 + 32 + 32],
  [STATE_TYPE.TCP_RELAY, 8 * PACKED_NODE_MAX_BYTES],
  [STATE_TYPE.PATH_NODE, 8 * PACKED_NODE_MAX_BYTES],
]);

export const MAX_KEPT_SAVEDATA_BYTES = HEADER_BYTES
  + [...KEPT.values()].reduce((sum, max) => sum + SECTION_HEADER_BYTES + max, 0)
  + SECTION_HEADER_BYTES; // END

export function parseSavedata(bytes) {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < HEADER_BYTES || view.getUint32(0, true) !== 0 || view.getUint32(4, true) !== STATE_COOKIE_GLOBAL) {
    throw new Error('not toxcore savedata');
  }
  const sections = [];
  let at = HEADER_BYTES;
  while (bytes.length - at >= SECTION_HEADER_BYTES) {
    const length = view.getUint32(at, true);
    const type = view.getUint16(at + 4, true);
    const cookie = view.getUint16(at + 6, true);
    at += SECTION_HEADER_BYTES;
    if (cookie !== STATE_COOKIE_TYPE) throw new Error('toxcore savedata: bad section cookie');
    if (length > bytes.length - at) throw new Error('toxcore savedata: truncated section');
    if (type === STATE_TYPE.END) return sections;
    sections.push({ type, data: bytes.subarray(at, at + length) });
    at += length;
  }
  if (at !== bytes.length) throw new Error('toxcore savedata: trailing bytes');
  return sections;
}

function buildSavedata(sections) {
  const size = HEADER_BYTES
    + sections.reduce((sum, s) => sum + SECTION_HEADER_BYTES + s.data.length, 0)
    + SECTION_HEADER_BYTES;
  const out = new Uint8Array(size);
  const view = new DataView(out.buffer);
  view.setUint32(0, 0, true);
  view.setUint32(4, STATE_COOKIE_GLOBAL, true);
  let at = HEADER_BYTES;
  for (const { type, data } of [...sections, { type: STATE_TYPE.END, data: new Uint8Array(0) }]) {
    view.setUint32(at, data.length, true);
    view.setUint16(at + 4, type, true);
    view.setUint16(at + 6, STATE_COOKIE_TYPE, true);
    out.set(data, at + SECTION_HEADER_BYTES);
    at += SECTION_HEADER_BYTES + data.length;
  }
  return out;
}

export function keepIdentity(bytes) {
  const kept = parseSavedata(bytes).filter(({ type }) => KEPT.has(type));
  const keys = kept.filter(({ type }) => type === STATE_TYPE.NOSPAMKEYS);
  if (keys.length !== 1 || keys[0].data.length !== KEPT.get(STATE_TYPE.NOSPAMKEYS)) {
    throw new Error('toxcore savedata: identity section missing or malformed');
  }
  const seen = new Set();
  for (const { type, data } of kept) {
    if (seen.has(type)) throw new Error(`toxcore savedata: duplicate section ${type}`);
    seen.add(type);
    if (data.length > KEPT.get(type)) throw new Error(`toxcore savedata: section ${type} too large`);
  }
  return buildSavedata(kept.map(({ type, data }) => ({ type, data: data.slice() })));
}
