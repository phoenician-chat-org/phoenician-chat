import { RING_MARK_BYTES } from '../../lib/phoenician-core/js/lib/deadline.js';
import { RING_MARK_FILE } from '../../src/session/deadlineKeys.js';

const denied = (path) => Object.assign(new Error(`denied ${path}`), { code: 'EACCES' });

function denying(files, ops, refuses) {
  const out = { ...files };
  for (const op of ops) {
    out[op] = async (path, ...rest) => {
      if (refuses(path)) throw denied(path);
      return files[op](path, ...rest);
    };
  }
  return out;
}

export const MARK_DAMAGE = Object.freeze({
  oneByte: { bytes: new Uint8Array(1), files: null },
  undecodable: { bytes: new Uint8Array(RING_MARK_BYTES).fill(0xff), files: null },
  missing: { bytes: null, files: null },
  unreadable: { files: (files) => denying(files, ['openFile'], (path) => path === RING_MARK_FILE) },
  unwritable: {
    bytes: null,
    files: (files) => denying(files, ['createFile', 'rename', 'unlink', 'mkdir'], (path) => !path.includes('/')),
  },
});

export function damageMark(disk, damage) {
  const { bytes } = MARK_DAMAGE[damage];
  if (bytes === undefined) return;
  disk.unlink(RING_MARK_FILE);
  if (bytes === null) return;
  disk.create(RING_MARK_FILE);
  disk.write(RING_MARK_FILE, 0, bytes);
}
