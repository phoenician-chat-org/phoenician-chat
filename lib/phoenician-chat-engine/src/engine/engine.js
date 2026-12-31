import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import {
  encodeMessageWire, decodeMessageWire, openSentMessageWire, openKeptMessageWire, keyLifeEnd, MessageError,
} from '../../lib/phoenician-core/js/core/message.js';
import { DEADLINE_KEY, DEADLINE_NOT_NOW, RING_NOT_READY } from '../../lib/phoenician-core/js/lib/deadline.js';
import {
  INBOX_KEEP, INBOX_LOST, INBOX_OPENED, inboxAdd, inboxRetry, openedTooLate,
} from '../../lib/phoenician-core/js/lib/inbox.js';
import {
  MESSAGE_LIFETIMES, NO_LIFETIME, lifetimeClass, bucketLength, PAYLOAD_HEADER_BYTES,
} from '../../lib/phoenician-core/js/lib/envelope.js';
import { CHAIN_SPECS, chainsStranded, slotAt } from '../../lib/phoenician-core/js/lib/chain.js';
import {
  deadlineMaskKey, maskKey, openVaultFile, readVaultHeader, sealVaultFile, sealVaultFileFor, VaultError, VAULT_FILE_MAX_BYTES, VAULT_NONCE_BYTES,
  VAULT_CHUNK_BYTES, VAULT_MIME_TYPES, VAULT_SLOT_KIND, VAULT_BODY_KIND, VAULT_CHUNKED_MEMORY_MAX_BYTES, VAULT_DEVICE_FILE_MAX_BYTES,
  openVaultFileWith, chunkedVaultHeader, openChunkedHeader, openChunkedHeaderWith, createChunkOpener,
} from '../../lib/phoenician-core/js/lib/vault.js';
import {
  parseDeviceCard, deviceFingerprint, SealError, sealIdentityOffer, parseSealRecipient, encodeDeviceCard,
} from '../../lib/phoenician-core/js/lib/seal.js';
import {
  MESSAGE_OVERHEAD_BYTES, sealHistoryEntry, openHistoryEntry, rawFromPublicJwkV6,
} from '../../lib/phoenician-core/js/lib/crypto.js';
import {
  createContactRecord, regenerateContactIdentity, applyHandshakePayload, shareHandshakeRecords, shareHandshakeTexts,
  isHandshakeComplete, contactSafetyNumber, isPendingSeed, seedPendingContact, PENDING_SEED_OVERDUE,
  mintContactIdentity, needsContactIdentity, upgradeLegacyContact, isLegacyContact,
  handshakeState, HANDSHAKE_STATES, PEER_CONFIRMATION,
} from '../../lib/phoenician-core/js/core/contact.js';
import {
  decodeHandshakePayload, encodeHandshakeJson, encodeOfferRecord, HandshakeError,
} from '../../lib/phoenician-core/js/lib/keyExchange.js';
import { equalBytes, toBase64, fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';
import { safeText, safeLine } from '../../lib/phoenician-core/js/lib/text.js';
import { COMPACT64, CHUNK_MARK } from '../../lib/phoenician-core/js/lib/wire-text.js';
import { splitTextRun, createTextJoiner } from '../../lib/phoenician-core/js/lib/parts.js';
import {
  GESTURES, encodeReaction, isReactionFrame, decodeReaction, reactionTarget,
} from '../../lib/phoenician-core/js/core/reaction.js';
import { createGroupLayer } from '../../lib/phoenician-core/node/groups.js';
import { decodeGroupFrame, isGroupFrameText, GroupFrameError } from '../../lib/phoenician-core/js/core/group.js';
import {
  encodeRouteOffer, decodeRouteOffer, isRouteFrame, ROUTE_TRANSPORTS,
} from '../../lib/phoenician-core/js/core/route.js';
import {
  createMediaSession, createImageInbox, imageFrames, imageMaxBytes, isMediaFrameText, textPieceBytes,
} from './media.js';
import {
  decodeAnnounce, encodeExport, encodeExportRequest, sealMedia, openMedia, readImageHeader, MediaError,
} from '../../lib/phoenician-core/js/core/media.js';
import { MAX_CONTACTS } from '../../lib/phoenician-core/js/lib/store.js';
import { createStoreTransfers, streamIdOf } from './transfer.js';
import { isCarriedContact } from '../session/carriedChains.js';
import { storedBodyKind } from '../session/container.js';
import { sealSourceFile } from './mirrorSource.js';
import {
  createMirror, mirrorError, withRemoved, OWN_DEVICES_MAX, MIRROR_WINDOW_MS,
} from './mirror.js';
import {
  createDeviceFiles, deviceFileMediaId, DEVICE_FILES_PER_DEVICE, DEVICE_FILES_MAX,
} from './deviceFiles.js';
import { isMirrorFrame, decodeMirrorFrame } from '../../lib/phoenician-core/js/core/mirror.js';
import {
  NOT_OPENABLE_NOW_TEXT, RESET_NOT_NOW_TEXT, contactsFullText, keysUnavailableText, notNowSendText, strandedText,
} from '../text/warnings.js';

export {
  OWN_DEVICES_MAX, MIRROR_WINDOW_MS, DEVICE_FILES_PER_DEVICE, DEVICE_FILES_MAX,
};

const MAX_NAME_LENGTH = 64;
const MAX_LINK_LENGTH = 4096;
export const MAX_PENDING_REQUESTS = 100;
export const MAX_UNCONFIRMED = 100;
export const RECEIPT_FALLBACK_MS = 10 * 1000;
export const MAX_ACCEPTED_REMEMBERED = 512;

export const RETENTION_MS = Object.freeze({
  off: 0, '1h': 60 * 60 * 1000, '1d': 24 * 60 * 60 * 1000, '1w': 7 * 24 * 60 * 60 * 1000, forever: Infinity,
});
const LIFETIME_BY_RETENTION = Object.freeze({
  off: MESSAGE_LIFETIMES['1h'], '1h': MESSAGE_LIFETIMES['1h'], '1d': MESSAGE_LIFETIMES['1d'], '1w': MESSAGE_LIFETIMES['1w'], forever: NO_LIFETIME,
});
export const GROUP_MESSAGE_LIFETIME = MESSAGE_LIFETIMES['1d'];
export const EXPIRING_IMAGE_FALLBACK = MESSAGE_LIFETIMES['1d'];
export const MAX_SHOWN_IMAGES = 32;
export const STORE_TITLE_MAX = 80;
export const STORE_QUARANTINE_MAX = 32;
export const STORE_CARD_LABEL = 'PHOENICIAN_VAULT';
export const STORE_CARD_PURPOSE = Object.freeze(['phoenician-vault', 'take', `{${STORE_CARD_LABEL}}`]);
const VAULT_FIXED_HEADER_BYTES = 53;
const SEALED_CHUNK_BYTES = VAULT_CHUNK_BYTES + 16;
const VAULT_PLACE_BYTES = { from: 6, to: 19 };
const STORE_MAGIC = Object.freeze({
  'image/jpeg': [0xff, 0xd8, 0xff],
  'image/png': [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
  'application/pdf': [0x25, 0x50, 0x44, 0x46, 0x2d],
});

export function storeTitle(title) {
  if (title === undefined || title === null) return '';
  if (typeof title !== 'string') throw new VaultError('BAD_TITLE');
  return [...safeLine(title).replace(/\s+/g, ' ').trim()].slice(0, STORE_TITLE_MAX).join('').trim();
}

async function readExactly(read, position, length) {
  const piece = await read(position, length);
  if (!(piece instanceof Uint8Array) || piece.length !== length) throw new VaultError('BAD_READ');
  return piece;
}

const STORE_IDENTITY_VERSION = 2;
const SEALABLE_CARD_CURVE = 'P-384';
const isRecipientSlot = (slotKind) => slotKind === VAULT_SLOT_KIND.recipient || slotKind === VAULT_SLOT_KIND.recipientV2;
const isChunkedBody = (bodyKind) => bodyKind === VAULT_BODY_KIND.chunked || bodyKind === VAULT_BODY_KIND.chunkedV2;

function storeError(error) {
  if (error?.name !== 'ContainerError') return error;
  return new VaultError(error.code === 'NO_SUCH_FILE' ? 'NOT_AVAILABLE' : error.code, error.message);
}

const IDENTITY_PENDING_TEXT = 'This contact is still getting its new key. Try again in a moment.';
const waitsForIdentity = (contact) => isLegacyContact(contact) || needsContactIdentity(contact);
const keyOwed = (contact) => !isHandshakeComplete(contact) || contact.peerConfirmed !== true;
const isUnaskedFirstOffer = (contact, { offer, ciphertext }) => !!offer && !ciphertext && offer.replyWanted !== true
  && !contact.theirPublicKey && !contact.theirKemCiphertextHash && !contact.regeneratedFrom;

export function placeOf({ lifetime, timestampSeconds, expiresAt }) {
  if (lifetime === NO_LIFETIME) return { cls: null, slot: 0, expiresAt: 0 };
  const cls = lifetimeClass(lifetime);
  return { cls, slot: slotAt(timestampSeconds, CHAIN_SPECS[cls]), expiresAt };
}

export function imageLifetime(retention, expiring) {
  const conversation = lifetimeFor(retention);
  if (expiring === undefined) return conversation;
  if (typeof expiring !== 'boolean') throw new TypeError('expiring must be true or false');
  if (!expiring) return NO_LIFETIME;
  return conversation === NO_LIFETIME ? EXPIRING_IMAGE_FALLBACK : conversation;
}
const HANDSHAKE_WARNINGS = Object.freeze({ OLDER_VERSION: 'OLDER_APP', NEWER_VERSION: 'NEWER_APP', STALE_OFFER: 'OLD_KEY_IGNORED' });
const QUIET_HANDSHAKE_CODES = new Set(['STALE_REPLY']);
export const REPLACED_PEER_KEYS_MAX = 8;
export const REPLACED_BY = Object.freeze({ OWN_NEW_KEY: 0, ACCEPTED_CHANGE: 1, REFUSED_CHANGE: 2 });
const REPLACED_KEY_HALF_BYTES = 8;
export const REPLACED_KEY_ENTRY_BYTES = 1 + 2 * REPLACED_KEY_HALF_BYTES;
const STALE_KEY_AGAIN_AT = 3;
const KEY_NOTICE_AGAIN = Object.freeze({ STALE_KEY: 'STALE_KEY_AGAIN', REFUSED_KEY: 'REFUSED_KEY_AGAIN' });
const OLD_KEY_NOTICE = Object.freeze({
  [REPLACED_BY.ACCEPTED_CHANGE]: 'STALE_KEY', [REPLACED_BY.REFUSED_CHANGE]: 'REFUSED_KEY',
});
const PEER_KEY_ID_BYTES = 16;
export const KEY_CHANGE_WAITING_TEXT = 'A new key is waiting. Accept it or keep the old key before you compare safety numbers.';

const keyHalf = (bytes) => createHash('sha256').update(bytes).digest().subarray(0, REPLACED_KEY_HALF_BYTES);

export function offerKeyId(offer) {
  return createHash('sha256').update(rawFromPublicJwkV6(offer.publicKey)).update(offer.kemPublicKey).digest()
    .subarray(0, PEER_KEY_ID_BYTES).toString('hex');
}

function heldPeerKey(contact) {
  const key = contact.theirPublicKey;
  if (key?.kty !== 'EC' || key.crv !== 'P-384' || typeof contact.theirKemKeyHash !== 'string') return null;
  return { ec: keyHalf(rawFromPublicJwkV6(key)), kem: keyHalf(fromBase64(contact.theirKemKeyHash)) };
}

function replacedEntries(contact) {
  const packed = typeof contact.replacedPeerKeys === 'string' ? fromBase64(contact.replacedPeerKeys) : new Uint8Array(0);
  const entries = [];
  for (let at = 0; at + REPLACED_KEY_ENTRY_BYTES <= packed.length; at += REPLACED_KEY_ENTRY_BYTES) {
    entries.push({
      by: packed[at],
      ec: packed.subarray(at + 1, at + 1 + REPLACED_KEY_HALF_BYTES),
      kem: packed.subarray(at + 1 + REPLACED_KEY_HALF_BYTES, at + REPLACED_KEY_ENTRY_BYTES),
    });
  }
  return entries;
}

const offerKeyHalves = async (offer) => ({ ec: keyHalf(rawFromPublicJwkV6(offer.publicKey)), kem: keyHalf(await sha384(offer.kemPublicKey)) });

function packedReplacedEntries(entries) {
  if (entries.length === 0) return null;
  const packed = new Uint8Array(entries.length * REPLACED_KEY_ENTRY_BYTES);
  entries.forEach(({ by: reason, ec, kem }, i) => {
    const at = i * REPLACED_KEY_ENTRY_BYTES;
    packed[at] = reason;
    packed.set(ec, at + 1);
    packed.set(kem, at + 1 + REPLACED_KEY_HALF_BYTES);
  });
  return toBase64(packed);
}

const isRefused = (entry) => entry.by === REPLACED_BY.REFUSED_CHANGE;
const sameKey = (a, b) => equalBytes(a.ec, b.ec) && equalBytes(a.kem, b.kem);
const sharesKeyHalf = (a, b) => equalBytes(a.ec, b.ec) || equalBytes(a.kem, b.kem);

function withRoomForOne(entries) {
  if (entries.length < REPLACED_PEER_KEYS_MAX) return entries;
  const oldestRefused = entries.findIndex(isRefused);
  return entries.toSpliced(Math.max(oldestRefused, 0), entries.length - REPLACED_PEER_KEYS_MAX + 1);
}

function replacedPeerKeysAfter(contact, by, key = heldPeerKey(contact)) {
  const kept = replacedEntries(contact);
  return packedReplacedEntries(!key || kept.some((k) => sameKey(k, key)) ? kept : [...withRoomForOne(kept), { by, ...key }]);
}

const hasRefusedKey = (contact) => replacedEntries(contact).some(isRefused);

export async function replacedPeerKeyOf(contact, offer) {
  const kept = replacedEntries(contact);
  if (kept.length === 0) return null;
  const offered = await offerKeyHalves(offer);
  const held = heldPeerKey(contact);
  if (held && sameKey(held, offered)) return null;
  if (kept.some((k) => isRefused(k) && sameKey(k, offered))) return REPLACED_BY.REFUSED_CHANGE;
  return kept.find((k) => !isRefused(k) && sharesKeyHalf(k, offered))?.by ?? null;
}

function failureWarning(err) {
  if (err?.code === 'ROOM_RECORD_TOO_LARGE' && err.heldRouteOffer === true && typeof err.contactId === 'string') {
    return { code: 'ROUTE_OFFER_TOO_LARGE', contactId: err.contactId };
  }
  return { code: 'INTERNAL', message: err.message };
}

const sha384 = async (bytes) => new Uint8Array(createHash('sha384').update(bytes).digest());
export const CORRUPT_REPLY_LIMIT = 3;
export const CORRUPT_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const SILENT_NEW_KEY_WINDOW_MS = 24 * 60 * 60 * 1000;
export const RETENTION_CHOICES = 'Keep messages for: off, 1h, 1d, 1w or forever.';

export function lifetimeFor(retention) {
  if (!Object.hasOwn(LIFETIME_BY_RETENTION, retention)) throw new RangeError(`unknown retention ${retention}`);
  return LIFETIME_BY_RETENTION[retention];
}
export const DEFAULT_RETENTION = '1d';
export const HISTORY_SAVE_DELAY_MS = 1500;
export const EXPIRY_INTERVAL_MS = 5 * 60 * 1000;
export const DEADLINE_TEND_INTERVAL_MS = 60_000;
export const PENDING_SEED_LIMIT_SECONDS = 7 * 86_400;
export const NOT_NOW = 'NOT_NOW';
export const MAX_GROUP_RECEIPTS = 500;
export const GROUP_LINK_ADDRESS = 'simplex-one-time-links';
export const INTRODUCED_NAME_FALLBACK = 'Group member';

const GROUP_ERRORS = {
  NAME_INVALID: 'A group name is 1 to 48 characters.',
  GROUPS_FULL: 'You can be in at most 8 groups.',
  GROUP_FULL: 'A group has at most 8 members.',
  NOT_OWNER: 'Only the group owner can do that.',
  ALREADY_MEMBER: 'That contact is already in the group.',
  NO_CONTACT: 'No such contact.',
  NO_SUCH_GROUP: 'No such group.',
  GROUP_ENDED: 'That group has ended.',
  CANNOT_POST: 'You are not an active member of that group.',
  NOTHING_TO_SEND: 'Nothing to send.',
  TEXT_TOO_LONG: 'That message is too long for a group.',
  NOT_INVITED: 'There is no invitation to answer.',
  NOT_A_MEMBER: 'That person is not in the group.',
  POLICY: 'This group does not take proposals from members.',
  POLICY_INVALID: 'Invite policy is owner-contacts or member-proposals.',
  IS_OWNER: 'You own this group; invite people directly.',
};

export function groupErrorText(error) {
  return GROUP_ERRORS[error?.code] ?? error?.message ?? 'Group action failed.';
}

const memberNameOf = (name) => safeLine(String(name ?? '')).trim() || INTRODUCED_NAME_FALLBACK;

const retentionOf = (contact) => (Object.hasOwn(RETENTION_MS, contact?.retention ?? '') ? contact.retention : DEFAULT_RETENTION);

const pastEnd = (entry, now) => entry.x !== undefined && now >= entry.x;
const NON_EXPIRING_PLACE = Object.freeze({ cls: null, slot: 0, expiresAt: 0 });
const placeOfKept = (entry) => (entry.i.s === undefined ? NON_EXPIRING_PLACE : { cls: entry.i.c, slot: entry.i.s, expiresAt: entry.i.e });
const mayLeave = (entry) => entry.d === 'out' || entry.i.o === 1;

const keptImageBody = (frame) => ({
  id: frame.id, mime: frame.mime, b: frame.bytes, w: frame.w, h: frame.h, k: toBase64(frame.k),
});

function validName(name) {
  const clean = String(name ?? '').trim();
  if (!clean) throw new Error('A contact needs a name.');
  if ([...clean].length > MAX_NAME_LENGTH) throw new Error(`Names are at most ${MAX_NAME_LENGTH} characters.`);
  return clean;
}

const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

function validLink(link) {
  const clean = String(link ?? '').trim();
  if (!clean) throw new Error('A link is needed.');
  if (clean.length > MAX_LINK_LENGTH || !PRINTABLE_ASCII.test(clean)) throw new Error('That is not a link this network knows.');
  return clean;
}

function shownFields(fields) {
  return Object.fromEntries(Object.entries(fields ?? {}).map(([name, value]) => [
    name, typeof value === 'string' ? safeLine(value) : value,
  ]));
}

const differs = (contact, fields) => Object.entries(fields ?? {}).some(([name, value]) => contact[name] !== value);

const ENGINE_FIELDS = new Set(['transport', 'id']);

function driverFields(fields) {
  return Object.fromEntries(Object.entries(fields ?? {}).filter(([name]) => !ENGINE_FIELDS.has(name)));
}

export const NOT_RUNNING = 'That contact\'s network is not running.';
export const NO_SUCH_NETWORK = 'No such network.';
export const CROSS_NETWORK = 'A group stays on one network; that contact is on another.';
export const ROUTE_POLICIES = Object.freeze(['tox', 'simplex', 'auto']);
export const DEFAULT_ROUTE_POLICY = 'simplex';
export const OFFER_ANSWERS = Object.freeze(['ask', 'auto']);
export const FIRST_FALLBACKS = Object.freeze(['ask', 'silent']);
const ROUTE_HELD = 'This contact already has that route.';
const NO_CAPABILITIES = Object.freeze({});

function validRoutePolicy(policy) {
  if (!ROUTE_POLICIES.includes(policy)) throw new Error('Send over: tox, simplex or auto.');
  return policy;
}

const ANSWER_REFUSALS = Object.freeze({ type: 'WRONG_TYPE', size: 'TOO_LARGE', unsupported: 'CANNOT_RECEIVE' });

function mirrorAnswerOf(text) {
  try {
    const frame = decodeMirrorFrame(text);
    return frame.k === 'answer' ? frame : null;
  } catch {
    return null;
  }
}

function validConsent(consent) {
  if (typeof consent !== 'boolean') throw new Error('Fall-back consent is true or false.');
  return consent;
}

const SHORTEST_SEALED_WIRE_BYTES = MESSAGE_OVERHEAD_BYTES + bucketLength(PAYLOAD_HEADER_BYTES + 1);
const SMALLEST_TEXT_BYTES = COMPACT64.charBytes + 2 * Buffer.byteLength(CHUNK_MARK);

function assertTextLimit(driver) {
  const limit = driver.capabilities?.maxTextBytes;
  if (!Number.isSafeInteger(limit) || limit < SMALLEST_TEXT_BYTES) {
    throw new Error(`startEngine: driver ${driver.id} needs capabilities.maxTextBytes, a whole number of bytes of at least ${SMALLEST_TEXT_BYTES}`);
  }
}

function createLane(driver, {
  now, emit, warn, connection, keepFor, onExport, onExportRequest, divert,
}) {
  assertTextLimit(driver);
  const lane = {
    id: driver.id,
    driver,
    capabilities: driver.capabilities,
    connection: null,
    online: false,
    idle: false,
    failed: false,
    started: false,
    cut: null,
    requests: new Map(),
    reachable: new Set(),
    reassemblers: new Map(),
    imageMaxBytes: imageMaxBytes(driver),
    pieceBytes: textPieceBytes(driver.id),
    media: null,
    inbox: null,
  };
  const emitHere = (name, event) => emit(name, name === 'imageAnnounced' ? { ...event, route: lane.id } : event);
  const divertHere = (contactId, id, options) => divert(contactId, id, { ...options, laneId: lane.id });
  if (lane.imageMaxBytes !== null && lane.capabilities.media === 'file') {
    lane.media = createMediaSession({
      emit: emitHere, warn, connection: () => connection(lane), maxBytes: lane.imageMaxBytes, keep: keepFor(lane), onExport, onExportRequest, divert: divertHere,
    });
  } else if (lane.imageMaxBytes !== null) {
    lane.inbox = createImageInbox({
      now, emit: emitHere, warn, maxBytes: lane.imageMaxBytes, pieceBytes: lane.pieceBytes, keep: keepFor(lane), onExport, onExportRequest, divert: divertHere,
    });
  }
  return lane;
}

const notNow = (error) => error?.code === RING_NOT_READY;
const KEEP_LATER = Symbol('keep later');
const MAX_WAITING_IMAGES = 8;
const MAX_KEPT_OPENED = 256;
const wireDigest = (wire) => createHash('sha256').update(wire).digest('hex');
const keptBytesOf = (entries) => entries.reduce((sum, entry) => sum + entry.bytes.length, 0);
const saturating = (count) => Math.min(count, 0xffffffff);

function wipeWaiting(waiting) {
  waiting.image?.bytes?.fill(0);
  waiting.blob?.fill(0);
}

function trimKeptInbox(inbox, capacityBytes) {
  const entries = [...inbox.entries].sort((a, b) => a.arrival - b.arrival);
  let used = keptBytesOf(entries);
  let dropped = 0;
  while (used > capacityBytes && entries.length > 0) {
    used -= entries.shift().bytes.length;
    dropped += 1;
  }
  if (dropped === 0) return inbox;
  const kept = new Set(entries);
  return { ...inbox, entries: inbox.entries.filter((entry) => kept.has(entry)), dropped: saturating(inbox.dropped + dropped) };
}

class Engine extends EventEmitter {
  #session;
  #store;
  #ring;
  #deadlines;
  #deadlineEffective = null;
  #deadlineTimer = null;
  #waitingImages = [];
  #keptOpened = new Map();
  #drivers;
  #lanes;
  #notices;
  #now;
  #groupInvitePolicy;

  #retentionDefault;
  #routePolicyDefault;
  #acceptSimplexOffer;
  #firstFallback;
  #tail = Promise.resolve();
  #stopped = false;
  #cut = false;
  #stopping = false;
  #nextLocalId = 0;
  #outbox = new Map();
  #unconfirmed = new Map();
  #receiptFallbacks = new Map();
  #receipts = new Map();
  #accepted = new Map();
  #flushing = new Map();
  #flushAgain = new Set();
  #retryTimers = new Map();
  #history = [];
  #nextHistoryId = 0;
  #sentEntries = new Map();
  #historyDirty = false;

  #historyKey = null;

  #shownImages = new Map();
  #exportAsksSent = new Set();
  #exportAsksShown = new Set();
  #cellsInUse = new Set();
  #saveTimer = null;
  #expiryTimer = null;
  #groups = null;
  #outgoingGroup = null;

  #quietGroup = null;
  #groupReceipts = new Map();
  #incomingWire = null;
  #pendingPieces = new Map();
  #corruptReplies = new Map();

  #keyNotices = new Map();
  #silentNewKeys = new Map();
  #half;
  #transfers;
  #mirror;
  #deviceFiles;
  #vaultSend = null;
  #heldUntilMint = null;

  constructor({
    session, drivers, switchedOff, now, groupInvitePolicy, retentionDefault, routePolicyDefault, acceptSimplexOffer, firstFallback, acceptTransfer, notices, mintLater = false,
  }) {
    super();
    if (mintLater) this.#heldUntilMint = [];
    this.#notices = notices === true;
    this.#acceptSimplexOffer = acceptSimplexOffer;
    this.#firstFallback = firstFallback;
    this.#session = session;
    this.#half = session.half ?? 'direct';
    this.#store = session.store;
    this.#ring = session.ring ?? null;
    this.#deadlines = session.deadlines ?? null;
    this.#now = now;
    this.#groupInvitePolicy = groupInvitePolicy;
    this.#retentionDefault = retentionDefault;
    this.#routePolicyDefault = routePolicyDefault;
    this.#drivers = new Map([...drivers, ...switchedOff].map((d) => [d.id, d]));
    const emit = (name, event) => {
      if (name === 'imageProgress' && this.#vaultSendProgress(event)) return;
      if (name === 'imageData') this.#noteShownBytes(event);
      this.emit(name, event);
    };
    const warn = (warning) => this.#warn(warning);
    this.#lanes = new Map(drivers.map((driver) => [driver.id, createLane(driver, {
      now, emit, warn, connection: (lane) => lane.connection, keepFor: (lane) => this.#keepHooks(lane), onExport: (contactId, frame) => this.#onExport(contactId, frame),
      onExportRequest: (contactId, frame) => this.#onExportRequest(contactId, frame),
      divert: (contactId, id, options) => this.#deviceFiles.divert(contactId, id, options),
    })]));
    this.#deviceFiles = createDeviceFiles({
      vault: () => this.#session.vault ?? null,
      queueFrame: (contactId, text) => this.#queueMirrorFrame(contactId, text, { orDrop: true }),
      fetch: (contactId, id, laneId) => this.#fetchDeviceFile(contactId, id, laneId),
      later: (fn) => this.#handle(fn),
      emit: (event) => this.emit('deviceFiles', event),
      newId: () => Buffer.from(crypto.getRandomValues(new Uint8Array(16))).toString('hex'),
    });
    this.#mirror = createMirror({
      container: () => this.#session.container ?? null,
      queueFrame: (contactId, text, options) => this.#queueMirrorFrame(contactId, text, options),
      quarantineMax: STORE_QUARANTINE_MAX,
      dropFrames: (contactId) => this.#dropOnce(contactId),
      later: (fn) => this.#handle(fn),
      emit: (event) => this.emit('mirrorChanged', event),
      title: (text) => storeTitle(text),
      get transfers() {
        return transfers;
      },
    });
    const transfers = createStoreTransfers({
      session,
      accept: acceptTransfer ?? ((offer, contact) => this.#acceptOffer(offer, contact)),
      emit,
      later: (fn) => this.#handle(fn),
      onBytes: (event) => this.#mirror.listBytes(event),
      onMove: (event) => {
        this.#mirror.moved(event);
        this.#vaultSendMoved(event);
      },
      connectionOf: (contactId) => this.#streamRoute(contactId),
    });
    this.#transfers = transfers;
  }

  #isOwnDevice(contact) {
    return contact?.ownDevice === true && contact.verified === true && !contact.introducedBy && !contact.pendingTheirOffer && isHandshakeComplete(contact);
  }

  #acceptOffer(offer, contact) {
    if (contact?.ownDevice !== true) return null;
    if (!this.#isOwnDevice(contact)) return 'silent';
    return this.#mirror.accept(contact.id, offer);
  }

  async #queueMirrorFrame(contactId, text, { orDrop = false } = {}) {
    const contact = await this.#contactOrNull(contactId);
    if (!contact) return false;
    let localId;
    try {
      ({ localId } = await this.#queueText(contact, text, { keep: false, lifetime: NO_LIFETIME, once: true }));
    } catch {
      return false;
    }
    await this.#flush(contact);
    await this.#flushing.get(contact.id);
    const queue = this.#outbox.get(contact.id);
    const at = queue?.findIndex((m) => m.localId === localId) ?? -1;
    if (at < 0) return true;
    if (orDrop) {
      queue.splice(at, 1);
      if (queue.length === 0) this.#outbox.delete(contact.id);
    }
    return false;
  }

  async #fetchDeviceFile(contactId, id, laneId) {
    const media = this.#lanes.get(laneId)?.media;
    if (!media) return false;
    let frame;
    try {
      frame = media.fetchFrame(contactId, id);
    } catch {
      return false;
    }
    if (!(await this.#queueMirrorFrame(contactId, frame, { orDrop: true }))) return false;
    media.requested(contactId, id);
    return true;
  }

  #dropOnce(contactId) {
    const queue = this.#outbox.get(contactId);
    if (!queue) return;
    const stays = queue.filter((m) => !m.once);
    if (stays.length === queue.length) return;
    queue.splice(0, queue.length, ...stays);
    if (queue.length === 0) this.#outbox.delete(contactId);
  }

  async #streamRoute(contactId) {
    const contact = await this.#contact(contactId);
    const lane = this.#liveLaneOf(contact);
    if (!this.#reachableOn(lane, contact)) throw new VaultError('NOT_AVAILABLE', 'That contact is not reachable.');
    return {
      laneId: lane.id, connection: lane.connection, ref: lane.driver.refOf(contact), capabilities: lane.capabilities,
    };
  }

  #ringKeys() {
    return this.#ring ? this.#ring.get() : null;
  }

  #deadlineKeys = (cls, slot) => this.#deadlines.ask(cls, slot);

  #chainOption() {
    return this.#deadlines ? { keys: this.#deadlineKeys } : { ring: this.#ringKeys() };
  }

  #allLanes() {
    return [...this.#lanes.values()];
  }

  #runningLanes() {
    return this.#allLanes().filter((lane) => !lane.failed && lane.connection);
  }

  #transportOf(contact) {
    if (typeof contact?.transport === 'string') return contact.transport;
    const known = [...this.#drivers.values()];
    if (known.length === 1) return known[0].id;
    const owner = known.find((d) => d.refOf(contact) !== null || d.pendingOf(contact) !== null);
    return (owner ?? known[0]).id;
  }

  #halfOf(record) {
    return typeof record?.half === 'string' ? record.half : 'direct';
  }

  #inHalf(record) {
    return this.#halfOf(record) === this.#half;
  }

  #driverOf(contact) {
    return this.#drivers.get(this.#transportOf(contact)) ?? null;
  }

  #capsOf(contact) {
    return this.#driverOf(contact)?.capabilities ?? NO_CAPABILITIES;
  }

  #laneOf(contact) {
    return this.#lanes.get(this.#transportOf(contact)) ?? null;
  }

  #liveLaneOf(contact) {
    const lane = this.#laneOf(contact);
    if (!lane || lane.failed || !lane.connection) throw new Error(NOT_RUNNING);
    return lane;
  }

  #onLane(lane, contact) {
    return this.#transportOf(contact) === lane.id;
  }

  #routesOf(contact) {
    const primary = this.#transportOf(contact);
    const extra = Array.isArray(contact?.routes)
      ? contact.routes.filter((id) => typeof id === 'string' && id !== primary && this.#drivers.has(id))
      : [];
    return [primary, ...new Set(extra)];
  }

  #carries(lane, contact) {
    return this.#routesOf(contact).includes(lane.id);
  }

  #routePolicyOf(contact) {
    return ROUTE_POLICIES.includes(contact?.routePolicy) ? contact.routePolicy : this.#routePolicyDefault;
  }

  #fallbackPending(contact) {
    return this.#firstFallback === 'ask' && this.#routePolicyOf(contact) === 'auto' && contact?.fallbackConsent !== true
      && this.#routesOf(contact).length > 1;
  }

  #reachableOn(lane, contact) {
    if (!lane || lane.failed) return false;
    const ref = lane.driver.refOf(contact);
    return ref !== null && lane.reachable.has(ref);
  }

  #sendLane(contact) {
    const primary = this.#laneOf(contact);
    const linked = this.#routesOf(contact)
      .map((id) => this.#lanes.get(id))
      .filter((lane) => lane && !lane.failed && lane.connection && lane.driver.refOf(contact) !== null);
    if (linked.length < 2) return linked[0] ?? primary;
    const policy = this.#routePolicyOf(contact);
    if (policy !== 'auto') return linked.find((lane) => lane.id === policy) ?? primary;
    if (this.#fallbackPending(contact)) return linked.find((lane) => lane.capabilities.storeAndForward) ?? primary;
    return linked.find((lane) => lane.capabilities.presence && this.#reachableOn(lane, contact))
      ?? linked.find((lane) => lane.capabilities.storeAndForward)
      ?? primary;
  }

  #newRouteLane(contact, transport) {
    if (typeof transport !== 'string' || !ROUTE_TRANSPORTS.includes(transport)) throw new Error(NO_SUCH_NETWORK);
    const lane = this.#lanes.get(transport);
    if (!lane) throw new Error(NO_SUCH_NETWORK);
    if (lane.failed || !lane.connection) throw new Error(NOT_RUNNING);
    if (this.#carries(lane, contact) || lane.driver.refOf(contact) !== null || lane.driver.pendingOf(contact) !== null) {
      throw new Error(ROUTE_HELD);
    }
    if (!lane.capabilities.invite && !lane.capabilities.addById) throw new Error('That route cannot be offered.');
    return lane;
  }

  #routeByAddress(lane) {
    return !!lane && !lane.capabilities.invite && !!lane.capabilities.addById;
  }

  #parsedAddress(lane, address) {
    try {
      return lane.connection.parseAddress(address);
    } catch {
      return null;
    }
  }

  #pickLane(transport, need = null) {
    if (transport !== undefined && transport !== null) {
      const lane = typeof transport === 'string' ? this.#lanes.get(transport) : undefined;
      if (!lane) throw new Error(NO_SUCH_NETWORK);
      if (lane.failed || !lane.connection) throw new Error(NOT_RUNNING);
      return lane;
    }
    const running = this.#runningLanes();
    if (running.length === 0) throw new Error(NOT_RUNNING);
    return (need && running.find((lane) => lane.capabilities[need])) || running[0];
  }

  #someLane(capability) {
    return this.#allLanes().some((lane) => lane.capabilities[capability]);
  }

  #keptPatch(contact, patch) {
    return {
      ...patch,
      ...(contact.transport === undefined ? { transport: this.#transportOf(contact) } : {}),
      ...(contact.half === undefined ? { half: this.#halfOf(contact) } : {}),
    };
  }

  #updateContact(contact, patch) {
    return this.#store.updateContact(contact.id, this.#keptPatch(contact, patch));
  }

  #run(fn) {
    const result = this.#tail.then(() => {
      if (this.#stopped) throw new Error('engine is stopped');
      return fn();
    });
    this.#tail = result.catch(() => {});
    return result;
  }

  #handle(fn) {
    if (this.#heldUntilMint) {
      this.#heldUntilMint.push(fn);
      return;
    }
    this.#runWarned(fn);
  }

  #runWarned(fn) {
    return this.#run(fn).catch((err) => {
      const warning = failureWarning(err);
      if (this.#stopped || (this.#cut && warning.code === 'INTERNAL')) return;
      this.#warn(warning);
    });
  }

  #warn(warning) {
    this.emit('warning', warning);
  }

  async idle() {
    for (;;) {
      const tail = this.#tail;
      await tail;
      const flushing = [...this.#flushing.values()];
      if (flushing.length === 0 && tail === this.#tail) return;
      await Promise.allSettled(flushing);
    }
  }

  async #contacts() {
    return (await this.#store.getContacts()).filter((c) => this.#inHalf(c));
  }

  async #contactOrNull(id) {
    const contact = await this.#store.getContact(id);
    return contact && this.#inHalf(contact) ? contact : null;
  }

  async #contact(id) {
    const contact = await this.#contactOrNull(id);
    if (!contact) throw new Error('No such contact.');
    if (this.#heldUntilMint && waitsForIdentity(contact)) throw Object.assign(new Error(IDENTITY_PENDING_TEXT), { code: 'IDENTITY_PENDING' });
    return contact;
  }

  async #laneContacts(lane) {
    return (await this.#contacts()).filter((c) => this.#carries(lane, c));
  }

  async #contactByRef(lane, ref) {
    if (ref === null || ref === undefined) return null;
    return (await this.#laneContacts(lane)).find((c) => lane.driver.refOf(c) === ref) ?? null;
  }

  #isReachable(contact) {
    return this.#reachableOn(this.#laneOf(contact), contact);
  }

  #onlineOnSecondRoute(contact) {
    return this.#allLanes().some((lane) => lane.capabilities.presence && !this.#onLane(lane, contact)
      && this.#carries(lane, contact) && this.#reachableOn(lane, contact));
  }

  #view(contact) {
    const driver = this.#driverOf(contact);
    const links = this.#capsOf(contact).presence
      ? { online: this.#isReachable(contact) }
      : { connected: (driver?.refOf(contact) ?? null) !== null, ready: this.#isReachable(contact) };
    return {
      id: contact.id,
      name: contact.name,
      pseudonym: contact.pseudonym,
      ...shownFields(driver?.contactView(contact) ?? {}),
      ...links,
      ...(this.#onlineOnSecondRoute(contact) ? { onlineOnSecondRoute: true } : {}),
      transport: safeLine(this.#transportOf(contact)),
      routes: this.#routesOf(contact).filter((id) => id === this.#transportOf(contact) || this.#lanes.get(id)?.driver.refOf(contact) !== null).map((id) => safeLine(id)),
      routePolicy: this.#routePolicyOf(contact),
      fallbackConsent: contact.fallbackConsent === true,
      fallbackPending: this.#fallbackPending(contact),
      routeOffer: contact.pendingRouteOffer ? { transport: safeLine(contact.pendingRouteOffer.transport) } : null,
      outgoingRouteOffer: contact.outgoingRouteOffer ? { transport: safeLine(contact.outgoingRouteOffer.transport) } : null,
      queued: this.#outbox.get(contact.id)?.length ?? 0,
      handshake: isHandshakeComplete(contact) ? 'complete' : 'pending',
      verified: !!contact.verified,
      ownDevice: contact.ownDevice === true,
      keyChangePending: !!contact.pendingTheirOffer,
      keyChangeId: this.#pendingChangeId(contact),
      keyRefused: hasRefusedKey(contact),
      keysKeepChanging: contact.keysKeepChanging === true,
      stranded: this.#stranded(contact),
      strandedRing: this.#stranded(contact) && this.#ringAhead(),
      retention: retentionOf(contact),
      introduced: !!contact.introducedBy,
      createdAt: contact.createdAt,
    };
  }

  #ringAhead() {
    const seen = this.#deadlines ? this.#deadlineEffective : this.#ringKeys()?.seen;
    return Number.isFinite(seen) && seen > Math.floor(this.#now() / 1000) + CHAIN_SPECS.h.slotSeconds;
  }

  #stranded(contact) {
    const nowSeconds = Math.floor(this.#now() / 1000);
    return chainsStranded(contact.fsSend, nowSeconds) || chainsStranded(contact.fsReceive, nowSeconds);
  }

  #requireCapability(capabilities, name, message) {
    if (!capabilities[name]) throw new Error(message);
  }

  async #requireRoom() {
    if (!(await this.#store.hasRoomForContact())) {
      throw Object.assign(new Error(contactsFullText(MAX_CONTACTS)), { code: 'CONTACTS_FULL' });
    }
  }

  async start() {
    await this.#run(async () => {
      await this.#session.makeIdentities?.();
      if (!this.#heldUntilMint) await this.#mintIdentities();
      await this.#loadHistory();
      await this.#startGroups();
    });
    const failures = [];
    for (const lane of this.#allLanes()) {
      if (this.#stopping) break;
      try {
        await this.#run(() => this.#startLane(lane));
      } catch (err) {
        if (err?.code === 'closeFailed') {
          lane.closeFailed = true;
          err.network ??= lane.id;
        }
        if (this.#stopping && err?.fatal !== true) break;
        if (this.#lanes.size === 1 || err?.fatal === true) throw err;
        failures.push(err);
        await this.#run(() => this.#laneFailed(lane, { warn: false })).catch((failure) => {
          if (failure?.fatal === true) throw failure;
        });
      }
    }
    if (failures.length === this.#lanes.size) throw failures[0];
    if (this.#deadlines) this.#handle(() => this.#tendDeadlines());
  }

  mintUpgraded() {
    if (!this.#heldUntilMint) return Promise.resolve();
    const minted = this.#run(() => this.#mintIdentities()).catch(() => {
      if (!this.#stopped) this.#warn({ code: 'MINT_FAILED' });
    });
    this.#releaseHeld();
    return minted;
  }

  #releaseHeld() {
    const held = this.#heldUntilMint ?? [];
    this.#heldUntilMint = null;
    for (const fn of held) this.#runWarned(fn);
  }

  async #mintIdentities() {
    const updates = [];
    for (const contact of await this.#contacts()) {
      const upgraded = isLegacyContact(contact) ? await upgradeLegacyContact(contact) : contact;
      if (!needsContactIdentity(upgraded)) continue;
      const dropped = Object.fromEntries(Object.keys(contact).filter((field) => !(field in upgraded)).map((field) => [field, undefined]));
      const { id, ...fields } = upgraded;
      updates.push({ id, patch: this.#keptPatch(contact, { ...dropped, ...fields, ...(await mintContactIdentity(upgraded)), pendingTheirOffer: null, ownDevice: undefined, ownKind: undefined }) });
    }
    if (updates.length === 0) return;
    for (const minted of await this.#store.updateContacts(updates)) {
      if (!minted || !this.#isReachable(minted)) continue;
      if (keyOwed(minted)) await this.#sendKey(minted);
      await this.#flush(minted);
    }
  }

  #onLaneEvent(lane, fn) {
    return (event) => this.#handle(() => (lane.failed ? undefined : fn(event)));
  }

  async #startLane(lane) {
    const database = this.#session.databaseOf?.(lane.id);
    const connection = lane.driver.open({
      identity: this.#session.identity(lane.id),
      fresh: this.#session.fresh(lane.id),
      dataDir: this.#session.dataDir,
      slotId: this.#session.slotId,
      half: this.#half,
      notices: this.#notices,
      ...(database ? { database } : {}),
    });
    lane.connection = connection;
    connection.on('online', ({ online, idle }) => {
      if (lane.failed) return;
      lane.online = !!online;
      lane.idle = idle === true && !lane.online;
      this.emit('online', { online: this.online });
    });
    connection.on('error', () => this.#handle(() => this.#laneFailed(lane, { warn: true })));
    connection.on('request', this.#onLaneEvent(lane, (event) => this.#onRequest(lane, event)));
    connection.on('linked', this.#onLaneEvent(lane, (event) => this.#onLinked(lane, event)));
    connection.on('reachable', this.#onLaneEvent(lane, (event) => this.#onReachable(lane, event)));
    connection.on('handshake', this.#onLaneEvent(lane, (event) => this.#onHandshake(lane, event)));
    connection.on('text', this.#onLaneEvent(lane, (event) => this.#onTextThenAck(lane, event)));
    connection.on('receipt', this.#onLaneEvent(lane, (event) => this.#onReceipt(lane, event)));
    if (lane.media || lane.capabilities.fileStream) {
      for (const kind of ['fileOffer', 'fileChunk', 'fileDone', 'fileCancel']) {
        connection.on(kind, this.#onLaneEvent(lane, (event) => this.#onFile(lane, kind, event)));
      }
    }
    try {
      await connection.start();
    } finally {
      await this.#session.databaseStarted?.();
    }
    lane.started = true;
    if (this.#stopping) {
      this.#cutLane(lane);
      return;
    }
    const contacts = await this.#laneContacts(lane);
    const peers = contacts.map((c) => ({ ref: lane.driver.refOf(c), pending: lane.driver.pendingOf(c) }));
    const { ready = [] } = (await connection.reconcile(peers)) ?? {};
    for (const ref of ready) lane.reachable.add(ref);
    await this.#restoreAnnounced(lane);
    for (const contact of contacts) {
      if (!this.#reachableOn(lane, contact)) continue;
      if (this.#onLane(lane, contact) && keyOwed(contact)) await this.#sendKey(contact);
      await this.#flush(contact);
    }
    if (this.#introducesByAddress(lane)) await this.#reintroduceUnboundMembers(lane);
  }

  async #laneFailed(lane, { warn }) {
    if (lane.failed || this.#stopping) return;
    lane.failed = true;
    lane.online = false;
    lane.idle = false;
    const wasReachable = new Set(lane.reachable);
    lane.reachable.clear();
    lane.reassemblers.clear();
    lane.requests.clear();
    await this.#transfers.unreachable(lane.id);
    const stopError = await Promise.resolve().then(() => lane.connection?.stop()).then(() => null, (err) => err);
    if (!warn) {
      if (stopError?.fatal === true) throw stopError;
      return;
    }
    this.#warn({ code: 'DRIVER_FAILED' });
    this.emit('online', { online: this.online });
    for (const contact of await this.#laneContacts(lane)) {
      if (!wasReachable.has(lane.driver.refOf(contact))) continue;
      this.#dropOnce(contact.id);
      this.#cutVaultSend(contact.id, 'SEND_CUT');
      this.#deviceFiles.unreachable(contact.id);
      await this.#mirror.unreachable(contact.id);
      this.#requeueUnconfirmed(contact.id, lane.id);
      if (!this.#onLane(lane, contact)) {
        if (lane.capabilities.presence) this.emit('routePresence', { contactId: contact.id });
        await this.#flush(contact);
      } else if (lane.capabilities.presence) this.emit('presence', { contactId: contact.id, online: false });
    }
  }

  transports() {
    return this.#allLanes().map((lane) => ({
      id: lane.id, capabilities: lane.capabilities, online: lane.online && !lane.failed, idle: lane.idle, running: !lane.failed,
    }));
  }

  startingNetworks() {
    return this.#allLanes().filter((lane) => lane.connection && !lane.started && !lane.failed).map((lane) => lane.id);
  }

  takeNoticeWatchers(onActivity) {
    return this.#runningLanes()
      .filter((lane) => !lane.cut && typeof lane.connection?.takeNoticeWatcher === 'function')
      .map((lane) => lane.connection.takeNoticeWatcher(onActivity));
  }

  // not queued: a dead tor's port must not be dialled while queued work or the save runs (docs/DESIGN.md, "When tor runs (host)")
  cutConnections() {
    this.#stopping = true;
    this.#cut = true;
    for (const lane of this.#allLanes()) this.#cutLane(lane);
    return Promise.allSettled(this.#allLanes().map((lane) => lane.cut?.closing)).then(() => {});
  }

  // a lane still in start() is cut when it returns: a stop() during it can leave the network running (docs/DESIGN.md, "When tor runs (host)")
  #cutLane(lane) {
    if (lane.failed || lane.cut || !lane.started) return;
    let snapshot;
    try {
      const taken = lane.connection.snapshot();
      snapshot = () => taken;
    } catch (err) {
      snapshot = () => { throw err; };
    }
    this.#closeLane(lane, snapshot);
  }

  #closeLane(lane, snapshot = null) {
    if (!lane.cut) {
      lane.cut = { snapshot, closing: null };
      lane.cut.closing = (async () => lane.connection?.stop())();
      lane.cut.closing.catch(() => {});
    }
    return lane.cut.closing;
  }

  stop() {
    this.#stopping = true;
    this.#releaseHeld();
    return this.#run(() => this.#shutDown());
  }

  async #shutDown() {
    clearInterval(this.#expiryTimer);
    clearInterval(this.#deadlineTimer);
    this.#wipeWaitingImages(() => true);
    try {
      try {
        this.#mirror.stop();
        if (this.#vaultSend) this.#endVaultSend(this.#vaultSend, { error: mirrorError('SEND_CUT') });
        await this.#transfers.stop();
        if (this.#historyDirty || this.#saveTimer) await this.#saveHistory();
      } finally {
        await this.#eachLane(async (lane) => {
          if (lane.failed) return;
          const snapshot = (lane.cut ? lane.cut.snapshot?.() : lane.connection?.snapshot()) ?? null;
          if (snapshot !== null) await this.#session.saveIdentity(lane.id, snapshot);
        });
      }
    } finally {
      this.#stopped = true;
      clearTimeout(this.#saveTimer);
      this.#saveTimer = null;
      this.#history = [];
      this.#sentEntries.clear();
      this.#forgetShownImages();
      this.#deviceFiles.stop();
      this.#exportAsksSent.clear();
      this.#exportAsksShown.clear();
      try {
        await this.#eachLane(async (lane) => {
          if (lane.failed) return;
          try {
            await this.#closeLane(lane);
          } catch (err) {
            if (err?.code === 'closeFailed') err.network ??= lane.id;
            throw err;
          }
        });
      } finally {
        for (const lane of this.#allLanes()) {
          lane.requests.clear();
          lane.reachable.clear();
          lane.reassemblers.clear();
          lane.media?.clear();
          lane.inbox?.clear();
        }
        for (const { timer } of this.#retryTimers.values()) clearTimeout(timer);
        this.#retryTimers.clear();
        this.#outbox.clear();
        this.#unconfirmed.clear();
        for (const timer of this.#receiptFallbacks.values()) clearTimeout(timer);
        this.#receiptFallbacks.clear();
        this.#receipts.clear();
        this.#accepted.clear();
        this.#flushAgain.clear();
        this.#groupReceipts.clear();
        this.#pendingPieces.clear();
        this.#groups?.removeAllListeners();
        this.removeAllListeners();
      }
    }
  }

  async #eachLane(fn) {
    let failure = null;
    for (const lane of this.#allLanes()) {
      try {
        await fn(lane);
      } catch (err) {
        if (failure === null || (err?.fatal === true && failure?.fatal !== true)) failure = err;
      }
    }
    if (failure) throw failure;
  }

  closeFailedLanes() {
    return this.#allLanes().filter((lane) => lane.closeFailed === true).map((lane) => lane.id);
  }

  get nothingToConnect() {
    const running = this.#allLanes().filter((lane) => !lane.failed);
    return running.length > 0 && running.every((lane) => lane.idle);
  }

  get online() {
    return this.#allLanes().some((lane) => lane.online && !lane.failed);
  }

  myAddress(transport) {
    return this.#run(() => this.#pickLane(transport, 'address').connection.address());
  }

  myToxId(transport) {
    return this.#run(() => this.#ownIdLane(transport).connection.address());
  }

  #ownIdLane(transport) {
    if (transport !== undefined && transport !== null) return this.#pickLane(transport);
    const lane = this.#runningLanes().find((running) => running.capabilities.addById);
    if (!lane) throw new Error(NOT_RUNNING);
    return lane;
  }

  contacts() {
    return this.#run(async () => (await this.#contacts()).map((c) => this.#view(c)));
  }

  pendingRequests() {
    return this.#allLanes().flatMap((lane) => [...lane.requests.values()].map(({ view, receivedAt }) => ({
      ...view, receivedAt, transport: lane.id,
    })));
  }

  #pendingPayload(contact) {
    const stored = contact.pendingTheirOffer;
    return this.#capsOf(contact).handshake === 'records' && !stored.startsWith('{') ? fromBase64(stored) : stored;
  }

  #storedPending(contact, payload) {
    return this.#capsOf(contact).handshake === 'records' ? toBase64(payload) : payload;
  }

  #pendingChangeId(contact) {
    if (!contact.pendingTheirOffer) return null;
    try {
      const { offer } = decodeHandshakePayload(this.#pendingPayload(contact));
      return offer ? offerKeyId(offer) : null;
    } catch {
      return null;
    }
  }

  safetyNumber(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      if (contact.pendingTheirOffer) throw new Error(KEY_CHANGE_WAITING_TEXT);
      if (!isHandshakeComplete(contact)) throw new Error('The handshake with this contact is not complete yet.');
      return { ...await contactSafetyNumber(contact), pending: false };
    });
  }

  async #newContact(lane, name, fields) {
    const record = await createContactRecord(name, this.#now());
    return {
      ...record, verified: false, pendingTheirOffer: null, retention: this.#retentionDefault, ...driverFields(fields), transport: lane.id, half: this.#half,
    };
  }

  async #keep(lane, contact, ref) {
    try {
      await this.#store.addContact(contact);
    } catch (err) {
      if (ref !== null && ref !== undefined) await lane.connection.remove(ref).catch(() => {});
      throw err;
    }
    return contact;
  }

  addFriend(address, name, transport) {
    return this.#run(async () => this.#view(await this.#addFriend(this.#pickLane(transport, 'addById'), address, name)));
  }

  async #addFriend(lane, address, name, extra = {}) {
    this.#requireCapability(lane.capabilities, 'addById', 'This network cannot add a contact by address.');
    const clean = validName(name);
    const { ref, address: cleanAddress } = lane.connection.parseAddress(address);
    if (await this.#contactByRef(lane, ref)) throw new Error('You already have a contact with that address.');
    await this.#requireRoom();
    const accepting = lane.requests.has(ref);
    const added = await lane.connection.addById(cleanAddress, { accepting });
    if (accepting) lane.requests.delete(ref);
    return this.#keep(lane, await this.#newContact(lane, clean, { ...added.fields, ...extra }), added.ref);
  }

  createInvitation(name, transport) {
    return this.#run(async () => {
      const lane = this.#pickLane(transport, 'invite');
      this.#requireCapability(lane.capabilities, 'invite', 'This network has no invitation links.');
      const clean = validName(name);
      await this.#requireRoom();
      const { link, fields } = await lane.connection.createInvitation();
      const contact = await this.#keep(lane, await this.#newContact(lane, clean, fields), null);
      return { contact: this.#view(contact), link };
    });
  }

  addContact(link, name, transport) {
    return this.#run(async () => {
      const lane = this.#pickLane(transport, 'invite');
      this.#requireCapability(lane.capabilities, 'invite', 'This network has no invitation links.');
      const clean = validName(name);
      await this.#requireRoom();
      const { fields } = await lane.connection.connect(validLink(link));
      const contact = await this.#keep(lane, await this.#newContact(lane, clean, fields), null);
      return this.#view(contact);
    });
  }

  #pendingRequest(input, transport) {
    const lanes = transport === undefined || transport === null ? this.#runningLanes() : [this.#pickLane(transport)];
    for (const lane of lanes) {
      let request;
      try {
        request = lane.connection.normalizeRequest(input);
      } catch {
        continue;
      }
      if (lane.requests.has(request)) return { lane, request };
    }
    throw new Error('No such pending request.');
  }

  acceptRequest(input, name, transport) {
    return this.#run(async () => {
      const clean = validName(name);
      const { lane, request } = this.#pendingRequest(input, transport);
      await this.#requireRoom();
      const { ref, fields } = await lane.connection.acceptRequest(request);
      lane.requests.delete(request);
      const contact = await this.#keep(lane, await this.#newContact(lane, clean, fields), ref);
      return this.#view(contact);
    });
  }

  declineRequest(input, transport) {
    return this.#run(async () => {
      const { lane, request } = this.#pendingRequest(input, transport);
      await lane.connection.declineRequest(request);
      lane.requests.delete(request);
    });
  }

  removeContact(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      this.#corruptReplies.delete(contactId);
      this.#keyNotices.delete(contactId);
      this.#silentNewKeys.delete(contactId);
      if (contact.ownDevice === true) await this.#unmark(contact);
      for (const id of this.#routesOf(contact)) {
        const lane = this.#lanes.get(id);
        const ref = lane ? lane.driver.refOf(contact) : null;
        if (ref === null) continue;
        if (!lane.failed) await Promise.resolve().then(() => lane.connection?.remove(ref)).catch(() => {});
        lane.reachable.delete(ref);
        lane.reassemblers.delete(ref);
      }
      this.#forgetDelivery(contact.id);
      this.#dropPendingPieces(contact.id, { emit: false });
      this.#dropMedia(contact.id);
      await this.#groups.forgetContact(contact.id);
      await this.#store.deleteContact(contact.id);
      await this.#purgeKept(contact.id);
      this.#forgetShownOf(contact.id);
      if (this.#forget((m) => m.c === contact.id)) await this.#saveHistory();
    });
  }

  async #loadHistory() {
    this.#historyKey = await this.#store.getHistoryKey();
    const loaded = [];
    for (const { o, t, ...m } of this.#session.history.messages) {
      this.#nextHistoryId += 1;
      const target = m.r ? undefined : t ?? (typeof m.w === 'string' && !m.g ? await reactionTarget(m.w) : undefined);
      loaded.push({
        ...m, ...(o ? { route: o } : {}), ...(target ? { target } : {}), id: this.#nextHistoryId,
      });
    }
    const targets = new Set(loaded.map((m) => m.target).filter(Boolean));
    this.#history = loaded.filter((m) => !m.r || targets.has(m.r.target));
    for (const m of this.#history) if (m.i?.cell !== undefined) this.#cellsInUse.add(m.i.cell);
    if (this.#history.length !== loaded.length) this.#historyDirty = true;
    if (await this.#expire()) this.#historyDirty = true;
    this.#expiryTimer = setInterval(() => this.#handle(async () => {
      await this.#ring?.tend(this.#now());
      await this.#store.advanceStoredChains(this.#now(), this.#chainOption());
      if ((await this.#expire()) || this.#historyDirty) await this.#saveHistory();
    }), EXPIRY_INTERVAL_MS);
    this.#expiryTimer.unref?.();
    if (this.#deadlines) {
      this.#deadlineTimer = setInterval(() => this.#handle(() => this.#tendDeadlines()), DEADLINE_TEND_INTERVAL_MS);
      this.#deadlineTimer.unref?.();
    }
  }

  tendDeadlines() {
    return this.#run(() => this.#tendDeadlines());
  }

  async #tendDeadlines() {
    if (!this.#deadlines) return;
    await this.#deadlines.tend({ headExists: true });
    this.#deadlineEffective = await this.#deadlines.effective();
    this.#session.convertCarried?.();
    await this.#store.advanceStoredChains(this.#now(), this.#chainOption());
    await this.#seedPending();
    await this.#retryInbox();
    await this.#retryWaitingImages();
  }

  async #seedPending() {
    const nowSeconds = this.#deadlineEffective ?? Math.floor(this.#now() / 1000);
    for (const contact of (await this.#contacts()).filter((c) => isPendingSeed(c) && !isCarriedContact(c))) {
      let result;
      try {
        result = await seedPendingContact(contact, { keys: this.#deadlineKeys, nowSeconds, limitSeconds: PENDING_SEED_LIMIT_SECONDS });
      } catch (error) {
        if (notNow(error)) continue;
        throw error;
      }
      if (result.outcome === PENDING_SEED_OVERDUE) {
        const updated = await this.#updateContact(contact, {
          ...result.patch, verified: false, pendingTheirOffer: null, replacedPeerKeys: replacedPeerKeysAfter(contact, REPLACED_BY.OWN_NEW_KEY),
          peerConfirmed: false, keyChangeAccepted: false, keysKeepChanging: false,
        });
        this.#dropSealedUnderOldKeys(contact.id);
        await this.#purgeKept(contact.id);
        await this.#sendKey(updated);
        continue;
      }
      const updated = await this.#updateContact(contact, { ...result.patch, keyChangeAccepted: false, keysKeepChanging: false });
      if (isHandshakeComplete(updated)) this.emit('handshake', { contactId: contact.id });
      await this.#flush(updated);
    }
  }

  #keptOpenedHas(contactId, wire) {
    return this.#keptOpened.get(contactId)?.has(wireDigest(wire)) ?? false;
  }

  #noteKeptOpened(contactId, wire) {
    if (!this.#deadlines) return;
    const seen = this.#keptOpened.get(contactId) ?? new Set();
    seen.add(wireDigest(wire));
    if (seen.size > MAX_KEPT_OPENED) seen.delete(seen.values().next().value);
    this.#keptOpened.set(contactId, seen);
  }

  #warnKeptLost(before, after, opened = []) {
    const remaining = new Set([...after, ...opened]);
    const contacts = new Set(before.filter((entry) => !remaining.has(entry)).map((entry) => entry.contact));
    for (const contactId of contacts) this.#warn({ code: 'KEPT_LOST', contactId });
  }

  async #keepForLater(contact, wire, now) {
    const kept = this.#session.inbox;
    if (!kept || wire.length <= MESSAGE_OVERHEAD_BYTES) return false;
    const before = kept.get();
    if (this.#keptOpenedHas(contact.id, wire)) return true;
    if (before.entries.some((entry) => entry.contact === contact.id && equalBytes(entry.bytes, wire))) return true;
    const count = Math.max(1, (await this.#store.getContacts()).length);
    const entry = { contact: contact.id, arrival: Math.floor(now / 1000), bytes: wire };
    const next = trimKeptInbox(inboxAdd(before, entry, { contactCount: count, capacityBytes: kept.capacityBytes }), kept.capacityBytes);
    await kept.save(next);
    const earlier = new Set(before.entries);
    const added = next.entries.some((other) => !earlier.has(other));
    this.#warnKeptLost(added ? before.entries : [...before.entries, entry], next.entries);
    return true;
  }

  async #purgeKept(contactId) {
    this.#keptOpened.delete(contactId);
    this.#wipeWaitingImages((waiting) => waiting.contactId === contactId);
    const kept = this.#session.inbox;
    if (!kept) return;
    const before = kept.get();
    const entries = before.entries.filter((entry) => entry.contact !== contactId);
    if (entries.length !== before.entries.length) await kept.save({ ...before, entries });
  }

  async #tryKept(entry, order, { room, half, checks, nowSeconds }) {
    if (!room.has(entry.contact)) return { status: INBOX_LOST };
    const contact = half.get(entry.contact);
    if (!contact || !this.#laneOf(contact)) return { status: INBOX_KEEP };
    let result;
    try {
      result = await openKeptMessageWire({
        contact,
        wire: entry.bytes,
        order,
        now: entry.arrival * 1000,
        keys: this.#deadlineKeys,
        replay: async (cacheKey, windowSeconds) => {
          checks.set(entry, { cacheKey, windowSeconds });
          return false;
        },
      });
    } catch (error) {
      return notNow(error) ? { status: INBOX_KEEP } : { status: INBOX_LOST };
    }
    const lapsed = () => order.some(({ class: cls, slot }) => openedTooLate(cls, slot, nowSeconds));
    if (result?.status === INBOX_LOST && !result.expired && lapsed()) return { status: INBOX_LOST, expired: true };
    const expiresAt = result?.message?.expiresAt;
    if (result?.status === INBOX_OPENED && expiresAt && nowSeconds > expiresAt) return { status: INBOX_LOST, expired: true };
    return result;
  }

  async #retryInbox() {
    const kept = this.#session.inbox;
    if (!kept) return;
    const stored = kept.get();
    if (stored.entries.length === 0) return;
    const before = { ...stored, entries: stored.entries.filter((entry) => !this.#keptOpenedHas(entry.contact, entry.bytes)) };
    const all = await this.#store.getContacts();
    const room = new Set(all.map((c) => c.id));
    const half = new Map(all.filter((c) => this.#inHalf(c)).map((c) => [c.id, c]));
    const checks = new Map();
    const nowSeconds = Math.floor(this.#now() / 1000);
    const { inbox: retried, opened } = await inboxRetry(before, nowSeconds, (entry, order) => this.#tryKept(entry, order, {
      room, half, checks, nowSeconds,
    }));
    const inbox = { ...retried, expired: saturating(retried.expired), lost: saturating(retried.lost) };
    const changed = inbox.entries.length !== stored.entries.length || ['dropped', 'expired', 'lost'].some((k) => inbox[k] !== stored[k]);
    if (changed) await kept.save(inbox);
    this.#warnKeptLost(before.entries, inbox.entries, opened.map(({ entry }) => entry));
    for (const { entry, result } of opened) {
      const contact = half.get(entry.contact);
      const lane = this.#laneOf(contact);
      this.#noteKeptOpened(contact.id, entry.bytes);
      await this.#receiveDecoded(lane, contact, lane.driver.refOf(contact), entry.bytes, result.message, checks.get(entry) ?? null, entry.arrival * 1000);
    }
  }

  #expiryOf(contact, at, messageExpiresAt) {
    return Math.min(at + RETENTION_MS[retentionOf(contact)], messageExpiresAt ?? Infinity);
  }

  async #sealedCopy(contact, {
    wire, text, warnings = [], target, at, x, timestampSeconds, lifetime,
  }) {
    const outlivesKey = x === Infinity || x > keyLifeEnd(timestampSeconds, lifetime) * 1000;
    if (!outlivesKey || !this.#historyKey || retentionOf(contact) === 'off') return { w: wire, x };
    const k = await sealHistoryEntry(this.#historyKey, JSON.stringify({ text, ...(warnings.length > 0 ? { warnings } : {}) }));
    return { k, ...(target ? { target } : {}), ...(Number.isFinite(x) ? { x } : {}) };
  }

  #record(contact, entry) {
    if (retentionOf(contact) === 'off') return null;
    this.#nextHistoryId += 1;
    const kept = { ...entry, c: contact.id, id: this.#nextHistoryId };
    this.#history.push(kept);
    this.#scheduleSave();
    return kept;
  }

  #keepReaction(contact, direction, { target, gesture }, at) {
    const i = this.#history.findIndex((m) => m.c === contact.id && m.d === direction && m.r?.target === target);
    if (i >= 0) {
      this.#history.splice(i, 1);
      this.#scheduleSave();
    }
    if (gesture === null) return;
    const x = this.#history.find((m) => m.c === contact.id && m.target === target)?.x;
    this.#record(contact, {
      d: direction, r: { target, gesture }, at, ...(x === undefined ? {} : { x }),
    });
  }

  #scheduleSave() {
    this.#historyDirty = true;
    if (this.#saveTimer || this.#stopped) return;
    this.#saveTimer = setTimeout(() => {
      this.#saveTimer = null;
      this.#handle(() => this.#saveHistory());
    }, HISTORY_SAVE_DELAY_MS);
    this.#saveTimer.unref?.();
  }

  async #expire() {
    for (const lane of this.#allLanes()) lane.inbox?.expire();
    const now = this.#now();
    const windows = new Map((await this.#store.getContacts()).map((c) => [c.id, RETENTION_MS[retentionOf(c)]]));
    const before = this.#history.length;
    this.#history = this.#keepWhere((m) => windows.has(m.c) && now - m.at < windows.get(m.c) && !pastEnd(m, now));
    for (const [key, { place }] of [...this.#shownImages]) {
      if (place.expiresAt !== 0 && now >= place.expiresAt * 1000) this.#dropShown(key);
    }
    return this.#history.length !== before;
  }

  #forget(predicate) {
    const before = this.#history.length;
    this.#history = this.#keepWhere((m) => !predicate(m));
    return this.#history.length !== before;
  }

  #keepWhere(stays) {
    return this.#history.filter((m) => {
      if (stays(m)) return true;
      if (m.i) this.#dropShown(this.#shownKey(m.c, m.i.id));
      return false;
    });
  }

  async #saveHistory() {
    if (this.#saveTimer) {
      clearTimeout(this.#saveTimer);
      this.#saveTimer = null;
    }
    this.#historyDirty = false;
    await this.#expire();
    const kept = await this.#session.saveHistory({
      v: 1,
      messages: this.#history.map((m) => ({
        ...m, ...(m.route ? { o: m.route } : {}), ...(m.k && m.target ? { t: m.target } : {}),
      })),
    });
    this.#history.splice(0, this.#history.length - kept.messages.length);
    const live = new Set(this.#history);
    for (const [localId, entry] of this.#sentEntries) if (!live.has(entry)) this.#sentEntries.delete(localId);
    await this.#wipeFreedCells();
  }

  async #wipeFreedCells() {
    const named = new Set(this.#history.map((m) => m.i?.cell).filter((cell) => cell !== undefined));
    for (const cell of [...this.#cellsInUse]) {
      if (named.has(cell)) continue;
      this.#cellsInUse.delete(cell);
      await this.#session.imageCells?.wipe(cell);
    }
  }

  #keepHooks(lane) {
    return {
      announced: ({
        contactId, frame, x, message,
      }) => this.#keepAnnounced(lane, contactId, frame, x, message),
      received: ({
        contactId, id, blob, image,
      }) => this.#keepReceived(contactId, id, { blob, image }),
      blob: (contactId, id) => this.#keptSentBlob(contactId, id),
    };
  }

  async #keptSentBlob(contactId, id) {
    const entry = this.#keptImage(contactId, id);
    if (!entry || entry.d !== 'out' || entry.i.cell === undefined || pastEnd(entry, this.#now())) return null;
    const blob = await this.#session.imageCells?.read(entry.i.cell, entry.i.z);
    const key = await this.#imageKeyOrNull(entry);
    if (!blob || !key) return null;
    try {
      await openMedia(key, blob);
      return blob;
    } catch {
      return null;
    }
  }

  async #restoreAnnounced(lane) {
    if (!lane.media) return;
    const carried = new Set((await this.#laneContacts(lane)).map((c) => c.id));
    const now = this.#now();
    const waiting = this.#history
      .filter((m) => m.i && m.d === 'in' && m.i.cell === undefined && m.route === lane.id && carried.has(m.c) && !pastEnd(m, now))
      .sort((a, b) => a.at - b.at);
    for (const m of waiting) {
      const k = await this.#imageKeyOrNull(m);
      if (!k) continue;
      lane.media.restore(m.c, {
        id: m.i.id, mime: m.i.mime, bytes: m.i.b, w: m.i.w, h: m.i.h, k,
      });
    }
  }

  async #keptBody(frame, { lifetime, timestampSeconds, expiresAt }) {
    const body = keptImageBody(frame);
    if (lifetime === NO_LIFETIME) return body;
    const ring = this.#ringKeys();
    if (!ring && !this.#deadlines) return null;
    const c = lifetimeClass(lifetime);
    const s = slotAt(timestampSeconds, CHAIN_SPECS[c]);
    const nonce = crypto.getRandomValues(new Uint8Array(VAULT_NONCE_BYTES));
    let masked;
    if (this.#deadlines) {
      const { status, key } = await deadlineMaskKey(this.#deadlineKeys, c, s, nonce, frame.k);
      if (status === DEADLINE_NOT_NOW) return KEEP_LATER;
      masked = key ?? null;
    } else {
      masked = await maskKey(ring, c, s, nonce, frame.k);
    }
    if (!masked) return null;
    return {
      ...body, k: toBase64(masked), n: toBase64(nonce), c, s, e: expiresAt,
    };
  }

  async #imageKey(entry) {
    const k = fromBase64(entry.i.k);
    if (entry.i.n === undefined) return k;
    if (!this.#deadlines) return maskKey(this.#ringKeys(), entry.i.c, entry.i.s, fromBase64(entry.i.n), k);
    const { status, key } = await deadlineMaskKey(this.#deadlineKeys, entry.i.c, entry.i.s, fromBase64(entry.i.n), k);
    if (status === DEADLINE_NOT_NOW) throw Object.assign(new MediaError('NOT_NOW'), { notNow: true });
    return status === DEADLINE_KEY ? key : null;
  }

  async #imageKeyOrNull(entry) {
    try {
      return await this.#imageKey(entry);
    } catch (error) {
      if (error?.notNow) return null;
      throw error;
    }
  }

  #keptImage(contactId, id) {
    return this.#history.find((m) => m.c === contactId && m.i?.id === id);
  }

  #shownKey(contactId, id) {
    return `${contactId}
${id}`;
  }

  #noteShownPlace(contactId, id, message, image = null, { out = false } = {}) {
    if (!message) return;
    this.#noteShown(contactId, id, placeOf(message), image, out);
  }

  #noteShown(contactId, id, place, image, out) {
    const key = this.#shownKey(contactId, id);
    this.#shownImages.delete(key);
    this.#shownImages.set(key, {
      place, image, out, exportable: false,
    });
    while (this.#shownImages.size > MAX_SHOWN_IMAGES) this.#dropShown(this.#shownImages.keys().next().value);
  }

  #noteShownBytes({ contactId, id, mime, bytes }) {
    const shown = this.#shownImages.get(this.#shownKey(contactId, id));
    if (!shown || !(bytes instanceof Uint8Array) || (shown.out && shown.image)) return;
    shown.image?.bytes.fill(0);
    shown.image = { mime, bytes: bytes.slice() };
  }

  #dropShown(key) {
    this.#shownImages.get(key)?.image?.bytes.fill(0);
    this.#shownImages.delete(key);
  }

  #forgetShownOf(contactId) {
    const prefix = this.#shownKey(contactId, '');
    for (const key of [...this.#shownImages.keys()]) if (key.startsWith(prefix)) this.#dropShown(key);
  }

  #forgetShownImages() {
    for (const key of [...this.#shownImages.keys()]) this.#dropShown(key);
  }

  async #keepAnnounced(lane, contactId, frame, x, message) {
    const known = this.#keptImage(contactId, frame.id);
    const seen = this.#shownImages.has(this.#shownKey(contactId, frame.id));
    if (known?.d === 'out') return;
    if (!seen && known) this.#noteShown(contactId, frame.id, placeOfKept(known), null, false);
    if (seen || known) return;
    this.#noteShownPlace(contactId, frame.id, message);
    const at = this.#now();
    const waiting = { contactId, id: frame.id, image: null };
    waiting.attempt = () => this.#recordAnnounced(lane, contactId, frame, x, message, at, waiting);
    if (!(await waiting.attempt())) this.#holdWaitingImage(waiting);
  }

  async #recordAnnounced(lane, contactId, frame, x, message, at, waiting) {
    const contact = await this.#contactOrNull(contactId);
    if (!contact || !message || retentionOf(contact) === 'off' || this.#keptImage(contactId, frame.id)) return true;
    const i = await this.#keptBody(frame, message);
    if (i === KEEP_LATER) return false;
    if (!i) return true;
    const entry = this.#record(contact, {
      d: 'in', i, at, route: lane.id, ...(Number.isFinite(x) ? { x } : {}),
    });
    const image = waiting.image ?? this.#shownImages.get(this.#shownKey(contactId, frame.id))?.image ?? null;
    if (entry && waiting.blob) await this.#keepInCell(entry, waiting.blob.slice());
    else if (entry && image) await this.#keepInCell(entry, await sealMedia(frame.k, image));
    return true;
  }

  async #attemptWaiting(waiting) {
    try {
      return await waiting.attempt();
    } catch (error) {
      this.#warn({ code: 'IMAGE_NOT_KEPT', contactId: waiting.contactId, message: error.message });
      return true;
    }
  }

  #holdWaitingImage(waiting) {
    this.#waitingImages.push(waiting);
    while (this.#waitingImages.length > MAX_WAITING_IMAGES) wipeWaiting(this.#waitingImages.shift());
  }

  #wipeWaitingImages(match) {
    const kept = [];
    for (const waiting of this.#waitingImages) {
      if (match(waiting)) wipeWaiting(waiting);
      else kept.push(waiting);
    }
    this.#waitingImages = kept;
  }

  async #retryWaitingImages() {
    for (const waiting of [...this.#waitingImages]) {
      if (!this.#waitingImages.includes(waiting) || !(await this.#attemptWaiting(waiting))) continue;
      this.#waitingImages = this.#waitingImages.filter((other) => other !== waiting);
      wipeWaiting(waiting);
    }
  }

  #onExport(contactId, { id }) {
    const entry = this.#keptImage(contactId, id);
    const shown = this.#shownImages.get(this.#shownKey(contactId, id));
    const shownTakes = !!shown && !shown.out && shown.place.cls === null;
    if (entry) {
      if (entry.d !== 'in' || entry.g !== undefined || entry.i.s !== undefined || pastEnd(entry, this.#now())) return;
      if (shownTakes) shown.exportable = true;
      if (entry.i.o === 1) return;
      entry.i = { ...entry.i, o: 1 };
      this.#scheduleSave();
    } else {
      if (!shownTakes || shown.exportable) return;
      shown.exportable = true;
    }
    this.emit('imageExportable', { contactId, id });
  }

  #onExportRequest(contactId, { id }) {
    const key = this.#shownKey(contactId, id);
    const entry = this.#keptImage(contactId, id);
    const shown = this.#shownImages.get(key);
    const sentHere = entry
      ? entry.d === 'out' && entry.g === undefined && entry.i.s === undefined && !pastEnd(entry, this.#now())
      : !!shown && shown.out && shown.place.cls === null;
    if (!sentHere || this.#exportAsksShown.has(key)) return;
    this.#exportAsksShown.add(key);
    this.emit('imageExportAsked', { contactId, id });
  }

  async #keepReceived(contactId, id, { blob, image }) {
    const entry = this.#keptImage(contactId, id);
    if (!entry) {
      const announced = this.#waitingImages.find((waiting) => waiting.contactId === contactId && waiting.id === id && waiting.image === null && !waiting.blob);
      if (announced && blob instanceof Uint8Array) announced.blob = blob.slice();
      else if (announced && image?.bytes instanceof Uint8Array) announced.image = { ...image, bytes: image.bytes.slice() };
      return;
    }
    if (entry.d !== 'in' || entry.i.cell !== undefined) return;
    if (blob) {
      await this.#keepInCell(entry, blob);
      return;
    }
    if (!image?.bytes) return;
    const waiting = { contactId, id, image: { ...image, bytes: image.bytes.slice() } };
    waiting.attempt = () => this.#sealReceived(contactId, id, waiting);
    if (!(await waiting.attempt())) this.#holdWaitingImage(waiting);
    else wipeWaiting(waiting);
  }

  async #sealReceived(contactId, id, waiting) {
    const entry = this.#keptImage(contactId, id);
    if (!entry || entry.i.cell !== undefined) return true;
    let key;
    try {
      key = await this.#imageKey(entry);
    } catch (error) {
      if (error?.notNow) return false;
      throw error;
    }
    if (key) await this.#keepInCell(entry, await sealMedia(key, waiting.image));
    return true;
  }

  async #keepSent(contact, lane, frame, sealed, lifetime) {
    if (retentionOf(contact) === 'off') return;
    const at = this.#now();
    const timestampSeconds = Math.floor(at / 1000);
    const x = this.#expiryOf(contact, at, lifetime ? (timestampSeconds + lifetime) * 1000 : null);
    const message = { lifetime, timestampSeconds, expiresAt: lifetime ? timestampSeconds + lifetime : 0 };
    const i = await this.#keptBody(frame, message);
    if (!i) return;
    if (i !== KEEP_LATER) {
      const entry = this.#record(contact, {
        d: 'out', i, at, route: lane.id, ...(Number.isFinite(x) ? { x } : {}),
      });
      if (entry) await this.#keepInCell(entry, await sealed());
      return;
    }
    const waiting = { contactId: contact.id, id: frame.id, blob: await sealed() };
    waiting.attempt = async () => {
      const now = await this.#contactOrNull(contact.id);
      if (!now || retentionOf(now) === 'off' || this.#keptImage(contact.id, frame.id)) return true;
      const later = await this.#keptBody(frame, message);
      if (later === KEEP_LATER) return false;
      if (!later) return true;
      const entry = this.#record(now, {
        d: 'out', i: later, at, route: lane.id, ...(Number.isFinite(x) ? { x } : {}),
      });
      if (entry) await this.#keepInCell(entry, waiting.blob.slice());
      return true;
    };
    this.#holdWaitingImage(waiting);
  }

  async #keepInCell(entry, blob) {
    const cells = this.#session.imageCells;
    if (!cells) return;
    const cell = cells.claim(entry.c);
    if (cell === null) return;
    await cells.write(cell, blob);
    if (!this.#history.includes(entry)) {
      await cells.wipe(cell);
      return;
    }
    entry.i = { ...entry.i, cell, z: blob.length };
    this.#cellsInUse.add(cell);
    this.#scheduleSave();
  }

  #imageState(m) {
    if (m.i.cell !== undefined) return 'kept';
    const lane = m.route ? this.#lanes.get(m.route) : null;
    const running = lane && lane.media && lane.connection && !lane.failed;
    return m.d === 'in' && running ? 'announced' : 'gone';
  }

  async #fetchKept(contact, entry) {
    const { id, mime, b, w, h } = entry.i;
    let image = null;
    try {
      const blob = await this.#session.imageCells.read(entry.i.cell, entry.i.z);
      const key = await this.#imageKey(entry);
      if (!key) throw new MediaError('NOT_AVAILABLE');
      image = await openMedia(key, blob);
      readImageHeader(image.bytes, {
        mime, w, h, bytes: b,
      });
      if (image.mime !== mime) throw new MediaError('MISMATCH');
    } catch (error) {
      if (error?.notNow) throw error;
      image = null;
    }
    if (!image) {
      const { cell, z, ...rest } = entry.i;
      entry.i = rest;
      this.emit('imageFailed', { contactId: contact.id, id, reason: 'not-available' });
      await this.#saveHistory();
      throw new MediaError('NOT_AVAILABLE');
    }
    this.emit('imageData', {
      contactId: contact.id, id, mime: image.mime, bytes: image.bytes,
    });
    return { id, status: 'kept' };
  }

  #markSent(localId, status, route) {
    const entry = this.#sentEntries.get(localId);
    if (!entry || entry.s === 'delivered') return;
    entry.s = status;
    if (route) entry.route = route;
    if (status === 'delivered') this.#sentEntries.delete(localId);
    this.#scheduleSave();
  }

  history(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      const reactions = !!this.#capsOf(contact).reactions;
      const lines = [];
      const unreadable = new Set();
      const now = this.#now();
      for (const m of this.#history) {
        if (m.c !== contact.id || m.g || pastEnd(m, now)) continue;
        if (m.i) {
          lines.push({
            id: m.id,
            kind: m.d,
            image: {
              id: m.i.id,
              mime: m.i.mime,
              bytes: m.i.b,
              w: m.i.w,
              h: m.i.h,
              state: this.#imageState(m),
              expiring: m.i.s !== undefined,
              exportable: m.i.o === 1,
              own: m.d === 'out',
            },
            at: m.at,
            route: m.route ?? null,
            expiresAt: m.x ?? null,
          });
          continue;
        }
        if (m.r) {
          if (reactions) lines.push({ id: m.id, kind: m.d, r: { ...m.r }, at: m.at });
          continue;
        }
        const expiresAt = m.x ?? null;
        try {
          const target = reactions && m.target ? { target: m.target } : {};
          let plaintext;
          let warnings = [];
          if (m.k) {
            const opened = JSON.parse(await openHistoryEntry(this.#historyKey, m.k));
            plaintext = opened.text;
            warnings = m.d === 'in' && Array.isArray(opened.warnings) ? opened.warnings : [];
          } else if (m.d === 'in') {
            ({ plaintext, warnings } = await decodeMessageWire({ contact, wire: fromBase64(m.w), now: m.at, ...this.#chainOption() }));
          } else {
            ({ plaintext } = await openSentMessageWire({ contact, wire: fromBase64(m.w), now: this.#now(), ...this.#chainOption() }));
          }
          if (m.d === 'in') {
            lines.push({
              id: m.id, kind: 'in', text: safeText(plaintext), at: m.at, warnings, route: m.route ?? null, expiresAt, ...target,
            });
          } else {
            lines.push({
              id: m.id, kind: 'out', text: safeText(plaintext), at: m.at, warnings: [], status: m.s ?? 'unsent', route: m.route ?? null, expiresAt, ...target,
            });
          }
        } catch (error) {
          if (notNow(error)) {
            lines.push({
              id: m.id, kind: m.d === 'in' ? 'in' : 'out', text: NOT_OPENABLE_NOW_TEXT, notNow: true, at: m.at, warnings: [], route: m.route ?? null, expiresAt,
              ...(m.d === 'in' ? {} : { status: m.s ?? 'unsent' }),
            });
            continue;
          }
          unreadable.add(m);
        }
      }
      if (unreadable.size > 0 && this.#forget((m) => unreadable.has(m))) await this.#saveHistory();
      const shownTargets = new Set(lines.filter((l) => !l.r).map((l) => l.target));
      return lines.filter((l) => !l.r || shownTargets.has(l.r.target));
    });
  }

  clearHistory(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      this.#forget((m) => m.c === contact.id);
      this.#forgetShownOf(contact.id);
      await this.#saveHistory();
    });
  }

  deleteMessage(contactId, historyId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      await this.#deleteEntry((m) => m.id === historyId && m.c === contact.id && m.g === undefined && !m.r);
    });
  }

  deleteImage(contactId, imageId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      const kept = this.#keptImage(contact.id, imageId);
      this.#dropShown(this.#shownKey(contact.id, imageId));
      if (!kept || kept.g !== undefined) return;
      this.#forget((m) => m === kept);
      await this.#saveHistory();
    });
  }

  deleteGroupMessage(groupId, historyId) {
    return this.#run(async () => {
      const group = this.#findGroup(groupId);
      if (!group) throw new Error(groupErrorText({ code: 'NO_SUCH_GROUP' }));
      await this.#deleteEntry((m) => m.id === historyId && m.g === group.id && !m.r);
    });
  }

  async #deleteEntry(matches) {
    const entry = this.#history.find(matches);
    if (!entry) throw new Error('No such message.');
    const { target, c } = entry;
    this.#forget((m) => m === entry || (target !== undefined && m.c === c && m.r?.target === target));
    await this.#saveHistory();
  }

  clearAllHistory() {
    return this.#run(async () => {
      const contactIds = new Set((await this.#contacts()).map((c) => c.id));
      const groupIds = new Set(this.#groups.groups().map((g) => g.id));
      this.#forget((m) => contactIds.has(m.c) || (m.g !== undefined && groupIds.has(m.g)));
      this.#forgetShownImages();
      await this.#saveHistory();
    });
  }

  setRetention(contactId, retention) {
    return this.#run(async () => {
      if (typeof retention !== 'string' || !Object.hasOwn(RETENTION_MS, retention)) {
        throw new Error(RETENTION_CHOICES);
      }
      const contact = await this.#contact(contactId);
      const updated = await this.#updateContact(contact, { retention });
      await this.#saveHistory();
      return this.#view(updated);
    });
  }

  verify(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      if (!isHandshakeComplete(contact) || contact.pendingTheirOffer) throw new Error('There is no settled key to verify.');
      return this.#view(await this.#updateContact(contact, { verified: true }));
    });
  }

  acceptKeyChange(contactId, changeId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      if (!contact.pendingTheirOffer) throw new Error('This contact has no key change waiting.');
      if (typeof changeId !== 'string') throw new Error('Say which key change to accept.');
      if (this.#pendingChangeId(contact) !== changeId) {
        throw new Error('The new key changed since you were asked about it. Look at the key change again.');
      }
      const { patch } = await applyHandshakePayload(contact, this.#pendingPayload(contact), { acceptKeyChange: true, now: this.#now(), ...this.#chainOption() });
      const updated = await this.#updateContact(contact, {
        ...patch,
        pendingTheirOffer: null,
        replacedPeerKeys: replacedPeerKeysAfter(contact, REPLACED_BY.ACCEPTED_CHANGE),
        keyChangeAccepted: true,
        keysKeepChanging: false,
        peerConfirmed: false,
      });
      this.#dropSealedUnderOldKeys(contact.id);
      await this.#purgeKept(contact.id);
      if (this.#forget((m) => m.c === contact.id)) await this.#saveHistory();
      await this.#sendKey(updated);
      await this.#flush(updated);
      if (updated.ownDevice !== true) return this.#view(updated);
      return this.#view(await this.#unmark(updated));
    });
  }

  rejectKeyChange(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      if (!contact.pendingTheirOffer) return this.#view(contact);
      const { offer } = decodeHandshakePayload(this.#pendingPayload(contact));
      return this.#view(await this.#updateContact(contact, {
        pendingTheirOffer: null,
        replacedPeerKeys: replacedPeerKeysAfter(contact, REPLACED_BY.REFUSED_CHANGE, await offerKeyHalves(offer)),
      }));
    });
  }

  undoRefusal(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      if (!hasRefusedKey(contact)) return this.#view(contact);
      const { REFUSED_KEY: refusedCount, ...counts } = this.#keyNotices.get(contact.id) ?? {};
      if (refusedCount !== undefined) this.#keyNotices.set(contact.id, counts);
      return this.#view(await this.#updateContact(contact, {
        replacedPeerKeys: packedReplacedEntries(replacedEntries(contact).filter((k) => k.by !== REPLACED_BY.REFUSED_CHANGE)),
      }));
    });
  }

  async #ownDeviceList() {
    return (await this.#contacts()).filter((c) => c.ownDevice === true).map((c) => ({
      contactId: c.id, name: c.name, keyChangePending: !!c.pendingTheirOffer,
    }));
  }

  ownDevices() {
    return this.#run(() => this.#ownDeviceList());
  }

  sendChoices(vaultId) {
    return this.#run(async () => {
      if (!this.#session.vault) throw new VaultError('NOT_AVAILABLE', 'The Vault is not open.');
      const file = (await this.#session.vault.list()).find((f) => f.id === vaultId);
      if (!file) throw new VaultError('NOT_AVAILABLE', 'No such Vault file.');
      return (await this.#contacts()).filter((c) => c.ownDevice === true && !c.introducedBy).map((c) => ({
        contactId: c.id,
        name: c.name,
        keyChangePending: !!c.pendingTheirOffer,
        kind: c.ownKind ?? null,
        blocked: this.#sendBlocked(c, file.bytes),
      }));
    });
  }

  #sendBlocked(contact, size) {
    const lane = this.#laneOf(contact);
    if (!lane) return null;
    const streams = !!lane.capabilities.fileStream;
    const kind = contact.ownKind ?? null;
    const asImage = !streams || kind === 'messenger';
    if ((asImage && lane.imageMaxBytes === null) || (!streams && kind === 'vault')) return 'NO_CARRIER';
    if (asImage && size > lane.imageMaxBytes) return 'TOO_LARGE';
    return null;
  }

  markOwnDevice(contactId, shownDigits) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      if (contact.pendingTheirOffer) throw mirrorError('KEY_CHANGE_PENDING');
      if (contact.introducedBy) throw mirrorError('INTRODUCED');
      if (this.#isOwnDevice(contact)) return this.#ownDeviceList();
      if (contact.ownDevice !== true && (await this.#ownDeviceList()).length >= OWN_DEVICES_MAX) throw mirrorError('OWN_DEVICES_FULL');
      if (!isHandshakeComplete(contact) || typeof shownDigits !== 'string') throw mirrorError('WRONG_DIGITS');
      if ((await contactSafetyNumber(contact)).digits !== shownDigits) throw mirrorError('WRONG_DIGITS');
      await this.#updateContact(contact, { ownDevice: true, verified: true });
      this.emit('mirrorChanged', { contactId: contact.id });
      return this.#ownDeviceList();
    });
  }

  async #unmark(contact) {
    const lastDevice = (await this.#ownDeviceList()).every((device) => device.contactId === contact.id);
    const unmarked = await this.#updateContact(contact, { ownDevice: undefined, ownKind: undefined });
    this.#cutVaultSend(contact.id, 'SEND_CUT');
    this.#deviceFiles.cut(contact.id);
    await this.#mirror.cut(contact.id, { lastDevice });
    this.emit('mirrorChanged', { contactId: contact.id });
    return unmarked;
  }

  unmarkOwnDevice(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      if (contact.ownDevice === true) await this.#unmark(contact);
      return this.#ownDeviceList();
    });
  }

  startExchange(contactId) {
    return this.#run(async () => {
      if (!this.#session.container) throw mirrorError('NO_CONTAINER');
      const contact = await this.#contactOrNull(contactId);
      if (contact?.ownDevice !== true) throw mirrorError('NOT_OWN_DEVICE');
      if (contact.pendingTheirOffer) throw mirrorError('KEY_CHANGE_PENDING');
      if (!this.#isOwnDevice(contact)) throw mirrorError('NOT_OWN_DEVICE');
      if (this.#mirror.isOpen()) throw mirrorError('EXCHANGE_OPEN');
      if (!this.#isReachable(contact) || !this.#capsOf(contact).fileStream) throw mirrorError('DEVICE_UNREACHABLE');
      return this.#mirror.press(contact.id);
    });
  }

  exchange() {
    return this.#mirror.view();
  }

  async sendVaultFileToDevice(vaultId, contactId) {
    if (this.#vaultSend) throw mirrorError('SEND_OPEN');
    const send = {
      contactId, id: null, image: null, body: null, answered: false, stream: null, mediaId: null, timer: null, finish: null, ended: false,
    };
    this.#vaultSend = send;
    try {
      const answer = new Promise((resolve, reject) => {
        send.finish = { resolve, reject };
      });
      answer.catch(() => {});
      await this.#run(() => this.#startVaultSend(send, vaultId));
      return await answer;
    } finally {
      clearTimeout(send.timer);
      send.ended = true;
      send.image?.bytes.fill(0);
      send.body?.fill(0);
      this.#vaultSend = null;
    }
  }

  async #startVaultSend(send, vaultId) {
    const contact = await this.#contactOrNull(send.contactId);
    if (contact?.ownDevice !== true) throw mirrorError('NOT_OWN_DEVICE');
    if (contact.pendingTheirOffer) throw mirrorError('KEY_CHANGE_PENDING');
    if (!this.#isOwnDevice(contact)) throw mirrorError('NOT_OWN_DEVICE');
    await this.#exportableVaultFile(vaultId);
    if (!this.#laneOf(contact)) throw mirrorError('DEVICE_UNREACHABLE');
    if (this.#sendBlocked(contact, 0) === 'NO_CARRIER') throw mirrorError('NO_CARRIER');
    send.image = await this.#vaultRead(vaultId);
    const blocked = this.#sendBlocked(contact, send.image.bytes.length);
    if (blocked) throw mirrorError(blocked);
    if (!this.#isReachable(contact)) throw mirrorError('DEVICE_UNREACHABLE');
    const sealed = await sealSourceFile({ ...send.image, exportable: true });
    send.id = sealed.id;
    send.body = sealed.body;
    this.#armVaultSend(send);
    if (!(await this.#queueMirrorFrame(contact.id, sealed.hello)) || !(await this.#queueMirrorFrame(contact.id, sealed.add))) {
      this.#dropOnce(contact.id);
      throw mirrorError('DEVICE_UNREACHABLE');
    }
  }

  async #vaultSendAnswered(contact, frame) {
    const send = this.#vaultSend;
    if (!send || send.ended || send.answered || send.contactId !== contact.id || send.id !== frame.id) return;
    send.answered = true;
    const device = contact.ownKind === frame.kind ? contact : await this.#updateContact(contact, { ownKind: frame.kind });
    try {
      if (frame.code !== 'ok') throw mirrorError(ANSWER_REFUSALS[frame.code]);
      this.#armVaultSend(send);
      if (frame.kind === 'vault') await this.#sendBodyAsStream(send, device);
      else await this.#sendBodyAsImage(send, device);
    } catch (error) {
      this.#endVaultSend(send, { error });
    }
    if (send.ended) this.#dropVaultSendImage(send);
  }

  async #sendBodyAsStream(send, contact) {
    if (!this.#capsOf(contact).fileStream) throw mirrorError('NO_CARRIER');
    const id = streamIdOf(send.id);
    send.stream = Buffer.from(id).toString('hex');
    try {
      await this.#transfers.sendBytes(contact.id, { id, bytes: send.body });
    } catch {
      throw mirrorError('DEVICE_UNREACHABLE');
    }
  }

  async #sendBodyAsImage(send, contact) {
    const lane = this.#laneOf(contact);
    if (!lane || lane.imageMaxBytes === null) throw mirrorError('NO_CARRIER');
    const { bytes } = send.image;
    if (bytes.length > lane.imageMaxBytes) throw mirrorError('TOO_LARGE');
    send.body.fill(0);
    const id = deviceFileMediaId(send.id);
    const once = { keep: false, lifetime: NO_LIFETIME, once: true };
    try {
      if (lane.media) {
        const prepared = await lane.media.prepare(bytes, { id });
        if (send.ended) return;
        send.mediaId = id;
        lane.media.hold(contact.id, prepared);
        if (!(await this.#queueMirrorFrame(contact.id, prepared.announce))) throw mirrorError('DEVICE_UNREACHABLE');
        return;
      }
      const { announce, pieces } = imageFrames(bytes, lane.imageMaxBytes, { id, pieceBytes: lane.pieceBytes });
      send.mediaId = id;
      await this.#queueText(contact, announce, once);
      for (const [i, piece] of pieces.entries()) {
        const { localId } = await this.#queueText(contact, piece, once);
        this.#pendingPieces.set(localId, {
          contactId: contact.id, id, sent: i + 1, total: pieces.length,
        });
      }
      this.#flush(contact).catch(() => {});
    } catch {
      throw mirrorError('DEVICE_UNREACHABLE');
    }
  }

  #vaultSendProgress({
    contactId, id, sent, total,
  }) {
    const send = this.#vaultSend;
    if (!send || send.mediaId === null || send.mediaId !== id || send.contactId !== contactId || sent === undefined) return false;
    if (sent === total) this.#endVaultSend(send, { value: 'accepted' });
    else if (!send.ended) this.#armVaultSend(send);
    return true;
  }

  #dropVaultSendImage(send) {
    if (send.mediaId === null) return;
    for (const lane of this.#allLanes()) lane.media?.unhold(send.contactId, send.mediaId);
    for (const [localId, piece] of this.#pendingPieces) {
      if (piece.contactId === send.contactId && piece.id === send.mediaId) this.#pendingPieces.delete(localId);
    }
  }

  #endVaultSend(send, { value, error }) {
    if (send.ended) return;
    send.ended = true;
    clearTimeout(send.timer);
    this.#dropVaultSendImage(send);
    if (!error) {
      send.finish.resolve(value);
      return;
    }
    this.#dropOnce(send.contactId);
    send.finish.reject(error);
  }

  #cutVaultSend(contactId, code) {
    const send = this.#vaultSend;
    if (send?.contactId === contactId) this.#endVaultSend(send, { error: mirrorError(code) });
  }

  #armVaultSend(send) {
    clearTimeout(send.timer);
    send.timer = setTimeout(() => {
      const streamed = send.stream !== null;
      this.#endVaultSend(send, { error: mirrorError('NO_ANSWER') });
      if (streamed) this.#handle(() => this.#transfers.cancelAll(send.contactId));
    }, MIRROR_WINDOW_MS);
  }

  #vaultSendMoved({
    contactId, stream, direction, state,
  }) {
    const send = this.#vaultSend;
    if (!send || send.ended || direction !== 'out' || send.contactId !== contactId || send.stream !== stream) return;
    if (state === 'chunk') this.#armVaultSend(send);
    else if (state === 'sent') this.#endVaultSend(send, { value: 'accepted' });
    else if (state === 'cancelled') this.#endVaultSend(send, { value: 'declined' });
    else this.#endVaultSend(send, { error: mirrorError('SEND_CUT') });
  }

  #extraRoutes(contact) {
    return this.#routesOf(contact).slice(1);
  }

  offerRoute(contactId, transport) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      if (!isHandshakeComplete(contact) || contact.pendingTheirOffer) {
        throw new Error('Finish the handshake with this contact before offering another route.');
      }
      const lane = this.#newRouteLane(contact, transport);
      if (this.#routeByAddress(lane)) {
        const frame = encodeRouteOffer({ transport: lane.id, address: await lane.connection.address() });
        await this.#enqueue(contact, frame, { keep: false, anyRoute: true });
        return this.#view(await this.#updateContact(contact, { outgoingRouteOffer: { transport: lane.id } }));
      }
      const { link, fields } = await lane.connection.createInvitation();
      let frame;
      try {
        frame = encodeRouteOffer({ transport: lane.id, address: link });
      } catch {
        throw new Error('That network\'s link is too long to offer.');
      }
      const updated = await this.#updateContact(contact, {
        ...driverFields(fields),
        routes: [...this.#extraRoutes(contact), lane.id],
        fallbackConsent: true,
        outgoingRouteOffer: { transport: lane.id, fields: Object.keys(driverFields(fields)) },
        ...(contact.pendingRouteOffer?.transport === lane.id ? { pendingRouteOffer: null } : {}),
      });
      await this.#enqueue(updated, frame, { keep: false, anyRoute: true });
      return this.#view(updated);
    });
  }

  acceptRouteOffer(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      const offer = contact.pendingRouteOffer;
      if (!offer) throw new Error('This contact has no route offer waiting.');
      const lane = this.#newRouteLane(contact, offer.transport);
      if (this.#routeByAddress(lane)) return this.#view(await this.#acceptRouteByAddress(lane, contact, offer));
      return this.#view(await this.#acceptRouteByLink(lane, contact, offer));
    });
  }

  async #acceptRouteByLink(lane, contact, offer) {
    const { fields } = await lane.connection.connect(validLink(offer.address));
    return this.#updateContact(contact, {
      ...driverFields(fields), routes: [...this.#extraRoutes(contact), lane.id], fallbackConsent: true, pendingRouteOffer: null,
    });
  }

  #acceptsWithoutAsking(lane, contact) {
    return this.#acceptSimplexOffer === 'auto' && !this.#routeByAddress(lane) && lane.capabilities.storeAndForward === true
      && !contact.pendingTheirOffer;
  }

  async #acceptRouteByAddress(lane, contact, offer) {
    const { ref, address } = lane.connection.parseAddress(offer.address);
    if (await this.#contactByRef(lane, ref)) throw new Error('You already have a contact with that address.');
    const answer = encodeRouteOffer({ transport: lane.id, address: await lane.connection.address() });
    const updated = await this.#addRouteByAddress(lane, contact, address, { pendingRouteOffer: null });
    await this.#enqueue(updated, answer, { keep: false });
    this.emit('routeAdded', { contactId: contact.id, transport: lane.id });
    return updated;
  }

  async #addRouteByAddress(lane, contact, address, patch) {
    const { fields } = await lane.connection.addById(address, { accepting: true });
    return this.#updateContact(contact, {
      ...driverFields(fields), routes: [...this.#extraRoutes(contact), lane.id], fallbackConsent: true, ...patch,
    });
  }

  withdrawRouteOffer(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      if (!contact.outgoingRouteOffer) throw new Error('This contact has no route offer out.');
      return this.#view(await this.#dropOutgoingOffer(contact));
    });
  }

  #dropOutgoingOffer(contact) {
    const offer = contact.outgoingRouteOffer;
    const patch = { outgoingRouteOffer: null };
    const lane = this.#lanes.get(offer.transport);
    if (lane && Array.isArray(offer.fields) && lane.driver.refOf(contact) === null) {
      for (const name of offer.fields) patch[name] = null;
      patch.routes = this.#extraRoutes(contact).filter((id) => id !== offer.transport);
    }
    return this.#updateContact(contact, patch);
  }

  declineRouteOffer(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      if (!contact.pendingRouteOffer) throw new Error('This contact has no route offer waiting.');
      return this.#view(await this.#updateContact(contact, { pendingRouteOffer: null }));
    });
  }

  setRoutePolicy(contactId, policy, { consent = false } = {}) {
    return this.#run(async () => {
      const routePolicy = validRoutePolicy(policy);
      const agreed = validConsent(consent);
      const contact = await this.#contact(contactId);
      const patch = { routePolicy };
      if (routePolicy !== 'auto') patch.fallbackConsent = false;
      else if (agreed) patch.fallbackConsent = true;
      const updated = await this.#updateContact(contact, patch);
      await this.#flush(updated);
      return this.#view(updated);
    });
  }

  rotateKey(contactId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      this.#cutVaultSend(contact.id, 'SEND_CUT');
      this.#deviceFiles.cut(contact.id);
      if (contact.ownDevice === true) await this.#mirror.cut(contact.id);
      const updated = await this.#updateContact(contact, {
        ...(await regenerateContactIdentity(contact)),
        verified: false,
        pendingTheirOffer: null,
        replacedPeerKeys: replacedPeerKeysAfter(contact, REPLACED_BY.OWN_NEW_KEY),
        keyChangeAccepted: false,
        keysKeepChanging: false,
        peerConfirmed: false,
      });
      if (contact.ownDevice === true) this.emit('mirrorChanged', { contactId: contact.id });
      this.#dropSealedUnderOldKeys(contact.id);
      await this.#purgeKept(contact.id);
      if (this.#forget((m) => m.c === contact.id)) await this.#saveHistory();
      await this.#sendKey(updated);
      return this.#view(updated);
    });
  }

  #dropSealedUnderOldKeys(contactId) {
    this.#outbox.delete(contactId);
    for (const { receiptKey } of this.#unconfirmed.get(contactId) ?? []) this.#dropReceipt(receiptKey);
    this.#unconfirmed.delete(contactId);
    this.#clearRetry(contactId);
    this.#dropPendingPieces(contactId, { emit: true });
    this.#dropMedia(contactId);
  }

  #dropMedia(contactId) {
    for (const lane of this.#allLanes()) {
      lane.media?.drop(contactId);
      lane.inbox?.drop(contactId);
    }
  }

  #dropPendingPieces(contactId, { emit }) {
    const dropped = new Set();
    for (const [localId, piece] of this.#pendingPieces) {
      if (piece.contactId !== contactId) continue;
      this.#pendingPieces.delete(localId);
      dropped.add(piece.id);
    }
    if (emit) for (const id of dropped) this.emit('imageFailed', { contactId, id, reason: 'dropped' });
  }

  async #sendKey(contact) {
    if (!this.#isReachable(contact) || contact.pendingTheirOffer || waitsForIdentity(contact)) return;
    const lane = this.#laneOf(contact);
    const share = lane.capabilities.handshake === 'records' ? shareHandshakeRecords : shareHandshakeTexts;
    const { offer, ciphertext } = await share(contact);
    const items = ciphertext ? [ciphertext, offer] : [offer];
    try {
      await lane.connection.sendHandshake(lane.driver.refOf(contact), items);
    } catch {
      // the next `reachable` resends it (docs/DESIGN.md "Engine")
    }
  }

  async #onRequest(lane, { request, view }) {
    if (lane.capabilities.addById && await this.#contactByRef(lane, request)) return;
    const isNew = !lane.requests.has(request);
    const shown = shownFields(driverFields(view));
    lane.requests.set(request, { view: shown, receivedAt: this.#now() });
    const expected = this.#introducesByAddress(lane) ? await this.#expectedMember(lane, request) : null;
    if (expected) {
      await this.#introduce({ ...expected, initiate: false });
      return;
    }
    if (lane.requests.size > MAX_PENDING_REQUESTS) lane.requests.delete(lane.requests.keys().next().value);
    if (isNew) this.emit('request', { ...shown, transport: lane.id });
  }

  async #onLinked(lane, { pending, ref, fields }) {
    const contacts = await this.#laneContacts(lane);
    const byPending = pending !== null && pending !== undefined
      ? contacts.find((c) => lane.driver.pendingOf(c) === pending)
      : undefined;
    let contact = byPending ?? contacts.find((c) => lane.driver.refOf(c) === ref);
    if (!contact) {
      await lane.connection.remove(ref).catch(() => {});
      return;
    }
    const wasLinked = lane.driver.refOf(contact) !== null;
    const patch = {
      ...driverFields(fields),
      ...(contact.outgoingRouteOffer?.transport === lane.id ? { outgoingRouteOffer: null } : {}),
    };
    if (differs(contact, patch)) contact = await this.#updateContact(contact, patch);
    if (this.#onLane(lane, contact)) this.emit('connected', { contactId: contact.id });
    else if (!wasLinked) this.emit('routeAdded', { contactId: contact.id, transport: lane.id });
  }

  async #onReachable(lane, { ref, reachable, fields }) {
    if (reachable) {
      lane.reachable.add(ref);
    } else {
      lane.reachable.delete(ref);
      lane.reassemblers.get(ref)?.reset();
      await this.#transfers.unreachable(lane.id, ref);
    }
    let contact = await this.#contactByRef(lane, ref);
    if (!contact) return;
    const patch = driverFields(fields);
    if (reachable && differs(contact, patch)) contact = await this.#updateContact(contact, patch);
    if (!reachable) {
      lane.media?.interrupt(contact.id);
      this.#dropOnce(contact.id);
      this.#cutVaultSend(contact.id, 'SEND_CUT');
      this.#deviceFiles.unreachable(contact.id);
      await this.#mirror.unreachable(contact.id);
      this.#requeueUnconfirmed(contact.id, lane.id);
    }
    const primary = this.#onLane(lane, contact);
    if (primary && lane.capabilities.presence) this.emit('presence', { contactId: contact.id, online: !!reachable });
    else if (primary && reachable) this.emit('ready', { contactId: contact.id });
    else if (lane.capabilities.presence) this.emit('routePresence', { contactId: contact.id });
    if (!reachable) {
      if (this.#routesOf(contact).length > 1) await this.#flush(contact);
      return;
    }
    this.#clearRetry(contact.id, { keepStall: true });
    if (primary && keyOwed(contact)) await this.#sendKey(contact);
    await this.#flush(contact);
  }

  #recentCorruptReplies(contactId) {
    const since = this.#now() - CORRUPT_REPLY_WINDOW_MS;
    const recent = (this.#corruptReplies.get(contactId) ?? []).filter((at) => at > since);
    if (recent.length > 0) this.#corruptReplies.set(contactId, recent);
    else this.#corruptReplies.delete(contactId);
    return recent;
  }

  #corruptRepliesSpent(contactId) {
    return this.#recentCorruptReplies(contactId).length >= CORRUPT_REPLY_LIMIT;
  }

  #noteCorruptReply(contactId) {
    this.#corruptReplies.set(contactId, [...this.#recentCorruptReplies(contactId), this.#now()]);
  }

  #keyNotice(contactId, code) {
    const counts = this.#keyNotices.get(contactId) ?? {};
    const count = (counts[code] ?? 0) + 1;
    this.#keyNotices.set(contactId, { ...counts, [code]: Math.min(count, STALE_KEY_AGAIN_AT) });
    if (count === 1) return code;
    if (Object.hasOwn(KEY_NOTICE_AGAIN, code) && count === STALE_KEY_AGAIN_AT) return KEY_NOTICE_AGAIN[code];
    return null;
  }

  #maySilentlyMakeNewKey(contactId) {
    const last = this.#silentNewKeys.get(contactId);
    if (last !== undefined && this.#now() - last < SILENT_NEW_KEY_WINDOW_MS) return false;
    this.#silentNewKeys.set(contactId, this.#now());
    return true;
  }

  #isCarried(lane, payload) {
    return lane.capabilities.handshake === 'records' ? payload instanceof Uint8Array : typeof payload === 'string';
  }

  async #keyChangeArrived(contact, offer) {
    const payloadOffer = this.#storedPending(contact, this.#capsOf(contact).handshake === 'records'
      ? encodeOfferRecord(offer) : encodeHandshakeJson({ offer }));
    if (contact.keyChangeAccepted === true && !isHandshakeComplete(contact)) {
      if (contact.keysKeepChanging === true) return;
      await this.#updateContact(contact, { keysKeepChanging: true });
      this.emit('keyChanged', { contactId: contact.id });
      return;
    }
    if (offerKeyId(offer) === this.#pendingChangeId(contact)) return;
    await this.#updateContact(contact, { pendingTheirOffer: payloadOffer });
    this.#dropMedia(contact.id);
    this.#cutVaultSend(contact.id, 'KEY_CHANGE_PENDING');
    this.#deviceFiles.cut(contact.id);
    if (contact.ownDevice === true) await this.#mirror.cut(contact.id);
    this.emit('keyChanged', { contactId: contact.id });
    if (contact.ownDevice === true) this.emit('mirrorChanged', { contactId: contact.id });
  }

  async #replaceForgedFirstReply(contact) {
    const updated = await this.#updateContact(contact, {
      ...(await regenerateContactIdentity(contact)), verified: false, pendingTheirOffer: null, peerConfirmed: false,
    });
    await this.#sendKey(updated);
  }

  async #onHandshake(lane, { ref, payload }) {
    const contact = await this.#contactByRef(lane, ref);
    if (!contact || !this.#onLane(lane, contact)) return;
    if (waitsForIdentity(contact)) return;
    const badCode = lane.capabilities.handshake === 'records' ? 'BAD_KEY_PACKET' : 'BAD_KEY_MESSAGE';
    let offer;
    let ciphertext;
    let result;
    let replacedBy = null;
    try {
      if (!this.#isCarried(lane, payload)) throw new Error('wrong carrier');
      ({ offer, ciphertext } = decodeHandshakePayload(payload));
      const awaitingOffer = handshakeState(contact) === HANDSHAKE_STATES.AWAITING_OFFER;
      const replaced = offer ? await replacedPeerKeyOf(contact, offer) : null;
      if (replaced !== null && (!awaitingOffer || replaced === REPLACED_BY.REFUSED_CHANGE)) {
        replacedBy = replaced;
        throw new HandshakeError('STALE_OFFER');
      }
      if (isUnaskedFirstOffer(contact, { offer, ciphertext })) return;
      let applied = payload;
      if (ciphertext && this.#corruptRepliesSpent(contact.id)) {
        if (!offer) return;
        applied = encodeHandshakeJson({ offer });
      }
      result = await applyHandshakePayload(contact, applied, { now: this.#now(), ...this.#chainOption() });
    } catch (error) {
      const code = error instanceof HandshakeError ? error.code : null;
      if (code === 'CORRUPT_REPLY' && offer && handshakeState(contact) === HANDSHAKE_STATES.AWAITING_OFFER
        && this.#maySilentlyMakeNewKey(contact.id)) {
        this.#warn({ code: 'NEW_KEY_MADE', contactId: contact.id });
        await this.#replaceForgedFirstReply(contact);
        return;
      }
      if (code === 'CORRUPT_REPLY') this.#noteCorruptReply(contact.id);
      if (QUIET_HANDSHAKE_CODES.has(code)) return;
      if (code === 'STALE_OFFER') {
        const notice = this.#keyNotice(contact.id, OLD_KEY_NOTICE[replacedBy] ?? HANDSHAKE_WARNINGS.STALE_OFFER);
        if (notice) this.#warn({ code: notice, contactId: contact.id });
        return;
      }
      this.#warn({ code: HANDSHAKE_WARNINGS[code] ?? badCode, contactId: contact.id });
      return;
    }
    if (result.confirmation === PEER_CONFIRMATION.MISMATCH) this.#warn({ code: 'KEY_CONFIRMATION_MISMATCH', contactId: contact.id });

    const replyWanted = offer?.replyWanted === true;
    if (result.keyChange) {
      await this.#keyChangeArrived(contact, offer);
      return;
    }

    const changes = { ...result.patch };
    const completedByConfirmation = ciphertext?.confirmation === true && !isHandshakeComplete(contact) && isHandshakeComplete({ ...contact, ...changes });
    const peerConfirmed = result.confirmation === PEER_CONFIRMATION.CONFIRMED || completedByConfirmation;
    if (peerConfirmed && contact.peerConfirmed !== true) changes.peerConfirmed = true;
    if (isHandshakeComplete({ ...contact, ...changes }) && (contact.keyChangeAccepted || contact.keysKeepChanging)) {
      changes.keyChangeAccepted = false;
      changes.keysKeepChanging = false;
    }
    const updated = Object.keys(changes).length > 0 ? await this.#updateContact(contact, changes) : contact;
    if (!isHandshakeComplete(contact) && isHandshakeComplete(updated)) this.emit('handshake', { contactId: contact.id });
    const derivedOnConfirmation = ciphertext?.confirmation === true && typeof result.patch.expectedConfirmTag === 'string';
    if (replyWanted || derivedOnConfirmation) await this.#sendKey(updated);
    await this.#flush(updated);
  }

  send(contactId, text) {
    return this.#run(async () => {
      if (typeof text !== 'string' || text.length === 0) throw new Error('Nothing to send.');
      if (isRouteFrame(text) || isMirrorFrame(text)) throw new Error('That text cannot be sent.');
      return this.#enqueue(await this.#contact(contactId), text, { anyRoute: true });
    });
  }

  sendReaction(contactId, target, gesture) {
    return this.#run(async () => {
      const refused = 'This network has no reactions.';
      if (!this.#someLane('reactions')) throw new Error(refused);
      if (gesture !== null && !GESTURES.includes(gesture)) throw new Error('That is not a reaction this app knows.');
      let frame;
      try {
        frame = encodeReaction({ target, gesture });
      } catch {
        throw new Error('That reaction does not point at a message.');
      }
      const contact = await this.#contact(contactId);
      this.#requireCapability(this.#capsOf(contact), 'reactions', refused);
      const { localId, status } = await this.#enqueue(contact, frame, { keep: false });
      this.#keepReaction(contact, 'out', { target, gesture }, this.#now());
      this.emit('reaction', {
        contactId: contact.id, target, gesture, self: true,
      });
      return { localId, status };
    });
  }

  async #imageContact(contactId) {
    const refused = 'This network carries no images.';
    if (!this.#allLanes().some((lane) => lane.imageMaxBytes !== null)) throw new Error(refused);
    const contact = await this.#contact(contactId);
    if (this.#laneOf(contact)?.imageMaxBytes === null) throw new Error(refused);
    return { contact, lane: this.#liveLaneOf(contact) };
  }

  sendImage(contactId, bytes, { expiring } = {}) {
    return this.#run(async () => {
      const { contact, lane } = await this.#imageContact(contactId);
      if (!isHandshakeComplete(contact)) throw new Error('The handshake with this contact is not complete yet.');
      const lifetime = imageLifetime(retentionOf(contact), expiring);
      const chosen = { expiring: lifetime !== NO_LIFETIME };
      const sentAt = Math.floor(this.#now() / 1000);
      const sentPlace = { lifetime, timestampSeconds: sentAt, expiresAt: lifetime === NO_LIFETIME ? 0 : sentAt + lifetime };
      if (lane.media) {
        const prepared = await lane.media.prepare(bytes);
        await this.#enqueue(contact, prepared.announce, { keep: false, lifetime });
        lane.media.hold(contact.id, prepared);
        this.#noteShownPlace(contact.id, prepared.id, sentPlace, { mime: decodeAnnounce(prepared.announce).mime, bytes: bytes.slice() }, { out: true });
        await this.#keepSent(contact, lane, decodeAnnounce(prepared.announce), async () => prepared.blob, lifetime);
        return { id: prepared.id, ...chosen };
      }
      const { id, announce, pieces } = imageFrames(bytes, lane.imageMaxBytes, { pieceBytes: lane.pieceBytes });
      const total = pieces.length;
      await this.#queueText(contact, announce, { keep: false, lifetime });
      const frame = decodeAnnounce(announce);
      this.#noteShownPlace(contact.id, id, sentPlace, { mime: frame.mime, bytes: bytes.slice() }, { out: true });
      await this.#keepSent(contact, lane, frame, () => sealMedia(frame.k, { mime: frame.mime, bytes }), lifetime);
      for (const [i, piece] of pieces.entries()) {
        const { localId } = await this.#queueText(contact, piece, { keep: false, lifetime });
        this.#pendingPieces.set(localId, {
          contactId: contact.id, id, sent: i + 1, total,
        });
      }
      this.#flush(contact).catch(() => {});
      return { id, total, ...chosen };
    });
  }

  sealImage(contactId, historyId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      const entry = this.#history.find((m) => m.id === historyId && m.c === contact.id && m.g === undefined && m.i);
      if (!entry) throw new VaultError('NOT_AVAILABLE', 'No such image.');
      return this.#sealKept(entry);
    });
  }

  sealShownImage(contactId, imageId) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      const kept = this.#keptImage(contact.id, imageId);
      if (kept?.i.cell !== undefined && !pastEnd(kept, this.#now())) return this.#sealKept(kept);
      const shown = this.#shownImages.get(this.#shownKey(contact.id, imageId));
      if (!shown?.image) throw new VaultError('NOT_AVAILABLE', 'That image is not shown.');
      return this.#sealPlaintext(shown.image, shown.place);
    });
  }

  resetExpiringKeys() {
    return this.#run(async () => {
      if (this.#deadlines) {
        try {
          await this.#deadlines.reset({ headExists: true });
        } catch (error) {
          if (notNow(error)) throw Object.assign(new Error(RESET_NOT_NOW_TEXT), { code: NOT_NOW });
          throw error;
        }
        this.#deadlineEffective = await this.#deadlines.effective();
        await this.#store.advanceStoredChains(this.#now(), this.#chainOption());
      } else {
        if (!this.#ring) throw new Error('This profile has no key ring.');
        await this.#ring.reset();
        await this.#ring.tend(this.#now());
        await this.#store.advanceStoredChains(this.#now(), this.#chainOption());
      }
      this.#wipeWaitingImages(() => true);
      this.#forget((m) => m.i?.s !== undefined);
      for (const [key, { place }] of [...this.#shownImages]) if (place.cls !== null) this.#dropShown(key);
      await this.#saveHistory();
      if (this.#deadlines) await this.#retryInbox();
    });
  }

  #exportSubject(contact, { historyId, imageId } = {}) {
    const entry = this.#history.find((m) => m.c === contact.id && m.g === undefined && m.i
      && (historyId !== undefined ? m.id === historyId : m.i.id === imageId));
    if (entry) {
      if (pastEnd(entry, this.#now())) throw new VaultError('NOT_AVAILABLE', 'That image is not kept.');
      return {
        id: entry.i.id, entry, expiring: entry.i.s !== undefined, own: entry.d === 'out', allowed: entry.i.o === 1,
      };
    }
    const shown = historyId === undefined ? this.#shownImages.get(this.#shownKey(contact.id, imageId)) : undefined;
    if (!shown) throw new VaultError('NOT_AVAILABLE', 'No such image.');
    return {
      id: imageId, shown, expiring: shown.place.cls !== null, own: shown.out, allowed: shown.exportable,
    };
  }

  allowExport(contactId, ref) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      const subject = this.#exportSubject(contact, ref);
      if (subject.expiring) throw new VaultError('EXPIRING', "An expiring image can't be exported.");
      if (!subject.own) throw new VaultError('NOT_EXPORTABLE', 'Only the sender of an image can allow its export.');
      await this.#enqueue(contact, encodeExport({ id: subject.id }), { keep: false, lifetime: NO_LIFETIME });
      if (subject.entry && this.#history.includes(subject.entry) && subject.entry.i.o !== 1) {
        subject.entry.i = { ...subject.entry.i, o: 1 };
        await this.#saveHistory();
      }
      return { id: subject.id };
    });
  }

  askExport(contactId, ref) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      const subject = this.#exportSubject(contact, ref);
      if (subject.expiring) throw new VaultError('EXPIRING', "An expiring image can't be exported.");
      if (subject.own || subject.allowed) throw new VaultError('NOT_AVAILABLE', 'There is nothing to ask for this image.');
      const key = this.#shownKey(contact.id, subject.id);
      if (this.#exportAsksSent.has(key)) throw new VaultError('ALREADY_ASKED', 'You already asked for this image.');
      await this.#enqueue(contact, encodeExportRequest({ id: subject.id }), { keep: false, lifetime: NO_LIFETIME });
      this.#exportAsksSent.add(key);
      return { id: subject.id };
    });
  }

  exportImage(contactId, ref) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      const subject = this.#exportSubject(contact, ref);
      if (subject.expiring) throw new VaultError('EXPIRING', "An expiring image can't be exported.");
      if (!subject.own && !subject.allowed) throw new VaultError('NOT_EXPORTABLE', 'The sender has not allowed export of this image.');
      const { entry } = subject;
      if (entry?.i.cell !== undefined) {
        const blob = await this.#session.imageCells?.read(entry.i.cell, entry.i.z);
        const key = await this.#imageKey(entry);
        if (!blob || !key) throw new VaultError('NOT_AVAILABLE', 'That image is not kept.');
        const { mime, bytes } = await openMedia(key, blob);
        return { mime, bytes };
      }
      const record = subject.shown ?? this.#shownImages.get(this.#shownKey(contact.id, subject.id));
      if (!record?.image || record.place.cls !== null || record.out !== subject.own) throw new VaultError('NOT_AVAILABLE', 'That image is not shown.');
      return { mime: record.image.mime, bytes: record.image.bytes.slice() };
    });
  }

  keepInVault(contactId, { historyId, imageId } = {}) {
    return this.#run(async () => {
      const contact = await this.#contact(contactId);
      const entry = this.#history.find((m) => m.c === contact.id && m.g === undefined && m.i
        && (historyId !== undefined ? m.id === historyId : m.i.id === imageId));
      if (!entry || entry.i.cell === undefined || pastEnd(entry, this.#now())) throw new VaultError('NOT_AVAILABLE', 'That image is not kept.');
      if (entry.i.s !== undefined) throw new VaultError('EXPIRING', 'An expiring image can\'t be kept in the Vault.');
      if (!this.#session.vault) throw new VaultError('NOT_AVAILABLE', 'The Vault is not open.');
      const blob = await this.#session.imageCells.read(entry.i.cell, entry.i.z);
      const key = await this.#imageKey(entry);
      if (!blob || !key) throw new VaultError('NOT_AVAILABLE', 'That image is not kept.');
      const image = await openMedia(key, blob);
      try {
        return await this.#session.vault.add({
          mime: image.mime, bytes: image.bytes, w: entry.i.w, h: entry.i.h, at: this.#now(), exportable: mayLeave(entry),
        });
      } catch (error) {
        if (error?.code === 'VAULT_FULL') throw new VaultError('VAULT_FULL', error.message);
        throw error;
      } finally {
        image.bytes.fill(0);
      }
    });
  }

  vaultFiles() {
    return this.#run(async () => (this.#session.vault ? this.#session.vault.list() : []));
  }

  deviceFiles() {
    return this.#run(async () => {
      const names = new Map((await this.#contacts()).map((contact) => [contact.id, contact.name]));
      return this.#deviceFiles.list().map(({
        id, contactId, mime, bytes,
      }) => ({
        id, contactId, name: names.get(contactId) ?? '', mime, bytes,
      }));
    });
  }

  acceptDeviceFile(id) {
    return this.#run(async () => {
      if (!this.#session.vault) throw new VaultError('NOT_AVAILABLE', 'The Vault is not open.');
      const file = this.#deviceFiles.get(id);
      if (!file) throw new VaultError('NOT_AVAILABLE', 'No such waiting file.');
      let vaultId;
      try {
        vaultId = await this.#session.vault.add({
          mime: file.mime, bytes: file.bytes, w: file.w, h: file.h, at: this.#now(), exportable: file.exportable,
        });
      } catch (error) {
        if (error?.code === 'VAULT_FULL') throw new VaultError('VAULT_FULL', error.message);
        throw error;
      }
      this.#deviceFiles.remove(id);
      return vaultId;
    });
  }

  discardDeviceFile(id) {
    return this.#run(async () => {
      this.#deviceFiles.remove(id);
    });
  }

  vaultImage(id) {
    return this.#run(async () => this.#vaultRead(id));
  }

  removeFromVault(id) {
    return this.#run(async () => {
      if (!this.#session.vault) throw new VaultError('NOT_AVAILABLE', 'The Vault is not open.');
      await this.#session.vault.remove(id);
    });
  }

  sealVaultImage(id) {
    return this.#run(async () => {
      const image = await this.#vaultRead(id);
      try {
        return await this.#sealPlaintext(image, NON_EXPIRING_PLACE);
      } finally {
        image.bytes.fill(0);
      }
    });
  }

  describeDeviceCard(cardText) {
    return this.#run(async () => {
      let card;
      try {
        card = parseDeviceCard(cardText);
      } catch (error) {
        if (error instanceof SealError) throw new VaultError('BAD_CARD', error.message);
        throw error;
      }
      return { fingerprint: await deviceFingerprint(card), label: card.label, purpose: card.purpose };
    });
  }

  vaultDevices() {
    return this.#run(async () => {
      if (!this.#session.vault) return [];
      const devices = [];
      for (const { name, card, at } of await this.#session.vault.devices()) {
        let parsed;
        try {
          parsed = parseDeviceCard(card);
        } catch {
          continue;
        }
        devices.push({
          name, fingerprint: await deviceFingerprint(parsed), label: parsed.label, purpose: parsed.purpose, at,
        });
      }
      return devices;
    });
  }

  addVaultDevice(name, cardText, { replace = false } = {}) {
    return this.#run(async () => {
      if (!this.#session.vault) throw new VaultError('NOT_AVAILABLE', 'The Vault is not open.');
      let card;
      try {
        card = parseDeviceCard(cardText);
      } catch (error) {
        if (error instanceof SealError) throw new VaultError('BAD_CARD', error.message);
        throw error;
      }
      if (card.publicKey.crv !== SEALABLE_CARD_CURVE) throw new VaultError('OLDER_VERSION', new SealError('OLDER_VERSION').message);
      const fingerprint = await deviceFingerprint(card);
      const existing = (await this.#session.vault.devices()).find((d) => d.name === name);
      if (existing && !replace) {
        let previous = null;
        try {
          previous = await deviceFingerprint(parseDeviceCard(existing.card));
        } catch {
          previous = null;
        }
        throw Object.assign(new VaultError('DEVICE_EXISTS', `A device named ${name} is already in the Vault.`), { fingerprint, previous });
      }
      try {
        await this.#session.vault.addDevice({
          name, card: cardText, at: this.#now(), replace,
        });
      } catch (error) {
        if (error?.code) throw new VaultError(error.code, error.message);
        throw error;
      }
      return { fingerprint };
    });
  }

  removeVaultDevice(name) {
    return this.#run(async () => {
      if (!this.#session.vault) throw new VaultError('NOT_AVAILABLE', 'The Vault is not open.');
      try {
        await this.#session.vault.removeDevice(name);
      } catch (error) {
        if (error?.code) throw new VaultError(error.code, error.message);
        throw error;
      }
    });
  }

  sealVaultImageFor(vaultId, name) {
    return this.#run(async () => {
      if (!this.#session.vault) throw new VaultError('NOT_AVAILABLE', 'The Vault is not open.');
      const device = (await this.#session.vault.devices()).find((d) => d.name === name);
      if (!device) throw new VaultError('NO_SUCH_DEVICE', 'No such device.');
      await this.#exportableVaultFile(vaultId);
      const image = await this.#vaultRead(vaultId);
      try {
        return await sealVaultFileFor({ card: device.card, mime: image.mime, bytes: image.bytes });
      } finally {
        image.bytes.fill(0);
      }
    });
  }

  async #exportableVaultFile(id) {
    if (!this.#session.vault) throw new VaultError('NOT_AVAILABLE', 'The Vault is not open.');
    const file = (await this.#session.vault.list()).find((f) => f.id === id);
    if (!file) throw new VaultError('NOT_AVAILABLE', 'No such Vault file.');
    if (file.exportable !== true) throw new VaultError('NOT_EXPORTABLE', 'The sender has not allowed export of this file.');
  }

  exportVaultImage(vaultId) {
    return this.#run(async () => {
      await this.#exportableVaultFile(vaultId);
      return this.#vaultRead(vaultId);
    });
  }

  async #vaultRead(id) {
    if (!this.#session.vault) throw new VaultError('NOT_AVAILABLE', 'The Vault is not open.');
    try {
      return await this.#session.vault.read(id);
    } catch (error) {
      if (error?.code === 'NO_SUCH_FILE') throw new VaultError('NOT_AVAILABLE', error.message);
      throw error;
    }
  }

  openSealedFile(file) {
    return this.#run(async () => {
      const largest = isChunkedBody(file?.[5]) ? VAULT_CHUNKED_MEMORY_MAX_BYTES : VAULT_FILE_MAX_BYTES;
      if (!(file instanceof Uint8Array) || file.length < 1 || file.length > largest) throw new VaultError('TOO_LARGE');
      if (!this.#historyKey) throw new VaultError('WRONG_VAULT');
      let opened;
      try {
        opened = await openVaultFile({
          historyKey: this.#historyKey, ...this.#chainOption(), file, now: this.#now(),
        });
      } catch (error) {
        if (error?.code === 'CORRUPT' && readVaultHeader(file).cls !== null) throw new VaultError('EXPIRED');
        throw error;
      }
      const { mime, bytes, expiresAt } = opened;
      return { mime, bytes, expiresAt: expiresAt === 0 ? null : expiresAt * 1000 };
    });
  }

  #container() {
    if (!this.#session.container) throw new VaultError('NOT_AVAILABLE', 'The store is not open.');
    return this.#session.container;
  }

  #inStore(fn) {
    return this.#run(async () => {
      try {
        return await fn(this.#container());
      } catch (error) {
        throw storeError(error);
      }
    });
  }

  storeFiles() {
    return this.#run(async () => (this.#session.container ? this.#session.container.list() : []));
  }

  addToStore({
    mime, title, size, read,
  } = {}) {
    return this.#inStore(async (container) => {
      if (!VAULT_MIME_TYPES.includes(mime)) throw new VaultError('BAD_TYPE');
      if (!Number.isSafeInteger(size) || size < 1 || typeof read !== 'function') throw new VaultError('BAD_FILE');
      const magic = STORE_MAGIC[mime];
      if (size < magic.length || !(await readExactly(read, 0, magic.length)).every((byte, i) => byte === magic[i])) throw new VaultError('BAD_TYPE');
      return container.add({
        mime, title: storeTitle(title), size, read,
      });
    });
  }

  storeFile(id, { from = 0, to = null } = {}) {
    return this.#inStore((container) => container.read(id, { from, to }));
  }

  storeFileSize(id) {
    return this.#inStore(async (container) => {
      const entry = (await container.index()).files.find((file) => file.id === id);
      if (!entry) throw new VaultError('NOT_AVAILABLE');
      const fileKey = fromBase64(entry.k);
      try {
        const opener = createChunkOpener({
          fileKey, fileId: new Uint8Array(Buffer.from(entry.id, 'hex')), bodyBytes: entry.n, bodyKind: storedBodyKind(entry),
        });
        (await opener.open(0, await container.body(id, { from: 0, to: Math.min(entry.n, SEALED_CHUNK_BYTES) }))).fill(0);
        return opener.head().size;
      } finally {
        fileKey.fill(0);
      }
    });
  }

  removeFromStore(id) {
    return this.#inStore(async (container) => {
      const paired = (await this.#contacts()).some((c) => c.ownDevice === true);
      if (!paired || !(await container.index()).files.some((file) => file.id === id)) return container.remove(id);
      return container.saveIndex((doc) => ({
        ...doc, files: doc.files.filter((file) => file.id !== id), removed: withRemoved(doc.removed, [id]),
      }));
    });
  }

  sealStoreFile(id) {
    return this.#inStore(async (container) => {
      if (!this.#historyKey) throw new VaultError('NOT_AVAILABLE', 'The profile is not open.');
      const entry = (await container.index()).files.find((file) => file.id === id);
      if (!entry) throw new VaultError('NOT_AVAILABLE');
      const fileKey = fromBase64(entry.k);
      let header;
      try {
        header = await chunkedVaultHeader({
          historyKey: this.#historyKey, fileId: new Uint8Array(Buffer.from(entry.id, 'hex')), fileKey, bodyKind: storedBodyKind(entry),
        });
      } finally {
        fileKey.fill(0);
      }
      return (async function* pieces() {
        yield header;
        for (let from = 0; from < entry.n; from += VAULT_CHUNK_BYTES) {
          try {
            yield await container.body(id, { from, to: Math.min(entry.n, from + VAULT_CHUNK_BYTES) });
          } catch (error) {
            throw storeError(error);
          }
        }
      }());
    });
  }

  storeCard() {
    return this.#inStore(async (container) => {
      const identity = await container.identity();
      if (identity.version !== STORE_IDENTITY_VERSION) throw new VaultError('OLDER_IDENTITY');
      const offer = parseSealRecipient(await sealIdentityOffer(identity));
      const text = encodeDeviceCard({ offer, label: STORE_CARD_LABEL, purpose: [...STORE_CARD_PURPOSE] });
      return { text, fingerprint: await deviceFingerprint(parseDeviceCard(text)) };
    });
  }

  upgradeStoreIdentity() {
    return this.#inStore(async (container) => ({ version: await container.upgradeIdentity() }));
  }

  takeSealedFile({ size, read } = {}) {
    return this.#inStore(async (container) => {
      if (!Number.isSafeInteger(size) || size <= VAULT_FIXED_HEADER_BYTES || typeof read !== 'function') throw new VaultError('CORRUPT');
      if ((await container.index()).quarantine.length >= STORE_QUARANTINE_MAX) throw new VaultError('QUARANTINE_FULL');
      const fixed = await readExactly(read, 0, VAULT_FIXED_HEADER_BYTES);
      if (fixed.subarray(VAULT_PLACE_BYTES.from, VAULT_PLACE_BYTES.to).some((byte) => byte !== 0)) throw new VaultError('EXPIRING');
      const slotKind = fixed[4];
      if (isChunkedBody(fixed[5])) {
        const headerBytes = VAULT_FIXED_HEADER_BYTES + new DataView(fixed.buffer, fixed.byteOffset, fixed.length).getUint16(VAULT_FIXED_HEADER_BYTES - 2);
        if (size <= headerBytes) throw new VaultError('CORRUPT');
        const header = await readExactly(read, 0, headerBytes);
        const { fileId, fileKey, bodyKind } = await this.#openTakenHeader(container, slotKind, header);
        try {
          const quarantineId = await container.addSealed({
            id: Buffer.from(fileId).toString('hex'), key: fileKey, n: size - headerBytes, bodyKind, read: (position, length) => read(headerBytes + position, length),
          });
          return { quarantineId };
        } finally {
          fileKey.fill(0);
        }
      }
      if (size > Math.max(VAULT_FILE_MAX_BYTES, VAULT_DEVICE_FILE_MAX_BYTES)) throw new VaultError('TOO_LARGE');
      const file = await readExactly(read, 0, size);
      const { mime, bytes } = await this.#openTakenFile(slotKind, file);
      try {
        const quarantineId = await container.add({
          mime, size: bytes.length, read: async (position, length) => bytes.slice(position, position + length), into: 'quarantine',
        });
        return { quarantineId };
      } finally {
        bytes.fill(0);
      }
    });
  }

  async #openTakenHeader(container, slotKind, header) {
    if (isRecipientSlot(slotKind)) {
      return openChunkedHeaderWith({
        identity: await container.openingIdentities(), header, argv: [...STORE_CARD_PURPOSE], now: this.#now(),
      });
    }
    if (!this.#historyKey) throw new VaultError('WRONG_VAULT');
    return openChunkedHeader({ historyKey: this.#historyKey, header });
  }

  async #openTakenFile(slotKind, file) {
    if (isRecipientSlot(slotKind)) {
      return openVaultFileWith({
        identity: await this.#container().openingIdentities(), file, argv: [...STORE_CARD_PURPOSE], now: this.#now(),
      });
    }
    if (!this.#historyKey) throw new VaultError('WRONG_VAULT');
    return openVaultFile({
      historyKey: this.#historyKey, ...this.#chainOption(), file, now: this.#now(),
    });
  }

  quarantined() {
    return this.#run(async () => {
      if (!this.#session.container) return [];
      return (await this.#session.container.index()).quarantine.map(({
        id, mime, n, at,
      }) => ({
        id, mime, bytes: n, at,
      }));
    });
  }

  acceptQuarantined(id) {
    return this.#inStore((container) => container.saveIndex((draft) => {
      const at = draft.quarantine.findIndex((entry) => entry.id === id);
      if (at < 0) throw new VaultError('NOT_AVAILABLE');
      if (draft.files.some((file) => file.id === id)) throw new VaultError('EXISTS');
      const [entry] = draft.quarantine.splice(at, 1);
      draft.files.push(entry);
    }));
  }

  discardQuarantined(id) {
    return this.#inStore((container) => container.saveIndex((draft) => {
      const at = draft.quarantine.findIndex((entry) => entry.id === id);
      if (at < 0) throw new VaultError('NOT_AVAILABLE');
      draft.quarantine.splice(at, 1);
    }));
  }

  async #sealKept(entry) {
    if (entry.i.cell === undefined || pastEnd(entry, this.#now())) throw new VaultError('NOT_AVAILABLE', 'That image is no longer kept.');
    const blob = await this.#session.imageCells?.read(entry.i.cell, entry.i.z);
    const key = await this.#imageKey(entry);
    if (!blob || !key) throw new VaultError('EXPIRED');
    const image = await openMedia(key, blob);
    try {
      return await this.#sealPlaintext(image, placeOfKept(entry));
    } finally {
      image.bytes.fill(0);
    }
  }

  async #sealPlaintext({ mime, bytes }, place) {
    if (!this.#historyKey) throw new VaultError('NOT_AVAILABLE', 'The profile is not open.');
    const chain = this.#chainOption();
    if (!this.#deadlines && !chain.ring && place.cls !== null) throw new VaultError('NOT_AVAILABLE', "An expiring image can't be sealed without a key ring.");
    const { cls, slot, expiresAt } = place;
    return sealVaultFile({
      historyKey: this.#historyKey, ...chain, mime, bytes, cls, slot, expiresAt,
    });
  }

  fetchImage(contactId, id) {
    return this.#run(async () => {
      const { contact, lane } = await this.#imageContact(contactId);
      const kept = this.#keptImage(contact.id, id);
      const opens = kept?.i.cell !== undefined && !pastEnd(kept, this.#now()) && !contact.pendingTheirOffer;
      if (opens) return this.#fetchKept(contact, kept);
      if (!lane.media) return lane.inbox.fetch(contact.id, id);
      const frame = lane.media.fetchFrame(contact.id, id);
      const { status } = await this.#enqueue(contact, frame, { keep: false });
      lane.media.requested(contact.id, id);
      return { id, status };
    });
  }

  async #onFile(lane, kind, event) {
    if (kind !== 'fileOffer' && this.#transfers.owns(lane.id, event)) {
      await this.#transfers[kind](lane.id, event);
      return;
    }
    const contact = await this.#contactByRef(lane, event.ref);
    if (kind === 'fileOffer' && contact && event.id != null) {
      await this.#transfers.offer({
        laneId: lane.id, connection: lane.connection, capabilities: lane.capabilities, contact, event,
      });
      return;
    }
    if (contact && lane.media) {
      await lane.media[kind](contact, event);
      return;
    }
    if (kind === 'fileOffer') await Promise.resolve().then(() => lane.connection.fileControl(event.ref, event.file, 'cancel')).catch(() => {});
  }

  sendStoreFile(contactId, id) {
    return this.#inStore(() => this.#transfers.send(contactId, id));
  }

  storeTransfers() {
    return this.#transfers.pending();
  }

  async #enqueue(contact, text, options = {}) {
    const {
      localId, wire, kept, entry,
    } = await this.#queueText(contact, text, options);
    await this.#flush(contact);
    const waiting = this.#outbox.get(contact.id)?.some((m) => m.localId === localId) ?? false;
    return {
      localId,
      status: waiting ? 'queued' : 'sent',
      route: waiting ? null : entry.sentOn ?? null,
      historyId: kept?.id ?? null,
      ...(await this.#targetOf(contact, wire)),
    };
  }

  async #queueText(contact, text, {
    keep = true, group = null, anyRoute = false, route = null, lifetime: chosenLifetime, once = false,
  } = {}) {
    if (contact.pendingTheirOffer) {
      throw new Error(`${contact.name} sent a new key. Accept it or keep the old key first.`);
    }
    if (this.#stranded(contact)) throw Object.assign(new Error(strandedText(contact.name)), { code: 'STRANDED' });
    const driver = this.#driverOf(contact);
    if (!driver) throw new Error(NOT_RUNNING);
    const at = this.#now();
    const lifetime = group || isGroupFrameText(text) ? GROUP_MESSAGE_LIFETIME : chosenLifetime ?? lifetimeFor(retentionOf(contact));
    const { wire } = await this.#seal(contact, text, at, lifetime);
    this.#nextLocalId += 1;
    const localId = this.#nextLocalId;
    const isControlFrame = (isGroupFrameText(text) || isMediaFrameText(text) || isMirrorFrame(text)) && !group;
    const keepsCopy = keep && !isControlFrame && !group?.recorded;
    let kept = null;
    if (keepsCopy) {
      const timestampSeconds = Math.floor(at / 1000);
      const kept64 = toBase64(wire);
      const target = group ? undefined : await reactionTarget(kept64);
      const copy = await this.#sealedCopy(contact, {
        wire: kept64, text, target, at, timestampSeconds, lifetime, x: this.#expiryOf(contact, at, lifetime ? (timestampSeconds + lifetime) * 1000 : null),
      });
      kept = this.#record(contact, {
        d: 'out', ...copy, ...(target ? { target } : {}), at, ...(group ? { g: group.groupId } : {}),
      });
    }
    if (group && kept) group.recorded = true;
    if (kept && !group) this.#sentEntries.set(localId, kept);
    if (group) this.#expectGroupReceipt(contact.id, localId, text);
    const queue = this.#outbox.get(contact.id) ?? [];
    const entry = {
      localId, text: COMPACT64.encode(wire), pin: anyRoute ? null : route ?? driver.id, ...(once ? { once: true } : {}),
    };
    queue.push(entry);
    this.#outbox.set(contact.id, queue);
    return {
      localId, wire, kept, entry,
    };
  }

  async #seal(contact, text, at, lifetime) {
    try {
      return await encodeMessageWire({
        contact, message: text, now: at, lifetime, ...this.#chainOption(),
      });
    } catch (error) {
      if (notNow(error)) throw Object.assign(new Error(notNowSendText(contact.name)), { code: NOT_NOW });
      if (!(error instanceof MessageError) || error.code !== 'KEYS_UNAVAILABLE') throw error;
      const spec = CHAIN_SPECS[lifetimeClass(lifetime) ?? 'w'];
      const until = at + (spec.leadSlots + 1) * spec.slotSeconds * 1000;
      throw Object.assign(new Error(keysUnavailableText(contact.name, until, at)), { code: 'KEYS_UNAVAILABLE', until });
    }
  }

  async #targetOf(contact, wire) {
    if (!this.#capsOf(contact).reactions) return {};
    return { target: await reactionTarget(toBase64(wire)) };
  }

  #forgetDelivery(contactId) {
    this.#outbox.delete(contactId);
    this.#unconfirmed.delete(contactId);
    this.#accepted.delete(contactId);
    this.#clearRetry(contactId);
    for (const [key, receipt] of this.#receipts) if (receipt.contactId === contactId) this.#dropReceipt(key);
  }

  #flush(contact) {
    if (this.#flushing.has(contact.id)) {
      this.#flushAgain.add(contact.id);
      return Promise.resolve();
    }
    const run = this.#drain(contact).finally(() => {
      this.#flushing.delete(contact.id);
      if (this.#flushAgain.delete(contact.id) && !this.#stopping) {
        this.#store.getContact(contact.id).then((current) => current && this.#flush(current)).catch(() => {});
      }
    });
    this.#flushing.set(contact.id, run);
    return run;
  }

  async #drain(contact) {
    let current = contact;
    for (;;) {
      const queue = this.#outbox.get(current.id);
      if (this.#stopping || !queue?.length) break;
      if (!isHandshakeComplete(current) || current.pendingTheirOffer) return;
      const entry = queue[0];
      const lane = entry.pin === null ? this.#sendLane(current) : this.#lanes.get(entry.pin);
      if (!this.#reachableOn(lane, current)) return;
      const ref = lane.driver.refOf(current);
      const { localId, text } = entry;
      const chunks = splitTextRun(text, { codec: COMPACT64, unit: 'bytes', limit: lane.capabilities.maxTextBytes });
      let last;
      try {
        for (const chunk of chunks) last = await lane.connection.sendText(ref, chunk);
      } catch {
        if (!this.#stopping && lane.capabilities.storeAndForward) {
          if (!this.#retryTimers.has(current.id)) this.#warn({ code: 'SEND_FAILED', contactId: current.id });
          this.#scheduleRetry(current.id, lane.capabilities.outboxRetryMs);
        }
        return;
      }
      this.#clearRetry(current.id);
      if (this.#stopping) return;
      if (queue[0]?.localId === localId) queue.shift();
      entry.sentOn = lane.id;
      const receiptKey = `${lane.id}:${ref}:${last?.receiptId}`;
      this.#receipts.set(receiptKey, { contactId: current.id, localId });
      if (!lane.capabilities.storeAndForward && !entry.once) {
        this.#awaitReceipt(current.id, {
          localId, text, pin: entry.pin, receiptKey, sentOn: lane.id,
        });
        if (entry.pin === null) this.#watchReceipt(current, lane, receiptKey);
      }
      this.#markSent(localId, 'sent', lane.id);
      this.emit('sent', { contactId: current.id, localId, route: lane.id });
      const piece = this.#pendingPieces.get(localId);
      if (piece) {
        this.#pendingPieces.delete(localId);
        const progress = {
          contactId: piece.contactId, id: piece.id, sent: piece.sent, total: piece.total,
        };
        if (!this.#vaultSendProgress(progress)) this.emit('imageProgress', progress);
      }
      if (this.#outbox.get(current.id) !== queue) return;
      if (queue.length === 0) break;
      current = await this.#store.getContact(current.id);
      if (!current) return;
    }
    if (this.#outbox.get(current.id)?.length === 0) this.#outbox.delete(current.id);
  }

  #awaitReceipt(contactId, sent) {
    const waiting = this.#unconfirmed.get(contactId) ?? [];
    waiting.push(sent);
    if (waiting.length > MAX_UNCONFIRMED) this.#dropReceipt(waiting.shift().receiptKey);
    this.#unconfirmed.set(contactId, waiting);
  }

  #requeueUnconfirmed(contactId, laneId) {
    this.#requeueWhere(contactId, (m) => m.sentOn === laneId);
  }

  #requeueWhere(contactId, matches, pin) {
    const all = this.#unconfirmed.get(contactId);
    const waiting = all?.filter(matches) ?? [];
    if (waiting.length === 0) return;
    const kept = all.filter((m) => !matches(m));
    if (kept.length > 0) this.#unconfirmed.set(contactId, kept);
    else this.#unconfirmed.delete(contactId);
    for (const { receiptKey } of waiting) this.#dropReceipt(receiptKey);
    const queue = this.#outbox.get(contactId) ?? [];
    this.#outbox.set(contactId, [...waiting.map((m) => ({ localId: m.localId, text: m.text, pin: pin ?? m.pin })), ...queue]);
  }

  #dropReceipt(receiptKey) {
    this.#receipts.delete(receiptKey);
    clearTimeout(this.#receiptFallbacks.get(receiptKey));
    this.#receiptFallbacks.delete(receiptKey);
  }

  #relayLane(contact, sentOn) {
    if (this.#routePolicyOf(contact) !== 'auto') return null;
    return this.#routesOf(contact)
      .map((id) => this.#lanes.get(id))
      .find((other) => other && other !== sentOn && !other.failed && other.connection
        && other.capabilities.storeAndForward && other.driver.refOf(contact) !== null) ?? null;
  }

  #watchReceipt(contact, lane, receiptKey) {
    const relay = this.#relayLane(contact, lane);
    if (!relay) return;
    const contactId = contact.id;
    const timer = setTimeout(() => {
      this.#receiptFallbacks.delete(receiptKey);
      this.#handle(async () => {
        if (!this.#receipts.has(receiptKey)) return;
        this.#requeueWhere(contactId, (m) => m.receiptKey === receiptKey, relay.id);
        const current = await this.#store.getContact(contactId);
        if (current) await this.#flush(current);
      });
    }, RECEIPT_FALLBACK_MS);
    timer.unref?.();
    this.#receiptFallbacks.set(receiptKey, timer);
  }

  #scheduleRetry(contactId, delays) {
    const prior = this.#retryTimers.get(contactId);
    if (prior?.timer) return;
    const attempt = prior?.attempt ?? 0;
    const delay = delays[Math.min(attempt, delays.length - 1)];
    const timer = setTimeout(() => {
      this.#retryTimers.set(contactId, { timer: null, attempt: attempt + 1 });
      this.#handle(async () => {
        const contact = await this.#store.getContact(contactId);
        if (contact && this.#reachableOn(this.#sendLane(contact), contact)) await this.#flush(contact);
      });
    }, delay);
    timer.unref?.();
    this.#retryTimers.set(contactId, { timer, attempt });
  }

  #clearRetry(contactId, { keepStall = false } = {}) {
    const retry = this.#retryTimers.get(contactId);
    if (!retry) return;
    clearTimeout(retry.timer);
    if (keepStall) this.#retryTimers.set(contactId, { timer: null, attempt: 0 });
    else this.#retryTimers.delete(contactId);
  }

  async #onReceipt(lane, { ref, receiptId }) {
    const key = `${lane.id}:${ref}:${receiptId}`;
    const receipt = this.#receipts.get(key);
    if (!receipt) return;
    this.#dropReceipt(key);
    const waiting = this.#unconfirmed.get(receipt.contactId);
    const i = waiting?.findIndex((m) => m.receiptKey === key) ?? -1;
    if (i >= 0) waiting.splice(i, 1);
    this.#markSent(receipt.localId, 'delivered');
    this.emit('receipt', { ...receipt });
    const groupKey = `${receipt.contactId}:${receipt.localId}`;
    const groupReceipt = this.#groupReceipts.get(groupKey);
    if (groupReceipt) {
      this.#groupReceipts.delete(groupKey);
      this.emit('groupReceipt', { ...groupReceipt });
    }
  }

  #reassembler(lane, ref) {
    let joiner = lane.reassemblers.get(ref);
    if (!joiner) {
      joiner = createTextJoiner({ codec: COMPACT64, now: this.#now, timeoutMs: lane.capabilities.reassemblyTimeoutMs });
      lane.reassemblers.set(ref, joiner);
    }
    return joiner;
  }

  async #onTextThenAck(lane, { ref, text, ack }) {
    try {
      await this.#onText(lane, ref, text);
    } finally {
      if (typeof ack === 'function') ack();
    }
  }

  async #onText(lane, ref, text) {
    const contact = await this.#contactByRef(lane, ref);
    if (!contact) return;
    const result = this.#reassembler(lane, ref).add(typeof text === 'string' ? text : '');
    if (result.dropped) this.#warn({ code: 'INCOMPLETE_MESSAGE', contactId: contact.id });
    const refusal = {
      invalid: 'UNSEALED_MESSAGE', orphan: 'INCOMPLETE_MESSAGE', oversize: 'OVERSIZE_MESSAGE',
    }[result.status];
    if (refusal) this.#warn({ code: refusal, contactId: contact.id });
    if (result.status !== 'complete') return;

    let wire;
    try {
      wire = COMPACT64.decode(result.text);
    } catch {
      wire = null;
    }
    if (!wire || wire.length < SHORTEST_SEALED_WIRE_BYTES) {
      this.#warn({ code: 'UNSEALED_MESSAGE', contactId: contact.id });
      return;
    }
    const digest = createHash('sha256').update(wire).digest('hex');
    const accepted = this.#accepted.get(contact.id) ?? new Map();
    const acceptedOn = accepted.get(digest);
    if (acceptedOn !== undefined && (acceptedOn !== lane.id || !lane.capabilities.storeAndForward)) return;
    if (this.#deadlines && this.#keptOpenedHas(contact.id, wire)) return;

    const now = this.#now();
    let decoded;
    let replayCheck = null;
    try {
      decoded = await decodeMessageWire({
        contact,
        wire,
        now,
        ...this.#chainOption(),
        replay: async (cacheKey, windowSeconds) => {
          replayCheck = { cacheKey, windowSeconds };
          return false;
        },
      });
    } catch (error) {
      if (notNow(error) && this.#deadlines && await this.#keepForLater(contact, wire, now)) return;
      const refused = error instanceof MessageError && error.code !== 'MESSAGE_UNREADABLE';
      this.#warn({ code: refused ? error.code : 'UNDECRYPTABLE', contactId: contact.id });
      return;
    }
    this.#noteKeptOpened(contact.id, wire);
    await this.#receiveDecoded(lane, contact, ref, wire, decoded, replayCheck, now, { digest, accepted });
  }

  async #receiveDecoded(lane, contact, ref, wire, decoded, replayCheck, now, { digest = null, accepted = null } = {}) {
    const isImageFrame = isMediaFrameText(decoded.plaintext);
    if (!isImageFrame && replayCheck) await this.#checkReplay(contact, replayCheck, decoded.warnings, now);
    const heard = {
      ...(decoded.classIn !== contact.lastClassIn ? { lastClassIn: decoded.classIn } : {}),
      ...(contact.peerConfirmed !== true ? { peerConfirmed: true } : {}),
    };
    if (Object.keys(heard).length > 0) await this.#updateContact(contact, heard);
    const messageExpiresAt = decoded.expiresAt === null ? null : decoded.expiresAt * 1000;
    if (accepted && (!lane.capabilities.storeAndForward || this.#routesOf(contact).length > 1)) {
      accepted.delete(digest);
      accepted.set(digest, lane.id);
      if (accepted.size > MAX_ACCEPTED_REMEMBERED) accepted.delete(accepted.keys().next().value);
      this.#accepted.set(contact.id, accepted);
    }
    if (isRouteFrame(decoded.plaintext)) {
      await this.#receiveRouteOffer(contact, decoded);
      return;
    }
    if (isMirrorFrame(decoded.plaintext)) {
      await this.#receiveMirrorFrame(contact, decoded);
      return;
    }
    if (isGroupFrameText(decoded.plaintext)) {
      await this.#receiveGroupFrame(lane, contact, decoded, wire, now, this.#expiryOf(contact, now, messageExpiresAt));
      return;
    }
    if (isImageFrame) {
      await this.#receiveImageFrame(lane, contact, ref, decoded.plaintext, replayCheck?.cacheKey, {
        x: this.#expiryOf(contact, now, messageExpiresAt),
        expiring: decoded.lifetime !== NO_LIFETIME,
        message: {
          lifetime: decoded.lifetime,
          timestampSeconds: decoded.expiresAt === null ? Math.floor(now / 1000) : decoded.expiresAt - decoded.lifetime,
          expiresAt: decoded.expiresAt ?? 0,
        },
      });
      return;
    }
    if (lane.capabilities.reactions && isReactionFrame(decoded.plaintext)) {
      this.#receiveReaction(contact, decoded.plaintext, now);
      return;
    }
    const kept64 = toBase64(wire);
    const target = await reactionTarget(kept64);
    const copy = await this.#sealedCopy(contact, {
      wire: kept64,
      text: decoded.plaintext,
      warnings: decoded.warnings,
      target,
      at: now,
      x: this.#expiryOf(contact, now, messageExpiresAt),
      timestampSeconds: decoded.expiresAt === null ? Math.floor(now / 1000) : decoded.expiresAt - decoded.lifetime,
      lifetime: decoded.lifetime,
    });
    const kept = this.#record(contact, {
      d: 'in', ...copy, target, at: now, route: lane.id,
    });
    this.emit('message', {
      contactId: contact.id,
      text: safeText(decoded.plaintext),
      warnings: decoded.warnings,
      receivedAt: now,
      historyId: kept?.id ?? null,
      route: lane.id,
      ...(await this.#targetOf(contact, wire)),
    });
  }

  async #receiveMirrorFrame(contact, decoded) {
    if (!this.#isOwnDevice(contact)) return;
    if (decoded.warnings.some((w) => w.code === 'REPLAY')) return;
    const expiring = decoded.lifetime !== NO_LIFETIME;
    const answer = mirrorAnswerOf(decoded.plaintext);
    if (answer) {
      if (!expiring) await this.#vaultSendAnswered(contact, answer);
      return;
    }
    if (!this.#session.container) {
      await this.#deviceFiles.frame(contact.id, decoded.plaintext, { expiring, maxBytes: this.#laneOf(contact)?.imageMaxBytes ?? null });
      return;
    }
    await this.#mirror.frame(contact.id, decoded.plaintext, { expiring });
  }

  async #receiveRouteOffer(contact, decoded) {
    if (decoded.warnings.some((w) => w.code === 'REPLAY')) return;
    const offer = decodeRouteOffer(decoded.plaintext);
    if (!offer) {
      this.#warn({ code: 'BAD_ROUTE_OFFER', contactId: contact.id });
      return;
    }
    const lane = this.#lanes.get(offer.transport);
    const byAddress = this.#routeByAddress(lane) && !lane.failed && lane.connection;
    const parsed = byAddress ? this.#parsedAddress(lane, offer.address) : null;
    if (byAddress) {
      if (this.#carries(lane, contact) && parsed && lane.driver.refOf(contact) === parsed.ref) return;
      if (!this.#carries(lane, contact) && !parsed) {
        this.#warn({ code: 'BAD_ROUTE_OFFER', contactId: contact.id });
        return;
      }
    }
    const mine = !byAddress && contact.outgoingRouteOffer?.transport === offer.transport
      ? await this.#dropOutgoingOffer(contact)
      : contact;
    try {
      this.#newRouteLane(mine, offer.transport);
    } catch {
      this.#warn({ code: 'ROUTE_OFFER_REFUSED', contactId: contact.id });
      return;
    }
    const isAnswer = byAddress && contact.outgoingRouteOffer?.transport === offer.transport
      && !decoded.warnings.some((w) => w.code === 'TIMESTAMP_STALE');
    if (isAnswer) {
      await this.#applyRouteAnswer(lane, contact, parsed);
      return;
    }
    const held = mine.pendingRouteOffer;
    if (held?.transport === offer.transport && held?.address === offer.address) return;
    const holding = await this.#updateContact(mine, { pendingRouteOffer: offer });
    if (this.#acceptsWithoutAsking(lane, holding)) {
      try {
        await this.#acceptRouteByLink(lane, holding, offer);
        return;
      } catch {}
    }
    this.emit('routeOffered', { contactId: contact.id, transport: offer.transport });
  }

  async #applyRouteAnswer(lane, contact, { ref, address }) {
    if (await this.#contactByRef(lane, ref)) {
      this.#warn({ code: 'ROUTE_OFFER_REFUSED', contactId: contact.id });
      return;
    }
    const heldHere = contact.pendingRouteOffer?.transport === lane.id;
    await this.#addRouteByAddress(lane, contact, address, {
      outgoingRouteOffer: null, ...(heldHere ? { pendingRouteOffer: null } : {}),
    });
    this.emit('routeAdded', { contactId: contact.id, transport: lane.id });
  }

  async #receiveImageFrame(lane, contact, ref, text, cacheKey, announceOf) {
    if (contact.pendingTheirOffer) return;
    if (!this.#isOwnDevice(contact)) this.#deviceFiles.cut(contact.id);
    if (lane.media) {
      await lane.media.receive(contact, ref, text, cacheKey, announceOf);
      await this.#deviceFiles.announced(contact.id, lane.id);
    } else {
      await lane.inbox?.receive(contact.id, text, cacheKey, announceOf);
    }
  }

  #receiveReaction(contact, frame, at) {
    const reaction = decodeReaction(frame);
    if (!reaction || !isHandshakeComplete(contact) || contact.pendingTheirOffer) return;
    this.#keepReaction(contact, 'in', reaction, at);
    this.emit('reaction', {
      contactId: contact.id, target: reaction.target, gesture: reaction.gesture, self: false,
    });
  }

  #introducesByAddress(lane) {
    return lane.capabilities.groupIntroduction === 'address';
  }

  #groupTransport(group, contacts) {
    if (typeof group.transport === 'string') return group.transport;
    for (const member of group.members) {
      if (member.id === group.selfId || !member.contactId) continue;
      const contact = contacts.get(member.contactId);
      if (contact) return this.#transportOf(contact);
    }
    return null;
  }

  async #contactMap() {
    return new Map((await this.#contacts()).map((c) => [c.id, c]));
  }

  async #groupLane(group) {
    const transport = this.#groupTransport(group, await this.#contactMap());
    return this.#pickLane(transport ?? undefined);
  }

  async #groupLaneOrNull(group) {
    try {
      return await this.#groupLane(group);
    } catch {
      return null;
    }
  }

  async #groupsOnLane(lane) {
    const contacts = await this.#contactMap();
    const fallback = this.#runningLanes()[0];
    return this.#groups.groups().filter((group) => {
      const transport = this.#groupTransport(group, contacts);
      return transport === null ? lane === fallback : transport === lane.id;
    });
  }

  #halfGroups() {
    return (this.#session.groups ?? []).filter((g) => this.#inHalf(g));
  }

  #saveHalfGroups(groups) {
    const others = (this.#session.groups ?? []).filter((g) => !this.#inHalf(g));
    return this.#session.saveGroups([...others, ...groups.map((g) => ({ ...g, half: this.#half }))]);
  }

  async #startGroups() {
    this.#groups = createGroupLayer({
      getContacts: async () => (await this.#contacts()).map((c) => ({ id: c.id, name: c.name })),
      sendToContact: (contactId, text) => this.#sendGroupFrame(contactId, text),
      store: { load: () => this.#halfGroups(), save: (groups) => this.#saveHalfGroups(groups) },
      now: this.#now,
    });
    this.#groups.on('group', ({ group, invitation }) => {
      if (!invitation && group.id === this.#quietGroup) return;
      if (invitation) this.#incomingWire?.invited.push(group.id);
      this.#handle(async () => {
        const current = invitation ? this.#findGroup(group.id) ?? group : group;
        this.emit('group', { group: await this.#groupView(current), invitation: !!invitation });
      });
    });
    this.#groups.on('groupMessage', (event) => this.#onGroupMessage(event));
    this.#groups.on('groupEnded', ({ groupId, reason }) => this.#handle(async () => {
      if (this.#forget((m) => m.g === groupId)) await this.#saveHistory();
      this.emit('groupEnded', { groupId, reason });
    }));
    this.#groups.on('proposal', (event) => this.#handle(async () => {
      this.emit('groupProposal', {
        groupId: event.groupId,
        fromMemberId: event.fromMemberId,
        name: memberNameOf(event.name),
        address: typeof event.address === 'string' ? safeLine(event.address) : null,
        fromName: await this.#memberName(event.groupId, event.fromMemberId),
      });
    }));
    this.#groups.on('introduce', (event) => this.#handle(() => this.#introduce(event)));
    this.#groups.on('warning', (warning) => this.#handle(async () => {
      this.#warn({ ...warning, group: true, ...(await this.#warningContext(warning)) });
    }));
    await this.#groups.start();
  }

  async #sendGroupFrame(contactId, text) {
    const contact = await this.#contact(contactId);
    return this.#enqueue(contact, text, { group: this.#outgoingGroup, route: await this.#groupRouteOf(contact, text) });
  }

  async #groupRouteOf(contact, text) {
    const group = (this.#outgoingGroup && this.#findGroup(this.#outgoingGroup.groupId)) ?? this.#frameGroup(text);
    const transport = group ? this.#groupTransport(group, await this.#contactMap()) : null;
    if (transport === null) return null;
    if (!this.#routesOf(contact).includes(transport)) throw new Error(CROSS_NETWORK);
    return transport;
  }

  async #keepGroupTransport(groupId, transport) {
    this.#quietGroup = groupId;
    try {
      await this.#groups.setGroupTransport(groupId, transport);
    } catch {
      return;
    } finally {
      this.#quietGroup = null;
    }
  }

  #expectGroupReceipt(contactId, localId, text) {
    const groups = this.#groups.groups();
    const frame = decodeGroupFrame(text, groups);
    const member = groups.find((g) => g.id === frame?.g)?.members.find((m) => m.contactId === contactId);
    if (frame?.k !== 'msg' || !member) return;
    this.#groupReceipts.set(`${contactId}:${localId}`, { groupId: frame.g, n: frame.n, memberId: member.id });
    if (this.#groupReceipts.size > MAX_GROUP_RECEIPTS) this.#groupReceipts.delete(this.#groupReceipts.keys().next().value);
  }

  async #warningContext({ contactId, memberId, groupId }) {
    if (contactId) return { contactId };
    const name = memberId ? await this.#memberName(groupId, memberId) : null;
    return name ? { memberName: name } : {};
  }

  #findGroup(groupId) {
    return this.#groups.groups().find((g) => g.id === groupId) ?? null;
  }

  async #memberName(groupId, memberId) {
    const member = this.#findGroup(groupId)?.members.find((m) => m.id === memberId);
    if (!member) return null;
    const contact = member.contactId ? await this.#store.getContact(member.contactId) : null;
    return contact?.name ?? memberNameOf(member.name);
  }

  #memberLinks(contact, groupDriver, groupLane) {
    if (!contact) return groupDriver?.capabilities.presence ? { online: false } : { ready: false };
    if (groupLane) {
      const reachable = this.#reachableOn(groupLane, contact);
      return groupLane.capabilities.presence ? { online: reachable } : { ready: reachable && isHandshakeComplete(contact) };
    }
    if (this.#capsOf(contact).presence) return { online: this.#isReachable(contact) };
    return { ready: this.#isReachable(contact) && isHandshakeComplete(contact) };
  }

  async #groupView(group) {
    const contacts = await this.#contactMap();
    const transport = this.#groupTransport(group, contacts);
    const groupDriver = this.#drivers.get(transport) ?? this.#runningLanes()[0]?.driver ?? this.#drivers.values().next().value;
    const self = group.members.find((m) => m.id === group.selfId);
    return {
      id: group.id,
      name: safeLine(group.name),
      invitePolicy: group.invitePolicy,
      rev: group.rev,
      isOwner: group.selfId === group.ownerId,
      invitation: self?.status === 'pending',
      transport: transport === null ? null : safeLine(transport),
      members: group.members.map((m) => {
        const contact = m.contactId ? contacts.get(m.contactId) ?? null : null;
        const onGroupLane = !!contact && transport !== null && this.#routesOf(contact).includes(transport);
        return {
          id: m.id,
          name: contact?.name ?? memberNameOf(m.name),
          self: m.id === group.selfId,
          owner: m.id === group.ownerId,
          status: m.status,
          ...shownFields((contact && !onGroupLane ? this.#driverOf(contact) : groupDriver)?.contactView(contact) ?? {}),
          paired: !!contact || m.id === group.selfId,
          introduced: m.introduced === true && !contact?.verified,
          ...this.#memberLinks(contact, groupDriver, onGroupLane ? this.#lanes.get(transport) : null),
        };
      }),
    };
  }

  #groupCall(fn) {
    return this.#run(async () => {
      try {
        return await fn();
      } catch (error) {
        if (error?.name === 'GroupFrameError') throw new Error(groupErrorText(error));
        throw error;
      }
    });
  }

  groups() {
    return this.#run(async () => Promise.all(this.#groups.groups().map((g) => this.#groupView(g))));
  }

  createGroup(name, invitePolicy = this.#groupInvitePolicy, transport = undefined) {
    return this.#groupCall(async () => {
      const lane = transport === undefined || transport === null ? this.#onlyLane() : this.#pickLane(transport);
      return this.#groupView(await this.#groups.createGroup({
        name: String(name ?? '').trim(), invitePolicy: invitePolicy ?? this.#groupInvitePolicy, transport: lane?.id,
      }));
    });
  }

  #onlyLane() {
    return this.#lanes.size === 1 ? this.#lanes.values().next().value : null;
  }

  inviteToGroup(groupId, contactId) {
    return this.#groupCall(async () => {
      const group = this.#findGroup(groupId);
      const contact = group ? await this.#contactOrNull(contactId) : null;
      if (contact) {
        const transport = this.#groupTransport(group, await this.#contactMap());
        if (transport === null) await this.#groups.setGroupTransport(groupId, this.#transportOf(contact));
        else if (!this.#routesOf(contact).includes(transport)) throw new Error(CROSS_NETWORK);
      }
      return this.#groupView(await this.#groups.invite(groupId, contactId));
    });
  }

  acceptGroupInvite(groupId) {
    return this.#groupCall(async () => {
      const group = this.#findGroup(groupId);
      if (!group) throw new GroupFrameError('NO_SUCH_GROUP');
      const lane = await this.#groupLane(group);
      if (group.transport === undefined) await this.#keepGroupTransport(groupId, lane.id);
      if (!this.#introducesByAddress(lane)) return this.#acceptWithLinks(lane, groupId);
      return this.#groupView(await this.#groups.acceptInvite(groupId, { address: await lane.connection.address() }));
    });
  }

  async #acceptWithLinks(lane, groupId) {
    const group = this.#findGroup(groupId);
    if (!group) throw new GroupFrameError('NO_SUCH_GROUP');
    if (group.members.find((m) => m.id === group.selfId)?.status !== 'pending') throw new GroupFrameError('NOT_INVITED');
    const made = [];
    try {
      for (const member of group.members) {
        if (member.id === group.selfId || member.id === group.ownerId) continue;
        await this.#requireRoom();
        const { link, fields } = await lane.connection.createInvitation();
        const contact = await this.#keep(lane, await this.#newContact(lane, memberNameOf(member.name), { ...fields, introducedBy: groupId }), null);
        made.push({ memberId: member.id, contactId: contact.id, link });
      }
      await this.#groups.acceptInvite(groupId, {
        address: GROUP_LINK_ADDRESS,
        links: Object.fromEntries(made.map((m) => [m.memberId, m.link])),
      });
    } catch (error) {
      for (const m of made) await this.#store.deleteContact(m.contactId);
      throw error;
    }
    for (const m of made) await this.#bindMember(groupId, m.memberId, m.contactId);
    return this.#groupView(this.#findGroup(groupId));
  }

  declineGroupInvite(groupId) {
    return this.#groupCall(() => this.#groups.declineInvite(groupId));
  }

  leaveGroup(groupId) {
    return this.#groupCall(async () => {
      await this.#groups.leave(groupId);
    });
  }

  removeFromGroup(groupId, memberId) {
    return this.#groupCall(async () => this.#groupView(await this.#groups.remove(groupId, memberId)));
  }

  setGroupInvitePolicy(groupId, invitePolicy) {
    return this.#groupCall(async () => this.#groupView(await this.#groups.setInvitePolicy(groupId, invitePolicy)));
  }

  proposeToGroup(groupId, {
    contactId, name, address, link,
  } = {}) {
    return this.#groupCall(async () => {
      const group = this.#findGroup(groupId);
      if (!group) throw new GroupFrameError('NO_SUCH_GROUP');
      const lane = await this.#groupLane(group);
      let proposedName = name;
      let proposed = address ?? link;
      if (contactId !== undefined && contactId !== null) {
        if (!this.#introducesByAddress(lane)) throw new Error('Give a link to propose someone in this group.');
        const contact = await this.#contact(contactId);
        if (!this.#carries(lane, contact)) throw new Error(CROSS_NETWORK);
        proposedName = contact.name;
        proposed = lane.driver.shareableAddress?.(contact) ?? null;
        if (!proposed) throw new Error('This contact was added without an address to share. Give their address instead.');
      }
      const clean = this.#introducesByAddress(lane) ? lane.connection.parseAddress(proposed).address : validLink(proposed);
      await this.#groups.propose(groupId, { name: memberNameOf(proposedName), address: clean });
    });
  }

  sendGroup(groupId, text) {
    return this.#groupCall(async () => {
      this.#outgoingGroup = { groupId, recorded: false };
      let result;
      try {
        result = await this.#groups.send(groupId, text);
      } finally {
        this.#outgoingGroup = null;
      }
      return {
        n: result.n, sent: result.sent.length, failed: result.failed.length, unreachable: result.unreachable.length,
      };
    });
  }

  groupHistory(groupId) {
    return this.#run(async () => {
      const group = this.#findGroup(groupId);
      if (!group) throw new Error(groupErrorText({ code: 'NO_SUCH_GROUP' }));
      const contacts = new Map((await this.#contacts()).map((c) => [c.id, c]));
      const lines = [];
      const unreadable = new Set();
      const now = this.#now();
      for (const m of this.#history) {
        if (m.g !== groupId || pastEnd(m, now)) continue;
        const contact = contacts.get(m.c);
        try {
          const wire = fromBase64(m.w);
          const plaintext = m.d === 'in'
            ? (await decodeMessageWire({ contact, wire, now: m.at, ...this.#chainOption() })).plaintext
            : (await openSentMessageWire({ contact, wire, now: this.#now(), ...this.#chainOption() })).plaintext;
          const frame = decodeGroupFrame(plaintext, [group]);
          if (frame?.k !== 'msg') throw new Error('not a group message');
          lines.push({
            id: m.id,
            kind: m.d === 'in' ? 'in' : 'out',
            text: safeText(frame.t),
            at: m.at,
            from: m.d === 'in' ? contact.name : null,
            ...(m.d === 'in' ? {} : { status: 'sent' }),
          });
        } catch (error) {
          if (notNow(error)) {
            lines.push({
              id: m.id, kind: m.d === 'in' ? 'in' : 'out', text: NOT_OPENABLE_NOW_TEXT, notNow: true, at: m.at, from: m.d === 'in' ? contact.name : null,
              ...(m.d === 'in' ? {} : { status: 'sent' }),
            });
            continue;
          }
          unreadable.add(m);
        }
      }
      if (unreadable.size > 0 && this.#forget((m) => unreadable.has(m))) await this.#saveHistory();
      return lines;
    });
  }

  #frameGroup(text) {
    try {
      const groups = this.#groups.groups();
      const frame = decodeGroupFrame(text, groups);
      return groups.find((g) => g.id === frame?.g) ?? null;
    } catch {
      return null;
    }
  }

  async #receiveGroupFrame(lane, contact, decoded, sealedWire, at, x) {
    if (decoded.warnings.some((w) => w.code === 'REPLAY')) {
      this.#warn({ code: 'REPLAY', group: true, contactId: contact.id });
      return;
    }
    const group = this.#frameGroup(decoded.plaintext);
    const transport = group ? this.#groupTransport(group, await this.#contactMap()) : null;
    if (transport !== null && transport !== lane.id) {
      this.#warn({
        code: 'CROSS_NETWORK', group: true, groupId: group.id, contactId: contact.id,
      });
      return;
    }
    const wire = {
      contact, w: toBase64(sealedWire), at, x, invited: [],
    };
    this.#incomingWire = wire;
    try {
      await this.#groups.receive(contact.id, decoded.plaintext);
    } finally {
      this.#incomingWire = null;
    }
    for (const groupId of wire.invited) await this.#keepGroupTransport(groupId, lane.id);
  }

  #onGroupMessage(event) {
    const wire = this.#incomingWire;
    const kept = wire ? this.#record(wire.contact, {
      d: 'in', w: wire.w, at: wire.at, x: wire.x, g: event.groupId,
    }) : null;
    this.#handle(async () => {
      this.emit('groupMessage', {
        groupId: event.groupId,
        memberId: event.memberId,
        name: (await this.#memberName(event.groupId, event.memberId)) ?? INTRODUCED_NAME_FALLBACK,
        introduced: event.introduced,
        text: safeText(event.text),
        receivedAt: wire?.at ?? this.#now(),
        historyId: kept?.id ?? null,
      });
    });
  }

  async #bindMember(groupId, memberId, contactId) {
    try {
      await this.#groups.bindMember(groupId, memberId, contactId);
    } catch {
      this.#warn({ code: 'LINK_FAILED', group: true, groupId });
    }
  }

  async #introduce(event) {
    const group = this.#findGroup(event.groupId);
    const lane = group ? await this.#groupLaneOrNull(group) : null;
    if (!lane) {
      if (group) this.#warn({ code: 'LINK_FAILED', group: true, groupId: event.groupId });
      return;
    }
    await (this.#introducesByAddress(lane) ? this.#introduceByAddress(lane, event) : this.#introduceByLink(lane, event));
  }

  async #introduceByAddress(lane, {
    groupId, memberId, name, address, initiate,
  }) {
    const member = this.#findGroup(groupId)?.members.find((m) => m.id === memberId);
    if (!member || member.contactId || address !== member.address) return;
    let parsed;
    try {
      parsed = lane.connection.parseAddress(address);
    } catch {
      this.#warn({ code: 'BAD_GROUP_ADDRESS', group: true, groupId });
      return;
    }
    let contact = await this.#contactByRef(lane, parsed.ref);
    if (!contact && (initiate || lane.requests.has(parsed.ref))) {
      try {
        contact = await this.#addFriend(lane, parsed.address, memberNameOf(name), { introducedBy: groupId });
      } catch {
        this.#warn({ code: 'LINK_FAILED', group: true, groupId });
        return;
      }
    }
    if (!contact) return;
    await this.#bindMember(groupId, memberId, contact.id);
  }

  async #introduceByLink(lane, {
    groupId, memberId, name, address, initiate,
  }) {
    if (!initiate || address === GROUP_LINK_ADDRESS) return;
    const member = this.#findGroup(groupId)?.members.find((m) => m.id === memberId);
    if (!member || member.contactId || address === member.address) return;
    let contact;
    try {
      await this.#requireRoom();
      const { fields } = await lane.connection.connect(validLink(address));
      contact = await this.#keep(lane, await this.#newContact(lane, memberNameOf(name), { ...fields, introducedBy: groupId }), null);
    } catch {
      this.#warn({ code: 'LINK_FAILED', group: true, groupId });
      return;
    }
    await this.#bindMember(groupId, memberId, contact.id);
  }

  async #expectedMember(lane, request) {
    for (const group of await this.#groupsOnLane(lane)) {
      const self = group.members.find((m) => m.id === group.selfId);
      if (self?.status !== 'active') continue;
      for (const member of group.members) {
        if (member.id === group.selfId || member.contactId || !member.address) continue;
        let ref = null;
        try {
          ({ ref } = lane.connection.parseAddress(member.address));
        } catch {
          continue;
        }
        if (ref === request) {
          return {
            groupId: group.id, memberId: member.id, name: member.name, address: member.address,
          };
        }
      }
    }
    return null;
  }

  async #reintroduceUnboundMembers(lane) {
    for (const group of await this.#groupsOnLane(lane)) {
      const self = group.members.find((m) => m.id === group.selfId);
      if (self?.status !== 'active') continue;
      for (const member of group.members) {
        if (member.id === group.selfId || member.contactId || !member.address) continue;
        await this.#introduce({
          groupId: group.id, memberId: member.id, name: member.name, address: member.address, initiate: true,
        });
      }
    }
  }

  async #checkReplay(contact, { cacheKey, windowSeconds }, warnings, now) {
    if (!(await this.#store.checkAndRecordReplay(contact.id, cacheKey, windowSeconds, Math.floor(now / 1000)))) return;
    const hidden = warnings.findIndex((w) => w.code === 'HIDDEN_CHARACTERS');
    warnings.splice(hidden === -1 ? warnings.length : hidden, 0, { code: 'REPLAY' });
  }
}

