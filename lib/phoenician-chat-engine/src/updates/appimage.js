import crypto from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

export const APPIMAGE_MODE = 0o755;
const NOT_WRITABLE = new Set(['EACCES', 'EPERM', 'EROFS']);

async function sha256Of(file) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

export const stagingPathFor = (appImage) => path.join(
  path.dirname(appImage),
  `.${path.basename(appImage)}.update-${crypto.randomBytes(8).toString('hex')}`,
);

async function placeVerified(file, sha256, staging, target) {
  try {
    await fs.copyFile(file, staging, fs.constants.COPYFILE_EXCL);
    await fs.chmod(staging, APPIMAGE_MODE);
    const fh = await fs.open(staging, 'r+');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (await sha256Of(staging) !== sha256) throw new Error('The update does not match its signed hash.');
    await fs.rename(staging, target);
  } catch (err) {
    await fs.unlink(staging).catch(() => {});
    throw err;
  }
}

export async function swapAppImage({
  appImage, file, sha256, downloadsDir,
}) {
  if (typeof appImage !== 'string' || !path.isAbsolute(appImage)) throw new TypeError('appImage is an absolute path');
  if (typeof file !== 'string' || typeof sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(sha256)) throw new TypeError('file and sha256 are given');
  try {
    await placeVerified(file, sha256, stagingPathFor(appImage), appImage);
    return { replaced: true };
  } catch (err) {
    if (!NOT_WRITABLE.has(err?.code) || typeof downloadsDir !== 'string') throw err;
  }
  const saved = path.join(downloadsDir, path.basename(file));
  await fs.mkdir(downloadsDir, { recursive: true });
  await placeVerified(file, sha256, stagingPathFor(saved), saved);
  return { saved };
}
