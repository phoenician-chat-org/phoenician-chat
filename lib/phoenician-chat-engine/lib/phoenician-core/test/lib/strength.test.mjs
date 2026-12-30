import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  validatePassphraseCredential, validateDuressPassphrase, MIN_PASSPHRASE_LENGTH, MIN_PASSPHRASE_SCORE,
  loadZxcvbn, scorePassphrase,
} from '../../js/lib/strength.js';

function fakeScorer(score, warning = '') {
  return async () => ({ score, warning, suggestions: [], crackTimeDisplay: 'centuries' });
}

const STRONG = 'a'.repeat(MIN_PASSPHRASE_LENGTH); // length-valid; score supplied by the fake scorer, not real content

test('validatePassphraseCredential accepts a passphrase meeting length, match, and score', async () => {
  const result = await validatePassphraseCredential({ pass: STRONG, confirm: STRONG, scoreFn: fakeScorer(4) });
  assert.equal(result.ok, true);
});

test('validatePassphraseCredential rejects a too-short passphrase before ever scoring it', async () => {
  let scored = false;
  const result = await validatePassphraseCredential({
    pass: 'short', confirm: 'short', scoreFn: async (...args) => { scored = true; return fakeScorer(4)(...args); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TOO_SHORT');
  assert.match(result.message, new RegExp(String(MIN_PASSPHRASE_LENGTH)));
  assert.equal(scored, false, 'a too-short passphrase should be rejected before the (potentially slow) scorer runs');
});

test('validatePassphraseCredential rejects a confirmation mismatch before scoring', async () => {
  let scored = false;
  const result = await validatePassphraseCredential({
    pass: STRONG, confirm: `${STRONG}x`, scoreFn: async (...args) => { scored = true; return fakeScorer(4)(...args); },
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MISMATCH');
  assert.equal(scored, false);
});

test('validatePassphraseCredential rejects a passphrase identical to differsFrom', async () => {
  const result = await validatePassphraseCredential({
    pass: STRONG, confirm: STRONG, differsFrom: STRONG, scoreFn: fakeScorer(4),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SAME_AS_OTHER');
});

test(`validatePassphraseCredential rejects a score below ${MIN_PASSPHRASE_SCORE}, using the scorer's warning text`, async () => {
  const result = await validatePassphraseCredential({
    pass: STRONG, confirm: STRONG, scoreFn: fakeScorer(MIN_PASSPHRASE_SCORE - 1, 'This is a top-10000 common password.'),
  });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TOO_WEAK');
  assert.equal(result.message, 'This is a top-10000 common password.');
});

test('validatePassphraseCredential accepts exactly the minimum score', async () => {
  const result = await validatePassphraseCredential({ pass: STRONG, confirm: STRONG, scoreFn: fakeScorer(MIN_PASSPHRASE_SCORE) });
  assert.equal(result.ok, true);
});

test('validatePassphraseCredential falls back to a generic message when the scorer gives no warning', async () => {
  const result = await validatePassphraseCredential({ pass: STRONG, confirm: STRONG, scoreFn: fakeScorer(0, '') });
  assert.equal(result.ok, false);
  assert.match(result.message, /too easy to guess/);
});

test('validateDuressPassphrase decides by length, confirmation and difference from the normal passphrase', async () => {
  const result = validateDuressPassphrase({ pass: 'password', confirm: 'password', differsFrom: STRONG });
  assert.equal(result.ok, true);
});

test('validateDuressPassphrase rejects a too-short passphrase', () => {
  const result = validateDuressPassphrase({ pass: 'short', confirm: 'short' });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'TOO_SHORT');
  assert.match(result.message, new RegExp(String(MIN_PASSPHRASE_LENGTH)));
});

test('validateDuressPassphrase rejects a confirmation mismatch', () => {
  const result = validateDuressPassphrase({ pass: STRONG, confirm: `${STRONG}x` });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'MISMATCH');
});

test('validateDuressPassphrase rejects a passphrase identical to differsFrom', () => {
  const result = validateDuressPassphrase({ pass: STRONG, confirm: STRONG, differsFrom: STRONG });
  assert.equal(result.ok, false);
  assert.equal(result.code, 'SAME_AS_OTHER');
});

test('validateDuressPassphrase accepts a passphrase meeting length, match, and differs', () => {
  const result = validateDuressPassphrase({ pass: STRONG, confirm: STRONG, differsFrom: `${STRONG}2` });
  assert.equal(result.ok, true);
});

test('validateDuressPassphrase does not require differsFrom to be provided', () => {
  const result = validateDuressPassphrase({ pass: STRONG, confirm: STRONG });
  assert.equal(result.ok, true);
});

async function withBrowserGlobals(setup, run) {
  const saved = { window: globalThis.window, document: globalThis.document };
  const browser = setup();
  globalThis.window = browser.window;
  globalThis.document = browser.document;
  try {
    return await run(browser);
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  }
}

function fakeScriptLoader() {
  const appended = [];
  const window = {};
  const document = {
    createElement: () => ({}),
    head: {
      appendChild(script) {
        appended.push(script);
        queueMicrotask(() => {
          window.zxcvbn = () => ({});
          script.onload();
        });
      },
    },
  };
  return { window, document, appended };
}

test('loadZxcvbn injects the vendored script once, resolved against the module URL, and then reuses it', async () => {
  await withBrowserGlobals(() => fakeScriptLoader(), async ({ window, appended }) => {
    const first = await loadZxcvbn();
    assert.equal(first, window.zxcvbn);
    assert.equal(appended.length, 1);
    assert.match(appended[0].src, /^file:.*\/js\/lib\/vendor\/zxcvbn\.js$/);
    delete window.zxcvbn;
    assert.equal(await loadZxcvbn(), first, 'a second call reuses the pending load instead of injecting another script');
    assert.equal(appended.length, 1);
  });
});

test('scorePassphrase returns the score, feedback and both crack-time buckets from zxcvbn', async () => {
  const asked = [];
  const zxcvbn = (passphrase) => {
    asked.push(passphrase);
    return {
      score: 3,
      feedback: { warning: 'common phrase', suggestions: ['add a word'] },
      crack_times_display: {
        offline_slow_hashing_1e4_per_second: 'centuries',
        offline_fast_hashing_1e10_per_second: '3 years',
      },
    };
  };
  await withBrowserGlobals(() => ({ window: { zxcvbn }, document: {} }), async () => {
    assert.deepEqual(await scorePassphrase('correct horse'), {
      score: 3,
      warning: 'common phrase',
      suggestions: ['add a word'],
      crackTimeDisplay: 'centuries',
      fastCrackTimeDisplay: '3 years',
    });
  });
  assert.deepEqual(asked, ['correct horse']);
});
