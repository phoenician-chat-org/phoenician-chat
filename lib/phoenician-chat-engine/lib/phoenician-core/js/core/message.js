import { importMessageKey, sealMessage, openMessage, MESSAGE_OVERHEAD_BYTES } from '../lib/crypto.js';
import {
  CHAIN_SPECS, CLASSES, advanceClassChains, messageKeyFor, trialOrder, slotAt, keyDeletionTime,
  advanceSealedClassChains, sealedMessageKey, sealedSendKey, chainMode, assertChainMode, CHAIN_FORMAT,
} from '../lib/chain.js';
import { DEADLINE_KEY, DEADLINE_NOT_NOW, RING_NOT_READY, RingNotReadyError } from '../lib/deadline.js';
import { INBOX_OPENED, INBOX_KEEP, INBOX_LOST, openedTooLate } from '../lib/inbox.js';
import { safeText } from '../lib/text.js';
import {
  buildPayload, parsePayload, randomBelow, lifetimeClass, isMessageLifetime, checkExpiry, NO_LIFETIME, FRAME_TYPE_MESSAGE,
  checkFreshness, DEFAULT_FRESHNESS_WINDOW_SECONDS, messageCacheKey, MAX_WIRE_BYTES,
} from '../lib/envelope.js';
import {
  encodeGlyphs, decodeGlyphs, countPhoenicianGlyphs, addNaturalSpacing, SEPARATORS,
} from '../lib/phoenician.js';
import { MAX_MESSAGE_GLYPHS } from '../lib/parts.js';
import { isLegacyContact, isHandshakeComplete, isPendingSeed, DEFAULT_LAST_CLASS_IN } from './contact.js';

const SEPARATOR_BY_PREFERENCE = { glyph: SEPARATORS.GLYPH, space: SEPARATORS.SPACE, none: SEPARATORS.NONE };

export function separatorFor(preference) {
  return SEPARATOR_BY_PREFERENCE[preference] ?? SEPARATORS.GLYPH;
}

export const MESSAGE_FORMAT = 'v5';

const MESSAGE_ERRORS = {
  MESSAGE_UNREADABLE: 'message failed authentication (wrong contact, too old, or it was altered or not copied completely)',
  UNSUPPORTED_FRAME: 'message needs a newer version of this app',
  LIFETIME_MISMATCH: 'message does not match its lifetime',
  EXPIRED: 'message expired before it was opened',
  KEYS_UNAVAILABLE: 'no key to send in this lifetime yet',
};

export class MessageError extends Error {
  constructor(code, message = MESSAGE_ERRORS[code]) {
    super(message);
    this.name = 'MessageError';
    this.code = code;
  }
}

function assertReady(contact, keys = null) {
  if (keys && isPendingSeed(contact)) throw new RingNotReadyError(null);
  if (isLegacyContact(contact)) {
    throw Object.assign(new Error(`${contact.name} still uses an older key format - re-handshake with them first`), { code: 'KEY_FORMAT_OLD' });
  }
  if (!isHandshakeComplete(contact)) {
    throw Object.assign(new Error(`the handshake with ${contact.name} isn't complete yet`), { code: 'HANDSHAKE_INCOMPLETE' });
  }
}

function keyChooser({ ring = null, keys = null }) {
  const sealed = chainMode({ ring, keys });
  return {
    sealed,
    async advance(chains, now) {
      assertChainMode(chains, sealed);
      const nowSeconds = Math.floor(now / 1000);
      if (!sealed) return (await advanceClassChains(chains, nowSeconds, ring)).chains;
      try {
        return (await advanceSealedClassChains(chains, nowSeconds, keys)).chains;
      } catch (error) {
        if (error?.code === RING_NOT_READY) throw new RingNotReadyError(null);
        throw error;
      }
    },
    async sendKey(chain, cls) {
      if (!sealed) return messageKeyFor(chain, chain.epoch, CHAIN_SPECS[cls], ring);
      const result = await sealedSendKey(chain, chain.epoch, CHAIN_SPECS[cls], keys);
      if (result.status === DEADLINE_NOT_NOW) throw new RingNotReadyError(null);
      return result.status === DEADLINE_KEY ? result.key : null;
    },
    async openKey(chain, cls, slot) {
      if (!sealed) return { key: await messageKeyFor(chain, slot, CHAIN_SPECS[cls], ring), notNow: false };
      const result = await sealedMessageKey(chain, slot, CHAIN_SPECS[cls], keys);
      return { key: result.status === DEADLINE_KEY ? result.key : null, notNow: result.status === DEADLINE_NOT_NOW };
    },
  };
}

function assertLifetime(lifetime) {
  if (!isMessageLifetime(lifetime)) throw Object.assign(new RangeError(`invalid message lifetime ${lifetime}`), { code: 'BAD_LIFETIME' });
}

