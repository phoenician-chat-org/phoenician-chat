import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import {
  createContactRecord, regenerateContactIdentity, upgradeLegacyContact, isLegacyContact, mintContactIdentity, needsContactIdentity,
  applyHandshakePayload, shareHandshakePayload, shareHandshakeRecords, shareHandshakeTexts, handshakeState, isHandshakeComplete,
  contactSafetyNumber, advanceContactChains, isSeeded, messageKeyMaterial,
  HANDSHAKE_STATES, PEER_CONFIRMATION, CONTACT_FORMAT, DEFAULT_LAST_CLASS_IN,
} from '../../js/core/contact.js';
import { encodeMessage, decodeMessage, MessageError } from '../../js/core/message.js';
import { CLASSES, CHAIN_SPECS, slotAt, messageKeyFor, isSealedChain, sealedMessageKey, MESSAGE_KEY_DEAD } from '../../js/lib/chain.js';
import { createRing, tendRing } from '../../js/lib/ring.js';
import {
  encodeHandshakeJson, encodeQrText, decodeHandshakePayload, encodeCiphertextRecord, encodeOfferRecord,
} from '../../js/lib/keyExchange.js';
import { kemKeyIdV6, sha384Bytes, deriveReplyTagV6, generateExchangeKeyPair, exportJwk } from '../../js/lib/crypto.js';
import { kem1024Encapsulate, kem1024Decapsulate, kem1024PublicKey, generateKemSeed, kemPublicKey } from '../../js/lib/kem.js';
import { toBase64, fromBase64 } from '../../js/lib/bytes.js';
import { transferHandshake, completeHandshake, pairContacts } from '../helpers/handshake.mjs';
import { referenceRootsV6 } from '../helpers/v6-reference.mjs';
import { seededV5Contact } from '../helpers/v5-contact.mjs';
import { codedError } from '../helpers/coded-error.mjs';
import { fakeDeadlineKeys } from '../helpers/deadlineKeys.mjs';

const HANDSHAKE_FIELDS = [
  'myKemCiphertext', 'myReplyTag', 'myConfirmTag', 'myKemSecret', 'replayCache', 'theirKemCiphertextHash', 'theirKemKeyHash',
  'theirKemSecret', 'theirReplyTag', 'expectedConfirmTag', 'theirPublicKey', 'verified', 'fsSend', 'fsReceive', 'pendingSeed',
  'lastClassIn', 'format', 'regeneratedFrom',
];
const NULL_WHEN_CLEARED = HANDSHAKE_FIELDS.filter((f) => !['verified', 'replayCache', 'lastClassIn', 'format'].includes(f));
const IDENTITY_FIELDS = ['myKemKeyHash', 'myKemSeed', 'myKemPublicKey', 'myPrivateKey', 'myPublicKey', 'pseudonym', 'needsIdentity'];
const ERASED_AT_DERIVATION = ['myKemSeed', 'myPrivateKey', 'myKemSecret', 'theirKemSecret', 'myReplyTag', 'theirReplyTag'];
const c6 = await createContactRecord('Peer');
const EMPTY = Object.freeze({ patch: {}, keyChange: null, confirmation: null });
const CONFIRMED = Object.freeze({ patch: {}, keyChange: null, confirmation: PEER_CONFIRMATION.CONFIRMED });

async function canTalk(a, b) {
  const there = await encodeMessage({ contact: a, message: 'there' });
  const back = await encodeMessage({ contact: b, message: 'back' });
  return (await decodeMessage({ contact: b, text: there.glyphs })).plaintext === 'there'
    && (await decodeMessage({ contact: a, text: back.glyphs })).plaintext === 'back';
}

function chainsWithoutNonce(chains) {
  return Object.fromEntries(Object.entries(chains).map(([cls, { nonce, ...state }]) => [cls, state]));
}

function chainsFromEpoch(chains) {
  return Object.fromEntries(Object.entries(chainsWithoutNonce(chains)).map(([cls, state]) => [cls, {
    ...state, first: state.epoch, held: toBase64(fromBase64(state.held).slice((state.epoch - state.first) * 32)),
  }]));
}

function apply(contact, payload, options) {
  return applyHandshakePayload(contact, payload, options);
}

const party = (contact) => ({ publicKey: contact.myPublicKey, kemKeyHash: fromBase64(contact.myKemKeyHash) });

async function ciphertextTo(target, { kemPublicKey = fromBase64(target.myKemPublicKey), tag = crypto.getRandomValues(new Uint8Array(48)), confirmation = false } = {}) {
  const { ciphertext: kemCiphertext, sharedSecret } = kem1024Encapsulate(kemPublicKey);
  const to = await kemKeyIdV6(fromBase64(target.myKemPublicKey));
  return { record: { to, tag, confirmation, kemCiphertext }, sharedSecret };
}

async function forgedReply(target, senderWithPrivateKey, { kemPublicKey } = {}) {
  const { record, sharedSecret } = await ciphertextTo(target, { kemPublicKey });
  const tag = await deriveReplyTagV6({
    myPrivateKey: senderWithPrivateKey.myPrivateKey, theirPublicKey: target.myPublicKey, sharedSecret,
    sender: party(senderWithPrivateKey), receiver: party(target), ciphertextHash: await sha384Bytes(record.kemCiphertext),
  });
  return { ...record, tag };
}

test('createContactRecord builds a v6 identity with the handshake not started', async () => {
  const c = await createContactRecord('Bob', 1700000000000);
  assert.deepEqual(Object.keys(c).sort(), ['createdAt', 'id', 'name', ...IDENTITY_FIELDS, ...HANDSHAKE_FIELDS].sort());
  assert.equal(c.myPublicKey.kty, 'EC');
  assert.equal(c.myPublicKey.crv, 'P-384');
  assert.equal(fromBase64(c.myKemSeed).length, 64);
  assert.deepEqual(fromBase64(c.myKemPublicKey), kem1024PublicKey(fromBase64(c.myKemSeed)));
  assert.deepEqual(fromBase64(c.myKemKeyHash), await sha384Bytes(fromBase64(c.myKemPublicKey)));
  for (const field of NULL_WHEN_CLEARED) assert.equal(c[field], null, field);
  assert.equal(c.format, CONTACT_FORMAT);
  assert.equal(CONTACT_FORMAT, 6);
  assert.equal(c.needsIdentity, false);
  assert.equal(c.lastClassIn, DEFAULT_LAST_CLASS_IN);
  assert.equal(DEFAULT_LAST_CLASS_IN, 'd');
  assert.equal(handshakeState(c), HANDSHAKE_STATES.NEW);
  assert.equal(isHandshakeComplete(c), false);
  assert.equal(isSeeded(c), false);
  assert.equal(isLegacyContact(c), false);
  assert.equal([...c.pseudonym].length, 5);
});

test('every contact gets its own ECDH key and KEM seed', async () => {
  const a = await createContactRecord('A');
  const b = await createContactRecord('B');
  assert.notEqual(a.myPublicKey.x, b.myPublicKey.x);
  assert.notEqual(a.myKemSeed, b.myKemSeed);
});

test('regenerateContactIdentity returns a fresh identity with all handshake state cleared and the regeneration marked', async () => {
  const patch = await regenerateContactIdentity();
  assert.deepEqual(Object.keys(patch).sort(), [...IDENTITY_FIELDS, ...HANDSHAKE_FIELDS].sort());
  for (const field of NULL_WHEN_CLEARED.filter((f) => f !== 'regeneratedFrom')) assert.equal(patch[field], null, field);
  assert.deepEqual(patch.regeneratedFrom, { publicKey: null, kemKeyHash: null });
  assert.equal(patch.format, CONTACT_FORMAT);
  assert.equal(patch.lastClassIn, DEFAULT_LAST_CLASS_IN);
  assert.equal(patch.verified, false);
  assert.deepEqual(patch.replayCache, []);
});

test('a v6 contact is not legacy and upgradeLegacyContact returns it untouched (same object): new, seeded with its seed and EC key erased, or a key change on top', async () => {
  const c = await createContactRecord('Bob');
  assert.equal(await upgradeLegacyContact(c), c);
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  assert.equal(alice.myKemSeed, null);
  assert.equal(alice.myPrivateKey, null);
  assert.equal(isLegacyContact(alice), false);
  assert.equal(await upgradeLegacyContact(alice), alice);
  assert.equal(isHandshakeComplete(alice), true);
  Object.assign(bob, await regenerateContactIdentity());
  Object.assign(alice, (await apply(alice, await shareHandshakePayload(bob), { acceptKeyChange: true })).patch);
  assert.equal(await upgradeLegacyContact(alice), alice);
});

