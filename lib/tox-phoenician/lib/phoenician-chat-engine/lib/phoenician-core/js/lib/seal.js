import { utf8Bytes, utf8Text, toBase64, fromBase64, toBase45, fromBase45, toHex, concatBytes, equalBytes } from './bytes.js';
import {
  exportJwk, importExchangePublicKey, importExchangePrivateKey, rawFromPublicJwk, publicJwkFromRaw,
  kemKeyId, sha256Bytes, sealBytes, openBytes, deriveSealKey, MESSAGE_OVERHEAD_BYTES, EC_RAW_PUBLIC_KEY_BYTES, KEM_KEY_ID_BYTES,
  generateExchangeKeyPairV6, importExchangePublicKeyV6, importExchangePrivateKeyV6, rawFromPublicJwkV6, publicJwkFromRawV6, isP384PointV6,
  kemKeyIdV6, sha384Bytes, EC_RAW_PUBLIC_KEY_BYTES_V6, ECDH_SECRET_BYTES_V6,
} from './crypto.js';
import {
  generateKemSeed, kemPublicKey, decapsulate, KEM_CIPHERTEXT_BYTES, KEM_SEED_BYTES, KEM_SHARED_SECRET_BYTES,
  kem1024PublicKey, isValidKem1024PublicKey, kem1024Encapsulate, kem1024Decapsulate, KEM_1024_PUBLIC_KEY_BYTES, KEM_1024_CIPHERTEXT_BYTES,
} from './kem.js';
import { encodeOfferRecord, encodeQrText, decodeHandshakePayload, HandshakeError, RECORD_TYPE_SEAL_RECIPIENT, QR_RECORD_PREFIX } from './keyExchange.js';

export const SEAL_VERSION = 2;
export const SEAL_VERSION_V1 = 1;
export const SEAL_RECIPIENT_RECORD_VERSION = 6;
export const SEAL_COMBINER_LABEL = 'phoenician/seal/v2 MLKEM1024-P384-SHA384';
export const SEAL_KEY_BYTES = 32;
export const SEAL_PREFIX = 'PHS1:';
export const SEAL_KIND = Object.freeze({ env: 1, file: 2, fileKey: 3 });
export const FILE_KEY_BYTES = 32;
export const DEVICE_CARD_PREFIX = 'PHD1:';
export const MAX_DEVICE_CARD_CHARS = 2600;
export const SEAL_SCOPE = Object.freeze({ recipient: 1, purpose: 2 });
export const MAX_SEAL_LABEL_BYTES = 64;
export const MAX_SEAL_PURPOSE_BYTES = 4096;
export const MAX_SEAL_SECRET_BYTES = 16384;
export const SEAL_LABEL_PATTERN = /^[A-Z_][A-Z0-9_]{0,63}$/;

const INFO_LABEL = 'phoenician/seal/v1';
const RECIPIENT_RECORD_VERSION = 4;
const SEAL_TEXT_VERSION = 1;
const RECIPIENT_HEADER_BYTES = 3;
const RECIPIENT_RECORD_BYTES_V2 = RECIPIENT_HEADER_BYTES + EC_RAW_PUBLIC_KEY_BYTES_V6 + KEM_1024_PUBLIC_KEY_BYTES;
const WILDCARD = '*';
const OPTION_WILDCARD = '*-';
const OPTION_PREFIX = '-';
const LITERAL_ESCAPE = '\\';
const FIXED_HEADER_BYTES = 1 + 1 + 1 + 4 + 1 + 2;
const TRAILER_BYTES = Object.freeze({
  [SEAL_VERSION_V1]: EC_RAW_PUBLIC_KEY_BYTES + KEM_KEY_ID_BYTES + KEM_CIPHERTEXT_BYTES,
  [SEAL_VERSION]: EC_RAW_PUBLIC_KEY_BYTES_V6 + KEM_KEY_ID_BYTES + KEM_1024_CIPHERTEXT_BYTES,
});
export const MAX_SEAL_RECORD_BYTES = FIXED_HEADER_BYTES + MAX_SEAL_LABEL_BYTES + MAX_SEAL_PURPOSE_BYTES
  + Math.max(...Object.values(TRAILER_BYTES)) + MESSAGE_OVERHEAD_BYTES + MAX_SEAL_SECRET_BYTES;
