import {
  generateExchangeKeyPairV6, exportJwk, importExchangePublicKeyV6, rawFromPublicJwkV6, sha384Bytes, deriveHandshakeV6, deriveReplyTagV6,
  KEM_KEY_ID_BYTES,
} from '../lib/crypto.js';
import {
  seedClassChains, seedReceiveChains, advanceClassChains, seedSealedClassChains, seedSealedReceiveChains, advanceSealedClassChains,
  pendingSeedOverdue, chainMode, assertChainMode,
} from '../lib/chain.js';
import { RingNotReadyError, RING_NOT_READY } from '../lib/deadline.js';
import { generateKemSeed, kem1024PublicKey, kem1024Encapsulate, kem1024Decapsulate } from '../lib/kem.js';
import { derivePseudonym } from '../lib/phoenician.js';
import { toBase64, fromBase64, equalBytes } from '../lib/bytes.js';
import {
  decodeHandshakePayload, encodeHandshakeJson, encodeOfferRecord, encodeCiphertextRecord, HandshakeError,
} from '../lib/keyExchange.js';
import { safetyNumberV3 } from './safety.js';

export const HANDSHAKE_STATES = Object.freeze({
  NEW: 'new', OFFERED: 'offered', AWAITING_OFFER: 'awaiting-offer', COMPLETE: 'complete',
});

export const PEER_CONFIRMATION = Object.freeze({ CONFIRMED: 'confirmed', MISMATCH: 'mismatch' });

export const CONTACT_FORMAT = 6;
export const DEFAULT_LAST_CLASS_IN = 'd';

const CLEARED_KEY_EXCHANGE = Object.freeze({
  myKemCiphertext: null,
  myReplyTag: null,
  myConfirmTag: null,
  myKemSecret: null,
  theirKemSecret: null,
  theirKemCiphertextHash: null,
  theirReplyTag: null,
  expectedConfirmTag: null,
  fsSend: null,
  fsReceive: null,
  pendingSeed: null,
  lastClassIn: DEFAULT_LAST_CLASS_IN,
  regeneratedFrom: null,
});

const CLEARED_HANDSHAKE = Object.freeze({
  theirPublicKey: null,
  theirKemKeyHash: null,
  ...CLEARED_KEY_EXCHANGE,
  verified: false,
});

const NO_IDENTITY = Object.freeze({
  myPublicKey: null, myPrivateKey: null, myKemSeed: null, myKemPublicKey: null, myKemKeyHash: null,
});

const ERASED_AT_DERIVATION = Object.freeze({
  myKemSeed: null, myPrivateKey: null, myKemSecret: null, theirKemSecret: null, myReplyTag: null, theirReplyTag: null,
});

const DROPPED_ON_UPGRADE = ['mySigningPublicKey', 'mySigningPrivateKey', 'theirSigningPublicKey', 'myKemCheck'];

function clearedHandshake() {
  return { ...CLEARED_HANDSHAKE, replayCache: [] };
}

export function newContactId() {
  return crypto.randomUUID();
}

async function newIdentity() {
  const keyPair = await generateExchangeKeyPairV6();
  const myPublicKey = await exportJwk(keyPair.publicKey);
  const myPrivateKey = await exportJwk(keyPair.privateKey);
  const pseudonym = await derivePseudonym(myPublicKey);
  const kemSeed = generateKemSeed();
  const kemKey = kem1024PublicKey(kemSeed);
  const identity = {
    myPublicKey,
    myPrivateKey,
    myKemSeed: toBase64(kemSeed),
    myKemPublicKey: toBase64(kemKey),
    myKemKeyHash: toBase64(await sha384Bytes(kemKey)),
    pseudonym,
    needsIdentity: false,
  };
  kemSeed.fill(0);
  return identity;
}

export async function createContactRecord(name, now = Date.now()) {
  return { id: newContactId(), name, ...(await newIdentity()), ...clearedHandshake(), format: CONTACT_FORMAT, createdAt: now };
}

function replacedPeer(contact) {
  const key = contact?.theirPublicKey;
  const isV6 = key?.kty === 'EC' && key.crv === 'P-384';
  return {
    publicKey: isV6 ? { kty: key.kty, crv: key.crv, x: key.x, y: key.y } : null,
    kemKeyHash: isV6 ? contact.theirKemKeyHash ?? null : null,
  };
}

