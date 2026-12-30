import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setupDom } from '../helpers/setup-dom.mjs';

setupDom();

const { el, clear } = await import('../../js/lib/dom.js');

test('el creates an element with the given tag and text children', () => {
  const node = el('p', {}, 'hello');
  assert.equal(node.tagName, 'P');
  assert.equal(node.textContent, 'hello');
});

test('el sets className via the "class" attr', () => {
  const node = el('div', { class: 'foo bar' });
  assert.equal(node.className, 'foo bar');
});

test('el sets innerHTML via the "html" attr', () => {
  const node = el('div', { html: '<span>hi</span>' });
  assert.equal(node.innerHTML, '<span>hi</span>');
  assert.equal(node.firstChild.tagName, 'SPAN');
});

test('el wires up "on*" attrs as event listeners', () => {
  let clicked = false;
  const node = el('button', { onclick: () => { clicked = true; } });
  node.dispatchEvent(new Event('click'));
  assert.equal(clicked, true);
});

test('el sets boolean attrs only when true', () => {
  const enabled = el('input', { disabled: false });
  const disabled = el('input', { disabled: true });
  assert.equal(enabled.hasAttribute('disabled'), false);
  assert.equal(disabled.hasAttribute('disabled'), true);
  assert.equal(disabled.getAttribute('disabled'), '');
});

test('el sets other attrs via setAttribute', () => {
  const node = el('a', { href: '#/contacts', title: 'Lock app' });
  assert.equal(node.getAttribute('href'), '#/contacts');
  assert.equal(node.getAttribute('title'), 'Lock app');
});

test('el skips null/undefined attrs and children', () => {
  const node = el('div', { title: null, id: undefined }, [null, 'text', undefined]);
  assert.equal(node.hasAttribute('title'), false);
  assert.equal(node.hasAttribute('id'), false);
  assert.equal(node.textContent, 'text');
});

test('el accepts a single child or an array, including numbers', () => {
  const single = el('span', {}, 'solo');
  assert.equal(single.textContent, 'solo');

  const multi = el('ul', {}, [el('li', {}, 'a'), 2, 'three']);
  assert.equal(multi.children.length, 1);
  assert.equal(multi.textContent, 'a2three');
});

test('clear removes all child nodes', () => {
  const node = el('div', {}, [el('span', {}, 'a'), el('span', {}, 'b')]);
  assert.equal(node.childNodes.length, 2);
  clear(node);
  assert.equal(node.childNodes.length, 0);
});
