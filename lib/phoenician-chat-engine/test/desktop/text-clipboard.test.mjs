import test from 'node:test';
import assert from 'node:assert/strict';
import { MAX_COPY_CHARS, handleTextClipboard } from '../../desktop/textClipboard.js';
import { MAX_MESSAGE_BYTES } from '../../lib/phoenician-core/js/lib/envelope.js';

const ORIGIN = 'app://phoenician';

function recording({ fails = false } = {}) {
  const writes = [];
  const clipboard = { writeText: async (text) => { if (fails) throw new Error('no clipboard'); writes.push(text); } };
  return { writes, options: { origin: ORIGIN, clipboard, unlocked: true } };
}

test('our own page copies the exact text', async () => {
  const { writes, options } = recording();
  for (const text of ['two\nlines ', 'm'.repeat(MAX_MESSAGE_BYTES), 'x'.repeat(MAX_COPY_CHARS)]) {
    assert.deepEqual(await handleTextClipboard(`${ORIGIN}/index.html`, text, options), { ok: true, value: true });
    assert.equal(writes.at(-1), text);
  }
});

test('another origin is refused and writes nothing', async () => {
  const { writes, options } = recording();
  for (const url of ['https://example.com/', 'app://phoenicianx/index.html', ORIGIN, 'file:///index.html', undefined, null, 7]) {
    assert.deepEqual(await handleTextClipboard(url, 'x', options), { ok: false, error: 'forbidden' });
  }
  assert.deepEqual(writes, []);
});

test('a locked app copies nothing', async () => {
  const { writes, options } = recording();
  assert.deepEqual(await handleTextClipboard(`${ORIGIN}/`, 'x', { ...options, unlocked: false }), { ok: false, error: 'locked' });
  assert.deepEqual(writes, []);
});

test('empty, over-long and non-text values write nothing', async () => {
  const { writes, options } = recording();
  for (const text of ['', 'x'.repeat(MAX_COPY_CHARS + 1), undefined, null, 5, { text: 'x' }, ['x']]) {
    assert.deepEqual(await handleTextClipboard(`${ORIGIN}/`, text, options), { ok: true, value: false });
  }
  assert.deepEqual(writes, []);
});

test('a clipboard write that fails answers false', async () => {
  const { options } = recording({ fails: true });
  assert.deepEqual(await handleTextClipboard(`${ORIGIN}/`, 'x', options), { ok: true, value: false });
});
