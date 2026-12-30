// Usage: node test/helpers/v6-vectors.mjs > test/fixtures/v6-vectors.json
import { createECDH, createHash, hkdfSync } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  rawFromPublicJwkV6, deriveEcdhSecretV6, deriveHandshakeV6, deriveReplyTagV6, sha384Bytes, kemKeyIdV6,
} from '../../js/lib/crypto.js';
import { kem1024PublicKey, kem1024Decapsulate } from '../../js/lib/kem.js';
import { ml_kem1024 } from '../../js/lib/vendor/mlkem.js';
import { encodeOfferRecord, encodeCiphertextRecord, encodeQrText, encodeHandshakeJson } from '../../js/lib/keyExchange.js';
import { safetyNumberV3 } from '../../js/core/safety.js';
import { sealCombinerV2, sealIdentityOffer, recipientFingerprint, encodeSealText, SEAL_KIND, SEAL_SCOPE } from '../../js/lib/seal.js';
import { importMessageKey, sealBytes } from '../../js/lib/crypto.js';
import { toHex, utf8Bytes, concatBytes, toBase64 } from '../../js/lib/bytes.js';

export const VECTOR_PREFIX = 'phoenician/v6-vectors/';
const P384_ORDER = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;

const digest = (algorithm, text) => new Uint8Array(createHash(algorithm).update(VECTOR_PREFIX + text).digest());
const bigFromBytes = (bytes) => BigInt(`0x${toHex(bytes)}`);
const bytesFromBig = (value, length) => Uint8Array.from(Buffer.from(value.toString(16).padStart(length * 2, '0'), 'hex'));

export function vectorEcScalar(name) {
  return bytesFromBig((bigFromBytes(digest('sha384', `${name}/ec`)) % (P384_ORDER - 1n)) + 1n, 48);
}

export const vectorKemSeed = (name) => digest('sha512', `${name}/kem`);
export const vectorRandomness = (name) => digest('sha256', `${name}/m`);
export const vectorNonce = (name) => digest('sha256', `${name}/nonce`).slice(0, 12);

function jwkFromScalar(d) {
  const ecdh = createECDH('secp384r1');
  ecdh.setPrivateKey(Buffer.from(d));
  const point = ecdh.getPublicKey();
  const b64 = (bytes) => Buffer.from(bytes).toString('base64url');
  return { kty: 'EC', crv: 'P-384', x: b64(point.subarray(1, 49)), y: b64(point.subarray(49)), d: b64(d) };
}

const publicOf = ({ kty, crv, x, y }) => ({ kty, crv, x, y });

async function identity(name) {
  const ecPrivate = vectorEcScalar(name);
  const privateJwk = jwkFromScalar(ecPrivate);
  const kemSeed = vectorKemSeed(name);
  const kemPublicKey = kem1024PublicKey(kemSeed);
  return {
    name,
    privateJwk,
    publicJwk: publicOf(privateJwk),
    ecPrivate,
    ecPublic: rawFromPublicJwkV6(privateJwk),
    kemSeed,
    kemPublicKey,
    kemKeyHash: await sha384Bytes(kemPublicKey),
    kemKeyId: await kemKeyIdV6(kemPublicKey),
  };
}

const identityJson = (id) => ({
  ecPrivate: toHex(id.ecPrivate),
  ecPublic: toHex(id.ecPublic),
  kemSeed: toHex(id.kemSeed),
  kemPublicKey: toHex(id.kemPublicKey),
  kemKeyHash: toHex(id.kemKeyHash),
  kemKeyId: toHex(id.kemKeyId),
});

const party = (id) => ({ publicKey: id.publicJwk, kemKeyHash: id.kemKeyHash });

async function encapsulation(sender, receiver, randomnessName) {
  const m = vectorRandomness(randomnessName);
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(receiver.kemPublicKey.slice(), m.slice());
  const ciphertextHash = await sha384Bytes(cipherText);
  const decapsulated = kem1024Decapsulate(cipherText, receiver.kemSeed);
  if (toHex(decapsulated) !== toHex(sharedSecret)) throw new Error('decapsulation does not match the encapsulation');
  const replyTag = await deriveReplyTagV6({
    myPrivateKey: sender.privateJwk, theirPublicKey: receiver.publicJwk, sharedSecret: sharedSecret.slice(),
    sender: party(sender), receiver: party(receiver), ciphertextHash,
  });
  return { m, ciphertext: cipherText, sharedSecret: Uint8Array.from(sharedSecret), ciphertextHash, replyTag };
}

