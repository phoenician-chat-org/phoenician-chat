import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash, createHmac, hkdfSync } from 'node:crypto';
import {
  generateExchangeKeyPairV6, importExchangePublicKeyV6, importExchangePrivateKeyV6, rawFromPublicJwkV6, publicJwkFromRawV6,
  deriveEcdhSecretV6, deriveRootsV6, deriveHandshakeV6, deriveReplyTagV6, sha384Bytes, kemKeyIdV6, HANDSHAKE_TAG_BYTES_V6,
  EC_RAW_PUBLIC_KEY_BYTES_V6, ECDH_SECRET_BYTES_V6, KEM_KEY_HASH_BYTES_V6, ROOT_BYTES_V6, CONFIRM_KEY_BYTES_V6,
  generateExchangeKeyPair, importExchangePublicKey, exportJwk, deriveSealKey, EC_RAW_PUBLIC_KEY_BYTES, KEM_KEY_ID_BYTES,
} from '../../js/lib/crypto.js';
import { generateKemSeed, kem1024PublicKey, kem1024Encapsulate, kem1024Decapsulate } from '../../js/lib/kem.js';
import { ml_kem1024 } from '../../js/lib/vendor/mlkem.js';
import { fromHex, toHex } from '../../js/lib/bytes.js';
import { referenceRootsV6 } from '../helpers/v6-reference.mjs';

const wycheproof = JSON.parse(readFileSync(new URL('../fixtures/wycheproof-ecdh-p384.json', import.meta.url)));
const vector = JSON.parse(readFileSync(new URL('../fixtures/v6-handshake-vector.json', import.meta.url)));
const sha384 = (bytes) => new Uint8Array(createHash('sha384').update(bytes).digest());
const publicOf = ({ kty, crv, x, y }) => ({ kty, crv, x, y });
const flip = (bytes) => { const copy = bytes.slice(); copy[0] ^= 1; return copy; };

async function v6Identity() {
  const pair = await generateExchangeKeyPairV6();
  const kemSeed = generateKemSeed();
  const kemPk = kem1024PublicKey(kemSeed);
  return { priv: await exportJwk(pair.privateKey), pub: await exportJwk(pair.publicKey), pair, kemSeed, kemPk };
}

function v6Handshake(me, them, toMe, toThem) {
  return {
    myPrivateKey: me.priv,
    myPublicKey: me.pub,
    theirPublicKey: them.pub,
    myKem: { kemKeyHash: sha384(me.kemPk), receivedCiphertextHash: sha384(toMe.ciphertext), receivedSecret: toMe.sharedSecret },
    theirKem: { kemKeyHash: sha384(them.kemPk), receivedCiphertextHash: sha384(toThem.ciphertext), receivedSecret: toThem.sharedSecret },
  };
}

describe('P-384 ECDH (Wycheproof)', () => {
  for (const t of wycheproof.tests) {
    test(`tcId ${t.tcId} ${t.flags.join(',')}: ${t.result}`, async () => {
      if (t.result === 'valid') {
        assert.equal(toHex(await deriveEcdhSecretV6(t.private, t.public)), t.shared);
      } else {
        await assert.rejects(deriveEcdhSecretV6(t.private, t.public));
      }
    });
  }
});