export async function regenerateContactIdentity(contact = null) {
  return { ...(await newIdentity()), ...clearedHandshake(), regeneratedFrom: replacedPeer(contact), format: CONTACT_FORMAT };
}

function hasV6Identity(contact) {
  return contact.myPublicKey?.kty === 'EC' && contact.myPublicKey.crv === 'P-384'
    && typeof contact.myKemPublicKey === 'string' && typeof contact.myKemKeyHash === 'string';
}

export function needsContactIdentity(contact) {
  return contact.needsIdentity === true;
}

export function isLegacyContact(contact) {
  if (contact.format !== CONTACT_FORMAT) return true;
  return !needsContactIdentity(contact) && !hasV6Identity(contact);
}

export async function upgradeLegacyContact(contact) {
  if (!isLegacyContact(contact)) return contact;
  const kept = Object.fromEntries(Object.entries(contact).filter(([field]) => !DROPPED_ON_UPGRADE.includes(field)));
  return { ...kept, ...NO_IDENTITY, ...clearedHandshake(), format: CONTACT_FORMAT, needsIdentity: true };
}

export async function mintContactIdentity(contact) {
  if (!needsContactIdentity(contact)) return {};
  return { ...(await newIdentity()), ...clearedHandshake(), format: CONTACT_FORMAT };
}

function requireIdentity(contact) {
  if (isLegacyContact(contact) || needsContactIdentity(contact)) {
    throw Object.assign(new Error('this contact needs a new identity before it can exchange keys'), { code: 'NEEDS_IDENTITY' });
  }
}

export function isSeeded(contact) {
  return !!contact.fsSend && !!contact.fsReceive;
}

function hasDerived(contact) {
  return typeof contact.expectedConfirmTag === 'string';
}

export function handshakeState(contact) {
  if (contact.theirPublicKey && isSeeded(contact)) return HANDSHAKE_STATES.COMPLETE;
  if (contact.theirPublicKey) return HANDSHAKE_STATES.OFFERED;
  if (contact.theirKemSecret) return HANDSHAKE_STATES.AWAITING_OFFER;
  return HANDSHAKE_STATES.NEW;
}

export function isHandshakeComplete(contact) {
  return !isLegacyContact(contact) && !needsContactIdentity(contact) && handshakeState(contact) === HANDSHAKE_STATES.COMPLETE;
}

function ownParty(contact) {
  return { publicKey: contact.myPublicKey, kemKeyHash: fromBase64(contact.myKemKeyHash) };
}

function theirParty(contact) {
  return { publicKey: contact.theirPublicKey, kemKeyHash: fromBase64(contact.theirKemKeyHash) };
}

function myOffer(contact) {
  requireIdentity(contact);
  const { kty, crv, x, y } = contact.myPublicKey;
  return { publicKey: { kty, crv, x, y }, kemPublicKey: fromBase64(contact.myKemPublicKey), replyWanted: !contact.theirKemCiphertextHash };
}

function myCiphertext(contact) {
  const tag = contact.myConfirmTag ?? contact.myReplyTag;
  if (!contact.myKemCiphertext || !tag) return null;
  return {
    to: fromBase64(contact.theirKemKeyHash).slice(0, KEM_KEY_ID_BYTES),
    tag: fromBase64(tag),
    confirmation: !!contact.myConfirmTag,
    kemCiphertext: fromBase64(contact.myKemCiphertext),
  };
}

export async function shareHandshakePayload(contact) {
  return encodeHandshakeJson({ offer: myOffer(contact), ciphertext: myCiphertext(contact) });
}

export async function shareHandshakeRecords(contact) {
  const ciphertext = myCiphertext(contact);
  return { offer: encodeOfferRecord(myOffer(contact)), ciphertext: ciphertext ? encodeCiphertextRecord(ciphertext) : null };
}

export async function shareHandshakeTexts(contact) {
  const ciphertext = myCiphertext(contact);
  return { offer: encodeHandshakeJson({ offer: myOffer(contact) }), ciphertext: ciphertext ? encodeHandshakeJson({ ciphertext }) : null };
}