export function buildEngine({
  session, drivers, switchedOff = [], now = () => Date.now(), groupInvitePolicy = 'owner-contacts', retentionDefault = DEFAULT_RETENTION,
  routePolicyDefault = DEFAULT_ROUTE_POLICY, acceptSimplexOffer = 'ask', firstFallback = 'silent', acceptTransfer = null, notices = false, mintLater = false, cut = null,
} = {}) {
  if (!session?.store) throw new Error('startEngine: session is required');
  if (!FIRST_FALLBACKS.includes(firstFallback)) throw new Error('startEngine: firstFallback is ask or silent');
  if (!ROUTE_POLICIES.includes(routePolicyDefault)) throw new Error('startEngine: routePolicyDefault is tox, simplex or auto');
  if (!OFFER_ANSWERS.includes(acceptSimplexOffer)) throw new Error('startEngine: acceptSimplexOffer is ask or auto');
  if (typeof retentionDefault !== 'string' || !Object.hasOwn(RETENTION_MS, retentionDefault)) {
    throw new Error('startEngine: retentionDefault is off, 1h, 1d, 1w or forever');
  }
  if (acceptTransfer !== null && typeof acceptTransfer !== 'function') throw new Error('startEngine: acceptTransfer is a function');
  if (!Array.isArray(drivers) || drivers.length === 0) throw new Error('startEngine: at least one switched-on driver is needed');
  if (!Array.isArray(switchedOff)) throw new Error('startEngine: switchedOff is a list of drivers');
  const ids = [...drivers, ...switchedOff].map((d) => d?.id);
  if (ids.some((id) => typeof id !== 'string') || new Set(ids).size !== ids.length) throw new Error('startEngine: every driver needs its own id');
  const engine = new Engine({
    session, drivers, switchedOff, now, groupInvitePolicy, retentionDefault, routePolicyDefault, acceptSimplexOffer, firstFallback, acceptTransfer, notices, mintLater,
  });
  if (cut?.aborted) engine.cutConnections();
  cut?.addEventListener('abort', () => engine.cutConnections(), { once: true });
  return engine;
}

export async function startBuiltEngine(engine) {
  try {
    await engine.start();
  } catch (err) {
    const stopError = await engine.stop().then(() => null, (failure) => failure);
    throw stopError?.fatal === true ? stopError : err;
  }
  return engine;
}

export async function startEngine(options) {
  return startBuiltEngine(buildEngine(options));
}