const EC_RAW_BYTES =Object.freeze({ [SEAL_VERSION_V1]: EC_RAW_PUBLIC_KEY_BYTES, [SEAL_VERSION]: EC_RAW_PUBLIC_KEY_BYTES_V6 });
const MAX_NOT_AFTER = 0xffffffff;
const BASE64_TEXT = /^[A-Za-z0-9+/]+={0,2}$/;

const MESSAGES = {
  NOT_PARSEABLE: 'That is not a sealed secret. It may be incomplete or changed while being copied.',
  NEWER_VERSION: 'That sealed secret is from a newer version. Update this tool, then try again.',
  OLDER_VERSION: 'That recipient key or device card is from an older version. The recipient must upgrade their identity, then send a new one.',
  BAD_LABEL: 'A label is an environment variable name: capitals, digits and underscores, up to 64, not starting with a digit.',
  BAD_PURPOSE: 'The purpose is a non-empty list of command tokens, up to 4096 bytes as JSON; a recipient-scoped secret has none.',
  TOO_LARGE: 'The secret is larger than 16384 bytes.',
  EMPTY_SECRET: 'The secret is empty.',
  WRONG_RECIPIENT: 'This sealed secret is for a different recipient.',
  SCOPE_MISMATCH: 'This sealed secret is for a different command.',
  EXPIRED: 'This sealed secret has expired.',
  CORRUPT: 'This sealed secret failed to open: it was altered, or it is not for this identity.',
  BAD_FILE_KEY: 'A file key is 32 bytes.',
  INVALID_EC_KEY: 'That recipient key is not a valid P-384 public key. Ask the recipient for their key again.',
  BAD_CARD: 'That is not a device card, or its command pattern is not allowed: one {LABEL} token, no wildcards.',
};

export class SealError extends Error {
  constructor(code, message = MESSAGES[code]) {
    super(message);
    this.name = 'SealError';
    this.code = code;
  }
}

const fail = (code) => { throw new SealError(code); };

const publicJwk = ({ kty, crv, x, y }) => ({ kty, crv, x, y });
const privateJwk = ({ kty, crv, x, y, d }) => ({ kty, crv, x, y, d });

export async function createSealIdentity() {
  const pair = await generateExchangeKeyPairV6();
  return {
    version: SEAL_VERSION,
    publicKey: publicJwk(await exportJwk(pair.publicKey)),
    privateKey: privateJwk(await exportJwk(pair.privateKey)),
    kemSeed: toBase64(generateKemSeed()),
  };
}

function identityKemSeed(identity) {
  const seed = fromBase64(identity.kemSeed);
  if (seed.length !== KEM_SEED_BYTES) throw new RangeError('identity.kemSeed must be 64 bytes');
  return seed;
}

const isV1Identity = (identity) => identity.version === SEAL_VERSION_V1;
const KNOWN_IDENTITY_VERSIONS = Object.freeze([SEAL_VERSION_V1, SEAL_VERSION]);
const isV1Key = (publicKey) => publicKey?.crv === 'P-256';

function encodeRecipientRecordV2({ publicKey, kemPublicKey: kem }) {
  if (!isValidKem1024PublicKey(kem)) throw new RangeError('a v2 recipient needs an ML-KEM-1024 public key');
  return concatBytes(Uint8Array.of(SEAL_RECIPIENT_RECORD_VERSION, RECORD_TYPE_SEAL_RECIPIENT, 0), rawFromPublicJwkV6(publicKey), kem);
}

function encodeRecipientRecord(offer) {
  if (isV1Key(offer.publicKey)) {
    return encodeOfferRecord({ publicKey: offer.publicKey, kemPublicKey: offer.kemPublicKey, replyWanted: false }, { version: RECIPIENT_RECORD_VERSION });
  }
  return encodeRecipientRecordV2(offer);
}

