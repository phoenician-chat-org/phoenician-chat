import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { setupDom } from '../helpers/setup-dom.mjs';
import { assertOpaqueVault } from '../helpers/assert-encrypted.mjs';
import { pairContacts } from '../helpers/handshake.mjs';
import { encodeMessage, decodeMessage } from '../../js/core/message.js';
import { isHandshakeComplete, needsContactIdentity, CONTACT_FORMAT } from '../../js/core/contact.js';

setupDom();

const {
  getContacts,
  getContact,
  addContact,
  updateContact,
  deleteContact,
  newContactId,
  getSecurityConfig,
  saveSecurityConfig,
  changePins: changePinsWithDefaultKdf,
  isOnboarded,
  setOnboarded,
  setVaultKey,
  clearVaultKey,
  migrateContactsToVault,
  checkAndRecordReplay,
  panicWipe,
  nuclearWipe,
  factoryReset,
  rebirth,
  importBackupContacts,
  exportEncryptedBackup,
  importEncryptedBackup,
  getProfileName,
  saveProfileName,
  getDuressState,
  saveDuressState,
} = await import('../../js/lib/storage.js');

const { deriveVaultKey } = await import('../../js/lib/crypto.js');
const { hashPin } = await import('../../js/lib/pin.js');
const { FAST_KDF, createSecurityConfig } = await import('../helpers/fast-kdf.mjs');
const changePins = (normalPin, duressPin) => changePinsWithDefaultKdf(normalPin, duressPin, { kdf: FAST_KDF });

beforeEach(() => {
  localStorage.clear();
  clearVaultKey();
});

// --- Contacts ---------------------------------------------------------------

test('getContacts returns [] when nothing is stored', async () => {
  assert.deepEqual(await getContacts(), []);
});

test('getContacts returns [] for corrupted JSON', async () => {
  localStorage.setItem('phoenician.contacts', 'not json');
  assert.deepEqual(await getContacts(), []);
});

test('addContact persists a contact and getContact retrieves it by id', async () => {
  const contact = { id: newContactId(), name: 'Bob' };
  await addContact(contact);

  assert.equal((await getContacts()).length, 1);
  assert.deepEqual(await getContact(contact.id), contact);
});

test('getContact returns null for an unknown id', async () => {
  assert.equal(await getContact('does-not-exist'), null);
});

test('updateContact merges fields and persists the result', async () => {
  const contact = { id: newContactId(), name: 'Bob', theirPublicKey: null };
  await addContact(contact);

  const updated = await updateContact(contact.id, { theirPublicKey: { kty: 'RSA' }, name: 'Bobby' });

  assert.deepEqual(updated, { id: contact.id, name: 'Bobby', theirPublicKey: { kty: 'RSA' } });
  assert.deepEqual(await getContact(contact.id), updated);
});

test('updateContact returns null for an unknown id and leaves storage untouched', async () => {
  await addContact({ id: newContactId(), name: 'Bob' });
  assert.equal(await updateContact('does-not-exist', { name: 'x' }), null);
  assert.equal((await getContacts()).length, 1);
});

test('deleteContact removes only the targeted contact', async () => {
  const a = { id: newContactId(), name: 'Alice' };
  const b = { id: newContactId(), name: 'Bob' };
  await addContact(a);
  await addContact(b);

  await deleteContact(a.id);

  assert.deepEqual((await getContacts()).map((c) => c.id), [b.id]);
});

test('newContactId returns unique values', () => {
  assert.notEqual(newContactId(), newContactId());
});

// --- Security config ---------------------------------------------------------

test('getSecurityConfig returns null when nothing is stored', async () => {
  assert.equal(await getSecurityConfig(), null);
});

test('getSecurityConfig returns null for corrupted JSON', async () => {
  localStorage.setItem('phoenician.security', 'not json');
  assert.equal(await getSecurityConfig(), null);
});

test('saveSecurityConfig + getSecurityConfig round trip', async () => {
  const config = { salt: 'abc', normalHash: 'normal', duressHash: 'duress' };
  await saveSecurityConfig(config);
  assert.deepEqual(await getSecurityConfig(), config);
});

// --- Onboarding ---------------------------------------------------------------

test('isOnboarded defaults to false and setOnboarded flips it to true', async () => {
  assert.equal(await isOnboarded(), false);
  await setOnboarded();
  assert.equal(await isOnboarded(), true);
});

// --- Self-destruct --------------------------------------------------------------

