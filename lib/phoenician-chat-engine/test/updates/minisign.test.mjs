import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { parsePublicKey, verifyMinisign } from '../../src/updates/minisign.js';

const fixture = (name) => readFileSync(new URL(`../fixtures/updates/${name}`, import.meta.url));
const text = (name) => fixture(name).toString('utf8');

const KEY = parsePublicKey(text('fixture.pub'));
const OTHER_KEY = parsePublicKey(text('other.pub'));
const POINTER_COMMENT = 'update phoenician-chat-app release seq 1764201600 v0.4.1';

function withLine(sig, index, replace) {
  const lines = sig.split(/\r?\n/);
  lines[index] = replace(lines[index]);
  return lines.join('\n');
}

function flipBase64(line, byteIndex) {
  const bytes = Buffer.from(line, 'base64');
  bytes[byteIndex] ^= 0x01;
  return bytes.toString('base64');
}

test('parsePublicKey reads the key ID and the 32-byte key from a .pub file', () => {
  assert.equal(KEY.keyId.length, 8);
  assert.equal(KEY.key.length, 32);
  assert.notDeepEqual(KEY.keyId, OTHER_KEY.keyId);
  assert.deepEqual(parsePublicKey(text('fixture.pub').split(/\r?\n/)[1]), KEY);
});

test('parsePublicKey refuses text that is not a minisign public key', () => {
  assert.throws(() => parsePublicKey('untrusted comment: x\nnot base64!'));
  assert.throws(() => parsePublicKey(Buffer.alloc(42).toString('base64')));
  assert.throws(() => parsePublicKey('a\nb\nc'));
});

test('a signature made by the minisign CLI verifies and gives its trusted comment', () => {
  assert.deepEqual({ ...verifyMinisign(fixture('latest.json'), text('latest.json.minisig'), KEY) }, { trustedComment: POINTER_COMMENT });
  assert.deepEqual({ ...verifyMinisign(fixture('SHA256SUMS'), text('SHA256SUMS.minisig'), text('fixture.pub')) }, { trustedComment: 'phoenician-chat-app v0.4.1' });
});

test('a key and a signature with CRLF line ends, as minisign writes them on Windows, verify the same as with LF', () => {
  const crlf = (name) => text(name).replace(/\n/g, '\r\n');
  assert.ok(!text('latest.json.minisig').includes('\r'));
  assert.deepEqual(parsePublicKey(crlf('fixture.pub')), KEY);
  assert.equal(verifyMinisign(fixture('latest.json'), crlf('latest.json.minisig'), KEY).trustedComment, POINTER_COMMENT);
});

test('a changed byte in the message fails', () => {
  const message = Buffer.from(fixture('latest.json'));
  message[10] ^= 0x01;
  assert.throws(() => verifyMinisign(message, text('latest.json.minisig'), KEY), /does not verify/);
});

test('a changed trusted comment fails', () => {
  const sig = withLine(text('latest.json.minisig'), 2, (line) => line.replace('seq 1764201600', 'seq 1764201601'));
  assert.throws(() => verifyMinisign(fixture('latest.json'), sig, KEY), /trusted comment does not verify/);
});

test('a changed signature byte fails', () => {
  const sig = withLine(text('latest.json.minisig'), 1, (line) => flipBase64(line, 40));
  assert.throws(() => verifyMinisign(fixture('latest.json'), sig, KEY), /does not verify/);
});

test('a signature from another key ID fails', () => {
  assert.throws(() => verifyMinisign(fixture('latest.json'), text('other.minisig'), KEY), /another key/);
  assert.throws(() => verifyMinisign(fixture('latest.json'), text('latest.json.minisig'), OTHER_KEY), /another key/);
});

test('a key ID changed to match does not make another key verify', () => {
  const sig = withLine(text('other.minisig'), 1, (line) => {
    const bytes = Buffer.from(line, 'base64');
    KEY.keyId.copy(bytes, 2);
    return bytes.toString('base64');
  });
  assert.throws(() => verifyMinisign(fixture('latest.json'), sig, KEY), /does not verify/);
});

test('a legacy Ed signature fails, even though it is valid for the message', () => {
  assert.equal(Buffer.from(text('legacy.json.minisig').split(/\r?\n/)[1], 'base64').subarray(0, 2).toString('latin1'), 'Ed');
  assert.throws(() => verifyMinisign(fixture('legacy.json'), text('legacy.json.minisig'), KEY), /not a prehashed signature/);
});

test('a malformed signature file fails', () => {
  const sig = text('latest.json.minisig');
  assert.throws(() => verifyMinisign(fixture('latest.json'), sig.split(/\r?\n/).slice(0, 3).join('\n'), KEY));
  assert.throws(() => verifyMinisign(fixture('latest.json'), withLine(sig, 2, (line) => line.replace('trusted comment: ', 'trusted: ')), KEY));
  assert.throws(() => verifyMinisign(fixture('latest.json'), withLine(sig, 3, (line) => `${line}AA`), KEY));
});