function decodeRecipientRecordV2(bytes) {
  if (bytes.length !== RECIPIENT_RECORD_BYTES_V2 || bytes[1] !== RECORD_TYPE_SEAL_RECIPIENT || bytes[2] !== 0) return null;
  const kemStart = RECIPIENT_HEADER_BYTES + EC_RAW_PUBLIC_KEY_BYTES_V6;
  const ecRaw = bytes.slice(RECIPIENT_HEADER_BYTES, kemStart);
  let publicKey;
  try {
    publicKey = publicJwkFromRawV6(ecRaw);
  } catch {
    return null;
  }
  if (!isP384PointV6(ecRaw)) fail('INVALID_EC_KEY');
  const kem = bytes.slice(kemStart);
  return isValidKem1024PublicKey(kem) ? { publicKey, kemPublicKey: kem } : null;
}

function decodeRecipientRecordV1(input) {
  const payload = decodeHandshakePayload(input, { version: RECIPIENT_RECORD_VERSION });
  return payload.offer ? { publicKey: publicJwk(payload.offer.publicKey), kemPublicKey: payload.offer.kemPublicKey } : null;
}

function recipientRecordBytes(text) {
  const trimmed = String(text ?? '').trim();
  if (!trimmed.startsWith(QR_RECORD_PREFIX)) return null;
  try {
    return fromBase45(trimmed.slice(QR_RECORD_PREFIX.length));
  } catch {
    return null;
  }
}

function decodeRecipient(input, code) {
  const bytes = input instanceof Uint8Array ? input : recipientRecordBytes(input);
  if (bytes && bytes[0] > SEAL_RECIPIENT_RECORD_VERSION) fail('NEWER_VERSION');
  if (bytes && bytes[0] === SEAL_RECIPIENT_RECORD_VERSION) return decodeRecipientRecordV2(bytes) ?? fail(code);
  try {
    return decodeRecipientRecordV1(input) ?? fail(code);
  } catch (error) {
    if (error instanceof SealError) throw error;
    if (error instanceof HandshakeError && error.code === 'NEWER_VERSION') fail('NEWER_VERSION');
    return fail(code);
  }
}

export async function sealIdentityOffer(identity) {
  if (isV1Identity(identity)) {
    return encodeQrText(encodeRecipientRecord({ publicKey: identity.publicKey, kemPublicKey: kemPublicKey(identityKemSeed(identity)) }));
  }
  return QR_RECORD_PREFIX + toBase45(encodeRecipientRecordV2({ publicKey: identity.publicKey, kemPublicKey: kem1024PublicKey(identityKemSeed(identity)) }));
}

export function parseSealRecipient(text) {
  return decodeRecipient(text, 'NOT_PARSEABLE');
}

const fingerprintHash = (publicKey) => (isV1Key(publicKey) ? sha256Bytes : sha384Bytes);
const rawOf = (publicKey) => (isV1Key(publicKey) ? rawFromPublicJwk(publicKey) : rawFromPublicJwkV6(publicKey));

export async function recipientFingerprint({ publicKey, kemPublicKey }) {
  return toHex((await fingerprintHash(publicKey)(concatBytes(rawOf(publicKey), kemPublicKey))).slice(0, 16));
}

const isTokenList = (value) => Array.isArray(value) && value.every((token) => typeof token === 'string');

export function sealPurpose(argv) {
  if (!isTokenList(argv)) fail('BAD_PURPOSE');
  const text = JSON.stringify(argv);
  if (utf8Bytes(text).length > MAX_SEAL_PURPOSE_BYTES) fail('BAD_PURPOSE');
  return text;
}

function parsePurpose(text) {
  let purpose;
  try {
    purpose = JSON.parse(text);
  } catch {
    return null;
  }
  return isTokenList(purpose) ? purpose : null;
}