test('upgradeLegacyContact drops v5, v3 and RSA contacts to a needsIdentity mark without making a key, keeping their non-key fields', async () => {
  const v5 = { ...(await seededV5Contact('Eve')), toxPublicKey: 'AB12', retention: '1d' };
  const v3 = {
    id: 'v3-id', name: 'Carol', pseudonym: 'old3', myPublicKey: v5.myPublicKey, myPrivateKey: v5.myPrivateKey,
    theirPublicKey: { kty: 'EC', crv: 'P-256', x: 'a', y: 'b' }, verified: true, replayCache: [{ key: 'k', ts: 1 }], createdAt: 5,
  };
  const rsa = {
    id: 'rsa-id', name: 'Dave', pseudonym: 'old', myPublicKey: { kty: 'RSA', n: 'n', e: 'AQAB' }, myPrivateKey: { kty: 'RSA' },
    theirPublicKey: { kty: 'RSA', n: 'their', e: 'AQAB' }, mySigningPublicKey: { kty: 'EC' }, verified: true, createdAt: 6,
  };
  const formatOnly = { ...(await createContactRecord('Format')), format: 5 };
  for (const legacy of [v5, v3, rsa, formatOnly, { id: 'bare', name: 'Bare' }]) {
    assert.equal(isLegacyContact(legacy), true, legacy.name);
    const upgraded = await upgradeLegacyContact(legacy);
    assert.equal(upgraded.id, legacy.id);
    assert.equal(upgraded.name, legacy.name);
    assert.equal(upgraded.createdAt, legacy.createdAt);
    assert.equal(upgraded.format, CONTACT_FORMAT);
    assert.equal(needsContactIdentity(upgraded), true);
    assert.equal(isLegacyContact(upgraded), false);
    for (const field of ['myPublicKey', 'myPrivateKey', 'myKemSeed', 'myKemPublicKey', 'myKemKeyHash', ...NULL_WHEN_CLEARED]) {
      assert.equal(upgraded[field], null, `${legacy.name} ${field}`);
    }
    assert.equal(upgraded.verified, false);
    assert.deepEqual(upgraded.replayCache, []);
    assert.equal(handshakeState(upgraded), HANDSHAKE_STATES.NEW);
    assert.equal(isHandshakeComplete(upgraded), false);
    assert.equal(await upgradeLegacyContact(upgraded), upgraded);
    await assert.rejects(shareHandshakePayload(upgraded), /new identity/);
    await assert.rejects(apply(upgraded, await shareHandshakePayload(c6)), /new identity/);
  }
  const upgradedV5 = await upgradeLegacyContact(v5);
  assert.equal(upgradedV5.toxPublicKey, 'AB12');
  assert.equal(upgradedV5.retention, '1d');
  assert.equal('myKemCheck' in upgradedV5, false);
  assert.equal('mySigningPublicKey' in (await upgradeLegacyContact(rsa)), false);
});

test('mintContactIdentity gives an upgraded contact a v6 identity, and is empty for any other contact', async () => {
  const upgraded = await upgradeLegacyContact(await seededV5Contact('Eve'));
  const patch = await mintContactIdentity(upgraded);
  assert.deepEqual(Object.keys(patch).sort(), [...IDENTITY_FIELDS, ...HANDSHAKE_FIELDS].sort());
  assert.equal(patch.needsIdentity, false);
  const minted = { ...upgraded, ...patch };
  assert.equal(minted.myPublicKey.crv, 'P-384');
  assert.equal(needsContactIdentity(minted), false);
  assert.equal(isLegacyContact(minted), false);
  assert.notEqual(minted.pseudonym, upgraded.pseudonym);
  assert.deepEqual(await mintContactIdentity(minted), {});
  assert.deepEqual(await mintContactIdentity(c6), {});
  await completeHandshake(minted, await createContactRecord('Eve'));
  assert.equal(isHandshakeComplete(minted), true);
});

test('two seeded v5 contacts upgraded and minted on both sides re-exchange keys with no key change and a new 60-digit number', async () => {
  const alice = await upgradeLegacyContact(await seededV5Contact('Bob'));
  const bob = await upgradeLegacyContact(await seededV5Contact('Alice'));
  Object.assign(alice, await mintContactIdentity(alice));
  Object.assign(bob, await mintContactIdentity(bob));
  for (const [from, to] of [[alice, bob], [bob, alice], [alice, bob]]) {
    const result = await apply(to, await shareHandshakePayload(from));
    assert.equal(result.keyChange, null);
    Object.assign(to, result.patch);
  }
  assert.equal(await canTalk(alice, bob), true);
  assert.match((await contactSafetyNumber(alice)).digits, /^\d{5}( \d{5}){11}$/);
});

test('the sequential handshake takes three transfers: a reply tag, then a confirmation tag, and both sides can then talk', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');

  const first = JSON.parse(await shareHandshakePayload(alice));
  assert.equal(first.ct, undefined);
  assert.equal(first.reply, true);

  await transferHandshake(alice, bob);
  assert.equal(handshakeState(bob), HANDSHAKE_STATES.OFFERED);
  const merged = JSON.parse(await shareHandshakePayload(bob));
  assert.equal(typeof merged.ct, 'string');
  assert.equal(merged.confirm, undefined);
  assert.equal(merged.reply, true);

  await transferHandshake(bob, alice);
  assert.equal(handshakeState(alice), HANDSHAKE_STATES.COMPLETE);
  const third = JSON.parse(await shareHandshakePayload(alice));
  assert.equal(third.reply, undefined);
  assert.equal(third.confirm, true);

  await transferHandshake(alice, bob);
  assert.equal(handshakeState(bob), HANDSHAKE_STATES.COMPLETE);
  assert.equal(await canTalk(alice, bob), true);
  assert.deepEqual(await apply(alice, await shareHandshakePayload(bob)), CONFIRMED);
});

test('crossed offers take four transfers and reach the same keys', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  const aliceOffer = await shareHandshakePayload(alice);
  const bobOffer = await shareHandshakePayload(bob);
  Object.assign(alice, (await apply(alice, bobOffer)).patch);
  Object.assign(bob, (await apply(bob, aliceOffer)).patch);
  assert.equal(handshakeState(alice), HANDSHAKE_STATES.OFFERED);
  assert.equal(handshakeState(bob), HANDSHAKE_STATES.OFFERED);

  const aliceMerged = await shareHandshakePayload(alice);
  const bobMerged = await shareHandshakePayload(bob);
  Object.assign(alice, (await apply(alice, bobMerged)).patch);
  Object.assign(bob, (await apply(bob, aliceMerged)).patch);
  assert.equal(isHandshakeComplete(alice), true);
  assert.equal(isHandshakeComplete(bob), true);
  assert.equal(await canTalk(alice, bob), true);
  assert.deepEqual(await apply(alice, await shareHandshakePayload(bob)), CONFIRMED);
  assert.deepEqual(await apply(bob, await shareHandshakePayload(alice)), CONFIRMED);
});

test('the binary records and their QR text complete the handshake too, including a ciphertext that arrives first', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');

  const aliceRecords = await shareHandshakeRecords(alice);
  assert.equal(aliceRecords.ciphertext, null);
  Object.assign(bob, (await apply(bob, encodeQrText(aliceRecords.offer))).patch);

  const bobRecords = await shareHandshakeRecords(bob);
  Object.assign(alice, (await apply(alice, bobRecords.ciphertext)).patch);
  assert.equal(handshakeState(alice), HANDSHAKE_STATES.AWAITING_OFFER);
  assert.equal(typeof alice.myKemSeed, 'string');
  assert.equal(JSON.parse(await shareHandshakePayload(alice)).ct, undefined);
  Object.assign(alice, (await apply(alice, bobRecords.offer)).patch);
  assert.equal(handshakeState(alice), HANDSHAKE_STATES.COMPLETE);

  Object.assign(bob, (await apply(bob, (await shareHandshakeRecords(alice)).ciphertext)).patch);
  assert.equal(handshakeState(bob), HANDSHAKE_STATES.COMPLETE);
  assert.equal(await canTalk(alice, bob), true);
});

test('shareHandshakeTexts gives the offer and the ciphertext as two JSON texts that complete the handshake one at a time', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  const first = await shareHandshakeTexts(alice);
  assert.equal(first.ciphertext, null);
  Object.assign(bob, (await apply(bob, first.offer)).patch);
  const second = await shareHandshakeTexts(bob);
  assert.equal(JSON.parse(second.ciphertext).type, 'ciphertext');
  Object.assign(alice, (await apply(alice, second.ciphertext)).patch);
  Object.assign(alice, (await apply(alice, second.offer)).patch);
  const third = await shareHandshakeTexts(alice);
  assert.equal(JSON.parse(third.ciphertext).confirm, true);
  Object.assign(bob, (await apply(bob, third.ciphertext)).patch);
  for (const text of [...Object.values(first), ...Object.values(second), ...Object.values(third)].filter(Boolean)) assert.ok(text.length < 4096);
  assert.equal(await canTalk(alice, bob), true);
});

test('re-applying any record already applied changes nothing; a held confirmation reports confirmed', async () => {
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  const records = await shareHandshakeRecords(bob);
  assert.deepEqual(await apply(alice, records.offer), EMPTY);
  assert.deepEqual(await apply(alice, encodeQrText(records.offer)), EMPTY);
  for (const payload of [await shareHandshakePayload(bob), records.ciphertext]) assert.deepEqual(await apply(alice, payload), CONFIRMED);
});

test('the user\'s own key is refused, ECDH or KEM half', async () => {
  const me = await createContactRecord('Bob');
  const them = await createContactRecord('Me');
  await assert.rejects(apply(me, await shareHandshakePayload(me)), { code: 'OWN_KEY' });

  const mine = decodeHandshakePayload(await shareHandshakePayload(me)).offer;
  const theirs = decodeHandshakePayload(await shareHandshakePayload(them)).offer;
  const mixed = encodeHandshakeJson({ offer: { ...theirs, kemPublicKey: mine.kemPublicKey } });
  await assert.rejects(apply(me, mixed), { code: 'OWN_KEY' });
  const [seeded] = await pairContacts('A', 'B');
  await assert.rejects(apply(seeded, await shareHandshakePayload(seeded)), { code: 'OWN_KEY' });
});

