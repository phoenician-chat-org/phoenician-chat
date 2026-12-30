import test from 'node:test';
import assert from 'node:assert/strict';
import {
  MODES, makeUser, restart, connect, settle,
} from './helpers.mjs';
import { png } from '../desktop/helpers.mjs';
import { makeDevice } from '../helpers/device.mjs';
import fs from 'node:fs';
import { openVaultFileWith } from '../../lib/phoenician-core/js/lib/vault.js';

const V1_CARD = JSON.parse(fs.readFileSync(new URL('../../lib/phoenician-core/test/fixtures/seal-v1.json', import.meta.url), 'utf8')).card;

const HOUR = 60 * 60 * 1000;
const KINDS = {
  'file, tox-like': () => MODES['tox-like'](),
  'pieces, simplex-like': () => MODES['simplex-like'](),
};

async function pair(t, net, options = {}) {
  const alice = await makeUser(t, net, options);
  const bob = await makeUser(t, net, options);
  const { aId, bId } = await connect(net, alice, bob);
  return {
    net, alice, bob, aId, bId, run: () => settle(net, [alice.engine, bob.engine]),
  };
}

async function receivedImage(p, bytes, { expiring } = {}) {
  const { id } = await p.alice.engine.sendImage(p.aId, bytes, expiring === undefined ? {} : { expiring });
  await p.run();
  await p.bob.engine.fetchImage(p.bId, id);
  await p.run();
  return id;
}

const imageLine = async (user, contactId, id) => (await user.engine.history(contactId)).find((l) => l.image?.id === id);

for (const [mode, makeNet] of Object.entries(KINDS)) {
  test(`${mode}: a kept image sealed by its history id opens again with its bytes and its expiry`, async (t) => {
    const p = await pair(t, makeNet());
    const bytes = png(5000);
    const id = await receivedImage(p, bytes);
    const line = await imageLine(p.bob, p.bId, id);
    const sealed = await p.bob.engine.sealImage(p.bId, line.id);
    assert.deepEqual([...sealed.subarray(0, 4)], [0x50, 0x48, 0x56, 0x31]);
    const opened = await p.bob.engine.openSealedFile(sealed);
    assert.equal(opened.mime, 'image/png');
    assert.deepEqual(opened.bytes, bytes);
    assert.ok(Number.isFinite(opened.expiresAt), 'an expiring image keeps its deadline');
  });

  test(`${mode}: a non-expiring image seals with no deadline; a shown image seals by its image id`, async (t) => {
    const p = await pair(t, makeNet(), { retentionDefault: 'off' });
    const bytes = png(5000);
    const id = await receivedImage(p, bytes, { expiring: false });
    const opened = await p.bob.engine.openSealedFile(await p.bob.engine.sealShownImage(p.bId, id));
    assert.deepEqual([opened.bytes, opened.expiresAt], [bytes, null]);
    const mine = await p.alice.engine.openSealedFile(await p.alice.engine.sealShownImage(p.aId, id));
    assert.deepEqual(mine.bytes, bytes, 'the sender seals its own shown image');
  });
}

test('a sealed file does not open after a duress unlock of the same profile, nor in another profile', async (t) => {
  const net = KINDS['file, tox-like']();
  const p = await pair(t, net);
  const id = await receivedImage(p, png(5000));
  const sealed = await p.bob.engine.sealImage(p.bId, (await imageLine(p.bob, p.bId, id)).id);
  await assert.rejects(p.alice.engine.openSealedFile(sealed), { code: 'WRONG_VAULT' });
  const duress = await restart(t, net, p.bob, p.bob.duressPin);
  await assert.rejects(duress.engine.openSealedFile(sealed), { code: 'WRONG_VAULT' });
});

