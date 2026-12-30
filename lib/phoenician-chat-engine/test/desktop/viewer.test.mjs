import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DOUBLE_TAP_ZOOM, MAX_ZOOM, SWIPE_DISMISS_PX, SWIPE_DISMISS_SPEED, ZOOM_STEP,
  clampView, fitScale, fitView, isAtFit, isDismissSwipe, panBy, pinch, toggleZoom, zoomAt,
} from '../../desktop/renderer/viewer.js';

const BOX = { width: 400, height: 800 };
const PORTRAIT = { width: 1000, height: 3000 };
const LANDSCAPE = { width: 4000, height: 1000 };
const TINY = { width: 40, height: 20 };

const close = (actual, expected, message) => assert.ok(Math.abs(actual - expected) < 1e-6, `${message ?? ''} ${actual} != ${expected}`);
const closeView = (actual, expected) => {
  close(actual.scale, expected.scale, 'scale');
  close(actual.x, expected.x, 'x');
  close(actual.y, expected.y, 'y');
};
const imagePointUnder = (view, point) => ({ x: (point.x - view.x) / view.scale, y: (point.y - view.y) / view.scale });
const covers = (view, image, box) => {
  const right = view.x + image.width * view.scale;
  const bottom = view.y + image.height * view.scale;
  return view.x <= 1e-9 && view.y <= 1e-9 && right >= box.width - 1e-9 && bottom >= box.height - 1e-9;
};
const allFinite = (view) => [view.scale, view.x, view.y].every(Number.isFinite);

test('fit shows the whole picture and never enlarges it past one image pixel per CSS pixel', () => {
  close(fitScale(PORTRAIT, BOX), 800 / 3000);
  close(fitScale(LANDSCAPE, BOX), 400 / 4000);
  assert.equal(fitScale(TINY, BOX), 1);
  assert.equal(fitScale({ width: 400, height: 800 }, BOX), 1);
  for (const image of [PORTRAIT, LANDSCAPE, TINY]) {
    const view = fitView(image, BOX);
    assert.ok(view.scale <= 1);
    assert.ok(image.width * view.scale <= BOX.width + 1e-9);
    assert.ok(image.height * view.scale <= BOX.height + 1e-9);
    close(view.x * 2 + image.width * view.scale, BOX.width, 'centred across');
    close(view.y * 2 + image.height * view.scale, BOX.height, 'centred down');
    assert.equal(isAtFit(view, image, BOX), true);
  }
});

test('zoom never leaves fit to four times fit', () => {
  for (const image of [PORTRAIT, LANDSCAPE, TINY]) {
    const fit = fitScale(image, BOX);
    let view = fitView(image, BOX);
    for (let i = 0; i < 40; i += 1) {
      view = zoomAt(view, ZOOM_STEP, { x: 100, y: 300 }, image, BOX);
      assert.ok(view.scale <= fit * MAX_ZOOM + 1e-9);
    }
    close(view.scale, fit * MAX_ZOOM);
    for (let i = 0; i < 40; i += 1) {
      view = zoomAt(view, 1 / ZOOM_STEP, { x: 100, y: 300 }, image, BOX);
      assert.ok(view.scale >= fit - 1e-9);
    }
    closeView(view, fitView(image, BOX));
    close(clampView({ scale: 1000, x: 0, y: 0 }, image, BOX).scale, fit * MAX_ZOOM);
    close(clampView({ scale: 0, x: 0, y: 0 }, image, BOX).scale, fit);
  }
});

test('the point under a zoom stays under it while the picture still covers the box', () => {
  const start = zoomAt(fitView(PORTRAIT, BOX), 2, { x: 200, y: 400 }, PORTRAIT, BOX);
  const point = { x: 150, y: 420 };
  const before = imagePointUnder(start, point);
  const zoomed = zoomAt(start, ZOOM_STEP, point, PORTRAIT, BOX);
  assert.ok(zoomed.scale > start.scale);
  const after = imagePointUnder(zoomed, point);
  close(after.x, before.x);
  close(after.y, before.y);
});

test('a pan cannot uncover the box, and a picture smaller than the box stays centred', () => {
  const zoomed = zoomAt(fitView(LANDSCAPE, BOX), 4, { x: 200, y: 400 }, LANDSCAPE, BOX);
  for (const [dx, dy] of [[1e6, 0], [-1e6, 0], [0, 1e6], [0, -1e6], [1e6, 1e6], [-1e6, -1e6]]) {
    const view = panBy(zoomed, dx, dy, LANDSCAPE, BOX);
    assert.ok(view.x <= 0 && view.x + LANDSCAPE.width * view.scale >= BOX.width - 1e-9, 'across');
  }
  const tall = zoomAt(fitView(PORTRAIT, BOX), 4, { x: 200, y: 400 }, PORTRAIT, BOX);
  for (const [dx, dy] of [[1e6, 1e6], [-1e6, -1e6], [1e6, -1e6]]) assert.ok(covers(panBy(tall, dx, dy, PORTRAIT, BOX), PORTRAIT, BOX));
  const fit = fitView(TINY, BOX);
  closeView(panBy(fit, 90, -70, TINY, BOX), fit);
  const narrow = panBy(zoomed, 0, 1e6, LANDSCAPE, BOX);
  close(narrow.y * 2 + LANDSCAPE.height * narrow.scale, BOX.height, 'the short axis stays centred');
});

