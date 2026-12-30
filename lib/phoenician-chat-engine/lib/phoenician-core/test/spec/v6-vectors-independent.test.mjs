import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createECDH, createHash, createHmac, hkdfSync, createPublicKey, createDecipheriv, createCipheriv } from 'node:crypto';
import { ml_kem1024 } from '../../js/lib/vendor/mlkem.js';

const v = JSON.parse(readFileSync(new URL('../fixtures/v6-vectors.json', import.meta.url)));

const B = (hex) => Buffer.from(hex, 'hex');
const H = (bytes) => Buffer.from(bytes).toString('hex');
const ascii = (text) => Buffer.from(text, 'utf8');
const cat = (...parts) => Buffer.concat(parts.map((p) => Buffer.from(p)));
const sha = (algorithm, ...parts) => createHash(algorithm).update(cat(...parts)).digest();
const sha384 = (...parts) => sha('sha384', ...parts);
const hkdf384 = (ikm, info, length) => Buffer.from(hkdfSync('sha384', ikm, Buffer.alloc(48), info, length));
const flipLast = (bytes) => { const copy = Buffer.from(bytes); copy[copy.length - 1] ^= 1; return copy; };

const N = 0xffffffffffffffffffffffffffffffffffffffffffffffffc7634d81f4372ddf581a0db248b0a77aecec196accc52973n;
const Q = 3329;
const VERSION = 6;
const OFFER = 0x01;
const CIPHERTEXT = 0x02;
const SEAL_RECIPIENT = 0x03;
const REPLY_WANTED = 0x01;
const CONFIRMATION = 0x02;
const PHOENICIAN = [...'𐤀𐤁𐤂𐤃𐤄𐤅𐤆𐤇𐤈𐤉𐤊𐤋𐤌𐤍𐤎𐤏𐤐𐤑𐤒𐤓𐤔𐤕'];
const BASE45 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

function base45(bytes) {
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    let n = bytes[i] * 256 + bytes[i + 1];
    for (let k = 0; k < 3; k += 1) { out += BASE45[n % 45]; n = Math.floor(n / 45); }
  }
  if (bytes.length % 2) {
    const n = bytes[bytes.length - 1];
    out += BASE45[n % 45] + BASE45[Math.floor(n / 45)];
  }
  return out;
}

function glyphs(bytes) {
  let value = BigInt(`0x${H(bytes)}`);
  let k = 1;
  while (22n ** BigInt(k) < 1n << BigInt(8 * bytes.length)) k += 1;
  const digits = [];
  for (let i = 0; i < k; i += 1) { digits.unshift(PHOENICIAN[Number(value % 22n)]); value /= 22n; }
  return digits;
}

const groups = (items, size) => {
  const out = [];
  for (let i = 0; i < items.length; i += size) out.push(items.slice(i, i + size).join(''));
  return out.join(' ');
};

function ecPublicFromScalar(scalar) {
  const ecdh = createECDH('secp384r1');
  ecdh.setPrivateKey(scalar);
  return ecdh.getPublicKey();
}

function ecdhSecret(scalar, point) {
  const ecdh = createECDH('secp384r1');
  ecdh.setPrivateKey(scalar);
  return ecdh.computeSecret(point);
}

function kemPublicKeyIsReduced(key) {
  if (key.length !== 1568) return false;
  for (let i = 0; i < 1536; i += 3) {
    if ((key[i] | ((key[i + 1] & 0x0f) << 8)) >= Q || ((key[i + 1] >> 4) | (key[i + 2] << 4)) >= Q) return false;
  }
  return true;
}

function pointIsOnCurve(point) {
  try {
    createPublicKey({ key: { kty: 'EC', crv: 'P-384', x: point.subarray(1, 49).toString('base64url'), y: point.subarray(49).toString('base64url') }, format: 'jwk' });
    return point.length === 97 && point[0] === 4;
  } catch {
    return false;
  }
}

const id = (name) => {
  const raw = v.identities[name];
  return { name, d: B(raw.ecPrivate), point: B(raw.ecPublic), seed: B(raw.kemSeed), kem: B(raw.kemPublicKey), kemHash: B(raw.kemKeyHash), kemId: B(raw.kemKeyId) };
};

