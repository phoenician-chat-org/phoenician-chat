import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  pdfView, loadVendoredPdfjs, PDFJS_VERSION, PDFJS_DIR, PDF_DOCUMENT_OPTIONS, PDF_MAX_BYTES,
} from '../../desktop/renderer/pdf.js';
import {
  PDF_VIEWER_ASSETS, pdfViewerAssets, contentTypeOf, createAssetResolver, MIME,
} from '../../desktop/assets.js';
import {
  pdfFixtures, SCRIPT_MARKER, SCRIPT_FONT_MATRIX, PLAIN_PAGES,
} from '../fixtures/pdf/make.mjs';
import { fakeDocument } from './renderer-helpers.mjs';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const VENDOR = path.join(ROOT, 'desktop/renderer', PDFJS_DIR);
const fixture = (name) => new Uint8Array(fs.readFileSync(path.join(ROOT, 'test/fixtures/pdf', name)));

function recordingContext(canvas, calls) {
  const state = { canvas };
  const matrix = () => ({ a: 1, b: 0, c: 0, d: 1, e: 0, f: 0, width: 0, data: new Uint8ClampedArray(400), addColorStop() {} });
  return new Proxy(state, {
    get(target, key) {
      if (key in target || typeof key === 'symbol') return target[key];
      return () => {
        calls.push(key);
        return matrix();
      };
    },
    set(target, key, value) {
      target[key] = value;
      return true;
    },
  });
}

function pdfDocument() {
  const { doc } = fakeDocument();
  const calls = [];
  const createElement = doc.createElement;
  doc.createElement = (tag) => {
    const element = createElement(tag);
    if (tag === 'canvas') element.getContext = () => recordingContext(element, calls);
    return element;
  };
  return { doc, calls };
}

const pagesOf = (view) => view.children.filter((c) => c.tagName === 'CANVAS');

test('the vendored pdf.js files match the checksum file, and nothing unlisted sits beside them', () => {
  const sums = fs.readFileSync(path.join(VENDOR, 'SHA256SUMS'), 'utf8').trim().split('\n').map((line) => line.split(/\s+/));
  const listed = sums.map(([, name]) => name).sort();
  assert.deepEqual(listed, ['LICENSE', 'pdf.mjs', 'pdf.worker.mjs']);
  for (const [sum, name] of sums) {
    assert.equal(crypto.createHash('sha256').update(fs.readFileSync(path.join(VENDOR, name))).digest('hex'), sum, name);
  }
  assert.deepEqual(fs.readdirSync(VENDOR).sort(), [...listed, 'SHA256SUMS'].sort());
});

test('the loaded library is the vendored version, with eval, XFA and system fonts off', async () => {
  const pdfjs = await loadVendoredPdfjs();
  assert.equal(pdfjs.version, PDFJS_VERSION);
  assert.equal(PDF_DOCUMENT_OPTIONS.isEvalSupported, false);
  assert.equal(PDF_DOCUMENT_OPTIONS.enableXfa, false);
  assert.equal(PDF_DOCUMENT_OPTIONS.useSystemFonts, false);
  assert.equal(PDF_DOCUMENT_OPTIONS.useWorkerFetch, false);
});

test('the committed fixtures are what make.mjs builds', () => {
  for (const [name, bytes] of Object.entries(pdfFixtures())) assert.deepEqual(fixture(name), new Uint8Array(bytes), name);
});

test('plain.pdf renders one canvas per page and reports its page count', async () => {
  const { doc, calls } = pdfDocument();
  const view = await pdfView(fixture('plain.pdf'), { doc });
  assert.equal(view.getAttribute('data-state'), 'shown');
  assert.equal(view.getAttribute('data-pages'), String(PLAIN_PAGES));
  assert.deepEqual(pagesOf(view).map((c) => c.getAttribute('data-page')), ['1', '2']);
  assert.ok(pagesOf(view).every((c) => c.width > 0 && c.height > 0));
  assert.ok(calls.includes('fill'), 'the pages were painted');
});

test('the script.pdf font matrix is live script to a viewer that compiles it, as pdf.js before 4.2.67 did (CVE-2024-4367)', () => {
  const sandbox = { c: { transform() {} } };
  sandbox.globalThis = sandbox;
  vm.runInNewContext(`c.transform(${SCRIPT_FONT_MATRIX.join(',')});`, sandbox);
  assert.equal(sandbox[SCRIPT_MARKER], true);
});

test('script.pdf renders its glyphs as paths and its script does not run', async () => {
  delete globalThis[SCRIPT_MARKER];
  const { doc, calls } = pdfDocument();
  const view = await pdfView(fixture('script.pdf'), { doc });
  assert.equal(view.getAttribute('data-state'), 'shown');
  assert.ok(calls.includes('translate') && calls.includes('lineTo'), 'the hostile font reached the glyph path generator');
  assert.equal(globalThis[SCRIPT_MARKER], undefined);
  assert.equal(Object.hasOwn(globalThis, SCRIPT_MARKER), false);
});

test('a truncated, empty, oversized or non-byte input shows a refusal and throws nothing', async () => {
  const plain = fixture('plain.pdf');
  const inputs = [plain.subarray(0, 200), plain.subarray(0, 9), new Uint8Array(0), new Uint8Array(PDF_MAX_BYTES + 1), 'plain.pdf', null, undefined, {}];
  for (const input of inputs) {
    const { doc } = pdfDocument();
    const view = await pdfView(input, { doc });
    assert.equal(view.getAttribute('data-state'), 'refused', String(input?.length ?? input));
    assert.equal(pagesOf(view).length, 0);
    assert.ok(view.textContent.length > 0);
  }
});

test('a library that fails to load is a refusal too', async () => {
  const { doc } = pdfDocument();
  const view = await pdfView(fixture('plain.pdf'), { doc, loadPdfjs: async () => { throw new Error('no worker'); } });
  assert.equal(view.getAttribute('data-state'), 'refused');
});

test('the caller\'s bytes are left as they were', async () => {
  const bytes = fixture('plain.pdf');
  const before = bytes.slice();
  const { doc } = pdfDocument();
  await pdfView(bytes, { doc });
  assert.deepEqual(bytes, before);
  assert.equal(bytes.buffer.byteLength, before.length);
});

test('the viewer files are served, as modules, under their own URL paths', () => {
  const resolve = createAssetResolver({ origin: 'app://phoenician', assets: PDF_VIEWER_ASSETS, root: ROOT });
  for (const [urlPath, rel] of Object.entries(PDF_VIEWER_ASSETS)) {
    const file = resolve(`app://phoenician${urlPath}`);
    assert.ok(file && fs.existsSync(file), urlPath);
    assert.equal(contentTypeOf(file), MIME['.js'], urlPath);
    assert.equal(pdfViewerAssets('lib/phoenician-chat-engine/')[urlPath], `lib/phoenician-chat-engine/${rel}`);
  }
  assert.equal(resolve(`app://phoenician/${PDFJS_DIR}/LICENSE`), null);
  assert.equal(contentTypeOf('x.bin'), 'application/octet-stream');
});