test('an off-curve ECDH point is refused', async () => {
  const me = await createContactRecord('Bob');
  const them = await createContactRecord('Me');
  const offer = decodeHandshakePayload(await shareHandshakePayload(them)).offer;
  const offCurve = encodeHandshakeJson({ offer: { ...offer, publicKey: { ...offer.publicKey, y: offer.publicKey.x } } });
  await assert.rejects(apply(me, offCurve), { code: 'INVALID_EC_KEY' });
});

test('a reply sealed to an older key of mine is refused', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferHandshake(alice, bob);
  const staleReply = (await shareHandshakeRecords(bob)).ciphertext;
  Object.assign(alice, await regenerateContactIdentity());
  await assert.rejects(apply(alice, staleReply), { code: 'STALE_REPLY' });
  assert.equal(handshakeState(alice), HANDSHAKE_STATES.NEW);
});

test('a corrupted reply fails its reply tag after the decapsulation and nothing is stored', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferHandshake(alice, bob);
  Object.assign(alice, (await apply(alice, (await shareHandshakeRecords(bob)).offer)).patch);
  const reply = decodeHandshakePayload((await shareHandshakeRecords(bob)).ciphertext).ciphertext;
  reply.kemCiphertext[500] ^= 0x40;
  const before = structuredClone(alice);
  await assert.rejects(apply(alice, encodeCiphertextRecord(reply)), { code: 'CORRUPT_REPLY' });
  assert.deepEqual(alice, before);
  assert.equal(alice.pendingSeed, null);
});

test('I-3: a forged reply tag from someone without either EC key is refused and stores nothing', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferHandshake(alice, bob);
  Object.assign(alice, (await apply(alice, (await shareHandshakeRecords(bob)).offer)).patch);
  const before = structuredClone(alice);
  const { record } = await ciphertextTo(alice);
  await assert.rejects(apply(alice, encodeCiphertextRecord(record)), { code: 'CORRUPT_REPLY' });
  const intruder = { ...(await createContactRecord('Mallory')) };
  await assert.rejects(apply(alice, encodeCiphertextRecord(await forgedReply(alice, intruder))), { code: 'CORRUPT_REPLY' });
  assert.deepEqual(alice, before);
});

test('I-3: a forged reply tag with an EC key known seeds the receiver, but the peer refuses its confirmation: a failed contact, nothing readable', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferHandshake(alice, bob);
  const bobKnown = structuredClone(bob);
  const substituted = encodeHandshakeJson({
    offer: decodeHandshakePayload(await shareHandshakePayload(bob)).offer,
    ciphertext: await forgedReply(alice, bobKnown),
  });
  Object.assign(alice, (await apply(alice, substituted)).patch);
  assert.equal(isHandshakeComplete(alice), true);

  const bobBefore = structuredClone(bob);
  await assert.rejects(apply(bob, await shareHandshakePayload(alice)), { code: 'CORRUPT_REPLY' });
  assert.deepEqual(bob, bobBefore);
  assert.equal(isHandshakeComplete(bob), false);
  await assert.rejects(encodeMessage({ contact: bob, message: 'y' }), /handshake/);
});

test('I-3: a forged confirmation tag is refused before seeding, even from someone holding both EC private keys', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferHandshake(alice, bob);
  const aliceKeys = structuredClone(alice);
  const bobBefore = structuredClone(bob);

  const { record, sharedSecret } = await ciphertextTo(bob, { confirmation: true });
  const guessedBobSecret = crypto.getRandomValues(new Uint8Array(32));
  const reference = referenceRootsV6({
    myPrivateJwk: aliceKeys.myPrivateKey, theirPublicJwk: bob.myPublicKey,
    myKemPublicKey: fromBase64(aliceKeys.myKemPublicKey), theirKemPublicKey: fromBase64(bob.myKemPublicKey),
    ciphertextToMe: fromBase64(bob.myKemCiphertext), secretToMe: guessedBobSecret,
    ciphertextToThem: record.kemCiphertext, secretToThem: sharedSecret,
  });
  const role = reference.iAmLower ? 1 : 2;
  const tag = new Uint8Array(createHmac('sha384', reference.confirmKey)
    .update(Buffer.concat([Buffer.from('phoenician/v6/confirm'), Buffer.from([role]), Buffer.from(rawOf(aliceKeys, bob, reference)), Buffer.from(reference.transcript)]))
    .digest());
  for (const forged of [{ ...record, tag }, { ...record, tag: crypto.getRandomValues(new Uint8Array(48)) }]) {
    await assert.rejects(apply(bob, encodeCiphertextRecord(forged)), { code: 'CORRUPT_REPLY' });
    assert.deepEqual(bob, bobBefore);
  }
  assert.equal(bob.pendingSeed, null);
  assert.equal(isSeeded(bob), false);
});

function rawOf(me, them, reference) {
  const raw = (jwk) => Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]);
  return reference.iAmLower ? Buffer.concat([raw(me.myPublicKey), raw(them.myPublicKey)]) : Buffer.concat([raw(them.myPublicKey), raw(me.myPublicKey)]);
}

test('I-3: the confirmation tag a side computes is HMAC-SHA-384 over the label, its role byte and the root info, as the reference computes it', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferHandshake(alice, bob);
  const bobKeys = structuredClone(bob);
  const merged = decodeHandshakePayload(await shareHandshakePayload(bob));
  const secretToAlice = kem1024Decapsulate(merged.ciphertext.kemCiphertext, fromBase64(alice.myKemSeed));
  await transferHandshake(bob, alice);
  const reference = referenceRootsV6({
    myPrivateJwk: bobKeys.myPrivateKey, theirPublicJwk: alice.myPublicKey,
    myKemPublicKey: fromBase64(bob.myKemPublicKey), theirKemPublicKey: fromBase64(alice.myKemPublicKey),
    ciphertextToMe: fromBase64(alice.myKemCiphertext), secretToMe: kem1024Decapsulate(fromBase64(alice.myKemCiphertext), fromBase64(bobKeys.myKemSeed)),
    ciphertextToThem: merged.ciphertext.kemCiphertext, secretToThem: secretToAlice,
  });
  const mac = (role) => toBase64(new Uint8Array(createHmac('sha384', reference.confirmKey)
    .update(Buffer.concat([Buffer.from('phoenician/v6/confirm'), Buffer.from([role]), rawOf(bobKeys, alice, reference), Buffer.from(reference.transcript)]))
    .digest()));
  const [aliceRole, bobRole] = reference.iAmLower ? [2, 1] : [1, 2];
  assert.equal(alice.myConfirmTag, mac(aliceRole));
  assert.equal(alice.expectedConfirmTag, mac(bobRole));
  assert.equal(fromBase64(alice.myConfirmTag).length, 48);
  const serialised = JSON.stringify(alice);
  assert.ok(!serialised.includes(toBase64(reference.confirmKey)), 'the record holds Kc');
  for (const root of [reference.lowerRoot, reference.higherRoot]) assert.ok(!serialised.includes(toBase64(root)), 'the record holds a root');
});

test('I-3: a ciphertext sealed to another KEM key is an ordinary tag failure in all three positions: before the offer, as a reply, as a confirmation', async () => {
  const otherKem = kem1024PublicKey(generateKemSeed());

  const early = await createContactRecord('Bob');
  const peer = await createContactRecord('Alice');
  await transferHandshake(early, peer);
  const wrongEarly = await forgedReply(early, structuredClone(peer), { kemPublicKey: otherKem });
  Object.assign(early, (await apply(early, encodeCiphertextRecord(wrongEarly))).patch);
  assert.equal(handshakeState(early), HANDSHAKE_STATES.AWAITING_OFFER);
  const awaiting = structuredClone(early);
  await assert.rejects(apply(early, (await shareHandshakeRecords(peer)).offer), { code: 'CORRUPT_REPLY' });
  assert.deepEqual(early, awaiting);
  assert.equal(typeof early.myKemSeed, 'string');
  assert.equal(early.pendingSeed, null);

  const offered = await createContactRecord('Bob');
  const other = await createContactRecord('Alice');
  await transferHandshake(offered, other);
  Object.assign(offered, (await apply(offered, (await shareHandshakeRecords(other)).offer)).patch);
  const before = structuredClone(offered);
  await assert.rejects(apply(offered, encodeCiphertextRecord(await forgedReply(offered, structuredClone(other), { kemPublicKey: otherKem }))), { code: 'CORRUPT_REPLY' });
  const { record } = await ciphertextTo(offered, { kemPublicKey: otherKem, confirmation: true });
  await assert.rejects(apply(offered, encodeCiphertextRecord(record)), { code: 'CORRUPT_REPLY' });
  assert.deepEqual(offered, before);
});

test('I-3: a confirmation that reaches a contact holding nothing of the peer is refused without a decapsulation', async () => {
  const alice = await createContactRecord('Bob');
  const before = structuredClone(alice);
  const { record } = await ciphertextTo(alice, { confirmation: true });
  await assert.rejects(apply(alice, encodeCiphertextRecord(record)), { code: 'CORRUPT_REPLY' });
  assert.deepEqual(alice, before);
});

