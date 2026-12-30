import test from 'node:test';
import assert from 'node:assert/strict';
import { isBusy, showBusy, whileBusy } from '../../desktop/renderer/busy.js';

function fakeButton(text = 'Send request') {
  const classes = new Set();
  const attrs = new Map();
  return {
    disabled: false,
    textContent: text,
    classList: { add: (c) => classes.add(c), remove: (c) => classes.delete(c), contains: (c) => classes.has(c) },
    setAttribute: (k, v) => attrs.set(k, v),
    removeAttribute: (k) => attrs.delete(k),
    getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

const isMarked = (b) => b.disabled && b.getAttribute('aria-busy') === 'true' && b.classList.contains('btn--busy');
const isClear = (b) => !b.disabled && b.getAttribute('aria-busy') === null && !b.classList.contains('btn--busy');

test('the button is busy while the action runs and comes back after it resolves', async () => {
  const button = fakeButton();
  const done = deferred();
  const running = whileBusy(button, () => done.promise, { label: 'Sending…', key: 'add' });
  assert.ok(isMarked(button));
  assert.equal(button.textContent, 'Sending…');
  assert.equal(isBusy('add'), true);
  done.resolve('value');
  assert.equal(await running, 'value');
  assert.ok(isClear(button));
  assert.equal(button.textContent, 'Send request');
  assert.equal(isBusy('add'), false);
});

test('an action that throws gives the button back and rethrows', async () => {
  const button = fakeButton();
  await assert.rejects(whileBusy(button, async () => { throw new Error('nope'); }, { label: 'Sending…', key: 'k' }), /nope/);
  assert.ok(isClear(button));
  assert.equal(button.textContent, 'Send request');
  assert.equal(isBusy('k'), false);
});

test('a second tap while busy does not run the action again', async () => {
  const button = fakeButton();
  const done = deferred();
  let runs = 0;
  const first = whileBusy(button, () => { runs += 1; return done.promise; }, { key: 'twice' });
  assert.equal(await whileBusy(button, () => { runs += 1; }), undefined);
  assert.equal(await whileBusy(fakeButton(), () => { runs += 1; }, { key: 'twice' }), undefined);
  done.resolve();
  await first;
  assert.equal(runs, 1);
});

test('without a label the text is left alone, and without a button the key still guards', async () => {
  const button = fakeButton('Image');
  const done = deferred();
  const running = whileBusy(button, () => done.promise);
  assert.equal(button.textContent, 'Image');
  done.resolve();
  await running;
  assert.equal(button.textContent, 'Image');
  const gate = deferred();
  const keyed = whileBusy(null, () => gate.promise, { key: 'no-button' });
  assert.equal(isBusy('no-button'), true);
  gate.resolve();
  await keyed;
  assert.equal(isBusy('no-button'), false);
});

test('showBusy marks a rebuilt button only while its key is busy', async () => {
  const done = deferred();
  const running = whileBusy(fakeButton(), () => done.promise, { key: 'rebuilt' });
  const rebuilt = showBusy(fakeButton(), 'rebuilt', { label: 'Sending…' });
  assert.ok(isMarked(rebuilt));
  assert.equal(rebuilt.textContent, 'Sending…');
  done.resolve();
  await running;
  const fresh = showBusy(fakeButton(), 'rebuilt', { label: 'Sending…' });
  assert.ok(isClear(fresh));
  assert.equal(fresh.textContent, 'Send request');
  assert.equal(isBusy(undefined), false);
});

test('a button rebuilt while its key is busy comes back when the action ends', async () => {
  const done = deferred();
  const first = fakeButton('Image');
  const running = whileBusy(first, () => done.promise, { key: 'image:c1' });
  const rebuilt = showBusy(fakeButton('Image'), 'image:c1');
  assert.ok(isMarked(rebuilt));
  done.resolve();
  await running;
  assert.ok(isClear(first));
  assert.ok(isClear(rebuilt), 'the rebuilt button is usable again');
  assert.equal(rebuilt.textContent, 'Image');
});
