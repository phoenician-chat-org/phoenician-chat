import test from 'node:test';
import assert from 'node:assert/strict';
import { makeToxAddress, parseToxAddress, normalizePublicKey } from '../../src/tox/address.js';

const pk = Uint8Array.from({ length: 32 }, (_, i) => i * 7);
const nospam = Uint8Array.from([0xde, 0xad, 0xbe, 0xef]);

test('builds and parses an address', () => {
  const address = makeToxAddress(pk, nospam);
  assert.match(address, /^[0-9A-F]{76}$/);
  const parsed = parseToxAddress(`  tox:${address.toLowerCase().replace(/(.{8})/g, '$1 ')} `);
  assert.equal(parsed.address, address);
  assert.equal(parsed.publicKey, address.slice(0, 64));
});

test('catches typos through the checksum', () => {
  const address = makeToxAddress(pk, nospam);
  const typo = (address[0] === 'A' ? 'B' : 'A') + address.slice(1);
  assert.throws(() => parseToxAddress(typo), /checksum/);
  assert.throws(() => parseToxAddress(address.slice(0, -2)), /76/);
  assert.throws(() => parseToxAddress('not an id'), /76/);
});

test('normalizes public keys', () => {
  assert.equal(normalizePublicKey('ab'.repeat(32)), 'AB'.repeat(32));
  assert.throws(() => normalizePublicKey('ab'));
});