const encapsulationJson = (e) => ({
  m: toHex(e.m),
  ciphertext: toHex(e.ciphertext),
  ciphertextHash: toHex(e.ciphertextHash),
  sharedSecret: toHex(e.sharedSecret),
  replyTag: toHex(e.replyTag),
});

function compare(a, b) {
  for (let i = 0; i < Math.min(a.length, b.length); i += 1) if (a[i] !== b[i]) return a[i] - b[i];
  return a.length - b.length;
}

async function derivation(me, them, toMe, toThem) {
  const material = () => ({
    myPrivateKey: me.privateJwk,
    myPublicKey: me.publicJwk,
    theirPublicKey: them.publicJwk,
    myKem: { kemKeyHash: me.kemKeyHash, receivedCiphertextHash: toMe.ciphertextHash, receivedSecret: toMe.sharedSecret.slice() },
    theirKem: { kemKeyHash: them.kemKeyHash, receivedCiphertextHash: toThem.ciphertextHash, receivedSecret: toThem.sharedSecret.slice() },
  });
  return deriveHandshakeV6(material());
}

async function handshake(a, b, aToB, bToA) {
  const iAmLowerA = compare(a.ecPublic, b.ecPublic) < 0;
  const [lower, higher] = iAmLowerA ? [a, b] : [b, a];
  const [toLower, toHigher] = iAmLowerA ? [bToA, aToB] : [aToB, bToA];
  const ecdh = await deriveEcdhSecretV6(a.privateJwk, b.publicJwk);
  const transcriptInput = concatBytes(Uint8Array.of(6), lower.kemKeyHash, higher.kemKeyHash, toLower.ciphertextHash, toHigher.ciphertextHash);
  const transcript = await sha384Bytes(transcriptInput);
  const ikm = concatBytes(ecdh, toLower.sharedSecret, toHigher.sharedSecret);
  const info = concatBytes(utf8Bytes('phoenician/v6'), lower.ecPublic, higher.ecPublic, transcript);
  const okm = new Uint8Array(hkdfSync('sha384', ikm, new Uint8Array(48), info, 96));
  const sideA = await derivation(a, b, bToA, aToB);
  const sideB = await derivation(b, a, aToB, bToA);
  const confirmInput = concatBytes(lower.ecPublic, higher.ecPublic, transcript);
  const [tagLower, tagHigher] = iAmLowerA ? [sideA.myConfirmTag, sideB.myConfirmTag] : [sideB.myConfirmTag, sideA.myConfirmTag];
  return {
    json: {
      lower: lower.name,
      higher: higher.name,
      ecdh: toHex(ecdh),
      transcriptInput: toHex(transcriptInput),
      transcript: toHex(transcript),
      ikm: toHex(ikm),
      info: toHex(info),
      okm: toHex(okm),
      lowerRoot: toHex(okm.slice(0, 32)),
      higherRoot: toHex(okm.slice(32, 64)),
      confirmKey: toHex(okm.slice(64)),
      confirmInput: toHex(confirmInput),
      confirmTagLower: toHex(tagLower),
      confirmTagHigher: toHex(tagHigher),
      [a.name]: { send: toHex(sideA.roots.send), receive: toHex(sideA.roots.receive), confirmTag: toHex(sideA.myConfirmTag), expectedConfirmTag: toHex(sideA.theirConfirmTag) },
      [b.name]: { send: toHex(sideB.roots.send), receive: toHex(sideB.roots.receive), confirmTag: toHex(sideB.myConfirmTag), expectedConfirmTag: toHex(sideB.theirConfirmTag) },
      safetyNumber: await safetyNumberV3(party(a), party(b)),
    },
    confirmTags: { [a.name]: sideA.myConfirmTag, [b.name]: sideB.myConfirmTag },
  };
}

function offerRecord(id, replyWanted) {
  return encodeOfferRecord({ publicKey: id.publicJwk, kemPublicKey: id.kemPublicKey, replyWanted });
}