describe('v6 exchange keys', () => {
  test('sizes: a 97-byte P-384 point, a 48-byte ECDH secret and SHA-384 hashes, 32-byte roots and confirmation key', () => {
    assert.equal(EC_RAW_PUBLIC_KEY_BYTES_V6, 97);
    assert.equal(ECDH_SECRET_BYTES_V6, 48);
    assert.equal(KEM_KEY_HASH_BYTES_V6, 48);
    assert.equal(ROOT_BYTES_V6, 32);
    assert.equal(CONFIRM_KEY_BYTES_V6, 32);
  });

  test('generateExchangeKeyPairV6 produces extractable ECDH P-384 keys', async () => {
    const me = await v6Identity();
    assert.equal(me.pair.publicKey.algorithm.name, 'ECDH');
    assert.equal(me.pair.publicKey.algorithm.namedCurve, 'P-384');
    assert.equal(me.pair.privateKey.extractable, true);
    assert.equal(me.pub.crv, 'P-384');
    assert.ok(me.priv.d);
  });

  test('rawFromPublicJwkV6 matches the Web Crypto raw export, and publicJwkFromRawV6 inverts it', async () => {
    const me = await v6Identity();
    const exported = new Uint8Array(await crypto.subtle.exportKey('raw', me.pair.publicKey));
    assert.equal(exported.length, EC_RAW_PUBLIC_KEY_BYTES_V6);
    assert.deepEqual(rawFromPublicJwkV6(me.pub), exported);
    assert.deepEqual(publicJwkFromRawV6(exported), publicOf(me.pub));
    assert.throws(() => rawFromPublicJwkV6({ ...me.pub, crv: 'P-256' }));
    assert.throws(() => rawFromPublicJwkV6({ ...me.pub, x: 'AAAA' }));
    assert.throws(() => publicJwkFromRawV6(exported.slice(1)));
    assert.throws(() => publicJwkFromRawV6(new Uint8Array([2, ...exported.slice(1)])));
  });

  test('the v6 and v5 imports each refuse the other curve\'s keys, and the v5 sizes stay', async () => {
    const v6 = await v6Identity();
    const v5 = await exportJwk((await generateExchangeKeyPair()).publicKey);
    await assert.rejects(importExchangePublicKeyV6(v5));
    await assert.rejects(importExchangePublicKey(v6.pub));
    await assert.doesNotReject(importExchangePrivateKeyV6(v6.priv));
    await assert.rejects(importExchangePublicKeyV6({ ...v6.pub, y: v6.pub.x }));
    assert.equal(EC_RAW_PUBLIC_KEY_BYTES, 65);
    assert.equal(KEM_KEY_ID_BYTES, 8);
  });

  test('sha384Bytes is SHA-384, and kemKeyIdV6 is its first 8 bytes of the KEM key', async () => {
    const kemPk = kem1024PublicKey(generateKemSeed());
    assert.deepEqual(await sha384Bytes(kemPk), sha384(kemPk));
    assert.deepEqual(await kemKeyIdV6(kemPk), sha384(kemPk).slice(0, KEM_KEY_ID_BYTES));
  });

  test('deriveSealKey stays HKDF-SHA-256 for the container', async () => {
    const ikm = crypto.getRandomValues(new Uint8Array(32));
    const info = new TextEncoder().encode('container info');
    const hkdfKey = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
    const bits = await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: new Uint8Array(32), info }, hkdfKey, 256);
    const expected = await crypto.subtle.importKey('raw', bits, 'AES-GCM', false, ['encrypt']);
    const iv = new Uint8Array(12);
    const sealed = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, expected, new Uint8Array([1, 2, 3]));
    const opened = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, await deriveSealKey(ikm, info), sealed);
    assert.deepEqual(new Uint8Array(opened), new Uint8Array([1, 2, 3]));
  });
});

