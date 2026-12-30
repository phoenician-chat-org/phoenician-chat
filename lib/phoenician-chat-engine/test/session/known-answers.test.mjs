import test from 'node:test';
import assert from 'node:assert/strict';
import { KNOWN_ANSWERS, failedKnownAnswers, requireKnownAnswers } from '../../src/session/knownAnswers.js';

const RFC9106 = KNOWN_ANSWERS.argon2id[0];
const EXPECTED_FIELD = Object.freeze({
  aesGcm: 'sealed', aesCtr: 'cipher', sha256: 'digest', hmacSha256: 'mac', hkdfSha256: 'okm', argon2id: 'tag',
});

function rfc9106Argon2(calls = []) {
  return async (algorithm, params) => {
    calls.push({ algorithm, params });
    return new Uint8Array(RFC9106.tag);
  };
}

function withOneWrongByte(kind, index) {
  const vectors = { ...KNOWN_ANSWERS, [kind]: KNOWN_ANSWERS[kind].map((vector) => ({ ...vector })) };
  const vector = vectors[kind][index];
  const field = EXPECTED_FIELD[kind];
  const wrong = Buffer.from(vector[field]);
  wrong[0] ^= 0x80;
  vector[field] = wrong;
  return { vectors, source: vector.source };
}

test('every published vector gives its published answer through node:crypto and WebCrypto on this machine', async () => {
  assert.deepEqual(await failedKnownAnswers(), []);
});

test('the vectors cover every room primitive, a GCM case with AAD and a GCM case past the 512-byte bulk path', () => {
  assert.deepEqual(Object.keys(KNOWN_ANSWERS).sort(), Object.keys(EXPECTED_FIELD).sort());
  assert.ok(KNOWN_ANSWERS.aesGcm.some((v) => v.aad !== null));
  assert.ok(KNOWN_ANSWERS.aesGcm.some((v) => v.plain.length > 512));
  assert.ok(KNOWN_ANSWERS.hkdfSha256.some((v) => v.salt === null));
});

for (const kind of Object.keys(EXPECTED_FIELD)) {
  KNOWN_ANSWERS[kind].forEach((_, index) => {
    const { vectors, source } = withOneWrongByte(kind, index);
    test(`one wrong byte in ${source} fails the self-test and names that vector`, async () => {
      const failed = await failedKnownAnswers(vectors, { argon2: rfc9106Argon2() });
      assert.ok(failed.length > 0);
      assert.ok(failed.every((name) => name.startsWith(`${source} `)), failed.join('; '));
    });
  });
}

test('the Argon2id vector goes through the native argon2 call with RFC 9106 parameters', async () => {
  const calls = [];
  assert.deepEqual(await failedKnownAnswers(KNOWN_ANSWERS, { argon2: rfc9106Argon2(calls) }), []);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].algorithm, 'argon2id');
  assert.deepEqual(calls[0].params, {
    message: RFC9106.message,
    nonce: RFC9106.nonce,
    secret: RFC9106.secret,
    associatedData: RFC9106.associatedData,
    memory: 32,
    passes: 3,
    parallelism: 4,
    tagLength: 32,
  });
});

test('without a native argon2 the Argon2id vector is skipped, as the rooms then stretch in core', async () => {
  assert.deepEqual(await failedKnownAnswers({ argon2id: KNOWN_ANSWERS.argon2id }, { argon2: null }), []);
});

test('a native argon2 that throws fails the self-test', async () => {
  const failed = await failedKnownAnswers({ argon2id: KNOWN_ANSWERS.argon2id }, { argon2: async () => { throw new Error('no'); } });
  assert.deepEqual(failed, ['RFC 9106 5.3 derive']);
});

test('requireKnownAnswers refuses with a plain error naming the wrong answer', async () => {
  const zeros = async () => new Uint8Array(32);
  await assert.rejects(requireKnownAnswers({ argon2: zeros }), /self-test, so no profile is opened \(RFC 9106 5\.3 derive\)/);
});

test('requireKnownAnswers passes on this machine', async () => {
  await requireKnownAnswers();
});