export function purposeMatches(purpose, argv) {
  if (!isTokenList(purpose) || !isTokenList(argv) || purpose.length !== argv.length) return false;
  return purpose.every((token, i) => {
    if (token === OPTION_WILDCARD) return true;
    if (token === WILDCARD) return !argv[i].startsWith(OPTION_PREFIX);
    if (token.startsWith(LITERAL_ESCAPE)) return token.slice(1) === argv[i];
    return token === argv[i];
  });
}

function validLabel(label) {
  return typeof label === 'string' && SEAL_LABEL_PATTERN.test(label);
}

const isKnown = (table, value) => Object.values(table).includes(value);

function headerBytes({ kind, scope, notAfter, label, purposeText, ephemeralEcRaw, recipientKeyId, kemCiphertext }) {
  const labelBytes = utf8Bytes(label);
  const purposeBytes = utf8Bytes(purposeText);
  const fixed = new Uint8Array(FIXED_HEADER_BYTES);
  const view = new DataView(fixed.buffer);
  fixed[0] = SEAL_VERSION;
  fixed[1] = kind;
  fixed[2] = scope;
  view.setUint32(3, notAfter);
  fixed[7] = labelBytes.length;
  view.setUint16(8, purposeBytes.length);
  return concatBytes(fixed, labelBytes, purposeBytes, ephemeralEcRaw, recipientKeyId, kemCiphertext);
}

function parseHeader(record) {
  if (!(record instanceof Uint8Array) || record.length < FIXED_HEADER_BYTES) fail('CORRUPT');
  const view = new DataView(record.buffer, record.byteOffset, record.byteLength);
  const version = record[0];
  if (version > SEAL_VERSION) fail('NEWER_VERSION');
  if (version !== SEAL_VERSION && version !== SEAL_VERSION_V1) fail('CORRUPT');
  const kind = record[1];
  const scope = record[2];
  if (!isKnown(SEAL_KIND, kind) || !isKnown(SEAL_SCOPE, scope)) fail('CORRUPT');
  const notAfter = view.getUint32(3);
  const labelLen = record[7];
  const purposeLen = view.getUint16(8);
  const labelStart = FIXED_HEADER_BYTES;
  const purposeStart = labelStart + labelLen;
  const trailerStart = purposeStart + purposeLen;
  const headerEnd = trailerStart + TRAILER_BYTES[version];
  if (labelLen === 0 || labelLen > MAX_SEAL_LABEL_BYTES || purposeLen > MAX_SEAL_PURPOSE_BYTES) fail('CORRUPT');
  if (record.length <= headerEnd + MESSAGE_OVERHEAD_BYTES) fail('CORRUPT');
  const label = utf8Text(record.slice(labelStart, purposeStart));
  if (!validLabel(label)) fail('CORRUPT');
  const purpose = purposeLen === 0 ? [] : parsePurpose(utf8Text(record.slice(purposeStart, trailerStart)));
  if (purpose === null) fail('CORRUPT');
  if ((scope === SEAL_SCOPE.purpose) !== (purpose.length > 0)) fail('CORRUPT');
  const keyIdStart = trailerStart + EC_RAW_BYTES[version];
  const ctStart = keyIdStart + KEM_KEY_ID_BYTES;
  return {
    version,
    kind,
    scope,
    notAfter,
    label,
    purpose,
    ephemeralEcRaw: record.slice(trailerStart, keyIdStart),
    recipientKeyId: record.slice(keyIdStart, ctStart),
    kemCiphertext: record.slice(ctStart, headerEnd),
    header: record.slice(0, headerEnd),
    body: record.slice(headerEnd),
  };
}

export function readSealHeader(record) {
  const { version, kind, scope, notAfter, label, purpose, recipientKeyId } = parseHeader(record);
  return { version, kind, scope, notAfter, label, purpose, recipientKeyId };
}

