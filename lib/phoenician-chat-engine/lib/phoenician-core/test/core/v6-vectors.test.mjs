import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  createContactRecord, applyHandshakePayload, shareHandshakeRecords, contactSafetyNumber, handshakeState,
  HANDSHAKE_STATES, PEER_CONFIRMATION,
} from '../../js/core/contact.js';
import { decodeHandshakePayload, encodeHandshakeJson } from '../../js/lib/keyExchange.js';
import { seedClassChains } from '../../js/lib/chain.js';
import { publicJwkFromRawV6 } from '../../js/lib/crypto.js';
import {
  openSecret, readSealHeader, decodeSealText, parseSealRecipient, sealCombinerV2, recipientFingerprint,
} from '../../js/lib/seal.js';
import { fromHex, toHex, toBase64, toBase45 } from '../../js/lib/bytes.js';
import { buildV6Vectors, withRandomValues } from '../helpers/v6-vectors.mjs';

const vectors = JSON.parse(readFileSync(new URL('../fixtures/v6-vectors.json', import.meta.url)));
const NOW = Date.UTC(2026, 11, 21);
const hex = (bytes) => (bytes ? toHex(bytes) : null);

function privateJwk(name) {
  const { ecPrivate, ecPublic } = vectors.identities[name];
  const b64 = (h) => Buffer.from(h, 'hex').toString('base64url');
  return { ...publicJwkFromRawV6(fromHex(ecPublic)), d: b64(ecPrivate) };
}

async function contactFor(name) {
  const id = vectors.identities[name];
  const jwk = privateJwk(name);
  const { d, ...publicKey } = jwk;
  return {
    ...(await createContactRecord(`peer of ${name}`, NOW)),
    myPublicKey: publicKey,
    myPrivateKey: jwk,
    myKemSeed: toBase64(fromHex(id.kemSeed)),
    myKemPublicKey: toBase64(fromHex(id.kemPublicKey)),
    myKemKeyHash: toBase64(fromHex(id.kemKeyHash)),
  };
}

function peerOf(parties, name) {
  return parties.find((other) => other !== name);
}

function payloadFor(recordHexes) {
  if (recordHexes.length === 1) return fromHex(recordHexes[0]);
  const parts = recordHexes.map((h) => decodeHandshakePayload(fromHex(h)));
  return encodeHandshakeJson({ offer: parts.find((p) => p.offer)?.offer ?? null, ciphertext: parts.find((p) => p.ciphertext)?.ciphertext ?? null });
}

function encapsulates(receiver, recordHexes) {
  return !receiver.theirPublicKey && recordHexes.some((h) => fromHex(h)[1] === 0x01);
}

async function applyAs(receiver, recordHexes, encapsulation) {
  const run = () => applyHandshakePayload(receiver, payloadFor(recordHexes), { now: NOW });
  const result = encapsulates(receiver, recordHexes) ? await withRandomValues([fromHex(encapsulation.m)], run) : await run();
  Object.assign(receiver, result.patch);
  return result;
}

async function sharedRecordHexes(contact) {
  const { offer, ciphertext } = await shareHandshakeRecords(contact);
  return [hex(offer), hex(ciphertext)].filter(Boolean);
}

async function runFlow(section, contacts, rounds) {
  const results = [];
  for (const round of rounds) {
    const sends = [];
    for (const [from, ...names] of round) {
      const shared = await sharedRecordHexes(contacts[from]);
      const recordHexes = names.map((name) => section.records[name]);
      for (const record of recordHexes) assert.ok(shared.includes(record), `${from} sends ${names.join(', ')}`);
      sends.push({ to: peerOf(section.parties, from), from, recordHexes });
    }
    for (const { to, from, recordHexes } of sends) {
      results.push(await applyAs(contacts[to], recordHexes, section.encapsulations[`${to}->${from}`]));
    }
  }
  return results;
}

const chainKeys = (chains) => Object.fromEntries(Object.entries(chains).map(([cls, { chainKey, periodKey, epoch }]) => [cls, { chainKey, periodKey, epoch }]));

async function assertDerived(contact, side) {
  assert.equal(handshakeState(contact), HANDSHAKE_STATES.COMPLETE);
  assert.equal(toHex(Buffer.from(contact.myConfirmTag, 'base64')), side.confirmTag);
  assert.equal(toHex(Buffer.from(contact.expectedConfirmTag, 'base64')), side.expectedConfirmTag);
  const nowSeconds = Math.floor(NOW / 1000);
  assert.deepEqual(chainKeys(contact.fsSend), chainKeys(await seedClassChains(fromHex(side.send), nowSeconds)));
  assert.deepEqual(chainKeys(contact.fsReceive), chainKeys(await seedClassChains(fromHex(side.receive), nowSeconds)));
  for (const erased of ['myKemSeed', 'myPrivateKey', 'myKemSecret', 'theirKemSecret', 'myReplyTag', 'theirReplyTag']) {
    assert.equal(contact[erased], null, erased);
  }
}

