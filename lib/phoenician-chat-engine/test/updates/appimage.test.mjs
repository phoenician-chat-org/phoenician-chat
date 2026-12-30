import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from '../helpers.mjs';
import { APPIMAGE_MODE, stagingPathFor, swapAppImage } from '../../src/updates/appimage.js';

const OLD = Buffer.from('the running appimage');
const NEW = Buffer.from('the verified new appimage');
const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const posixModes = process.platform !== 'win32';
const canLoseWrite = posixModes && process.getuid?.() !== 0;

async function staged() {
  const installDir = await tempDir();
  const updateDir = await tempDir();
  const downloadsDir = path.join(await tempDir(), 'Downloads');
  const appImage = path.join(installDir, 'Phoenician.AppImage');
  await fs.writeFile(appImage, OLD, { mode: APPIMAGE_MODE });
  const file = path.join(updateDir, 'Phoenician-0.5.0-x86_64.AppImage');
  await fs.writeFile(file, NEW, { mode: 0o600 });
  return {
    installDir, downloadsDir, appImage, file,
  };
}

test('the staging file is a new name in the AppImage\'s own directory', () => {
  const appImage = path.resolve('/home/someone/Apps/Phoenician.AppImage');
  const staging = stagingPathFor(appImage);
  assert.equal(path.dirname(staging), path.dirname(appImage));
  assert.notEqual(staging, appImage);
  assert.notEqual(stagingPathFor(appImage), staging);
});

test('a swap replaces the AppImage under the same name, executable, and leaves no staging file', async () => {
  const s = await staged();
  assert.deepEqual(await swapAppImage({ ...s, sha256: sha256(NEW) }), { replaced: true });
  assert.deepEqual(await fs.readFile(s.appImage), NEW);
  assert.deepEqual(await fs.readdir(s.installDir), ['Phoenician.AppImage']);
  if (posixModes) assert.equal((await fs.stat(s.appImage)).mode & 0o777, APPIMAGE_MODE);
});

test('a hash that does not match after the copy throws and leaves the old AppImage byte-equal', async () => {
  const s = await staged();
  await assert.rejects(swapAppImage({ ...s, sha256: sha256(Buffer.from('another build')) }));
  assert.deepEqual(await fs.readFile(s.appImage), OLD);
  assert.deepEqual(await fs.readdir(s.installDir), ['Phoenician.AppImage']);
});

test('a read-only AppImage directory saves the file to Downloads and leaves the old AppImage byte-equal', { skip: !canLoseWrite && 'needs POSIX modes and a non-root user' }, async (t) => {
  const s = await staged();
  await fs.chmod(s.installDir, 0o555);
  t.after(() => fs.chmod(s.installDir, 0o755));
  const outcome = await swapAppImage({ ...s, sha256: sha256(NEW) });
  assert.deepEqual(outcome, { saved: path.join(s.downloadsDir, 'Phoenician-0.5.0-x86_64.AppImage') });
  assert.deepEqual(await fs.readFile(outcome.saved), NEW);
  assert.equal((await fs.stat(outcome.saved)).mode & 0o777, APPIMAGE_MODE);
  assert.deepEqual(await fs.readFile(s.appImage), OLD);
  assert.deepEqual(await fs.readdir(s.installDir), ['Phoenician.AppImage']);
});

test('a relative AppImage path or a malformed hash is refused before any copy', async () => {
  const s = await staged();
  await assert.rejects(swapAppImage({ ...s, appImage: 'Phoenician.AppImage', sha256: sha256(NEW) }), TypeError);
  await assert.rejects(swapAppImage({ ...s, sha256: 'not a hash' }), TypeError);
  assert.deepEqual(await fs.readFile(s.appImage), OLD);
});
