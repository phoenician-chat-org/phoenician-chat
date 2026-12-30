import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import {
  SEAL_VERSION, SEAL_PREFIX, SEAL_KIND, SEAL_SCOPE, MAX_SEAL_LABEL_BYTES, MAX_SEAL_PURPOSE_BYTES, MAX_SEAL_SECRET_BYTES,
  SEAL_LABEL_PATTERN, SealError, createSealIdentity, sealIdentityOffer, parseSealRecipient, recipientFingerprint,
  sealPurpose, purposeMatches, sealSecret, readSealHeader, openSecret, encodeSealText, decodeSealText,
  encodeDeviceCard, parseDeviceCard, deviceFingerprint, DEVICE_CARD_PREFIX, MAX_DEVICE_CARD_CHARS,
} from '../../js/lib/seal.js';
import { utf8Bytes, utf8Text, toBase64 } from '../../js/lib/bytes.js';
import { MESSAGE_OVERHEAD_BYTES, EC_RAW_PUBLIC_KEY_BYTES_V6 as EC_RAW_PUBLIC_KEY_BYTES, KEM_KEY_ID_BYTES } from '../../js/lib/crypto.js';
import { KEM_1024_CIPHERTEXT_BYTES as KEM_CIPHERTEXT_BYTES } from '../../js/lib/kem.js';

const SEED = Number(process.env.SEAL_FUZZ_SEED ?? 20261121);
const FUZZ_CASES = 2000;
const ARGV = ['bash', '-lc', 'set -e; source ~/opt/android-env.sh && cd android && ./gradlew assembleRelease'];
const SECRET = utf8Bytes('correct horse battery staple');

function makeRng(seed) {
  let s = (seed >>> 0) || 1;
  return () => {
    s ^= s << 13; s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5; s >>>= 0;
    return s / 2 ** 32;
  };
}
const rand = makeRng(SEED);
const below = (n) => Math.floor(rand() * n);
const randomBytes = (n) => Uint8Array.from({ length: n }, () => below(256));

let identity;
let other;
let offer;
let record;

before(async () => {
  identity = await createSealIdentity();
  other = await createSealIdentity();
  offer = parseSealRecipient(await sealIdentityOffer(identity));
  record = await sealSecret({ offer, secret: SECRET, label: 'TP_KEYSTORE_PASSWORD', purpose: ARGV });
});

async function codeOf(promise) {
  try {
    await promise;
  } catch (error) {
    assert.ok(error instanceof SealError, `expected a SealError, got ${error?.constructor?.name}: ${error?.message}`);
    return error.code;
  }
  return assert.fail('expected a SealError');
}

test('constants', () => {
  assert.equal(SEAL_VERSION, 2);
  assert.equal(SEAL_PREFIX, 'PHS1:');
  assert.deepEqual(SEAL_KIND, { env: 1, file: 2, fileKey: 3 });
  assert.deepEqual(SEAL_SCOPE, { recipient: 1, purpose: 2 });
  assert.equal(MAX_SEAL_LABEL_BYTES, 64);
  assert.equal(MAX_SEAL_PURPOSE_BYTES, 4096);
  assert.equal(MAX_SEAL_SECRET_BYTES, 16384);
  assert.ok(SEAL_LABEL_PATTERN.test('A_1'));
});

test('an identity is JSON-safe, offers a PH4: text, and the offer parses back to its own keys', async () => {
  const copy = JSON.parse(JSON.stringify(identity));
  assert.deepEqual(copy, identity);
  assert.equal(copy.version, 2);
  const offerText = await sealIdentityOffer(copy);
  assert.ok(offerText.startsWith('PH4:'));
  const parsed = parseSealRecipient(offerText);
  assert.deepEqual(parsed.publicKey, identity.publicKey);
  assert.equal(parsed.kemPublicKey.length, 1568);
  assert.equal(await codeOf(Promise.resolve().then(() => parseSealRecipient('PH9:abc'))), 'NEWER_VERSION');
  assert.equal(await codeOf(Promise.resolve().then(() => parseSealRecipient('not a key'))), 'NOT_PARSEABLE');
  assert.equal(await codeOf(Promise.resolve().then(() => parseSealRecipient(JSON.stringify({ phoenician: 4 })))), 'NOT_PARSEABLE');
});