const offerRecord = (party, replyWanted) => cat([VERSION, OFFER, replyWanted ? REPLY_WANTED : 0], party.point, party.kem);
const ciphertextRecord = (receiver, ct, tag, confirmation) => cat([VERSION, CIPHERTEXT, confirmation ? CONFIRMATION : 0], receiver.kemId, tag, ct);

function replyTag(sender, receiver, ss, ct) {
  return hkdf384(cat(ecdhSecret(sender.d, receiver.point), ss), cat(ascii('phoenician/v6/reply'), sender.point, receiver.point, sender.kemHash, receiver.kemHash, sha384(ct)), 48);
}

function derive(a, b, ctToA, ssToA, ctToB, ssToB, { ecdhBytes = 48 } = {}) {
  const aLower = Buffer.compare(a.point, b.point) < 0;
  const [lower, higher] = aLower ? [a, b] : [b, a];
  const [ctToLower, ssToLower, ctToHigher, ssToHigher] = aLower ? [ctToA, ssToA, ctToB, ssToB] : [ctToB, ssToB, ctToA, ssToA];
  const ecdh = ecdhSecret(a.d, b.point).subarray(0, ecdhBytes);
  const transcriptInput = cat([6], lower.kemHash, higher.kemHash, sha384(ctToLower), sha384(ctToHigher));
  const transcript = sha384(transcriptInput);
  const ikm = cat(ecdh, ssToLower, ssToHigher);
  const info = cat(ascii('phoenician/v6'), lower.point, higher.point, transcript);
  const okm = hkdf384(ikm, info, 96);
  const confirmKey = okm.subarray(64);
  const confirmInput = cat(lower.point, higher.point, transcript);
  const tag = (role) => createHmac('sha384', confirmKey).update(cat(ascii('phoenician/v6/confirm'), [role], confirmInput)).digest();
  const lowerRoot = okm.subarray(0, 32);
  const higherRoot = okm.subarray(32, 64);
  const side = (isLower) => ({
    send: H(isLower ? lowerRoot : higherRoot),
    receive: H(isLower ? higherRoot : lowerRoot),
    confirmTag: H(tag(isLower ? 1 : 2)),
    expectedConfirmTag: H(tag(isLower ? 2 : 1)),
  });
  return {
    lower: lower.name,
    higher: higher.name,
    ecdh: H(ecdh),
    transcriptInput: H(transcriptInput),
    transcript: H(transcript),
    ikm: H(ikm),
    info: H(info),
    okm: H(okm),
    lowerRoot: H(lowerRoot),
    higherRoot: H(higherRoot),
    confirmKey: H(confirmKey),
    confirmInput: H(confirmInput),
    confirmTagLower: H(tag(1)),
    confirmTagHigher: H(tag(2)),
    [a.name]: side(aLower),
    [b.name]: side(!aLower),
  };
}

function safetyNumber(a, b) {
  const [first, second] = [cat(a.point, a.kemHash), cat(b.point, b.kemHash)].sort(Buffer.compare);
  const fingerprint = sha384(ascii('phoenician/safety/v3'), first, second).subarray(0, 24);
  const digits = [];
  for (let i = 0; i < 24; i += 2) digits.push(String(fingerprint.readUInt16BE(i)).padStart(5, '0'));
  return { digits: digits.join(' '), glyphs: groups(glyphs(fingerprint), 3) };
}

function encapsulation(sender, receiver, entry) {
  const { cipherText, sharedSecret } = ml_kem1024.encapsulate(new Uint8Array(receiver.kem), new Uint8Array(B(entry.m)));
  const { secretKey } = ml_kem1024.keygen(new Uint8Array(receiver.seed));
  assert.equal(H(ml_kem1024.decapsulate(cipherText, secretKey)), H(sharedSecret));
  return { ct: Buffer.from(cipherText), ss: Buffer.from(sharedSecret) };
}

