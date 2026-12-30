import {
  utf8Bytes, utf8Text, toBase64, fromBase64, fromHex, concatBytes, toBase64Url, fromBase64Url,
} from './bytes.js';
import { KEM_SHARED_SECRET_BYTES } from './kem.js';

export async function exportJwk(key) {
  return crypto.subtle.exportKey('jwk', key);
}

export async function sha256Bytes(data) {
  return new Uint8Array(await crypto.subtle.digest('SHA-256', utf8Bytes(data)));
}

const EXCHANGE_ALGO = { name: 'ECDH', namedCurve: 'P-256' };
const HKDF_LABEL = 'phoenician/v5';
const KEM_CHECK_LABEL = 'phoenician/v5/kem-check';
const HKDF_SALT = new Uint8Array(32);

export const MESSAGE_NONCE_BYTES = 12;
export const MESSAGE_TAG_BYTES = 16;
export const MESSAGE_OVERHEAD_BYTES = MESSAGE_NONCE_BYTES + MESSAGE_TAG_BYTES;
export const EC_RAW_PUBLIC_KEY_BYTES = 65;
export const KEM_KEY_ID_BYTES = 8;
export const KEM_CHECK_BYTES = 8;

export async function generateExchangeKeyPair() {
  return crypto.subtle.generateKey(EXCHANGE_ALGO, true, ['deriveBits']);
}

export async function importExchangePublicKey(jwk) {
  const { kty, crv, x, y } = jwk;
  return crypto.subtle.importKey('jwk', { kty, crv, x, y }, EXCHANGE_ALGO, true, []);
}

export async function importExchangePrivateKey(jwk) {
  const { kty, crv, x, y, d } = jwk;
  return crypto.subtle.importKey('jwk', { kty, crv, x, y, d }, EXCHANGE_ALGO, false, ['deriveBits']);
}

export function rawFromPublicJwk(jwk) {
  const x = fromBase64Url(jwk.x);
  const y = fromBase64Url(jwk.y);
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-256' || x.length !== 32 || y.length !== 32) {
    throw new Error('not a P-256 public key');
  }
  return concatBytes(new Uint8Array([0x04]), x, y);
}

export function publicJwkFromRaw(raw) {
  if (raw.length !== EC_RAW_PUBLIC_KEY_BYTES || raw[0] !== 0x04) throw new Error('not an uncompressed P-256 point');
  return { kty: 'EC', crv: 'P-256', x: toBase64Url(raw.slice(1, 33)), y: toBase64Url(raw.slice(33)) };
}

function compareBytes(a, b) {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i += 1) {
    if (a[i] !== b[i]) return a[i] - b[i];
  }
  return a.length - b.length;
}

async function hkdf(ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-256', salt: HKDF_SALT, info }, key, bytes * 8));
}

export async function deriveSealKey(ikm, info) {
  return crypto.subtle.importKey('raw', await hkdf(ikm, info, 32), { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']);
}

export async function kemKeyId(kemPublicKey) {
  return (await sha256Bytes(kemPublicKey)).slice(0, KEM_KEY_ID_BYTES);
}

export async function kemCiphertextCheck(sharedSecret, kemCiphertext) {
  return hkdf(sharedSecret, concatBytes(utf8Bytes(KEM_CHECK_LABEL), await sha256Bytes(kemCiphertext)), KEM_CHECK_BYTES);
}

export async function importMessageKey(bytes, usage) {
  return crypto.subtle.importKey('raw', bytes, { name: 'AES-GCM' }, false, [usage]);
}

export async function deriveMessageKeys(handshake) {
  const { send, receive } = await deriveDirectionBytes(handshake);
  return {
    sendKey: await importMessageKey(send, 'encrypt'),
    receiveKey: await importMessageKey(receive, 'decrypt'),
    roots: { send, receive },
  };
}

async function deriveDirectionBytes({ myPrivateKey, myPublicKey, theirPublicKey, myKem, theirKem }) {
  const myRaw = new Uint8Array(await crypto.subtle.exportKey('raw', await importExchangePublicKey(myPublicKey)));
  const theirEcdhKey = await importExchangePublicKey(theirPublicKey);
  const theirRaw = new Uint8Array(await crypto.subtle.exportKey('raw', theirEcdhKey));
  const order = compareBytes(myRaw, theirRaw);
  if (order === 0) {
    throw new Error('Both sides of this contact have the same public key - you imported your own key instead of theirs.');
  }

  const ecdhSecret = new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: theirEcdhKey },
    await importExchangePrivateKey(myPrivateKey),
    256,
  ));

  const [lower, higher] = order < 0 ? [myRaw, theirRaw] : [theirRaw, myRaw];
  const [lowerKem, higherKem] = order < 0 ? [myKem, theirKem] : [theirKem, myKem];
  const transcript = await sha256Bytes(concatBytes(
    lowerKem.kemKeyHash, higherKem.kemKeyHash, lowerKem.receivedCiphertextHash, higherKem.receivedCiphertextHash,
  ));
  const ikm = concatBytes(ecdhSecret, lowerKem.receivedSecret, higherKem.receivedSecret);
  const info = concatBytes(utf8Bytes(HKDF_LABEL), lower, higher, transcript);
  const okm = await hkdf(ikm, info, 64);

  const lowerOutgoing = okm.slice(0, 32);
  const higherOutgoing = okm.slice(32, 64);
  const [send, receive] = order < 0 ? [lowerOutgoing, higherOutgoing] : [higherOutgoing, lowerOutgoing];
  return { send, receive };
}