test('a sealed file of an expiring image is refused once its deadline has passed', async (t) => {
  const clock = { t: Date.UTC(2027, 0, 1) };
  const p = await pair(t, KINDS['file, tox-like'](), { now: () => clock.t });
  await p.alice.engine.setRetention(p.aId, '1h');
  const id = await receivedImage(p, png(5000));
  const sealed = await p.bob.engine.sealImage(p.bId, (await imageLine(p.bob, p.bId, id)).id);
  clock.t += 2 * HOUR;
  await assert.rejects(p.bob.engine.openSealedFile(sealed), { code: 'EXPIRED' });
});

test('sealImage refuses an unknown id, a text entry and another contact\'s image; openSealedFile refuses what is not a sealed file', async (t) => {
  const net = KINDS['file, tox-like']();
  const p = await pair(t, net);
  const carol = await makeUser(t, net);
  const { aId: carolAtBob } = await connect(net, p.bob, carol);
  const id = await receivedImage(p, png(5000));
  await p.alice.engine.send(p.aId, 'hello');
  await p.run();
  const lines = await p.bob.engine.history(p.bId);
  const text = lines.find((l) => l.text === 'hello');
  const image = lines.find((l) => l.image?.id === id);
  await assert.rejects(p.bob.engine.sealImage(p.bId, 999_999), { code: 'NOT_AVAILABLE' });
  await assert.rejects(p.bob.engine.sealImage(p.bId, text.id), { code: 'NOT_AVAILABLE' });
  await assert.rejects(p.bob.engine.sealImage(carolAtBob, image.id), { code: 'NOT_AVAILABLE' });
  await assert.rejects(p.bob.engine.sealShownImage(carolAtBob, id), { code: 'NOT_AVAILABLE' });
  await assert.rejects(p.bob.engine.openSealedFile(png(5000)), { code: 'CORRUPT' });
  await assert.rejects(p.bob.engine.openSealedFile(new Uint8Array(0)), { code: 'TOO_LARGE' });
});

test('keepInVault copies a kept non-expiring image, refuses an expiring one, and the copy survives clearAllHistory', async (t) => {
  const p = await pair(t, KINDS['file, tox-like']());
  const bytes = png(5000);
  const kept = await receivedImage(p, bytes, { expiring: false });
  const expiring = await receivedImage(p, png(4000), { expiring: true });
  await assert.rejects(p.bob.engine.keepInVault(p.bId, { imageId: expiring }), { code: 'EXPIRING' });
  assert.deepEqual(await p.bob.engine.vaultFiles(), [], 'a refused keep writes nothing');
  const vaultId = await p.bob.engine.keepInVault(p.bId, { historyId: (await imageLine(p.bob, p.bId, kept)).id });
  await p.bob.engine.clearAllHistory();
  const [file] = await p.bob.engine.vaultFiles();
  assert.deepEqual([file.id, file.mime, file.bytes], [vaultId, 'image/png', bytes.length]);
  assert.deepEqual((await p.bob.engine.vaultImage(vaultId)).bytes, bytes);
  const opened = await p.bob.engine.openSealedFile(await p.bob.engine.sealVaultImage(vaultId));
  assert.deepEqual([opened.bytes, opened.expiresAt], [bytes, null]);
  await p.bob.engine.removeFromVault(vaultId);
  assert.deepEqual(await p.bob.engine.vaultFiles(), []);
  await assert.rejects(p.bob.engine.vaultImage(vaultId), { code: 'NOT_AVAILABLE' });
});

test('after resetExpiringKeys a sealed expiring file answers EXPIRED and a non-expiring one still opens', async (t) => {
  const p = await pair(t, KINDS['file, tox-like']());
  const expiring = await receivedImage(p, png(5000), { expiring: true });
  const plainBytes = png(4000);
  const plain = await receivedImage(p, plainBytes, { expiring: false });
  const sealedExpiring = await p.bob.engine.sealShownImage(p.bId, expiring);
  const sealedPlain = await p.bob.engine.sealShownImage(p.bId, plain);
  await p.bob.engine.resetExpiringKeys();
  await assert.rejects(p.bob.engine.openSealedFile(sealedExpiring), { code: 'EXPIRED' });
  assert.deepEqual((await p.bob.engine.openSealedFile(sealedPlain)).bytes, plainBytes);
});

