import { toBase64Url, fromBase64Url, toBase45, fromBase45, concatBytes } from './bytes.js';
import {
  rawFromPublicJwk, publicJwkFromRaw, rawFromPublicJwkV6, publicJwkFromRawV6, EC_RAW_PUBLIC_KEY_BYTES, EC_RAW_PUBLIC_KEY_BYTES_V6,
  KEM_KEY_ID_BYTES, HANDSHAKE_TAG_BYTES_V6,
} from './crypto.js';
import {
  isValidKemPublicKey, isValidKem1024PublicKey, KEM_PUBLIC_KEY_BYTES, KEM_1024_PUBLIC_KEY_BYTES, KEM_1024_CIPHERTEXT_BYTES,
} from './kem.js';

export const HANDSHAKE_VERSION = 6;
export const RECORD_TYPE_OFFER = 0x01;
export const RECORD_TYPE_CIPHERTEXT = 0x02;
export const RECORD_TYPE_SEAL_RECIPIENT = 0x03;
export const QR_RECORD_PREFIX = 'PH4:';
const QR_PREFIX_VERSION = 4;
const FIRST_RECORD_VERSION = 4;

const HEADER_BYTES = 3;
const FLAG_REPLY_WANTED = 0x01;
const FLAG_CONFIRMATION = 0x02;
export const OFFER_RECORD_BYTES = HEADER_BYTES + EC_RAW_PUBLIC_KEY_BYTES_V6 + KEM_1024_PUBLIC_KEY_BYTES;
export const CIPHERTEXT_RECORD_BYTES = HEADER_BYTES + KEM_KEY_ID_BYTES + HANDSHAKE_TAG_BYTES_V6 + KEM_1024_CIPHERTEXT_BYTES;

const OFFER_LAYOUT_V6 = Object.freeze({
  ecBytes: EC_RAW_PUBLIC_KEY_BYTES_V6, rawFromJwk: rawFromPublicJwkV6, jwkFromRaw: publicJwkFromRawV6, validKem: isValidKem1024PublicKey,
});
const OFFER_LAYOUT_V5 = Object.freeze({
  ecBytes: EC_RAW_PUBLIC_KEY_BYTES, rawFromJwk: rawFromPublicJwk, jwkFromRaw: publicJwkFromRaw, validKem: isValidKemPublicKey,
});
const offerLayout = (version) => (version >= HANDSHAKE_VERSION ? OFFER_LAYOUT_V6 : OFFER_LAYOUT_V5);
const offerRecordBytes = (version) => HEADER_BYTES + offerLayout(version).ecBytes + (version >= HANDSHAKE_VERSION ? KEM_1024_PUBLIC_KEY_BYTES : KEM_PUBLIC_KEY_BYTES);

const MESSAGES = {
  NOT_PARSEABLE: 'That doesn\'t look like a Phoenician key. It may be incomplete or changed while being copied.',
  OLDER_VERSION: 'That key is from an older version of Phoenician. Ask your contact to update the app and send you a new key.',
  NEWER_VERSION: 'That key is from a newer version of Phoenician. Update this app, then try again.',
  PRIVATE_KEY: 'That is a private key, not a public key. Don\'t share it - ask your contact for their public key instead.',
  INVALID_EC_KEY: 'That doesn\'t look like a valid Phoenician public key.',
  INVALID_KEM_KEY: 'That doesn\'t look like a valid Phoenician public key (its ML-KEM part is invalid).',
  OWN_KEY: 'That is your own public key for this contact. Import the key your contact sent you instead.',
  STALE_REPLY: 'That reply was made for an older key of yours. Send them your key again.',
  STALE_OFFER: 'That key is from before you made your new key. Send them your new key and add the one they send back. If that keeps failing, remove the contact and add it again.',
  CORRUPT_REPLY: 'That reply didn\'t come through intact. Ask them to send it again.',
};

export class HandshakeError extends Error {
  constructor(code, message = MESSAGES[code]) {
    super(message);
    this.name = 'HandshakeError';
    this.code = code;
  }
}