function ciphertextRecord(receiver, e, tag, confirmation) {
  return encodeCiphertextRecord({ to: receiver.kemKeyId, tag, confirmation, kemCiphertext: e.ciphertext });
}

const recordJson = (bytes) => toHex(bytes);

function pairRecords(a, b, aToB, bToA, confirmTags) {
  return {
    [`${a.name}OfferReplyWanted`]: recordJson(offerRecord(a, true)),
    [`${a.name}Offer`]: recordJson(offerRecord(a, false)),
    [`${b.name}OfferReplyWanted`]: recordJson(offerRecord(b, true)),
    [`${b.name}Offer`]: recordJson(offerRecord(b, false)),
    [`${a.name}Reply`]: recordJson(ciphertextRecord(b, aToB, aToB.replyTag, false)),
    [`${a.name}Confirmation`]: recordJson(ciphertextRecord(b, aToB, confirmTags[a.name], true)),
    [`${b.name}Reply`]: recordJson(ciphertextRecord(a, bToA, bToA.replyTag, false)),
    [`${b.name}Confirmation`]: recordJson(ciphertextRecord(a, bToA, confirmTags[b.name], true)),
  };
}

const flipLast = (bytes) => {
  const copy = bytes.slice();
  copy[copy.length - 1] ^= 0x01;
  return copy;
};

function invalidKemKey(kemPublicKey) {
  const bad = kemPublicKey.slice();
  bad[1534] = (bad[1534] & 0x0f) | 0x10;
  bad[1535] = 0xd0;
  return bad;
}

function offCurvePoint(ecPublic) {
  return flipLast(ecPublic);
}

async function sealVector(recipient, ephemeral) {
  const m = vectorRandomness('seal');
  const { cipherText: kemCiphertext, sharedSecret } = ml_kem1024.encapsulate(recipient.kemPublicKey.slice(), m.slice());
  const ecdhSecret = await deriveEcdhSecretV6(ephemeral.privateJwk, recipient.publicJwk);
  const key = await sealCombinerV2({
    mlkemSharedSecret: Uint8Array.from(sharedSecret), ecdhSecret, ephemeralEcRaw: ephemeral.ecPublic, recipientEcRaw: recipient.ecPublic,
  });
  const combinerInput = concatBytes(sharedSecret, ecdhSecret, ephemeral.ecPublic, recipient.ecPublic, utf8Bytes('phoenician/seal/v2 MLKEM1024-P384-SHA384'));
  const label = 'API_TOKEN';
  const purpose = ['deploy', '--env', 'prod'];
  const purposeText = JSON.stringify(purpose);
  const notAfter = 2000000000;
  const secret = utf8Bytes('v6 seal vector secret');
  const fixed = new Uint8Array(10);
  const view = new DataView(fixed.buffer);
  fixed[0] = 2;
  fixed[1] = SEAL_KIND.env;
  fixed[2] = SEAL_SCOPE.purpose;
  view.setUint32(3, notAfter);
  fixed[7] = utf8Bytes(label).length;
  view.setUint16(8, utf8Bytes(purposeText).length);
  const header = concatBytes(fixed, utf8Bytes(label), utf8Bytes(purposeText), ephemeral.ecPublic, recipient.kemKeyId, kemCiphertext);
  const nonce = vectorNonce('seal');
  const body = await withRandomValues([nonce], async () => sealBytes(await importMessageKey(key.slice(), 'encrypt'), secret, header));
  const record = concatBytes(header, body);
  const sealIdentity = { version: 2, publicKey: recipient.publicJwk, privateKey: recipient.privateJwk, kemSeed: toBase64(recipient.kemSeed) };
  return {
    recipient: recipient.name,
    ephemeral: ephemeral.name,
    recipientText: await sealIdentityOffer(sealIdentity),
    recipientFingerprint: await recipientFingerprint({ publicKey: recipient.publicJwk, kemPublicKey: recipient.kemPublicKey }),
    m: toHex(m),
    kemCiphertext: toHex(kemCiphertext),
    mlkemSharedSecret: toHex(sharedSecret),
    ecdhSecret: toHex(ecdhSecret),
    combinerInput: toHex(combinerInput),
    key: toHex(key),
    kind: SEAL_KIND.env,
    scope: SEAL_SCOPE.purpose,
    notAfter,
    label,
    purpose,
    secret: toHex(secret),
    nonce: toHex(nonce),
    header: toHex(header),
    record: toHex(record),
    text: encodeSealText(record),
  };
}