test('a fingerprint is 32 hex characters, stable per identity and different between identities', async () => {
  const first = await recipientFingerprint(offer);
  assert.match(first, /^[0-9a-f]{32}$/);
  assert.equal(await recipientFingerprint(parseSealRecipient(await sealIdentityOffer(identity))), first);
  assert.notEqual(await recipientFingerprint(parseSealRecipient(await sealIdentityOffer(other))), first);
});

test('an env secret round-trips and reports its header fields', async () => {
  const opened = await openSecret({ identity, record, argv: ARGV });
  assert.deepEqual(opened, {
    label: 'TP_KEYSTORE_PASSWORD', kind: SEAL_KIND.env, scope: SEAL_SCOPE.purpose, purpose: ARGV, notAfter: 0, secret: SECRET,
  });
  assert.deepEqual(readSealHeader(record), {
    version: 2, kind: SEAL_KIND.env, scope: SEAL_SCOPE.purpose, notAfter: 0, label: 'TP_KEYSTORE_PASSWORD', purpose: ARGV,
    recipientKeyId: readSealHeader(record).recipientKeyId,
  });
  assert.equal(readSealHeader(record).recipientKeyId.length, KEM_KEY_ID_BYTES);
});

test('a 4 KB file-kind secret round-trips through the text form', async () => {
  const secret = randomBytes(4096);
  const text = encodeSealText(await sealSecret({ offer, secret, label: 'RELEASE_KEY', kind: SEAL_KIND.file, purpose: ['minisign', '*'] }));
  assert.ok(text.startsWith('PHS1:'));
  const opened = await openSecret({ identity, record: decodeSealText(text), argv: ['minisign', 'anything'] });
  assert.equal(opened.kind, SEAL_KIND.file);
  assert.deepEqual(opened.secret, secret);
});

test('two seals of the same secret differ (fresh ephemeral key, KEM ciphertext and nonce)', async () => {
  const again = await sealSecret({ offer, secret: SECRET, label: 'TP_KEYSTORE_PASSWORD', purpose: ARGV });
  assert.notDeepEqual(again, record);
});

test('a second identity gets WRONG_RECIPIENT before any decryption', async () => {
  assert.equal(await codeOf(openSecret({ identity: other, record, argv: ARGV })), 'WRONG_RECIPIENT');
});

test('the purpose pattern: exact, wildcard, escaped literal, length', async () => {
  assert.equal(purposeMatches(ARGV, ARGV), true);
  assert.equal(purposeMatches(['minisign', '*', '-c', '*'], ['minisign', '-S', '-c', 'tox v0.3.2']), false);
  assert.equal(purposeMatches(['minisign', '-S', '-c', '*'], ['minisign', '-S', '-c', 'tox v0.3.2']), true);
  for (const option of ['-S', '--receive-pack=x', '-', '--']) {
    assert.equal(purposeMatches(['git', 'push', '*'], ['git', 'push', option]), false, option);
    assert.equal(purposeMatches(['git', 'push', '*-'], ['git', 'push', option]), true, option);
  }
  assert.equal(purposeMatches(['git', 'push', '*-'], ['git', 'push', 'origin']), true);
  assert.equal(purposeMatches(['echo', '\\*-'], ['echo', '*-']), true);
  assert.equal(purposeMatches(['echo', '\\*-'], ['echo', '-x']), false);
  assert.equal(purposeMatches(['cat', '*'], ['cat', 'a-b']), true);
  assert.equal(purposeMatches(['echo', '\\*'], ['echo', '*']), true);
  assert.equal(purposeMatches(['echo', '\\*'], ['echo', 'x']), false);
  assert.equal(purposeMatches(['echo', '\\\\x'], ['echo', '\\x']), true);
  assert.equal(purposeMatches(ARGV, ARGV.slice(0, 2)), false);
  assert.equal(purposeMatches(ARGV, [...ARGV, 'extra']), false);
  assert.equal(purposeMatches(ARGV, null), false);
  assert.equal(purposeMatches('bash', ['bash']), false);
  assert.equal(await codeOf(openSecret({ identity, record, argv: [...ARGV, 'extra'] })), 'SCOPE_MISMATCH');
  assert.equal(await codeOf(openSecret({ identity, record, argv: ARGV.slice(0, 2) })), 'SCOPE_MISMATCH');
  assert.equal(await codeOf(openSecret({ identity, record, argv: null })), 'SCOPE_MISMATCH');
  const wild = await sealSecret({ offer, secret: SECRET, label: 'X', purpose: ['minisign', '*'] });
  assert.deepEqual((await openSecret({ identity, record: wild, argv: ['minisign', 'whatever'] })).secret, SECRET);
  assert.equal(await codeOf(openSecret({ identity, record: wild, argv: ['minisign'] })), 'SCOPE_MISMATCH');
});

