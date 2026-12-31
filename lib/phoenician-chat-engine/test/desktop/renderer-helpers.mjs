import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RENDERER_ASSETS } from '../../desktop/assets.js';
import { BRAND_MODULE_PATH, brandModuleSource, readBrandLicense, rendererBrand } from '../../desktop/rendererBrand.js';
import { TEXT_CLIPBOARD_CHANNEL, handleTextClipboard } from '../../desktop/textClipboard.js';
import { imageMaxBytes } from '../../src/engine/media.js';
import { MODES, entriesFor } from '../engine/helpers.mjs';
import { tempDir, acceptAnyPassphrase } from '../helpers.mjs';
import { png, withCapabilities, withConnection } from './helpers.mjs';
import { createDesktopHost } from '../fast-kdf.mjs';
import { imageExpiryWords } from '../../desktop/renderer/words.js';

const defaultPickedImage = () => png(2_000);

export const ENGINE_ROOT = fileURLToPath(new URL('../../', import.meta.url));
export const PRELOAD_SOURCE = await fs.readFile(path.join(ENGINE_ROOT, 'desktop/preload.cjs'), 'utf8');

const NO_LINKS = { invite: false, address: false };
const notice = (name) => `${name}
Copyright (C) 2026 Phoenician
It comes with ABSOLUTELY NO WARRANTY.`;

export const BUILDS = {
  'tox-like': {
    makeNet: MODES['tox-like'],
    capabilities: { presence: true, addById: true, ...NO_LINKS, reactions: true },
    requestView: 'publicKey',
    brand: {
      productName: 'Tox-like Phoenician', legalNotice: notice('Tox-like Phoenician'), glyphs: '𐤕', carrier: 'the fake network', bridgeName: 'toxPhoenician', words: { ownId: 'Fake ID', idPlaceholder: 'Their Fake ID', requests: 'Friend requests' },
    },
  },
  'simplex-like': {
    makeNet: MODES['simplex-like'],
    capabilities: {
      presence: false, addById: false, invite: true, address: true, reactions: false,
    },
    requestView: 'requestId',
    brand: {
      productName: 'Relay-like Phoenician', legalNotice: notice('Relay-like Phoenician'), glyphs: '𐤎', carrier: 'fake relays', bridgeName: 'simplexPhoenician', words: { connected: 'Connected to relays' },
    },
  },
};

export function buildsFor(...capabilities) {
  return entriesFor(BUILDS, capabilities);
}

export const CAPABILITY_LESS = {
  presence: false, history: false, retention: false, addById: false, invite: false, address: false, images: false, reactions: false,
};

export function withRequestView(driver, kind) {
  if (kind === 'requester') return driver;
  return withConnection(driver, (conn) => {
    const numbers = new Map();
    const refs = new Map();
    const emit = conn.emit.bind(conn);
    const normalize = conn.normalizeRequest.bind(conn);
    conn.emit = (name, event, ...rest) => {
      if (name !== 'request') return emit(name, event, ...rest);
      if (kind === 'publicKey') return emit(name, { ...event, view: { publicKey: event.request } }, ...rest);
      if (!numbers.has(event.request)) {
        numbers.set(event.request, numbers.size + 1);
        refs.set(numbers.get(event.request), event.request);
      }
      return emit(name, { ...event, view: { requestId: numbers.get(event.request) } }, ...rest);
    };
    conn.normalizeRequest = (input) => (Number.isSafeInteger(input) ? normalize(refs.get(input) ?? '') : normalize(input));
    return conn;
  });
}

export function buildDriver(net, build, capabilities = BUILDS[build].capabilities) {
  return withRequestView(withCapabilities(net.driver, capabilities), BUILDS[build].requestView);
}

const LAUNCHER_ORIGIN = 'app://test';

function launcherCopy(host, text) {
  return handleTextClipboard(`${LAUNCHER_ORIGIN}/index.html`, text, {
    origin: LAUNCHER_ORIGIN, clipboard: globalThis.navigator?.clipboard, unlocked: host.unlocked,
  });
}

