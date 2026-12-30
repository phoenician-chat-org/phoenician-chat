import {
  applyHandshakePayload, contactSafetyNumber, createContactRecord, handshakeState, HANDSHAKE_STATES, isHandshakeComplete,
  mintContactIdentity, needsContactIdentity, PEER_CONFIRMATION, regenerateContactIdentity, shareHandshakePayload, shareHandshakeRecords,
} from '../core/contact.js';
import { decodeMessageWire, encodeMessageWire } from '../core/message.js';
import { equalBytes, fromBase64, utf8Bytes } from '../lib/bytes.js';
import { KEM_KEY_ID_BYTES } from '../lib/crypto.js';
import { MAX_MESSAGE_BYTES, MAX_WIRE_BYTES, MESSAGE_LIFETIMES, messageCacheKey, NO_LIFETIME } from '../lib/envelope.js';
import { decodeHandshakePayload, encodeHandshakeJson } from '../lib/keyExchange.js';
import { createPartJoiner, isHandshakePart, splitHandshakeRecord } from '../lib/parts.js';
import { fail, PhoenicianError, requireOptions, withPublicErrors } from './errors.js';
import { changeIdOf, HISTORY_MATCH, historyAfterAccept, historyAfterNewKeys, historyAfterReject, historyMatch } from './keyHistory.js';
import {
  clockHasJumped, nextKeyDropAt, requireClockPastFirstKeyDay, requireNoClockJump, requireSendClockNotBehind, withoutDueKeys,
} from './keyTimes.js';
import { pendingOffer, readRecord } from './record.js';
import { createReplyLimits } from './replyLimits.js';
import { wasSeen, withSeen } from './seenMessages.js';

export { PhoenicianError };

const NAME_KEPT_BY_CALLER = '';
const MAX_HANDSHAKE_CHARS = 16_384;
const KEY_CHANGE_ANSWERS = Object.freeze(['accept', 'reject']);
const PUBLIC_STATES = Object.freeze({
  [HANDSHAKE_STATES.NEW]: 'new',
  [HANDSHAKE_STATES.OFFERED]: 'in-progress',
  [HANDSHAKE_STATES.AWAITING_OFFER]: 'in-progress',
  [HANDSHAKE_STATES.COMPLETE]: 'complete',
});
const WARNINGS = Object.freeze({ TIMESTAMP_STALE: 'sent-long-ago', TIMESTAMP_FUTURE: 'sent-in-future', HIDDEN_CHARACTERS: 'characters-replaced' });
const OPEN_CODES = Object.freeze({ EXPIRED: 'EXPIRED', UNSUPPORTED_FRAME: 'UNSUPPORTED' });
const NEW_EXCHANGE = Object.freeze({ pendingTheirOffer: null, keyChangeAccepted: false, keysKeepChanging: false, peerConfirmed: false });

const withoutSpaces = (text) => text.replace(/\s/g, '');
const outcome = (status, fields) => Object.freeze({ status, reply: false, keyChange: null, ...fields });
const ignored = (reason) => outcome('ignored', { reason });
const lifetimeName = (seconds) => Object.keys(MESSAGE_LIFETIMES).find((name) => MESSAGE_LIFETIMES[name] === seconds) ?? null;
const inMs = (seconds) => (seconds === null ? null : seconds * 1000);

async function waitingChangeId(record) {
  const offer = pendingOffer(record);
  return offer === null ? null : changeIdOf(offer);
}

async function saveCopy(save, record, extra = {}) {
  try {
    await save(structuredClone(record), extra);
  } catch {
    fail('SAVE_FAILED');
  }
}

function isSentToMyKey(ciphertext, record) {
  return ciphertext !== null && equalBytes(ciphertext.to, fromBase64(record.myKemKeyHash).slice(0, KEM_KEY_ID_BYTES));
}

function mayTakeReplacedKey(record, ciphertext) {
  const state = handshakeState(record);
  return state === HANDSHAKE_STATES.AWAITING_OFFER || (state === HANDSHAKE_STATES.NEW && isSentToMyKey(ciphertext, record));
}

async function requireValidReply(record, { offer, ciphertext }) {
  await applyHandshakePayload({ ...record, theirPublicKey: null }, encodeHandshakeJson({ offer, ciphertext }));
}

class Contact {
  #record;
  #changeId;
  #save;
  #lastCall = Promise.resolve();
  #isClosed = false;
  #joiner = createPartJoiner({ now: () => Date.now() });
  #unsavedJoin = null;
  #limits = createReplyLimits();
  #offersWithValidReply = new Set();

  constructor(record, changeId, save) {
    this.#record = record;
    this.#changeId = changeId;
    this.#save = save;
  }

