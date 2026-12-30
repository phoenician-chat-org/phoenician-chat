import { test, before, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  MIN_BACKUP_PASSPHRASE_LENGTH,
  exportJwk,
  encryptBackup,
  decryptBackup,
  deriveVaultKey,
  encryptVault,
  decryptVault,
  sha256Bytes,
  MESSAGE_OVERHEAD_BYTES,
  generateExchangeKeyPair,
  importExchangePublicKey,
  importExchangePrivateKey,
  deriveMessageKeys,
  importMessageKey,
  generateHistoryKey,
  sealHistoryEntry,
  openHistoryEntry,
  HISTORY_KEY_BYTES,
  sealMessage,
  openMessage,
  rawFromPublicJwk,
  publicJwkFromRaw,
  kemKeyId,
  kemCiphertextCheck,
  KEM_KEY_ID_BYTES,
  KEM_CHECK_BYTES,
} from '../../js/lib/crypto.js';
import { generateKemSeed, kemPublicKey, encapsulate } from '../../js/lib/kem.js';
import { concatBytes } from '../../js/lib/bytes.js';

describe('crypto', () => {
  describe('encryptBackup / decryptBackup', () => {
    test('MIN_BACKUP_PASSPHRASE_LENGTH is 8', () => {
      assert.equal(MIN_BACKUP_PASSPHRASE_LENGTH, 8);
    });

    test('round trips plaintext with the correct passphrase', async () => {
      const plaintext = JSON.stringify({ phoenician: 1, type: 'full-backup', contacts: [{ name: 'Bob' }] });
      const envelope = await encryptBackup('correct horse battery staple', plaintext);

      assert.equal(typeof envelope.salt, 'string');
      assert.equal(typeof envelope.iv, 'string');
      assert.equal(typeof envelope.ciphertext, 'string');

      const decrypted = await decryptBackup('correct horse battery staple', envelope);
      assert.equal(decrypted, plaintext);
    });

    test('decrypting with the wrong passphrase throws', async () => {
      const envelope = await encryptBackup('right passphrase', 'secret data');
      await assert.rejects(decryptBackup('wrong passphrase', envelope));
    });

    test('decrypting tampered ciphertext throws', async () => {
      const envelope = await encryptBackup('right passphrase', 'secret data');
      const tampered = { ...envelope, ciphertext: envelope.ciphertext.slice(0, -2) + (envelope.ciphertext.slice(-2) === 'AA' ? 'BB' : 'AA') };
      await assert.rejects(decryptBackup('right passphrase', tampered));
    });
  });

  describe('deriveVaultKey / encryptVault / decryptVault', () => {
    const vaultSalt = 'a1b2c3d4e5f60718293a4b5c6d7e8f90';

    test('round trips plaintext with a key derived from the same PIN and vaultSalt', async () => {
      const key = await deriveVaultKey('1234', vaultSalt);
      const envelope = await encryptVault(key, 'top secret contacts blob');

      assert.equal(typeof envelope.iv, 'string');
      assert.equal(typeof envelope.ciphertext, 'string');

      const decrypted = await decryptVault(key, envelope);
      assert.equal(decrypted, 'top secret contacts blob');
    });

    test('two derivations with the same PIN and vaultSalt produce interchangeable keys', async () => {
      const keyA = await deriveVaultKey('1234', vaultSalt);
      const keyB = await deriveVaultKey('1234', vaultSalt);

      const envelope = await encryptVault(keyA, 'hello');
      assert.equal(await decryptVault(keyB, envelope), 'hello');
    });

    test('decrypting with a key derived from a different PIN throws', async () => {
      const key = await deriveVaultKey('1234', vaultSalt);
      const envelope = await encryptVault(key, 'hello');

      const wrongKey = await deriveVaultKey('9999', vaultSalt);
      await assert.rejects(decryptVault(wrongKey, envelope));
    });

    test('decrypting with a key derived from a different vaultSalt throws', async () => {
      const key = await deriveVaultKey('1234', vaultSalt);
      const envelope = await encryptVault(key, 'hello');

      const otherSalt = 'ffffffffffffffffffffffffffffffff';
      const wrongKey = await deriveVaultKey('1234', otherSalt);
      await assert.rejects(decryptVault(wrongKey, envelope));
    });
  });

  describe('sha256Bytes', () => {
    test('sha256Bytes is deterministic and 32 bytes', async () => {
      const a = await sha256Bytes('hello');
      const b = await sha256Bytes('hello');

      assert.ok(a instanceof Uint8Array);
      assert.equal(a.length, 32);
      assert.deepEqual(a, b);
    });

    test('sha256Bytes accepts a Uint8Array', async () => {
      const digest = await sha256Bytes(new Uint8Array([1, 2, 3]));
      assert.equal(digest.length, 32);
    });
  });
});