const EXCHANGE_ALGO_V6 = { name: 'ECDH', namedCurve: 'P-384' };
const HKDF_LABEL_V6 = 'phoenician/v6';
const REPLY_TAG_LABEL_V6 = 'phoenician/v6/reply';
const CONFIRM_TAG_LABEL_V6 = 'phoenician/v6/confirm';
const CONFIRM_ROLE_LOWER_V6 = 0x01;
const CONFIRM_ROLE_HIGHER_V6 = 0x02;
const HKDF_SALT_V6 = new Uint8Array(48);
const TRANSCRIPT_VERSION_V6 = 6;
const EC_COORDINATE_BYTES_V6 = 48;

export const EC_RAW_PUBLIC_KEY_BYTES_V6 = 1 + 2 * EC_COORDINATE_BYTES_V6;
export const ECDH_SECRET_BYTES_V6 = 48;
export const KEM_KEY_HASH_BYTES_V6 = 48;
export const ROOT_BYTES_V6 = 32;
export const CONFIRM_KEY_BYTES_V6 = 32;
export const HANDSHAKE_TAG_BYTES_V6 = 48;

const HANDSHAKE_OUTPUT_BYTES_V6 = 2 * ROOT_BYTES_V6 + CONFIRM_KEY_BYTES_V6;

export async function sha384Bytes(data) {
  return new Uint8Array(await crypto.subtle.digest('SHA-384', utf8Bytes(data)));
}

export async function generateExchangeKeyPairV6() {
  return crypto.subtle.generateKey(EXCHANGE_ALGO_V6, true, ['deriveBits']);
}

export async function importExchangePublicKeyV6(jwk) {
  const { kty, crv, x, y } = jwk;
  return crypto.subtle.importKey('jwk', { kty, crv, x, y }, EXCHANGE_ALGO_V6, true, []);
}

export async function importExchangePrivateKeyV6(jwk) {
  const { kty, crv, x, y, d } = jwk;
  return crypto.subtle.importKey('jwk', { kty, crv, x, y, d }, EXCHANGE_ALGO_V6, false, ['deriveBits']);
}

export function rawFromPublicJwkV6(jwk) {
  const x = fromBase64Url(jwk.x);
  const y = fromBase64Url(jwk.y);
  if (jwk.kty !== 'EC' || jwk.crv !== 'P-384' || x.length !== EC_COORDINATE_BYTES_V6 || y.length !== EC_COORDINATE_BYTES_V6) {
    throw new Error('not a P-384 public key');
  }
  return concatBytes(new Uint8Array([0x04]), x, y);
}