test('my own ciphertext reflected back never gives a shared root: refused as stale, or as a tag failure when readdressed', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferHandshake(bob, alice);
  const reflected = decodeHandshakePayload((await shareHandshakeRecords(alice)).ciphertext).ciphertext;
  Object.assign(alice, (await apply(alice, (await shareHandshakeRecords(bob)).offer)).patch);
  const before = structuredClone(alice);
  await assert.rejects(apply(alice, encodeCiphertextRecord(reflected)), { code: 'STALE_REPLY' });
  const readdressed = { ...reflected, to: await kemKeyIdV6(fromBase64(alice.myKemPublicKey)) };
  await assert.rejects(apply(alice, encodeCiphertextRecord(readdressed)), { code: 'CORRUPT_REPLY' });
  await assert.rejects(apply(alice, encodeCiphertextRecord({ ...readdressed, confirmation: true })), { code: 'CORRUPT_REPLY' });
  assert.deepEqual(alice, before);
});

test('a seeded side that receives a confirmation it does not expect is told so, and nothing changes', async () => {
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  const before = structuredClone(alice);
  const held = decodeHandshakePayload((await shareHandshakeRecords(bob)).ciphertext).ciphertext;
  const wrong = { ...held, tag: crypto.getRandomValues(new Uint8Array(48)) };
  assert.deepEqual(await apply(alice, encodeCiphertextRecord(wrong)), { patch: {}, keyChange: null, confirmation: PEER_CONFIRMATION.MISMATCH });
  assert.deepEqual(await apply(alice, encodeCiphertextRecord({ ...held, confirmation: false })), EMPTY);
  assert.deepEqual(alice, before);
});

test('both sides see the same safety number, a v3 number of 60 digits, and it needs only the two offers', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  assert.equal(await contactSafetyNumber(alice), null);
  await transferHandshake(alice, bob);
  await transferHandshake(bob, alice);
  assert.deepEqual(await contactSafetyNumber(alice), await contactSafetyNumber(bob));
  assert.match((await contactSafetyNumber(alice)).digits, /^\d{5}( \d{5}){11}$/);
});

async function ownKeys(contact) {
  return { ec: contact.myPublicKey.x, kem: contact.myKemPublicKey, number: (await contactSafetyNumber(contact))?.digits ?? null };
}

test('a key change on a seeded, erased contact stores nothing until accepted; accepting mints a new own identity and restarts the handshake', async () => {
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  alice.verified = true;
  alice.replayCache = [{ key: 'k', ts: 1 }];
  const old = await ownKeys(alice);
  Object.assign(bob, await regenerateContactIdentity());
  const bobOffer = await shareHandshakePayload(bob);

  const pending = await apply(alice, bobOffer);
  assert.deepEqual(pending.patch, {});
  assert.deepEqual(pending.keyChange.theirPublicKey, decodeHandshakePayload(bobOffer).offer.publicKey);
  assert.deepEqual(Object.keys(pending.keyChange), ['theirPublicKey']);

  const { patch, keyChange } = await apply(alice, bobOffer, { acceptKeyChange: true });
  assert.equal(keyChange, null);
  Object.assign(alice, patch);
  const minted = await ownKeys(alice);
  assert.notEqual(minted.ec, old.ec);
  assert.notEqual(minted.kem, old.kem);
  assert.notEqual(minted.number, old.number);
  assert.equal(typeof alice.myKemSeed, 'string');
  assert.ok(alice.myPrivateKey.d);
  assert.equal(alice.verified, false);
  assert.deepEqual(alice.replayCache, []);
  assert.equal(alice.theirKemSecret, null);
  assert.equal(alice.expectedConfirmTag, null);
  assert.equal(handshakeState(alice), HANDSHAKE_STATES.OFFERED);
  assert.deepEqual(await contactSafetyNumber(alice), await contactSafetyNumber({ ...bob, theirPublicKey: alice.myPublicKey, theirKemKeyHash: alice.myKemKeyHash }));

  await transferHandshake(alice, bob);
  await transferHandshake(bob, alice);
  assert.equal(await canTalk(alice, bob), true);
  assert.deepEqual(await contactSafetyNumber(alice), await contactSafetyNumber(bob));
});

test('a key change accepted on an unerased contact also mints both own keys and keeps no old private key or seed', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferHandshake(bob, alice);
  assert.equal(handshakeState(alice), HANDSHAKE_STATES.OFFERED);
  const old = structuredClone(alice);
  const oldKeys = await ownKeys(alice);
  const rotated = await createContactRecord('Alice');
  const { patch } = await apply(alice, await shareHandshakePayload(rotated), { acceptKeyChange: true });
  Object.assign(alice, patch);
  const minted = await ownKeys(alice);
  assert.notEqual(minted.ec, oldKeys.ec);
  assert.notEqual(minted.kem, oldKeys.kem);
  assert.notEqual(minted.number, oldKeys.number);
  const serialised = JSON.stringify(alice);
  for (const secret of [old.myKemSeed, old.myPrivateKey.d, old.myKemSecret]) assert.ok(!serialised.includes(secret));
  await transferHandshake(alice, rotated);
  await transferHandshake(rotated, alice);
  assert.equal(await canTalk(alice, rotated), true);
});

async function deliver(to, payload, prompts) {
  const first = await apply(to.contact, payload);
  if (!first.keyChange) {
    Object.assign(to.contact, first.patch);
    return 'taken';
  }
  prompts[to.name] += 1;
  Object.assign(to.contact, (await apply(to.contact, payload, { acceptKeyChange: true })).patch);
  return 'accepted';
}

async function exchangeUntilComplete(a, b, prompts, rounds = 8) {
  for (let round = 0; round < rounds; round += 1) {
    if (isHandshakeComplete(a.contact) && isHandshakeComplete(b.contact)) return round;
    const [from, to] = round % 2 === 0 ? [a, b] : [b, a];
    await deliver(to, await shareHandshakePayload(from.contact), prompts);
  }
  return null;
}

const staleOffer = { code: 'STALE_OFFER' };

test('after the other side makes a new key, my old payload reaching it first is refused, and the rotation ends with one prompt on my side', async () => {
  const alice = { name: 'alice', contact: await createContactRecord('Bob') };
  const bob = { name: 'bob', contact: await createContactRecord('Alice') };
  await completeHandshake(alice.contact, bob.contact);
  const oldMerged = await shareHandshakePayload(alice.contact);
  const oldTexts = await shareHandshakeTexts(alice.contact);
  Object.assign(bob.contact, await regenerateContactIdentity(bob.contact));
  const rotated = structuredClone(bob.contact);

  for (const old of [oldMerged, oldTexts.offer]) await assert.rejects(apply(bob.contact, old), staleOffer);
  assert.deepEqual(bob.contact, rotated);

  const prompts = { alice: 0, bob: 0 };
  assert.equal(await deliver(alice, await shareHandshakePayload(bob.contact), prompts), 'accepted');
  assert.equal(await exchangeUntilComplete(alice, bob, prompts), 2);
  assert.deepEqual(prompts, { alice: 1, bob: 0 });
  assert.equal(await canTalk(alice.contact, bob.contact), true);
  assert.equal(bob.contact.regeneratedFrom, null);

  Object.assign(alice.contact, await regenerateContactIdentity(alice.contact));
  await assert.rejects(apply(alice.contact, await shareHandshakePayload(bob.contact)), staleOffer);
  assert.equal(await deliver(bob, await shareHandshakePayload(alice.contact), prompts), 'accepted');
  assert.notEqual(await exchangeUntilComplete(alice, bob, prompts), null);
  assert.deepEqual(prompts, { alice: 1, bob: 1 });
  assert.equal(await canTalk(alice.contact, bob.contact), true);
});

test('the rotated side refuses an old offer without a prompt, and the pair then converges in three transfers', async () => {
  const alice = { name: 'alice', contact: await createContactRecord('Bob') };
  const bob = { name: 'bob', contact: await createContactRecord('Alice') };
  await completeHandshake(alice.contact, bob.contact);
  Object.assign(bob.contact, await regenerateContactIdentity(bob.contact));
  const prompts = { alice: 0, bob: 0 };
  await assert.rejects(deliver(bob, await shareHandshakePayload(alice.contact), prompts), staleOffer);
  assert.equal(handshakeState(bob.contact), HANDSHAKE_STATES.NEW);
  assert.equal(await exchangeUntilComplete(bob, alice, prompts), 3);
  assert.deepEqual(prompts, { alice: 1, bob: 0 });
});

test('a resend crossing the rotation is refused before and while the new exchange runs, and the new exchange completes', async () => {
  const alice = { name: 'alice', contact: await createContactRecord('Bob') };
  const bob = { name: 'bob', contact: await createContactRecord('Alice') };
  await completeHandshake(alice.contact, bob.contact);
  const resend = await shareHandshakePayload(alice.contact);
  Object.assign(bob.contact, await regenerateContactIdentity(bob.contact));
  const prompts = { alice: 0, bob: 0 };
  await deliver(alice, await shareHandshakePayload(bob.contact), prompts);
  const before = structuredClone(bob.contact);
  await assert.rejects(apply(bob.contact, resend), staleOffer);
  assert.deepEqual(bob.contact, before);
  const texts = await shareHandshakeTexts(alice.contact);
  Object.assign(bob.contact, (await apply(bob.contact, texts.ciphertext)).patch);
  assert.equal(handshakeState(bob.contact), HANDSHAKE_STATES.AWAITING_OFFER);
  assert.equal(bob.contact.regeneratedFrom, null);
  await assert.rejects(apply(bob.contact, resend), { code: 'CORRUPT_REPLY' });
  Object.assign(bob.contact, (await apply(bob.contact, texts.offer)).patch);
  assert.notEqual(await exchangeUntilComplete(bob, alice, prompts), null);
  assert.deepEqual(prompts, { alice: 1, bob: 0 });
  assert.equal(await canTalk(alice.contact, bob.contact), true);
});

