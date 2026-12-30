import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyMinisign } from '../lib/phoenician-chat-engine/src/updates/minisign.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ELECTRON = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron');
const PROBE = path.join(ROOT, 'test', 'helpers', 'electron-verify.mjs');
const fixture = (name) => readFileSync(path.join(ROOT, 'lib', 'phoenician-chat-engine', 'test', 'fixtures', 'updates', name));

function runUnderElectron(args) {
  return spawnSync(ELECTRON, args, {
    encoding: 'utf8',
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
  });
}

function electronUnavailable() {
  if (!existsSync(ELECTRON)) return `no Electron binary at ${ELECTRON}`;
  const started = runUnderElectron(['--version']);
  if (started.error) return `the Electron binary at ${ELECTRON} does not start on ${process.platform}: ${started.error.code}`;
  return null;
}

test('the update pointer verifies inside Electron', (t) => {
  const reason = electronUnavailable();
  if (reason) return t.skip(reason);
  const expected = verifyMinisign(
    fixture('latest.json'),
    fixture('latest.json.minisig').toString('utf8'),
    fixture('fixture.pub').toString('utf8'),
  ).trustedComment;
  const probe = runUnderElectron([PROBE]);
  assert.equal(probe.status, 0, probe.stderr);
  const result = JSON.parse(probe.stdout);
  assert.ok(result.electron);
  assert.equal(result.trustedComment, expected);
});
