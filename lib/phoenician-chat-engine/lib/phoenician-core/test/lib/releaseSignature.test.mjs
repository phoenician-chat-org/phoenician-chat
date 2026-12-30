import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  RELEASE_SIGNATURE_CONTEXT, RELEASE_SIGNATURE_ALGORITHM, RELEASE_SIGNATURE_SUFFIX,
  releaseSignatureMessage, releaseKeyId, parseReleaseKeys, formatReleaseKeys,
  parseReleaseSignature, formatReleaseSignature, verifyReleaseSignature,
} from '../../js/lib/releaseSignature.js';
import { slh_dsa_sha2_128s } from '../../js/lib/vendor/noblesig.js';
import { concatBytes, toBase64, toHex, utf8Bytes, utf8Text } from '../../js/lib/bytes.js';

const SIGNATURE_BYTES = 7856;
const fixture = (name) => new Uint8Array(readFileSync(new URL(`../fixtures/release-signature/${name}`, import.meta.url)));

const file = fixture('SHA256SUMS');
const minisig = fixture('SHA256SUMS.minisig');
const signature = fixture(`SHA256SUMS${RELEASE_SIGNATURE_SUFFIX}`);
const signatureText = utf8Text(signature);
const keyFileText = utf8Text(fixture('test-only-slh-dsa.pub'));
const signerKeys = parseReleaseKeys(keyFileText);
const signer = signerKeys[0];

function patternedBytes(length, seed) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 131 + seed) & 0xff;
  return bytes;
}

const otherPublicKey = patternedBytes(32, 7);
const otherKey = { keyId: releaseKeyId(otherPublicKey), publicKey: otherPublicKey };

function withFlippedByte(bytes, index) {
  const changed = Uint8Array.from(bytes);
  changed[index] ^= 0x01;
  return changed;
}

const keyLine = (keyId, publicKey) => `${RELEASE_SIGNATURE_ALGORITHM} ${keyId} ${toBase64(publicKey)}\n`;
const signatureFile = (text) => utf8Bytes(text);
const verifies = (overrides = {}) => verifyReleaseSignature({ file, minisig, signature, keys: signerKeys, ...overrides });

test('the message of a 2-byte file and a 3-byte minisig is the exact expected bytes', () => {
  const message = releaseSignatureMessage(Uint8Array.of(0x00, 0xff), Uint8Array.of(0x0a, 0x41, 0x80));
  assert.deepEqual(message, concatBytes(
    utf8Bytes('phoenician release signature v1'),
    Uint8Array.of(0x0a, 0x32, 0x0a, 0x00, 0xff, 0x33, 0x0a, 0x0a, 0x41, 0x80),
  ));
  assert.equal(Object.getPrototypeOf(message), Uint8Array.prototype);
});

test('the message of an empty file and an empty minisig carries both zero lengths', () => {
  assert.deepEqual(
    releaseSignatureMessage(new Uint8Array(0), new Uint8Array(0)),
    utf8Bytes(`${RELEASE_SIGNATURE_CONTEXT}\n0\n0\n`),
  );
});

test('a Buffer gives the same message as the same bytes in a Uint8Array', () => {
  assert.deepEqual(releaseSignatureMessage(Buffer.from(file), Buffer.from(minisig)), releaseSignatureMessage(file, minisig));
});

test('the message is refused for anything but bytes', () => {
  for (const value of ['ab', null, undefined, [1, 2], new ArrayBuffer(2)]) {
    assert.throws(() => releaseSignatureMessage(value, minisig), TypeError);
    assert.throws(() => releaseSignatureMessage(file, value), TypeError);
  }
});

test('the key id is the first 8 bytes of SHA-256 over the algorithm name and the key, in lower-case hex', () => {
  const expected = createHash('sha256').update(RELEASE_SIGNATURE_ALGORITHM).update(otherPublicKey).digest('hex').slice(0, 16);
  assert.equal(releaseKeyId(otherPublicKey), expected);
  assert.equal(releaseKeyId(Buffer.from(otherPublicKey)), expected);
});