test('panicWipe and nuclearWipe remove contacts but keep PINs and onboarding state', async () => {
  await addContact({ id: newContactId(), name: 'Bob' });
  await saveSecurityConfig({ salt: 'abc', normalHash: 'n', duressHash: 'd' });
  await setOnboarded();

  await panicWipe();
  assert.deepEqual(await getContacts(), []);
  assert.ok(await getSecurityConfig());
  assert.equal(await isOnboarded(), true);

  await addContact({ id: newContactId(), name: 'Carol' });
  await nuclearWipe();
  assert.deepEqual(await getContacts(), []);
  assert.ok(await getSecurityConfig());
  assert.equal(await isOnboarded(), true);
});

test('factoryReset removes contacts, security config, and onboarding state', async () => {
  await addContact({ id: newContactId(), name: 'Bob' });
  await saveSecurityConfig({ salt: 'abc', normalHash: 'n', duressHash: 'd' });
  await setOnboarded();

  await factoryReset();

  assert.deepEqual(await getContacts(), []);
  assert.equal(await getSecurityConfig(), null);
  assert.equal(await isOnboarded(), false);
});

// --- Rebirth -------------------------------------------------------------------

test('rebirth regenerates keypair/pseudonym for every contact, clears theirPublicKey and keeps no peer key in the marker, keeps id/name/createdAt', async () => {
  const alice = {
    id: newContactId(), name: 'Alice', pseudonym: 'old-pseudonym',
    myPublicKey: { kty: 'EC', crv: 'P-256', x: 'old-x', y: 'old-y' },
    myPrivateKey: { kty: 'EC', crv: 'P-256', x: 'old-x', y: 'old-y', d: 'old-d' },
    theirPublicKey: { kty: 'EC', crv: 'P-256', x: 'their-x', y: 'their-y' }, createdAt: 1700000000000,
    replayCache: [{ key: 'abc', ts: 123 }],
  };
  const bob = {
    id: newContactId(), name: 'Bob', pseudonym: 'also-old',
    myPublicKey: { kty: 'EC', crv: 'P-256', x: 'old-x-2', y: 'old-y-2' },
    myPrivateKey: { kty: 'EC', crv: 'P-256', x: 'old-x-2', y: 'old-y-2', d: 'old-d-2' },
    theirPublicKey: { kty: 'EC', crv: 'P-256', x: 'their-x-2', y: 'their-y-2' }, createdAt: 1700000000001,
  };
  await addContact(alice);
  await addContact(bob);

  await rebirth();

  const [newAlice, newBob] = await getContacts();

  assert.equal(newAlice.id, alice.id);
  assert.equal(newAlice.name, alice.name);
  assert.equal(newAlice.createdAt, alice.createdAt);
  assert.notDeepEqual(newAlice.myPublicKey, alice.myPublicKey);
  assert.notDeepEqual(newAlice.myPrivateKey, alice.myPrivateKey);
  assert.notEqual(newAlice.pseudonym, alice.pseudonym);
  assert.equal(newAlice.theirPublicKey, null);
  assert.equal(newAlice.myPublicKey.kty, 'EC');
  assert.equal(newAlice.myPublicKey.crv, 'P-384');
  assert.ok(newAlice.myPrivateKey.d);
  assert.deepEqual(newAlice.replayCache, []);
  assert.equal(typeof newAlice.myKemSeed, 'string');
  assert.equal(typeof newAlice.myKemPublicKey, 'string');
  for (const field of ['theirKemKeyHash', 'myKemCiphertext', 'myKemSecret', 'theirKemSecret', 'theirKemCiphertextHash', 'expectedConfirmTag']) {
    assert.equal(newAlice[field], null, field);
  }
  assert.deepEqual(newAlice.regeneratedFrom, { publicKey: null, kemKeyHash: null });

  assert.equal(newBob.id, bob.id);
  assert.equal(newBob.name, bob.name);
  assert.notDeepEqual(newBob.myPublicKey, bob.myPublicKey);
  assert.equal(newBob.theirPublicKey, null);
  assert.equal(newBob.myPublicKey.kty, 'EC');
  assert.deepEqual(newBob.replayCache, []);

  // Each contact gets its own distinct fresh identity.
  assert.notDeepEqual(newAlice.myPublicKey, newBob.myPublicKey);
  assert.notEqual(newAlice.pseudonym, newBob.pseudonym);
});