async function pairAfterFlow(flow) {
  const contacts = { alice: await contactFor('alice'), bob: await contactFor('bob') };
  const results = await runFlow(vectors.handshake, contacts, vectors.handshake.flows[flow]);
  return { contacts, results };
}

describe('v6 vectors: core reproduces the fixture', () => {
  test('every value in test/fixtures/v6-vectors.json comes out of core again', async () => {
    assert.deepEqual(await buildV6Vectors(), vectors);
  });

  for (const flow of Object.keys(vectors.handshake.flows)) {
    test(`the ${flow} flow sends the fixture's records and derives the fixture's roots and tags`, async () => {
      const { contacts, results } = await pairAfterFlow(flow);
      await assertDerived(contacts.alice, vectors.handshake.derivation.alice);
      await assertDerived(contacts.bob, vectors.handshake.derivation.bob);
      assert.deepEqual(await contactSafetyNumber(contacts.alice), vectors.handshake.derivation.safetyNumber);
      assert.deepEqual(await contactSafetyNumber(contacts.bob), vectors.handshake.derivation.safetyNumber);
      assert.ok(results.every(({ keyChange }) => keyChange === null));
      const confirmations = results.map(({ confirmation }) => confirmation).filter(Boolean);
      assert.ok(confirmations.length > 0 && confirmations.every((c) => c === PEER_CONFIRMATION.CONFIRMED));
    });
  }

  test('the PH4 texts and the JSON forms decode to the fixture records', () => {
    const { texts, records, json } = vectors.handshake;
    for (const [name, text] of Object.entries(texts)) {
      const decoded = decodeHandshakePayload(text);
      assert.deepEqual(decodeHandshakePayload(fromHex(records[name])), decoded);
    }
    assert.deepEqual(decodeHandshakePayload(json.aliceOfferReplyWanted), decodeHandshakePayload(fromHex(records.aliceOfferReplyWanted)));
    assert.deepEqual(decodeHandshakePayload(json.bobReply), decodeHandshakePayload(fromHex(records.bobReply)));
  });
});

describe('v6 vectors: I-3 forgeries', () => {
  test('a reply tag with one bit changed is CORRUPT_REPLY and leaves the offered contact as it was', async () => {
    const alice = await contactFor('alice');
    await applyAs(alice, [vectors.handshake.records.bobOfferReplyWanted], vectors.handshake.encapsulations['alice->bob']);
    const before = structuredClone(alice);
    await assert.rejects(applyHandshakePayload(alice, fromHex(vectors.forgeries.replyTag.record), { now: NOW }), { code: 'CORRUPT_REPLY' });
    assert.deepEqual(alice, before);
  });

  test('a confirmation tag with one bit changed is CORRUPT_REPLY and seeds nothing', async () => {
    const bob = await contactFor('bob');
    await applyAs(bob, [vectors.handshake.records.aliceOfferReplyWanted], vectors.handshake.encapsulations['bob->alice']);
    const before = structuredClone(bob);
    await assert.rejects(applyHandshakePayload(bob, fromHex(vectors.forgeries.confirmationTag.record), { now: NOW }), { code: 'CORRUPT_REPLY' });
    assert.deepEqual(bob, before);
  });

  test('a reply forged with Bob\'s EC private key is taken by Alice, and Bob refuses her confirmation', async () => {
    const { shorReply } = vectors.forgeries;
    const alice = await contactFor('alice');
    const bob = await contactFor('bob');
    await applyAs(bob, [vectors.handshake.records.aliceOfferReplyWanted], vectors.handshake.encapsulations['bob->alice']);
    await applyAs(alice, [vectors.handshake.records.bobOfferReplyWanted, shorReply.record], vectors.handshake.encapsulations['alice->bob']);
    await assertDerived(alice, shorReply.alice);
    assert.notEqual(shorReply.alice.send, vectors.handshake.derivation.alice.send);
    assert.deepEqual(await sharedRecordHexes(alice), [vectors.handshake.records.aliceOffer, shorReply.aliceConfirmation]);
    const before = structuredClone(bob);
    await assert.rejects(applyHandshakePayload(bob, fromHex(shorReply.aliceConfirmation), { now: NOW }), { code: 'CORRUPT_REPLY' });
    assert.deepEqual(bob, before);
  });
});

