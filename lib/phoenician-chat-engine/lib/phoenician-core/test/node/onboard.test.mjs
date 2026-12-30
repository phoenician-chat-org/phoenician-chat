// Tests node/onboard.js#promptNewCredentials' retry/validation logic with a
// scripted sequence of fake credentials - no real terminal needed, since
// readSecret/wipe/bytesEqual/printError are all injected.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promptNewCredentials } from '../../node/onboard.js';
import { bytesEqual, wipe } from '../../node/tty.js';

function bytes(str) {
  return new TextEncoder().encode(str);
}

function scriptedReadSecret(script) {
  let i = 0;
  return async () => {
    const value = script[i];
    i += 1;
    if (value === undefined) throw new Error('scriptedReadSecret: ran out of scripted answers');
    return bytes(value);
  };
}

function collectingPrintError() {
  const messages = [];
  return { printError: (msg) => messages.push(msg), messages };
}

test('a clean run (no mistakes) returns the normal PIN bytes and never asks for a duress PIN', async () => {
  const { printError } = collectingPrintError();
  const prompts = [];
  const read = scriptedReadSecret(['1234', '1234']);
  const result = await promptNewCredentials({
    readSecret: async (prompt) => { prompts.push(prompt); return read(); },
    wipe, bytesEqual, printError,
  });

  assert.deepEqual([...result.normalPin], [...bytes('1234')]);
  assert.equal(result.duressPin, null);
  assert.equal(prompts.length, 2);
  assert.ok(prompts.every((p) => !/duress/i.test(p)), 'onboarding should not prompt for a duress PIN');
});

test('a too-short normal PIN is rejected and re-prompted from the start', async () => {
  const { printError, messages } = collectingPrintError();
  const result = await promptNewCredentials({
    readSecret: scriptedReadSecret(['12', '1234', '1234']),
    wipe, bytesEqual, printError,
  });

  assert.match(messages[0], /at least/);
  assert.deepEqual([...result.normalPin], [...bytes('1234')]);
});

test('a normal PIN confirmation mismatch is rejected and re-prompted', async () => {
  const { printError, messages } = collectingPrintError();
  const result = await promptNewCredentials({
    readSecret: scriptedReadSecret(['1234', '4321', '1234', '1234']),
    wipe, bytesEqual, printError,
  });

  assert.match(messages[0], /do not match/);
  assert.deepEqual([...result.normalPin], [...bytes('1234')]);
});

test('rejected credentials are wiped, not just discarded', async () => {
  const wiped = [];
  const spyWipe = (b) => { wiped.push(String.fromCharCode(...b)); wipe(b); };

  await promptNewCredentials({
    readSecret: scriptedReadSecret(['12', '1234', '4321', '1234', '1234']),
    wipe: spyWipe, bytesEqual, printError: () => {},
  });

  assert.ok(wiped.includes('12'), 'the rejected too-short PIN should have been wiped');
  assert.ok(wiped.includes('4321'), 'the mismatched confirmation should have been wiped');
});
