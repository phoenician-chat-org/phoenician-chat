import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { checkBrand } from '../../desktop/brand.js';
import {
  BRAND_MODULE_PATH, DEFAULT_WORDS, brandModuleOf, brandModuleSource, rendererBrand,
} from '../../desktop/rendererBrand.js';
import { imageMaxBytes } from '../../src/engine/media.js';
import { tempDir } from '../helpers.mjs';
import { BUILDS, ENGINE_ROOT, buildDriver } from './renderer-helpers.mjs';
import { STELE_MARK } from '../fixtures/marks.mjs';

const read = (rel) => fs.readFile(path.join(ENGINE_ROOT, rel), 'utf8');

async function importSource(source) {
  const file = path.join(await tempDir(), 'brand.js');
  await fs.writeFile(file, source);
  return (await import(pathToFileURL(file).href)).default;
}

for (const [build, { brand, makeNet }] of Object.entries(BUILDS)) {
  test(`${build}: the brand module carries exactly the brand data the renderer reads`, async () => {
    const net = makeNet();
    const driver = buildDriver(net, build);
    const view = rendererBrand(brand, { imageMaxBytes: imageMaxBytes(driver) });
    const loaded = await importSource(brandModuleSource(view));
    assert.deepEqual(loaded, view);
    assert.ok(Object.isFrozen(loaded));
    assert.deepEqual(Object.keys(loaded).sort(), ['about', 'bridgeName', 'carrier', 'glyphs', 'imageMaxBytes', 'legalNotice', 'license', 'networks', 'productName', 'wordmark', 'words']);
    assert.equal(loaded.bridgeName, brand.bridgeName);
    assert.equal(loaded.carrier, brand.carrier);
    assert.deepEqual(loaded.legalNotice, brand.legalNotice.split('\n'));
    assert.deepEqual(loaded.about, brand.legalNotice.split('\n').map((text) => [{ text }]));
    assert.equal(loaded.license, null);
    assert.deepEqual(loaded.words, { ...DEFAULT_WORDS, ...brand.words });
    assert.equal(loaded.imageMaxBytes, imageMaxBytes(driver));
  });
}

test('the brand module from the launcher takes the largest image cap over the drivers of the brand, in either order', async () => {
  const tox = buildDriver(BUILDS['tox-like'].makeNet(), 'tox-like');
  const simplex = buildDriver(BUILDS['simplex-like'].makeNet(), 'simplex-like');
  assert.ok(imageMaxBytes(tox) > imageMaxBytes(simplex));
  const { brand } = BUILDS['simplex-like'];
  for (const drivers of [[simplex, tox], [tox, simplex]]) {
    assert.equal((await importSource(brandModuleOf(brand, drivers))).imageMaxBytes, imageMaxBytes(tox));
  }
  assert.equal((await importSource(brandModuleOf(brand, [simplex]))).imageMaxBytes, imageMaxBytes(simplex));
  assert.equal((await importSource(brandModuleOf(brand, [tox]))).imageMaxBytes, imageMaxBytes(tox));
});

test('the brand module is data: markup and quotes in brand text stay strings', async () => {
  const hostile = {
    bridgeName: 'x', carrier: "</script>'\"`${process.exit()}` ", productName: '<b>P</b>', legalNotice: 'a\nb',
  };
  const loaded = await importSource(brandModuleSource(rendererBrand(hostile)));
  assert.equal(loaded.carrier, hostile.carrier);
  assert.equal(loaded.productName, '<b>P</b>');
  assert.equal(loaded.imageMaxBytes, null);
  assert.equal(BRAND_MODULE_PATH, '/brand.js');
});

test('a brand without words, glyphs or notice gets neutral defaults; bad brand text is refused at checkBrand', () => {
  const plain = rendererBrand({ bridgeName: 'x', carrier: '' });
  assert.deepEqual(plain.words, DEFAULT_WORDS);
  assert.equal(plain.glyphs, '');
  assert.deepEqual(plain.legalNotice, ['Phoenician']);
  const base = { drivers: [{ id: 'tox', create: () => null }], carrier: 'Tox', bridgeName: 'toxPhoenician' };
  for (const bad of [{ words: { ownId: 7 } }, { words: { requests: '' } }, { legalNotice: ['a'] }, { about: [] }, { about: 'a' }, { about: [[{ text: 'a' }]] }, { about: [[{ text: 'a', address: 'http://x.example' }]] },
    { about: [[{ text: 'a', address: 'javascript:alert(1)' }]] }, { about: [[{ text: 'a', license: true, address: 'https://x.example' }]] }, { about: [[{ text: '', license: true }]] }, { about: [[{ text: 'a', report: 'mailto:a@x.example' }]] }, { about: [[{ text: 'a', report: 'a@x.example?subject=b' }]] }, { about: [[{ text: 'a', report: 'a@x.example', address: 'https://x.example' }]] }, { productName: 3 }, { glyphs: {} }]) {
    assert.throws(() => checkBrand({ ...base, ...bad }), TypeError, JSON.stringify(bad));
  }
  assert.deepEqual(rendererBrand({ ...base, words: { ownId: 'Tox ID', other: 'ignored' } }).words.ownId, 'Tox ID');
  assert.equal(Object.hasOwn(rendererBrand({ ...base, words: { other: 'x' } }).words, 'other'), false);
});

test('the renderer shows the brand notice lines behind About in Settings', async () => {
  const src = await read('desktop/renderer/app.js');
  assert.equal(src.split("'data-action': 'about', onclick: showAbout").length - 1, 1);
  assert.doesNotMatch(src, /GPL|Copyright/);
});

test('a brand without a wordmark gets null; a wordmark becomes a mark tree; a non-SVG wordmark is refused', () => {
  const { brand } = BUILDS['tox-like'];
  assert.equal(rendererBrand(brand).wordmark, null);
  assert.equal(rendererBrand({ ...brand, wordmark: STELE_MARK }).wordmark.tag, 'svg');
  assert.throws(() => rendererBrand({ ...brand, wordmark: 7 }), (err) => err instanceof TypeError && /brand\.wordmark/.test(err.message));
});