test('rebirth keeps nothing of a v6 peer: the stored record and an encrypted backup hold none of its keys, and the marker is the strict one', async () => {
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  await addContact(alice);
  await rebirth();
  const [reborn] = await getContacts();
  assert.deepEqual(reborn.regeneratedFrom, { publicKey: null, kemKeyHash: null });
  assert.equal(reborn.theirPublicKey, null);
  assert.equal(reborn.theirKemKeyHash, null);
  const { decryptBackup } = await import('../../js/lib/crypto.js');
  const backup = await decryptBackup('a strong passphrase', await exportEncryptedBackup('a strong passphrase'));
  for (const peerKey of [bob.myPublicKey.x, bob.myPublicKey.y, bob.myKemKeyHash, bob.myKemPublicKey]) {
    assert.ok(!JSON.stringify(reborn).includes(peerKey));
    assert.ok(!backup.includes(peerKey));
  }
});

test('rebirth with no contacts is a no-op', async () => {
  await assert.doesNotReject(rebirth());
  assert.deepEqual(await getContacts(), []);
});

// --- Replay protection ---------------------------------------------------------

test('checkAndRecordReplay returns false and records on first sight, then true for the same key', async () => {
  const contact = { id: newContactId(), name: 'Bob' };
  await addContact(contact);

  assert.equal(await checkAndRecordReplay(contact.id, 'sig-key-1', 86400, 1000), false);
  assert.equal(await checkAndRecordReplay(contact.id, 'sig-key-1', 86400, 1000), true);

  const stored = await getContact(contact.id);
  assert.deepEqual(stored.replayCache, [{ key: 'sig-key-1', ts: 1000 }]);
});

test('checkAndRecordReplay prunes entries older than windowSeconds', async () => {
  const contact = { id: newContactId(), name: 'Bob' };
  await addContact(contact);

  await checkAndRecordReplay(contact.id, 'old-key', 100, 1000);

  // 200s later, 'old-key' (recorded at t=1000) is outside the 100s window.
  assert.equal(await checkAndRecordReplay(contact.id, 'old-key', 100, 1200), false);

  const stored = await getContact(contact.id);
  assert.deepEqual(stored.replayCache, [{ key: 'old-key', ts: 1200 }]);
});

test('checkAndRecordReplay returns false for an unknown contact id', async () => {
  assert.equal(await checkAndRecordReplay('does-not-exist', 'sig-key-1', 86400, 1000), false);
});

// --- Backup / restore -------------------------------------------------------------

const v3Contact = {
  id: 'v3-id',
  name: 'Vera',
  pseudonym: '𐤀𐤁𐤂𐤃𐤄',
  myPublicKey: { kty: 'EC', crv: 'P-256', x: 'pub-x', y: 'pub-y' },
  myPrivateKey: { kty: 'EC', crv: 'P-256', x: 'pub-x', y: 'pub-y', d: 'priv-d' },
  theirPublicKey: { kty: 'EC', crv: 'P-256', x: 'their-x', y: 'their-y' },
  createdAt: 1700000000000,
};

const validContact = {
  ...v3Contact,
  id: 'placeholder-id',
  name: 'Alice',
  myKemSeed: 'kem-seed',
  theirKemKeyHash: 'their-kem-hash',
  myKemCiphertext: 'my-ct',
  myKemSecret: 'my-secret',
  theirKemSecret: 'their-secret',
  theirKemCiphertextHash: 'their-ct-hash',
};

// A pre-v3 contact, as found in an older backup: RSA-OAEP keys plus the
// ECDSA signing keys of the v2 format.
const legacyContact = {
  id: 'legacy-id',
  name: 'Lena',
  pseudonym: '𐤄𐤃𐤂𐤁𐤀',
  myPublicKey: { kty: 'RSA', n: 'mod-pub', e: 'AQAB' },
  myPrivateKey: { kty: 'RSA', n: 'mod-priv', e: 'AQAB', d: 'priv-exp' },
  theirPublicKey: { kty: 'RSA', n: 'their-mod', e: 'AQAB' },
  mySigningPublicKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y' },
  mySigningPrivateKey: { kty: 'EC', crv: 'P-256', x: 'x', y: 'y', d: 'd' },
  theirSigningPublicKey: { kty: 'EC', crv: 'P-256', x: 'their-x', y: 'their-y' },
  createdAt: 1600000000000,
};

