import { isRing } from '../../lib/phoenician-core/js/lib/ring.js';
import {
  SEALED_RING_BYTES, openSealedRing, readSealedRing, sealRing, sealedRingLive,
} from '../../lib/phoenician-core/js/lib/sealedRing.js';
import { RING_FILE as OLD_RING_FILE } from './ring.js';

export const SEALED_RING_FILE = 'ring-sealed';
export const SEALED_RING_TMP = `${SEALED_RING_FILE}.tmp`;
export const OLD_RING_MAX_BYTES = 1 << 20;
export const SEALED_RING_HELD = 'SEALED_RING_HELD';

async function readWhole(files, name, maxBytes) {
  const { size } = await files.stat(name);
  if (size > maxBytes) return null;
  const h = await files.openFile(name, { write: false });
  try {
    return await files.read(h, 0, size);
  } finally {
    await files.close(h);
  }
}

export async function readOldRingFile(files) {
  if (!(await files.exists(OLD_RING_FILE))) return null;
  const bytes = await readWhole(files, OLD_RING_FILE, OLD_RING_MAX_BYTES);
  if (!bytes) return null;
  let ring;
  try {
    ring = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  return isRing(ring) ? ring : null;
}

async function readSealedFile(files) {
  if (!(await files.exists(SEALED_RING_FILE))) return null;
  return readWhole(files, SEALED_RING_FILE, SEALED_RING_BYTES);
}

const askOf = (deadlines) => (cls, slot) => deadlines.ask(cls, slot);

export async function sealOldRing(files, deadlines, openedRing = () => readOldRingFile(files)) {
  const opened = await openedRing();
  const ring = isRing(opened) ? opened : null;
  if (!ring) return false;
  const effective = Math.max(await deadlines.effective(), ring.seen ?? 0);
  const held = await readSealedFile(files);
  if (held && readSealedRing(held)?.id !== ring.id && sealedRingLive(held, effective)) {
    throw Object.assign(new Error('sealed ring: another ring is still live'), { code: SEALED_RING_HELD });
  }
  const bytes = await sealRing(ring, askOf(deadlines), effective);
  const h = await files.createFile(SEALED_RING_TMP, { exclusive: false });
  try {
    await files.write(h, 0, bytes);
    await files.sync(h);
  } finally {
    await files.close(h);
  }
  await files.rename(SEALED_RING_TMP, SEALED_RING_FILE);
  await files.syncDir('');
  return true;
}

export async function openSealedOldRing(files, deadlines) {
  const bytes = await readSealedFile(files);
  if (!bytes) return null;
  return openSealedRing(bytes, askOf(deadlines), await deadlines.effective());
}

export async function sealedRingSeen(files) {
  const bytes = await readSealedFile(files);
  return bytes ? readSealedRing(bytes)?.seen ?? 0 : 0;
}

export async function removeDeadSealedRing(files, effectiveSeconds) {
  const bytes = await readSealedFile(files);
  if (!bytes || sealedRingLive(bytes, effectiveSeconds)) return false;
  if (await files.exists(SEALED_RING_TMP)) await files.unlink(SEALED_RING_TMP);
  await files.unlink(SEALED_RING_FILE);
  await files.syncDir('');
  return true;
}