const fail = (code) => { throw new HandshakeError(code); };

export function encodeOfferRecord({ publicKey, kemPublicKey, replyWanted = false }, { version = HANDSHAKE_VERSION } = {}) {
  return concatBytes(
    new Uint8Array([version, RECORD_TYPE_OFFER, replyWanted ? FLAG_REPLY_WANTED : 0]),
    offerLayout(version).rawFromJwk(publicKey),
    kemPublicKey,
  );
}

export function encodeCiphertextRecord({ to, tag, confirmation = false, kemCiphertext }) {
  return concatBytes(new Uint8Array([HANDSHAKE_VERSION, RECORD_TYPE_CIPHERTEXT, confirmation ? FLAG_CONFIRMATION : 0]), to, tag, kemCiphertext);
}

export function encodeQrText(record) {
  return QR_RECORD_PREFIX + toBase45(record);
}

function ciphertextJsonFields(ciphertext) {
  const fields = { ct: toBase64Url(ciphertext.kemCiphertext), to: toBase64Url(ciphertext.to), tag: toBase64Url(ciphertext.tag) };
  if (ciphertext.confirmation) fields.confirm = true;
  return fields;
}

export function encodeHandshakeJson({ offer = null, ciphertext = null }) {
  if (!offer) {
    if (!ciphertext) throw new TypeError('a handshake text needs an offer or a ciphertext');
    return JSON.stringify({ phoenician: HANDSHAKE_VERSION, type: 'ciphertext', ...ciphertextJsonFields(ciphertext) });
  }
  const { kty, crv, x, y } = offer.publicKey;
  const payload = { phoenician: HANDSHAKE_VERSION, type: 'public-key', key: { kty, crv, x, y }, kem: toBase64Url(offer.kemPublicKey) };
  if (ciphertext) Object.assign(payload, ciphertextJsonFields(ciphertext));
  if (offer.replyWanted) payload.reply = true;
  return JSON.stringify(payload);
}

export function decodeHandshakePayload(input, { version: expected = HANDSHAKE_VERSION } = {}) {
  if (input instanceof Uint8Array) return decodeRecord(input, expected);
  const text = String(input ?? '').trim();
  if (/^PH\d+:/.test(text)) {
    if (!text.startsWith(QR_RECORD_PREFIX)) fail(Number(text.slice(2, text.indexOf(':'))) > QR_PREFIX_VERSION ? 'NEWER_VERSION' : 'NOT_PARSEABLE');
    let record;
    try {
      record = fromBase45(text.slice(QR_RECORD_PREFIX.length));
    } catch {
      fail('NOT_PARSEABLE');
    }
    return decodeRecord(record, expected);
  }
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    fail('NOT_PARSEABLE');
  }
  return decodeJson(data, expected);
}

function validatedOffer(publicKey, kemPublicKey, replyWanted, layout) {
  if (!layout.validKem(kemPublicKey)) fail('INVALID_KEM_KEY');
  return { publicKey, kemPublicKey, replyWanted };
}

function decodeRecord(bytes, expected) {
  if (bytes.length < HEADER_BYTES) fail('NOT_PARSEABLE');
  const [version, type, flags] = bytes;
  if (version > expected) fail('NEWER_VERSION');
  if (version >= FIRST_RECORD_VERSION && version < expected) fail('OLDER_VERSION');
  if (version !== expected) fail('NOT_PARSEABLE');

  if (type === RECORD_TYPE_OFFER) {
    const layout = offerLayout(version);
    if (bytes.length !== offerRecordBytes(version) || (flags & ~FLAG_REPLY_WANTED) !== 0) fail('NOT_PARSEABLE');
    const kemStart = HEADER_BYTES + layout.ecBytes;
    let publicKey;
    try {
      publicKey = layout.jwkFromRaw(bytes.slice(HEADER_BYTES, kemStart));
    } catch {
      fail('INVALID_EC_KEY');
    }
    return { offer: validatedOffer(publicKey, bytes.slice(kemStart), (flags & FLAG_REPLY_WANTED) !== 0, layout), ciphertext: null };
  }

  if (type === RECORD_TYPE_CIPHERTEXT && version === HANDSHAKE_VERSION) {
    if (bytes.length !== CIPHERTEXT_RECORD_BYTES || (flags & ~FLAG_CONFIRMATION) !== 0) fail('NOT_PARSEABLE');
    const tagStart = HEADER_BYTES + KEM_KEY_ID_BYTES;
    const ctStart = tagStart + HANDSHAKE_TAG_BYTES_V6;
    return {
      offer: null,
      ciphertext: {
        to: bytes.slice(HEADER_BYTES, tagStart),
        tag: bytes.slice(tagStart, ctStart),
        confirmation: (flags & FLAG_CONFIRMATION) !== 0,
        kemCiphertext: bytes.slice(ctStart),
      },
    };
  }

  return fail('NOT_PARSEABLE');
}