export function publicJwkFromRawV6(raw) {
  if (raw.length !== EC_RAW_PUBLIC_KEY_BYTES_V6 || raw[0] !== 0x04) throw new Error('not an uncompressed P-384 point');
  const yStart = 1 + EC_COORDINATE_BYTES_V6;
  return { kty: 'EC', crv: 'P-384', x: toBase64Url(raw.slice(1, yStart)), y: toBase64Url(raw.slice(yStart)) };
}

const P384_P = 2n ** 384n - 2n ** 128n - 2n ** 96n + 2n ** 32n - 1n;
const P384_B = 0xb3312fa7e23ee7e4988e056be3f82d19181d9c6efe8141120314088f5013875ac656398d8a2ed19d2a85c8edd3ec2aefn;

const bigIntFromBytes = (bytes) => BigInt(`0x${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('') || '0'}`);

export function isP384PointV6(raw) {
  if (!(raw instanceof Uint8Array) || raw.length !== EC_RAW_PUBLIC_KEY_BYTES_V6 || raw[0] !== 0x04) return false;
  const yStart = 1 + EC_COORDINATE_BYTES_V6;
  const x = bigIntFromBytes(raw.subarray(1, yStart));
  const y = bigIntFromBytes(raw.subarray(yStart));
  if (x >= P384_P || y >= P384_P) return false;
  return (y * y - (x * x * x - 3n * x + P384_B)) % P384_P === 0n;
}

export async function kemKeyIdV6(kemPublicKey) {
  return (await sha384Bytes(kemPublicKey)).slice(0, KEM_KEY_ID_BYTES);
}

export async function deriveEcdhSecretV6(myPrivateJwk, theirPublicJwk) {
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: 'ECDH', public: await importExchangePublicKeyV6(theirPublicJwk) },
    await importExchangePrivateKeyV6(myPrivateJwk),
    ECDH_SECRET_BYTES_V6 * 8,
  ));
}

async function hkdfSha384(ikm, info, bytes) {
  const key = await crypto.subtle.importKey('raw', ikm, 'HKDF', false, ['deriveBits']);
  return new Uint8Array(await crypto.subtle.deriveBits({ name: 'HKDF', hash: 'SHA-384', salt: HKDF_SALT_V6, info }, key, bytes * 8));
}

function requireKemMaterialV6(kem, who) {
  if (!(kem?.kemKeyHash instanceof Uint8Array) || kem.kemKeyHash.length !== KEM_KEY_HASH_BYTES_V6
    || !(kem.receivedCiphertextHash instanceof Uint8Array) || kem.receivedCiphertextHash.length !== KEM_KEY_HASH_BYTES_V6
    || !(kem.receivedSecret instanceof Uint8Array) || kem.receivedSecret.length !== KEM_SHARED_SECRET_BYTES) {
    throw new Error(`${who} KEM material is not v6: two SHA-384 hashes and a 32-byte secret`);
  }
}

async function deriveV6({ myPrivateKey, myPublicKey, theirPublicKey, myKem, theirKem }) {
  requireKemMaterialV6(myKem, 'my');
  requireKemMaterialV6(theirKem, 'their');
  const myRaw = new Uint8Array(await crypto.subtle.exportKey('raw', await importExchangePublicKeyV6(myPublicKey)));
  const theirRaw = new Uint8Array(await crypto.subtle.exportKey('raw', await importExchangePublicKeyV6(theirPublicKey)));
  const order = compareBytes(myRaw, theirRaw);
  if (order === 0) {
    throw new Error('Both sides of this contact have the same public key - you imported your own key instead of theirs.');
  }

  const ecdhSecret = await deriveEcdhSecretV6(myPrivateKey, theirPublicKey);
  const [lower, higher] = order < 0 ? [myRaw, theirRaw] : [theirRaw, myRaw];
  const [lowerKem, higherKem] = order < 0 ? [myKem, theirKem] : [theirKem, myKem];
  const transcript = await sha384Bytes(concatBytes(
    new Uint8Array([TRANSCRIPT_VERSION_V6]), lowerKem.kemKeyHash, higherKem.kemKeyHash, lowerKem.receivedCiphertextHash, higherKem.receivedCiphertextHash,
  ));
  const ikm = concatBytes(ecdhSecret, lowerKem.receivedSecret, higherKem.receivedSecret);
  const info = concatBytes(utf8Bytes(HKDF_LABEL_V6), lower, higher, transcript);
  const okm = await hkdfSha384(ikm, info, HANDSHAKE_OUTPUT_BYTES_V6);
  ecdhSecret.fill(0);
  ikm.fill(0);

  const lowerOutgoing = okm.slice(0, ROOT_BYTES_V6);
  const higherOutgoing = okm.slice(ROOT_BYTES_V6, 2 * ROOT_BYTES_V6);
  const confirmKey = okm.slice(2 * ROOT_BYTES_V6);
  okm.fill(0);
  const [send, receive] = order < 0 ? [lowerOutgoing, higherOutgoing] : [higherOutgoing, lowerOutgoing];
  return { roots: { send, receive }, confirmKey, iAmLower: order < 0, confirmInput: concatBytes(lower, higher, transcript) };
}