test('an option-like token in a * slot is refused before decryption; a *- slot accepts it', async () => {
  const push = await sealSecret({ offer, secret: SECRET, label: 'GIT_SSH_KEY', purpose: ['git', 'push', '*', '*'] });
  assert.equal(await codeOf(openSecret({ identity, record: push, argv: ['git', 'push', '--receive-pack=evil', 'main'] })), 'SCOPE_MISMATCH');
  assert.deepEqual((await openSecret({ identity, record: push, argv: ['git', 'push', 'origin', 'main'] })).secret, SECRET);
  const loose = await sealSecret({ offer, secret: SECRET, label: 'X', purpose: ['tool', '*-'] });
  assert.deepEqual((await openSecret({ identity, record: loose, argv: ['tool', '--verbose'] })).secret, SECRET);
});

test('a recipient-scoped secret opens with any argv and with none', async () => {
  const loose = await sealSecret({ offer, secret: SECRET, label: 'GH_TOKEN', scope: SEAL_SCOPE.recipient });
  assert.deepEqual((await openSecret({ identity, record: loose })).secret, SECRET);
  assert.deepEqual((await openSecret({ identity, record: loose, argv: ['anything', 'at', 'all'] })).secret, SECRET);
  assert.deepEqual(readSealHeader(loose).purpose, []);
  assert.equal(readSealHeader(loose).scope, SEAL_SCOPE.recipient);
});

test('notAfter in seconds against now in milliseconds; 0 never expires', async () => {
  const expiring = await sealSecret({ offer, secret: SECRET, label: 'X', purpose: ['a'], notAfter: 1_800_000_000 });
  assert.deepEqual((await openSecret({ identity, record: expiring, argv: ['a'], now: 1_800_000_000 * 1000 })).secret, SECRET);
  assert.equal(await codeOf(openSecret({ identity, record: expiring, argv: ['a'], now: 1_800_000_001 * 1000 })), 'EXPIRED');
  assert.deepEqual((await openSecret({ identity, record, argv: ARGV, now: 4_000_000_000 * 1000 })).secret, SECRET);
  await assert.rejects(sealSecret({ offer, secret: SECRET, label: 'X', purpose: ['a'], notAfter: -1 }), RangeError);
  await assert.rejects(sealSecret({ offer, secret: SECRET, label: 'X', purpose: ['a'], notAfter: 2 ** 32 }), RangeError);
  await assert.rejects(sealSecret({ offer, secret: SECRET, label: 'X', purpose: ['a'], notAfter: 1.5 }), RangeError);
});

test('labels are environment variable names', async () => {
  for (const label of ['lower', '9X', 'A'.repeat(65), 'A-B', 'A B', 'A\u0000', '', 'A\u0007']) {
    assert.equal(await codeOf(sealSecret({ offer, secret: SECRET, label, purpose: ['a'] })), 'BAD_LABEL', `label ${JSON.stringify(label)}`);
  }
  const edge = await sealSecret({ offer, secret: SECRET, label: '_' + 'Z9'.repeat(31) + '_', purpose: ['a'] });
  assert.equal(readSealHeader(edge).label.length, 64);
});

test('purpose rules: a token list, at most 4096 bytes, non-empty for purpose scope, empty for recipient scope', async () => {
  const long = ['x'.repeat(4100)];
  assert.equal(JSON.parse(sealPurpose(['x'.repeat(1200)])).length, 1);
  assert.equal(await codeOf(Promise.resolve().then(() => sealPurpose(long))), 'BAD_PURPOSE');
  assert.equal(await codeOf(Promise.resolve().then(() => sealPurpose('bash -lc'))), 'BAD_PURPOSE');
  assert.equal(await codeOf(Promise.resolve().then(() => sealPurpose(['a', 1]))), 'BAD_PURPOSE');
  assert.equal(sealPurpose(['a', 'b']), '["a","b"]');
  assert.equal(await codeOf(sealSecret({ offer, secret: SECRET, label: 'X', purpose: long })), 'BAD_PURPOSE');
  assert.equal(await codeOf(sealSecret({ offer, secret: SECRET, label: 'X', purpose: [] })), 'BAD_PURPOSE');
  assert.equal(await codeOf(sealSecret({ offer, secret: SECRET, label: 'X', purpose: ['a', 1] })), 'BAD_PURPOSE');
  assert.equal(await codeOf(sealSecret({ offer, secret: SECRET, label: 'X', scope: SEAL_SCOPE.recipient, purpose: ['a'] })), 'BAD_PURPOSE');
  await assert.rejects(sealSecret({ offer, secret: SECRET, label: 'X', scope: 9, purpose: ['a'] }), RangeError);
  await assert.rejects(sealSecret({ offer, secret: SECRET, label: 'X', kind: 0, purpose: ['a'] }), RangeError);
});