test('a key id is refused for a key that is not 32 bytes', () => {
  assert.throws(() => releaseKeyId(new Uint8Array(31)));
  assert.throws(() => releaseKeyId(new Uint8Array(33)));
  assert.throws(() => releaseKeyId(toBase64(otherPublicKey)), TypeError);
});

test('the fixture key file parses to its one key', () => {
  assert.equal(signerKeys.length, 1);
  assert.equal(signer.publicKey.length, 32);
  assert.equal(signer.keyId, releaseKeyId(signer.publicKey));
});

test('a key file of two keys parses in file order', () => {
  const keys = parseReleaseKeys(keyLine(otherKey.keyId, otherPublicKey) + keyFileText);
  assert.deepEqual(keys, [otherKey, signer]);
});

test('formatted keys parse back to the same keys', () => {
  for (const publicKeys of [[signer.publicKey], [otherPublicKey, signer.publicKey]]) {
    const parsed = parseReleaseKeys(formatReleaseKeys(publicKeys));
    assert.deepEqual(parsed.map((key) => key.publicKey), publicKeys);
  }
  assert.equal(formatReleaseKeys([signer.publicKey]), keyFileText);
});

test('a key file is refused with no key, three keys, a duplicate or a key id that is not its key\'s', () => {
  const thirdPublicKey = patternedBytes(32, 99);
  const third = keyLine(releaseKeyId(thirdPublicKey), thirdPublicKey);
  const other = keyLine(otherKey.keyId, otherPublicKey);
  const malformed = {
    empty: '',
    'blank line only': '\n',
    'three keys': keyFileText + other + third,
    duplicate: keyFileText + keyFileText,
    'mismatched id': keyLine(otherKey.keyId, signer.publicKey),
    CRLF: keyFileText.replace('\n', '\r\n'),
    'no final line feed': keyFileText.slice(0, -1),
    'trailing blank line': `${keyFileText}\n`,
    'upper-case id': keyFileText.replace(signer.keyId, signer.keyId.toUpperCase()),
    'another algorithm': keyFileText.replace(RELEASE_SIGNATURE_ALGORITHM, 'slh-dsa-sha2-128f'),
    'short key': `${RELEASE_SIGNATURE_ALGORITHM} ${signer.keyId} ${toBase64(signer.publicKey.subarray(0, 31))}\n`,
    'unpadded base64': keyFileText.replace('=\n', '\n'),
    'two spaces': keyFileText.replace(' ', '  '),
    'trailing field': keyFileText.replace('\n', ' extra\n'),
  };
  for (const [name, text] of Object.entries(malformed)) {
    assert.throws(() => parseReleaseKeys(text), undefined, name);
  }
  assert.throws(() => parseReleaseKeys(utf8Bytes(keyFileText)), TypeError);
});

test('keys are not formatted for no key, three keys, a duplicate or a key of another size', () => {
  assert.throws(() => formatReleaseKeys([]));
  assert.throws(() => formatReleaseKeys([signer.publicKey, otherPublicKey, patternedBytes(32, 99)]));
  assert.throws(() => formatReleaseKeys([signer.publicKey, Uint8Array.from(signer.publicKey)]));
  assert.throws(() => formatReleaseKeys([new Uint8Array(31)]));
  assert.throws(() => formatReleaseKeys(signer.publicKey));
});

test('the fixture signature file parses to the signer\'s key id and 7,856 signature bytes', () => {
  const parsed = parseReleaseSignature(signatureText);
  assert.equal(parsed.keyId, signer.keyId);
  assert.equal(parsed.signature.length, SIGNATURE_BYTES);
});

test('a formatted signature is the file OpenSSL\'s signature was wrapped into, and parses back', () => {
  const parsed = parseReleaseSignature(signatureText);
  assert.equal(formatReleaseSignature(parsed.keyId, parsed.signature), signatureText);
  const made = patternedBytes(SIGNATURE_BYTES, 3);
  assert.deepEqual(parseReleaseSignature(formatReleaseSignature(otherKey.keyId, made)), { keyId: otherKey.keyId, signature: made });
});