const sha256 = async (bytes) => new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));

async function exchangeIdentity() {
  const pair = await generateExchangeKeyPair();
  const kemPk = kemPublicKey(generateKemSeed());
  return { pub: await exportJwk(pair.publicKey), priv: await exportJwk(pair.privateKey), pair, kemPk, kemKeyHash: await sha256(kemPk) };
}

async function sealTo(party) {
  const { ciphertext, sharedSecret } = encapsulate(party.kemPk);
  return { ciphertext, sharedSecret, ciphertextHash: await sha256(ciphertext) };
}

function kemSide(party, sealedToParty) {
  return { kemKeyHash: party.kemKeyHash, receivedCiphertextHash: sealedToParty.ciphertextHash, receivedSecret: sealedToParty.sharedSecret };
}

function handshakeFor(me, them, toMe, toThem) {
  return { myPrivateKey: me.priv, myPublicKey: me.pub, theirPublicKey: them.pub, myKem: kemSide(me, toMe), theirKem: kemSide(them, toThem) };
}

describe('v4 message keys', () => {
  let alice;
  let bob;
  let toAlice;
  let toBob;
  let aliceKeys;
  let bobKeys;

  before(async () => {
    alice = await exchangeIdentity();
    bob = await exchangeIdentity();
    toAlice = await sealTo(alice);
    toBob = await sealTo(bob);
    aliceKeys = await deriveMessageKeys(handshakeFor(alice, bob, toAlice, toBob));
    bobKeys = await deriveMessageKeys(handshakeFor(bob, alice, toBob, toAlice));
  });

  test('generateExchangeKeyPair produces extractable ECDH P-256 keys', () => {
    assert.equal(alice.pair.publicKey.algorithm.name, 'ECDH');
    assert.equal(alice.pair.publicKey.algorithm.namedCurve, 'P-256');
    assert.equal(alice.pair.privateKey.extractable, true);
    assert.equal(alice.pub.kty, 'EC');
    assert.equal(alice.pub.crv, 'P-256');
    assert.ok(alice.priv.d);
  });

  test('importExchangePublicKey ignores key_ops/ext, and rejects a point that is not on the curve', async () => {
    await assert.doesNotReject(importExchangePublicKey({ ...alice.pub, key_ops: ['verify'], ext: false }));
    await assert.doesNotReject(importExchangePrivateKey(alice.priv));
    await assert.rejects(importExchangePublicKey({ ...alice.pub, y: alice.pub.x }));
  });

  test('rawFromPublicJwk matches the Web Crypto raw export, and publicJwkFromRaw inverts it', async () => {
    const exported = new Uint8Array(await crypto.subtle.exportKey('raw', alice.pair.publicKey));
    assert.deepEqual(rawFromPublicJwk(alice.pub), exported);
    const { kty, crv, x, y } = alice.pub;
    assert.deepEqual(publicJwkFromRaw(exported), { kty, crv, x, y });
    assert.throws(() => rawFromPublicJwk({ ...alice.pub, crv: 'P-384' }));
    assert.throws(() => rawFromPublicJwk({ ...alice.pub, x: 'AAAA' }));
    assert.throws(() => publicJwkFromRaw(exported.slice(1)));
  });

  test('MESSAGE_OVERHEAD_BYTES is a 12-byte nonce plus a 16-byte tag', () => {
    assert.equal(MESSAGE_OVERHEAD_BYTES, 28);
  });

  test('each side\'s send key opens with the other side\'s receive key', async () => {
    const payload = new TextEncoder().encode('hello bob');
    const wire = await sealMessage(aliceKeys.sendKey, payload);
    assert.equal(wire.length, payload.length + MESSAGE_OVERHEAD_BYTES);
    assert.deepEqual(await openMessage(bobKeys.receiveKey, wire), payload);
    assert.deepEqual(await openMessage(aliceKeys.receiveKey, await sealMessage(bobKeys.sendKey, payload)), payload);
  });

  test('a message cannot be reflected back and opened by its own sender', async () => {
    const wire = await sealMessage(aliceKeys.sendKey, new Uint8Array([1, 2, 3]));
    await assert.rejects(openMessage(aliceKeys.receiveKey, wire), /failed authentication/);
  });

  test('a third party\'s keys cannot open it', async () => {
    const carol = await exchangeIdentity();
    const toCarol = await sealTo(carol);
    const wire = await sealMessage(aliceKeys.sendKey, new Uint8Array([1, 2, 3]));
    const carolWithAlice = await deriveMessageKeys(handshakeFor(carol, alice, toCarol, toAlice));
    await assert.rejects(openMessage(carolWithAlice.receiveKey, wire));
  });

  test('changing any one KEM input gives keys that do not open the message', async () => {
    const wire = await sealMessage(aliceKeys.sendKey, new Uint8Array([7]));
    const flip = (bytes) => { const copy = bytes.slice(); copy[0] ^= 1; return copy; };
    const base = handshakeFor(bob, alice, toBob, toAlice);
    const variants = [];
    for (const side of ['myKem', 'theirKem']) {
      for (const field of ['receivedSecret', 'receivedCiphertextHash', 'kemKeyHash']) {
        variants.push({ ...base, [side]: { ...base[side], [field]: flip(base[side][field]) } });
      }
    }
    for (const variant of variants) {
      await assert.rejects(openMessage((await deriveMessageKeys(variant)).receiveKey, wire), /failed authentication/);
    }
  });

  test('every seal uses a fresh random nonce', async () => {
    const payload = new Uint8Array(32);
    const a = await sealMessage(aliceKeys.sendKey, payload);
    const b = await sealMessage(aliceKeys.sendKey, payload);
    assert.notDeepEqual(a.slice(0, 12), b.slice(0, 12));
  });

  test('truncated, extended and bit-flipped messages all fail authentication', async () => {
    const wire = await sealMessage(aliceKeys.sendKey, crypto.getRandomValues(new Uint8Array(40)));
    await assert.rejects(openMessage(bobKeys.receiveKey, wire.slice(0, -1)), /failed authentication/);
    await assert.rejects(openMessage(bobKeys.receiveKey, wire.slice(1)), /failed authentication/);
    await assert.rejects(openMessage(bobKeys.receiveKey, new Uint8Array([...wire, 0])), /failed authentication/);
    for (let i = 0; i < wire.length; i += 1) {
      const flipped = new Uint8Array(wire);
      flipped[i] ^= 1 << (i % 8);
      await assert.rejects(openMessage(bobKeys.receiveKey, flipped), /failed authentication/, `byte ${i}`);
    }
    await assert.rejects(openMessage(bobKeys.receiveKey, wire.slice(0, MESSAGE_OVERHEAD_BYTES)), /too short/);
  });

  test('deriveMessageKeys returns the two 32-byte directional roots, mirrored between the sides', async () => {
    assert.equal(aliceKeys.roots.send.length, 32);
    assert.equal(aliceKeys.roots.receive.length, 32);
    assert.deepEqual(aliceKeys.roots.send, bobKeys.roots.receive);
    assert.deepEqual(aliceKeys.roots.receive, bobKeys.roots.send);
    assert.notDeepEqual(aliceKeys.roots.send, aliceKeys.roots.receive);
  });

  test('importMessageKey imports 32 bytes as a non-extractable AES-GCM key with one usage', async () => {
    const key = await importMessageKey(aliceKeys.roots.send, 'decrypt');
    assert.deepEqual(key.usages, ['decrypt']);
    assert.equal(key.extractable, false);
    const payload = new TextEncoder().encode('my own words');
    assert.deepEqual(await openMessage(key, await sealMessage(aliceKeys.sendKey, payload)), payload);
    await assert.rejects(openMessage(key, await sealMessage(bobKeys.sendKey, payload)), /failed authentication/);
  });

  test('deriveMessageKeys refuses a contact whose public key is my own', async () => {
    await assert.rejects(deriveMessageKeys(handshakeFor(alice, alice, toAlice, toAlice)), /same public key/);
  });

  test('the derivation is exactly the one in REFINEMENTS.md §18, lower party first', async () => {
    const aRaw = rawFromPublicJwk(alice.pub);
    const bRaw = rawFromPublicJwk(bob.pub);
    const aliceIsLower = Buffer.compare(Buffer.from(aRaw), Buffer.from(bRaw)) < 0;
    const [lower, higher] = aliceIsLower ? [aRaw, bRaw] : [bRaw, aRaw];
    const [lowerParty, higherParty] = aliceIsLower ? [alice, bob] : [bob, alice];
    const [toLower, toHigher] = aliceIsLower ? [toAlice, toBob] : [toBob, toAlice];

    const ecdh = new Uint8Array(await crypto.subtle.deriveBits(
      { name: 'ECDH', public: await importExchangePublicKey(bob.pub) },
      await importExchangePrivateKey(alice.priv),
      256,
    ));
    const transcript = await sha256(concatBytes(
      await sha256(lowerParty.kemPk), await sha256(higherParty.kemPk), await sha256(toLower.ciphertext), await sha256(toHigher.ciphertext),
    ));
    const ikm = concatBytes(ecdh, toLower.sharedSecret, toHigher.sharedSecret);
    const info = concatBytes(new TextEncoder().encode('phoenician/v5'), lower, higher, transcript);
    const hkdfKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    const okm = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info }, hkdfKey, 512));
    const lowerOut = await crypto.subtle.importKey('raw', okm.slice(0, 32), 'AES-GCM', false, ['decrypt']);
    const higherOut = await crypto.subtle.importKey('raw', okm.slice(32), 'AES-GCM', false, ['decrypt']);

    const fromAlice = await sealMessage(aliceKeys.sendKey, new Uint8Array([9]));
    const fromBob = await sealMessage(bobKeys.sendKey, new Uint8Array([8]));
    assert.deepEqual(await openMessage(aliceIsLower ? lowerOut : higherOut, fromAlice), new Uint8Array([9]));
    assert.deepEqual(await openMessage(aliceIsLower ? higherOut : lowerOut, fromBob), new Uint8Array([8]));
  });

  test('kemKeyId is the first 8 bytes of SHA-256 of the KEM key', async () => {
    assert.equal(KEM_KEY_ID_BYTES, 8);
    assert.deepEqual(await kemKeyId(alice.kemPk), alice.kemKeyHash.slice(0, 8));
  });

  test('kemCiphertextCheck is HKDF-SHA256 of the secret under its own label and H(ct), 8 bytes', async () => {
    assert.equal(KEM_CHECK_BYTES, 8);
    const info = concatBytes(new TextEncoder().encode('phoenician/v5/kem-check'), toAlice.ciphertextHash);
    const hkdfKey = await crypto.subtle.importKey('raw', toAlice.sharedSecret, 'HKDF', false, ['deriveBits']);
    const expected = new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info }, hkdfKey, 64));
    assert.deepEqual(await kemCiphertextCheck(toAlice.sharedSecret, toAlice.ciphertext), expected);
  });
});