describe('v6 handshake roots', () => {
  let alice;
  let bob;
  let toAlice;
  let toBob;
  let aliceOut;
  let bobOut;

  before(async () => {
    alice = await v6Identity();
    bob = await v6Identity();
    toAlice = kem1024Encapsulate(alice.kemPk);
    toBob = kem1024Encapsulate(bob.kemPk);
    aliceOut = await deriveRootsV6(v6Handshake(alice, bob, toAlice, toBob));
    bobOut = await deriveRootsV6(v6Handshake(bob, alice, toBob, toAlice));
  });

  test('the fixed vector: core reproduces the KEM values, the transcript inputs, both sides\' roots and the tags under the vector\'s confirmation key', async () => {
    const parties = {};
    for (const name of ['alice', 'bob']) {
      const side = vector[name];
      const kemPk = kem1024PublicKey(fromHex(side.kemSeed));
      assert.equal(toHex(sha384(kemPk)), side.kemPublicKeySha384);
      parties[name] = { ...side, kemSeedBytes: fromHex(side.kemSeed), kemPk };
    }
    const encapsulateTo = (to, from) => {
      const { cipherText, sharedSecret } = ml_kem1024.encapsulate(to.kemPk, fromHex(from.encapsulationRandomness));
      return { ciphertext: cipherText, sharedSecret };
    };
    const toA = encapsulateTo(parties.alice, parties.bob);
    const toB = encapsulateTo(parties.bob, parties.alice);
    for (const [party, received] of [[parties.alice, toA], [parties.bob, toB]]) {
      assert.equal(toHex(sha384(received.ciphertext)), party.ciphertextToThisSideSha384);
      assert.equal(toHex(received.sharedSecret), party.secretToThisSide);
      assert.equal(toHex(kem1024Decapsulate(received.ciphertext, party.kemSeedBytes)), party.secretToThisSide);
    }
    const asIdentity = (party) => ({ priv: party.privateJwk, pub: publicOf(party.privateJwk), kemPk: party.kemPk });
    const a = await deriveRootsV6(v6Handshake(asIdentity(parties.alice), asIdentity(parties.bob), toA, toB));
    const b = await deriveRootsV6(v6Handshake(asIdentity(parties.bob), asIdentity(parties.alice), toB, toA));
    const { expected } = vector;
    const [aliceSend, aliceReceive] = expected.aliceIsLower ? [expected.lowerRoot, expected.higherRoot] : [expected.higherRoot, expected.lowerRoot];
    assert.equal(toHex(a.roots.send), aliceSend);
    assert.equal(toHex(a.roots.receive), aliceReceive);
    assert.equal(toHex(b.roots.send), aliceReceive);
    assert.equal(toHex(b.roots.receive), aliceSend);
    const raw = (jwk) => Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
    const [lower, higher] = expected.aliceIsLower ? [parties.alice, parties.bob] : [parties.bob, parties.alice];
    const tagUnderVector = (role) => new Uint8Array(createHmac('sha384', fromHex(expected.confirmKey))
      .update(Buffer.concat([Buffer.from('phoenician/v6/confirm'), Buffer.from([role]), raw(lower.privateJwk), raw(higher.privateJwk), fromHex(expected.transcript)])).digest());
    const aliceTags = await deriveHandshakeV6(v6Handshake(asIdentity(parties.alice), asIdentity(parties.bob), toA, toB));
    const [aliceRole, bobRole] = expected.aliceIsLower ? [1, 2] : [2, 1];
    assert.deepEqual(aliceTags.myConfirmTag, tagUnderVector(aliceRole));
    assert.deepEqual(aliceTags.theirConfirmTag, tagUnderVector(bobRole));
    assert.equal(toHex(await deriveEcdhSecretV6(parties.alice.privateJwk, parties.bob.privateJwk)), expected.ecdh);
  });

  test('the fixed vector: a second implementation on node:crypto gives the same values', async () => {
    const seedA = fromHex(vector.alice.kemSeed);
    const seedB = fromHex(vector.bob.kemSeed);
    const pkA = kem1024PublicKey(seedA);
    const pkB = kem1024PublicKey(seedB);
    const toA = ml_kem1024.encapsulate(pkA, fromHex(vector.bob.encapsulationRandomness));
    const toB = ml_kem1024.encapsulate(pkB, fromHex(vector.alice.encapsulationRandomness));
    const ref = referenceRootsV6({
      myPrivateJwk: vector.alice.privateJwk,
      theirPublicJwk: vector.bob.privateJwk,
      myKemPublicKey: pkA,
      theirKemPublicKey: pkB,
      ciphertextToMe: toA.cipherText,
      secretToMe: toA.sharedSecret,
      ciphertextToThem: toB.cipherText,
      secretToThem: toB.sharedSecret,
    });
    assert.equal(ref.iAmLower, vector.expected.aliceIsLower);
    assert.equal(toHex(ref.ecdh), vector.expected.ecdh);
    assert.equal(toHex(ref.transcript), vector.expected.transcript);
    assert.equal(toHex(ref.lowerRoot), vector.expected.lowerRoot);
    assert.equal(toHex(ref.higherRoot), vector.expected.higherRoot);
    assert.equal(toHex(ref.confirmKey), vector.expected.confirmKey);
  });

  test('random keys: core matches the node:crypto implementation', async () => {
    const ref = referenceRootsV6({
      myPrivateJwk: alice.priv,
      theirPublicJwk: bob.pub,
      myKemPublicKey: alice.kemPk,
      theirKemPublicKey: bob.kemPk,
      ciphertextToMe: toAlice.ciphertext,
      secretToMe: toAlice.sharedSecret,
      ciphertextToThem: toBob.ciphertext,
      secretToThem: toBob.sharedSecret,
    });
    assert.deepEqual(aliceOut.roots.send, ref.send);
    assert.deepEqual(aliceOut.roots.receive, ref.receive);
    const tags = await deriveHandshakeV6(v6Handshake(alice, bob, toAlice, toBob));
    assert.deepEqual([tags.myConfirmTag, tags.theirConfirmTag], [ref.myConfirmTag, ref.theirConfirmTag]);
  });

  test('the transcript leads with the version byte 6: without it, or with 5, the roots and confirmation tags differ', async () => {
    const inputs = {
      myPrivateJwk: alice.priv,
      theirPublicJwk: bob.pub,
      myKemPublicKey: alice.kemPk,
      theirKemPublicKey: bob.kemPk,
      ciphertextToMe: toAlice.ciphertext,
      secretToMe: toAlice.sharedSecret,
      ciphertextToThem: toBob.ciphertext,
      secretToThem: toBob.sharedSecret,
    };
    for (const transcriptVersion of [[], [5]]) {
      const other = referenceRootsV6({ ...inputs, transcriptVersion });
      assert.notDeepEqual(other.send, aliceOut.roots.send, `version ${transcriptVersion}`);
      assert.notDeepEqual(other.receive, aliceOut.roots.receive, `version ${transcriptVersion}`);
      assert.notDeepEqual(other.myConfirmTag, (await deriveHandshakeV6(v6Handshake(alice, bob, toAlice, toBob))).myConfirmTag, `version ${transcriptVersion}`);
    }
  });

  test('deriveRootsV6 gives the two roots only, mirrored between the sides and different; Kc stays inside deriveHandshakeV6', () => {
    assert.deepEqual(Object.keys(aliceOut), ['roots']);
    assert.equal(aliceOut.roots.send.length, ROOT_BYTES_V6);
    assert.equal(CONFIRM_KEY_BYTES_V6, 32);
    assert.deepEqual(aliceOut.roots.send, bobOut.roots.receive);
    assert.deepEqual(aliceOut.roots.receive, bobOut.roots.send);
    assert.notDeepEqual(aliceOut.roots.send, aliceOut.roots.receive);
  });

  test('changing any one KEM input changes both roots and the confirmation tags', async () => {
    const base = v6Handshake(bob, alice, toBob, toAlice);
    const bobTags = await deriveHandshakeV6(base);
    for (const side of ['myKem', 'theirKem']) {
      for (const field of ['receivedSecret', 'receivedCiphertextHash', 'kemKeyHash']) {
        const changed = await deriveRootsV6({ ...base, [side]: { ...base[side], [field]: flip(base[side][field]) } });
        assert.notDeepEqual(changed.roots.send, bobOut.roots.send, `${side}.${field}`);
        assert.notDeepEqual(changed.roots.receive, bobOut.roots.receive, `${side}.${field}`);
        const changedTags = await deriveHandshakeV6({ ...base, [side]: { ...base[side], [field]: flip(base[side][field]) } });
        assert.notDeepEqual(changedTags.myConfirmTag, bobTags.myConfirmTag, `${side}.${field}`);
      }
    }
  });

  test('a third party with the other side\'s public values derives different roots', async () => {
    const carol = await v6Identity();
    const toCarol = kem1024Encapsulate(carol.kemPk);
    const carolOut = await deriveRootsV6(v6Handshake(carol, alice, toCarol, toAlice));
    assert.notDeepEqual(carolOut.roots.receive, aliceOut.roots.send);
    const carolTags = await deriveHandshakeV6(v6Handshake(carol, alice, toCarol, toAlice));
    const aliceTags = await deriveHandshakeV6(v6Handshake(alice, bob, toAlice, toBob));
    assert.notDeepEqual(carolTags.theirConfirmTag, aliceTags.myConfirmTag);
  });

  test('deriveRootsV6 refuses a contact whose public key is my own', async () => {
    await assert.rejects(deriveRootsV6(v6Handshake(alice, alice, toAlice, toAlice)), /same public key/);
  });

  test('deriveRootsV6 refuses v5-sized hashes and secrets of the wrong length', async () => {
    const base = v6Handshake(alice, bob, toAlice, toBob);
    for (const side of ['myKem', 'theirKem']) {
      for (const [field, length] of [['kemKeyHash', 32], ['receivedCiphertextHash', 32], ['receivedSecret', 48]]) {
        await assert.rejects(deriveRootsV6({ ...base, [side]: { ...base[side], [field]: new Uint8Array(length) } }), `${side}.${field}`);
      }
    }
  });

  test('deriveRootsV6 refuses a P-256 key on either side', async () => {
    const v5 = await generateExchangeKeyPair();
    const base = v6Handshake(alice, bob, toAlice, toBob);
    await assert.rejects(deriveRootsV6({ ...base, theirPublicKey: await exportJwk(v5.publicKey) }));
    await assert.rejects(deriveRootsV6({
      ...base, myPrivateKey: await exportJwk(v5.privateKey), myPublicKey: await exportJwk(v5.publicKey),
    }));
  });
});

