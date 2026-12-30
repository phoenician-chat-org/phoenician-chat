import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { SAFE_RADIUS, TILE } from '../../icons/icons.mjs';
import {
  SCARAB_LAUNCHER_RADIUS, SCARAB_OUTER_RADIUS, scarabAndroidLayers, scarabRoundSvg, scarabSvg,
} from '../../icons/scarab.mjs';

const iconFile = (name) => readFileSync(new URL(`../../icons/${name}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');

test('the committed scarab logo files match what the generator writes', () => {
  assert.equal(iconFile('scarab.svg'), scarabSvg());
  assert.equal(iconFile('scarab-round.svg'), scarabRoundSvg());
  const layers = scarabAndroidLayers();
  assert.equal(iconFile('android/ic_launcher_foreground-scarab.xml'), layers.foreground);
  assert.equal(iconFile('android/ic_launcher_monochrome-scarab.xml'), layers.monochrome);
});

test('the scarab launcher art stays inside the adaptive-icon safe circle, so no mask crops it', () => {
  assert.ok(SCARAB_LAUNCHER_RADIUS <= SAFE_RADIUS);
});

test('the round scarab logo stays inside its round tile', () => {
  assert.ok(SCARAB_OUTER_RADIUS <= TILE / 2);
});