export function preloadApi(host, listeners, bridgeName = 'phoenicianTest') {
  const exposed = [];
  const electron = {
    contextBridge: { exposeInMainWorld: (name, api) => exposed.push([name, api]) },
    ipcRenderer: {
      invoke: async (channel, arg) => (channel === TEXT_CLIPBOARD_CHANNEL ? launcherCopy(host, arg) : host.handlers[channel](arg)),
      on: (channel, listener) => { if (channel === 'app:event') listeners.push(listener); },
    },
  };
  vm.runInNewContext(PRELOAD_SOURCE, {
    require: (name) => {
      if (name !== 'electron') throw new Error(`the preload cannot require ${name}`);
      return electron;
    },
    process: { argv: [`--phoenician-bridge=${bridgeName}`] },
  });
  if (exposed.length !== 1 || exposed[0][0] !== bridgeName) throw new Error('the preload did not expose one bridge');
  return exposed[0][1];
}

export async function bridgedHost(t, net, driver, { bridgeName, ...options } = {}) {
  const listeners = [];
  const emit = (event) => listeners.forEach((l) => l({}, event));
  const host = createDesktopHost({
    dataDir: await tempDir(), drivers: [driver], send: emit, unlockFailureDelayMs: 0, scorePassphrase: acceptAnyPassphrase, ...options,
  });
  t.after(() => host.close());
  const api = preloadApi(host, listeners, bridgeName);
  return {
    host, api, driver, emit,
  };
}

export async function servedRenderer(brand, driver, extraAssets = {}) {
  const dir = await tempDir();
  for (const [urlPath, rel] of Object.entries({ ...RENDERER_ASSETS, ...extraAssets })) {
    const target = path.join(dir, urlPath);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.copyFile(path.join(ENGINE_ROOT, rel), target);
  }
  await fs.writeFile(path.join(dir, BRAND_MODULE_PATH), brandModuleSource(rendererBrand(brand, { imageMaxBytes: imageMaxBytes(driver), license: readBrandLicense(brand) })));
  return pathToFileURL(path.join(dir, 'app.js')).href;
}

