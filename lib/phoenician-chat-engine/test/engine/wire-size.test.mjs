import test from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { MODES, pair, pubOf } from './helpers.mjs';

const STUDY_IMAGE_BYTES = 54_617;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const WIRE_TEXT = /^[A-Za-z0-9+/=]+$/;

function pngChunk(type, data) {
  const chunk = Buffer.alloc(12 + data.length);
  chunk.writeUInt32BE(data.length, 0);
  chunk.write(type, 4, 'latin1');
  data.copy(chunk, 8);
  return chunk;
}

function randomPng(totalBytes, w = 800, h = 600) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(w, 0);
  header.writeUInt32BE(h, 4);
  header[8] = 8;
  header[9] = 2;
  const fixed = PNG_SIGNATURE.length + 25 + 12 + 12;
  return new Uint8Array(Buffer.concat([
    PNG_SIGNATURE, pngChunk('IHDR', header), pngChunk('IDAT', randomBytes(totalBytes - fixed)), pngChunk('IEND', Buffer.alloc(0)),
  ]));
}

const NETWORKS = {
  'tox-like at 1,372 bytes': {
    make: () => MODES['tox-like'](),
    expect: {
      'hi': [1, 1], '20 characters': [1, 1], '1,000 characters': [2, 2], '54.6 KB image': [1, 1],
    },
  },
  'simplex-like at 12,000 bytes': {
    make: () => MODES['simplex-like'](),
    expect: {
      'hi': [1, 1], '20 characters': [1, 1], '1,000 characters': [1, 1], '54.6 KB image': [20, 20],
    },
  },
};

for (const [name, { make, expect }] of Object.entries(NETWORKS)) {
  test(`${name}: text bytes and text count per short text, 1,000 characters and a 54.6 KB image`, async (t) => {
    const net = make();
    const { maxTextBytes } = net.driver.capabilities;
    const {
      alice, bob, aId, run,
    } = await pair(t, net);
    const alicePub = pubOf(await alice.engine.myAddress());
    const measure = async (label, send) => {
      const before = net.wire.length;
      await send();
      await run();
      const texts = net.wire.slice(before).filter((w) => w.kind === 'text' && w.from === alicePub);
      const bytes = texts.reduce((sum, w) => sum + Buffer.byteLength(w.text), 0);
      t.diagnostic(`${name}, ${label}: ${texts.length} texts, ${bytes} bytes`);
      for (const w of texts) {
        assert.match(w.text, WIRE_TEXT);
        assert.ok(Buffer.byteLength(w.text) <= maxTextBytes);
      }
      const [least, most] = expect[label];
      assert.ok(texts.length >= least && texts.length <= most, `${label}: ${texts.length} texts`);
      return bytes;
    };

    assert.ok(await measure('hi', () => alice.engine.send(aId, 'hi')) <= 200);
    assert.ok(await measure('20 characters', () => alice.engine.send(aId, 'meet me at the dock.')) <= 200);
    const thousand = await measure('1,000 characters', () => alice.engine.send(aId, 'a'.repeat(1000)));
    assert.ok(thousand >= 1300 && thousand <= 1600, `1,000 characters: ${thousand} bytes`);
    await measure('54.6 KB image', () => alice.engine.sendImage(aId, randomPng(STUDY_IMAGE_BYTES)));
    assert.deepEqual(bob.events.message.map((m) => m.text.length), [2, 20, 1000]);
    assert.equal(bob.events.imageAnnounced.length, 1);
    assert.equal(bob.events.imageAnnounced[0].bytes, STUDY_IMAGE_BYTES);
  });
}