export async function contactSafetyNumber(contact) {
  if (!contact.theirPublicKey) return null;
  return safetyNumberV3(ownParty(contact), theirParty(contact));
}

function holdsOffer(contact, offerRaw, offerKemHash) {
  return equalBytes(rawFromPublicJwkV6(contact.theirPublicKey), offerRaw)
    && equalBytes(fromBase64(contact.theirKemKeyHash), offerKemHash);
}

export function isPendingSeed(contact) {
  return !!contact.pendingSeed;
}

async function sealedSeeding(roots, atSeconds, nowSeconds, keys) {
  return {
    fsSend: await seedSealedClassChains(roots.send, atSeconds, keys, nowSeconds),
    fsReceive: await seedSealedReceiveChains(roots.receive, atSeconds, keys, nowSeconds),
  };
}

function pendingSeedOf(roots, atSeconds) {
  return { send: toBase64(roots.send), receive: toBase64(roots.receive), at: atSeconds };
}

async function seedingPatch(roots, nowSeconds, ring, keys) {
  if (!chainMode({ ring, keys })) {
    return {
      fsSend: await seedClassChains(roots.send, nowSeconds, ring),
      fsReceive: await seedReceiveChains(roots.receive, nowSeconds, ring),
    };
  }
  try {
    return { ...(await sealedSeeding(roots, nowSeconds, nowSeconds, keys)), pendingSeed: null };
  } catch (error) {
    if (error?.code !== RING_NOT_READY) throw error;
    return { fsSend: null, fsReceive: null, pendingSeed: pendingSeedOf(roots, nowSeconds) };
  }
}

async function derive(contact) {
  const material = await messageKeyMaterial(contact);
  try {
    return await deriveHandshakeV6(material);
  } finally {
    material.myKem.receivedSecret.fill(0);
    material.theirKem.receivedSecret.fill(0);
  }
}

async function derivationPatch({ roots, myConfirmTag, theirConfirmTag }, nowSeconds, ring, keys) {
  try {
    return {
      ...ERASED_AT_DERIVATION,
      myConfirmTag: toBase64(myConfirmTag),
      expectedConfirmTag: toBase64(theirConfirmTag),
      ...(await seedingPatch(roots, nowSeconds, ring, keys)),
    };
  } finally {
    roots.send.fill(0);
    roots.receive.fill(0);
  }
}

export const PENDING_SEED_SEEDED = 'seeded';
export const PENDING_SEED_OVERDUE = 'overdue';

export async function seedPendingContact(contact, { keys, nowSeconds, limitSeconds }) {
  if (!isPendingSeed(contact)) throw new Error('the contact has no pending seed');
  const { at } = contact.pendingSeed;
  if (pendingSeedOverdue(at, nowSeconds, limitSeconds)) {
    return { outcome: PENDING_SEED_OVERDUE, patch: { ...(await regenerateContactIdentity(contact)), pendingSeed: null } };
  }
  const roots = { send: fromBase64(contact.pendingSeed.send), receive: fromBase64(contact.pendingSeed.receive) };
  try {
    return { outcome: PENDING_SEED_SEEDED, patch: { ...(await sealedSeeding(roots, at, nowSeconds, keys)), pendingSeed: null } };
  } finally {
    roots.send.fill(0);
    roots.receive.fill(0);
  }
}

async function advanceOrExpire(chains, nowSeconds, keys) {
  try {
    return { ...(await advanceSealedClassChains(chains, nowSeconds, keys)), refused: false };
  } catch (error) {
    if (error?.code !== RING_NOT_READY) throw error;
    return { chains: error.state ?? chains, refused: true };
  }
}