const SELECTOR_PART_RE = /^([a-z]+)?((?:\.[\w-]+)*)(?:\[([\w-]+)(?:="([^"]*)")?\])?(:last-child)?$/;

function matcher(part) {
  const m = SELECTOR_PART_RE.exec(part);
  if (!m) throw new Error(`the fake DOM cannot match ${part}`);
  const [, tag, classes, attr, value, last] = m;
  const wanted = classes ? classes.split('.').filter(Boolean) : [];
  return (node) => node.nodeType === 1
    && (!tag || node.tagName === tag.toUpperCase())
    && wanted.every((c) => node.classList.contains(c))
    && (!attr || (node.hasAttribute(attr) && (value === undefined || node.getAttribute(attr) === value)))
    && (!last || node.parentNode?.children.filter((c) => c.nodeType === 1).at(-1) === node);
}

class FakeText {
  constructor(data) {
    this.nodeType = 3;
    this.data = data;
    this.parentNode = null;
  }

  get textContent() { return this.data; }
}

class FakeElement {
  constructor(tag, doc) {
    this.nodeType = 1;
    this.tagName = tag.toUpperCase();
    this.ownerDocument = doc;
    this.children = [];
    this.parentNode = null;
    this.attributes = new Map();
    this.listeners = new Map();
    this.className = '';
    this.value = '';
    this.selectionStart = null;
    this.selectionEnd = null;
    this.rect = {
      left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0,
    };
  }

  getBoundingClientRect() { return { ...this.rect }; }

  get classList() {
    const names = () => this.className.split(/\s+/).filter(Boolean);
    return {
      contains: (c) => names().includes(c),
      add: (c) => { if (!names().includes(c)) this.className = [...names(), c].join(' '); },
      remove: (c) => { this.className = names().filter((n) => n !== c).join(' '); },
    };
  }

  set innerHTML(_value) { throw new Error('the renderer wrote HTML'); }

  set outerHTML(_value) { throw new Error('the renderer wrote HTML'); }

  get firstChild() { return this.children[0] ?? null; }

  get textContent() { return this.children.map((c) => c.textContent).join(''); }

  set textContent(value) {
    this.children.forEach((c) => { c.parentNode = null; });
    this.children = [new FakeText(String(value))];
    this.children[0].parentNode = this;
  }

  appendChild(child) {
    child.parentNode?.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }

  append(...children) {
    for (const child of children) this.appendChild(typeof child === 'string' ? new FakeText(child) : child);
  }

  removeChild(child) {
    this.children = this.children.filter((c) => c !== child);
    child.parentNode = null;
    if (child.nodeType === 1 && child.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = null;
    return child;
  }

  remove() { this.parentNode?.removeChild(this); }

  replaceWith(node) {
    const parent = this.parentNode;
    if (!parent) return;
    node.parentNode?.removeChild(node);
    parent.children[parent.children.indexOf(this)] = node;
    node.parentNode = parent;
    this.parentNode = null;
    if (this.contains(this.ownerDocument.activeElement)) this.ownerDocument.activeElement = null;
  }

  getContext() {
    const canvas = this;
    return {
      fillRect() {},
      drawImage() {},
      createImageData: (width, height) => ({ width, height, data: new Uint8ClampedArray(width * height * 4) }),
      putImageData(image) { canvas.painted = image; },
    };
  }

  toBlob(done, type) { done(new Blob([new Uint8Array(64)], { type })); }

  setAttribute(name, value) { this.attributes.set(name, String(value)); }

  getAttribute(name) { return this.attributes.has(name) ? this.attributes.get(name) : null; }

  hasAttribute(name) { return this.attributes.has(name); }

  removeAttribute(name) { this.attributes.delete(name); }

  get checked() { return this.checkedState ?? this.hasAttribute('checked'); }

  set checked(on) { this.checkedState = Boolean(on); }

  get disabled() { return this.hasAttribute('disabled'); }

  set disabled(on) { if (on) this.setAttribute('disabled', ''); else this.removeAttribute('disabled'); }

  addEventListener(type, listener) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(listener);
  }

  removeEventListener(type, listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((l) => l !== listener));
  }

  dispatch(type, event = {}) {
    return Promise.all((this.listeners.get(type) ?? []).map((l) => l({
      target: this, preventDefault() {}, ...event,
    })));
  }

  click() { return this.disabled ? undefined : this.dispatch('click'); }

  get isConnected() {
    let node = this;
    while (node.parentNode) node = node.parentNode;
    return node === this.ownerDocument.body;
  }

  focus() { this.ownerDocument.activeElement = this; }

  setSelectionRange(start, end) {
    this.selectionStart = start;
    this.selectionEnd = end;
  }

  contains(node) {
    for (let up = node; up; up = up.parentNode) if (up === this) return true;
    return false;
  }

  * descendants() {
    for (const child of this.children) {
      if (child.nodeType !== 1) continue;
      yield child;
      yield* child.descendants();
    }
  }

  querySelectorAll(selector) {
    const parts = selector.trim().split(/\s+/).map(matcher);
    const last = parts.at(-1);
    const ancestorsMatch = (node, i) => {
      if (i < 0) return true;
      for (let up = node.parentNode; up && up !== this.parentNode; up = up.parentNode) if (parts[i](up) && ancestorsMatch(up, i - 1)) return true;
      return false;
    };
    return [...this.descendants()].filter((node) => last(node) && ancestorsMatch(node, parts.length - 2));
  }

  querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null; }
}

