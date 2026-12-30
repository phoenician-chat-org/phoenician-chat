import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { sha256, slh_dsa_sha2_128s } from '../../js/lib/vendor/noblesig.js';
import { fromHex, toHex, utf8Bytes } from '../../js/lib/bytes.js';

const ACVP_SLH_DSA_SIGVER = JSON.parse(readFileSync(new URL('../fixtures/acvp-slh-dsa-sha2-128s-sigver.json', import.meta.url)));

const FIPS_180_ABC = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';

function patternedBytes(length) {
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = (i * 131 + 7) & 0xff;
  return bytes;
}

test('the bundle\'s SHA-256 of "abc" is the FIPS 180 digest', () => {
  assert.deepEqual(sha256(utf8Bytes('abc')), fromHex(FIPS_180_ABC));
});

for (const length of [0, 1, 55, 56, 64, 65, 10_000]) {
  test(`the bundle's SHA-256 equals node:crypto on ${length} bytes`, () => {
    const input = patternedBytes(length);
    assert.equal(toHex(sha256(input)), createHash('sha256').update(input).digest('hex'));
  });
}

function acvpSigVerAccepts(testCase) {
  return slh_dsa_sha2_128s.verify(fromHex(testCase.signature), fromHex(testCase.message), fromHex(testCase.pk), {
    context: fromHex(testCase.context),
  });
}

test('the bundle\'s SLH-DSA-SHA2-128s verify matches every ACVP sigVer case of group 19', () => {
  assert.equal(ACVP_SLH_DSA_SIGVER.parameterSet, 'SLH-DSA-SHA2-128s');
  assert.equal(ACVP_SLH_DSA_SIGVER.cases.length, 14);
  for (const testCase of ACVP_SLH_DSA_SIGVER.cases) {
    assert.equal(acvpSigVerAccepts(testCase), testCase.testPassed, `tcId ${testCase.tcId}`);
  }
});