function checkPair(section, aName, bName) {
  const a = id(aName);
  const b = id(bName);
  const aToB = encapsulation(a, b, section.encapsulations[`${aName}->${bName}`]);
  const bToA = encapsulation(b, a, section.encapsulations[`${bName}->${aName}`]);
  for (const [key, from, to, e] of [[`${aName}->${bName}`, a, b, aToB], [`${bName}->${aName}`, b, a, bToA]]) {
    const entry = section.encapsulations[key];
    assert.equal(H(e.ct), entry.ciphertext, `${key} ciphertext`);
    assert.equal(H(sha384(e.ct)), entry.ciphertextHash, `${key} ciphertext hash`);
    assert.equal(H(e.ss), entry.sharedSecret, `${key} shared secret`);
    assert.equal(H(replyTag(from, to, e.ss, e.ct)), entry.replyTag, `${key} reply tag`);
  }
  const derivation = derive(a, b, bToA.ct, bToA.ss, aToB.ct, aToB.ss);
  assert.deepEqual({ ...derivation, safetyNumber: safetyNumber(a, b) }, section.derivation);
  const records = {
    [`${aName}OfferReplyWanted`]: offerRecord(a, true),
    [`${aName}Offer`]: offerRecord(a, false),
    [`${bName}OfferReplyWanted`]: offerRecord(b, true),
    [`${bName}Offer`]: offerRecord(b, false),
    [`${aName}Reply`]: ciphertextRecord(b, aToB.ct, replyTag(a, b, aToB.ss, aToB.ct), false),
    [`${aName}Confirmation`]: ciphertextRecord(b, aToB.ct, B(derivation[aName].confirmTag), true),
    [`${bName}Reply`]: ciphertextRecord(a, bToA.ct, replyTag(b, a, bToA.ss, bToA.ct), false),
    [`${bName}Confirmation`]: ciphertextRecord(a, bToA.ct, B(derivation[bName].confirmTag), true),
  };
  assert.deepEqual(Object.fromEntries(Object.entries(records).map(([name, bytes]) => [name, H(bytes)])), section.records);
  return { a, b, aToB, bToA, derivation };
}

function checkFlow(section, rounds) {
  for (const round of rounds) {
    for (const [from, ...names] of round) {
      const to = id(section.parties.find((p) => p !== from));
      for (const name of names) {
        const record = B(section.records[name]);
        assert.equal(record[0], VERSION);
        if (record[1] === CIPHERTEXT) assert.equal(H(record.subarray(3, 11)), H(to.kemId), `${name} is addressed to ${to.name}`);
        else assert.equal(H(record.subarray(3, 100)), H(id(from).point), `${name} carries ${from}'s key`);
      }
    }
  }
}