export function fakeDocument() {
  const doc = { activeElement: null, title: '' };
  doc.createElement = (tag) => new FakeElement(tag, doc);
  doc.createElementNS = (namespace, tag) => Object.assign(new FakeElement(tag, doc), { namespaceURI: namespace });
  doc.createTextNode = (data) => new FakeText(data);
  doc.body = doc.createElement('body');
  const root = doc.createElement('div');
  root.setAttribute('id', 'root');
  doc.body.appendChild(root);
  doc.getElementById = (id) => (id === 'root' ? root : null);
  const listeners = doc.createElement('document');
  doc.addEventListener = (type, listener) => listeners.addEventListener(type, listener);
  doc.removeEventListener = (type, listener) => listeners.removeEventListener(type, listener);
  doc.dispatch = (type, event) => listeners.dispatch(type, event);
  return { doc, root };
}

export function textNodes(node) {
  if (node.nodeType === 3) return [node.data];
  return node.children.flatMap(textNodes);
}

export function safetyRowsShown(node) {
  return node.querySelectorAll('.safety-row').map((row) => row.querySelectorAll('.safety-group').map((group) => group.textContent));
}

export function assertSafetyGrid(node, digits) {
  const groups = digits.split(' ');
  assert.deepEqual(safetyRowsShown(node), [groups.slice(0, 4), groups.slice(4, 8), groups.slice(8, 12)], 'three rows of four groups');
  assert.equal(node.getAttribute('aria-label'), digits);
  assert.equal(node.querySelector('.safety-glyphs'), null, 'no glyphs beside the digits');
  assert.doesNotMatch(node.textContent, /[\u{10900}-\u{1091F}]/u, 'no Phoenician glyphs in the safety number');
}

export function buttons(node) {
  return node.querySelectorAll('button').map((b) => b.textContent);
}

export function actions(node) {
  return node.querySelectorAll('[data-action]').map((b) => b.getAttribute('data-action'));
}

export function byAction(node, action, id) {
  return node.querySelectorAll(`[data-action="${action}"]`)
    .find((b) => id === undefined || b.getAttribute('data-id') === String(id)) ?? null;
}

export function controlsWithoutAction(node) {
  return ['button', 'input', 'select', 'textarea']
    .flatMap((tag) => node.querySelectorAll(tag))
    .filter((c) => !c.hasAttribute('data-action'));
}

const callsInFlight = new Set();

function counted(api) {
  return Object.fromEntries(Object.entries(api).map(([name, fn]) => [name, name === 'onEvent' ? fn : async (arg) => {
    const call = (async () => fn(arg))();
    callsInFlight.add(call);
    try {
      return await call;
    } finally {
      callsInFlight.delete(call);
    }
  }]));
}

const GLOBALS = ['window', 'document', 'navigator', 'history', 'setInterval'];

