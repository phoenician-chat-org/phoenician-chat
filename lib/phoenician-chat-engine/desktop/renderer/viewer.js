export const MAX_ZOOM = 4;
export const ZOOM_STEP = 1.25;
export const DOUBLE_TAP_ZOOM = 2;
export const SWIPE_DISMISS_PX = 120;
export const SWIPE_DISMISS_SPEED = 0.5;

const FIT_SLACK = 1e-9;

function finite(n, fallback = 0) {
  return Number.isFinite(n) ? n : fallback;
}

function length(n) {
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function sizeOf(size) {
  return { width: length(size?.width), height: length(size?.height) };
}

export function fitScale(image, box) {
  const i = sizeOf(image);
  const b = sizeOf(box);
  if (!i.width || !i.height) return 1;
  return Math.min(1, b.width / i.width, b.height / i.height);
}

function minScale(image, box) {
  return Math.max(fitScale(image, box), FIT_SLACK);
}

function centred(boxLength, drawnLength) {
  return (boxLength - drawnLength) / 2;
}

function clampAxis(offset, boxLength, drawnLength) {
  if (drawnLength <= boxLength) return centred(boxLength, drawnLength);
  return Math.min(0, Math.max(boxLength - drawnLength, offset));
}

export function fitView(image, box) {
  const i = sizeOf(image);
  const b = sizeOf(box);
  const scale = fitScale(image, box);
  return { scale, x: centred(b.width, i.width * scale), y: centred(b.height, i.height * scale) };
}

export function clampView(view, image, box) {
  const i = sizeOf(image);
  const b = sizeOf(box);
  const low = minScale(image, box);
  const scale = Math.min(Math.max(finite(view?.scale, low), low), low * MAX_ZOOM);
  return {
    scale,
    x: clampAxis(finite(view?.x), b.width, i.width * scale),
    y: clampAxis(finite(view?.y), b.height, i.height * scale),
  };
}

export function zoomAt(view, factor, point, image, box) {
  const start = clampView(view, image, box);
  const target = clampView({ ...start, scale: start.scale * finite(factor, 1) }, image, box).scale;
  const ratio = target / start.scale;
  const px = finite(point?.x);
  const py = finite(point?.y);
  return clampView({ scale: target, x: px - (px - start.x) * ratio, y: py - (py - start.y) * ratio }, image, box);
}

export function panBy(view, dx, dy, image, box) {
  const start = clampView(view, image, box);
  return clampView({ ...start, x: start.x + finite(dx), y: start.y + finite(dy) }, image, box);
}

function distance(a, b) {
  return Math.hypot(finite(b?.x) - finite(a?.x), finite(b?.y) - finite(a?.y));
}

function midpoint(a, b) {
  return { x: (finite(a?.x) + finite(b?.x)) / 2, y: (finite(a?.y) + finite(b?.y)) / 2 };
}

export function pinch(startView, startA, startB, a, b, image, box) {
  const startDistance = distance(startA, startB);
  const factor = startDistance > 0 ? distance(a, b) / startDistance : 1;
  const from = midpoint(startA, startB);
  const to = midpoint(a, b);
  const start = clampView(startView, image, box);
  const scale = clampView({ ...start, scale: start.scale * factor }, image, box).scale;
  const ratio = scale / start.scale;
  return clampView({ scale, x: to.x - (from.x - start.x) * ratio, y: to.y - (from.y - start.y) * ratio }, image, box);
}

export function isAtFit(view, image, box) {
  return clampView(view, image, box).scale <= minScale(image, box) * (1 + FIT_SLACK);
}

export function toggleZoom(view, point, image, box) {
  if (!isAtFit(view, image, box)) return fitView(image, box);
  const start = clampView(view, image, box);
  return zoomAt(start, (minScale(image, box) * DOUBLE_TAP_ZOOM) / start.scale, point, image, box);
}

export function isDismissSwipe({ dx, dy, ms } = {}, atFit) {
  if (!atFit) return false;
  const down = finite(dy);
  if (!(down > 0) || !(Math.abs(finite(dx)) < down)) return false;
  if (down >= SWIPE_DISMISS_PX) return true;
  const time = finite(ms);
  return time > 0 && down / time >= SWIPE_DISMISS_SPEED;
}
