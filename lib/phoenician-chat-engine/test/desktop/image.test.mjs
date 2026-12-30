import test from 'node:test';
import assert from 'node:assert/strict';
import {
  IMAGE_LIMITS, imageLimits, FIRST_QUALITIES, SCALED_QUALITIES, MIN_SIDE, PICKER_ACCEPT,
  canShowPicker, readImageHeader, qualityLadder, prepareImage, displayImage,
  imageState, imageLabel, canTap, shouldShowImage, createImageCache, imageKey, formatSize, savedImageName, isStalled, STALL_MS,
  canExport, canAllowExport, canAskExport, canKeepInVault,
} from '../../desktop/renderer/image.js';
import { hostCapabilities } from '../../desktop/host.js';
import { imageMaxBytes } from '../../src/engine/media.js';
import { toxLikeDriver, simplexLikeDriver } from '../helpers.mjs';
import { png } from './helpers.mjs';

const CAPABILITIES = hostCapabilities(toxLikeDriver());
const SIMPLEX_IMAGE_LIMITS = imageLimits(imageMaxBytes(simplexLikeDriver()));

function jpeg({ w = 640, h = 480, filler = 100 } = {}) {
  const app0 = [0xff, 0xe0, 0x00, 0x10, ...new Array(14).fill(0)];
  const sof = [0xff, 0xc0, 0x00, 0x11, 0x08, h >> 8, h & 0xff, w >> 8, w & 0xff, 0x03, ...new Array(9).fill(0)];
  return new Uint8Array([0xff, 0xd8, ...app0, ...sof, 0xff, 0xda, 0x00, 0x02, ...new Array(filler).fill(1), 0xff, 0xd9]);
}

const fileOf = (bytes) => ({ size: bytes.length, arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.length) });

function fakeCodec({ sizeOf = () => 1000, width = 4000, height = 3000 } = {}) {
  const calls = { decode: [], encode: [], reencode: 0, closed: 0 };
  return {
    calls,
    codec: {
      decode: async (bytes, mime) => {
        calls.decode.push({ bytes, mime });
        return { width, height, close: () => { calls.closed += 1; } };
      },
      encode: async (_image, step) => {
        calls.encode.push(step);
        return new Uint8Array(sizeOf(step));
      },
      reencode: async () => {
        calls.reencode += 1;
        return { reencoded: true };
      },
    },
  };
}

test('the picker shows only when the host says images are on', () => {
  assert.equal(canShowPicker(CAPABILITIES), true);
  assert.equal(canShowPicker({ ...CAPABILITIES, images: false }), false);
  assert.equal(canShowPicker({}), false);
  assert.equal(canShowPicker(undefined), false);
  assert.equal(canShowPicker({ images: 'yes' }), false);
  assert.equal(PICKER_ACCEPT, 'image/jpeg,image/png');
});

test('the header check reads PNG and JPEG and refuses everything else', () => {
  assert.deepEqual(readImageHeader(png(200, { w: 800, h: 600 })), { mime: 'image/png', width: 800, height: 600 });
  assert.deepEqual(readImageHeader(jpeg({ w: 1024, h: 768 })), { mime: 'image/jpeg', width: 1024, height: 768 });
  const refused = [
    new TextEncoder().encode('GIF89a......'),
    new TextEncoder().encode('RIFF....WEBPVP8 '),
    new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"></svg>'),
    new Uint8Array([0xff, 0xd8, 0xff, 0xda, 0x00, 0x02]),
    png(200).subarray(0, 20),
    png(200, { w: 0, h: 10 }),
    new Uint8Array(0),
  ];
  for (const bytes of refused) assert.throws(() => readImageHeader(bytes), { name: 'ImageError', code: 'FORMAT' });
  assert.throws(() => readImageHeader('not bytes'), { code: 'FORMAT' });
});

test('the quality ladder has five qualities, then 0.8 smaller from 0.75, down to 160 px', () => {
  const steps = [...qualityLadder(4000, 3000)];
  assert.deepEqual(steps.slice(0, 5).map((s) => s.quality), FIRST_QUALITIES);
  assert.deepEqual(steps.slice(5, 9).map((s) => s.quality), SCALED_QUALITIES);
  for (const step of steps) {
    assert.ok(step.width <= SIMPLEX_IMAGE_LIMITS.maxSide && step.height <= SIMPLEX_IMAGE_LIMITS.maxSide);
    assert.ok(step.width * step.height <= SIMPLEX_IMAGE_LIMITS.maxPixels);
    assert.ok(step.quality >= 0.4);
    assert.ok(Math.max(step.width, step.height) >= MIN_SIDE);
  }
  assert.deepEqual(steps[0], { width: 1600, height: 1200, quality: 0.85 });
  assert.deepEqual(steps[5], { width: 1280, height: 960, quality: 0.75 });
  const last = steps.at(-1);
  assert.ok(Math.max(last.width, last.height) * 0.8 < MIN_SIDE);
  assert.deepEqual([...qualityLadder(100, 50)].map((s) => [s.width, s.height]), new Array(5).fill([100, 50]));
});

