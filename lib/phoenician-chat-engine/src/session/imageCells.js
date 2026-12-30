import fs from 'node:fs/promises';
import path from 'node:path';
import { randomFillSync } from 'node:crypto';
import { MEDIA_MAX_BYTES } from '../../lib/phoenician-core/js/core/media.js';
import { sealedSizeRange } from '../engine/media.js';

export const IMAGE_CELLS = 32;
export const IMAGE_CELL_BYTES = sealedSizeRange(MEDIA_MAX_BYTES.tox).max;
export const IMAGE_CELLS_DIR = 'media';
export const VAULT_CELLS_DIR = 'vault';
const FILE_BYTES = IMAGE_CELLS * IMAGE_CELL_BYTES;
const FILE_MODE = 0o600;

export const imageCellsPath = (dataDir, slotId, dir = IMAGE_CELLS_DIR) => path.join(dataDir, dir, slotId);

const randomBytes = (length) => randomFillSync(Buffer.alloc(length));

export const isBlobLength = (length) => Number.isInteger(length) && length >= 1 && length <= IMAGE_CELL_BYTES;

function checkCell(cell) {
  if (!Number.isInteger(cell) || cell < 0 || cell >= IMAGE_CELLS) throw new RangeError(`image cells: no cell ${cell}`);
}

async function fileSize(file) {
  try {
    return (await fs.stat(file)).size;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function ensureImageCells(dataDir, slotId, dir = IMAGE_CELLS_DIR) {
  const file = imageCellsPath(dataDir, slotId, dir);
  if (await fileSize(file) === FILE_BYTES) return false;
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.tmp`;
  const handle = await fs.open(temp, 'w', FILE_MODE);
  try {
    await handle.writeFile(randomBytes(FILE_BYTES));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await fs.rename(temp, file);
  return true;
}

export async function openImageCells(dataDir, slotId, dir = IMAGE_CELLS_DIR) {
  const handle = await fs.open(imageCellsPath(dataDir, slotId, dir), 'r+');
  const at = (cell) => cell * IMAGE_CELL_BYTES;

  async function writeCell(cell, bytes) {
    await handle.write(bytes, 0, IMAGE_CELL_BYTES, at(cell));
    await handle.sync();
  }

  return {
    async read(cell, length) {
      checkCell(cell);
      if (!isBlobLength(length)) return null;
      const blob = Buffer.alloc(length);
      const { bytesRead } = await handle.read(blob, 0, length, at(cell));
      return bytesRead === length ? new Uint8Array(blob) : null;
    },
    async write(cell, blob) {
      checkCell(cell);
      if (!(blob instanceof Uint8Array) || !isBlobLength(blob.length)) {
        throw new RangeError('image cells: the blob does not fit a cell');
      }
      const bytes = randomBytes(IMAGE_CELL_BYTES);
      bytes.set(blob);
      await writeCell(cell, bytes);
    },
    async wipe(cell) {
      checkCell(cell);
      await writeCell(cell, randomBytes(IMAGE_CELL_BYTES));
    },
    close: () => handle.close(),
  };
}

export async function removeImageCells(dataDir, slotId, dir = IMAGE_CELLS_DIR) {
  await fs.rm(imageCellsPath(dataDir, slotId, dir), { force: true });
}