export function keyLifeEnd(timestampSeconds, lifetime) {
  assertLifetime(lifetime);
  const spec = CHAIN_SPECS[lifetimeClass(lifetime)];
  return keyDeletionTime(slotAt(timestampSeconds, spec), spec);
}

async function sealUnderChains(chains, payload, cls, now, chooser) {
  const chain = (await chooser.advance(chains, now))[cls];
  const keyBytes = await chooser.sendKey(chain, cls);
  if (!keyBytes) throw new MessageError('KEYS_UNAVAILABLE');
  try {
    return await sealMessage(await importMessageKey(keyBytes, 'encrypt'), payload);
  } finally {
    if (chooser.sealed) keyBytes.fill(0);
  }
}

async function openInOrder(current, wire, order, chooser) {
  if (wire.length <= MESSAGE_OVERHEAD_BYTES) throw Object.assign(new Error('message is too short to be complete'), { code: 'MESSAGE_TOO_SHORT' });
  let notNow = false;
  for (const { class: cls, slot } of order) {
    const { key: keyBytes, notNow: later } = await chooser.openKey(current[cls], cls, slot);
    notNow ||= later;
    if (!keyBytes) continue;
    let payload;
    try {
      payload = await openMessage(await importMessageKey(keyBytes, 'decrypt'), wire);
    } catch {
      continue;
    } finally {
      if (chooser.sealed) keyBytes.fill(0);
    }
    return { payload, classIn: cls, slot };
  }
  if (notNow) throw new RingNotReadyError(null);
  throw new MessageError('MESSAGE_UNREADABLE');
}

async function openUnderChains(chains, wire, lastClass, now, chooser) {
  const current = await chooser.advance(chains, now);
  const firstClass = CLASSES.includes(lastClass) ? lastClass : DEFAULT_LAST_CLASS_IN;
  return openInOrder(current, wire, trialOrder(current, firstClass), chooser);
}

function checkOpened({ payload, classIn, slot }) {
  const parsed = parsePayload(payload);
  if (parsed.frameType !== FRAME_TYPE_MESSAGE) throw new MessageError('UNSUPPORTED_FRAME');
  if (lifetimeClass(parsed.lifetime) !== classIn) throw new MessageError('LIFETIME_MISMATCH');
  return { ...parsed, classIn, slot };
}

async function openChecked(chains, wire, lastClass, now, chooser) {
  return checkOpened(await openUnderChains(chains, wire, lastClass, now, chooser));
}

function assertWireBounds(wire) {
  if (!(wire instanceof Uint8Array)) throw Object.assign(new Error('wire must be a Uint8Array'), { code: 'BAD_WIRE' });
  if (wire.length > MAX_WIRE_BYTES) throw Object.assign(new Error('too long to be a single message'), { code: 'MESSAGE_TOO_LONG' });
}

function assertGlyphBounds(text) {
  if (countPhoenicianGlyphs(text) > MAX_MESSAGE_GLYPHS) {
    throw Object.assign(new Error('too long to be a single message'), { code: 'MESSAGE_TOO_LONG' });
  }
}

export async function encodeMessageWire({
  contact, message, now = Date.now(), randomBelow: rand = randomBelow, lifetime = NO_LIFETIME, ring = null, keys = null,
}) {
  const chooser = keyChooser({ ring, keys });
  assertReady(contact, keys);
  assertLifetime(lifetime);
  const payload = buildPayload(message, Math.floor(now / 1000), rand, { lifetime });
  return { wire: await sealUnderChains(contact.fsSend, payload, lifetimeClass(lifetime), now, chooser), format: MESSAGE_FORMAT };
}

export async function encodeMessage({
  contact, message, separator = SEPARATORS.GLYPH, now = Date.now(), randomBelow: rand = randomBelow, lifetime = NO_LIFETIME, ring = null, keys = null,
}) {
  const { wire, format } = await encodeMessageWire({ contact, message, now, randomBelow: rand, lifetime, ring, keys });
  return { glyphs: addNaturalSpacing(encodeGlyphs(wire, rand), separator), format };
}

export async function decodeMessage({
  contact, text, now = Date.now(), replay, lastClassIn = contact.lastClassIn, ring = null, keys = null,
}) {
  chainMode({ ring, keys });
  assertReady(contact, keys);
  assertGlyphBounds(text);
  return decodeMessageWire({ contact, wire: decodeGlyphs(text), now, replay, lastClassIn, ring, keys });
}

