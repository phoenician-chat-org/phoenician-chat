import fs from 'node:fs/promises';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after } from 'node:test';
import { createFakeDriverNetwork } from '../src/driver/fake.js';

const tempDirs = [];
after(() => Promise.all(tempDirs.map((dir) => fs.rm(dir, {
  recursive: true, force: true, maxRetries: 10, retryDelay: 50,
}))));

export async function tempDir() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'phoenician-chat-engine-'));
  tempDirs.push(dir);
  return dir;
}

export function tempDirSync(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

const PBKDF2_PROFILE = new URL('./fixtures/profile-pbkdf2/', import.meta.url);

export async function pbkdf2Profile() {
  const dataDir = await tempDir();
  await fs.cp(new URL('data/', PBKDF2_PROFILE), dataDir, { recursive: true });
  return { dataDir, ...JSON.parse(await fs.readFile(new URL('about.json', PBKDF2_PROFILE), 'utf8')) };
}

export const acceptAnyPassphrase = async () => ({ score: 4, warning: '' });

export const toxLikeDriver = () => createFakeDriverNetwork({ id: 'tox', recordBytes: 4096 }).driver;

export const simplexLikeDriver = () => createFakeDriverNetwork({
  id: 'simplex', recordBytes: 1024, storeAndForward: true, maxTextBytes: 12000, media: 'pieces', handshake: 'text',
}).driver;

export const DRIVER_BUILDS = {
  'tox-like': () => [toxLikeDriver()],
  'simplex-like': () => [simplexLikeDriver()],
  'two drivers': () => [toxLikeDriver(), simplexLikeDriver()],
};

export const slotPath = (dataDir, slotId) => path.join(dataDir, 'slots', slotId);

export async function readSlotFile(dataDir, slotId) {
  return fs.readFile(slotPath(dataDir, slotId), 'utf8');
}

export const secretHex = (state) => Buffer.from(state.secret).toString('hex');

export function identitiesOf(session, drivers) {
  return Object.fromEntries(drivers.map((driver) => [driver.id, secretHex(session.identity(driver.id))]));
}