  info() {
    return this.#inTurn(() => {
      const record = this.#record;
      const isComplete = isHandshakeComplete(record);
      return Object.freeze({
        id: record.id,
        state: PUBLIC_STATES[handshakeState(record)],
        verified: isComplete && this.#changeId === null && record.verified === true,
        keyChange: this.#changeId,
        needsNewKeys: record.keysKeepChanging === true,
        handshakeOwed: !isComplete || record.peerConfirmed !== true,
      });
    });
  }

  handshakeTexts(options = {}) {
    return this.#inTurn(async () => {
      const { maxChars } = requireOptions(options);
      if (maxChars === undefined) return [await shareHandshakePayload(this.#record)];
      if (!Number.isSafeInteger(maxChars)) fail('BAD_ARGUMENT');
      const { offer, ciphertext } = await shareHandshakeRecords(this.#record);
      const replyParts = ciphertext === null ? [] : await splitHandshakeRecord(ciphertext, maxChars);
      return [...replyParts, ...await splitHandshakeRecord(offer, maxChars)];
    });
  }

  receiveHandshake(text) {
    return this.#inTurnWithClockCheck(async () => {
      if (typeof text !== 'string') fail('BAD_ARGUMENT');
      if (text.length > MAX_HANDSHAKE_CHARS) fail('NOT_PARSEABLE');
      requireClockPastFirstKeyDay();
      const trimmed = text.trim();
      return isHandshakePart(trimmed) ? this.#receivePart(trimmed) : this.#receiveWhole(trimmed);
    });
  }

  answerKeyChange(changeId, answer) {
    return this.#inTurnWithClockCheck(async () => {
      if (typeof changeId !== 'string' || !KEY_CHANGE_ANSWERS.includes(answer)) fail('BAD_ARGUMENT');
      if (this.#changeId === null) fail('NO_KEY_CHANGE');
      if (this.#changeId !== changeId) fail('KEY_CHANGE_REPLACED');
      return answer === 'accept' ? this.#acceptKeyChange() : this.#rejectKeyChange();
    });
  }

  replaceMyKeys() {
    return this.#inTurnWithClockCheck(async () => {
      const replacedPeerKeys = await historyAfterNewKeys(this.#record);
      await this.#startWithNewKeys({ replacedPeerKeys });
      return Object.freeze({ reply: true });
    });
  }

  safetyNumber() {
    return this.#inTurn(async () => {
      this.#requireSettledKeys();
      const { digits } = await contactSafetyNumber(this.#record);
      return Object.freeze({ digits });
    });
  }

  markVerified(digits) {
    return this.#inTurnWithClockCheck(async () => {
      if (typeof digits !== 'string') fail('BAD_ARGUMENT');
      this.#requireSettledKeys();
      const expected = await contactSafetyNumber(this.#record);
      if (withoutSpaces(digits) !== withoutSpaces(expected.digits)) return false;
      await this.#commit({ verified: true });
      return true;
    });
  }

  seal(text, options = {}) {
    return this.#inTurnWithClockCheck(async () => {
      const { lifetime = null } = requireOptions(options);
      if (typeof text !== 'string' || text === '' || (lifetime !== null && !Object.hasOwn(MESSAGE_LIFETIMES, lifetime))) fail('BAD_ARGUMENT');
      if (utf8Bytes(text).length > MAX_MESSAGE_BYTES) fail('TOO_LONG');
      this.#requireSettledKeys();
      const lifetimeSeconds = lifetime === null ? NO_LIFETIME : MESSAGE_LIFETIMES[lifetime];
      requireSendClockNotBehind(this.#record, lifetimeSeconds);
      await this.#dropDueKeys();
      const now = Date.now();
      const { wire } = await encodeMessageWire({ contact: this.#record, message: text, lifetime: lifetimeSeconds, now });
      const expiresAt = lifetime === null ? null : (Math.floor(now / 1000) + lifetimeSeconds) * 1000;
      return Object.freeze({ bytes: wire, id: await messageCacheKey(wire), expiresAt });
    });
  }

  open(bytes) {
    const wire = bytes instanceof Uint8Array ? new Uint8Array(bytes.subarray(0, MAX_WIRE_BYTES + 1)) : null;
    return this.#inTurnWithClockCheck(async () => {
      if (wire === null) fail('BAD_ARGUMENT');
      if (!isHandshakeComplete(this.#record)) fail('NOT_READY');
      await this.#dropDueKeys();
      const opened = await this.#openWire(wire);
      const id = await messageCacheKey(wire);
      if (wasSeen(this.#record, id)) return Object.freeze({ repeated: true, id });
      const message = Object.freeze({
        repeated: false,
        type: 'text',
        id,
        text: opened.plaintext,
        lifetime: lifetimeName(opened.lifetime),
        expiresAt: inMs(opened.expiresAt),
        sentAt: opened.sentAt,
        warnings: Object.freeze(opened.warnings.map(({ code }) => WARNINGS[code]).filter(Boolean)),
      });
      const replayCache = withSeen(this.#record, id, Math.floor(Date.now() / 1000));
      await this.#commit({ replayCache, lastClassIn: opened.classIn, peerConfirmed: true }, { message });
      return message;
    });
  }

  dropOldKeys() {
    return this.#inTurnWithClockCheck(async () => {
      await this.#dropDueKeys();
      return nextKeyDropAt(this.#record);
    });
  }

  confirmClock() {
    return this.#inTurn(() => this.#dropDueKeys());
  }

  close() {
    this.#lastCall = this.#lastCall.then(() => {
      this.#isClosed = true;
      this.#record = null;
      this.#unsavedJoin = null;
    });
    return this.#lastCall;
  }

  #inTurn(task) {
    const result = this.#lastCall.then(() => withPublicErrors(() => {
      if (this.#isClosed) fail('CLOSED');
      return task();
    }));
    this.#lastCall = result.then(() => {}, () => {});
    return result;
  }

  #inTurnWithClockCheck(task) {
    return this.#inTurn(() => {
      requireNoClockJump(this.#record);
      return task();
    });
  }

  async #commit(fields, extra = {}) {
    const changed = { ...this.#record, ...fields };
    requireNoClockJump(changed);
    const next = await withoutDueKeys(changed);
    const changeId = await waitingChangeId(next);
    await saveCopy(this.#save, next, extra);
    if (next.myKemKeyHash !== this.#record.myKemKeyHash) {
      this.#limits.forgetBadReplies();
      this.#offersWithValidReply.clear();
    }
    this.#record = next;
    this.#changeId = changeId;
  }

  async #dropDueKeys() {
    const next = await withoutDueKeys(this.#record);
    if (next === this.#record) return;
    await saveCopy(this.#save, next);
    this.#record = next;
  }

  async #startWithNewKeys(fields) {
    await this.#commit({ ...await regenerateContactIdentity(this.#record), ...NEW_EXCHANGE, ...fields });
  }

  async #openWire(wire) {
    try {
      return await decodeMessageWire({ contact: this.#record, wire });
    } catch (error) {
      return fail(OPEN_CODES[error?.code] ?? 'UNREADABLE');
    }
  }

  #requireSettledKeys() {
    if (!isHandshakeComplete(this.#record)) fail('NOT_READY');
    if (this.#changeId !== null) fail('KEY_CHANGE_PENDING');
  }

  async #receivePart(part) {
    if (this.#unsavedJoin?.lastPart === part) return this.#receiveJoined(this.#unsavedJoin);
    const { text, have, need } = await this.#joiner.add(part);
    if (text !== null) return this.#receiveJoined({ lastPart: part, text });
    if (have === need) fail('NOT_PARSEABLE');
    return outcome('need-parts', { have, need });
  }

  async #receiveJoined(join) {
    this.#unsavedJoin = null;
    try {
      return await this.#receiveWhole(join.text);
    } catch (error) {
      if (error?.code === 'SAVE_FAILED') this.#unsavedJoin = join;
      throw error;
    }
  }

  async #receiveWhole(text) {
    const { offer, ciphertext } = decodeHandshakePayload(text);
    if (ciphertext === null || !this.#limits.hasTooManyBadReplies()) return this.#take({ offer, ciphertext });
    if (offer === null) return ignored('too-many-bad-replies');
    const result = await this.#take({ offer, ciphertext: null });
    return result.status === 'unchanged' ? ignored('too-many-bad-replies') : result;
  }

  async #take({ offer, ciphertext }) {
    const match = offer === null ? null : await historyMatch(this.#record, offer);
    if (match === HISTORY_MATCH.REJECTED) return ignored('rejected-key');
    let applied;
    try {
      if (match === HISTORY_MATCH.REPLACED && !await this.#mayTakeReplacedKey({ offer, ciphertext })) return ignored('old-key');
      applied = await applyHandshakePayload(this.#record, encodeHandshakeJson({ offer, ciphertext }));
    } catch (error) {
      return this.#refused(error, offer);
    }
    if (applied.keyChange !== null) return this.#keyChangeArrived(offer);
    return this.#applied(applied, { offer, ciphertext });
  }

  async #mayTakeReplacedKey({ offer, ciphertext }) {
    const record = this.#record;
    if (mayTakeReplacedKey(record, ciphertext)) return true;
    if (!isSentToMyKey(ciphertext, record)) return false;
    const offerId = await changeIdOf(offer);
    if (offerId === this.#changeId || this.#offersWithValidReply.has(offerId)) return true;
    if (handshakeState(record) !== HANDSHAKE_STATES.OFFERED) return false;
    await requireValidReply(record, { offer, ciphertext });
    this.#offersWithValidReply.add(offerId);
    return true;
  }

  async #refused(error, offer) {
    if (error?.code === 'STALE_OFFER') return ignored('old-key');
    if (error?.code === 'STALE_REPLY') return ignored('old-reply');
    if (error?.code !== 'CORRUPT_REPLY') throw error;
    const tookBadFirstReply = offer !== null && handshakeState(this.#record) === HANDSHAKE_STATES.AWAITING_OFFER;
    if (tookBadFirstReply && this.#limits.mayStartOver()) {
      await this.#startWithNewKeys();
      this.#limits.noteStartedOver();
      return outcome('started-over', { reply: true });
    }
    this.#limits.noteBadReply();
    throw error;
  }

  async #keyChangeArrived(offer) {
    const record = this.#record;
    if (record.keyChangeAccepted === true && !isHandshakeComplete(record)) {
      if (record.keysKeepChanging !== true) await this.#commit({ keysKeepChanging: true });
      return outcome('keys-keep-changing');
    }
    if (await changeIdOf(offer) !== this.#changeId) await this.#commit({ pendingTheirOffer: encodeHandshakeJson({ offer }) });
    return outcome('key-changed', { keyChange: this.#changeId });
  }

  async #applied({ patch, confirmation }, { offer, ciphertext }) {
    const before = this.#record;
    const isComplete = isHandshakeComplete({ ...before, ...patch });
    const completedByConfirmation = isComplete && !isHandshakeComplete(before) && ciphertext?.confirmation === true;
    const peerIsDone = completedByConfirmation || confirmation === PEER_CONFIRMATION.CONFIRMED;
    const fields = { ...patch };
    if (peerIsDone && before.peerConfirmed !== true) fields.peerConfirmed = true;
    if (isComplete && before.keyChangeAccepted === true) fields.keyChangeAccepted = false;
    if (isComplete && before.keysKeepChanging === true) fields.keysKeepChanging = false;

    const isChanged = Object.keys(fields).length > 0;
    if (isChanged) await this.#commit(fields);

    const reply = offer?.replyWanted === true || completedByConfirmation;
    if (confirmation === PEER_CONFIRMATION.MISMATCH) return outcome('mismatch', { reply });
    if (isChanged) return outcome(isComplete ? 'complete' : 'applied', { reply });
    return outcome('unchanged', { reply: reply || (peerIsDone && this.#limits.takeHourlyConfirmation()) });
  }

  async #acceptKeyChange() {
    const record = this.#record;
    const payload = encodeHandshakeJson({ offer: pendingOffer(record) });
    const { patch } = await applyHandshakePayload(record, payload, { acceptKeyChange: true });
    const replacedPeerKeys = await historyAfterAccept(record);
    await this.#commit({ ...patch, ...NEW_EXCHANGE, keyChangeAccepted: true, replacedPeerKeys });
    return Object.freeze({ reply: true });
  }

  async #rejectKeyChange() {
    const record = this.#record;
    const replacedPeerKeys = await historyAfterReject(record, pendingOffer(record));
    await this.#commit({ pendingTheirOffer: null, replacedPeerKeys });
    return Object.freeze({ reply: false });
  }
}

function saveFrom(options) {
  const { save } = requireOptions(options);
  return typeof save === 'function' ? save : fail('BAD_ARGUMENT');
}

export function createContact(options) {
  return withPublicErrors(async () => {
    const save = saveFrom(options);
    const record = await createContactRecord(NAME_KEPT_BY_CALLER);
    await saveCopy(save, record);
    return new Contact(record, null, save);
  });
}

async function withOwnKeys(record) {
  if (!needsContactIdentity(record)) return record;
  return { ...record, ...await mintContactIdentity(record), ...NEW_EXCHANGE };
}

export function loadContact(savedRecord, options) {
  return withPublicErrors(async () => {
    const save = saveFrom(options);
    const saved = await readRecord(savedRecord);
    const usable = await withOwnKeys(saved);
    const current = clockHasJumped(usable) ? usable : await withoutDueKeys(usable);
    const changeId = await waitingChangeId(current);
    if (current !== saved) await saveCopy(save, current);
    return new Contact(current, changeId, save);
  });
}
