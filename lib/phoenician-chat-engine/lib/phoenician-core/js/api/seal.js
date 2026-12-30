import { fromBase64, toBase64, toHex } from '../lib/bytes.js';
import {
  importExchangePrivateKey, importExchangePrivateKeyV6, importExchangePublicKey, importExchangePublicKeyV6,
} from '../lib/crypto.js';
import { KEM_SEED_BYTES } from '../lib/kem.js';
import {
  createSealIdentity, decodeSealText, encodeSealText, MAX_SEAL_RECORD_BYTES, openSecret, parseSealRecipient, purposeMatches,
  readSealHeader, recipientFingerprint, sealIdentityOffer, sealSecret, SEAL_KIND, SEAL_PREFIX, SEAL_SCOPE, SEAL_VERSION, SEAL_VERSION_V1,
} from '../lib/seal.js';
import { fail, PhoenicianError, requireOptions, withPublicErrors } from './errors.js';

export { PhoenicianError };

const INTERNAL_CONSTRUCTION = Symbol('seal');
const MAX_SEAL_TEXT_CHARS = SEAL_PREFIX.length + 4 * Math.ceil(MAX_SEAL_RECORD_BYTES / 3);
const MAX_EXPIRY_SECONDS = 0xffffffff;
const SEALABLE_KINDS = Object.freeze({ value: SEAL_KIND.env, file: SEAL_KIND.file });
const KIND_NAMES = Object.freeze({ [SEAL_KIND.env]: 'value', [SEAL_KIND.file]: 'file', [SEAL_KIND.fileKey]: 'file-key' });
const KEY_FORMS = Object.freeze({
  [SEAL_VERSION_V1]: { crv: 'P-256', importPublic: importExchangePublicKey, importPrivate: importExchangePrivateKey },
  [SEAL_VERSION]: { crv: 'P-384', importPublic: importExchangePublicKeyV6, importPrivate: importExchangePrivateKeyV6 },
});
const PATTERN_WORDS = Object.freeze(['*', '*-']);
const LITERAL_ESCAPE = '\\';

const isObject = (value) => value !== null && typeof value === 'object';
const isWordList = (value) => Array.isArray(value) && value.every((word) => typeof word === 'string');
const literalWord = (word) => (PATTERN_WORDS.includes(word) || word.startsWith(LITERAL_ESCAPE) ? LITERAL_ESCAPE + word : word);

function isStrictBase64(text, bytes) {
  try {
    return typeof text === 'string' && fromBase64(text).length === bytes && toBase64(fromBase64(text)) === text;
  } catch {
    return false;
  }
}

async function importedOrBadRecord(cryptoCall) {
  try {
    return await cryptoCall();
  } catch (error) {
    return fail(error?.name === 'DataError' ? 'BAD_RECORD' : 'INTERNAL');
  }
}

async function readIdentityKeys(saved) {
  if (!isObject(saved)) fail('BAD_RECORD');
  if (!Number.isInteger(saved.version)) fail('BAD_RECORD');
  if (saved.version > SEAL_VERSION) fail('NEWER_VERSION');
  const form = KEY_FORMS[saved.version] ?? fail('BAD_RECORD');
  const { kty, crv, x, y } = isObject(saved.publicKey) ? saved.publicKey : {};
  const d = saved.d ?? saved.privateKey?.d;
  if (kty !== 'EC' || crv !== form.crv || ![x, y, d].every((part) => typeof part === 'string')) fail('BAD_RECORD');
  if (!isStrictBase64(saved.kemSeed, KEM_SEED_BYTES)) fail('BAD_RECORD');
  const keys = { version: saved.version, publicKey: { kty, crv, x, y }, privateKey: { kty, crv, x, y, d }, kemSeed: saved.kemSeed };
  await importedOrBadRecord(() => form.importPublic(keys.publicKey));
  await importedOrBadRecord(() => form.importPrivate(keys.privateKey));
  return keys;
}

class Recipient {
  #offer;

  constructor(token, offer, text, fingerprint) {
    if (token !== INTERNAL_CONSTRUCTION) fail('BAD_ARGUMENT');
    this.#offer = offer;
    this.text = text;
    this.fingerprint = fingerprint;
    this.outdated = offer.publicKey.crv !== KEY_FORMS[SEAL_VERSION].crv;
    Object.freeze(this);
  }

  static offerOf(recipient) {
    return #offer in Object(recipient) ? recipient.#offer : fail('BAD_ARGUMENT');
  }
}

class Identity {
  #keys;
  #earlier;

  constructor(token, keys, earlier, recipient) {
    if (token !== INTERNAL_CONSTRUCTION) fail('BAD_ARGUMENT');
    this.#keys = keys;
    this.#earlier = earlier;
    this.recipient = recipient;
    Object.freeze(this);
  }