test('prepareImage checks the header before decoding and returns the first rung that fits', async () => {
  const { codec, calls } = fakeCodec({ sizeOf: (s) => (s.quality > 0.6 ? 70_000 : 60_000) });
  const prepared = await prepareImage(fileOf(jpeg()), SIMPLEX_IMAGE_LIMITS, codec);
  assert.equal(prepared.mime, 'image/jpeg');
  assert.equal(prepared.bytes.length, 60_000);
  assert.equal(prepared.quality, 0.55);
  assert.deepEqual(calls.encode.map((s) => s.quality), [0.85, 0.75, 0.65, 0.55]);
  assert.equal(calls.decode[0].mime, 'image/jpeg');
  assert.equal(calls.closed, 1);

  const gif = fakeCodec();
  await assert.rejects(prepareImage(fileOf(new TextEncoder().encode('GIF89a......')), SIMPLEX_IMAGE_LIMITS, gif.codec), { code: 'FORMAT' });
  assert.equal(gif.calls.decode.length, 0, 'a file that fails the header check is never decoded');
});

test('prepareImage refuses an image that never fits, and inputs too large to open', async () => {
  const { codec, calls } = fakeCodec({ sizeOf: () => SIMPLEX_IMAGE_LIMITS.maxBytes + 1 });
  await assert.rejects(prepareImage(fileOf(png(500)), SIMPLEX_IMAGE_LIMITS, codec), { code: 'TOO_LARGE', message: 'Image too large for this contact.' });
  assert.equal(calls.encode.length, [...qualityLadder(4000, 3000)].length);
  assert.equal(calls.closed, 1);

  const huge = fakeCodec();
  await assert.rejects(prepareImage({ size: SIMPLEX_IMAGE_LIMITS.maxInputBytes + 1, arrayBuffer: async () => new ArrayBuffer(0) }, SIMPLEX_IMAGE_LIMITS, huge.codec), { code: 'TOO_LARGE_INPUT' });
  await assert.rejects(prepareImage(fileOf(png(500, { w: 10_000, h: 10_000 })), SIMPLEX_IMAGE_LIMITS, huge.codec), { code: 'TOO_LARGE_INPUT' });
  await assert.rejects(prepareImage(null, SIMPLEX_IMAGE_LIMITS, huge.codec), { code: 'FORMAT' });
  assert.equal(huge.calls.decode.length, 0);
});

test('displayImage shows only the re-encoded copy, after the header check', async () => {
  const { codec, calls } = fakeCodec({ width: 800, height: 600 });
  const bytes = png(2000, { w: 800, h: 600 });
  assert.deepEqual(await displayImage({ mime: 'image/png', bytes }, SIMPLEX_IMAGE_LIMITS, codec), { reencoded: true });
  assert.equal(calls.reencode, 1);
  assert.equal(calls.closed, 1);

  const refused = fakeCodec();
  await assert.rejects(displayImage({ mime: 'image/jpeg', bytes }, SIMPLEX_IMAGE_LIMITS, refused.codec), { code: 'FORMAT' });
  await assert.rejects(displayImage({ mime: 'image/png', bytes: png(2000, { w: 1700, h: 10 }) }, SIMPLEX_IMAGE_LIMITS, refused.codec), { code: 'FORMAT' });
  await assert.rejects(displayImage({ mime: 'image/png', bytes: 'text' }, SIMPLEX_IMAGE_LIMITS, refused.codec), { code: 'TOO_LARGE' });
  assert.equal(refused.calls.decode.length, 0);
});