test('secret size: 16384 bytes seal, 16385 are TOO_LARGE, none is EMPTY_SECRET', async () => {
  const max = await sealSecret({ offer, secret: randomBytes(MAX_SEAL_SECRET_BYTES), label: 'X', purpose: ['a'] });
  assert.equal((await openSecret({ identity, record: max, argv: ['a'] })).secret.length, MAX_SEAL_SECRET_BYTES);
  assert.equal(await codeOf(sealSecret({ offer, secret: randomBytes(MAX_SEAL_SECRET_BYTES + 1), label: 'X', purpose: ['a'] })), 'TOO_LARGE');
  assert.equal(await codeOf(sealSecret({ offer, secret: new Uint8Array(0), label: 'X', purpose: ['a'] })), 'EMPTY_SECRET');
  await assert.rejects(sealSecret({ offer, secret: 'text', label: 'X', purpose: ['a'] }), RangeError);
  const padded = new Uint8Array(record.length + MAX_SEAL_SECRET_BYTES + 1);
  padded.set(record);
  assert.equal(await codeOf(openSecret({ identity, record: padded, argv: ARGV })), 'TOO_LARGE');
});

test('one flipped byte per field gives the code the open order dictates, never a secret', async () => {
  const header = readSealHeader(record);
  const labelLen = utf8Bytes(header.label).length;
  const purposeLen = utf8Bytes(JSON.stringify(header.purpose)).length;
  const labelStart = 10;
  const purposeStart = labelStart + labelLen;
  const ecStart = purposeStart + purposeLen;
  const keyIdStart = ecStart + EC_RAW_PUBLIC_KEY_BYTES;
  const ctStart = keyIdStart + KEM_KEY_ID_BYTES;
  const bodyStart = ctStart + KEM_CIPHERTEXT_BYTES;
  const fields = [
    ['version', 0, 1, ['NEWER_VERSION', 'CORRUPT', 'WRONG_RECIPIENT']],
    ['kind', 1, 1, ['CORRUPT']],
    ['scope', 2, 1, ['CORRUPT', 'SCOPE_MISMATCH']],
    ['notAfter', 3, 4, ['EXPIRED', 'CORRUPT']],
    ['labelLen', 7, 1, ['CORRUPT']],
    ['purposeLen', 8, 2, ['CORRUPT']],
    ['label', labelStart, labelLen, ['CORRUPT']],
    ['purpose', purposeStart, purposeLen, ['CORRUPT', 'SCOPE_MISMATCH']],
    ['ephemeralEcRaw', ecStart, EC_RAW_PUBLIC_KEY_BYTES, ['CORRUPT']],
    ['recipientKeyId', keyIdStart, KEM_KEY_ID_BYTES, ['WRONG_RECIPIENT']],
    ['kemCiphertext', ctStart, KEM_CIPHERTEXT_BYTES, ['CORRUPT']],
    ['body', bodyStart, record.length - bodyStart, ['CORRUPT']],
  ];
  assert.equal(bodyStart + MESSAGE_OVERHEAD_BYTES + SECRET.length, record.length);
  for (const [name, start, length, allowed] of fields) {
    for (const offset of new Set([start, start + Math.floor(length / 2), start + length - 1])) {
      const mutated = record.slice();
      mutated[offset] ^= 1 << below(8);
      if (mutated[offset] === record[offset]) mutated[offset] ^= 0x01;
      const code = await codeOf(openSecret({ identity, record: mutated, argv: ARGV }));
      assert.ok(allowed.includes(code), `${name}@${offset}: got ${code}, allowed ${allowed}`);
    }
  }
});