async function sealKeyV1({ ownPrivateKey, otherPublicKey, recipientEcRaw, recipientKeyId, ephemeralEcRaw, kemCiphertext, kemSharedSecret }) {
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: otherPublicKey }, ownPrivateKey, 256));
  const info = concatBytes(utf8Bytes(INFO_LABEL), recipientEcRaw, recipientKeyId, ephemeralEcRaw, await sha256Bytes(kemCiphertext));
  return deriveSealKey(concatBytes(ecdhSecret, kemSharedSecret), info);
}

function requireLength(value, length, what) {
  if (!(value instanceof Uint8Array) || value.length !== length) throw new RangeError(`${what} must be ${length} bytes`);
}

export async function sealCombinerV2({ mlkemSharedSecret, ecdhSecret, ephemeralEcRaw, recipientEcRaw }) {
  requireLength(mlkemSharedSecret, KEM_SHARED_SECRET_BYTES, 'the ML-KEM shared secret');
  requireLength(ecdhSecret, ECDH_SECRET_BYTES_V6, 'the ECDH secret');
  requireLength(ephemeralEcRaw, EC_RAW_PUBLIC_KEY_BYTES_V6, 'the ephemeral EC key');
  requireLength(recipientEcRaw, EC_RAW_PUBLIC_KEY_BYTES_V6, 'the recipient EC key');
  const digest = await sha384Bytes(concatBytes(mlkemSharedSecret, ecdhSecret, ephemeralEcRaw, recipientEcRaw, utf8Bytes(SEAL_COMBINER_LABEL)));
  return digest.slice(0, SEAL_KEY_BYTES);
}

async function sealKeyV2({ ownPrivateKey, otherPublicKey, recipientEcRaw, ephemeralEcRaw, kemSharedSecret }) {
  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits({ name: 'ECDH', public: otherPublicKey }, ownPrivateKey, ECDH_SECRET_BYTES_V6 * 8));
  const keyBytes = await sealCombinerV2({ mlkemSharedSecret: kemSharedSecret, ecdhSecret, ephemeralEcRaw, recipientEcRaw });
  try {
    return await crypto.subtle.importKey('raw', keyBytes, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
  } finally {
    keyBytes.fill(0);
    ecdhSecret.fill(0);
  }
}

function requireV2Offer(offer) {
  if (isV1Key(offer?.publicKey)) fail('OLDER_VERSION');
  if (!isValidKem1024PublicKey(offer?.kemPublicKey)) throw new RangeError('offer.kemPublicKey must be an ML-KEM-1024 key');
}

export async function sealSecret({ offer, secret, label, kind = SEAL_KIND.env, scope = SEAL_SCOPE.purpose, purpose = [], notAfter = 0 }) {
  if (!validLabel(label)) fail('BAD_LABEL');
  if (!isKnown(SEAL_KIND, kind) || !isKnown(SEAL_SCOPE, scope)) throw new RangeError('unknown seal kind or scope');
  if (!Number.isInteger(notAfter) || notAfter < 0 || notAfter > MAX_NOT_AFTER) throw new RangeError('notAfter must be Unix seconds that fit 32 bits, or 0');
  if (!(secret instanceof Uint8Array)) throw new RangeError('secret must be bytes');
  if (secret.length === 0) fail('EMPTY_SECRET');
  if (secret.length > MAX_SEAL_SECRET_BYTES) fail('TOO_LARGE');
  if (kind === SEAL_KIND.fileKey && secret.length !== FILE_KEY_BYTES) fail('BAD_FILE_KEY');
  if (!isTokenList(purpose) || (scope === SEAL_SCOPE.purpose) !== (purpose.length > 0)) fail('BAD_PURPOSE');
  const purposeText = purpose.length === 0 ? '' : sealPurpose(purpose);
  requireV2Offer(offer);

  let otherPublicKey;
  try {
    otherPublicKey = await importExchangePublicKeyV6(offer.publicKey);
  } catch {
    fail('INVALID_EC_KEY');
  }
  const ephemeral = await generateExchangeKeyPairV6();
  const ephemeralEcRaw = new Uint8Array(await crypto.subtle.exportKey('raw', ephemeral.publicKey));
  const recipientEcRaw = rawFromPublicJwkV6(offer.publicKey);
  const recipientKeyId = await kemKeyIdV6(offer.kemPublicKey);
  const { ciphertext: kemCiphertext, sharedSecret: kemSharedSecret } = kem1024Encapsulate(offer.kemPublicKey);
  const header = headerBytes({ kind, scope, notAfter, label, purposeText, ephemeralEcRaw, recipientKeyId, kemCiphertext });
  const key = await sealKeyV2({ ownPrivateKey: ephemeral.privateKey, otherPublicKey, recipientEcRaw, ephemeralEcRaw, kemSharedSecret });
  kemSharedSecret.fill(0);
  return concatBytes(header, await sealBytes(key, secret, header));
}

