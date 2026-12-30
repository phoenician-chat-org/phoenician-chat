import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';

export const HALF_SETTING_FILE = 'half.json';
export const REMEMBERED_HALVES = Object.freeze(['direct', 'tor']);
const MAX_SETTING_BYTES = 256;

const settingPath = (dataDir) => path.join(dataDir, HALF_SETTING_FILE);

export async function readRememberedHalf(dataDir) {
  try {
    const text = await fs.readFile(settingPath(dataDir), 'utf8');
    if (text.length > MAX_SETTING_BYTES) return null;
    const half = JSON.parse(text)?.half;
    return REMEMBERED_HALVES.includes(half) ? half : null;
  } catch {
    return null;
  }
}

export function rememberedHalfText(half) {
  if (!REMEMBERED_HALVES.includes(half)) throw new TypeError(`half is one of ${REMEMBERED_HALVES.join(', ')}`);
  return `${JSON.stringify({ v: 1, half })}\n`;
}

export async function writeRememberedHalf(dataDir, half) {
  const text = rememberedHalfText(half);
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const tmpPath = path.join(dataDir, `.tmp-half-${crypto.randomBytes(8).toString('hex')}`);
  try {
    const fh = await fs.open(tmpPath, 'wx', 0o600);
    try {
      await fh.writeFile(text, 'utf8');
      await fh.sync();
    } finally {
      await fh.close();
    }
    await fs.rename(tmpPath, settingPath(dataDir));
  } catch (err) {
    await fs.unlink(tmpPath).catch(() => {});
    throw err;
  }
}
