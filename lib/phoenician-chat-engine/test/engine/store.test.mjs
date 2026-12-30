import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { MODES, makeUser, restart, connect, settle } from './helpers.mjs';
import { png } from '../desktop/helpers.mjs';
import { makeDevice } from '../helpers/device.mjs';
import { TEST_BLOCKS, contentOf, patterned } from '../helpers/containerFiles.mjs';
import { STORE_QUARANTINE_MAX, STORE_TITLE_MAX } from '../../src/engine/engine.js';
import { CONTAINER_SIZES } from '../../lib/phoenician-core/js/lib/container.js';
import {
  VAULT_BODY_KIND, VAULT_SLOT_KIND, newChunkedFile, createChunkSealer, chunkedDeviceHeader, sealVaultFileFor,
} from '../../lib/phoenician-core/js/lib/vault.js';
import { concatBytes } from '../../lib/phoenician-core/js/lib/bytes.js';
import { oldChunkedBody } from '../helpers/oldVaultBody.mjs';

const CONTAINER = { containerBytes: CONTAINER_SIZES[0], containerBlocks: TEST_BLOCKS };
const V1 = JSON.parse(fs.readFileSync(new URL('../../lib/phoenician-core/test/fixtures/seal-v1.json', import.meta.url), 'utf8'));

const pdf = (length, salt = 0) => concatBytes(new TextEncoder().encode('%PDF-1.7\n'), patterned(length, salt));
const readerOf = (bytes) => async (position, length) => bytes.slice(position, position + length);
const fileOf = (bytes) => ({ size: bytes.length, read: readerOf(bytes) });

async function vault(t) {
  const net = MODES['tox-like']();
  return { net, user: await makeUser(t, net, CONTAINER) };
}

async function sealedToCard(card, { mime = 'application/pdf', bytes }) {
  const { fileKey, fileId } = newChunkedFile();
  const sealer = createChunkSealer({ fileKey, fileId, mime, size: bytes.length });
  const header = await chunkedDeviceHeader({
    card, fileId, fileKey, bodyKind: VAULT_BODY_KIND.chunkedV2,
  });
  return concatBytes(header, await sealer.next(bytes), await sealer.end());
}

const kindsOf = (header) => ({ slotKind: header[4], bodyKind: header[5] });

async function joined(pieces) {
  const parts = [];
  for await (const piece of pieces) parts.push(piece);
  return concatBytes(...parts);
}

const containerContent = async (dataDir) => Object.fromEntries(Object.entries(await contentOf(dataDir)).filter(([file]) => file.startsWith('container/')));

test('a PDF and an image added to the store read back whole and in ranges', async (t) => {
  const { user } = await vault(t);
  const doc = pdf(200_000);
  const image = png(5000);
  const docId = await user.engine.addToStore({ mime: 'application/pdf', title: 'Lease', ...fileOf(doc) });
  const imageId = await user.engine.addToStore({ mime: 'image/png', ...fileOf(image) });
  assert.deepEqual(await user.engine.storeFile(docId), doc);
  assert.deepEqual(await user.engine.storeFile(imageId), image);
  assert.deepEqual(await user.engine.storeFile(docId, { from: 70_000, to: 140_000 }), doc.slice(70_000, 140_000));
  assert.equal(await user.engine.storeFileSize(docId), doc.length);
  assert.equal(await user.engine.storeFileSize(imageId), image.length);
  await assert.rejects(user.engine.storeFileSize('0'.repeat(32)), { code: 'NOT_AVAILABLE' });
  const listed = await user.engine.storeFiles();
  assert.deepEqual(listed.map(({ id, mime, title }) => ({ id, mime, title })).sort((a, b) => a.id.localeCompare(b.id)), [
    { id: docId, mime: 'application/pdf', title: 'Lease' },
    { id: imageId, mime: 'image/png', title: '' },
  ].sort((a, b) => a.id.localeCompare(b.id)));
  await user.engine.removeFromStore(docId);
  assert.deepEqual((await user.engine.storeFiles()).map((f) => f.id), [imageId]);
  await assert.rejects(user.engine.storeFile(docId), { code: 'NOT_AVAILABLE' });
});