describe('v6 vectors: key change', () => {
  const { keyChange } = vectors;

  test('the prompt changes nothing; the accept mints a new own key', async () => {
    const { contacts } = await pairAfterFlow('sequential');
    const offer = fromHex(keyChange.records.bobNextOfferReplyWanted);
    const prompt = await applyHandshakePayload(contacts.alice, offer, { now: NOW });
    assert.deepEqual(prompt.patch, {});
    const accepted = await applyHandshakePayload(contacts.alice, offer, { now: NOW, acceptKeyChange: true });
    assert.notDeepEqual(accepted.patch.myPublicKey, contacts.alice.myPublicKey);
    assert.deepEqual(accepted.patch.theirPublicKey, publicJwkFromRawV6(fromHex(vectors.identities.bobNext.ecPublic)));
  });

  test('the new pair runs the fixture\'s handshake and compares the fixture\'s number', async () => {
    const contacts = { aliceNext: await contactFor('aliceNext'), bobNext: await contactFor('bobNext') };
    contacts.bobNext.regeneratedFrom = {
      publicKey: publicJwkFromRawV6(fromHex(vectors.identities.alice.ecPublic)),
      kemKeyHash: toBase64(fromHex(vectors.identities.alice.kemKeyHash)),
    };
    const results = await runFlow(keyChange, contacts, keyChange.flow);
    await assertDerived(contacts.aliceNext, keyChange.derivation.aliceNext);
    await assertDerived(contacts.bobNext, keyChange.derivation.bobNext);
    assert.equal(contacts.bobNext.regeneratedFrom, null);
    assert.deepEqual(await contactSafetyNumber(contacts.aliceNext), keyChange.derivation.safetyNumber);
    assert.equal(results.at(-1).confirmation, PEER_CONFIRMATION.CONFIRMED);
  });

  test('the side that made a new key refuses the peer\'s old offer as STALE_OFFER', async () => {
    const bobNext = await contactFor('bobNext');
    bobNext.regeneratedFrom = {
      publicKey: publicJwkFromRawV6(fromHex(vectors.identities.alice.ecPublic)),
      kemKeyHash: toBase64(fromHex(vectors.identities.alice.kemKeyHash)),
    };
    const before = structuredClone(bobNext);
    await assert.rejects(applyHandshakePayload(bobNext, fromHex(vectors.handshake.records[keyChange.staleOffer.record]), { now: NOW }), { code: 'STALE_OFFER' });
    assert.deepEqual(bobNext, before);
  });
});

describe('v6 vectors: refused records', () => {
  test('a KEM key with a coefficient of q in the last of its 1,536 encoded bytes is INVALID_KEM_KEY', () => {
    assert.throws(() => decodeHandshakePayload(fromHex(vectors.invalid.kemKeyOutOfRange.record)), { code: 'INVALID_KEM_KEY' });
  });

  test('an offer whose point is off the curve is INVALID_EC_KEY', async () => {
    const bob = await contactFor('bob');
    await assert.rejects(applyHandshakePayload(bob, fromHex(vectors.invalid.offCurvePoint.record), { now: NOW }), { code: 'INVALID_EC_KEY' });
  });

  test('a seal recipient record is not a handshake offer, and an offer is not a seal recipient', () => {
    assert.throws(() => decodeHandshakePayload(fromHex(vectors.invalid.sealRecipientAsOffer.record)), { code: 'NOT_PARSEABLE' });
    assert.throws(() => parseSealRecipient(`PH4:${toBase45(fromHex(vectors.invalid.offerAsSealRecipient.record))}`), { code: 'NOT_PARSEABLE' });
  });
});

describe('v6 vectors: seal v2', () => {
  const { seal } = vectors;

  test('the combiner gives the fixture key and the recipient text parses to the fixture keys', async () => {
    const key = await sealCombinerV2({
      mlkemSharedSecret: fromHex(seal.mlkemSharedSecret), ecdhSecret: fromHex(seal.ecdhSecret),
      ephemeralEcRaw: fromHex(vectors.identities.ephemeral.ecPublic), recipientEcRaw: fromHex(vectors.identities.recipient.ecPublic),
    });
    assert.equal(toHex(key), seal.key);
    const recipient = parseSealRecipient(seal.recipientText);
    assert.equal(toHex(recipient.kemPublicKey), vectors.identities.recipient.kemPublicKey);
    assert.equal(await recipientFingerprint(recipient), seal.recipientFingerprint);
  });

  test('core opens the fixture record to the fixture secret', async () => {
    const record = decodeSealText(seal.text);
    assert.equal(toHex(record), seal.record);
    assert.deepEqual(readSealHeader(record), {
      version: 2, kind: seal.kind, scope: seal.scope, notAfter: seal.notAfter, label: seal.label, purpose: seal.purpose,
      recipientKeyId: fromHex(vectors.identities.recipient.kemKeyId),
    });
    const identity = { version: 2, publicKey: publicJwkFromRawV6(fromHex(vectors.identities.recipient.ecPublic)), privateKey: privateJwk('recipient'), kemSeed: toBase64(fromHex(vectors.identities.recipient.kemSeed)) };
    const opened = await openSecret({ identity, record, argv: seal.purpose, now: NOW });
    assert.equal(toHex(opened.secret), seal.secret);
  });
});
