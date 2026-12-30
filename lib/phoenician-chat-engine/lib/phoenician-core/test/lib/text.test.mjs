import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeText, safeLine } from '../../js/lib/text.js';

test('safeText replaces C0/C1 controls (not tab or newline), DEL and bidi controls', () => {
  assert.equal(safeText('a\u0000b\u0008c\u000Bd\u001Fe\u007Ff\u009Bg'), 'a�b�c�d�e�f�g');
  for (const ch of ['؜', '‎', '‏', '‪', '‫', '‬', '‭', '‮', '⁦', '⁧', '⁨', '⁩']) {
    assert.equal(safeText(`x${ch}y`), 'x�y', `U+${ch.codePointAt(0).toString(16)}`);
  }
  assert.equal(safeText('tab\there\nnewline'), 'tab\there\nnewline');
});

test('safeText replaces zero-width space, word joiner and BOM', () => {
  for (const ch of ['\u200B', '\u2060', '\uFEFF']) {
    assert.equal(safeText(`x${ch}y`), 'x\uFFFDy', `U+${ch.codePointAt(0).toString(16)}`);
  }
});

test('safeText replaces the other invisible format characters', () => {
  const invisible = [
    0x180E, 0x2061, 0x2062, 0x2063, 0x2064,
    0x206A, 0x206B, 0x206C, 0x206D, 0x206E, 0x206F,
    0xFFF9, 0xFFFA, 0xFFFB, 0xE0001,
  ];
  for (const codePoint of invisible) {
    const ch = String.fromCodePoint(codePoint);
    assert.equal(safeText(`x${ch}y`), 'x�y', `U+${codePoint.toString(16)}`);
  }
});

test('safeText keeps subdivision flags, which need the tag characters', () => {
  const england = '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}';
  assert.equal(safeText(england), england);
});

test('safeText leaves lone surrogates as they were', () => {
  for (const text of ['a\uD800b', 'a\uDC00b', 'a\uDB40b', 'a\uDC01b', '\uDB40']) {
    assert.equal(safeText(text), text);
  }
});

test('safeText keeps ZWJ and ZWNJ, which emoji sequences and some scripts need', () => {
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
  const persian = '\u0645\u06CC\u200C\u062E\u0648\u0627\u0647\u0645';
  const devanagari = '\u0915\u094D\u200D\u0937';
  for (const text of [family, persian, devanagari]) assert.equal(safeText(text), text);
});

test('safeText turns the Unicode line and paragraph separators into newlines', () => {
  const text = safeText('a\u2028b\u2029c');
  assert.equal(text, 'a\nb\nc');
  assert.doesNotMatch(text, /[\u2028\u2029]/);
});

test('safeLine turns the line and paragraph separators into spaces', () => {
  assert.equal(safeLine('Mallory\u2028[app] key accepted\u2029x'), 'Mallory [app] key accepted x');
});

test('safeText leaves letters in any script alone and copes with null/undefined', () => {
  const text = 'Hello שלום مرحبا 𐤀𐤁𐤂 日本語 🙂';
  assert.equal(safeText(text), text);
  assert.equal(safeText(null), '');
  assert.equal(safeText(undefined), '');
});

test('safeLine also turns tabs and newlines into spaces', () => {
  assert.equal(safeLine('Mallory\n(Admin)\t‮'), 'Mallory (Admin) �');
});
