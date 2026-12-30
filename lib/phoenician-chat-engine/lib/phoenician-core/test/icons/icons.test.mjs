import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  ANDROID_ADAPTIVE, ANDROID_BACKGROUND, APP_ICONS, GLYPHS, SAFE_RADIUS, SMALL_BOX, TILE,
  androidLayers, appLetter, iconSvg, packIco, placeGlyph,
} from '../../icons/icons.mjs';

const iconFile = (name) => readFileSync(new URL(`../../icons/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

test('the mesha glyph set has all 22 letters with their Unicode characters', () => {
  assert.equal(Object.keys(GLYPHS).length, 22);
  assert.equal(GLYPHS.pe.char, '\u{10910}');
  assert.equal(GLYPHS.taw.char, '\u{10915}');
  assert.equal(GLYPHS.shin.char, '\u{10914}');
});

test('the committed icons match what the generator writes', () => {
  for (const key of Object.keys(APP_ICONS)) {
    assert.equal(iconFile(`${key}.svg`), iconSvg(key), `${key}.svg`);
    assert.equal(iconFile(`${key}-small.svg`), iconSvg(key, { box: SMALL_BOX }), `${key}-small.svg`);
  }
  assert.equal(iconFile('android/ic_launcher.xml'), ANDROID_ADAPTIVE);
  assert.equal(iconFile('android/ic_launcher_background.xml'), ANDROID_BACKGROUND);
  for (const key of ['t', 's']) {
    const layers = androidLayers(key);
    assert.equal(iconFile(`android/ic_launcher_foreground-${key}.xml`), layers.foreground, key);
    assert.equal(iconFile(`android/ic_launcher_monochrome-${key}.xml`), layers.monochrome, key);
  }
});

const farthestFromCentre = (d) => {
  const n = d.match(/-?\d*\.?\d+/g).map(Number);
  let far = 0;
  for (let i = 0; i < n.length; i += 2) far = Math.max(far, Math.hypot(n[i] - TILE / 2, n[i + 1] - TILE / 2));
  return far;
};

test('each Android launcher letter stays inside the adaptive-icon safe circle, so no mask crops it', () => {
  for (const key of ['t', 's']) {
    const { d, stroke } = appLetter(key);
    assert.ok(farthestFromCentre(d) + stroke / 2 <= SAFE_RADIUS, key);
  }
});

test('each small app letter stays inside the round tile', () => {
  for (const key of Object.keys(APP_ICONS)) {
    const { d, stroke } = appLetter(key, SMALL_BOX);
    assert.ok(farthestFromCentre(d) + stroke / 2 <= TILE / 2, key);
  }
});

test('the tox taw stands upright as a +, not as an x', () => {
  assert.ok(APP_ICONS.t.rotate > 0);
  assert.notEqual(appLetter('t').d, placeGlyph('taw', { box: APP_ICONS.t.box }));
});

test('every placed letter stays inside the tile', () => {
  for (const name of Object.keys(GLYPHS)) {
    for (const box of [54, SMALL_BOX]) {
      const numbers = placeGlyph(name, { box }).match(/-?\d*\.?\d+/g).map(Number);
      assert.ok(numbers.every((n) => n >= -1 && n <= TILE + 1), `${name} at ${box}`);
    }
  }
});

test('placeGlyph refuses an unknown letter', () => {
  assert.throws(() => placeGlyph('omega'), /unknown glyph/);
});

test('packIco writes an icon directory pointing at each PNG', () => {
  const pngs = [{ size: 16, data: Buffer.from('aaaa') }, { size: 256, data: Buffer.from('bbbbbb') }];
  const ico = packIco(pngs);
  assert.equal(ico.readUInt16LE(2), 1);
  assert.equal(ico.readUInt16LE(4), 2);
  assert.equal(ico.readUInt8(6), 16);
  assert.equal(ico.readUInt8(22), 0);
  const firstOffset = ico.readUInt32LE(6 + 12);
  assert.equal(firstOffset, 6 + 32);
  assert.equal(ico.subarray(firstOffset, firstOffset + 4).toString(), 'aaaa');
  assert.equal(ico.subarray(ico.readUInt32LE(22 + 12)).toString(), 'bbbbbb');
});
