import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDesktop } from '../../js/lib/environment.js';

function withWindow(value, run) {
  const had = Object.hasOwn(globalThis, 'window');
  const previous = globalThis.window;
  globalThis.window = value;
  try {
    return run();
  } finally {
    if (had) globalThis.window = previous;
    else delete globalThis.window;
  }
}

test('isDesktop is false when there is no window', () => {
  withWindow(undefined, () => {
    delete globalThis.window;
    assert.equal(isDesktop(), false);
  });
});

test('isDesktop is false for a window without phoenicianHost', () => {
  assert.equal(withWindow({}, isDesktop), false);
});

test('isDesktop is true once the desktop preload has exposed phoenicianHost', () => {
  assert.equal(withWindow({ phoenicianHost: {} }, isDesktop), true);
});

test('isDesktop is false when phoenicianHost is present but falsy', () => {
  assert.equal(withWindow({ phoenicianHost: null }, isDesktop), false);
});