test('importBackupContacts adds valid contacts with fresh ids, additively, and skips invalid ones', async () => {
  await addContact({ id: newContactId(), name: 'Existing' });
  const [alice] = await pairContacts('Alice', 'Bob');

  const invalid = { id: 'x', name: 'Incomplete' }; // missing keys/pseudonym
  const count = await importBackupContacts([alice, invalid, null]);

  assert.equal(count, 1);
  const contacts = await getContacts();
  assert.equal(contacts.length, 2);
  const imported = contacts.find((c) => c.name === 'Bob');
  assert.notEqual(imported.id, alice.id);
  assert.deepEqual(imported.myPublicKey, alice.myPublicKey);
  assert.deepEqual(imported.theirPublicKey, alice.theirPublicKey);
});

test('K2: importBackupContacts takes a v6 contact erased at derivation as it is, and it still talks', async () => {
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  for (const field of ['myPrivateKey', 'myKemSeed', 'myKemSecret', 'theirKemSecret']) assert.equal(alice[field], null, field);
  assert.equal(await importBackupContacts([alice]), 1);
  const [restored] = await getContacts();
  const { id, ...restoredFields } = restored;
  const { id: originalId, ...originalFields } = alice;
  assert.deepEqual(restoredFields, originalFields);
  const { glyphs } = await encodeMessage({ contact: restored, message: 'restored' });
  assert.equal((await decodeMessage({ contact: bob, text: glyphs })).plaintext, 'restored');
});

test('importBackupContacts gives a v5 contact a new v6 identity on the way in: an import is not an unlock', async () => {
  assert.equal(await importBackupContacts([{ ...validContact, format: 5, verified: true, toxPublicKey: 'AB12' }]), 1);
  const [imported] = await getContacts();
  assert.equal(imported.name, 'Alice');
  assert.equal(imported.toxPublicKey, 'AB12');
  assert.equal(imported.format, CONTACT_FORMAT);
  assert.equal(needsContactIdentity(imported), false);
  assert.equal(imported.myPublicKey.crv, 'P-384');
  assert.ok(imported.myPrivateKey.d);
  assert.equal(imported.theirPublicKey, null);
  assert.equal(imported.verified, false);
  assert.equal('myKemCheck' in imported, false);
});

test('importBackupContacts accepts a legacy plaintext full-backup object', async () => {
  const count = await importBackupContacts({ phoenician: 1, type: 'full-backup', contacts: [validContact] }.contacts);
  assert.equal(count, 1);
});

test('importBackupContacts upgrades a pre-v3 contact to a fresh identity with the handshake pending', async () => {
  const count = await importBackupContacts([legacyContact]);
  assert.equal(count, 1);

  const [imported] = await getContacts();
  assert.notEqual(imported.id, legacyContact.id);
  assert.equal(imported.name, legacyContact.name);
  assert.equal(imported.createdAt, legacyContact.createdAt);
  assert.equal(imported.myPublicKey.kty, 'EC');
  assert.equal(imported.myPublicKey.crv, 'P-384');
  assert.ok(imported.myPrivateKey.d);
  assert.notEqual(imported.pseudonym, legacyContact.pseudonym);
  assert.equal(imported.theirPublicKey, null);
  assert.deepEqual(imported.replayCache, []);
  for (const field of ['mySigningPublicKey', 'mySigningPrivateKey', 'theirSigningPublicKey']) {
    assert.equal(field in imported, false, `${field} should be dropped`);
  }
});

test('exportEncryptedBackup / importEncryptedBackup round trip with the correct passphrase', async () => {
  const [alice] = await pairContacts('Alice', 'Bob');
  await addContact(alice);

  const envelope = await exportEncryptedBackup('a strong passphrase');
  assert.equal(envelope.phoenician, 1);
  assert.equal(envelope.type, 'encrypted-backup');

  localStorage.clear();
  const count = await importEncryptedBackup('a strong passphrase', envelope);

  assert.equal(count, 1);
  const [imported] = await getContacts();
  assert.equal(imported.name, 'Bob');
  assert.deepEqual(imported.myPublicKey, alice.myPublicKey);
  assert.equal(imported.myPrivateKey, null);
});

test('K2: a completed v6 handshake, erased at derivation, survives an encrypted backup round trip', async () => {
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  await addContact(alice);
  const envelope = await exportEncryptedBackup('a strong passphrase');
  localStorage.clear();
  assert.equal(await importEncryptedBackup('a strong passphrase', envelope), 1);

  const [restored] = await getContacts();
  assert.equal(isHandshakeComplete(restored), true);
  const { glyphs } = await encodeMessage({ contact: restored, message: 'still here' });
  assert.equal((await decodeMessage({ contact: bob, text: glyphs })).plaintext, 'still here');
});