describe('v6 vectors, recomputed from docs/v6-handshake.md alone', () => {
  test('identities: seeds, P-384 points, ML-KEM-1024 keys, key hashes and ids', () => {
    for (const name of Object.keys(v.identities)) {
      const raw = v.identities[name];
      const scalar = (BigInt(`0x${H(sha384(ascii(`${v.seeds.prefix}${name}/ec`)))}`) % (N - 1n)) + 1n;
      assert.equal(raw.ecPrivate, scalar.toString(16).padStart(96, '0'));
      assert.equal(raw.ecPublic, H(ecPublicFromScalar(B(raw.ecPrivate))));
      assert.equal(raw.kemSeed, H(sha('sha512', ascii(`${v.seeds.prefix}${name}/kem`))));
      const { publicKey } = ml_kem1024.keygen(new Uint8Array(B(raw.kemSeed)));
      assert.equal(raw.kemPublicKey, H(publicKey));
      assert.ok(kemPublicKeyIsReduced(B(raw.kemPublicKey)));
      assert.equal(raw.kemKeyHash, H(sha384(publicKey)));
      assert.equal(raw.kemKeyId, raw.kemKeyHash.slice(0, 16));
    }
    for (const [key, entry] of [...Object.entries(v.handshake.encapsulations), ...Object.entries(v.keyChange.encapsulations), ['forger->alice', v.forgeries.shorReply.encapsulation], ['seal', v.seal]]) {
      assert.equal(entry.m, H(sha('sha256', ascii(`${v.seeds.prefix}${key}/m`))), key);
    }
    assert.equal(v.seal.nonce, H(sha('sha256', ascii(`${v.seeds.prefix}seal/nonce`)).subarray(0, 12)));
  });

  test('the first handshake: encapsulations, reply tags, transcript, HKDF, roots, confirmation tags, records, safety number', () => {
    checkPair(v.handshake, 'alice', 'bob');
    for (const rounds of Object.values(v.handshake.flows)) checkFlow(v.handshake, rounds);
  });

  test('PH4 texts and JSON forms carry the records', () => {
    for (const [name, text] of Object.entries(v.handshake.texts)) assert.equal(text, `PH4:${base45(B(v.handshake.records[name]))}`);
    const offer = JSON.parse(v.handshake.json.aliceOfferReplyWanted);
    const alice = id('alice');
    assert.deepEqual(offer, {
      phoenician: 6, type: 'public-key',
      key: { kty: 'EC', crv: 'P-384', x: alice.point.subarray(1, 49).toString('base64url'), y: alice.point.subarray(49).toString('base64url') },
      kem: alice.kem.toString('base64url'), reply: true,
    });
    const reply = JSON.parse(v.handshake.json.bobReply);
    const record = B(v.handshake.records.bobReply);
    assert.deepEqual(reply, {
      phoenician: 6, type: 'ciphertext',
      ct: record.subarray(59).toString('base64url'), to: record.subarray(3, 11).toString('base64url'), tag: record.subarray(11, 59).toString('base64url'),
    });
  });

  test('record sizes: offer 1,668 bytes, ciphertext 1,627 bytes, seal recipient 1,668 bytes', () => {
    for (const [name, hex] of Object.entries(v.handshake.records)) {
      assert.equal(B(hex).length, B(hex)[1] === OFFER ? 1668 : 1627, name);
    }
    assert.equal(B(v.invalid.sealRecipientAsOffer.record).length, 1668);
  });

  test('a P-384 secret cut to 256 bits gives other roots', () => {
    const a = id('alice');
    const b = id('bob');
    const enc = v.handshake.encapsulations;
    const cut = derive(a, b, B(enc['bob->alice'].ciphertext), B(enc['bob->alice'].sharedSecret), B(enc['alice->bob'].ciphertext), B(enc['alice->bob'].sharedSecret), { ecdhBytes: 32 });
    assert.equal(B(v.handshake.derivation.ecdh).length, 48);
    assert.notEqual(cut.lowerRoot, v.handshake.derivation.lowerRoot);
    assert.notEqual(cut.confirmTagLower, v.handshake.derivation.confirmTagLower);
  });

  test('forged tags: a changed bit never matches, and a reply forged with Bob\'s EC key verifies but gives Alice roots Bob does not hold', () => {
    const alice = id('alice');
    const bob = id('bob');
    const replyRecord = B(v.forgeries.replyTag.record);
    assert.notEqual(H(replyRecord.subarray(11, 59)), v.handshake.encapsulations['bob->alice'].replyTag);
    assert.equal(H(replyRecord), H(ciphertextRecord(alice, B(v.handshake.encapsulations['bob->alice'].ciphertext), flipLast(B(v.handshake.encapsulations['bob->alice'].replyTag)), false)));
    const confirmRecord = B(v.forgeries.confirmationTag.record);
    assert.equal(H(confirmRecord), H(ciphertextRecord(bob, B(v.handshake.encapsulations['alice->bob'].ciphertext), flipLast(B(v.handshake.derivation.bob.expectedConfirmTag)), true)));

    const shor = v.forgeries.shorReply;
    const forged = encapsulation(bob, alice, shor.encapsulation);
    assert.equal(H(forged.ct), shor.encapsulation.ciphertext);
    assert.equal(H(replyTag(bob, alice, forged.ss, forged.ct)), shor.encapsulation.replyTag);
    assert.equal(shor.record, H(ciphertextRecord(alice, forged.ct, B(shor.encapsulation.replyTag), false)));
    const enc = v.handshake.encapsulations;
    const aliceSide = derive(alice, bob, forged.ct, forged.ss, B(enc['alice->bob'].ciphertext), B(enc['alice->bob'].sharedSecret)).alice;
    assert.deepEqual(aliceSide, shor.alice);
    assert.notEqual(shor.alice.send, v.handshake.derivation.alice.send);
    assert.equal(shor.aliceConfirmation, H(ciphertextRecord(bob, B(enc['alice->bob'].ciphertext), B(shor.alice.confirmTag), true)));
    assert.notEqual(shor.alice.confirmTag, v.handshake.derivation.bob.expectedConfirmTag);
  });

  test('key change: the new pair\'s handshake and number', () => {
    const { derivation } = checkPair(v.keyChange, 'aliceNext', 'bobNext');
    assert.equal(derivation.lower, 'bobNext');
    checkFlow(v.keyChange, v.keyChange.flow);
    const stale = B(v.handshake.records[v.keyChange.staleOffer.record]);
    assert.equal(H(stale.subarray(3, 100)), H(id('alice').point));
  });

  test('refused records: KEM key out of range, point off the curve, seal recipient type 0x03 against offer type 0x01', () => {
    const outOfRange = B(v.invalid.kemKeyOutOfRange.record);
    assert.equal(outOfRange[1], OFFER);
    assert.equal(kemPublicKeyIsReduced(outOfRange.subarray(100)), false);
    const differing = [...outOfRange.subarray(100)].flatMap((byte, i) => (byte === id('alice').kem[i] ? [] : [i]));
    assert.ok(differing.every((i) => i >= 1533 && i < 1536));
    const offCurve = B(v.invalid.offCurvePoint.record);
    assert.equal(pointIsOnCurve(offCurve.subarray(3, 100)), false);
    assert.equal(pointIsOnCurve(id('alice').point), true);
    const sealRecord = B(v.invalid.sealRecipientAsOffer.record);
    assert.deepEqual([...sealRecord.subarray(0, 3)], [VERSION, SEAL_RECIPIENT, 0]);
    const offer = B(v.invalid.offerAsSealRecipient.record);
    assert.deepEqual([...offer.subarray(0, 3)], [VERSION, OFFER, 0]);
    assert.equal(H(sealRecord.subarray(3)), H(offer.subarray(3)));
  });

  test('seal v2: recipient record and fingerprint, combiner, header and the AES-256-GCM body', () => {
    const s = v.seal;
    const recipient = id(s.recipient);
    const ephemeral = id(s.ephemeral);
    const recipientRecord = cat([VERSION, SEAL_RECIPIENT, 0], recipient.point, recipient.kem);
    assert.equal(s.recipientText, `PH4:${base45(recipientRecord)}`);
    assert.equal(s.recipientFingerprint, H(sha384(recipient.point, recipient.kem).subarray(0, 16)));

    const { ct, ss } = encapsulation(ephemeral, recipient, s);
    assert.equal(H(ct), s.kemCiphertext);
    assert.equal(H(ss), s.mlkemSharedSecret);
    const tradSS = ecdhSecret(ephemeral.d, recipient.point);
    assert.equal(H(tradSS), s.ecdhSecret);
    assert.equal(H(ecdhSecret(recipient.d, ephemeral.point)), s.ecdhSecret);
    const combinerInput = cat(ss, tradSS, ephemeral.point, recipient.point, ascii('phoenician/seal/v2 MLKEM1024-P384-SHA384'));
    assert.equal(H(combinerInput), s.combinerInput);
    const key = sha384(combinerInput).subarray(0, 32);
    assert.equal(H(key), s.key);

    const label = ascii(s.label);
    const purpose = ascii(JSON.stringify(s.purpose));
    const fixed = Buffer.alloc(10);
    fixed[0] = 2;
    fixed[1] = s.kind;
    fixed[2] = s.scope;
    fixed.writeUInt32BE(s.notAfter, 3);
    fixed[7] = label.length;
    fixed.writeUInt16BE(purpose.length, 8);
    const header = cat(fixed, label, purpose, ephemeral.point, recipient.kemId, ct);
    assert.equal(H(header), s.header);

    const cipher = createCipheriv('aes-256-gcm', key, B(s.nonce));
    cipher.setAAD(header);
    const body = cat(B(s.nonce), cipher.update(B(s.secret)), cipher.final(), cipher.getAuthTag());
    const record = cat(header, body);
    assert.equal(H(record), s.record);
    assert.equal(s.text, `PHS1:${record.toString('base64')}`);

    const sealed = record.subarray(header.length);
    const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
    decipher.setAAD(header);
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    assert.equal(H(cat(decipher.update(sealed.subarray(12, sealed.length - 16)), decipher.final())), s.secret);
  });
});