test('a Vault file sealed for a device opens there with its command; a name that exists is refused with both fingerprints; nothing else seals for a device', async (t) => {
  const p = await pair(t, KINDS['file, tox-like']());
  const bytes = png(5000);
  const kept = await receivedImage(p, bytes, { expiring: false });
  const vaultOnly = await p.bob.engine.keepInVault(p.bId, { imageId: kept });
  await p.alice.engine.allowExport(p.aId, { imageId: kept });
  await p.run();
  const vaultId = await p.bob.engine.keepInVault(p.bId, { imageId: kept });
  const laptop = await makeDevice();
  const { fingerprint } = await p.bob.engine.addVaultDevice('laptop', laptop.card);
  assert.match(fingerprint, /^[0-9a-f]{32}$/);
  const [listed] = await p.bob.engine.vaultDevices();
  assert.deepEqual([listed.name, listed.fingerprint, listed.label, listed.purpose], ['laptop', fingerprint, 'PHV_FILE', laptop.purpose]);

  const file = await p.bob.engine.sealVaultImageFor(vaultId, 'laptop');
  const opened = await openVaultFileWith({ identity: laptop.identity, file, argv: laptop.purpose });
  assert.deepEqual(opened.bytes, bytes);

  const other = await makeDevice();
  await assert.rejects(p.bob.engine.addVaultDevice('laptop', other.card), (error) => error.code === 'DEVICE_EXISTS' && error.previous === fingerprint && /^[0-9a-f]{32}$/.test(error.fingerprint) && error.fingerprint !== fingerprint);
  assert.equal((await p.bob.engine.vaultDevices())[0].fingerprint, fingerprint, 'the stored card is unchanged');
  await assert.rejects(p.bob.engine.addVaultDevice('tablet', 'PHD1:nope'), { code: 'BAD_CARD' });
  await assert.rejects(p.bob.engine.addVaultDevice('tablet', V1_CARD), (error) => error.code === 'OLDER_VERSION' && /upgrade their identity/.test(error.message));
  assert.equal((await p.bob.engine.vaultDevices()).length, 1, 'an older card is not stored');
  await assert.rejects(p.bob.engine.sealVaultImageFor(vaultOnly, 'laptop'), { code: 'NOT_EXPORTABLE' }, 'a file without the permission is not sealed for a device');
  await assert.rejects(p.bob.engine.sealVaultImageFor(vaultId, 'tablet'), { code: 'NO_SUCH_DEVICE' });
  await assert.rejects(p.bob.engine.sealVaultImageFor('AAAAAAAAAAAAAAAAAAAAAA', 'laptop'), { code: 'NOT_AVAILABLE' });
  await assert.rejects(p.bob.engine.sealVaultImageFor(kept, 'laptop'), { code: 'NOT_AVAILABLE' }, 'a conversation image is not a Vault file');
  await p.bob.engine.removeVaultDevice('laptop');
  assert.deepEqual(await p.bob.engine.vaultDevices(), []);
});

const shownCopyIsGone = (user, contactId, id) => assert.rejects(user.engine.sealShownImage(contactId, id), { code: 'NOT_AVAILABLE' });

