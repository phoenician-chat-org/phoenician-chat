// Minimal jsdom environment shared by tests that need `document`,
// `localStorage`, `navigator`, or `location`. Node already provides a
// global `crypto` with `subtle` and `randomUUID`, which our modules rely
// on directly, so it is left untouched here.
import { JSDOM } from 'jsdom';

export function setupDom(html = '<!DOCTYPE html><div id="app"></div>') {
  const dom = new JSDOM(html, { url: 'http://localhost/', pretendToBeVisual: true });

  global.window = dom.window;
  global.document = dom.window.document;
  Object.defineProperty(global, 'navigator', { value: dom.window.navigator, configurable: true });
  global.localStorage = dom.window.localStorage;
  Object.defineProperty(global, 'location', { value: dom.window.location, configurable: true });
  global.HTMLElement = dom.window.HTMLElement;
  global.Event = dom.window.Event;
  global.requestAnimationFrame = dom.window.requestAnimationFrame || ((cb) => setTimeout(cb, 0));

  return dom;
}