test('a signature is not formatted with a malformed key id or another signature length', () => {
  const made = patternedBytes(SIGNATURE_BYTES, 3);
  for (const keyId of ['', signer.keyId.slice(1), signer.keyId.toUpperCase(), `${signer.keyId}0`, null]) {
    assert.throws(() => formatReleaseSignature(keyId, made));
  }
  assert.throws(() => formatReleaseSignature(signer.keyId, made.subarray(1)));
  assert.throws(() => formatReleaseSignature(signer.keyId, toBase64(made)), TypeError);
});

function nonCanonicalBase64(text) {
  const [first, second] = text.split('\n');
  const lastSymbol = second.at(-2);
  const sameBytesOtherBits = String.fromCharCode(lastSymbol.charCodeAt(0) + 1);
  assert.deepEqual(Buffer.from(`${second.slice(0, -2)}${sameBytesOtherBits}=`, 'base64'), Buffer.from(second, 'base64'));
  return `${first}\n${second.slice(0, -2)}${sameBytesOtherBits}=\n`;
}

function malformedSignatureFiles() {
  const [first, second] = signatureText.split('\n');
  const { signature: raw } = parseReleaseSignature(signatureText);
  return {
    empty: '',
    CRLF: `${first}\r\n${second}\r\n`,
    'CRLF on the first line only': `${first}\r\n${second}\n`,
    'extra line': `${signatureText}${second}\n`,
    'extra blank line': `${signatureText}\n`,
    'leading blank line': `\n${signatureText}`,
    'no final line feed': signatureText.slice(0, -1),
    'non-canonical base64': nonCanonicalBase64(signatureText),
    'unpadded base64': `${first}\n${second.replace('=', '')}\n`,
    'base64url': `${first}\n${second.replace(/\+/g, '-').replace(/\//g, '_')}\n`,
    'one byte short': `${first}\n${toBase64(raw.subarray(1))}\n`,
    'one byte long': `${first}\n${toBase64(concatBytes(raw, Uint8Array.of(0)))}\n`,
    'another algorithm': `slh-dsa-sha2-128f ${signer.keyId}\n${second}\n`,
    'upper-case key id': `${RELEASE_SIGNATURE_ALGORITHM} ${signer.keyId.toUpperCase()}\n${second}\n`,
    'short key id': `${RELEASE_SIGNATURE_ALGORITHM} ${signer.keyId.slice(1)}\n${second}\n`,
    'free text after the key id': `${first} note\n${second}\n`,
    'byte order mark': `﻿${signatureText}`,
    'trailing space': `${first}\n${second} \n`,
  };
}

test('every malformed signature file is refused by the parser and does not verify', () => {
  for (const [name, text] of Object.entries(malformedSignatureFiles())) {
    assert.throws(() => parseReleaseSignature(text), undefined, name);
    assert.equal(verifies({ signature: signatureFile(text) }), false, name);
  }
  assert.throws(() => parseReleaseSignature(signature), TypeError);
});

test('the OpenSSL signature verifies', () => {
  assert.equal(verifies(), true);
  assert.equal(verifies({ file: Buffer.from(file), minisig: Buffer.from(minisig), signature: Buffer.from(signature) }), true);
});

test('one changed byte in the file fails', () => {
  for (const index of [0, file.length - 1]) assert.equal(verifies({ file: withFlippedByte(file, index) }), false);
  assert.equal(verifies({ file: file.subarray(0, file.length - 1) }), false);
});

test('one changed byte in the minisig fails, and so does another minisig for the same file', () => {
  for (const index of [0, minisig.length - 1]) assert.equal(verifies({ minisig: withFlippedByte(minisig, index) }), false);
  const otherMinisig = utf8Bytes(utf8Text(minisig).replace('test-only v0.0.0', 'test-only v0.0.1'));
  assert.notDeepEqual(otherMinisig, minisig);
  assert.equal(verifies({ minisig: otherMinisig }), false);
});

test('bytes moved from the end of the file to the start of the minisig fail', () => {
  const joined = concatBytes(file, minisig);
  assert.equal(verifies({ file: joined.subarray(0, file.length - 1), minisig: joined.subarray(file.length - 1) }), false);
});