describe('v6 handshake tags (I-3)', () => {
  const raw = (jwk) => Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);

  test('the reply tag is HKDF-SHA-384 over ECDH | the sent secret, info label | sender and receiver EC keys and KEM key hashes | SHA-384 of the ciphertext; both sides compute it', async () => {
    const sender = await v6Identity();
    const receiver = await v6Identity();
    const sent = kem1024Encapsulate(receiver.kemPk);
    const parties = {
      sender: { publicKey: publicOf(sender.pub), kemKeyHash: sha384(sender.kemPk) },
      receiver: { publicKey: publicOf(receiver.pub), kemKeyHash: sha384(receiver.kemPk) },
    };
    const ciphertextHash = sha384(sent.ciphertext);
    const bySender = await deriveReplyTagV6({ myPrivateKey: sender.priv, theirPublicKey: receiver.pub, sharedSecret: sent.sharedSecret, ...parties, ciphertextHash });
    const received = kem1024Decapsulate(sent.ciphertext, receiver.kemSeed);
    const byReceiver = await deriveReplyTagV6({ myPrivateKey: receiver.priv, theirPublicKey: sender.pub, sharedSecret: received, ...parties, ciphertextHash });
    assert.equal(HANDSHAKE_TAG_BYTES_V6, 48);
    assert.equal(bySender.length, 48);
    assert.deepEqual(byReceiver, bySender);
    const ecdh = await deriveEcdhSecretV6(sender.priv, receiver.pub);
    const info = Buffer.concat([Buffer.from('phoenician/v6/reply'), raw(sender.pub), raw(receiver.pub), sha384(sender.kemPk), sha384(receiver.kemPk), ciphertextHash]);
    const expected = new Uint8Array(hkdfSync('sha384', Buffer.concat([ecdh, sent.sharedSecret]), Buffer.alloc(48), info, 48));
    assert.deepEqual(bySender, expected);
    const swapped = await deriveReplyTagV6({ myPrivateKey: sender.priv, theirPublicKey: receiver.pub, sharedSecret: sent.sharedSecret, sender: parties.receiver, receiver: parties.sender, ciphertextHash });
    assert.notDeepEqual(swapped, bySender);
    await assert.rejects(deriveReplyTagV6({ myPrivateKey: sender.priv, theirPublicKey: receiver.pub, sharedSecret: sent.sharedSecret, ...parties, ciphertextHash: ciphertextHash.slice(0, 32) }));
  });

  test('deriveHandshakeV6 gives deriveRootsV6\'s roots and two HMAC-SHA-384 tags over label | role | lower | higher | transcript, mirrored between the sides', async () => {
    const me = await v6Identity();
    const them = await v6Identity();
    const toMe = kem1024Encapsulate(me.kemPk);
    const toThem = kem1024Encapsulate(them.kemPk);
    const mine = await deriveHandshakeV6(v6Handshake(me, them, toMe, toThem));
    const theirs = await deriveHandshakeV6(v6Handshake(them, me, toThem, toMe));
    const { roots } = await deriveRootsV6(v6Handshake(me, them, toMe, toThem));
    assert.deepEqual(mine.roots, roots);
    assert.deepEqual(mine.myConfirmTag, theirs.theirConfirmTag);
    assert.deepEqual(mine.theirConfirmTag, theirs.myConfirmTag);
    assert.notDeepEqual(mine.myConfirmTag, mine.theirConfirmTag);
    assert.deepEqual(Object.keys(mine).sort(), ['myConfirmTag', 'roots', 'theirConfirmTag']);

    const reference = referenceRootsV6({
      myPrivateJwk: me.priv, theirPublicJwk: them.pub, myKemPublicKey: me.kemPk, theirKemPublicKey: them.kemPk,
      ciphertextToMe: toMe.ciphertext, secretToMe: toMe.sharedSecret, ciphertextToThem: toThem.ciphertext, secretToThem: toThem.sharedSecret,
    });
    const [lower, higher] = reference.iAmLower ? [raw(me.pub), raw(them.pub)] : [raw(them.pub), raw(me.pub)];
    const tag = (role) => new Uint8Array(createHmac('sha384', reference.confirmKey)
      .update(Buffer.concat([Buffer.from('phoenician/v6/confirm'), Buffer.from([role]), lower, higher, reference.transcript])).digest());
    assert.deepEqual(mine.myConfirmTag, tag(reference.iAmLower ? 1 : 2));
    assert.deepEqual(mine.theirConfirmTag, tag(reference.iAmLower ? 2 : 1));
  });
});