for (const [mode, makeNet] of Object.entries(KINDS)) {
  test(`${mode}: with keep time off, a shown image no longer seals after deleteImage, clearHistory or clearAllHistory`, async (t) => {
    const p = await pair(t, makeNet(), { retentionDefault: 'off' });
    const deleted = await receivedImage(p, png(5000), { expiring: false });
    const stays = await receivedImage(p, png(5100), { expiring: false });
    await p.bob.engine.deleteImage(p.bId, deleted);
    await shownCopyIsGone(p.bob, p.bId, deleted);
    assert.ok(await p.bob.engine.sealShownImage(p.bId, stays), 'another shown image is untouched');
    await p.bob.engine.clearHistory(p.bId);
    await shownCopyIsGone(p.bob, p.bId, stays);
    const again = await receivedImage(p, png(5200), { expiring: false });
    await p.bob.engine.clearAllHistory();
    await shownCopyIsGone(p.bob, p.bId, again);
  });

  test(`${mode}: a kept image that is deleted, by its image id or its message, no longer seals from the shown copy`, async (t) => {
    const p = await pair(t, makeNet());
    const byImage = await receivedImage(p, png(5000), { expiring: false });
    const byMessage = await receivedImage(p, png(5100), { expiring: false });
    await p.bob.engine.deleteImage(p.bId, byImage);
    await p.bob.engine.deleteMessage(p.bId, (await imageLine(p.bob, p.bId, byMessage)).id);
    await shownCopyIsGone(p.bob, p.bId, byImage);
    await shownCopyIsGone(p.bob, p.bId, byMessage);
  });
}

test('a shown expiring image no longer seals once its message has expired; removing the contact drops its shown images', async (t) => {
  const clock = { t: Date.UTC(2027, 0, 1) };
  const now = () => clock.t;
  const p = await pair(t, KINDS['file, tox-like'](), { retentionDefault: 'off', now });
  const expiring = await receivedImage(p, png(5000), { expiring: true });
  const plain = await receivedImage(p, png(5100), { expiring: false });
  assert.ok(await p.bob.engine.sealShownImage(p.bId, expiring));
  clock.t += 25 * HOUR;
  await p.bob.engine.setRetention(p.bId, 'off');
  await shownCopyIsGone(p.bob, p.bId, expiring);
  assert.ok(await p.bob.engine.sealShownImage(p.bId, plain));
  await p.alice.engine.removeContact(p.aId);
  await assert.rejects(p.alice.engine.sealShownImage(p.aId, plain));
});

for (const [mode, makeNet] of Object.entries(KINDS)) {
  test(`${mode}: a Vault copy of an exportable image exports; a copy kept before the permission does not; the sender's own copy does`, async (t) => {
    const p = await pair(t, makeNet());
    const bytes = png(5000);
    const id = await receivedImage(p, bytes, { expiring: false });
    const early = await p.bob.engine.keepInVault(p.bId, { imageId: id });
    await p.alice.engine.allowExport(p.aId, { imageId: id });
    await p.run();
    const late = await p.bob.engine.keepInVault(p.bId, { imageId: id });
    assert.deepEqual((await p.bob.engine.vaultFiles()).map((f) => [f.id, f.exportable]), [[early, false], [late, true]]);
    await assert.rejects(p.bob.engine.exportVaultImage(early), { name: 'VaultError', code: 'NOT_EXPORTABLE' });
    const out = await p.bob.engine.exportVaultImage(late);
    assert.deepEqual([out.mime, out.bytes], ['image/png', bytes]);
    await assert.rejects(p.bob.engine.exportVaultImage('AAAAAAAAAAAAAAAAAAAAAA'), { name: 'VaultError', code: 'NOT_AVAILABLE' });

    const own = await receivedImage(p, png(4000), { expiring: false });
    const mine = await p.alice.engine.keepInVault(p.aId, { imageId: own });
    assert.deepEqual((await p.alice.engine.exportVaultImage(mine)).bytes, png(4000));

    const again = await restart(t, p.net, p.bob);
    assert.deepEqual((await again.engine.vaultFiles()).map((f) => [f.id, f.exportable]), [[early, false], [late, true]]);
    await assert.rejects(again.engine.exportVaultImage(early), { code: 'NOT_EXPORTABLE' });
    assert.deepEqual((await again.engine.exportVaultImage(late)).bytes, bytes);
  });
}
