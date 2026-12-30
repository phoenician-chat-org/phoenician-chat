import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { verifyMinisign } from '../../src/updates/minisign.js';

const NO_NATIVE_PQ = new URL('../helpers/no-native-pq.mjs', import.meta.url).href;
const PROBE = fileURLToPath(new URL('../helpers/verify-pointer-probe.mjs', import.meta.url));
const fixture = (name) => readFileSync(new URL(`../fixtures/updates/${name}`, import.meta.url));

function runProbe(imports) {
  const args = imports.flatMap((module) => ['--import', module]);
  return JSON.parse(execFileSync(process.execPath, [...args, PROBE], { encoding: 'utf8' }));
}

const expectedComment = verifyMinisign(
  fixture('latest.json'),
  fixture('latest.json.minisig').toString('utf8'),
  fixture('fixture.pub').toString('utf8'),
).trustedComment;

test('verifyMinisign verifies a pointer in a runtime without native BLAKE2b-512', () => {
  const result = runProbe([NO_NATIVE_PQ]);
  assert.equal(result.nativeBlake2bThrows, true);
  assert.equal(result.trustedComment, expectedComment);
});

test('the hook lets an Ed25519 verify through with a KeyObject and with { key }', () => {
  const script = `
    import crypto from 'node:crypto';
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const data = Buffer.from('release');
    const signature = crypto.sign(null, data, privateKey);
    process.stdout.write(JSON.stringify([
      crypto.verify(null, data, publicKey, signature),
      crypto.verify(null, data, { key: publicKey }, signature),
      crypto.verify(null, data, { key: publicKey.export({ format: 'pem', type: 'spki' }) }, signature),
    ]));
  `;
  const output = execFileSync(process.execPath, ['--import', NO_NATIVE_PQ, '--input-type=module', '-e', script], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(output), [true, true, true]);
});

test('the probe sees native BLAKE2b-512 without the hook', () => {
  const result = runProbe([]);
  assert.equal(result.nativeBlake2bThrows, false);
  assert.equal(result.trustedComment, expectedComment);
});