test('an announced image stays a placeholder until a tap, data and a shown blob: URL', () => {
  let entry = imageState(undefined, {
    type: 'announced', contactId: 'c1', id: 'x', bytes: 40_960,
  });
  assert.equal(entry.state, 'announced');
  assert.equal(shouldShowImage(entry), false);
  assert.equal(imageLabel(entry), 'Image, 40 KB. Tap to load.');
  assert.equal(imageState(entry, { type: 'data' }).state, 'announced', 'data without a tap is ignored');
  assert.equal(imageState(entry, { type: 'shown', url: 'blob:x' }).state, 'announced');

  entry = imageState(entry, { type: 'tap' });
  assert.equal(entry.state, 'loading');
  assert.equal(canTap(entry), false);
  entry = imageState(entry, { type: 'progress', received: 50, total: 200 });
  assert.equal(imageLabel(entry), 'Image, 40 KB. Loading 25%');
  entry = imageState(entry, { type: 'data' });
  assert.equal(shouldShowImage(entry), false);
  entry = imageState(entry, { type: 'shown', url: 'blob:app://phoenician/1' });
  assert.equal(shouldShowImage(entry), true);

  const notBlob = imageState(imageState(imageState(imageState(undefined, { type: 'announced', id: 'y', bytes: 1 }), { type: 'tap' }), { type: 'data' }), { type: 'shown', url: 'https://evil.example/x.png' });
  assert.equal(shouldShowImage(notBlob), false, 'only a blob: URL is ever shown');
});

test('failures: an interrupted transfer can be tapped again, the rest cannot', () => {
  const loading = imageState(imageState(undefined, { type: 'announced', id: 'x', bytes: 2048 }), { type: 'tap' });
  const interrupted = imageState(loading, { type: 'failed', reason: 'interrupted' });
  assert.equal(canTap(interrupted), true);
  assert.equal(imageLabel(interrupted), 'Image, 2 KB. The transfer stopped. Tap to try again.');
  for (const reason of ['dropped', 'not-available', 'mismatch', 'invalid', 'decode', 'timeout']) {
    assert.equal(canTap(imageState(loading, { type: 'failed', reason })), false, reason);
  }
  assert.equal(imageLabel(imageState(loading, { type: 'failed', reason: '<b>peer</b>' })), 'Image, 2 KB. It could not be opened.');
  const again = imageState(undefined, { type: 'announced', id: 'x', bytes: 9 });
  assert.equal(imageState(again, { type: 'announced', id: 'x', bytes: 99999 }), again, 'a repeated announcement changes nothing');
});

test('the image cache revokes every URL on clear (lock) and evicts the oldest past its cap', () => {
  const revoked = [];
  let n = 0;
  const cache = createImageCache({ createUrl: () => `blob:app://phoenician/${n += 1}`, revokeUrl: (url) => revoked.push(url), max: 2 });
  assert.deepEqual(cache.put(imageKey('c', 'a'), {}), { url: 'blob:app://phoenician/1', evicted: [] });
  cache.put(imageKey('c', 'b'), {});
  assert.deepEqual(cache.put(imageKey('c', 'c'), {}).evicted, [imageKey('c', 'a')]);
  assert.deepEqual(revoked, ['blob:app://phoenician/1']);
  cache.clear();
  assert.equal(cache.size, 0);
  assert.deepEqual(revoked.sort(), ['blob:app://phoenician/1', 'blob:app://phoenician/2', 'blob:app://phoenician/3']);
});

test('the image cache hands back the stored blob, and drop revokes once and forgets it', () => {
  const revoked = [];
  let n = 0;
  const cache = createImageCache({ createUrl: () => `blob:app://phoenician/${n += 1}`, revokeUrl: (url) => revoked.push(url) });
  const picture = new Blob([new Uint8Array(4)], { type: 'image/png' });
  cache.put(imageKey('c', 'a'), picture);
  cache.put(imageKey('c', 'b'), new Blob([]));
  assert.equal(cache.blob(imageKey('c', 'a')), picture);
  assert.equal(cache.blob(imageKey('c', 'z')), undefined);
  cache.drop(imageKey('c', 'a'));
  cache.drop(imageKey('c', 'a'));
  assert.deepEqual(revoked, ['blob:app://phoenician/1']);
  assert.equal(cache.size, 1);
  assert.equal(cache.blob(imageKey('c', 'a')), undefined);
});

test('a saved image is named by its time and type alone, and only JPEG and PNG are named', () => {
  const at = new Date(2026, 10, 23, 9, 5, 7).getTime();
  assert.equal(savedImageName('image/png', at), 'phoenician-20261123-090507.png');
  assert.equal(savedImageName('image/jpeg', at), 'phoenician-20261123-090507.jpg');
  assert.equal(savedImageName('image/gif', at), null);
});

test('sizes read as people say them', () => {
  assert.equal(formatSize(512), '512 B');
  assert.equal(formatSize(40 * 1024), '40 KB');
  assert.equal(formatSize(262_144), '256 KB');
});