test('an unknown type, and bytes that are not of the type given, are refused', async (t) => {
  const { user } = await vault(t);
  await assert.rejects(user.engine.addToStore({ mime: 'text/plain', ...fileOf(new TextEncoder().encode('hello')) }), { code: 'BAD_TYPE' });
  await assert.rejects(user.engine.addToStore({ mime: 'image/png', ...fileOf(pdf(100)) }), { code: 'BAD_TYPE' });
  await assert.rejects(user.engine.addToStore({ mime: 'application/pdf', ...fileOf(png(500)) }), { code: 'BAD_TYPE' });
  assert.deepEqual(await user.engine.storeFiles(), []);
});

test('a title with control characters or a line break is stored as one clean line', async (t) => {
  const { user } = await vault(t);
  const unsafe = [0x07, 0x0d, 0x0a, 0x2028, 0x202e].map((code) => String.fromCharCode(code));
  const id = await user.engine.addToStore({ mime: 'application/pdf', title: ` Tax${unsafe[0]} 2026${unsafe[1]}${unsafe[2]}second${unsafe[3]}line${unsafe[4]} `, ...fileOf(pdf(100)) });
  const [{ title }] = (await user.engine.storeFiles()).filter((f) => f.id === id);
  assert.ok(unsafe.every((c) => !title.includes(c)));
  assert.match(title, /^Tax.* 2026.*second.*line/u);
  const long = await user.engine.addToStore({ mime: 'application/pdf', title: 'x'.repeat(500), ...fileOf(pdf(100)) });
  assert.equal((await user.engine.storeFiles()).find((f) => f.id === long).title.length, STORE_TITLE_MAX);
});

test('Save sealed yields pieces that open as the file, and no longer open after a duress unlock', async (t) => {
  const { net, user } = await vault(t);
  const doc = pdf(150_000, 3);
  const id = await user.engine.addToStore({ mime: 'application/pdf', ...fileOf(doc) });
  const sealed = await joined(await user.engine.sealStoreFile(id));
  assert.deepEqual(await user.engine.openSealedFile(sealed), { mime: 'application/pdf', bytes: doc, expiresAt: null });
  const duress = await restart(t, net, user, user.duressPin, { containerBlocks: TEST_BLOCKS });
  await assert.rejects(duress.engine.openSealedFile(sealed), { code: 'WRONG_VAULT' });
});

test('a card-sealed file waits in the quarantine until it is accepted', async (t) => {
  const { user } = await vault(t);
  const { text, fingerprint } = await user.engine.storeCard();
  assert.match(fingerprint, /^[0-9a-f]{32}$/);
  const doc = pdf(90_000, 7);
  const { quarantineId } = await user.engine.takeSealedFile(fileOf(await sealedToCard(text, { bytes: doc })));
  assert.deepEqual((await user.engine.quarantined()).map((q) => [q.id, q.mime]), [[quarantineId, 'application/pdf']]);
  assert.deepEqual(await user.engine.storeFiles(), []);
  await assert.rejects(user.engine.storeFile(quarantineId), { code: 'NOT_AVAILABLE' });
  await user.engine.acceptQuarantined(quarantineId);
  assert.deepEqual(await user.engine.quarantined(), []);
  assert.deepEqual((await user.engine.storeFiles()).map((f) => f.id), [quarantineId]);
  assert.deepEqual(await user.engine.storeFile(quarantineId), doc);
});