describe('history entries', () => {
  test('generateHistoryKey returns 32 fresh random bytes', () => {
    assert.equal(HISTORY_KEY_BYTES, 32);
    const key = generateHistoryKey();
    assert.ok(key instanceof Uint8Array);
    assert.equal(key.length, 32);
    assert.notDeepEqual(generateHistoryKey(), key);
  });

  test('sealHistoryEntry gives { v: 1, data } with a fresh nonce, and openHistoryEntry returns the text', async () => {
    const key = generateHistoryKey();
    for (const text of ['kept until cleared', 'k', 'שלום 🔐 \u0000', 'x'.repeat(5000)]) {
      const sealed = await sealHistoryEntry(key, text);
      assert.deepEqual(Object.keys(sealed), ['v', 'data']);
      assert.equal(sealed.v, 1);
      assert.equal(atob(sealed.data).length, MESSAGE_OVERHEAD_BYTES + new TextEncoder().encode(text).length);
      assert.equal(await openHistoryEntry(key, sealed), text);
      assert.equal(await openHistoryEntry(key, JSON.parse(JSON.stringify(sealed))), text);
      assert.notEqual((await sealHistoryEntry(key, text)).data, sealed.data);
    }
  });

  test('a wrong key, altered data, another version or a legacy entry without v does not open', async () => {
    const key = generateHistoryKey();
    const sealed = await sealHistoryEntry(key, 'kept');
    await assert.rejects(openHistoryEntry(generateHistoryKey(), sealed), /failed authentication/);
    const bytes = Uint8Array.from(atob(sealed.data), (c) => c.charCodeAt(0));
    bytes[bytes.length - 1] ^= 1;
    await assert.rejects(openHistoryEntry(key, { v: 1, data: btoa(String.fromCharCode(...bytes)) }), /failed authentication/);
    for (const bad of [{ ...sealed, v: 2 }, { data: sealed.data }, { v: 1 }, { v: 1, data: 7 }, { v: 1, data: '!!' }, null, 'text', sealed.data]) {
      await assert.rejects(openHistoryEntry(key, bad), /not a sealed history entry/);
    }
    await assert.rejects(openHistoryEntry(key, { v: 1, data: '' }), /too short/);
  });

  test('a history entry is not a message or a media blob under the same key bytes, and the key must be 32 raw bytes', async () => {
    const keyBytes = generateHistoryKey();
    const sealed = await sealHistoryEntry(keyBytes, 'kept');
    const wire = Uint8Array.from(atob(sealed.data), (c) => c.charCodeAt(0));
    const asMessageKey = await importMessageKey(keyBytes, 'decrypt');
    await assert.rejects(openMessage(asMessageKey, wire), /failed authentication/);
    const message = await sealMessage(await importMessageKey(keyBytes, 'encrypt'), new TextEncoder().encode('a message'));
    await assert.rejects(openHistoryEntry(keyBytes, { v: 1, data: btoa(String.fromCharCode(...message)) }), /failed authentication/);
    for (const bad of [keyBytes.slice(1), new Uint8Array(33), asMessageKey, 'key', null]) {
      await assert.rejects(sealHistoryEntry(bad, 'x'), TypeError);
      await assert.rejects(openHistoryEntry(bad, sealed), TypeError);
    }
    await assert.rejects(sealHistoryEntry(keyBytes, new Uint8Array(3)), TypeError);
    await assert.rejects(sealHistoryEntry(keyBytes, ''), TypeError);
  });
});
