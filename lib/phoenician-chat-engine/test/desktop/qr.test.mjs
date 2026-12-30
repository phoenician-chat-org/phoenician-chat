import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { QUIET_ZONE, qrModules, qrPixels, qrSvg } from '../../desktop/renderer/qr.js';
import { qrcode } from '../../lib/phoenician-core/js/lib/vendor/qrcode.mjs';
import { ENGINE_ROOT, fakeDocument } from './renderer-helpers.mjs';

const CORE_VENDOR = path.join(ENGINE_ROOT, 'lib/phoenician-core/js/lib/vendor');
const walk = (node) => [node, ...node.descendants()];
const utf8 = (text) => [...new TextEncoder().encode(text)];

function loadJsQR() {
  const module = { exports: {} };
  new Function('module', 'exports', fs.readFileSync(path.join(CORE_VENDOR, 'jsQR.js'), 'utf8'))(module, module.exports);
  return module.exports.default ?? module.exports;
}
const jsQR = loadJsQR();

const BYTE_M_CAPACITY = [14, 26, 42, 62, 84, 106, 122, 152, 180, 213];
const TOX_ID = '76518406F6A9F2217E8DC487CC783C25CC16A15EB36FF32E335A235342C48A39218F515C39A6';
const LONG_150 = 'An invitation link for one contact, sent privately and used once by the first person who opens it; '.repeat(2).slice(0, 150);

function referenceMatrix(text) {
  const saved = qrcode.stringToBytes;
  qrcode.stringToBytes = utf8;
  try {
    const qr = qrcode(0, 'M');
    qr.addData(text, 'Byte');
    qr.make();
    const size = qr.getModuleCount();
    return { size, dark: (x, y) => qr.isDark(y, x) };
  } finally {
    qrcode.stringToBytes = saved;
  }
}

function asMatrix({ size, dark }) {
  const set = new Set(dark.map(([x, y]) => y * size + x));
  return { size, dark: (x, y) => set.has(y * size + x) };
}

