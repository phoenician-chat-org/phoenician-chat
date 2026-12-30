export const SVG_NS = 'http://www.w3.org/2000/svg';

export const MARK_ELEMENTS = Object.freeze(['svg', 'g', 'path', 'circle', 'ellipse', 'rect', 'line', 'polyline', 'polygon']);

export const MARK_ATTRIBUTES = Object.freeze([
  'viewBox', 'width', 'height', 'fill', 'fill-rule', 'clip-rule', 'fill-opacity', 'stroke', 'stroke-width', 'stroke-linecap',
  'stroke-linejoin', 'stroke-opacity', 'opacity', 'transform', 'd', 'cx', 'cy', 'r', 'rx', 'ry', 'x', 'y', 'x1', 'y1', 'x2', 'y2', 'points',
]);

const MARK_VALUE_RE = /^[A-Za-z0-9 .,#%()+-]{0,8192}$/;
const URL_REFERENCE_RE = /url\s*\(/i;
const MAX_MARK_DEPTH = 8;

export function isMarkValue(value) {
  return typeof value === 'string' && MARK_VALUE_RE.test(value) && !URL_REFERENCE_RE.test(value);
}

export function markNode(doc, tree, depth = 0) {
  if (depth > MAX_MARK_DEPTH || tree === null || typeof tree !== 'object' || !MARK_ELEMENTS.includes(tree.tag)) return null;
  if ((depth === 0) !== (tree.tag === 'svg')) return null;
  const node = doc.createElementNS(SVG_NS, tree.tag);
  for (const [name, value] of Object.entries(tree.attrs ?? {})) {
    if (MARK_ATTRIBUTES.includes(name) && isMarkValue(value)) node.setAttribute(name, value);
  }
  if (depth === 0) {
    node.setAttribute('aria-hidden', 'true');
    node.setAttribute('focusable', 'false');
  }
  for (const child of Array.isArray(tree.children) ? tree.children : []) {
    const built = markNode(doc, child, depth + 1);
    if (built) node.appendChild(built);
  }
  return node;
}
