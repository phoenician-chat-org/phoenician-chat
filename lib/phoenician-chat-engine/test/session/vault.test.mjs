import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { VAULT_FILES, VAULT_RECORD_BYTES, VAULT_DEVICES } from '../../src/session/session.js';
import { openSlotProfiles } from '../fast-kdf.mjs';
import { makeDevice } from '../helpers/device.mjs';
import {
  IMAGE_CELLS, IMAGE_CELL_BYTES, VAULT_CELLS_DIR, imageCellsPath,
} from '../../src/session/imageCells.js';
import { decryptVault, encryptVault } from '../../lib/phoenician-core/js/lib/crypto.js';
import { readSlot, writeSlot } from '../../lib/phoenician-core/node/slots.js';
import { MAX_DEVICE_CARD_CHARS } from '../../lib/phoenician-core/js/lib/seal.js';
import { deriveUnlockVaultKey } from '../../lib/phoenician-core/js/core/security.js';
import { newMediaId, generateMediaKey } from '../../lib/phoenician-core/js/core/media.js';
import { toBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { tempDir, toxLikeDriver } from '../helpers.mjs';
import { png } from '../desktop/helpers.mjs';

const PIN = 'vault pin 123';
const image = (i = 0) => ({
  mime: 'image/png', bytes: png(2000 + i), w: 40, h: 30, at: Date.UTC(2027, 0, 1) + i,
});

async function profile(t) {
  const dataDir = await tempDir(t);
  const profiles = await openSlotProfiles(dataDir, { drivers: [toxLikeDriver()] });
  t.after(() => profiles.close());
  const session = await profiles.create({ normalPin: PIN, duressPin: 'other pin 456', name: 'Me' });
  return { dataDir, profiles, session };
}

async function vaultPlaintextLength(dataDir, slotId) {
  const doc = await readSlot(dataDir, slotId);
  const { vaultKey } = await deriveUnlockVaultKey(PIN, doc.security);
  return (await decryptVault(vaultKey, doc.vault)).length;
}

test('the Vault adds, lists, reads and removes files across a lock and an unlock', async (t) => {
  const p = await profile(t);
  const first = image(1);
  const id = await p.session.vault.add(first);
  const second = await p.session.vault.add(image(2));
  p.session.lock();
  const { session } = await p.profiles.unlock(PIN);
  assert.deepEqual((await session.vault.list()).map((f) => [f.id, f.mime, f.bytes, f.w, f.h, f.at]), [
    [id, 'image/png', first.bytes.length, 40, 30, first.at],
    [second, 'image/png', image(2).bytes.length, 40, 30, image(2).at],
  ]);
  const read = await session.vault.read(id);
  assert.deepEqual([read.mime, read.bytes], ['image/png', first.bytes]);
  await session.vault.remove(id);
  assert.deepEqual((await session.vault.list()).map((f) => f.id), [second]);
  await assert.rejects(session.vault.read(id), { code: 'NO_SUCH_FILE' });
});

test(`the Vault holds ${VAULT_FILES} files, refuses the next, and its record is always ${VAULT_RECORD_BYTES} bytes of plaintext`, async (t) => {
  const p = await profile(t);
  const empty = await vaultPlaintextLength(p.dataDir, p.session.slotId);
  for (let i = 0; i < VAULT_FILES; i += 1) await p.session.vault.add(image(i));
  await assert.rejects(p.session.vault.add(image(99)), { code: 'VAULT_FULL' });
  assert.equal((await p.session.vault.list()).length, VAULT_FILES);
  assert.equal(await vaultPlaintextLength(p.dataDir, p.session.slotId), empty);
  assert.equal(empty, VAULT_RECORD_BYTES);
});

test('destroy removes the Vault cell file with the profile', async (t) => {
  const p = await profile(t);
  await p.session.vault.add(image());
  const file = imageCellsPath(p.dataDir, p.session.slotId, VAULT_CELLS_DIR);
  await fs.stat(file);
  assert.equal((await p.session.destroy(PIN)).outcome, 'deleted');
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
});

test('Vault devices: add, list and remove; a fifth, a bad name and a name that exists are refused; the record stays its size with 4 devices and 32 files', async (t) => {
  const p = await profile(t);
  const empty = await vaultPlaintextLength(p.dataDir, p.session.slotId);
  const cards = [];
  for (let i = 0; i < VAULT_DEVICES; i += 1) {
    const { card } = await makeDevice(['phoenician-view', `--n${i}`, '{PHV_FILE}']);
    cards.push(card);
    await p.session.vault.addDevice({ name: `laptop-${i}`, card, at: i });
  }
  await assert.rejects(p.session.vault.addDevice({ name: 'laptop-9', card: cards[0], at: 9 }), { code: 'DEVICES_FULL' });
  await assert.rejects(p.session.vault.addDevice({ name: 'Laptop', card: cards[0], at: 9 }), { code: 'BAD_DEVICE_NAME' });
  await assert.rejects(p.session.vault.addDevice({ name: 'laptop-0', card: cards[1], at: 9 }), { code: 'DEVICE_EXISTS' });
  await p.session.vault.addDevice({ name: 'laptop-0', card: cards[1], at: 9, replace: true });
  for (let i = 0; i < VAULT_FILES; i += 1) await p.session.vault.add(image(i));
  assert.equal(await vaultPlaintextLength(p.dataDir, p.session.slotId), empty);
  p.session.lock();
  const { session } = await p.profiles.unlock(PIN);
  const devices = await session.vault.devices();
  assert.deepEqual(devices.map((d) => d.name).sort(), ['laptop-0', 'laptop-1', 'laptop-2', 'laptop-3']);
  assert.equal(devices.find((d) => d.name === 'laptop-0').card, cards[1]);
  await session.vault.removeDevice('laptop-2');
  assert.equal((await session.vault.devices()).length, 3);
  assert.equal((await session.vault.list()).length, VAULT_FILES, 'devices and files are kept apart');
  await assert.rejects(session.vault.removeDevice('laptop-2'), { code: 'NO_SUCH_DEVICE' });
});

async function cellsStartingWithALength(file) {
  const bytes = await fs.readFile(file);
  let count = 0;
  for (let cell = 0; cell < IMAGE_CELLS; cell += 1) {
    const length = bytes.readUInt32BE(cell * IMAGE_CELL_BYTES);
    if (length > 0 && length <= IMAGE_CELL_BYTES) count += 1;
  }
  return count;
}

test('a stored cell does not start with the length of its image', async (t) => {
  const p = await profile(t);
  const vaultFile = imageCellsPath(p.dataDir, p.session.slotId, VAULT_CELLS_DIR);
  const mediaFile = imageCellsPath(p.dataDir, p.session.slotId);
  for (let i = 0; i < 12; i += 1) await p.session.vault.add(image(i));
  for (let i = 0; i < 12; i += 1) {
    await p.session.imageCells.write(p.session.imageCells.claim('contact-1'), crypto.getRandomValues(new Uint8Array(3000)));
  }
  p.session.lock();
  const { outcome, session } = await p.profiles.unlock('other pin 456');
  assert.equal(outcome, 'duress');
  assert.deepEqual(await session.vault.list(), []);
  session.lock();
  assert.ok(await cellsStartingWithALength(vaultFile) <= 1);
  assert.ok(await cellsStartingWithALength(mediaFile) <= 1);
});

test('a file added as exportable lists as exportable after a lock and an unlock; one added without, or with anything but true, does not', async (t) => {
  const p = await profile(t);
  const allowed = await p.session.vault.add({ ...image(1), exportable: true });
  const plain = await p.session.vault.add(image(2));
  const truthy = await p.session.vault.add({ ...image(3), exportable: 1 });
  const refused = await p.session.vault.add({ ...image(4), exportable: false });
  const expected = [[allowed, true], [plain, false], [truthy, false], [refused, false]];
  assert.deepEqual((await p.session.vault.list()).map((f) => [f.id, f.exportable]), expected);
  p.session.lock();
  const { session } = await p.profiles.unlock(PIN);
  assert.deepEqual((await session.vault.list()).map((f) => [f.id, f.exportable]), expected);
  assert.deepEqual((await session.vault.read(allowed)).bytes, image(1).bytes);
});

test('a full Vault of exportable files with every device card fits its record, at the same stored length as an empty one', async (t) => {
  const p = await profile(t);
  const empty = await vaultPlaintextLength(p.dataDir, p.session.slotId);
  for (let i = 0; i < VAULT_FILES; i += 1) await p.session.vault.add({ ...image(i), exportable: true });
  for (let i = 0; i < VAULT_DEVICES; i += 1) {
    await p.session.vault.addDevice({ name: `${i}`.padEnd(32, 'a'), card: 'A'.repeat(MAX_DEVICE_CARD_CHARS), at: Number.MAX_SAFE_INTEGER });
  }
  assert.equal((await p.session.vault.list()).filter((f) => f.exportable).length, VAULT_FILES);
  assert.equal(await vaultPlaintextLength(p.dataDir, p.session.slotId), empty);
  assert.equal(empty, VAULT_RECORD_BYTES);
});

test('the stored history record has the same length with and without the export permission of a kept image', async (t) => {
  const p = await profile(t);
  const kept = {
    id: newMediaId(), mime: 'image/png', b: 2000, w: 40, h: 30, k: toBase64(generateMediaKey()),
  };
  const entry = (i) => ({
    c: 'c', d: 'in', i, at: Date.UTC(2027, 0, 1),
  });
  const storedLength = async () => (await readSlot(p.dataDir, p.session.slotId)).history.ciphertext.length;
  await p.session.saveHistory({ v: 1, messages: [entry(kept)] });
  const without = await storedLength();
  await p.session.saveHistory({ v: 1, messages: [entry({ ...kept, o: 1 })] });
  assert.equal(await storedLength(), without);
  assert.equal(p.session.history.messages[0].i.o, 1);
  p.session.lock();
  const { session } = await p.profiles.unlock(PIN);
  assert.equal(session.history.messages[0].i.o, 1);
});

test('a stored Vault file whose permission is anything but 1 is not listed after an unlock, and never as exportable', async (t) => {
  const p = await profile(t);
  const tampered = await p.session.vault.add({ ...image(1), exportable: true });
  const allowed = await p.session.vault.add({ ...image(2), exportable: true });
  const plain = await p.session.vault.add(image(3));
  const { slotId } = p.session;
  p.session.lock();
  const doc = await readSlot(p.dataDir, slotId);
  const { vaultKey } = await deriveUnlockVaultKey(PIN, doc.security);
  const record = JSON.parse(await decryptVault(vaultKey, doc.vault));
  record.files.find((f) => f.id === tampered).o = 2;
  record.files.find((f) => f.id === plain).o = undefined;
  const text = JSON.stringify(record);
  const sealed = await encryptVault(vaultKey, text + ' '.repeat(VAULT_RECORD_BYTES - text.length));
  await writeSlot(p.dataDir, slotId, { ...doc, vault: { phoenician: 1, type: doc.vault.type, ...sealed } });
  const { session } = await p.profiles.unlock(PIN);
  assert.deepEqual((await session.vault.list()).map((f) => [f.id, f.exportable]), [[allowed, true], [plain, false]]);
});
