import test from 'node:test';
import assert from 'node:assert/strict';
import { createTranscriptStick, isAtBottom } from '../../desktop/renderer/stick.js';

function fakeTarget() {
  const listeners = new Map();
  return {
    addEventListener(type, fn, capture = false) {
      listeners.set(`${type}:${Boolean(capture)}`, [...(listeners.get(`${type}:${Boolean(capture)}`) ?? []), fn]);
    },
    removeEventListener(type, fn, capture = false) {
      const key = `${type}:${Boolean(capture)}`;
      listeners.set(key, (listeners.get(key) ?? []).filter((f) => f !== fn));
    },
    fire(type, { capture = false } = {}) {
      for (const fn of listeners.get(`${type}:${capture}`) ?? []) fn({ type });
    },
    count(type, capture = false) {
      return (listeners.get(`${type}:${capture}`) ?? []).length;
    },
  };
}

function fakeScroller({ content = 1000, viewport = 400, children = 3 } = {}) {
  const target = fakeTarget();
  let top = 0;
  const scroller = {
    ...target,
    scrollHeight: content,
    clientHeight: viewport,
    children: Array.from({ length: children }, (_, i) => ({ bubble: i })),
    get scrollTop() { return top; },
    set scrollTop(v) {
      const clamped = Math.max(0, Math.min(v, scroller.scrollHeight - scroller.clientHeight));
      if (clamped === top) return;
      top = clamped;
      target.fire('scroll');
    },
    userScrollsTo(v) { scroller.scrollTop = v; },
    bottomInView() { return isAtBottom(scroller); },
  };
  return scroller;
}

function fakeWindow({ visualViewport = true } = {}) {
  const win = fakeTarget();
  if (visualViewport) win.visualViewport = fakeTarget();
  return win;
}

function fakeObserverClass() {
  const made = [];
  class FakeResizeObserver {
    constructor(callback) {
      this.callback = callback;
      this.watched = [];
      this.disconnected = false;
      made.push(this);
    }
    observe(node) { this.watched.push(node); }
    disconnect() { this.disconnected = true; this.watched = []; }
    trigger() { if (!this.disconnected) this.callback([]); }
  }
  return { FakeResizeObserver, made };
}

test('a new conversation opens at the bottom', () => {
  const stick = createTranscriptStick({ win: fakeWindow() });
  const scroller = fakeScroller();
  stick.attach(scroller, 'bob');
  assert.equal(scroller.scrollTop, 600);
  assert.equal(stick.stuck(), true);
});

test('at the bottom, the keyboard shrinking the window keeps the newest message in view', () => {
  for (const event of ['window', 'visualViewport']) {
    const win = fakeWindow();
    const stick = createTranscriptStick({ win });
    const scroller = fakeScroller();
    stick.attach(scroller, 'bob');
    scroller.clientHeight = 150;
    assert.equal(scroller.bottomInView(), false);
    (event === 'window' ? win : win.visualViewport).fire('resize');
    assert.equal(scroller.bottomInView(), true, event);
    assert.equal(scroller.scrollTop, 850);
  }
});

test('scrolled up to read, a resize does not move the transcript', () => {
  const win = fakeWindow();
  const stick = createTranscriptStick({ win });
  const scroller = fakeScroller();
  stick.attach(scroller, 'bob');
  scroller.userScrollsTo(200);
  assert.equal(stick.stuck(), false);
  scroller.clientHeight = 150;
  win.fire('resize');
  win.visualViewport.fire('resize');
  assert.equal(scroller.scrollTop, 200);
});

test('focus on the composer scrolls to the bottom only when it was at the bottom', () => {
  const stick = createTranscriptStick({ win: fakeWindow() });
  const scroller = fakeScroller();
  const composer = fakeTarget();
  stick.attach(scroller, 'bob', composer);
  scroller.clientHeight = 150;
  composer.fire('focus');
  assert.equal(scroller.scrollTop, 850);
  scroller.userScrollsTo(100);
  scroller.clientHeight = 100;
  composer.fire('focus');
  assert.equal(scroller.scrollTop, 100);
});

test('content growing (an image bubble, its picture loading) keeps the bottom in view only when stuck', () => {
  const { FakeResizeObserver, made } = fakeObserverClass();
  const stick = createTranscriptStick({ win: fakeWindow(), ResizeObserver: FakeResizeObserver });
  const scroller = fakeScroller();
  stick.attach(scroller, 'bob');
  assert.equal(made.length, 1);
  assert.ok(made[0].watched.includes(scroller));
  for (const child of scroller.children) assert.ok(made[0].watched.includes(child));
  scroller.scrollHeight = 1300;
  made[0].trigger();
  assert.equal(scroller.scrollTop, 900);
  scroller.scrollHeight = 1500;
  scroller.fire('load', { capture: true });
  assert.equal(scroller.scrollTop, 1100);
  scroller.userScrollsTo(300);
  scroller.scrollHeight = 1800;
  made[0].trigger();
  scroller.fire('load', { capture: true });
  assert.equal(scroller.scrollTop, 300);
});

test('without ResizeObserver the window, focus and load triggers still work', () => {
  const win = fakeWindow({ visualViewport: false });
  const stick = createTranscriptStick({ win, ResizeObserver: undefined });
  const scroller = fakeScroller();
  stick.attach(scroller, 'bob');
  scroller.scrollHeight = 1200;
  scroller.fire('load', { capture: true });
  assert.equal(scroller.scrollTop, 800);
  scroller.clientHeight = 200;
  win.fire('resize');
  assert.equal(scroller.scrollTop, 1000);
});

test('a re-render of the same conversation keeps the remembered position; another conversation starts at the bottom', () => {
  const { FakeResizeObserver, made } = fakeObserverClass();
  const stick = createTranscriptStick({ win: fakeWindow(), ResizeObserver: FakeResizeObserver });
  const first = fakeScroller();
  const composer = fakeTarget();
  stick.attach(first, 'bob', composer);
  first.userScrollsTo(100);
  const rebuilt = fakeScroller();
  stick.attach(rebuilt, 'bob');
  assert.equal(rebuilt.scrollTop, 100);
  assert.equal(stick.stuck(), false);
  assert.equal(first.count('scroll'), 0);
  assert.equal(first.count('load', true), 0);
  assert.equal(composer.count('focus'), 0);
  assert.equal(made[0].disconnected, true);
  const other = fakeScroller();
  stick.attach(other, 'carol');
  assert.equal(other.scrollTop, 600);
  assert.equal(stick.stuck(), true);
});

test('with no transcript on screen the triggers do nothing, and the next one opens at the bottom', () => {
  const win = fakeWindow();
  const stick = createTranscriptStick({ win });
  const scroller = fakeScroller();
  stick.attach(scroller, 'bob');
  scroller.userScrollsTo(0);
  stick.attach(null, null);
  win.fire('resize');
  const back = fakeScroller();
  stick.attach(back, 'bob');
  assert.equal(back.scrollTop, 600);
});

test('isAtBottom allows a small slack', () => {
  assert.equal(isAtBottom({ scrollHeight: 1000, scrollTop: 570, clientHeight: 400 }), true);
  assert.equal(isAtBottom({ scrollHeight: 1000, scrollTop: 500, clientHeight: 400 }), false);
});