export async function advanceContactChains(contact, nowSeconds, ring = null, { keys = null } = {}) {
  if (!isSeeded(contact)) return contact;
  const sealed = chainMode({ ring, keys });
  assertChainMode(contact.fsSend, sealed);
  assertChainMode(contact.fsReceive, sealed);
  if (!sealed) {
    const send = await advanceClassChains(contact.fsSend, nowSeconds, ring);
    const receive = await advanceClassChains(contact.fsReceive, nowSeconds, ring);
    if (!send.moved && !receive.moved) return contact;
    return { ...contact, fsSend: send.chains, fsReceive: receive.chains };
  }
  const send = await advanceOrExpire(contact.fsSend, nowSeconds, keys);
  const receive = await advanceOrExpire(contact.fsReceive, nowSeconds, keys);
  if (send.refused || receive.refused) {
    throw new RingNotReadyError({ ...contact, fsSend: send.chains, fsReceive: receive.chains });
  }
  if (!send.moved && !receive.moved) return contact;
  return { ...contact, fsSend: send.chains, fsReceive: receive.chains };
}

const corrupt = () => new HandshakeError('CORRUPT_REPLY');

function isReplacedPeer({ publicKey, kemKeyHash }, offerRaw, offerKemHash) {
  return (!!publicKey && equalBytes(rawFromPublicJwkV6(publicKey), offerRaw)) || (!!kemKeyHash && equalBytes(fromBase64(kemKeyHash), offerKemHash));
}

function regeneratedSideTakes(contact, { offer, ciphertext, addressedToMe, offerRaw, offerKemHash }) {
  const marker = contact.regeneratedFrom;
  if (!marker || addressedToMe) return true;
  if (ciphertext || !offer.replyWanted || (!marker.publicKey && !marker.kemKeyHash)) return false;
  return !isReplacedPeer(marker, offerRaw, offerKemHash);
}

async function replyTagFor(contact, { sender, receiver, theirPublicKey, sharedSecret, ciphertextHash }) {
  return deriveReplyTagV6({ myPrivateKey: contact.myPrivateKey, theirPublicKey, sharedSecret, sender, receiver, ciphertextHash });
}

async function encapsulationPatch(contact, offer, theirs) {
  const me = ownParty(contact);
  if (contact.theirKemSecret) {
    const heldSecret = fromBase64(contact.theirKemSecret);
    try {
      const expected = await replyTagFor(contact, {
        sender: theirs, receiver: me, theirPublicKey: offer.publicKey,
        sharedSecret: heldSecret, ciphertextHash: fromBase64(contact.theirKemCiphertextHash),
      });
      if (!equalBytes(expected, fromBase64(contact.theirReplyTag))) throw corrupt();
    } finally {
      heldSecret.fill(0);
    }
  }
  const { ciphertext, sharedSecret } = kem1024Encapsulate(offer.kemPublicKey);
  try {
    const replyTag = await replyTagFor(contact, {
      sender: me, receiver: theirs, theirPublicKey: offer.publicKey, sharedSecret, ciphertextHash: await sha384Bytes(ciphertext),
    });
    return {
      theirPublicKey: offer.publicKey,
      theirKemKeyHash: toBase64(theirs.kemKeyHash),
      myKemCiphertext: toBase64(ciphertext),
      myReplyTag: toBase64(replyTag),
      myKemSecret: toBase64(sharedSecret),
      regeneratedFrom: null,
    };
  } finally {
    sharedSecret.fill(0);
  }
}

async function decapsulationPatch(contact, ciphertext) {
  // one decapsulation per key, and none once derived: later records would be a timing oracle on the seed (REFINEMENTS §26, §39)
  const sharedSecret = kem1024Decapsulate(ciphertext.kemCiphertext, fromBase64(contact.myKemSeed));
  try {
    const ciphertextHash = await sha384Bytes(ciphertext.kemCiphertext);
    const received = { theirKemSecret: toBase64(sharedSecret), theirKemCiphertextHash: toBase64(ciphertextHash), regeneratedFrom: null };
    if (!contact.theirPublicKey) return { ...received, theirReplyTag: toBase64(ciphertext.tag) };
    if (!ciphertext.confirmation) {
      const expected = await replyTagFor(contact, {
        sender: theirParty(contact), receiver: ownParty(contact), theirPublicKey: contact.theirPublicKey, sharedSecret, ciphertextHash,
      });
      if (!equalBytes(expected, ciphertext.tag)) throw corrupt();
    }
    return received;
  } finally {
    sharedSecret.fill(0);
  }
}