test('importEncryptedBackup upgrades pre-v3 contacts from an older backup', async () => {
  await addContact({ ...legacyContact, id: newContactId() }); // direct add: no upgrade on this path
  const envelope = await exportEncryptedBackup('a strong passphrase');

  localStorage.clear();
  assert.equal(await importEncryptedBackup('a strong passphrase', envelope), 1);

  const [imported] = await getContacts();
  assert.equal(imported.name, 'Lena');
  assert.equal(imported.myPublicKey.kty, 'EC');
  assert.equal(imported.theirPublicKey, null);
});

test('exportEncryptedBackup strips replayCache from each contact', async () => {
  await addContact({ ...validContact, id: newContactId(), replayCache: [{ key: 'abc', ts: 1000 }] });

  const envelope = await exportEncryptedBackup('a strong passphrase');
  const { decryptBackup } = await import('../../js/lib/crypto.js');
  const plaintext = JSON.parse(await decryptBackup('a strong passphrase', envelope));

  assert.equal(plaintext.contacts.length, 1);
  assert.equal('replayCache' in plaintext.contacts[0], false);
});

test('importEncryptedBackup with the wrong passphrase throws and imports nothing', async () => {
  await addContact({ ...validContact, id: newContactId() });
  const envelope = await exportEncryptedBackup('correct passphrase');

  localStorage.clear();
  await assert.rejects(importEncryptedBackup('wrong passphrase', envelope));
  assert.deepEqual(await getContacts(), []);
});

// --- Vault encryption (at-rest, PIN-derived) ---------------------------------

const vaultSalt = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

test('saveContacts encrypts the stored blob when a vault key is set, and getContacts decrypts it', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));

  const contact = { id: newContactId(), name: 'Bob', myPrivateKey: { kty: 'RSA', d: 'secret-d' } };
  await addContact(contact);

  const raw = JSON.parse(localStorage.getItem('phoenician.contacts'));
  assertOpaqueVault(raw, ['Bob', 'secret-d', 'myPrivateKey']);

  assert.deepEqual(await getContacts(), [contact]);
});

test('getContacts fails closed (returns []) for an encrypted blob with the wrong vault key', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  await addContact({ id: newContactId(), name: 'Bob' });

  setVaultKey(await deriveVaultKey('9999', vaultSalt));

  assert.deepEqual(await getContacts(), []);
});

test('getContacts fails closed (returns []) for an encrypted blob when no vault key is set', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  await addContact({ id: newContactId(), name: 'Bob' });

  clearVaultKey();

  assert.deepEqual(await getContacts(), []);
});

test('migrateContactsToVault converts a legacy plaintext array to the encrypted-contacts shape, upgrading any pre-v3 contact along the way', async () => {
  const contact = { id: newContactId(), name: 'Bob' };
  await addContact(contact); // vaultKey is null here -> plaintext array

  const before = JSON.parse(localStorage.getItem('phoenician.contacts'));
  assert.ok(Array.isArray(before));

  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  await migrateContactsToVault();

  const after = JSON.parse(localStorage.getItem('phoenician.contacts'));
  assert.equal(after.type, 'encrypted-contacts');

  // The legacy-contact upgrade is folded into this same write - see
  // js/lib/store.js#migrateContactsToVault - so id/name survive unchanged
  // but a v3 identity now exists where the legacy contact had none.
  const [migrated] = await getContacts();
  assert.equal(migrated.id, contact.id);
  assert.equal(migrated.name, contact.name);
  assert.equal(needsContactIdentity(migrated), true);
  assert.equal(migrated.myPublicKey, null);
  assert.equal(migrated.myPrivateKey, null);
  assert.equal(migrated.theirPublicKey, null);
});

