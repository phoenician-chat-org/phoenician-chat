import fs from 'node:fs/promises';
import path from 'node:path';
import { openProfiles } from '../fast-kdf.mjs';
import { generateMediaKey, newMediaId, sealMedia } from '../../lib/phoenician-core/js/core/media.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { CHAIN_SPECS, seedClassChains } from '../../lib/phoenician-core/js/lib/chain.js';
import { CONTACT_FORMAT } from '../../lib/phoenician-core/js/core/contact.js';
import { nodeRoomFiles } from '../../src/session/roomStore.js';
import { linuxDeviceKeys } from '../../src/session/deviceKeys.js';
import { createDeadlineKeys, linuxDeadlineDevice } from '../../src/session/deadlineKeys.js';
import { simplexLikeDriver, tempDir, toxLikeDriver } from '../helpers.mjs';
import { recordingFiles, recordingKeys } from './roomKeys.mjs';
import { seeded } from './roomDriver.mjs';
import { manualTimers } from './roomSessionWorld.mjs';

export const V6_PUBLIC_KEY = Object.freeze({ kty: 'EC', crv: 'P-384', x: 'x', y: 'y' });

export const NORMAL = '4141';
export const DURESS = '4242';
export const OTHER = '4343';
export const OLD_NAME = 'Old profile';
export const IMAGE_TEXT = 'old image bytes';
export const VAULT_TEXT = 'old vault bytes';
export const DB_BYTES = 4096;
export const PNG = 'image/png';
export const SLOT_MS = CHAIN_SPECS.h.slotSeconds * 1000;
const HOUR_MS = CHAIN_SPECS.d.slotSeconds * 1000;
export const FIRST_SLOT_OF_HOUR_MS = Math.floor(Date.now() / HOUR_MS) * HOUR_MS + SLOT_MS / 2;

const bytesOf = (pin) => new TextEncoder().encode(pin);
const builds = () => [toxLikeDriver(), simplexLikeDriver()];

export async function oldProfileIn(dataDir, {
  normal = NORMAL, duress = DURESS, name = OLD_NAME, image = true, vault = true, contacts = 2, databases = true,
  container = undefined, bigCell = false, replay = 0, hardware = null, contactFormat = CONTACT_FORMAT,
} = {}) {
  const profiles = await openProfiles(dataDir, { drivers: builds(), rooms: false, hardware });
  const session = await profiles.create({
    normalPin: bytesOf(normal), duressPin: duress && bytesOf(duress), name, ...(container ? { containerBytes: container } : {}),
  });
  const at = Math.floor(Date.now() / 1000);
  if (image) {
    const key = generateMediaKey();
    const imageBytes = bigCell ? new Uint8Array(200_000).fill(7) : new TextEncoder().encode(IMAGE_TEXT);
    const blob = await sealMedia(key, { mime: PNG, bytes: imageBytes });
    const cell = session.imageCells.claim('c0');
    await session.imageCells.write(cell, blob);
    await session.saveHistory({
      v: 1,
      messages: [
        { c: 'c0', d: 'in', w: 'sealed text', x: at + 86_400, at },
        {
          c: 'c0', d: 'in', i: { id: newMediaId(), mime: PNG, b: imageBytes.length, w: 1, h: 1, k: toBase64(key), cell, z: blob.length }, at: at + 1,
        },
      ],
    });
  }
  if (vault) await session.vault.add({ mime: PNG, bytes: new TextEncoder().encode(VAULT_TEXT), w: 1, h: 1, at });
  const ring = session.ring.get();
  for (let i = 0; i < contacts; i += 1) {
    await session.store.addContact({
      id: `c${i}`, name: `contact ${i}`, createdAt: at, myPublicKey: V6_PUBLIC_KEY, myKemSeed: 'seed', myKemPublicKey: 'kem', myKemKeyHash: 'kem hash', pseudonym: `x${i}`, format: contactFormat,
      ...(replay ? { replayCache: Array.from({ length: replay }, (_, n) => ({ ts: at - n, h: toBase64(new Uint8Array(32).fill(n % 256)) })) } : {}),
      fsSend: await seedClassChains(crypto.getRandomValues(new Uint8Array(32)), at, ring),
      fsReceive: await seedClassChains(crypto.getRandomValues(new Uint8Array(32)), at, ring),
    });
  }
  const slotId = session.slotId;
  await session.lock();
  await profiles.close();
  if (databases) {
    await fs.mkdir(path.join(dataDir, 'db'), { recursive: true });
    for (const name of [`${slotId}_chat.db`, `${slotId}_agent.db`, `${slotId}_chat.db-wal`, `${slotId}-tor_chat.db`]) {
      await fs.writeFile(path.join(dataDir, 'db', name), crypto.getRandomValues(new Uint8Array(DB_BYTES)));
    }
  }
  return slotId;
}

export async function copyDir(dataDir) {
  const copy = await tempDir();
  await fs.cp(dataDir, copy, { recursive: true });
  return copy;
}

export function roomsOn(dataDir, { seed = 'migrate', log = () => null, timers = manualTimers(), ...extra } = {}) {
  const files = recordingFiles(nodeRoomFiles(dataDir), log);
  return {
    files,
    keys: recordingKeys(linuxDeviceKeys({ machineId: async () => 'cd'.repeat(16), clockNs: () => 1n }), log),
    bootId: async () => new Uint8Array(16).fill(3),
    deadlines: createDeadlineKeys({ device: linuxDeadlineDevice(files), files }),
    minFree: 0,
    random: seeded(`${seed} unlock`),
    storeRandom: seeded(`${seed} store`),
    sessionRandom: seeded(`${seed} session`),
    timers,
    ...extra,
  };
}

export async function openWithRooms(dataDir, options = {}) {
  return openProfiles(dataDir, { drivers: builds(), rooms: roomsOn(dataDir, options) });
}

export async function unlockWithRooms(dataDir, pin, options = {}) {
  const profiles = await openWithRooms(dataDir, options);
  const result = await profiles.unlock(bytesOf(pin));
  return { profiles, result };
}

export async function listing(dataDir) {
  const out = [];
  async function walk(rel) {
    for (const name of (await fs.readdir(path.join(dataDir, rel))).sort()) {
      const p = rel ? `${rel}/${name}` : name;
      const stat = await fs.stat(path.join(dataDir, p));
      out.push(p);
      if (stat.isDirectory()) await walk(p);
    }
  }
  await walk('');
  return out;
}

export { bytesOf, builds };
