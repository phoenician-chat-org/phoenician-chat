export const ROOM_BINDING_FILE = 'room-binding';
export const ROOM_BINDING_BYTES = 35;
export const ROOM_BINDING_VERSION = 1;
const ROOM_BINDING_TMP = `${ROOM_BINDING_FILE}.tmp`;
const MADE_AT = 3;

export class RoomBindingError extends Error {
  constructor(code) {
    super(code);
    this.name = 'RoomBindingError';
    this.code = code;
  }
}

export function encodeRoomBinding({ target, perUseAuth, made }) {
  const out = new Uint8Array(ROOM_BINDING_BYTES);
  out[0] = ROOM_BINDING_VERSION;
  out[1] = target;
  out[2] = perUseAuth ? 1 : 0;
  for (const id of made) out[MADE_AT + (id >> 3)] |= 1 << (id & 7);
  return out;
}

export function decodeRoomBinding(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== ROOM_BINDING_BYTES || bytes[0] !== ROOM_BINDING_VERSION || bytes[2] > 1) {
    throw new RoomBindingError('ROOM_BINDING_DAMAGED');
  }
  const made = new Set();
  for (let id = 0; id < 256; id += 1) if (bytes[MADE_AT + (id >> 3)] & (1 << (id & 7))) made.add(id);
  return { target: bytes[1], perUseAuth: bytes[2] === 1, made };
}

export async function readRoomBinding(files) {
  if (!(await files.exists(ROOM_BINDING_FILE))) return null;
  const { size } = await files.stat(ROOM_BINDING_FILE);
  if (size !== ROOM_BINDING_BYTES) return null;
  const h = await files.openFile(ROOM_BINDING_FILE, { write: false });
  let bytes;
  try {
    bytes = await files.read(h, 0, ROOM_BINDING_BYTES);
  } finally {
    await files.close(h);
  }
  try {
    return decodeRoomBinding(bytes);
  } catch (err) {
    if (err instanceof RoomBindingError) return null;
    throw err;
  }
}

export async function writeRoomBinding(files, binding) {
  const h = await files.createFile(ROOM_BINDING_TMP, { exclusive: false });
  try {
    await files.write(h, 0, encodeRoomBinding(binding));
    await files.sync(h);
  } finally {
    await files.close(h);
  }
  await files.rename(ROOM_BINDING_TMP, ROOM_BINDING_FILE);
  await files.syncDir('');
}

export function freshBindingId(inUse) {
  for (let id = 1; id < 256; id += 1) if (!inUse.has(id)) return id;
  throw new RoomBindingError('ROOM_BINDING_IDS_SPENT');
}