test('migrateContactsToVault drops RSA, v3 and v5 contacts to a needsIdentity mark with no key made, leaves v6 contacts byte-for-byte unchanged, and writes exactly once', async () => {
  const [seeded] = await pairContacts('Alice', 'Bob');
  await addContact({ ...legacyContact, id: newContactId() });
  await addContact({ ...validContact, id: newContactId(), verified: true, toxPublicKey: 'AB12', format: 5, myKemCheck: 'check' });
  await addContact({ ...v3Contact, id: newContactId() });
  await addContact({ ...seeded, id: newContactId() });
  const [, , , v6Before] = await getContacts();

  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  // Count writes on the Storage prototype - assigning to
  // localStorage.setItem directly would just store an item called "setItem".
  const proto = Object.getPrototypeOf(localStorage);
  const realSetItem = proto.setItem;
  let writes = 0;
  proto.setItem = function countingSetItem(key, value) { writes += 1; return realSetItem.call(this, key, value); };
  try {
    await migrateContactsToVault();
  } finally {
    proto.setItem = realSetItem;
  }
  assert.equal(writes, 1);

  const [rsa, v5, v3, v6After] = await getContacts();
  assert.deepEqual(v6After, v6Before);
  for (const [upgraded, name] of [[rsa, 'Lena'], [v5, 'Alice'], [v3, 'Vera']]) {
    assert.equal(upgraded.name, name);
    assert.equal(upgraded.format, CONTACT_FORMAT);
    assert.equal(needsContactIdentity(upgraded), true);
    for (const field of ['myPublicKey', 'myPrivateKey', 'myKemSeed', 'myKemPublicKey', 'myKemKeyHash', 'theirPublicKey', 'theirKemKeyHash', 'myKemSecret', 'theirKemSecret', 'fsSend', 'fsReceive']) {
      assert.equal(upgraded[field], null, `${name} ${field}`);
    }
    assert.equal(upgraded.verified, false);
    assert.equal('myKemCheck' in upgraded, false);
  }
  assert.equal('mySigningPrivateKey' in rsa, false);
  assert.equal(v5.toxPublicKey, 'AB12');
});

test('migrateContactsToVault is idempotent (a second run does not regenerate an already-upgraded identity)', async () => {
  const contact = { id: newContactId(), name: 'Bob' };
  await addContact(contact);

  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  await migrateContactsToVault();
  const [firstPass] = await getContacts();

  await migrateContactsToVault();
  const [secondPass] = await getContacts();

  assert.deepEqual(secondPass, firstPass);
});

test('checkAndRecordReplay round-trips replayCache through vault encryption', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  const contact = { id: newContactId(), name: 'Bob' };
  await addContact(contact);

  assert.equal(await checkAndRecordReplay(contact.id, 'sig-key-1', 86400, 1000), false);
  assert.equal(await checkAndRecordReplay(contact.id, 'sig-key-1', 86400, 1000), true);
});

test('saveProfileName throws without an unlocked vault key', async () => {
  await assert.rejects(saveProfileName('Alice'), /unlocked vault key/);
});

test('saveProfileName + getProfileName round-trips a name under the vault key', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  await saveProfileName('Work');
  assert.equal(await getProfileName(), 'Work');
});

test('getProfileName returns null when nothing is stored', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  assert.equal(await getProfileName(), null);
});

test('getProfileName fails closed (returns null) under the wrong vault key', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  await saveProfileName('Work');

  setVaultKey(await deriveVaultKey('9999', vaultSalt));
  assert.equal(await getProfileName(), null);
});

test('getProfileName preserves a name that legitimately ends in whitespace', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  await saveProfileName('Trailing space ');
  assert.equal(await getProfileName(), 'Trailing space ');
});

test('the profile-name ciphertext does not reveal the name in plaintext', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  await saveProfileName('SecretIdentity');

  const raw = JSON.parse(localStorage.getItem('phoenician.profile'));
  assertOpaqueVault(raw, ['SecretIdentity'], 'profile name', 'encrypted-profile');
});

test('the vault ciphertext is padded to a 4KiB bucket, so its length does not track contact count exactly', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));

  await addContact({ id: newContactId(), name: 'Bob' });
  const oneContactLength = JSON.parse(localStorage.getItem('phoenician.contacts')).ciphertext.length;

  await addContact({ id: newContactId(), name: 'Carol' });
  const twoContactLength = JSON.parse(localStorage.getItem('phoenician.contacts')).ciphertext.length;

  // Both still fit in the same first padding bucket, so the ciphertext
  // length (which scales 1:1 with the padded plaintext length under
  // AES-GCM) is identical even though the contact count changed.
  assert.equal(oneContactLength, twoContactLength);

  // The padded plaintext itself decodes back to the exact, unpadded value -
  // JSON.parse tolerates the trailing whitespace padding adds, so no
  // unpadding step exists to get wrong.
  const contacts = await getContacts();
  assert.equal(contacts.length, 2);
  assert.equal(contacts[1].name, 'Carol');
});