  static keysOf(identity) {
    return #keys in Object(identity) ? [identity.#keys, identity.#earlier].filter(Boolean) : fail('BAD_ARGUMENT');
  }

  secretRecord() {
    return withPublicErrors(() => structuredClone(this.#earlier ? { ...this.#keys, priorIdentity: this.#earlier } : this.#keys));
  }
}

async function identityOf(keys, earlier) {
  return new Identity(INTERNAL_CONSTRUCTION, keys, earlier, await sealIdentityOffer(keys));
}

export function createIdentity() {
  return withPublicErrors(async () => identityOf(await createSealIdentity(), null));
}

export function loadIdentity(saved) {
  return withPublicErrors(async () => {
    const keys = await readIdentityKeys(saved);
    if (saved.priorIdentity === undefined) return identityOf(keys, null);
    const earlier = isObject(saved.priorIdentity) && Number.isInteger(saved.priorIdentity.version) && saved.priorIdentity.version < keys.version
      ? await readIdentityKeys(saved.priorIdentity)
      : fail('BAD_RECORD');
    return identityOf(keys, earlier);
  });
}

const fingerprintForm = (text) => text.replace(/\s/g, '').toLowerCase();

export function readRecipient(text, options = {}) {
  return withPublicErrors(async () => {
    const { expectedFingerprint } = requireOptions(options);
    if (typeof text !== 'string') fail('BAD_ARGUMENT');
    if (expectedFingerprint !== undefined && typeof expectedFingerprint !== 'string') fail('BAD_ARGUMENT');
    const offer = parseSealRecipient(text);
    const fingerprint = await recipientFingerprint(offer);
    if (expectedFingerprint !== undefined && fingerprintForm(expectedFingerprint) !== fingerprint) fail('WRONG_FINGERPRINT');
    return new Recipient(INTERNAL_CONSTRUCTION, offer, text.trim(), fingerprint);
  });
}

function expirySeconds(expiresAt) {
  if (expiresAt === null || expiresAt === undefined) return 0;
  if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) fail('BAD_ARGUMENT');
  const seconds = Math.floor(expiresAt / 1000);
  return seconds <= MAX_EXPIRY_SECONDS ? seconds : fail('BAD_ARGUMENT');
}

function sealScope({ command, commandPattern, anyCommand }) {
  if (anyCommand !== undefined && typeof anyCommand !== 'boolean') fail('BAD_ARGUMENT');
  const chosen = [command !== undefined, commandPattern !== undefined, anyCommand === true].filter(Boolean).length;
  if (chosen !== 1) fail('BAD_ARGUMENT');
  if (anyCommand === true) return { scope: SEAL_SCOPE.recipient, purpose: [] };
  const words = command ?? commandPattern;
  if (!isWordList(words)) fail('BAD_ARGUMENT');
  return { scope: SEAL_SCOPE.purpose, purpose: command === undefined ? [...words] : words.map(literalWord) };
}

export function sealFor(recipient, secret, options) {
  return withPublicErrors(async () => {
    const { label, kind = 'value', expiresAt, ...commandOptions } = requireOptions(options);
    const offer = Recipient.offerOf(recipient);
    if (!(secret instanceof Uint8Array) || !Object.hasOwn(SEALABLE_KINDS, kind)) fail('BAD_ARGUMENT');
    const { scope, purpose } = sealScope(commandOptions);
    const notAfter = expirySeconds(expiresAt);
    const copy = new Uint8Array(secret);
    try {
      return encodeSealText(await sealSecret({ offer, secret: copy, label, kind: SEALABLE_KINDS[kind], scope, purpose, notAfter }));
    } finally {
      copy.fill(0);
    }
  });
}

function described({ label, kind, scope, purpose, notAfter }) {
  return {
    label,
    kind: KIND_NAMES[kind],
    command: scope === SEAL_SCOPE.recipient ? null : purpose,
    expiresAt: notAfter === 0 ? null : notAfter * 1000,
  };
}

function sealRecordOf(text) {
  if (typeof text === 'string' && text.length > MAX_SEAL_TEXT_CHARS) fail('TOO_LARGE');
  return decodeSealText(text);
}

export function openSeal(identity, text, options = {}) {
  return withPublicErrors(async () => {
    const { command = null } = requireOptions(options);
    if (command !== null && !isWordList(command)) fail('BAD_ARGUMENT');
    const identities = Identity.keysOf(identity);
    const opened = await openSecret({ identity: identities, record: sealRecordOf(text), argv: command });
    return { ...described(opened), secret: opened.secret };
  });
}

export function readSeal(text) {
  return withPublicErrors(async () => {
    const header = readSealHeader(sealRecordOf(text));
    return { ...described(header), recipientId: toHex(header.recipientKeyId) };
  });
}

export function commandMatches(pattern, command) {
  return purposeMatches(pattern, command);
}