export async function deriveRootsV6(material) {
  const { roots, confirmKey } = await deriveV6(material);
  confirmKey.fill(0);
  return { roots };
}

async function confirmationTagV6(key, role, confirmInput) {
  const message = concatBytes(utf8Bytes(CONFIRM_TAG_LABEL_V6), new Uint8Array([role]), confirmInput);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, message));
}

export async function deriveHandshakeV6(material) {
  const { roots, confirmKey, iAmLower, confirmInput } = await deriveV6(material);
  try {
    const key = await crypto.subtle.importKey('raw', confirmKey, { name: 'HMAC', hash: 'SHA-384' }, false, ['sign']);
    const [myRole, theirRole] = iAmLower ? [CONFIRM_ROLE_LOWER_V6, CONFIRM_ROLE_HIGHER_V6] : [CONFIRM_ROLE_HIGHER_V6, CONFIRM_ROLE_LOWER_V6];
    return {
      roots,
      myConfirmTag: await confirmationTagV6(key, myRole, confirmInput),
      theirConfirmTag: await confirmationTagV6(key, theirRole, confirmInput),
    };
  } finally {
    confirmKey.fill(0);
  }
}

export async function deriveReplyTagV6({ myPrivateKey, theirPublicKey, sharedSecret, sender, receiver, ciphertextHash }) {
  if (!(sharedSecret instanceof Uint8Array) || sharedSecret.length !== KEM_SHARED_SECRET_BYTES
    || !(ciphertextHash instanceof Uint8Array) || ciphertextHash.length !== KEM_KEY_HASH_BYTES_V6
    || [sender, receiver].some(({ kemKeyHash }) => !(kemKeyHash instanceof Uint8Array) || kemKeyHash.length !== KEM_KEY_HASH_BYTES_V6)) {
    throw new Error('a v6 reply tag needs a 32-byte secret and SHA-384 hashes');
  }
  const ecdhSecret = await deriveEcdhSecretV6(myPrivateKey, theirPublicKey);
  const ikm = concatBytes(ecdhSecret, sharedSecret);
  const info = concatBytes(
    utf8Bytes(REPLY_TAG_LABEL_V6), rawFromPublicJwkV6(sender.publicKey), rawFromPublicJwkV6(receiver.publicKey),
    sender.kemKeyHash, receiver.kemKeyHash, ciphertextHash,
  );
  try {
    return await hkdfSha384(ikm, info, HANDSHAKE_TAG_BYTES_V6);
  } finally {
    ecdhSecret.fill(0);
    ikm.fill(0);
  }
}

export async function sealMessage(key, payloadBytes) {
  const nonce = crypto.getRandomValues(new Uint8Array(MESSAGE_NONCE_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv: nonce }, key, payloadBytes));
  return concatBytes(nonce, sealed);
}

export async function openMessage(key, wireBytes) {
  if (wireBytes.length <= MESSAGE_OVERHEAD_BYTES) {
    throw new Error('message is too short to be complete');
  }
  try {
    const payload = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: wireBytes.slice(0, MESSAGE_NONCE_BYTES) },
      key,
      wireBytes.slice(MESSAGE_NONCE_BYTES),
    );
    return new Uint8Array(payload);
  } catch {
    throw new Error('message failed authentication (wrong contact, or it was altered or not copied completely)');
  }
}

