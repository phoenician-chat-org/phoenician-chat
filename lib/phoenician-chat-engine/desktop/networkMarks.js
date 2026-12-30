import { safeLine } from '../lib/phoenician-core/js/lib/text.js';
import {
  MARK_ATTRIBUTES, MARK_ELEMENTS, SVG_NS, isMarkValue,
} from './marks.js';
import { networkTerms } from '../src/text/networkTerms.js';

const MAX_MARK_CHARS = 64 * 1024;
const MAX_MARK_NODES = 512;
const MAX_MARK_DEPTH = 8;
const MAX_LABEL_CHARS = 40;
const IGNORED_ATTRIBUTES = ['xmlns', 'role'];
const PROLOGUE_RE = /^<\?xml[^<>]*\?>\s*/;
const TOKEN_RE = /<\/([a-z]+)\s*>|<([a-z]+)((?:\s+[A-Za-z][A-Za-z-]*="[^"<>&]*")*)\s*(\/?)>|([^<>&]+)/y;
const ATTRIBUTE_RE = /([A-Za-z][A-Za-z-]*)="([^"<>&]*)"/g;

function refuse(where, why) {
  throw new TypeError(`brand.${where} ${why}`);
}

function attributesOf(where, text) {
  const attrs = {};
  for (const [, name, value] of text.matchAll(ATTRIBUTE_RE)) {
    if (Object.hasOwn(attrs, name)) refuse(where, `repeats ${name}`);
    if (name === 'xmlns' && value !== SVG_NS) refuse(where, 'is not in the SVG namespace');
    if (IGNORED_ATTRIBUTES.includes(name)) continue;
    if (!MARK_ATTRIBUTES.includes(name)) refuse(where, `has an attribute the engine does not draw: ${name}`);
    if (!isMarkValue(value)) refuse(where, `has a value the engine does not draw in ${name}`);
    attrs[name] = value;
  }
  return attrs;
}

function parseSvg(where, source) {
  const text = source.trim().replace(PROLOGUE_RE, '');
  const top = { tag: null, children: [] };
  const stack = [top];
  let title = null;
  let nodes = 0;
  TOKEN_RE.lastIndex = 0;
  while (TOKEN_RE.lastIndex < text.length) {
    const at = TOKEN_RE.lastIndex;
    const m = TOKEN_RE.exec(text);
    if (!m || m.index !== at) refuse(where, 'is not an SVG the engine can draw');
    const [, closing, opening, attrText, selfClosing, chars] = m;
    const parent = stack.at(-1);
    if (chars !== undefined) {
      if (parent.tag === 'title') title = (title ?? '') + chars;
      else if (chars.trim()) refuse(where, 'has text outside its title');
    } else if (closing !== undefined) {
      if (closing !== parent.tag) refuse(where, `closes ${closing} out of order`);
      stack.pop();
    } else if (opening === 'title') {
      if (stack.length !== 2 || title !== null || selfClosing) refuse(where, 'has a misplaced title');
      title = '';
      stack.push({ tag: 'title', children: [] });
    } else {
      if (parent.tag === 'title') refuse(where, 'has markup in its title');
      if (!MARK_ELEMENTS.includes(opening)) refuse(where, `has an element the engine does not draw: ${opening}`);
      if ((stack.length === 1) !== (opening === 'svg')) refuse(where, 'is not one svg element');
      if (stack.length === 1 && top.children.length > 0) refuse(where, 'is not one svg element');
      nodes += 1;
      if (nodes > MAX_MARK_NODES || stack.length > MAX_MARK_DEPTH) refuse(where, 'is too large');
      const node = { tag: opening, attrs: attributesOf(where, attrText), children: [] };
      parent.children.push(node);
      if (!selfClosing) stack.push(node);
    }
  }
  if (stack.length !== 1 || top.children.length !== 1) refuse(where, 'is not one closed svg element');
  return { tree: top.children[0], title };
}

function labelText(where, text) {
  const label = safeLine(text).trim();
  if (label.length < 1 || [...label].length > MAX_LABEL_CHARS) refuse(where, `needs a label of 1 to ${MAX_LABEL_CHARS} characters`);
  return label;
}

export function networkMarkView(id, mark) {
  const where = `networkMarks.${id}`;
  if (mark === undefined) return { id, label: safeLine(String(id)), mark: null };
  if (typeof mark !== 'string' || mark.length < 1 || mark.length > MAX_MARK_CHARS) refuse(where, 'is an SVG or a short text');
  if (!mark.trim().startsWith('<')) return { id, label: labelText(where, mark), mark: null };
  const { tree, title } = parseSvg(where, mark);
  return { id, label: title === null || !title.trim() ? safeLine(String(id)) : labelText(where, title), mark: tree };
}

export function brandMarkTree(name, source) {
  if (typeof source !== 'string' || source.length < 1 || source.length > MAX_MARK_CHARS || !source.trim().startsWith('<')) refuse(name, 'is an SVG');
  return parseSvg(name, source).tree;
}

export function deliveryOf(driver) {
  return driver.capabilities.storeAndForward === true ? 'relays' : 'direct';
}

export function networkViews(brand) {
  const marks = brand.networkMarks === undefined ? {} : brand.networkMarks;
  if (marks === null || typeof marks !== 'object' || Array.isArray(marks)) throw new TypeError('brand.networkMarks is an object');
  const ids = Array.isArray(brand.drivers) ? brand.drivers.map((entry) => entry?.id) : [];
  for (const id of Object.keys(marks)) {
    if (!ids.includes(id)) throw new TypeError(`brand.networkMarks.${id} is not a brand driver`);
  }
  return ids.map((id) => {
    const view = networkMarkView(id, Object.hasOwn(marks, id) ? marks[id] : undefined);
    const terms = networkTerms(id, view.label);
    return terms ? { ...view, terms } : view;
  });
}