export async function openSecret({ identity, record, argv = null, now = Date.now() }) {
  const parsed = parseHeader(record);
  if (parsed.body.length > MESSAGE_OVERHEAD_BYTES + MAX_SEAL_SECRET_BYTES) fail('TOO_LARGE');
  const v1 = parsed.version === SEAL_VERSION_V1;
  const identities = [identity].flat().filter(Boolean);
  if (identities.some((candidate) => !KNOWN_IDENTITY_VERSIONS.includes(candidate.version))) fail('NEWER_VERSION');
  const own = identities.find((candidate) => candidate.version === parsed.version) ?? fail('WRONG_RECIPIENT');
  const seed = identityKemSeed(own);
  const ownKeyId = v1 ? await kemKeyId(kemPublicKey(seed)) : await kemKeyIdV6(kem1024PublicKey(seed));
  if (!equalBytes(parsed.recipientKeyId, ownKeyId)) fail('WRONG_RECIPIENT');
  if (parsed.notAfter !== 0 && Math.floor(now / 1000) > parsed.notAfter) fail('EXPIRED');
  if (parsed.scope === SEAL_SCOPE.purpose && !purposeMatches(parsed.purpose, argv)) fail('SCOPE_MISMATCH');

  let secret;
  try {
    const key = v1 ? await openKeyV1(own, parsed, seed) : await openKeyV2(own, parsed, seed);
    secret = await openBytes(key, parsed.body, parsed.header);
  } catch {
    fail('CORRUPT');
  }
  const { label, kind, scope, purpose, notAfter } = parsed;
  return { label, kind, scope, purpose, notAfter, secret };
}

async function openKeyV1(identity, parsed, seed) {
  return sealKeyV1({
    ownPrivateKey: await importExchangePrivateKey(identity.privateKey),
    otherPublicKey: await importExchangePublicKey(publicJwkFromRaw(parsed.ephemeralEcRaw)),
    recipientEcRaw: rawFromPublicJwk(identity.publicKey),
    recipientKeyId: parsed.recipientKeyId,
    ephemeralEcRaw: parsed.ephemeralEcRaw,
    kemCiphertext: parsed.kemCiphertext,
    kemSharedSecret: decapsulate(parsed.kemCiphertext, seed),
  });
}

async function openKeyV2(identity, parsed, seed) {
  const kemSharedSecret = kem1024Decapsulate(parsed.kemCiphertext, seed);
  try {
    return await sealKeyV2({
      ownPrivateKey: await importExchangePrivateKeyV6(identity.privateKey),
      otherPublicKey: await importExchangePublicKeyV6(publicJwkFromRawV6(parsed.ephemeralEcRaw)),
      recipientEcRaw: rawFromPublicJwkV6(identity.publicKey),
      ephemeralEcRaw: parsed.ephemeralEcRaw,
      kemSharedSecret,
    });
  } finally {
    kemSharedSecret.fill(0);
  }
}

const labelToken = (label) => `{${label}}`;