export async function runRenderer(t, {
  brand, driver, api, win = {}, clipboard = false, assets = {},
}) {
  const { doc, root } = fakeDocument();
  const intervals = [];
  const copied = [];
  const nav = clipboard ? { clipboard: { writeText: async (text) => { copied.push(text); } } } : {};
  const saved = GLOBALS.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const values = {
    window: { ...win, [brand.bridgeName]: counted(api), addEventListener() {} },
    document: doc,
    navigator: nav,
    history: { state: null, pushState() {}, back() {} },
    setInterval: (fn) => intervals.push(fn),
  };
  for (const [name, value] of Object.entries(values)) Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  t.after(() => {
    for (const [name, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  await import(await servedRenderer(brand, driver, assets));
  return {
    doc, root, intervals, copied,
  };
}

export async function settle(net, ...hosts) {
  for (let round = 0, quiet = 0; quiet < 3; round += 1) {
    if (round > 500) throw new Error('the renderer did not settle');
    quiet = callsInFlight.size === 0 ? quiet + 1 : 0;
    await Promise.allSettled([...callsInFlight]);
    await net.settle();
    await Promise.all(hosts.map((h) => h.host.idle()));
    for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => { setImmediate(resolve); });
    await new Promise((resolve) => { setTimeout(resolve, 15); });
  }
}

const IMAGE_CHOICE_LABELS = (() => {
  const all = ['off', '1h', '1d', '1w', 'forever'].map(imageExpiryWords);
  return { expiring: new Set(all.map((w) => w.expiring)), nonExpiring: new Set(all.map((w) => w.nonExpiring)) };
})();

export async function pickImage(root, doc, choice = 'expiring', bytes = null) {
  const picker = root.querySelector('.composer input');
  picker.files = [new Blob([bytes ?? defaultPickedImage()], { type: 'image/png' })];
  await picker.dispatch('change');
  let dialog = null;
  for (let tick = 0; tick < 200 && !dialog; tick += 1) {
    dialog = doc.body.querySelector('.modal');
    if (!dialog) await new Promise((resolve) => { setImmediate(resolve); });
  }
  if (!dialog) throw new Error('no image expiry choice was offered');
  const buttons = dialog.querySelectorAll('button');
  const wanted = choice === 'cancel'
    ? buttons.find((b) => b.textContent === 'Cancel')
    : buttons.find((b) => IMAGE_CHOICE_LABELS[choice].has(b.textContent));
  if (!wanted) throw new Error(`no ${choice} button`);
  await wanted.click();
  return dialog;
}

export function canvasEncoder(doc, encoded = []) {
  const createElement = doc.createElement;
  doc.createElement = (tag) => {
    const node = createElement(tag);
    if (tag === 'canvas') {
      node.toBlob = (done, type) => {
        encoded.push({ type, painted: node.painted ?? null });
        done(new Blob([png(2000)], { type }));
      };
    }
    return node;
  };
  return encoded;
}

export function revokedUrls(t) {
  const revoked = [];
  const revoke = URL.revokeObjectURL;
  URL.revokeObjectURL = (url) => {
    revoked.push(url);
    return revoke.call(URL, url);
  };
  t.after(() => { URL.revokeObjectURL = revoke; });
  return revoked;
}

export function downloadLinks(doc) {
  const clicked = [];
  const createElement = doc.createElement;
  doc.createElement = (tag) => {
    const node = createElement(tag);
    if (tag === 'a') node.click = async () => { clicked.push({ href: node.getAttribute('href'), download: node.getAttribute('download') }); };
    return node;
  };
  return clicked;
}

export function fakeWorkers(t) {
  const made = [];
  class FakeWorker {
    constructor(url, options) {
      this.url = String(url);
      this.options = options;
      this.posted = [];
      this.terminated = false;
      this.onmessage = null;
      this.onerror = null;
      made.push(this);
    }

    postMessage(data) { this.posted.push(data); }

    terminate() { this.terminated = true; }

    reply(data) { if (!this.terminated) this.onmessage?.({ data }); }
  }
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'Worker');
  Object.defineProperty(globalThis, 'Worker', { value: FakeWorker, configurable: true, writable: true });
  t.after(() => {
    if (saved) Object.defineProperty(globalThis, 'Worker', saved);
    else delete globalThis.Worker;
  });
  return made;
}

export function imageFile(name = 'code.png', type = 'image/png') {
  return new File([png(2_000)], name, { type });
}

export function pasteEvent(files = [], text = '') {
  let prevented = false;
  const event = {
    clipboardData: { files, getData: (kind) => (kind === 'text/plain' || kind === 'text' ? text : '') },
    preventDefault() { prevented = true; },
    get defaultPrevented() { return prevented; },
  };
  return event;
}

export function dropEvent(files = []) {
  let prevented = false;
  return {
    dataTransfer: { files, types: files.length ? ['Files'] : ['text/plain'] },
    preventDefault() { prevented = true; },
    get defaultPrevented() { return prevented; },
  };
}

export async function submitCreate(form, answer = 'duress-no') {
  const doc = form.ownerDocument;
  let done = false;
  const submitting = form.dispatch('submit').finally(() => { done = true; });
  while (!done) {
    const reply = doc.body.querySelector(`[data-action="${answer}"]`);
    if (reply) {
      reply.click();
      break;
    }
    await new Promise((resolve) => { setTimeout(resolve, 5); });
  }
  await submitting;
}
