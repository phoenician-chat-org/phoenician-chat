import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { handleQrMessage } from '../../desktop/renderer/qrDecode.js';
import { QR_READ_LIMITS, scanSize } from '../../desktop/renderer/qrRead.js';
import { qrModules, qrPixels } from '../../desktop/renderer/qr.js';
import { png } from './helpers.mjs';
import { ENGINE_ROOT } from './renderer-helpers.mjs';

function loadJsQR() {
  const module = { exports: {} };
  new Function('module', 'exports', fs.readFileSync(path.join(ENGINE_ROOT, 'lib/phoenician-core/js/lib/vendor/jsQR.js'), 'utf8'))(module, module.exports);
  return module.exports.default ?? module.exports;
}
const realJsQR = loadJsQR();

const TOX_ID = '76518406F6A9F2217E8DC487CC783C25CC16A15EB36FF32E335A235342C48A39218F515C39A6';

function decoder({ pixels = null, decoded = null, failDecode = false } = {}) {
  const calls = { bitmaps: [], canvases: [], jsQR: [], closed: 0 };
  const createImageBitmap = async (blob, options) => {
    calls.bitmaps.push({ blob, options });
    if (failDecode) throw new Error('decode failed');
    const size = decoded ?? { width: pixels.width, height: pixels.height };
    return { ...size, rgba: pixels?.rgba ?? null, close() { calls.closed += 1; } };
  };
  class OffscreenCanvas {
    constructor(width, height) {
      this.width = width;
      this.height = height;
      calls.canvases.push(this);
    }

    getContext() {
      const canvas = this;
      return {
        drawImage(bitmap, x, y, w, h) { canvas.drawn = { bitmap, x, y, w, h }; },
        getImageData(x, y, w, h) {
          const { bitmap } = canvas.drawn;
          const same = bitmap.rgba && bitmap.width === w && bitmap.height === h;
          return { width: w, height: h, data: same ? bitmap.rgba : new Uint8ClampedArray(w * h * 4).fill(255) };
        },
      };
    }
  }
  const jsQR = (data, width, height, options) => {
    calls.jsQR.push({ width, height, options });
    return realJsQR(data, width, height, options);
  };
  return {
    calls, deps: { jsQR, createImageBitmap, OffscreenCanvas, limits: QR_READ_LIMITS },
  };
}

function pngOfCode(text) {
  const pixels = qrPixels(qrModules(text));
  return { pixels, blob: new Blob([png(2_000, { w: pixels.width, h: pixels.height })], { type: 'image/png' }) };
}

test('a PNG of a Tox ID gives its text, read without inversion and without applying EXIF orientation', async () => {
  const { pixels, blob } = pngOfCode(TOX_ID);
  const { calls, deps } = decoder({ pixels });
  assert.deepEqual(await handleQrMessage({ blob }, deps), { text: TOX_ID });
  assert.equal(calls.bitmaps.length, 1);
  assert.equal(calls.bitmaps[0].options.imageOrientation, 'none');
  assert.deepEqual(calls.jsQR.map((c) => c.options.inversionAttempts), ['dontInvert']);
  assert.equal(calls.closed, 1);
});

test('a header over maxSide or maxPixels is refused before anything decodes', async () => {
  for (const [w, h] of [[9000, 10], [10, 9000], [7000, 7000]]) {
    const { calls, deps } = decoder();
    const blob = new Blob([png(2_000, { w, h })]);
    assert.deepEqual(await handleQrMessage({ blob }, deps), { error: 'TOO_LARGE' });
    assert.equal(calls.bitmaps.length, 0);
    assert.equal(calls.jsQR.length, 0);
  }
});

test('a decoded size different from the header is refused before jsQR runs', async () => {
  const { pixels, blob } = pngOfCode(TOX_ID);
  const { calls, deps } = decoder({ pixels, decoded: { width: pixels.width * 4, height: pixels.height * 4 } });
  assert.deepEqual(await handleQrMessage({ blob }, deps), { error: 'FORMAT' });
  assert.equal(calls.jsQR.length, 0);
  assert.equal(calls.canvases.length, 0);
  assert.equal(calls.closed, 1);
});

test('GIF, WebP, SVG, empty and missing input are refused by their bytes, before anything decodes', async () => {
  const inputs = [
    new Blob([new TextEncoder().encode('GIF89a\u0001\u0000\u0001\u0000')], { type: 'image/png' }),
    new Blob([new TextEncoder().encode('RIFF\u0000\u0000\u0000\u0000WEBPVP8 ')], { type: 'image/png' }),
    new Blob(['<svg xmlns="http://www.w3.org/2000/svg"/>'], { type: 'image/png' }),
    new Blob([]),
  ];
  for (const blob of inputs) {
    const { calls, deps } = decoder();
    assert.deepEqual(await handleQrMessage({ blob }, deps), { error: 'FORMAT' });
    assert.equal(calls.bitmaps.length, 0);
  }
  for (const data of [null, {}, { blob: 'not a blob' }]) {
    const { deps } = decoder();
    assert.deepEqual(await handleQrMessage(data, deps), { error: 'FORMAT' });
  }
});

test('an image the browser cannot decode is FORMAT', async () => {
  const { blob } = pngOfCode(TOX_ID);
  const { deps } = decoder({ failDecode: true });
  assert.deepEqual(await handleQrMessage({ blob }, deps), { error: 'FORMAT' });
});

test('a QR code of unprintable text, and an image with no code, are NOT_FOUND', async () => {
  for (const text of ['a\u0000b', 'a b']) {
    const { pixels, blob } = pngOfCode(text);
    const { calls, deps } = decoder({ pixels });
    assert.deepEqual(await handleQrMessage({ blob }, deps), { error: 'NOT_FOUND' });
    assert.equal(calls.jsQR.length, 1);
  }
  const blank = { width: 200, height: 200, rgba: new Uint8ClampedArray(200 * 200 * 4).fill(255) };
  const { deps } = decoder({ pixels: blank });
  assert.deepEqual(await handleQrMessage({ blob: new Blob([png(2_000, { w: 200, h: 200 })]) }, deps), { error: 'NOT_FOUND' });
});

test('a large photo is scaled down onto the canvas before jsQR reads it', async () => {
  const { calls, deps } = decoder({ decoded: { width: 4000, height: 3000 } });
  await handleQrMessage({ blob: new Blob([png(2_000, { w: 4000, h: 3000 })]) }, deps);
  const wanted = scanSize(4000, 3000);
  assert.deepEqual([calls.canvases[0].width, calls.canvases[0].height], [wanted.width, wanted.height]);
  assert.deepEqual(calls.jsQR.map((c) => [c.width, c.height]), [[wanted.width, wanted.height]]);
});

test('a jsQR that throws or never loaded gives a failure, not a hang', async () => {
  const { pixels, blob } = pngOfCode(TOX_ID);
  const throwing = decoder({ pixels });
  assert.deepEqual(await handleQrMessage({ blob }, { ...throwing.deps, jsQR: () => { throw new Error('locator'); } }), { error: 'NOT_FOUND' });
  const missing = decoder({ pixels });
  assert.deepEqual(await handleQrMessage({ blob }, { ...missing.deps, jsQR: undefined }), { error: 'FORMAT' });
  assert.equal(missing.calls.bitmaps.length, 0);
});
