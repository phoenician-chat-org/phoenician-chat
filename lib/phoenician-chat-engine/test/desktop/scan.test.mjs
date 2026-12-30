import test from 'node:test';
import assert from 'node:assert/strict';
import { applyScan, codeText, MAX_SCAN_LENGTH } from '../../desktop/renderer/scan.js';

const TOX_ID = 'A1'.repeat(38);

function recordingInput() {
  const touched = [];
  const target = { value: '', focus() { touched.push('focus()'); } };
  const input = new Proxy(target, {
    get(obj, key) {
      if (key !== 'focus') touched.push(`get ${String(key)}`);
      return obj[key];
    },
    set(obj, key, value) {
      touched.push(`set ${String(key)}`);
      obj[key] = value;
      return true;
    },
  });
  return { input, target, touched };
}

test('the renderer drops scans over 2600 characters (a device card), the same cap as ScanActivity', () => {
  assert.equal(MAX_SCAN_LENGTH, 2600);
  const { input, target, touched } = recordingInput();
  assert.equal(applyScan({ type: 'scan', text: 'A'.repeat(3000) }, input), false);
  assert.equal(target.value, '');
  assert.deepEqual(touched, []);
  assert.equal(applyScan({ type: 'scan', text: 'A'.repeat(2601) }, input), false);
  assert.deepEqual(touched, []);
});

test('a scanned Tox ID sets the input value and focuses it, nothing else', () => {
  const { input, target, touched } = recordingInput();
  assert.equal(applyScan({ type: 'scan', text: TOX_ID }, input), true);
  assert.equal(target.value, TOX_ID);
  assert.deepEqual(touched, ['set value', 'focus()']);
});

test('markup in a scan stays a plain input value', () => {
  const { input, target, touched } = recordingInput();
  const markup = '<img/src=x/onerror=alert(1)>';
  assert.equal(applyScan({ type: 'scan', text: markup }, input), true);
  assert.equal(target.value, markup);
  assert.deepEqual(touched, ['set value', 'focus()']);
});

test('a scan without text, with non-string text or without an open add form does nothing', () => {
  const { input, touched } = recordingInput();
  for (const event of [{ type: 'scan' }, { type: 'scan', text: '' }, { type: 'scan', text: 42 }, { type: 'scan', text: { length: 1 } }, null]) {
    assert.equal(applyScan(event, input), false);
  }
  assert.deepEqual(touched, []);
  assert.equal(applyScan({ type: 'scan', text: TOX_ID }, null), false);
});

const SIMPLEX_LINK = 'https://smp4.simplex.im/a#lrdvu2d8A1GumSmoKb2krQmtKhWXq-tyGpHuM7aMwsw';
const DEVICE_CARD = `PHD1:${'Ab0+/='.repeat(400)}`;

test('codeText accepts a Tox ID, a SimpleX link and a device card unchanged', () => {
  for (const text of [TOX_ID, SIMPLEX_LINK, DEVICE_CARD, 'A'.repeat(MAX_SCAN_LENGTH)]) assert.equal(codeText(text), text);
});

test('codeText refuses controls, bidi marks, spaces, non-ASCII, empty and over-long text, and non-strings', () => {
  const splice = (character) => `${SIMPLEX_LINK.slice(0, 10)}${character}${SIMPLEX_LINK.slice(10)}`;
  for (const character of ['\u0000', '\u001b', '\u007f', '\u0085', '\u202e', '\u2066', 'é', ' ', '\n']) {
    assert.equal(codeText(splice(character)), null);
  }
  for (const text of ['', 'A'.repeat(MAX_SCAN_LENGTH + 1), ` ${TOX_ID}`, 42, null, undefined, { length: 1 }]) assert.equal(codeText(text), null);
});

test('a scan codeText refuses leaves the input untouched', () => {
  const { input, target, touched } = recordingInput();
  for (const text of ['a\u0000b', 'a\u202eb', 'a b', 'a\u0085b']) assert.equal(applyScan({ type: 'scan', text }, input), false);
  assert.equal(target.value, '');
  assert.deepEqual(touched, []);
});
