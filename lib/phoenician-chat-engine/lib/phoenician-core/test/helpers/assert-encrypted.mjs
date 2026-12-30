// Assertions for "an OS-level storage snapshot reveals no contact data".
//
// The obvious way to write this - regex the whole stored envelope for
// plaintext markers - is unsound, and flaked in CI roughly 1 run in 10.
// The envelope is mostly base64 ciphertext, and base64 draws from a
// 64-character alphabet, so any short ASCII marker appears in it by pure
// chance: a ~4KB payload has ~4000 offsets against 64^3 = 262144
// possibilities for a 3-character marker like "Bob". Searching opaque
// ciphertext for plaintext is meaningless in both directions - it produces
// false alarms, and it would not catch a real leak that happened to be
// base64-encoded.
//
// So assert the property structurally instead:
//   1. the envelope carries exactly the expected fields (a future field
//      holding plaintext would fail here),
//   2. the non-payload metadata contains no markers,
//   3. the payload is well-formed base64, and
//   4. the decoded payload is not JSON - contact data always is, so this
//      catches an unencrypted blob deterministically, with no probability
//      of a coincidental match either way.

import assert from 'node:assert/strict';

const ENVELOPE_KEYS = ['phoenician', 'type', 'iv', 'ciphertext'];
const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

export function assertOpaqueVault(raw, markers, label = 'contacts vault', expectedType = 'encrypted-contacts') {
  assert.ok(raw && typeof raw === 'object', `${label}: expected a stored envelope object`);
  assert.equal(raw.type, expectedType, `${label}: not an encrypted envelope`);
  assert.equal(raw.phoenician, 1, `${label}: unexpected envelope version`);

  // 1. No unexpected fields. This is the check that would catch someone
  // adding a plaintext `name` or `pseudonym` alongside the ciphertext.
  assert.deepEqual(
    Object.keys(raw).sort(),
    [...ENVELOPE_KEYS].sort(),
    `${label}: unexpected fields in the stored envelope`,
  );

  // 2. The metadata that is NOT opaque payload must contain no plaintext.
  const { iv, ciphertext, ...metadata } = raw;
  const metaJson = JSON.stringify(metadata);
  for (const marker of markers) {
    assert.doesNotMatch(metaJson, new RegExp(escapeRegExp(marker)), `${label}: "${marker}" leaked into envelope metadata`);
  }

  // 3. Payload is well-formed base64 of a plausible length.
  assert.equal(typeof iv, 'string', `${label}: iv is not a string`);
  assert.equal(typeof ciphertext, 'string', `${label}: ciphertext is not a string`);
  assert.match(iv, BASE64, `${label}: iv is not base64`);
  assert.match(ciphertext, BASE64, `${label}: ciphertext is not base64`);
  assert.ok(ciphertext.length > 0, `${label}: ciphertext is empty`);

  // 4. The decoded payload must not be JSON. Contacts are stored as a JSON
  // array, so anything parseable here means the blob was never encrypted.
  const decoded = Buffer.from(ciphertext, 'base64').toString('utf8');
  let parsed;
  try {
    parsed = JSON.parse(decoded);
  } catch {
    return; // expected: ciphertext is not valid JSON
  }
  assert.ok(
    parsed === null || typeof parsed !== 'object',
    `${label}: ciphertext decoded to JSON - the vault is not encrypted`,
  );
}

function escapeRegExp(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