test('a pinch out then back in returns to fit', () => {
  const start = fitView(PORTRAIT, BOX);
  const a0 = { x: 180, y: 400 };
  const b0 = { x: 220, y: 400 };
  const out = pinch(start, a0, b0, { x: 100, y: 380 }, { x: 300, y: 380 }, PORTRAIT, BOX);
  close(out.scale, start.scale * 4);
  const back = pinch(out, { x: 100, y: 380 }, { x: 300, y: 380 }, a0, b0, PORTRAIT, BOX);
  closeView(back, start);
});

test('a pinch keeps the image point under the midpoint under the moved midpoint', () => {
  const start = zoomAt(fitView(PORTRAIT, BOX), 2, { x: 200, y: 400 }, PORTRAIT, BOX);
  const a0 = { x: 150, y: 400 };
  const b0 = { x: 250, y: 400 };
  const before = imagePointUnder(start, { x: 200, y: 400 });
  const view = pinch(start, a0, b0, { x: 140, y: 410 }, { x: 280, y: 410 }, PORTRAIT, BOX);
  const after = imagePointUnder(view, { x: 210, y: 410 });
  close(after.x, before.x);
  close(after.y, before.y);
});

test('toggleZoom goes to double fit and back to fit', () => {
  for (const image of [PORTRAIT, LANDSCAPE, TINY]) {
    const fit = fitView(image, BOX);
    const zoomed = toggleZoom(fit, { x: 120, y: 500 }, image, BOX);
    close(zoomed.scale, fit.scale * DOUBLE_TAP_ZOOM);
    assert.equal(isAtFit(zoomed, image, BOX), false);
    closeView(toggleZoom(zoomed, { x: 120, y: 500 }, image, BOX), fit);
  }
});

test('a swipe dismisses only at fit, only downwards, and only when long or fast', () => {
  assert.equal(isDismissSwipe({ dx: 0, dy: SWIPE_DISMISS_PX * 3, ms: 50 }, false), false, 'zoomed');
  assert.equal(isDismissSwipe({ dx: 300, dy: 200, ms: 100 }, true), false, 'sideways');
  assert.equal(isDismissSwipe({ dx: 0, dy: -300, ms: 100 }, true), false, 'upwards');
  assert.equal(isDismissSwipe({ dx: 0, dy: 40, ms: 400 }, true), false, 'slow and short');
  assert.equal(isDismissSwipe({ dx: 5, dy: 60, ms: 60 / SWIPE_DISMISS_SPEED }, true), true, 'fast');
  assert.equal(isDismissSwipe({ dx: 10, dy: SWIPE_DISMISS_PX, ms: 5000 }, true), true, 'long');
  assert.equal(isDismissSwipe({ dx: 0, dy: 40, ms: 0 }, true), false);
  assert.equal(isDismissSwipe({ dx: Number.NaN, dy: Number.NaN, ms: Number.NaN }, true), false);
  assert.equal(isDismissSwipe(undefined, true), false);
});

test('zero, missing and non-finite sizes and inputs still give a finite view', () => {
  const sizes = [{ width: 0, height: 0 }, { width: Number.NaN, height: Infinity }, { width: -5, height: 10 }, undefined, null, TINY, BOX];
  for (const image of sizes) {
    for (const box of sizes) {
      assert.ok(Number.isFinite(fitScale(image, box)));
      const fit = fitView(image, box);
      assert.ok(allFinite(fit));
      assert.ok(allFinite(clampView({ scale: Number.NaN, x: Infinity, y: -Infinity }, image, box)));
      const zoomed = zoomAt(fit, Number.NaN, { x: Number.NaN, y: 3 }, image, box);
      assert.ok(allFinite(zoomed));
      assert.ok(allFinite(zoomAt(fit, 4, { x: 10, y: 10 }, image, box)));
      assert.ok(allFinite(panBy(fit, Number.NaN, Infinity, image, box)));
      assert.ok(allFinite(pinch(fit, { x: 1, y: 1 }, { x: 1, y: 1 }, { x: 5, y: 5 }, { x: 9, y: 9 }, image, box)));
      const toggled = toggleZoom(fit, { x: 1, y: 1 }, image, box);
      assert.ok(allFinite(toggled));
      assert.ok(allFinite(toggleZoom(toggled, { x: 1, y: 1 }, image, box)));
    }
  }
});