export async function withRandomValues(queue, run) {
  const pending = queue.map((bytes) => bytes.slice());
  const original = crypto.getRandomValues;
  crypto.getRandomValues = function fixedRandomValues(array) {
    if (pending.length > 0 && array.length === pending[0].length) {
      array.set(pending.shift());
      return array;
    }
    return original.call(crypto, array);
  };
  try {
    const result = await run();
    if (pending.length > 0) throw new Error('a fixed random value was not used');
    return result;
  } finally {
    crypto.getRandomValues = original;
  }
}

export async function buildV6Vectors() {
  const [alice, bob, aliceNext, bobNext, recipient, ephemeral] = await Promise.all(
    ['alice', 'bob', 'aliceNext', 'bobNext', 'recipient', 'ephemeral'].map(identity),
  );

  const aToB = await encapsulation(alice, bob, 'alice->bob');
  const bToA = await encapsulation(bob, alice, 'bob->alice');
  const first = await handshake(alice, bob, aToB, bToA);

  const aNextToBNext = await encapsulation(aliceNext, bobNext, 'aliceNext->bobNext');
  const bNextToANext = await encapsulation(bobNext, aliceNext, 'bobNext->aliceNext');
  const second = await handshake(aliceNext, bobNext, aNextToBNext, bNextToANext);

  const forgedM = vectorRandomness('forger->alice');
  const forged = ml_kem1024.encapsulate(alice.kemPublicKey.slice(), forgedM.slice());
  const forgedHash = await sha384Bytes(forged.cipherText);
  const forgedTag = await deriveReplyTagV6({
    myPrivateKey: bob.privateJwk, theirPublicKey: alice.publicJwk, sharedSecret: Uint8Array.from(forged.sharedSecret),
    sender: party(bob), receiver: party(alice), ciphertextHash: forgedHash,
  });
  const forgedToAlice = { m: forgedM, ciphertext: forged.cipherText, sharedSecret: Uint8Array.from(forged.sharedSecret), ciphertextHash: forgedHash, replyTag: forgedTag };
  const shor = await handshake(alice, bob, aToB, forgedToAlice);

  const firstRecords = pairRecords(alice, bob, aToB, bToA, first.confirmTags);
  const secondRecords = pairRecords(aliceNext, bobNext, aNextToBNext, bNextToANext, second.confirmTags);

  return {
    spec: 'docs/v6-handshake.md',
    source: 'Generated by test/helpers/v6-vectors.mjs with phoenician-core (crypto.js, kem.js, keyExchange.js, safety.js, seal.js) and the vendored ML-KEM-1024; checked against the spec alone by test/spec/v6-vectors-independent.test.mjs. All values are hex unless named text.',
    seeds: {
      prefix: VECTOR_PREFIX,
      ecPrivate: 'P-384 scalar: (SHA-384(prefix | name | "/ec") as a big-endian integer mod (n - 1)) + 1, 48 bytes big-endian',
      kemSeed: 'ML-KEM-1024 seed d | z: SHA-512(prefix | name | "/kem"), 64 bytes',
      m: 'ML-KEM-1024 encapsulation randomness: SHA-256(prefix | name | "/m"), 32 bytes',
      nonce: 'AES-GCM nonce: the first 12 bytes of SHA-256(prefix | name | "/nonce")',
    },
    identities: Object.fromEntries([alice, bob, aliceNext, bobNext, recipient, ephemeral].map((id) => [id.name, identityJson(id)])),
    handshake: {
      parties: ['alice', 'bob'],
      encapsulations: { 'alice->bob': encapsulationJson(aToB), 'bob->alice': encapsulationJson(bToA) },
      derivation: first.json,
      records: firstRecords,
      texts: {
        aliceOfferReplyWanted: encodeQrText(offerRecord(alice, true)),
        bobReply: encodeQrText(ciphertextRecord(alice, bToA, bToA.replyTag, false)),
      },
      json: {
        aliceOfferReplyWanted: encodeHandshakeJson({ offer: { publicKey: alice.publicJwk, kemPublicKey: alice.kemPublicKey, replyWanted: true } }),
        bobReply: encodeHandshakeJson({ ciphertext: { to: alice.kemKeyId, tag: bToA.replyTag, confirmation: false, kemCiphertext: bToA.ciphertext } }),
      },
      flows: {
        sequential: [
          [['alice', 'aliceOfferReplyWanted']],
          [['bob', 'bobOfferReplyWanted', 'bobReply']],
          [['alice', 'aliceOffer', 'aliceConfirmation']],
          [['bob', 'bobOffer', 'bobConfirmation']],
        ],
        crossed: [
          [['alice', 'aliceOfferReplyWanted'], ['bob', 'bobOfferReplyWanted']],
          [['alice', 'aliceOfferReplyWanted', 'aliceReply'], ['bob', 'bobOfferReplyWanted', 'bobReply']],
          [['alice', 'aliceOffer', 'aliceConfirmation'], ['bob', 'bobOffer', 'bobConfirmation']],
        ],
        ciphertextFirst: [
          [['alice', 'aliceOfferReplyWanted']],
          [['bob', 'bobReply']],
          [['bob', 'bobOfferReplyWanted']],
          [['alice', 'aliceOffer', 'aliceConfirmation']],
          [['bob', 'bobOffer', 'bobConfirmation']],
        ],
      },
    },
    forgeries: {
      replyTag: { record: recordJson(ciphertextRecord(alice, bToA, flipLast(bToA.replyTag), false)), offer: 'bobOfferReplyWanted', to: 'alice', error: 'CORRUPT_REPLY' },
      confirmationTag: { record: recordJson(ciphertextRecord(bob, aToB, flipLast(first.confirmTags.alice), true)), to: 'bob', error: 'CORRUPT_REPLY' },
      shorReply: {
        note: 'An attacker who holds Bob\'s EC private key encapsulates to Alice and computes a valid reply tag as Bob. Alice accepts it and derives roots Bob does not share; Bob refuses her confirmation.',
        encapsulation: encapsulationJson(forgedToAlice),
        record: recordJson(ciphertextRecord(alice, forgedToAlice, forgedTag, false)),
        alice: shor.json.alice,
        aliceConfirmation: recordJson(ciphertextRecord(bob, aToB, shor.confirmTags.alice, true)),
        bobError: 'CORRUPT_REPLY',
      },
    },
    keyChange: {
      note: 'After the first handshake Bob makes a new key (bobNext, regeneratedFrom = Alice\'s key). Alice gets bobNext\'s offer: a key change whose prompt shows no number; the accept mints aliceNext, and aliceNext and bobNext run a whole handshake. The number compared is the one after the accept.',
      parties: ['aliceNext', 'bobNext'],
      encapsulations: { 'aliceNext->bobNext': encapsulationJson(aNextToBNext), 'bobNext->aliceNext': encapsulationJson(bNextToANext) },
      derivation: second.json,
      records: secondRecords,
      flow: [
        [['bobNext', 'bobNextOfferReplyWanted']],
        [['aliceNext', 'aliceNextOfferReplyWanted', 'aliceNextReply']],
        [['bobNext', 'bobNextOffer', 'bobNextConfirmation']],
        [['aliceNext', 'aliceNextOffer', 'aliceNextConfirmation']],
      ],
      staleOffer: { record: 'aliceOfferReplyWanted', to: 'bobNext', error: 'STALE_OFFER' },
    },
    invalid: {
      kemKeyOutOfRange: { record: recordJson(encodeOfferRecord({ publicKey: alice.publicJwk, kemPublicKey: invalidKemKey(alice.kemPublicKey), replyWanted: true })), error: 'INVALID_KEM_KEY' },
      offCurvePoint: { record: toHex(concatBytes(Uint8Array.of(6, 1, 1), offCurvePoint(alice.ecPublic), alice.kemPublicKey)), error: 'INVALID_EC_KEY' },
      sealRecipientAsOffer: { record: toHex(concatBytes(Uint8Array.of(6, 3, 0), recipient.ecPublic, recipient.kemPublicKey)), error: 'NOT_PARSEABLE' },
      offerAsSealRecipient: { record: toHex(offerRecord(recipient, false)), error: 'NOT_PARSEABLE' },
    },
    seal: await sealVector(recipient, ephemeral),
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  process.stdout.write(`${JSON.stringify(await buildV6Vectors(), null, 1)}\n`);
}