test('a manual paste where the rotated side scans the other\'s old code first: refused, and the codes that follow work in either order', async () => {
  for (const offerFirst of [true, false]) {
    const alice = await createContactRecord('Bob');
    const bob = await createContactRecord('Alice');
    await completeHandshake(alice, bob);
    const oldCode = encodeQrText((await shareHandshakeRecords(alice)).offer);
    Object.assign(bob, await regenerateContactIdentity(bob));
    await assert.rejects(apply(bob, oldCode), staleOffer);
    const bobCodes = await shareHandshakeRecords(bob);
    assert.equal(bobCodes.ciphertext, null);
    assert.ok((await apply(alice, encodeQrText(bobCodes.offer))).keyChange);
    Object.assign(alice, (await apply(alice, encodeQrText(bobCodes.offer), { acceptKeyChange: true })).patch);
    const aliceCodes = await shareHandshakeRecords(alice);
    const order = offerFirst ? [aliceCodes.offer, aliceCodes.ciphertext] : [aliceCodes.ciphertext, aliceCodes.offer];
    for (const code of order) {
      const result = await apply(bob, encodeQrText(code));
      assert.equal(result.keyChange, null);
      Object.assign(bob, result.patch);
    }
    assert.equal(isHandshakeComplete(bob), true, `offer first: ${offerFirst}`);
    await transferHandshake(bob, alice);
    assert.equal(await canTalk(alice, bob), true, `offer first: ${offerFirst}`);
  }
});

test('both sides make a new key: each takes the other\'s new offer without a prompt, sent one way or crossed', async () => {
  for (const crossed of [false, true]) {
    const alice = { name: 'alice', contact: await createContactRecord('Bob') };
    const bob = { name: 'bob', contact: await createContactRecord('Alice') };
    await completeHandshake(alice.contact, bob.contact);
    Object.assign(alice.contact, await regenerateContactIdentity(alice.contact));
    Object.assign(bob.contact, await regenerateContactIdentity(bob.contact));
    const prompts = { alice: 0, bob: 0 };
    if (crossed) {
      const [fromAlice, fromBob] = [await shareHandshakePayload(alice.contact), await shareHandshakePayload(bob.contact)];
      await deliver(bob, fromAlice, prompts);
      await deliver(alice, fromBob, prompts);
    }
    assert.notEqual(await exchangeUntilComplete(alice, bob, prompts), null, `crossed: ${crossed}`);
    assert.deepEqual(prompts, { alice: 0, bob: 0 });
    assert.equal(await canTalk(alice.contact, bob.contact), true);
  }
});

test('a contact made new while it held no key of the peer waits for a ciphertext: a bare offer is refused, the offer with the ciphertext is taken', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferHandshake(bob, alice);
  Object.assign(bob, await regenerateContactIdentity(bob));
  assert.deepEqual(bob.regeneratedFrom, { publicKey: null, kemKeyHash: null });
  const bare = (await shareHandshakeTexts(alice)).offer;
  await assert.rejects(apply(bob, bare), staleOffer);
  await assert.rejects(apply(bob, await shareHandshakePayload(alice)), staleOffer);
  const fresh = await createContactRecord('Alice');
  await assert.rejects(apply(bob, await shareHandshakePayload(fresh)), staleOffer);
  const prompts = { alice: 0, bob: 0 };
  assert.ok((await apply(alice, await shareHandshakePayload(bob))).keyChange);
  await deliver({ name: 'alice', contact: alice }, await shareHandshakePayload(bob), prompts);
  await transferHandshake(alice, bob);
  await transferHandshake(bob, alice);
  assert.equal(await canTalk(alice, bob), true);
});

test('a keyed marker takes a bare offer from a peer that removed and re-added the contact, with no prompt on either side', async () => {
  const alice = { name: 'alice', contact: await createContactRecord('Bob') };
  const bob = { name: 'bob', contact: await createContactRecord('Alice') };
  await completeHandshake(alice.contact, bob.contact);
  Object.assign(bob.contact, await regenerateContactIdentity(bob.contact));
  assert.notEqual(bob.contact.regeneratedFrom.publicKey, null);
  alice.contact = await createContactRecord('Bob');
  const prompts = { alice: 0, bob: 0 };
  assert.equal(await deliver(bob, (await shareHandshakeTexts(alice.contact)).offer, prompts), 'taken');
  assert.notEqual(await exchangeUntilComplete(bob, alice, prompts), null);
  assert.deepEqual(prompts, { alice: 0, bob: 0 });
  assert.equal(await canTalk(alice.contact, bob.contact), true);
});

const STALE_OFFER_TEXT = 'That key is from before you made your new key. Send them your new key and add the one they send back. '
  + 'If that keeps failing, remove the contact and add it again.';

test('two strict markers refuse each other\'s offers with the STALE_OFFER text; removing and re-adding the contact on one side ends it', async () => {
  for (const paired of [false, true]) {
    const alice = { name: 'alice', contact: await createContactRecord('Bob') };
    const bob = { name: 'bob', contact: await createContactRecord('Alice') };
    if (paired) await completeHandshake(alice.contact, bob.contact);
    Object.assign(alice.contact, await regenerateContactIdentity());
    Object.assign(bob.contact, await regenerateContactIdentity());
    for (const [from, to] of [[alice, bob], [bob, alice]]) {
      await assert.rejects(apply(to.contact, await shareHandshakePayload(from.contact)), { code: 'STALE_OFFER', message: STALE_OFFER_TEXT });
    }
    const prompts = { alice: 0, bob: 0 };
    assert.equal(await exchangeUntilComplete(alice, bob, prompts, 2).catch((error) => error.code), 'STALE_OFFER');
    bob.contact = await createContactRecord('Alice');
    assert.notEqual(await exchangeUntilComplete(alice, bob, prompts), null, `paired: ${paired}`);
    assert.deepEqual(prompts, { alice: 0, bob: 0 });
    assert.equal(await canTalk(alice.contact, bob.contact), true);
  }
});

test('core takes a peer\'s older first offer replayed after a second rotation, and the prompts go on until the host ends them', async () => {
  const alice = { name: 'alice', contact: await createContactRecord('Bob') };
  const bob = { name: 'bob', contact: await createContactRecord('Alice') };
  const aliceFirstOffer = (await shareHandshakeTexts(alice.contact)).offer;
  await completeHandshake(alice.contact, bob.contact);
  Object.assign(bob.contact, await regenerateContactIdentity(bob.contact));
  const setupPrompts = { alice: 0, bob: 0 };
  assert.notEqual(await exchangeUntilComplete(bob, alice, setupPrompts), null);
  Object.assign(bob.contact, await regenerateContactIdentity(bob.contact));
  const prompts = { alice: 0, bob: 0 };
  assert.equal(await deliver(bob, aliceFirstOffer, prompts), 'taken');
  assert.equal(await exchangeUntilComplete(bob, alice, prompts), null);
  assert.deepEqual(prompts, { alice: 4, bob: 4 });
});

test('core takes a third key\'s bare offer that reaches the rotated side first, and the prompts go on until the host ends them', async () => {
  const alice = { name: 'alice', contact: await createContactRecord('Bob') };
  const bob = { name: 'bob', contact: await createContactRecord('Alice') };
  await completeHandshake(alice.contact, bob.contact);
  Object.assign(bob.contact, await regenerateContactIdentity(bob.contact));
  const third = await createContactRecord('x');
  const prompts = { alice: 0, bob: 0 };
  assert.equal(await deliver(bob, await shareHandshakePayload(third), prompts), 'taken');
  assert.equal(handshakeState(bob.contact), HANDSHAKE_STATES.OFFERED);
  assert.equal(await exchangeUntilComplete(bob, alice, prompts), null);
  assert.deepEqual(prompts, { alice: 4, bob: 4 });
});

test('regeneratedFrom holds only the replaced peer\'s public keys, is the same field in every record, and clears on a ciphertext, an offer taken, an accept, a mint and an upgrade', async () => {
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  assert.equal(alice.regeneratedFrom, null);
  const patch = await regenerateContactIdentity(alice);
  const { x, y, kty, crv } = bob.myPublicKey;
  assert.deepEqual(patch.regeneratedFrom, { publicKey: { kty, crv, x, y }, kemKeyHash: bob.myKemKeyHash });
  assert.equal(alice.theirKemKeyHash, bob.myKemKeyHash);
  assert.deepEqual((await regenerateContactIdentity()).regeneratedFrom, { publicKey: null, kemKeyHash: null });
  assert.equal((await mintContactIdentity({ needsIdentity: true })).regeneratedFrom, null);
  assert.equal((await upgradeLegacyContact({ ...alice, ...patch, format: 5 })).regeneratedFrom, null);
  Object.assign(alice, patch);
  const asOffer = (contact) => ({ publicKey: { kty, crv, x: contact.myPublicKey.x, y: contact.myPublicKey.y }, kemPublicKey: fromBase64(contact.myKemPublicKey), replyWanted: true });
  const oldBob = asOffer(bob);
  const other = asOffer(await createContactRecord('y'));
  for (const offer of [oldBob, { ...oldBob, kemPublicKey: other.kemPublicKey }, { ...other, kemPublicKey: oldBob.kemPublicKey }]) {
    await assert.rejects(apply(alice, encodeHandshakeJson({ offer }), { acceptKeyChange: true }), staleOffer);
  }
  Object.assign(bob, await regenerateContactIdentity(bob));
  Object.assign(alice, (await apply(alice, await shareHandshakePayload(bob))).patch);
  assert.equal(alice.regeneratedFrom, null);
  assert.equal(handshakeState(alice), HANDSHAKE_STATES.OFFERED);
  const changed = await createContactRecord('Alice');
  Object.assign(changed, await regenerateContactIdentity(changed));
  const { patch: acceptPatch } = await apply(alice, await shareHandshakePayload(changed), { acceptKeyChange: true });
  assert.equal(acceptPatch.regeneratedFrom, null);
});