test('one changed byte in the signature fails', () => {
  const { keyId, signature: raw } = parseReleaseSignature(signatureText);
  for (const index of [0, 16, SIGNATURE_BYTES >> 1, SIGNATURE_BYTES - 1]) {
    const changed = signatureFile(formatReleaseSignature(keyId, withFlippedByte(raw, index)));
    assert.equal(verifies({ signature: changed }), false);
  }
});

test('a signature made under another context or under none fails', () => {
  for (const name of ['SHA256SUMS.other-context.slhsig', 'SHA256SUMS.no-context.slhsig']) {
    const other = fixture(name);
    const { keyId, signature: raw } = parseReleaseSignature(utf8Text(other));
    assert.equal(keyId, signer.keyId);
    assert.equal(verifies({ signature: other }), false, name);
    const message = releaseSignatureMessage(file, minisig);
    const context = name.includes('other') ? utf8Bytes('phoenician release signature v2') : undefined;
    assert.equal(slh_dsa_sha2_128s.verify(raw, message, signer.publicKey, context ? { context } : {}), true, name);
  }
});

test('a key set of two with the signer second verifies', () => {
  assert.equal(verifies({ keys: [otherKey, signer] }), true);
  assert.equal(verifies({ keys: [signer, otherKey] }), true);
});

test('a signature whose key id is not in the key set does not verify', () => {
  assert.equal(verifies({ keys: [otherKey] }), false);
  const { signature: raw } = parseReleaseSignature(signatureText);
  const unknownId = signatureFile(formatReleaseSignature(otherKey.keyId, raw));
  assert.equal(verifies({ signature: unknownId }), false);
});

test('a signature naming the other pinned key is checked against that key only', () => {
  const { signature: raw } = parseReleaseSignature(signatureText);
  const renamed = signatureFile(formatReleaseSignature(otherKey.keyId, raw));
  assert.equal(verifies({ signature: renamed, keys: [signer, otherKey] }), false);
});

test('a missing or malformed argument gives false, not an exception', () => {
  for (const overrides of [
    { file: undefined }, { minisig: null }, { signature: undefined }, { signature: signatureText },
    { keys: undefined }, { keys: [] }, { keys: keyFileText }, { keys: [signer, otherKey, signer] },
    { keys: [{ keyId: signer.keyId, publicKey: toHex(signer.publicKey) }] },
    { keys: [{ keyId: signer.keyId, publicKey: signer.publicKey.subarray(1) }] },
  ]) {
    assert.equal(verifies(overrides), false);
  }
});

test('no argument, null, an empty object or a promise of keys gives false, not an exception', () => {
  assert.equal(verifyReleaseSignature(), false);
  assert.equal(verifyReleaseSignature(null), false);
  assert.equal(verifyReleaseSignature({}), false);
  assert.equal(verifyReleaseSignature('text'), false);
  assert.equal(verifies({ keys: Promise.resolve(signerKeys) }), false);
});

test('an argument whose property throws when read gives false', () => {
  const input = { minisig, signature, keys: signerKeys, get file() { throw new Error('unreadable'); } };
  assert.equal(verifyReleaseSignature(input), false);
});

test('a pinned key whose id is not its own key\'s does not verify', () => {
  assert.equal(verifies({ keys: [{ keyId: otherKey.keyId, publicKey: signer.publicKey }] }), false);
  assert.equal(verifies({ keys: [signer, { keyId: otherKey.keyId, publicKey: signer.publicKey }] }), false);
  assert.equal(verifies({ keys: [{ keyId: signer.keyId, publicKey: otherPublicKey }] }), false);
});

test('every function answers at once, not with a promise', () => {
  assert.equal(typeof verifies(), 'boolean');
  assert.equal(typeof releaseKeyId(signer.publicKey), 'string');
  assert.equal(typeof formatReleaseKeys([signer.publicKey]), 'string');
  assert.equal(Array.isArray(parseReleaseKeys(keyFileText)), true);
});

test('verification leaves its inputs unchanged', () => {
  const before = [file, minisig, signature, signer.publicKey].map((bytes) => Uint8Array.from(bytes));
  verifies();
  assert.deepEqual([file, minisig, signature, signer.publicKey], before);
});
