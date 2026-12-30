import test from 'node:test';
import assert from 'node:assert/strict';
import { CREDENTIAL_WORDS, credentialWords } from '../../src/text/credentials.js';

test('credentialWords: native credentials get the native set and anything else the typed set', () => {
  assert.equal(credentialWords('native'), CREDENTIAL_WORDS.native);
  for (const other of [undefined, null, '', 'typed', 'NATIVE', 'constructor']) assert.equal(credentialWords(other), CREDENTIAL_WORDS.typed);
});

test('both credential sets have the same keys and differ in every one', () => {
  const { native, typed } = CREDENTIAL_WORDS;
  assert.deepEqual(Object.keys(native).sort(), Object.keys(typed).sort());
  for (const key of Object.keys(native)) {
    const shown = (words) => (typeof words[key] === 'function' ? words[key](4) : words[key]);
    assert.notEqual(shown(native), shown(typed), key);
  }
});

test('a passphrase build never calls its credential a PIN, and each set names the feature the same way throughout', () => {
  const { native, typed } = CREDENTIAL_WORDS;
  const shownTyped = Object.values(typed).map((words) => (typeof words === 'function' ? words(4) : words));
  for (const line of shownTyped) assert.doesNotMatch(line, /\bPINs?\b/, line);
  for (const words of [native, typed]) {
    for (const key of ['duressNotice', 'duressAsk', 'duressButton', 'duressSettings', 'duressField', 'duressSet', 'duressRemove', 'duressRemoveNote', 'duressRemoveConfirm']) {
      assert.ok(words[key].includes(words.duressName), key);
    }
  }
});
