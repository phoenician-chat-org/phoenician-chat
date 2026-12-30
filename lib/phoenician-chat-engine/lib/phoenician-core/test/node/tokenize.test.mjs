// Tests node/tokenize.js, the line splitter the terminal apps share.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tokenize } from '../../node/tokenize.js';

test('tokenize splits on whitespace', () => {
  assert.deepEqual(tokenize('contacts add Bob'), ['contacts', 'add', 'Bob']);
});

test('tokenize treats a double-quoted span as one token, spaces included', () => {
  assert.deepEqual(tokenize('contacts add "Bob Smith"'), ['contacts', 'add', 'Bob Smith']);
});

test('tokenize handles multiple quoted spans and flags together', () => {
  assert.deepEqual(
    tokenize('contacts show "Bob Smith" --private'),
    ['contacts', 'show', 'Bob Smith', '--private'],
  );
});

test('tokenize collapses repeated whitespace', () => {
  assert.deepEqual(tokenize('contacts   list'), ['contacts', 'list']);
});

test('tokenize on an empty or whitespace-only line returns no tokens', () => {
  assert.deepEqual(tokenize(''), []);
  assert.deepEqual(tokenize('   '), []);
});