const PRIVATE_FIELD = /^(d|dk)$|seed|secret|private/i;

function hasPrivateField(object) {
  return !!object && typeof object === 'object' && Object.keys(object).some((name) => PRIVATE_FIELD.test(name));
}

function decodeBytesField(value, length) {
  let bytes;
  try {
    bytes = fromBase64Url(value);
  } catch {
    fail('NOT_PARSEABLE');
  }
  if (bytes.length !== length) fail('NOT_PARSEABLE');
  return bytes;
}

function decodeJsonCiphertext(data) {
  const fields = [data.ct, data.to, data.tag].filter((value) => value !== undefined).length;
  if (fields === 0) return null;
  if (fields !== 3 || (data.confirm !== undefined && data.confirm !== true)) fail('NOT_PARSEABLE');
  return {
    to: decodeBytesField(data.to, KEM_KEY_ID_BYTES),
    tag: decodeBytesField(data.tag, HANDSHAKE_TAG_BYTES_V6),
    confirmation: data.confirm === true,
    kemCiphertext: decodeBytesField(data.ct, KEM_1024_CIPHERTEXT_BYTES),
  };
}

function decodeJson(data, expected) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail('NOT_PARSEABLE');
  if (hasPrivateField(data) || hasPrivateField(data.key)) fail('PRIVATE_KEY');
  if (data.kty === 'RSA' || data.key?.kty === 'RSA') fail('OLDER_VERSION');

  const version = data.phoenician;
  if (version === undefined) fail(data.kty === 'EC' ? 'OLDER_VERSION' : 'NOT_PARSEABLE');
  if (typeof version !== 'number') fail('NOT_PARSEABLE');
  if (version > expected) fail('NEWER_VERSION');
  if (version < expected) fail('OLDER_VERSION');

  if (data.type === 'ciphertext' && expected === HANDSHAKE_VERSION) {
    if (data.key !== undefined || data.kem !== undefined) fail('NOT_PARSEABLE');
    const ciphertext = decodeJsonCiphertext(data);
    if (!ciphertext) fail('NOT_PARSEABLE');
    return { offer: null, ciphertext };
  }
  if (data.type !== 'public-key' || !data.key || typeof data.key !== 'object') fail('NOT_PARSEABLE');
  if (typeof data.kem !== 'string') fail('NOT_PARSEABLE');

  const layout = offerLayout(expected);
  const { kty, crv, x, y } = data.key;
  try {
    layout.rawFromJwk({ kty, crv, x, y });
  } catch {
    fail('INVALID_EC_KEY');
  }
  const kemBytes = expected >= HANDSHAKE_VERSION ? KEM_1024_PUBLIC_KEY_BYTES : KEM_PUBLIC_KEY_BYTES;
  const offer = validatedOffer({ kty, crv, x, y }, decodeBytesField(data.kem, kemBytes), data.reply === true, layout);
  if (expected !== HANDSHAKE_VERSION) {
    if (data.ct !== undefined || data.to !== undefined || data.check !== undefined || data.tag !== undefined) fail('NOT_PARSEABLE');
    return { offer, ciphertext: null };
  }
  return { offer, ciphertext: decodeJsonCiphertext(data) };
}