test('the limits are the shared ones with the build driver cap, so a sent image always fits', () => {
  assert.equal(imageLimits(imageMaxBytes(toxLikeDriver())).maxBytes, 262_144);
  assert.equal(SIMPLEX_IMAGE_LIMITS.maxBytes, 65_536);
  for (const limits of [imageLimits(imageMaxBytes(toxLikeDriver())), SIMPLEX_IMAGE_LIMITS]) {
    assert.deepEqual({ ...limits, maxBytes: IMAGE_LIMITS.maxBytes }, IMAGE_LIMITS);
    assert.ok(Object.isFrozen(limits));
  }
  assert.equal(imageLimits(10_000_000).maxBytes, IMAGE_LIMITS.maxBytes, 'never above the shared cap');
  for (const missing of [null, undefined, 0, -1, 1.5, '65536']) assert.equal(imageLimits(missing).maxBytes, 0, String(missing));
});

test('a timed-out image says the rest never arrived and cannot be tapped again', () => {
  const loading = imageState(imageState(undefined, { type: 'announced', id: 'x', bytes: 2048 }), { type: 'tap' });
  const timedOut = imageState(loading, { type: 'failed', reason: 'timeout' });
  assert.equal(canTap(timedOut), false);
  assert.equal(imageLabel(timedOut), 'Image, 2 KB. The rest of it never arrived.');
});

const T0 = 1_000_000;

test('a sent SimpleX image shows at once, counts up while sending, then is ready', () => {
  let entry = imageState(undefined, {
    type: 'sending', contactId: 'c', id: 'i', bytes: 61_440, url: 'blob:mine', total: 32, at: T0,
  });
  assert.equal(entry.state, 'sending');
  assert.equal(entry.outgoing, true);
  assert.equal(shouldShowImage(entry), true);
  assert.equal(canTap(entry), false);
  assert.equal(imageLabel(entry, T0), 'Sending 0%');
  entry = imageState(entry, { type: 'sent-progress', sent: 8, total: 32, at: T0 + 1000 });
  assert.equal(imageLabel(entry, T0 + 1000), 'Sending 25%');
  entry = imageState(entry, { type: 'sent-progress', sent: 32, total: 32, at: T0 + 2000 });
  assert.equal(entry.state, 'ready');
  assert.equal(shouldShowImage(entry), true);
  assert.equal(imageState(entry, { type: 'sent-progress', sent: 1, total: 32 }), entry, 'progress after ready changes nothing');
  assert.equal(imageState(undefined, { type: 'sent-progress', sent: 1, total: 32 }), undefined, 'unknown image stays unknown');
});

test('a send the engine dropped says Not sent', () => {
  const entry = imageState(imageState(undefined, {
    type: 'sending', contactId: 'c', id: 'i', bytes: 2048, url: 'blob:mine', total: 1, at: T0,
  }), { type: 'failed', reason: 'dropped' });
  assert.equal(imageLabel(entry), 'Image, 2 KB. Not sent.');
  assert.equal(shouldShowImage(entry), false);
});

test('pieces arriving before the tap show on the placeholder, and the tap keeps the count', () => {
  let entry = imageState(undefined, {
    type: 'announced', contactId: 'c', id: 'i', bytes: 61_440,
  });
  entry = imageState(entry, { type: 'progress', received: 12, total: 32, at: T0 });
  assert.equal(entry.state, 'announced');
  assert.equal(imageLabel(entry, T0), 'Image, 60 KB. Arriving 37%. Tap to load.');
  entry = imageState(entry, { type: 'tap', at: T0 + 10 });
  assert.equal(entry.state, 'loading');
  assert.equal(imageLabel(entry, T0 + 10), 'Image, 60 KB. Loading 37%');
  entry = imageState(entry, { type: 'progress', received: 32, total: 32, at: T0 + 20 });
  assert.equal(imageLabel(entry, T0 + 20), 'Image, 60 KB. Loading 100%');
  const complete = imageState(imageState(undefined, {
    type: 'announced', contactId: 'c', id: 'j', bytes: 2048,
  }), { type: 'progress', received: 1, total: 1, at: T0 });
  assert.equal(imageLabel(complete, T0), 'Image, 2 KB. Tap to load.');
});

