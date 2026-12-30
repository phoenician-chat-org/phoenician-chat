import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { handleQrClipboard, qrClipboardBitmap } from '../../desktop/qrClipboard.js';
import { ENGINE_ROOT } from './renderer-helpers.mjs';

const ORIGIN = 'app://phoenician';
const TOX_ID = '76518406F6A9F2217E8DC487CC783C25CC16A15EB36FF32E335A235342C48A39218F515C39A6';
const SIMPLEX_LINK = 'https://smp4.simplex.im/a#lrdvu2d8A1GumSmoKb2krQmtKhWXq-tyGpHuM7aMwsw';

function loadJsQR() {
  const module = { exports: {} };
  new Function('module', 'exports', fs.readFileSync(path.join(ENGINE_ROOT, 'lib/phoenician-core/js/lib/vendor/jsQR.js'), 'utf8'))(module, module.exports);
  return module.exports.default ?? module.exports;
}
const jsQR = loadJsQR();

function bgraToRgba(bgra) {
  const rgba = new Uint8ClampedArray(bgra.length);
  for (let i = 0; i < bgra.length; i += 4) {
    rgba[i] = bgra[i + 2];
    rgba[i + 1] = bgra[i + 1];
    rgba[i + 2] = bgra[i];
    rgba[i + 3] = bgra[i + 3];
  }
  return rgba;
}

function recordingElectron({ writeFails = false } = {}) {
  const writes = [];
  const bitmaps = [];
  class ClipboardItem {
    constructor(items) { this.items = items; }
  }
  const clipboard = {
    write: async (items) => {
      if (writeFails) throw new Error('clipboard busy');
      writes.push(items);
    },
  };
  const nativeImage = {
    createFromBitmap: (buffer, size) => {
      bitmaps.push({ buffer: Buffer.from(buffer), ...size });
      return { toPNG: () => Buffer.from(`png:${size.width}x${size.height}`) };
    },
  };
  return {
    writes, bitmaps, electron: { clipboard, nativeImage, ClipboardItem }, ClipboardItem,
  };
}

test('qrClipboardBitmap gives a BGRA bitmap whose pixels decode to the same text', () => {
  for (const text of [TOX_ID, SIMPLEX_LINK]) {
    const { width, height, bgra } = qrClipboardBitmap(text);
    assert.equal(bgra.length, width * height * 4);
    assert.equal(jsQR(bgraToRgba(bgra), width, height).data, text);
  }
});

test('qrClipboardBitmap refuses unprintable text, text too long for a QR code, and non-strings', () => {
  for (const text of ['a\u0000b', 'a\u202eb', 'a b', '', 'A'.repeat(300), 42, null, undefined, { text: TOX_ID }]) {
    assert.equal(qrClipboardBitmap(text), null);
  }
});

test('handleQrClipboard writes one PNG item made from the code bitmap for our own page', async () => {
  const {
    writes, bitmaps, electron, ClipboardItem,
  } = recordingElectron();
  const reply = await handleQrClipboard(`${ORIGIN}/index.html`, { text: TOX_ID }, { origin: ORIGIN, ...electron });
  assert.deepEqual(reply, { ok: true, value: true });
  const { width, height, bgra } = qrClipboardBitmap(TOX_ID);
  assert.deepEqual(bitmaps, [{ buffer: Buffer.from(bgra), width, height }]);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].length, 1);
  assert.ok(writes[0][0] instanceof ClipboardItem);
  assert.deepEqual(Object.keys(writes[0][0].items), ['image/png']);
  const blob = writes[0][0].items['image/png'];
  assert.equal(blob.type, 'image/png');
  assert.deepEqual(Buffer.from(await blob.arrayBuffer()), Buffer.from(`png:${width}x${height}`));
});

test('handleQrClipboard refuses another origin and writes nothing', async () => {
  const { writes, bitmaps, electron } = recordingElectron();
  for (const url of ['https://example.com/', 'app://phoenicianx/index.html', `${ORIGIN}`, 'file:///index.html', undefined, null, 7]) {
    assert.deepEqual(await handleQrClipboard(url, { text: TOX_ID }, { origin: ORIGIN, ...electron }), { ok: false, error: 'forbidden' });
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(bitmaps, []);
});

test('handleQrClipboard writes nothing for unprintable, over-long or missing text', async () => {
  const { writes, bitmaps, electron } = recordingElectron();
  for (const arg of [{ text: 'a\u0000b' }, { text: 'A'.repeat(300) }, {}, { text: 5 }, null, undefined, TOX_ID]) {
    assert.deepEqual(await handleQrClipboard(`${ORIGIN}/`, arg, { origin: ORIGIN, ...electron }), { ok: true, value: false });
  }
  assert.deepEqual(writes, []);
  assert.deepEqual(bitmaps, []);
});

test('a clipboard write that fails answers false', async () => {
  const { electron } = recordingElectron({ writeFails: true });
  assert.deepEqual(await handleQrClipboard(`${ORIGIN}/`, { text: TOX_ID }, { origin: ORIGIN, ...electron }), { ok: true, value: false });
});