export async function sealBytes(key, bytes, aad) {
  const nonce = crypto.getRandomValues(new Uint8Array(MESSAGE_NONCE_BYTES));
  const sealed = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv: nonce, additionalData: utf8Bytes(aad) },
    key,
    bytes,
  ));
  return concatBytes(nonce, sealed);
}

export async function openBytes(key, wireBytes, aad) {
  if (wireBytes.length <= MESSAGE_OVERHEAD_BYTES) {
    throw new Error('sealed data is too short to be complete');
  }
  try {
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: wireBytes.slice(0, MESSAGE_NONCE_BYTES), additionalData: utf8Bytes(aad) },
      key,
      wireBytes.slice(MESSAGE_NONCE_BYTES),
    );
    return new Uint8Array(plain);
  } catch {
    throw new Error('sealed data failed authentication (wrong contact or label, or it was altered)');
  }
}

export const HISTORY_KEY_BYTES = 32;
export const HISTORY_ENTRY_VERSION = 1;
const HISTORY_AAD = 'phoenician/history/1';

export function generateHistoryKey() {
  return crypto.getRandomValues(new Uint8Array(HISTORY_KEY_BYTES));
}

function assertHistoryKey(keyBytes) {
  if (!(keyBytes instanceof Uint8Array) || keyBytes.length !== HISTORY_KEY_BYTES) throw new TypeError('history key must be 32 bytes');
}

export async function sealHistoryEntry(keyBytes, plaintext) {
  assertHistoryKey(keyBytes);
  if (typeof plaintext !== 'string' || plaintext === '') throw new TypeError('history entry must be a non-empty string');
  const key = await importMessageKey(keyBytes, 'encrypt');
  return { v: HISTORY_ENTRY_VERSION, data: toBase64(await sealBytes(key, utf8Bytes(plaintext), HISTORY_AAD)) };
}

export async function openHistoryEntry(keyBytes, sealed) {
  assertHistoryKey(keyBytes);
  if (!sealed || sealed.v !== HISTORY_ENTRY_VERSION || typeof sealed.data !== 'string') throw new Error('not a sealed history entry');
  let wire;
  try {
    wire = fromBase64(sealed.data);
  } catch {
    throw new Error('not a sealed history entry');
  }
  return utf8Text(await openBytes(await importMessageKey(keyBytes, 'decrypt'), wire, HISTORY_AAD));
}

const PBKDF2_ITERATIONS = 100_000;
const AES_GCM_IV_BYTES = 12;
export const MIN_BACKUP_PASSPHRASE_LENGTH = 8;

async function deriveKeyFromSecret(secret, salt) {
  const keyMaterial = await crypto.subtle.importKey('raw', utf8Bytes(secret), 'PBKDF2', false, ['deriveKey']);
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', salt, iterations: PBKDF2_ITERATIONS, hash: 'SHA-256' },
    keyMaterial,
    { name: 'AES-GCM', length: 256 },
    false,
    ['encrypt', 'decrypt'],
  );
}

async function encryptText(key, plaintext) {
  const iv = crypto.getRandomValues(new Uint8Array(AES_GCM_IV_BYTES));
  const ciphertext = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, utf8Bytes(plaintext));
  return { iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ciphertext)) };
}

async function decryptText(key, { iv, ciphertext }) {
  const plaintext = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: fromBase64(iv) }, key, fromBase64(ciphertext));
  return utf8Text(plaintext);
}

export async function encryptBackup(passphrase, plaintext) {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const key = await deriveKeyFromSecret(passphrase, salt);
  return { salt: toBase64(salt), ...(await encryptText(key, plaintext)) };
}

export async function decryptBackup(passphrase, { salt, iv, ciphertext }) {
  const key = await deriveKeyFromSecret(passphrase, fromBase64(salt));
  return decryptText(key, { iv, ciphertext });
}

export async function deriveVaultKey(pin, vaultSaltHex) {
  return deriveKeyFromSecret(pin, fromHex(vaultSaltHex));
}

export async function encryptVault(vaultKey, plaintext) {
  return encryptText(vaultKey, plaintext);
}

export async function decryptVault(vaultKey, envelope) {
  return decryptText(vaultKey, envelope);
}