test('a stored file saves sealed as a vaultV2 slot over a chunkedV2 body, and that file is taken back into the quarantine', async (t) => {
  const { user } = await vault(t);
  const doc = pdf(150_000, 5);
  const id = await user.engine.addToStore({ mime: 'application/pdf', ...fileOf(doc) });
  const sealed = await joined(await user.engine.sealStoreFile(id));
  assert.deepEqual(kindsOf(sealed), { slotKind: VAULT_SLOT_KIND.vaultV2, bodyKind: VAULT_BODY_KIND.chunkedV2 });
  assert.deepEqual((await user.engine.openSealedFile(sealed)).bytes, doc);
  await user.engine.removeFromStore(id);
  const { quarantineId } = await user.engine.takeSealedFile(fileOf(sealed));
  assert.equal((await user.session.container.index()).quarantine.find((entry) => entry.id === quarantineId).b, VAULT_BODY_KIND.chunkedV2);
  await user.engine.acceptQuarantined(quarantineId);
  assert.deepEqual(await user.engine.storeFile(quarantineId), doc);
});

test('a 0.9.0 body taken under a recipientV2 slot keeps body kind 2, and Save sealed re-wraps it with body kind 2, with or without the kind in its entry', async (t) => {
  const { user } = await vault(t);
  const old = await oldChunkedBody();
  const header = await chunkedDeviceHeader({
    card: (await user.engine.storeCard()).text, fileId: old.fileId, fileKey: old.fileKey, bodyKind: old.bodyKind,
  });
  assert.deepEqual(kindsOf(header), { slotKind: VAULT_SLOT_KIND.recipientV2, bodyKind: VAULT_BODY_KIND.chunked });
  const { quarantineId } = await user.engine.takeSealedFile(fileOf(concatBytes(header, old.body)));
  await user.engine.acceptQuarantined(quarantineId);
  assert.equal((await user.session.container.index()).files.find((entry) => entry.id === quarantineId).b, VAULT_BODY_KIND.chunked);
  const exportsOpen = async () => {
    assert.deepEqual(await user.engine.storeFile(quarantineId), old.bytes);
    assert.equal(await user.engine.storeFileSize(quarantineId), old.bytes.length);
    const sealed = await joined(await user.engine.sealStoreFile(quarantineId));
    assert.deepEqual(kindsOf(sealed), { slotKind: VAULT_SLOT_KIND.vaultV2, bodyKind: VAULT_BODY_KIND.chunked });
    assert.deepEqual(await user.engine.openSealedFile(sealed), { mime: old.mime, bytes: old.bytes, expiresAt: null });
  };
  await exportsOpen();
  await user.session.container.saveIndex((draft) => {
    delete draft.files.find((entry) => entry.id === quarantineId).b;
  });
  await exportsOpen();
});

test('an image sealed to the card with the media body is taken into the quarantine', async (t) => {
  const { user } = await vault(t);
  const image = png(4000);
  const { quarantineId } = await user.engine.takeSealedFile(fileOf(await sealVaultFileFor({ card: (await user.engine.storeCard()).text, mime: 'image/png', bytes: image })));
  await user.engine.acceptQuarantined(quarantineId);
  assert.deepEqual(await user.engine.storeFile(quarantineId), image);
});

test('a discarded quarantined file frees its blocks', async (t) => {
  const { user } = await vault(t);
  const kept = await user.engine.addToStore({ mime: 'application/pdf', ...fileOf(pdf(100)) });
  const before = await user.session.container.free();
  const { quarantineId } = await user.engine.takeSealedFile(fileOf(await sealedToCard((await user.engine.storeCard()).text, { bytes: pdf(300_000) })));
  assert.ok(await user.session.container.free() < before);
  await user.engine.discardQuarantined(quarantineId);
  assert.equal(await user.session.container.free(), before);
  assert.deepEqual(await user.engine.quarantined(), []);
  assert.deepEqual((await user.engine.storeFiles()).map((f) => f.id), [kept]);
});

test('a card-sealed file with a changed byte is refused and its blocks are free again', async (t) => {
  const { user } = await vault(t);
  await user.engine.addToStore({ mime: 'application/pdf', ...fileOf(pdf(100)) });
  const before = await user.session.container.free();
  const sealed = await sealedToCard((await user.engine.storeCard()).text, { bytes: pdf(200_000) });
  sealed[sealed.length - 1] ^= 1;
  await assert.rejects(user.engine.takeSealedFile(fileOf(sealed)), { code: 'CORRUPT' });
  assert.equal(await user.session.container.free(), before);
  assert.deepEqual(await user.engine.quarantined(), []);
});

