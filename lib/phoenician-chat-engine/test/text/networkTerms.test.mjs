import test from 'node:test';
import assert from 'node:assert/strict';
import { NETWORK_TERMS, networkTerms, networkTermsText } from '../../src/text/networkTerms.js';

test('only the SimpleX driver carries conditions of use, at the address the privacy policy links', () => {
  assert.deepEqual(Object.keys(NETWORK_TERMS), ['simplex']);
  assert.equal(networkTerms('tox', 'Tox'), null);
  assert.equal(networkTerms('constructor', 'x'), null);
  const terms = networkTerms('simplex', 'SimpleX');
  assert.equal(terms.address, 'https://github.com/simplex-chat/simplex-chat/blob/stable/PRIVACY.md');
  assert.equal(terms.text, networkTermsText({ label: 'SimpleX', operators: NETWORK_TERMS.simplex.operators }));
  assert.ok(terms.text.includes('SimpleX Chat Ltd') && terms.text.includes('InFlux Technologies Limited (Flux)'));
  assert.equal(typeof terms.link, 'string');
});

test('the notice names the network only by the label it is given', () => {
  const text = networkTermsText({ label: 'Relays', operators: 'Op' });
  assert.ok(text.includes('Relays'));
  assert.doesNotMatch(text.replace('Relays', ''), /simplex/i);
});

test('the notice holds none of the copy rules\' banned words', () => {
  const { text, link } = networkTerms('simplex', 'SimpleX');
  for (const words of [text, link]) assert.doesNotMatch(words, /(^|\W)(never|nothing|permanently|forever|guarantee|always)($|\W)/i, words);
});
