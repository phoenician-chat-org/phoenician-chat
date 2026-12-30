import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { brandMarkTree, networkMarkView, networkViews, deliveryOf } from '../../desktop/networkMarks.js';
import { NETWORK_TERMS } from '../../src/text/networkTerms.js';
import { markNode, SVG_NS } from '../../desktop/marks.js';
import { checkBrand } from '../../desktop/brand.js';
import { rendererBrand, brandModuleSource } from '../../desktop/rendererBrand.js';
import {
  CHANGE_LATER_WORDS, DELIVERY_WORDS, ENTER_MANUALLY_WORDS, ONE_TIME_CODE_WORDS, SCAN_QR_WORDS, NEXT_UNLOCK_WORDS, OFFER_RELAY_WORDS, USE_CODE_WORDS,
  addByIdOffWords, addNetworkContactWords, offerRelayWords, oneTimeLinkHintWords, routeOfferWords, switchWords,
} from '../../desktop/renderer/words.js';
import { safeLine } from '../../lib/phoenician-core/js/lib/text.js';
import { fakeDocument } from './renderer-helpers.mjs';
import { STELE_MARK } from '../fixtures/marks.mjs';

const MARKS_SOURCE = fs.readFileSync(new URL('../../desktop/marks.js', import.meta.url), 'utf8');

const brandWith = (patch = {}) => ({
  drivers: [{ id: 'tox', create: () => ({ id: 'tox' }) }, { id: 'simplex', create: () => ({ id: 'simplex' }) }],
  carrier: 'the fake network',
  bridgeName: 'testPhoenician',
  ...patch,
});

test('a stele wordmark becomes a tree of allowed SVG elements, labelled by its title', () => {
  const view = networkMarkView('tox', STELE_MARK);
  assert.equal(view.label, 'Taw');
  assert.deepEqual(view.mark, {
    tag: 'svg',
    attrs: { viewBox: '0 0 120 60' },
    children: [{
      tag: 'g',
      attrs: { fill: 'currentColor', transform: 'translate(1.5 2) scale(0.9000)' },
      children: [{ tag: 'path', attrs: { d: 'M10 10L50 50Z' }, children: [] }, { tag: 'path', attrs: { d: 'M5 5h10v10z' }, children: [] }],
    }],
  });
  assert.equal(networkMarkView('tox', `<?xml version="1.0"?>\n${STELE_MARK}`).label, 'Taw');
  assert.equal(networkMarkView('tox', STELE_MARK.replace('<title>Taw</title>', '')).label, 'tox');
});

test('a text mark is its own label, through safeLine; no mark is the driver id', () => {
  const hostile = 'Relays‮\u0007​';
  assert.deepEqual(networkMarkView('simplex', hostile), { id: 'simplex', label: safeLine(hostile).trim(), mark: null });
  assert.doesNotMatch(networkMarkView('simplex', hostile).label, /[‮\u0007​]/);
  assert.deepEqual(networkMarkView('simplex', undefined), { id: 'simplex', label: 'simplex', mark: null });
  assert.equal(networkMarkView('tox', STELE_MARK.replace('Taw', 'Taw‮')).label, safeLine('Taw‮'));
});

test('a mark with anything the engine does not draw is refused', () => {
  for (const bad of [
    '<svg><script>alert(1)</script></svg>',
    '<svg onload="x"></svg>',
    '<svg><a href="https://example.com"><path d="M0 0"/></a></svg>',
    '<svg><use href="#x"/></svg>',
    '<svg style="fill:red"></svg>',
    '<svg><path fill="url(#x)" d="M0 0"/></svg>',
    '<svg><path fill="url (https://x)" d="M0 0"/></svg>',
    '<svg><foreignObject></foreignObject></svg>',
    '<svg>loose text</svg>',
    '<svg><title>a &amp; b</title></svg>',
    '<svg><g><title>nested</title></g></svg>',
    '<svg><title><b>x</b></title></svg>',
    '<svg></svg><svg></svg>',
    '<g></g>',
    '<svg><g></svg></g>',
    '<svg><path d="M0 0">',
    '<svg xmlns="http://www.w3.org/1999/xhtml"></svg>',
    '<svg viewBox="0 0 1 1" viewBox="0 0 2 2"></svg>',
    '<svg><!-- a comment --></svg>',
    '<!DOCTYPE svg><svg></svg>',
    `<svg>${'<g>'.repeat(9)}${'</g>'.repeat(9)}</svg>`,
    `<svg>${'<path d="M0 0"/>'.repeat(600)}</svg>`,
    'x'.repeat(41),
    '',
    7,
  ]) assert.throws(() => networkMarkView('tox', bad), TypeError, String(bad).slice(0, 60));
});