function checkCardPattern(label, purpose) {
  if (!validLabel(label) || !isTokenList(purpose) || purpose.length === 0) fail('BAD_CARD');
  if (purpose.some((token) => token === WILDCARD || token === OPTION_WILDCARD)) fail('BAD_CARD');
  if (purpose.filter((token) => token === labelToken(label)).length !== 1) fail('BAD_CARD');
  const purposeText = JSON.stringify(purpose);
  if (utf8Bytes(purposeText).length > MAX_SEAL_PURPOSE_BYTES) fail('BAD_CARD');
  return purposeText;
}

export function encodeDeviceCard({ offer, label, purpose }) {
  const purposeBytes = utf8Bytes(checkCardPattern(label, purpose));
  const record = encodeRecipientRecord(offer);
  const labelBytes = utf8Bytes(label);
  const u16 = (n) => {
    const bytes = new Uint8Array(2);
    new DataView(bytes.buffer).setUint16(0, n);
    return bytes;
  };
  const card = concatBytes(u16(record.length), record, Uint8Array.of(labelBytes.length), labelBytes, u16(purposeBytes.length), purposeBytes);
  const text = DEVICE_CARD_PREFIX + toBase64(card);
  if (text.length > MAX_DEVICE_CARD_CHARS) fail('BAD_CARD');
  return text;
}

export function parseDeviceCard(text) {
  if (typeof text !== 'string' || text.length > MAX_DEVICE_CARD_CHARS || !text.startsWith(DEVICE_CARD_PREFIX)) fail('BAD_CARD');
  const body = text.slice(DEVICE_CARD_PREFIX.length);
  if (!BASE64_TEXT.test(body) || body.length % 4 !== 0) fail('BAD_CARD');
  let card;
  try {
    card = fromBase64(body);
  } catch {
    fail('BAD_CARD');
  }
  if (toBase64(card) !== body || card.length < 2) fail('BAD_CARD');
  const view = new DataView(card.buffer, card.byteOffset, card.byteLength);
  const offerLen = view.getUint16(0);
  const labelAt = 2 + offerLen;
  if (card.length < labelAt + 1) fail('BAD_CARD');
  const labelLen = card[labelAt];
  const purposeLenAt = labelAt + 1 + labelLen;
  if (card.length < purposeLenAt + 2) fail('BAD_CARD');
  const purposeLen = view.getUint16(purposeLenAt);
  if (card.length !== purposeLenAt + 2 + purposeLen) fail('BAD_CARD');
  let offer;
  try {
    offer = decodeRecipient(card.slice(2, labelAt), 'BAD_CARD');
  } catch {
    fail('BAD_CARD');
  }
  const label = utf8Text(card.slice(labelAt + 1, purposeLenAt));
  const purpose = parsePurpose(utf8Text(card.slice(purposeLenAt + 2)));
  if (purpose === null) fail('BAD_CARD');
  checkCardPattern(label, purpose);
  return { publicKey: publicJwk(offer.publicKey), kemPublicKey: offer.kemPublicKey, label, purpose };
}

export async function deviceFingerprint({ publicKey, kemPublicKey, label, purpose }) {
  const bytes = concatBytes(rawOf(publicKey), kemPublicKey, utf8Bytes(label), utf8Bytes(JSON.stringify(purpose)));
  return toHex((await fingerprintHash(publicKey)(bytes)).slice(0, 16));
}

export function encodeSealText(record) {
  return SEAL_PREFIX + toBase64(record);
}

export function decodeSealText(text) {
  if (typeof text !== 'string') fail('NOT_PARSEABLE');
  const match = /^PHS(\d+):/.exec(text);
  if (!match) fail('NOT_PARSEABLE');
  if (Number(match[1]) > SEAL_TEXT_VERSION) fail('NEWER_VERSION');
  if (!text.startsWith(SEAL_PREFIX)) fail('NOT_PARSEABLE');
  const body = text.slice(SEAL_PREFIX.length);
  if (!BASE64_TEXT.test(body) || body.length % 4 !== 0) fail('NOT_PARSEABLE');
  let record;
  try {
    record = fromBase64(body);
  } catch {
    fail('NOT_PARSEABLE');
  }
  if (toBase64(record) !== body) fail('NOT_PARSEABLE');
  return record;
}