// --- changePins ---------------------------------------------------------------
//
// Seeds a real profile via createSecurityConfig (not hand-built hash
// strings) so these tests exercise actual hashPin/deriveVaultKey chains -
// necessary to prove "the old duress credential still verifies" or "no
// longer verifies" rather than just asserting a string was copied.
async function seedProfile(normalPin, duressPin) {
  const { security, vaultKey } = await createSecurityConfig(normalPin, duressPin);
  await saveSecurityConfig(security);
  setVaultKey(vaultKey);
  await addContact({ id: newContactId(), name: 'Bob' });
  return security;
}

test('changePins(duressPin: undefined) rotates the normal credential and vault key, but leaves duressHash and salt untouched', async () => {
  const before = await seedProfile('1234', '5678');
  const beforeContacts = await getContacts();

  await changePins('4321', undefined);
  const after = await getSecurityConfig();

  assert.equal(after.salt, before.salt);
  assert.equal(after.duressHash, before.duressHash);
  assert.notEqual(after.normalHash, before.normalHash);
  assert.notEqual(after.vaultSalt, before.vaultSalt);

  // The old duress credential still verifies against the untouched
  // salt+duressHash pair - "keep" really did keep it working.
  assert.equal(await hashPin('5678', after.salt, after.kdf), after.duressHash);

  // Contacts remain readable under the new vault key.
  assert.deepEqual(await getContacts(), beforeContacts);
});

test('changePins(duressPin: null) replaces the duress credential with a fresh, unrelated dummy', async () => {
  const before = await seedProfile('1234', '5678');

  await changePins('4321', null);
  const after = await getSecurityConfig();

  assert.notEqual(after.duressHash, before.duressHash);
  // The old real duress credential no longer verifies against the new
  // salt+duressHash pair (a fresh salt was generated, and even if it
  // weren't, the dummy secret is unrelated to '5678').
  assert.notEqual(await hashPin('5678', after.salt, after.kdf), after.duressHash);
});

test('changePins(duressPin: <string>) sets a new real duress credential; the old one stops verifying', async () => {
  const before = await seedProfile('1234', '5678');

  await changePins('4321', 'newduress');
  const after = await getSecurityConfig();

  assert.equal(await hashPin('newduress', after.salt, after.kdf), after.duressHash);
  assert.notEqual(await hashPin('5678', after.salt, after.kdf), after.duressHash);
  assert.notEqual(after.salt, before.salt);
});

test('changePins refuses a new normal credential that collides with the existing duress credential when duress is kept unchanged', async () => {
  await seedProfile('1234', '5678');

  // '5678' is the real, unchanged duress secret - setting it as the new
  // normal credential too would make every future correct unlock resolve
  // to 'duress' (js/core/security.js#decideUnlock checks isDuress before
  // isNormal), silently wiping the profile on every subsequent unlock.
  await assert.rejects(changePins('5678', undefined), /matches your current duress passphrase/);

  // Nothing was persisted or advanced on the rejected attempt.
  const after = await getSecurityConfig();
  assert.equal(await hashPin('1234', after.salt, after.kdf), after.normalHash);
});

// --- Duress state (UI-only flag) -----------------------------------------------

test('getDuressState defaults to false when nothing is stored', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  assert.equal(await getDuressState(), false);
});

test('saveDuressState throws without an unlocked vault key', async () => {
  await assert.rejects(saveDuressState(true), /unlocked vault key/);
});

test('saveDuressState + getDuressState round-trips under the vault key', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  await saveDuressState(true);
  assert.equal(await getDuressState(), true);

  await saveDuressState(false);
  assert.equal(await getDuressState(), false);
});

test('getDuressState fails closed (returns false) under the wrong vault key', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  await saveDuressState(true);

  setVaultKey(await deriveVaultKey('9999', vaultSalt));
  assert.equal(await getDuressState(), false);
});

test('saveDuressState stores an encrypted record that holds no plaintext value', async () => {
  setVaultKey(await deriveVaultKey('1234', vaultSalt));
  await saveDuressState(true);

  const raw = JSON.parse(localStorage.getItem('phoenician.duress'));
  assertOpaqueVault(raw, ['hasDuress', 'true'], 'duress state', 'encrypted-duress-meta');
});