test('checkBrand takes marks only for brand drivers, and the brand module carries them as data', async () => {
  assert.ok(checkBrand(brandWith({ networkMarks: { tox: STELE_MARK, simplex: 'Relays' } })));
  assert.ok(checkBrand(brandWith({ networkMarks: { simplex: 'Relays' } })));
  for (const networkMarks of [{ other: 'x' }, [], null, { tox: '<svg><script/></svg>' }]) {
    assert.throws(() => checkBrand(brandWith({ networkMarks })), TypeError, JSON.stringify(networkMarks));
  }
  const view = rendererBrand(brandWith({ networkMarks: { tox: STELE_MARK, simplex: 'Relays' } }));
  assert.deepEqual(view.networks.map(({ id, label }) => [id, label]), [['tox', 'Taw'], ['simplex', 'Relays']]);
  assert.equal(view.networks[1].mark, null);
  assert.deepEqual(networkViews({ drivers: [{ id: 'tox' }] }), [{ id: 'tox', label: 'tox', mark: null }]);
  assert.equal(view.networks[0].terms, undefined, 'a network without conditions of use carries none');
  assert.equal(view.networks[1].terms.address, NETWORK_TERMS.simplex.address);
  assert.ok(view.networks[1].terms.text.includes('Relays'), 'the text names the network by its brand label');
  assert.ok(view.networks[1].terms.text.includes(NETWORK_TERMS.simplex.operators));
  assert.deepEqual(rendererBrand({ bridgeName: 'x', carrier: '' }).networks, []);
  const source = brandModuleSource(view);
  assert.doesNotMatch(source, /<svg/);
});

test('markNode draws only allowed elements and attributes in the SVG namespace, even from a forged tree', () => {
  const { doc } = fakeDocument();
  const forged = {
    tag: 'svg',
    attrs: { viewBox: '0 0 1 1', onload: 'x', style: 'x', href: 'x' },
    children: [
      { tag: 'script', attrs: {}, children: [] },
      { tag: 'path', attrs: { d: 'M0 0', fill: 'url(#a)' }, children: [{ tag: 'svg', attrs: {}, children: [] }] },
      'text',
      null,
    ],
  };
  const node = markNode(doc, forged);
  assert.equal(node.namespaceURI, SVG_NS);
  assert.deepEqual([...node.attributes.keys()].sort(), ['aria-hidden', 'focusable', 'viewBox']);
  assert.deepEqual(node.children.map((c) => c.tagName), ['PATH']);
  assert.deepEqual([...node.children[0].attributes.keys()], ['d']);
  assert.equal(node.children[0].children.length, 0);
  assert.equal(markNode(doc, { tag: 'g', attrs: {}, children: [] }), null);
  assert.equal(markNode(doc, null), null);
});

test('marks.js imports nothing, writes no HTML and builds SVG only through createElementNS; the renderer draws marks only through it', () => {
  assert.doesNotMatch(MARKS_SOURCE, /^\s*import\b|\bimport\s*\(|\brequire\s*\(|innerHTML|outerHTML|insertAdjacentHTML|DOMParser|createElement\(|textContent|createTextNode/m);
  assert.match(MARKS_SOURCE, /doc\.createElementNS\(SVG_NS, tree\.tag\)/);
  const renderer = fs.readFileSync(new URL('../../desktop/renderer/app.js', import.meta.url), 'utf8');
  assert.equal(renderer.split('markNode(').length - 1, 1, 'one place draws a mark');
  assert.match(renderer, /return tree \? markNode\(document, tree\) : null;/);
  assert.doesNotMatch(renderer, /createElementNS|DOMParser/);
});

test('the network words say what each network does, with no promise', () => {
  assert.equal(deliveryOf({ capabilities: { storeAndForward: true } }), 'relays');
  assert.equal(deliveryOf({ capabilities: {} }), 'direct');
  const offLine = addByIdOffWords({ label: 'Taw', ownId: 'ID' });
  assert.ok(offLine.endsWith(NEXT_UNLOCK_WORDS), offLine);
  const routeWords = [true, false].flatMap((byAddress) => routeOfferWords({
    name: 'Ana', label: 'Taw', delivery: byAddress ? 'direct' : 'relays', byAddress,
  }));
  const all = [...Object.values(DELIVERY_WORDS), NEXT_UNLOCK_WORDS, CHANGE_LATER_WORDS, offLine, OFFER_RELAY_WORDS,
    offerRelayWords({ name: 'Ana', label: 'Taw' }), ...routeWords,
    ONE_TIME_CODE_WORDS, USE_CODE_WORDS, SCAN_QR_WORDS, ENTER_MANUALLY_WORDS, addNetworkContactWords('Taw'), oneTimeLinkHintWords('Taw'),
    ...[true, false].flatMap((on) => [true, false].flatMap((startedOn) => [true, false].map((running) => switchWords({ on, startedOn, running }))))];
  for (const words of all) {
    assert.doesNotMatch(words, /\b(private|privacy|secure|security|anonymous|safe|never|nothing|hide|hidden|secret|untraceable|forever|permanently|tox|simplex)\b/i, words);
  }
});

test('a brand wordmark is an SVG drawn through the mark allow-list; anything else is refused at brand load', () => {
  const tree = brandMarkTree('wordmark', STELE_MARK);
  assert.equal(tree.tag, 'svg');
  assert.equal(tree.attrs.viewBox, '0 0 120 60');
  for (const bad of [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><path fill="url(#x)" d="M0 0"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"></svg>',
    'Phoenician', '', 42, null,
  ]) assert.throws(() => brandMarkTree('wordmark', bad), (err) => err instanceof TypeError && /^brand\.wordmark /.test(err.message), String(bad));
  assert.throws(() => networkMarkView('tox', '<svg><script></script></svg>'), /^TypeError: brand\.networkMarks\.tox /);
});