test('the quarantine holds at most STORE_QUARANTINE_MAX files', async (t) => {
  const { user } = await vault(t);
  const { text } = await user.engine.storeCard();
  for (let i = 0; i < STORE_QUARANTINE_MAX; i += 1) await user.engine.takeSealedFile(fileOf(await sealedToCard(text, { bytes: pdf(50, i) })));
  await assert.rejects(user.engine.takeSealedFile(fileOf(await sealedToCard(text, { bytes: pdf(50, 99) }))), { code: 'QUARANTINE_FULL' });
  assert.equal((await user.engine.quarantined()).length, STORE_QUARANTINE_MAX);
});

test('a file sealed to another card is refused and nothing is written', async (t) => {
  const { user } = await vault(t);
  const other = await makeDevice(['phoenician-vault', 'take', '{PHOENICIAN_VAULT}'], 'PHOENICIAN_VAULT');
  const before = await containerContent(user.dataDir);
  await assert.rejects(user.engine.takeSealedFile(fileOf(await sealedToCard(other.card, { bytes: pdf(500) }))), { code: 'WRONG_RECIPIENT' });
  assert.deepEqual(await containerContent(user.dataDir), before);
  assert.deepEqual(await user.engine.quarantined(), []);
});

test('an expiring sealed file is refused at takeSealedFile and nothing is written', async (t) => {
  const net = MODES['tox-like']();
  const alice = await makeUser(t, net);
  const bob = await makeUser(t, net, CONTAINER);
  const { aId, bId } = await connect(net, alice, bob);
  const run = () => settle(net, [alice.engine, bob.engine]);
  await alice.engine.setRetention(aId, '1h');
  const { id } = await alice.engine.sendImage(aId, png(5000));
  await run();
  await bob.engine.fetchImage(bId, id);
  await run();
  const line = (await bob.engine.history(bId)).find((l) => l.image?.id === id);
  const sealed = await bob.engine.sealImage(bId, line.id);
  const before = await containerContent(bob.dataDir);
  await assert.rejects(bob.engine.takeSealedFile(fileOf(sealed)), { code: 'EXPIRING' });
  assert.deepEqual(await containerContent(bob.dataDir), before);
  assert.deepEqual(await bob.engine.quarantined(), []);
  assert.deepEqual(await bob.engine.storeFiles(), []);
});

test('a profile without a container has no store', async (t) => {
  const net = MODES['tox-like']();
  const user = await makeUser(t, net);
  assert.deepEqual(await user.engine.storeFiles(), []);
  assert.deepEqual(await user.engine.quarantined(), []);
  await assert.rejects(user.engine.storeCard(), { code: 'NOT_AVAILABLE' });
  await assert.rejects(user.engine.addToStore({ mime: 'application/pdf', ...fileOf(pdf(10)) }), { code: 'NOT_AVAILABLE' });
});

test('a store whose identity is still v1 gives no card until the engine upgrades it, and the upgrade reaches the container', async (t) => {
  const net = MODES['tox-like']();
  let upgrades = 0;
  const user = await makeUser(t, net, {
    ...CONTAINER,
    wrapSession: (session) => ({
      ...session,
      container: {
        ...session.container,
        identity: async () => (upgrades > 0 ? session.container.identity() : V1.identity),
        upgradeIdentity: async () => {
          upgrades += 1;
          return session.container.upgradeIdentity();
        },
      },
    }),
  });
  await assert.rejects(user.engine.storeCard(), { code: 'OLDER_IDENTITY' });
  assert.deepEqual(await user.engine.upgradeStoreIdentity(), { version: 2 });
  assert.equal(upgrades, 1);
  assert.match((await user.engine.storeCard()).fingerprint, /^[0-9a-f]{32}$/);
});