test('myKemKeyHash is SHA-384 of the stored ML-KEM-1024 public key, which is the seed\'s, and the key outlives the seed', async () => {
  const contact = await createContactRecord('x');
  assert.equal(contact.myKemKeyHash, toBase64(await sha384Bytes(kem1024PublicKey(fromBase64(contact.myKemSeed)))));
  const [alice, bob] = await pairContacts('Alice', 'Bob');
  assert.equal(alice.myKemSeed, null);
  assert.equal(alice.myKemKeyHash, toBase64(await sha384Bytes(fromBase64(alice.myKemPublicKey))));
  assert.deepEqual(decodeHandshakePayload(await shareHandshakePayload(alice)).offer.kemPublicKey, fromBase64(alice.myKemPublicKey));
  assert.deepEqual(await contactSafetyNumber(alice), await contactSafetyNumber(bob));
});

const SEED_TIME = Date.UTC(2026, 11, 1, 10, 15, 0);

async function transferAt(from, to, now = SEED_TIME) {
  const { patch } = await apply(to, await shareHandshakePayload(from), { now });
  Object.assign(to, patch);
  return patch;
}

async function pairAt(now = SEED_TIME) {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferAt(alice, bob, now);
  await transferAt(bob, alice, now);
  await transferAt(alice, bob, now);
  return [alice, bob];
}

async function canTalkAt(a, b, now) {
  const there = await encodeMessage({ contact: a, message: 'there', now });
  const back = await encodeMessage({ contact: b, message: 'back', now });
  return (await decodeMessage({ contact: b, text: there.glyphs, now })).plaintext === 'there'
    && (await decodeMessage({ contact: a, text: back.glyphs, now })).plaintext === 'back';
}

test('handshakeState follows the keys held and the chains, not the KEM secrets', () => {
  const key = { kty: 'EC' };
  const chains = { h: {}, d: {}, w: {} };
  assert.equal(handshakeState({}), HANDSHAKE_STATES.NEW);
  assert.equal(handshakeState({ theirKemSecret: 's' }), HANDSHAKE_STATES.AWAITING_OFFER);
  assert.equal(handshakeState({ theirPublicKey: key }), HANDSHAKE_STATES.OFFERED);
  assert.equal(handshakeState({ theirPublicKey: key, myKemSecret: 's', theirKemSecret: 's' }), HANDSHAKE_STATES.OFFERED);
  assert.equal(handshakeState({ theirPublicKey: key, fsSend: chains }), HANDSHAKE_STATES.OFFERED);
  assert.equal(handshakeState({ theirPublicKey: key, fsSend: chains, fsReceive: chains }), HANDSHAKE_STATES.COMPLETE);
  assert.equal(handshakeState({ fsSend: chains, fsReceive: chains }), HANDSHAKE_STATES.NEW);
});

test('K2: the record after derivation holds no seed, EC private key, KEM secret or Kc, and both class chain sets are seeded at the time given', async () => {
  const [alice, bob] = await pairAt();
  const nowSeconds = SEED_TIME / 1000;
  for (const contact of [alice, bob]) {
    assert.equal(isSeeded(contact), true);
    assert.equal(isHandshakeComplete(contact), true);
    for (const field of ERASED_AT_DERIVATION) assert.equal(contact[field], null, field);
    for (const field of ['myKemCiphertext', 'myConfirmTag', 'expectedConfirmTag', 'theirKemCiphertextHash', 'theirKemKeyHash', 'myKemKeyHash', 'myKemPublicKey']) {
      assert.equal(typeof contact[field], 'string', field);
    }
    assert.equal('d' in contact.myPublicKey, false);
    for (const direction of ['fsSend', 'fsReceive']) {
      assert.deepEqual(Object.keys(contact[direction]), CLASSES);
      for (const cls of CLASSES) {
        assert.equal(contact[direction][cls].epoch, slotAt(nowSeconds, CHAIN_SPECS[cls]), `${direction}.${cls}`);
        const graceHeld = direction === 'fsReceive' ? CHAIN_SPECS[cls].graceSlots : 0;
        assert.equal(contact[direction][cls].first, contact[direction][cls].epoch - graceHeld, `${direction}.${cls}`);
        assert.equal(contact[direction][cls].ringId, null);
      }
    }
    assert.deepEqual(JSON.parse(JSON.stringify(contact)), contact);
  }
  assert.equal(alice.myConfirmTag, bob.expectedConfirmTag);
  assert.equal(bob.myConfirmTag, alice.expectedConfirmTag);
  assert.deepEqual(chainsWithoutNonce(alice.fsSend), chainsFromEpoch(bob.fsReceive));
  assert.deepEqual(chainsFromEpoch(alice.fsReceive), chainsWithoutNonce(bob.fsSend));
  assert.notDeepEqual(chainsWithoutNonce(alice.fsSend), chainsFromEpoch(alice.fsReceive));
  assert.equal(await canTalkAt(alice, bob, SEED_TIME), true);
});

test('the confirmation that derives gives one patch: the decapsulation, the erase and the seeding; the record is unchanged and the same input seeds the same chains', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferAt(alice, bob);
  await transferAt(bob, alice);
  const confirmation = await shareHandshakePayload(alice);
  const ready = structuredClone(bob);
  const { patch } = await apply(ready, confirmation, { now: SEED_TIME });
  assert.deepEqual(ready, bob);
  assert.deepEqual(Object.keys(patch).sort(), [
    ...ERASED_AT_DERIVATION, 'expectedConfirmTag', 'fsReceive', 'fsSend', 'myConfirmTag', 'theirKemCiphertextHash', 'regeneratedFrom',
  ].sort());
  for (const field of ERASED_AT_DERIVATION) assert.equal(patch[field], null, field);
  const again = (await apply(ready, confirmation, { now: SEED_TIME })).patch;
  for (const direction of ['fsSend', 'fsReceive']) assert.deepEqual(chainsWithoutNonce(again[direction]), chainsWithoutNonce(patch[direction]));
  assert.equal(again.myConfirmTag, patch.myConfirmTag);
  assert.notDeepEqual((await apply(ready, confirmation, { now: SEED_TIME + 600_000 })).patch.fsSend.h, patch.fsSend.h);
});

test('the stored ciphertext survives derivation: a derived side sends it again with its confirmation tag', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferAt(alice, bob);
  await transferAt(bob, alice);
  assert.equal(handshakeState(alice), HANDSHAKE_STATES.COMPLETE);
  assert.equal(handshakeState(bob), HANDSHAKE_STATES.OFFERED);
  const fromSeeded = JSON.parse(await shareHandshakePayload(alice));
  assert.equal(fromSeeded.reply, undefined);
  assert.equal(fromSeeded.confirm, true);
  const records = await shareHandshakeRecords(alice);
  const { ciphertext } = decodeHandshakePayload(records.ciphertext);
  assert.deepEqual(ciphertext.tag, fromBase64(alice.myConfirmTag));
  assert.deepEqual(ciphertext.kemCiphertext, fromBase64(alice.myKemCiphertext));
  assert.equal(ciphertext.confirmation, true);
  await transferAt(alice, bob);
  assert.equal(handshakeState(bob), HANDSHAKE_STATES.COMPLETE);
  assert.equal(await canTalkAt(alice, bob, SEED_TIME), true);
});

test('K2 resend: the last transfer lost and sent again completes the peer, and the seeded side answers each resend with nothing to store', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferAt(alice, bob);
  await transferAt(bob, alice);
  const aliceBefore = structuredClone(alice);
  for (let i = 0; i < 3; i += 1) {
    assert.deepEqual(await apply(alice, await shareHandshakePayload(bob), { now: SEED_TIME }), EMPTY);
  }
  assert.deepEqual(alice, aliceBefore);
  assert.equal(typeof bob.myKemSeed, 'string');
  await transferAt(alice, bob);
  assert.equal(bob.myKemSeed, null);
  const bobBefore = structuredClone(bob);
  assert.deepEqual(await apply(bob, await shareHandshakePayload(alice), { now: SEED_TIME }), CONFIRMED);
  assert.deepEqual(bob, bobBefore);
  assert.equal(await canTalkAt(alice, bob, SEED_TIME), true);
});