export async function decodeMessageWire({
  contact, wire, now = Date.now(), replay, lastClassIn = contact.lastClassIn, ring = null, keys = null,
}) {
  const chooser = keyChooser({ ring, keys });
  assertReady(contact, keys);
  assertWireBounds(wire);
  return finishDecode(wire, await openChecked(contact.fsReceive, wire, lastClassIn, now, chooser), now, replay);
}

const REPLAY_WINDOW_SECONDS = Math.max(DEFAULT_FRESHNESS_WINDOW_SECONDS, ...CLASSES.map((cls) => {
  const spec = CHAIN_SPECS[cls];
  return (spec.graceSlots + spec.aheadSlots + 2) * spec.slotSeconds;
}));

async function finishDecode(wire, { timestampSeconds, lifetime, message, classIn }, now, replay) {
  const { expired, expiresAt } = checkExpiry(timestampSeconds, lifetime, Math.floor(now / 1000));
  if (expired) throw new MessageError('EXPIRED');

  const warnings = [];

  const freshness = checkFreshness(timestampSeconds, Math.floor(now / 1000));
  if (freshness.status === 'future') {
    warnings.push({ code: 'TIMESTAMP_FUTURE' });
  } else if (freshness.status === 'stale') {
    warnings.push({ code: 'TIMESTAMP_STALE', days: Math.floor(freshness.ageSeconds / 86400) });
  }

  if (replay) {
    const isReplay = await replay(await messageCacheKey(wire), REPLAY_WINDOW_SECONDS);
    if (isReplay) warnings.push({ code: 'REPLAY' });
  }

  const plaintext = safeText(message);
  if (plaintext !== message) warnings.push({ code: 'HIDDEN_CHARACTERS' });

  return { plaintext, format: MESSAGE_FORMAT, warnings, lifetime, sentAt: timestampSeconds * 1000, expiresAt, classIn };
}

export async function openSentMessage({ contact, text, now = Date.now(), ring = null, keys = null }) {
  chainMode({ ring, keys });
  assertReady(contact, keys);
  assertGlyphBounds(text);
  return openSentMessageWire({ contact, wire: decodeGlyphs(text), now, ring, keys });
}

export async function openSentMessageWire({ contact, wire, now = Date.now(), ring = null, keys = null }) {
  const chooser = keyChooser({ ring, keys });
  assertReady(contact, keys);
  assertWireBounds(wire);
  const { timestampSeconds, lifetime, message } = await openChecked(contact.fsSend, wire, DEFAULT_LAST_CLASS_IN, now, chooser);
  return { plaintext: safeText(message), timestampSeconds, lifetime, expiresAt: checkExpiry(timestampSeconds, lifetime).expiresAt };
}

export async function openKeptMessageWire({
  contact, wire, order, now = Date.now(), replay, keys,
}) {
  const chooser = keyChooser({ keys });
  if (isPendingSeed(contact)) return { status: INBOX_KEEP };
  assertReady(contact, keys);
  assertWireBounds(wire);
  let opened;
  try {
    opened = checkOpened(await openInOrder(await chooser.advance(contact.fsReceive, now), wire, order, chooser));
  } catch (error) {
    if (error instanceof RingNotReadyError) return { status: INBOX_KEEP };
    if (error instanceof MessageError && error.code === 'MESSAGE_UNREADABLE') {
      const lapsed = order.some(({ class: cls, slot }) => openedTooLate(cls, slot, Math.floor(now / 1000)));
      return lapsed ? { status: INBOX_LOST, expired: true } : { status: INBOX_LOST };
    }
    throw error;
  }
  try {
    return {
      status: INBOX_OPENED, class: opened.classIn, slot: opened.slot, message: await finishDecode(wire, opened, now, replay),
    };
  } catch (error) {
    if (error instanceof MessageError && error.code === 'EXPIRED') return { status: INBOX_LOST, expired: true };
    throw error;
  }
}

export async function decodeFromContacts({ contacts, text, now = Date.now(), replayFor, ring = null, keys = null }) {
  if (contacts.length === 0) throw new Error('No contacts to decode against.');

  const perContact = [];
  let notNow = false;
  for (const contact of contacts) {
    try {
      const replay = replayFor ? replayFor(contact) : undefined;
      const result = await decodeMessage({ contact, text, now, replay, ring, keys });
      return { ...result, contact };
    } catch (err) {
      if (err?.code === CHAIN_FORMAT) throw err;
      if (err?.code === RING_NOT_READY) notNow = true;
      perContact.push({ name: contact.name, message: err.message });
    }
  }
  if (notNow) {
    const error = new RingNotReadyError(null);
    error.perContact = perContact;
    throw error;
  }

  const error = new Error(
    contacts.length === 1
      ? `message could not be decoded as being from ${contacts[0].name}`
      : `message could not be decoded as being from any of your ${contacts.length} contacts`,
  );
  error.perContact = perContact;
  throw error;
}