test('flipping the notAfter high byte to a past time is EXPIRED, which proves the header is checked before the key is used', async () => {
  const dated = await sealSecret({ offer, secret: SECRET, label: 'X', purpose: ['a'], notAfter: 4_000_000_000 });
  const mutated = dated.slice();
  mutated[3] = 0x00;
  assert.equal(await codeOf(openSecret({ identity, record: mutated, argv: ['a'], now: 1_800_000_000 * 1000 })), 'EXPIRED');
});

test('the text form is PHS1: plus canonical base64', async () => {
  const text = encodeSealText(record);
  assert.deepEqual(decodeSealText(text), record);
  const body = text.slice(SEAL_PREFIX.length);
  const paddedBody = encodeSealText(record.length % 3 === 0 ? record.slice(0, -1) : record).slice(SEAL_PREFIX.length);
  assert.ok(paddedBody.endsWith('='));
  for (const [bad, code] of [
    [body, 'NOT_PARSEABLE'],
    [`PHS2:${body}`, 'NEWER_VERSION'],
    [`PHS0:${body}`, 'NOT_PARSEABLE'],
    [`PH4:${body}`, 'NOT_PARSEABLE'],
    [`PHS1:${paddedBody.replace(/=+$/, '')}`, 'NOT_PARSEABLE'],
    [`PHS1:${body.slice(0, 10)} ${body.slice(10)}`, 'NOT_PARSEABLE'],
    [`PHS1:${body}\n`, 'NOT_PARSEABLE'],
    ['PHS1:', 'NOT_PARSEABLE'],
    ['PHS1:!!!!', 'NOT_PARSEABLE'],
    [42, 'NOT_PARSEABLE'],
  ]) {
    assert.equal(await codeOf(Promise.resolve().then(() => decodeSealText(bad))), code, JSON.stringify(bad).slice(0, 40));
  }
  const unpaddedTail = `PHS1:${toBase64(new Uint8Array([1, 2]))}`;
  assert.equal(unpaddedTail.endsWith('=='), false);
  const nonCanonical = `PHS1:${toBase64(new Uint8Array([1, 2])).slice(0, -1)}B=`;
  assert.equal(await codeOf(Promise.resolve().then(() => decodeSealText(nonCanonical))), 'NOT_PARSEABLE');
});

test(`fuzz: ${FUZZ_CASES} random, truncated and oversized records throw only SealError`, async () => {
  const seen = new Set();
  for (let i = 0; i < FUZZ_CASES; i += 1) {
    const which = i % 4;
    let bytes;
    if (which === 0) bytes = randomBytes(below(3000));
    else if (which === 1) bytes = record.slice(0, below(record.length));
    else if (which === 2) {
      bytes = record.slice();
      for (let k = 0; k < 1 + below(4); k += 1) bytes[below(bytes.length)] = below(256);
    } else {
      const extra = randomBytes(below(20000));
      bytes = new Uint8Array(record.length + extra.length);
      bytes.set(record);
      bytes.set(extra, record.length);
    }
    for (const call of [() => readSealHeader(bytes), () => openSecret({ identity, record: bytes, argv: ARGV })]) {
      try {
        const result = await call();
        if (result?.secret) assert.deepEqual(bytes, record, 'only the untouched record opens');
      } catch (error) {
        assert.ok(error instanceof SealError, `case ${i}: ${error?.constructor?.name}: ${error?.message}`);
        seen.add(error.code);
      }
    }
  }
  for (const code of ['CORRUPT', 'TOO_LARGE']) assert.ok(seen.has(code), `${code} reached`);
});

test('decoding random text never throws anything but SealError', async () => {
  for (let i = 0; i < 300; i += 1) {
    const text = `PHS1:${Array.from({ length: below(200) }, () => String.fromCharCode(0x20 + below(0x5f))).join('')}`;
    try {
      decodeSealText(text);
    } catch (error) {
      assert.ok(error instanceof SealError);
    }
  }
});

test('the opened secret is the bytes, not a string', async () => {
  const opened = await openSecret({ identity, record, argv: ARGV });
  assert.ok(opened.secret instanceof Uint8Array);
  assert.equal(utf8Text(opened.secret), 'correct horse battery staple');
});