test('no progress for a minute while loading or sending reads as stalled, and the image keeps waiting', () => {
  const loading = imageState(imageState(imageState(undefined, {
    type: 'announced', contactId: 'c', id: 'i', bytes: 61_440,
  }), { type: 'progress', received: 12, total: 32, at: T0 }), { type: 'tap', at: T0 });
  assert.equal(isStalled(loading, T0 + STALL_MS - 1), false);
  assert.equal(imageLabel(loading, T0 + STALL_MS - 1), 'Image, 60 KB. Loading 37%');
  assert.equal(isStalled(loading, T0 + STALL_MS), true);
  assert.equal(imageLabel(loading, T0 + STALL_MS), 'Image, 60 KB. Stalled at 37%.');
  assert.equal(loading.state, 'loading');
  const sending = imageState(undefined, {
    type: 'sending', contactId: 'c', id: 'k', bytes: 61_440, url: 'blob:mine', total: 32, at: T0,
  });
  assert.equal(imageLabel(sending, T0 + STALL_MS), 'Image, 60 KB. Stalled at 0%.');
  const announced = imageState(imageState(undefined, {
    type: 'announced', contactId: 'c', id: 'l', bytes: 2048,
  }), { type: 'progress', received: 1, total: 4, at: T0 });
  assert.equal(isStalled(announced, T0 + 10 * STALL_MS), false, 'nothing is stalled before the tap');
  assert.equal(STALL_MS, 60_000);
});

for (const [build, makeDriver] of Object.entries({ 'tox-like': toxLikeDriver, 'simplex-like': simplexLikeDriver })) {
  test(`${build}: prepareImage returns the first rung under the build driver's cap and displayImage refuses more`, async () => {
    const limits = imageLimits(imageMaxBytes(makeDriver()));
    const { codec } = fakeCodec({ sizeOf: (s) => (s.quality > 0.6 ? limits.maxBytes + 1 : limits.maxBytes) });
    const prepared = await prepareImage(fileOf(jpeg()), limits, codec);
    assert.equal(prepared.bytes.length, limits.maxBytes);
    assert.equal(prepared.quality, 0.55);
    await assert.rejects(displayImage({ mime: 'image/png', bytes: new Uint8Array(limits.maxBytes + 1) }, limits, fakeCodec().codec), { code: 'TOO_LARGE' });
  });
}

test('canExport and canAllowExport: only a non-expiring image that is still there, own or allowed for export, own for allowing', () => {
  const shown = imageState(undefined, {
    type: 'sent', contactId: 'c', id: 'i', bytes: 10, url: 'blob:x',
  });
  const failed = imageState(imageState(undefined, { type: 'announced', contactId: 'c', id: 'i', bytes: 10 }), { type: 'failed', reason: 'not-available' });
  const rows = [
    [{ expiring: false, own: true }, shown, true, true],
    [{ expiring: false, own: true, exportable: true }, shown, true, true],
    [{ expiring: false, exportable: true }, shown, true, false],
    [{ expiring: false }, shown, false, false],
    [{ expiring: false, own: false, exportable: false }, shown, false, false],
    [{ expiring: false, own: 1, exportable: 'yes' }, shown, false, false],
    [{ expiring: true, own: true, exportable: true }, shown, false, false],
    [{ own: true, exportable: true }, shown, false, false],
    [{ expiring: false, own: true, exportable: true }, failed, false, false],
    [{ expiring: false, own: true, exportable: true }, undefined, false, false],
    [{ expiring: false, own: true, historyId: 7 }, undefined, true, true],
    [{ expiring: false, exportable: true, historyId: 7 }, failed, false, false],
  ];
  for (const [line, entry, exports, allows] of rows) {
    assert.deepEqual([canExport(line, entry), canAllowExport(line, entry)], [exports, allows], JSON.stringify([line, entry?.state]));
    if (exports) assert.equal(canKeepInVault(line, entry), true, 'whatever can be exported can be kept');
  }
});

test('canAskExport: only a received non-expiring image that is still there and has no permission yet', () => {
  const shown = imageState(undefined, {
    type: 'sent', contactId: 'c', id: 'i', bytes: 10, url: 'blob:x',
  });
  const rows = [
    [{ kind: 'in', expiring: false }, shown, true],
    [{ kind: 'in', expiring: false, own: false, exportable: false }, shown, true],
    [{ kind: 'in', expiring: false, exportable: true }, shown, false],
    [{ kind: 'out', expiring: false, own: true }, shown, false],
    [{ kind: 'out', expiring: false }, shown, false],
    [{ kind: 'in', expiring: true }, shown, false],
    [{ kind: 'in' }, shown, false],
    [{ kind: 'in', expiring: false }, undefined, false],
    [{ kind: 'in', expiring: false, historyId: 3 }, undefined, true],
  ];
  for (const [line, entry, asks] of rows) {
    assert.equal(canAskExport(line, entry), asks, JSON.stringify([line, entry?.state]));
    assert.equal(canAskExport(line, entry) && canExport(line, entry), false, 'never both');
  }
});