const FORMAT_FIRST_COPY = [
  [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8], [7, 8],
  [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
];

function formatOf(matrix) {
  let bits = 0;
  FORMAT_FIRST_COPY.forEach(([x, y], i) => { if (matrix.dark(x, y)) bits |= 1 << i; });
  const value = bits ^ 0x5412;
  return { level: value >> 13, mask: (value >> 10) & 7 };
}

function decode(matrix) {
  const scale = 4;
  const quiet = 4;
  const width = (matrix.size + 2 * quiet) * scale;
  const pixels = new Uint8ClampedArray(width * width * 4).fill(255);
  for (let y = 0; y < matrix.size; y++) {
    for (let x = 0; x < matrix.size; x++) {
      if (!matrix.dark(x, y)) continue;
      for (let dy = 0; dy < scale; dy++) {
        for (let dx = 0; dx < scale; dx++) {
          const at = (((y + quiet) * scale + dy) * width + (x + quiet) * scale + dx) * 4;
          pixels[at] = pixels[at + 1] = pixels[at + 2] = 0;
        }
      }
    }
  }
  return jsQR(pixels, width, width, { inversionAttempts: 'dontInvert' });
}

const versionOf = (size) => (size - 17) / 4;

const INPUTS = [
  ['a 76-hex Tox ID', TOX_ID],
  ['HELLO WORLD', 'HELLO WORLD'],
  ['a 150-character string', LONG_150],
  ['non-ASCII UTF-8 text', 'Grüße aus dem Dorf, ✉ 𐤀𐤁𐤂 — Phoenician'],
  ...BYTE_M_CAPACITY.flatMap((capacity, i) => [
    [`${capacity} bytes, the edge of version ${i + 1}`, 'x'.repeat(capacity - 1) + String(i)],
    ...(i < 9 ? [[`${capacity + 1} bytes, one past version ${i + 1}`, 'y'.repeat(capacity) + String(i)]] : []),
  ]),
];

for (const [name, text] of INPUTS) {
  test(`${name}: same version and modules as core's vendored qrcode-generator under the same mask, and both decode`, () => {
    const reference = referenceMatrix(text);
    const ours = qrModules(text);
    assert.ok(ours, 'fits');
    assert.equal(ours.size, reference.size, 'version');
    const forced = asMatrix(qrModules(text, { mask: formatOf(reference).mask }));
    for (let y = 0; y < reference.size; y++) {
      for (let x = 0; x < reference.size; x++) assert.equal(forced.dark(x, y), reference.dark(x, y), `module ${x},${y}`);
    }
    const chosen = asMatrix(ours);
    assert.equal(formatOf(chosen).level, 0, 'error correction M');
    for (const matrix of [chosen, reference]) {
      const decoded = decode(matrix);
      assert.ok(decoded, 'decodes');
      assert.deepEqual(decoded.binaryData, utf8(text));
      assert.equal(decoded.version, versionOf(reference.size));
    }
  });
}

test('every mask gives the same data, and each one decodes', () => {
  for (let mask = 0; mask < 8; mask++) {
    const matrix = asMatrix(qrModules('HELLO WORLD', { mask }));
    assert.equal(formatOf(matrix).mask, mask);
    assert.deepEqual(decode(matrix).binaryData, utf8('HELLO WORLD'));
  }
});

test('capacity per version for byte mode at level M', () => {
  BYTE_M_CAPACITY.forEach((capacity, i) => {
    assert.equal(versionOf(qrModules('a'.repeat(capacity)).size), i + 1, `version ${i + 1}`);
  });
  assert.equal(qrModules('a'.repeat(214)), null);
});

test('a 76-hex Tox ID fits version 5, a 900-character string does not fit', () => {
  assert.equal(versionOf(qrModules(TOX_ID).size), 5);
  assert.equal(qrModules('z'.repeat(900)), null);
  assert.equal(qrModules('é'.repeat(107)), null);
});

const ALLOWED = Object.freeze({ svg: ['viewBox', 'class'], rect: ['x', 'y', 'width', 'height', 'class'] });

test('qrSvg draws the dark modules as rects, with only the allowed attributes and no style', () => {
  const { doc } = fakeDocument();
  const modules = qrModules(TOX_ID);
  const svg = qrSvg(doc, modules);
  assert.equal(svg.tagName, 'SVG');
  assert.equal(svg.namespaceURI, 'http://www.w3.org/2000/svg');
  assert.ok(svg.classList.contains('qr'));
  assert.equal(svg.getAttribute('viewBox'), `-4 -4 ${modules.size + 8} ${modules.size + 8}`);
  const covered = new Set();
  for (const node of walk(svg)) {
    const tag = node.tagName.toLowerCase();
    assert.ok(ALLOWED[tag], tag);
    for (const name of node.attributes.keys()) assert.ok(ALLOWED[tag].includes(name), `${tag} ${name}`);
    assert.equal(node.attributes.has('style'), false);
    if (tag !== 'rect') continue;
    assert.equal(node.getAttribute('height'), '1');
    const x = Number(node.getAttribute('x'));
    const y = Number(node.getAttribute('y'));
    for (let i = 0; i < Number(node.getAttribute('width')); i++) covered.add(`${x + i},${y}`);
  }
  assert.deepEqual([...covered].sort(), modules.dark.map(([x, y]) => `${x},${y}`).sort());
});

test('qrPixels draws black modules on white with the quiet zone, at the given scale, and decodes back to its text', () => {
  for (const scale of [8, 3]) {
    const modules = qrModules(TOX_ID);
    const { width, height, rgba } = qrPixels(modules, { scale });
    assert.equal(width, (modules.size + 2 * QUIET_ZONE) * scale);
    assert.equal(height, width);
    assert.ok(rgba instanceof Uint8ClampedArray);
    assert.equal(rgba.length, width * height * 4);
    assert.deepEqual([...rgba.subarray(0, 4)], [255, 255, 255, 255]);
    const [x, y] = modules.dark[0];
    const at = (((y + QUIET_ZONE) * scale) * width + (x + QUIET_ZONE) * scale) * 4;
    assert.deepEqual([...rgba.subarray(at, at + 4)], [0, 0, 0, 255]);
    assert.ok([...rgba].every((v, i) => (i % 4 === 3 ? v === 255 : v === 0 || v === 255)));
    assert.equal(jsQR(rgba, width, height).data, TOX_ID);
  }
});

test('qrPixels defaults to 8 pixels a module', () => {
  const modules = qrModules('hello');
  assert.equal(qrPixels(modules).width, (modules.size + 2 * QUIET_ZONE) * 8);
});
