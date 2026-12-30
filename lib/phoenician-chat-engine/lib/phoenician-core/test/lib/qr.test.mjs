import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderQrSvg, renderRecordQrSvg, loadJsQR, decodeQrFromImageBytes } from '../../js/lib/qr.js';
import { shareHandshakeRecords } from '../../js/core/contact.js';
import { encodeQrText } from '../../js/lib/keyExchange.js';
import { pairContacts } from '../helpers/handshake.mjs';

const CELL_PIXELS = 2;
const MARGIN_PIXELS = 4;

function qrVersion(svg) {
  const [, width] = svg.match(/viewBox="0 0 (\d+) \d+"/);
  const modules = (Number(width) - 2 * MARGIN_PIXELS) / CELL_PIXELS;
  return (modules - 17) / 4;
}

test('v6 handshake records render as alphanumeric, level-L codes at version 30, under the version-40 limit', async () => {
  const [alice] = await pairContacts('Alice', 'Bob');
  const { offer, ciphertext } = await shareHandshakeRecords(alice);
  assert.equal(qrVersion(renderRecordQrSvg(encodeQrText(offer))), 30);
  assert.equal(qrVersion(renderRecordQrSvg(encodeQrText(ciphertext))), 30);
});

test('anything that is not base45 text is refused rather than rendered in a denser mode', () => {
  assert.throws(() => renderRecordQrSvg('{"phoenician":4}'), /base45/);
  assert.throws(() => renderRecordQrSvg('ph4:abc'), /base45/);
});

async function withBrowserGlobals(globals, run) {
  const saved = {};
  for (const name of Object.keys(globals)) saved[name] = globalThis[name];
  Object.assign(globalThis, globals);
  try {
    return await run();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete globalThis[name];
      else globalThis[name] = value;
    }
  }
}

function fakeCanvas(pixels) {
  return {
    createElement: () => ({
      getContext: () => ({
        drawImage() {},
        getImageData: () => pixels,
      }),
    }),
  };
}

test('renderQrSvg renders any text as a scalable SVG', () => {
  const svg = renderQrSvg('hello');
  assert.match(svg, /^<svg[^>]*viewBox="0 0 \d+ \d+"/);
  assert.match(svg, /<\/svg>$/);
});

test('loadJsQR returns an already-loaded scanner without injecting a script', async () => {
  const jsQR = () => null;
  await withBrowserGlobals({ window: { jsQR }, document: {} }, async () => {
    assert.equal(await loadJsQR(), jsQR);
  });
});

test('decodeQrFromImageBytes returns the text of the code found in the image', async () => {
  const pixels = { data: new Uint8ClampedArray(4), width: 1, height: 1 };
  const seen = [];
  const jsQR = (data, width, height) => {
    seen.push([data, width, height]);
    return { data: 'PH4:TEXT' };
  };
  await withBrowserGlobals({
    window: { jsQR },
    document: fakeCanvas(pixels),
    createImageBitmap: async () => ({ width: 1, height: 1 }),
  }, async () => {
    assert.equal(await decodeQrFromImageBytes(new Uint8Array([1, 2, 3])), 'PH4:TEXT');
  });
  assert.deepEqual(seen, [[pixels.data, 1, 1]]);
});

test('decodeQrFromImageBytes throws when the image holds no code, or a code with no text', async () => {
  const pixels = { data: new Uint8ClampedArray(4), width: 1, height: 1 };
  for (const found of [null, { data: '' }]) {
    await withBrowserGlobals({
      window: { jsQR: () => found },
      document: fakeCanvas(pixels),
      createImageBitmap: async () => ({ width: 1, height: 1 }),
    }, async () => {
      await assert.rejects(decodeQrFromImageBytes(new Uint8Array([1])), /No QR code found in that image/);
    });
  }
});