test('a recipient text is a version-6 record pinned in seal, and a version-5 handshake offer is not a recipient', async () => {
  const { fromBase45 } = await import('../../js/lib/bytes.js');
  const { encodeOfferRecord, encodeQrText, HANDSHAKE_VERSION } = await import('../../js/lib/keyExchange.js');
  const text = await sealIdentityOffer(identity);
  assert.ok(text.startsWith('PH4:'));
  assert.equal(fromBase45(text.slice(4))[0], 6);
  assert.equal(HANDSHAKE_VERSION, 6);
  const { createRequire } = await import('node:module');
  const fixture = createRequire(import.meta.url)('../fixtures/seal-v1.json');
  const v1Offer = parseSealRecipient(fixture.recipient);
  const handshakeVersioned = encodeQrText(encodeOfferRecord({ publicKey: v1Offer.publicKey, kemPublicKey: v1Offer.kemPublicKey }, { version: 5 }));
  assert.throws(() => parseSealRecipient(handshakeVersioned), (err) => err instanceof SealError && err.code === 'NEWER_VERSION');
});

const CARD_PATTERN = ['phoenician-view', '--image', '{PHV_FILE}'];

async function cardOffer() {
  return parseSealRecipient(await sealIdentityOffer(await createSealIdentity()));
}

test('a device card round-trips and stays within its size', async () => {
  const offer = await cardOffer();
  const text = encodeDeviceCard({ offer, label: 'PHV_FILE', purpose: CARD_PATTERN });
  assert.ok(text.startsWith(DEVICE_CARD_PREFIX));
  assert.ok(text.length <= MAX_DEVICE_CARD_CHARS);
  const card = parseDeviceCard(text);
  assert.deepEqual([card.publicKey, [...card.kemPublicKey], card.label, card.purpose], [offer.publicKey, [...offer.kemPublicKey], 'PHV_FILE', CARD_PATTERN]);
});

test('a card with a wildcard, without or with two label tokens, a bad label, too long or in non-canonical base64 is refused', async () => {
  const offer = await cardOffer();
  const bad = { code: 'BAD_CARD' };
  for (const purpose of [['view', '*', '{PHV_FILE}'], ['view', '*-', '{PHV_FILE}'], ['view', 'file'], ['view', '{PHV_FILE}', '{PHV_FILE}'], []]) {
    assert.throws(() => encodeDeviceCard({ offer, label: 'PHV_FILE', purpose }), bad, JSON.stringify(purpose));
  }
  assert.throws(() => encodeDeviceCard({ offer, label: 'phv file', purpose: ['view', '{phv file}'] }), bad);
  assert.throws(() => encodeDeviceCard({ offer, label: 'PHV_FILE', purpose: ['view', '{PHV_FILE}', 'x'.repeat(MAX_DEVICE_CARD_CHARS)] }), bad);
  const text = encodeDeviceCard({ offer, label: 'PHV_FILE', purpose: CARD_PATTERN });
  assert.throws(() => parseDeviceCard(text.replace(/=*$/, '')), bad);
  assert.throws(() => parseDeviceCard(`${text}A`), bad);
  assert.throws(() => parseDeviceCard(text.replace(DEVICE_CARD_PREFIX, 'PHD2:')), bad);
  assert.throws(() => parseDeviceCard(text.slice(0, -8)), bad);
});

test('the device fingerprint changes with the key, the label or any pattern token', async () => {
  const offer = await cardOffer();
  const base = { ...offer, label: 'PHV_FILE', purpose: CARD_PATTERN };
  const print = await deviceFingerprint(base);
  assert.match(print, /^[0-9a-f]{32}$/);
  assert.equal(await deviceFingerprint({ ...base }), print);
  const variants = [
    { ...base, ...(await cardOffer()) },
    { ...base, label: 'PHV_OTHER', purpose: ['phoenician-view', '--image', '{PHV_OTHER}'] },
    { ...base, purpose: ['phoenician-view', '--file', '{PHV_FILE}'] },
  ];
  for (const variant of variants) assert.notEqual(await deviceFingerprint(variant), print);
});

test('a fileKey seal takes exactly a 32-byte secret', async () => {
  const offer = await cardOffer();
  await assert.rejects(sealSecret({
    offer, secret: new Uint8Array(31), label: 'PHV_FILE', kind: SEAL_KIND.fileKey, purpose: CARD_PATTERN,
  }), { code: 'BAD_FILE_KEY' });
  const record = await sealSecret({
    offer, secret: new Uint8Array(32).fill(7), label: 'PHV_FILE', kind: SEAL_KIND.fileKey, purpose: CARD_PATTERN,
  });
  assert.equal(readSealHeader(record).kind, SEAL_KIND.fileKey);
});