export async function applyHandshakePayload(contact, payload, {
  acceptKeyChange = false, now = Date.now(), ring = null, keys = null,
} = {}) {
  chainMode({ ring, keys });
  requireIdentity(contact);
  const { offer, ciphertext } = decodeHandshakePayload(payload);
  const addressedToMe = !!ciphertext && equalBytes(ciphertext.to, fromBase64(contact.myKemKeyHash).slice(0, KEM_KEY_ID_BYTES));
  let working = { ...contact };
  const patch = {};
  const update = (fields) => {
    Object.assign(patch, fields);
    working = { ...working, ...fields };
  };

  if (offer) {
    const offerRaw = rawFromPublicJwkV6(offer.publicKey);
    if (equalBytes(offerRaw, rawFromPublicJwkV6(contact.myPublicKey)) || equalBytes(offer.kemPublicKey, fromBase64(contact.myKemPublicKey))) {
      throw new HandshakeError('OWN_KEY');
    }
    try {
      await importExchangePublicKeyV6(offer.publicKey);
    } catch {
      throw new HandshakeError('INVALID_EC_KEY');
    }
    const theirs = { publicKey: offer.publicKey, kemKeyHash: await sha384Bytes(offer.kemPublicKey) };

    if (working.theirPublicKey && !holdsOffer(working, offerRaw, theirs.kemKeyHash)) {
      if (!acceptKeyChange) {
        return { patch: {}, keyChange: { theirPublicKey: offer.publicKey }, confirmation: null };
      }
      update({ ...(await newIdentity()), ...clearedHandshake() });
    }
    if (!working.theirPublicKey) {
      if (!regeneratedSideTakes(working, { offer, ciphertext, addressedToMe, offerRaw, offerKemHash: theirs.kemKeyHash })) {
        throw new HandshakeError('STALE_OFFER');
      }
      update(await encapsulationPatch(working, offer, theirs));
    }
  }

  let confirmation = null;
  let receivedConfirmTag = null;
  if (ciphertext) {
    const replyIsStale = !equalBytes(ciphertext.to, fromBase64(working.myKemKeyHash).slice(0, KEM_KEY_ID_BYTES));
    if (replyIsStale && !offer) throw new HandshakeError('STALE_REPLY');
    if (!replyIsStale && hasDerived(working)) {
      if (ciphertext.confirmation) {
        confirmation = equalBytes(ciphertext.tag, fromBase64(working.expectedConfirmTag)) ? PEER_CONFIRMATION.CONFIRMED : PEER_CONFIRMATION.MISMATCH;
      }
    } else if (!replyIsStale && !working.theirKemCiphertextHash) {
      if (ciphertext.confirmation && !working.theirPublicKey) throw corrupt();
      update(await decapsulationPatch(working, ciphertext));
      if (ciphertext.confirmation) receivedConfirmTag = ciphertext.tag;
    }
  }

  if (working.theirPublicKey && working.myKemSecret && working.theirKemSecret && !hasDerived(working)) {
    const derived = await derive(working);
    if (receivedConfirmTag && !equalBytes(receivedConfirmTag, derived.theirConfirmTag)) {
      derived.roots.send.fill(0);
      derived.roots.receive.fill(0);
      throw corrupt();
    }
    update(await derivationPatch(derived, Math.floor(now / 1000), ring, keys));
  }

  return { patch, keyChange: null, confirmation };
}

export async function messageKeyMaterial(contact) {
  if (!contact.myKemSecret || !contact.theirKemSecret || !contact.myPrivateKey) {
    throw Object.assign(new Error('the key exchange secrets are not held'), { code: 'SECRETS_NOT_HELD' });
  }
  return {
    myPrivateKey: contact.myPrivateKey,
    myPublicKey: contact.myPublicKey,
    theirPublicKey: contact.theirPublicKey,
    myKem: {
      kemKeyHash: fromBase64(contact.myKemKeyHash),
      receivedCiphertextHash: fromBase64(contact.theirKemCiphertextHash),
      receivedSecret: fromBase64(contact.theirKemSecret),
    },
    theirKem: {
      kemKeyHash: fromBase64(contact.theirKemKeyHash),
      receivedCiphertextHash: await sha384Bytes(fromBase64(contact.myKemCiphertext)),
      receivedSecret: fromBase64(contact.myKemSecret),
    },
  };
}
