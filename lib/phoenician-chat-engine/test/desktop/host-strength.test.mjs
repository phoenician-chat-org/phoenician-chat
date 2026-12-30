import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreTypedPassphrase } from '../../src/session/strength.js';
import { validatePassphraseCredential } from '../../lib/phoenician-core/js/lib/strength.js';
import { tempDir } from '../helpers.mjs';
import { MIN_NEW_PIN_LENGTH } from '../../desktop/host.js';
import { MODES, makeHost } from './helpers.mjs';
import { openSlotProfiles } from '../fast-kdf.mjs';

const STRONG = 'tundra violin pepper kettle orbit';
const WEAK = 'password123';
const makeNet = MODES['tox-like'];
const utf8 = (s) => new TextEncoder().encode(s);

function countingScorer() {
  const scorer = async (passphrase) => {
    scorer.calls += 1;
    return scoreTypedPassphrase(passphrase);
  };
  scorer.calls = 0;
  return scorer;
}

test('a typed create refuses a short, mismatched or weak passphrase with core\'s own message', async (t) => {
  const a = await makeHost(t, makeNet(), { scorePassphrase: scoreTypedPassphrase });
  for (const [pass, confirm] of [['abc', 'abc'], [STRONG, `${STRONG}!`], [WEAK, WEAK]]) {
    const expected = await validatePassphraseCredential({ pass, confirm, scoreFn: scoreTypedPassphrase });
    assert.equal(expected.ok, false);
    assert.equal(await a.failure('profile:create', { pin: pass, confirm }), expected.message);
    assert.equal(await a.failure('profile:create', { pin: utf8(pass), confirm: utf8(confirm) }), expected.message);
  }
  assert.deepEqual(await a.value('app:state'), { hasProfiles: false, unlocked: false });
  assert.equal(await a.value('profile:create', { pin: STRONG, confirm: STRONG }), true);
  assert.equal((await a.value('app:state')).unlocked, true);
});

test('a weak passphrase as bytes is refused and both buffers are wiped', async (t) => {
  const a = await makeHost(t, makeNet(), { scorePassphrase: scoreTypedPassphrase });
  const [pin, confirm] = [utf8(WEAK), utf8(WEAK)];
  await a.failure('profile:create', { pin, confirm });
  assert.ok([...pin, ...confirm].every((b) => b === 0));
});

test('a native create keeps the PIN rule: a MIN_NEW_PIN_LENGTH PIN creates and is never scored', async (t) => {
  const scorer = countingScorer();
  const a = await makeHost(t, makeNet(), { nativeCredentials: true, scorePassphrase: scorer });
  const pin = '1'.repeat(MIN_NEW_PIN_LENGTH);
  assert.equal(await a.value('profile:create', { pin, confirm: pin }), true);
  assert.equal(scorer.calls, 0);
});

test('unlock never scores: a counting scorer stays at zero across normal, duress and wrong unlocks', async (t) => {
  const net = makeNet();
  const dataDir = await tempDir();
  const profiles = await openSlotProfiles(dataDir, { drivers: [net.driver] });
  (await profiles.create({ normalPin: 'normal-pin-1', duressPin: 'duress-pin-1' })).lock();
  await profiles.close();
  const scorer = countingScorer();
  const a = await makeHost(t, net, { dataDir, scorePassphrase: scorer });
  for (const pin of ['normal-pin-1', utf8('normal-pin-1'), 'wrong-pin-1', 'duress-pin-1']) {
    await a.call('profile:unlock', { pin });
    await a.call('session:lock');
  }
  assert.equal(scorer.calls, 0);
});