test('a seeded contact given the held offer again deep-equals its value before, in every payload form', async () => {
  const [alice, bob] = await pairAt();
  const before = structuredClone(alice);
  const bobRecords = await shareHandshakeRecords(bob);
  const offerOnly = encodeHandshakeJson({ offer: decodeHandshakePayload(bobRecords.offer).offer });
  const later = SEED_TIME + 3 * 86400 * 1000;
  for (const payload of [offerOnly, await shareHandshakePayload(bob), bobRecords.offer, bobRecords.ciphertext, encodeQrText(bobRecords.offer)]) {
    const result = await apply(alice, payload, { now: later });
    assert.deepEqual(result.patch, {});
    assert.equal(result.keyChange, null);
    Object.assign(alice, result.patch);
    assert.deepEqual(alice, before);
  }
  assert.deepEqual(decodeHandshakePayload(await shareHandshakePayload(alice)).ciphertext.kemCiphertext, fromBase64(before.myKemCiphertext));
});

async function repliesTo(contact, heldRecord) {
  const { record } = await ciphertextTo(contact);
  const corrupt = { ...record, kemCiphertext: record.kemCiphertext.slice() };
  corrupt.kemCiphertext[500] ^= 0x40;
  return { held: heldRecord, different: encodeCiphertextRecord(record), corrupt: encodeCiphertextRecord(corrupt) };
}

test('K2: a seeded contact holds no seed to decapsulate with: every further reply record, held, different or corrupt, gives the empty patch', async () => {
  const [alice, bob] = await pairAt();
  const before = structuredClone(alice);
  const held = decodeHandshakePayload((await shareHandshakeRecords(bob)).ciphertext).ciphertext;
  const replies = await repliesTo(alice, encodeCiphertextRecord({ ...held, confirmation: false }));
  assert.equal(alice.myKemSeed, null);
  for (const record of Object.values(replies)) {
    assert.deepEqual(await apply(alice, record, { now: SEED_TIME }), EMPTY);
    assert.deepEqual(alice, before);
  }
  assert.equal(await canTalkAt(alice, bob, SEED_TIME), true);
});

test('a contact waiting for their offer keeps the first ciphertext and ignores later ones, corrupt or not', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferAt(alice, bob);
  const bobRecords = await shareHandshakeRecords(bob);
  Object.assign(alice, (await apply(alice, bobRecords.ciphertext, { now: SEED_TIME })).patch);
  assert.equal(handshakeState(alice), HANDSHAKE_STATES.AWAITING_OFFER);
  assert.equal(typeof alice.theirReplyTag, 'string');
  const before = structuredClone(alice);
  const { different, corrupt } = await repliesTo(alice, null);
  for (const record of [different, corrupt]) {
    assert.deepEqual(await apply(alice, record, { now: SEED_TIME }), EMPTY);
    assert.deepEqual(alice, before);
  }
  Object.assign(alice, (await apply(alice, bobRecords.offer, { now: SEED_TIME })).patch);
  assert.equal(alice.theirReplyTag, null);
  await transferAt(alice, bob);
  assert.equal(await canTalkAt(alice, bob, SEED_TIME), true);
});

test('a side that lost its chains cannot rejoin: the seeded side changes nothing, and a new key recovers', async () => {
  const [alice, bob] = await pairAt();
  const aliceBefore = structuredClone(alice);
  const bobLost = { ...bob, fsSend: null, fsReceive: null };
  assert.equal(handshakeState(bobLost), HANDSHAKE_STATES.OFFERED);

  assert.deepEqual(await apply(alice, await shareHandshakePayload(bobLost)), CONFIRMED);
  assert.deepEqual(await apply(bobLost, await shareHandshakePayload(alice)), CONFIRMED);
  assert.equal(handshakeState(bobLost), HANDSHAKE_STATES.OFFERED);
  assert.deepEqual(alice, aliceBefore);

  const there = await encodeMessage({ contact: alice, message: 'x', now: SEED_TIME });
  await assert.rejects(decodeMessage({ contact: bobLost, text: there.glyphs, now: SEED_TIME }), /handshake/);

  Object.assign(bobLost, await regenerateContactIdentity());
  const newOffer = await shareHandshakePayload(bobLost);
  const pending = await apply(alice, newOffer);
  assert.deepEqual(pending.patch, {});
  assert.deepEqual(Object.keys(pending.keyChange), ['theirPublicKey']);
  Object.assign(alice, (await apply(alice, newOffer, { acceptKeyChange: true, now: SEED_TIME })).patch);
  assert.equal(isSeeded(alice), false);
  assert.equal(alice.fsSend, null);
  await transferAt(alice, bobLost);
  await transferAt(bobLost, alice);
  await transferAt(alice, bobLost);
  assert.equal(await canTalkAt(alice, bobLost, SEED_TIME), true);
});

test('recompute: one serialised seeded contact plus both handshake payloads cannot assemble the key derivation inputs', async () => {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  await transferAt(alice, bob);
  const secretBobMade = bob.myKemSecret;
  await transferAt(bob, alice);
  const alicePayload = await shareHandshakePayload(alice);
  const secretAliceMade = toBase64(kem1024Decapsulate(decodeHandshakePayload(alicePayload).ciphertext.kemCiphertext, fromBase64(bob.myKemSeed)));
  const seeds = [alice.myKemSeed, bob.myKemSeed].filter(Boolean);
  await transferAt(alice, bob);
  assert.equal(typeof secretBobMade, 'string');
  assert.notEqual(secretBobMade, secretAliceMade);

  for (const contact of [alice, bob]) {
    for (const field of ERASED_AT_DERIVATION) assert.equal(contact[field], null, field);
    const serialised = JSON.stringify(contact);
    const flat = [];
    JSON.parse(serialised, (_key, value) => { if (typeof value === 'string') flat.push(value); return value; });
    for (const secret of [secretBobMade, secretAliceMade, ...seeds]) {
      assert.ok(!flat.includes(secret), 'a field equals a KEM secret or seed');
      assert.ok(!serialised.includes(secret), 'the record contains a KEM secret or seed');
    }
    await assert.rejects(messageKeyMaterial(contact), /not held/);
  }
});

test('one-sided upgrade: a v5 payload is OLDER_VERSION and the contact is unchanged', async () => {
  const [alice] = await pairAt();
  const before = structuredClone(alice);
  const v5Key = await exportJwk((await generateExchangeKeyPair()).publicKey);
  const v5Offer = { publicKey: { kty: v5Key.kty, crv: v5Key.crv, x: v5Key.x, y: v5Key.y }, kemPublicKey: kemPublicKey(generateKemSeed()), replyWanted: true };
  const v5Json = JSON.stringify({ phoenician: 5, type: 'public-key', key: v5Offer.publicKey, kem: 'x' });
  await assert.rejects(apply(alice, v5Json), (err) => err.name === 'HandshakeError' && err.code === 'OLDER_VERSION');
  const v5Record = encodeOfferRecord(v5Offer, { version: 5 });
  await assert.rejects(apply(alice, v5Record), (err) => err.code === 'OLDER_VERSION');
  await assert.rejects(apply(alice, encodeQrText(v5Record)), (err) => err.code === 'OLDER_VERSION');
  assert.deepEqual(alice, before);
});

test('advanceContactChains: the same object when nothing moved or the contact is not seeded, new chain sets when a slot passed', async () => {
  const pending = await createContactRecord('Pending');
  assert.equal(await advanceContactChains(pending, SEED_TIME / 1000 + 86400), pending);

  const [alice, bob] = await pairAt();
  const seconds = SEED_TIME / 1000;
  assert.equal(await advanceContactChains(alice, seconds), alice);
  assert.equal(await advanceContactChains(alice, seconds - 86400), alice);
  const before = structuredClone(alice);
  const later = await advanceContactChains(alice, seconds + 2 * 3600);
  assert.deepEqual(alice, before);
  assert.notEqual(later, alice);
  for (const direction of ['fsSend', 'fsReceive']) {
    for (const cls of CLASSES) assert.equal(later[direction][cls].epoch, slotAt(seconds + 2 * 3600, CHAIN_SPECS[cls]), direction + cls);
    assert.equal(later[direction].h.epoch - later[direction].h.first, CHAIN_SPECS.h.graceSlots);
    assert.equal(later[direction].d.epoch - later[direction].d.first, direction === 'fsReceive' ? CHAIN_SPECS.d.graceSlots : 2);
    assert.equal(later[direction].w, alice[direction].w);
  }
  const { fsSend, fsReceive, ...restLater } = later;
  const { fsSend: s0, fsReceive: r0, ...restBefore } = alice;
  assert.deepEqual(restLater, restBefore);
  assert.equal(await advanceContactChains(later, seconds + 2 * 3600), later);
  assert.equal(await canTalkAt(later, await advanceContactChains(bob, seconds + 2 * 3600), SEED_TIME + 2 * 3600 * 1000), true);
});

test('a handshake with a ring each seeds masked chains on both sides that agree', async () => {
  const now = Date.now();
  const ringA = tendRing(createRing(), Math.floor(now / 1000)).ring;
  const ringB = tendRing(createRing(), Math.floor(now / 1000)).ring;
  const a = await createContactRecord('Bob');
  const b = await createContactRecord('Alice');
  for (const [from, to, ring] of [[a, b, ringB], [b, a, ringA], [a, b, ringB]]) {
    const { patch } = await applyHandshakePayload(to, await shareHandshakePayload(from), { now, ring });
    Object.assign(to, patch);
  }
  assert.equal(isSeeded(a) && isSeeded(b), true);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    assert.equal(a.fsSend[cls].ringId, ringA.id);
    assert.equal(b.fsReceive[cls].ringId, ringB.id);
    assert.notEqual(a.fsSend[cls].held, b.fsReceive[cls].held);
    for (const slot of [a.fsSend[cls].epoch, a.fsSend[cls].epoch + spec.leadSlots - 1]) {
      const sent = await messageKeyFor(a.fsSend[cls], slot, spec, ringA);
      assert.ok(sent);
      assert.deepEqual(sent, await messageKeyFor(b.fsReceive[cls], slot, spec, ringB));
      assert.deepEqual(await messageKeyFor(b.fsSend[cls], slot, spec, ringB), await messageKeyFor(a.fsReceive[cls], slot, spec, ringA));
      assert.equal(await messageKeyFor(a.fsSend[cls], slot, spec), null);
    }
  }
  const { patch } = await applyHandshakePayload(b, await shareHandshakePayload(a), { now, ring: ringB });
  assert.deepEqual(patch, {});
});

test('a seeded v6 contact, and one with a key change accepted, fit one contacts record of the room', async () => {
  const { ROOM_RECORD_TABLES } = await import('../../js/lib/room.js');
  const [alice, bob] = await pairAt();
  const seededBytes = new TextEncoder().encode(JSON.stringify(alice)).length;
  assert.ok(seededBytes < ROOM_RECORD_TABLES.contacts.bytes, `${seededBytes}`);
  const waiting = { ...alice, pendingTheirOffer: await shareHandshakePayload(await createContactRecord('x')) };
  assert.ok(new TextEncoder().encode(JSON.stringify(waiting)).length < ROOM_RECORD_TABLES.contacts.bytes);
  Object.assign(bob, await regenerateContactIdentity());
  const accepted = { ...alice, ...(await apply(alice, await shareHandshakePayload(bob), { acceptKeyChange: true })).patch };
  assert.ok(new TextEncoder().encode(JSON.stringify(accepted)).length < ROOM_RECORD_TABLES.contacts.bytes);
});

test('sharing or applying a handshake on a contact without an identity is refused with NEEDS_IDENTITY', async () => {
  const refused = codedError(Error, 'NEEDS_IDENTITY', 'this contact needs a new identity before it can exchange keys');
  const unminted = await upgradeLegacyContact({ ...c6, format: 5 });
  await assert.rejects(shareHandshakePayload(unminted), refused);
  await assert.rejects(applyHandshakePayload(unminted, await shareHandshakePayload(c6)), refused);
  await assert.rejects(shareHandshakePayload({ ...c6, format: 5 }), refused);
});

test('messageKeyMaterial without the key exchange secrets is refused with SECRETS_NOT_HELD', async () => {
  await assert.rejects(
    messageKeyMaterial(c6),
    codedError(Error, 'SECRETS_NOT_HELD', 'the key exchange secrets are not held'),
  );
});

const FIRST_SEAL = Date.UTC(2026, 11, 20, 10, 15, 0);
const MINUTE_MS = 60_000;
const DAY_MS = 1440 * MINUTE_MS;
const EVERY_LIFETIME = [3600, 86400, 604800, 0];

async function sealedBeforePeerCompletes(gap, { ringA = null, ringB = null, keysA, keysB } = {}) {
  const alice = await createContactRecord('Bob');
  const bob = await createContactRecord('Alice');
  const pass = async (from, to, now, ring, keys) => Object.assign(to, (await apply(to, await shareHandshakePayload(from), { now, ring, keys })).patch);
  await pass(alice, bob, FIRST_SEAL, ringB, keysB);
  await pass(bob, alice, FIRST_SEAL, ringA, keysA);
  assert.equal(handshakeState(alice), HANDSHAKE_STATES.COMPLETE);
  assert.equal(handshakeState(bob), HANDSHAKE_STATES.OFFERED);
  const texts = new Map();
  for (const lifetime of EVERY_LIFETIME) {
    texts.set(lifetime, (await encodeMessage({ contact: alice, message: `first ${lifetime}`, now: FIRST_SEAL, lifetime, ring: ringA, keys: keysA })).glyphs);
  }
  const completedAt = FIRST_SEAL + gap;
  await pass(alice, bob, completedAt, ringB, keysB);
  assert.equal(handshakeState(bob), HANDSHAKE_STATES.COMPLETE);
  return { alice, bob, texts, completedAt };
}

for (const [name, gap] of [
  ['11 minutes', 11 * MINUTE_MS],
  ['59 minutes', 59 * MINUTE_MS],
  ['61 minutes', 61 * MINUTE_MS],
  ['16 hours, over midnight UTC,', 16 * 60 * MINUTE_MS],
  ['6 days', 6 * DAY_MS],
]) {
  test(`first messages sealed ${name} before the peer completes open while their lifetime lasts`, async () => {
    const { bob, texts, completedAt } = await sealedBeforePeerCompletes(gap);
    for (const [lifetime, text] of texts) {
      const opened = decodeMessage({ contact: bob, text, now: completedAt });
      if (lifetime && gap > lifetime * 1000) await assert.rejects(opened, MessageError, String(lifetime));
      else assert.equal((await opened).plaintext, `first ${lifetime}`);
    }
  });
}

test('a first message older than the grace period is unreadable, and no earlier key is in the record', async () => {
  const { alice, bob, texts, completedAt } = await sealedBeforePeerCompletes(8 * DAY_MS);
  const record = JSON.stringify(bob);
  for (const cls of CLASSES) {
    const { epoch, first } = alice.fsSend[cls];
    const sealedUnder = await messageKeyFor(alice.fsSend[cls], epoch, CHAIN_SPECS[cls]);
    assert.ok(sealedUnder && first === epoch, cls);
    assert.equal(await messageKeyFor(bob.fsReceive[cls], epoch, CHAIN_SPECS[cls]), null, cls);
    assert.ok(!Buffer.from(bob.fsReceive[cls].held, 'base64').includes(Buffer.from(sealedUnder)), cls);
    assert.ok(!record.includes(alice.fsSend[cls].chainKey), cls);
  }
  for (const text of texts.values()) await assert.rejects(decodeMessage({ contact: bob, text, now: completedAt }), { code: 'MESSAGE_UNREADABLE' });
});

test('with a ring the receive chains start at the slot of completion, so a message sealed before it stays unreadable', async () => {
  const gap = 25 * 60 * MINUTE_MS;
  const ringA = tendRing(createRing(), FIRST_SEAL / 1000).ring;
  const ringB = tendRing(createRing(), (FIRST_SEAL + gap) / 1000).ring;
  const { bob, texts, completedAt } = await sealedBeforePeerCompletes(gap, { ringA, ringB });
  for (const cls of CLASSES) assert.equal(bob.fsReceive[cls].first, slotAt(completedAt / 1000, CHAIN_SPECS[cls]), cls);
  await assert.rejects(decodeMessage({ contact: bob, text: texts.get(0), now: completedAt, ring: ringB }), { code: 'MESSAGE_UNREADABLE' });
});

function deviceAround(ms) {
  const seconds = Math.floor(ms / 1000);
  const device = fakeDeadlineKeys({ nowSeconds: seconds });
  device.makeAround(seconds);
  return device;
}

function sealedDevices(gap) {
  return { keysA: deviceAround(FIRST_SEAL).keys, keysB: deviceAround(FIRST_SEAL + gap).keys };
}

for (const [name, gap] of [
  ['11 minutes', 11 * MINUTE_MS],
  ['61 minutes', 61 * MINUTE_MS],
  ['16 hours, over midnight UTC,', 16 * 60 * MINUTE_MS],
  ['6 days', 6 * DAY_MS],
]) {
  test(`on a sealed record, first messages sealed ${name} before the peer completes open while their lifetime lasts`, async () => {
    const devices = sealedDevices(gap);
    const { bob, texts, completedAt } = await sealedBeforePeerCompletes(gap, devices);
    for (const cls of CLASSES) assert.ok(isSealedChain(bob.fsReceive[cls], CHAIN_SPECS[cls]), cls);
    for (const [lifetime, text] of texts) {
      const opened = decodeMessage({ contact: bob, text, now: completedAt, keys: devices.keysB });
      if (lifetime && gap > lifetime * 1000) await assert.rejects(opened, MessageError, String(lifetime));
      else assert.equal((await opened).plaintext, `first ${lifetime}`);
    }
  });
}

test('on a sealed record, a first message older than the grace period is unreadable, and no slot before it is held', async () => {
  const gap = 8 * DAY_MS;
  const devices = sealedDevices(gap);
  const { alice, bob, texts, completedAt } = await sealedBeforePeerCompletes(gap, devices);
  for (const cls of CLASSES) {
    const spec = CHAIN_SPECS[cls];
    const sealedAt = slotAt(FIRST_SEAL / 1000, spec);
    assert.ok(sealedAt < bob.fsReceive[cls].first, cls);
    assert.equal((await sealedMessageKey(bob.fsReceive[cls], sealedAt, spec, devices.keysB)).status, MESSAGE_KEY_DEAD, cls);
    assert.ok(!JSON.stringify(bob).includes(alice.fsSend[cls].chainKey), cls);
  }
  for (const text of texts.values()) {
    await assert.rejects(decodeMessage({ contact: bob, text, now: completedAt, keys: devices.keysB }), { code: 'MESSAGE_UNREADABLE' });
  }
});
