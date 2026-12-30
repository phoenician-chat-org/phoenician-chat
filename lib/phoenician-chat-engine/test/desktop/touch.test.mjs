import test from 'node:test';
import assert from 'node:assert/strict';
import { COARSE_POINTER, focusUnlessTouch, isTouchDevice } from '../../desktop/renderer/touch.js';

const media = (matches) => {
  const asked = [];
  return { asked, matchMedia: (query) => { asked.push(query); return { matches }; } };
};

const box = () => ({ focused: 0, focus() { this.focused += 1; } });

test('a coarse pointer is a touch device; a fine pointer, no matchMedia or a throwing one is not', () => {
  const coarse = media(true);
  assert.equal(isTouchDevice(coarse), true);
  assert.deepEqual(coarse.asked, [COARSE_POINTER]);
  assert.equal(isTouchDevice(media(false)), false);
  assert.equal(isTouchDevice({}), false);
  assert.equal(isTouchDevice(undefined), false);
  assert.equal(isTouchDevice({ matchMedia: () => null }), false);
  assert.equal(isTouchDevice({ matchMedia: () => { throw new Error('no'); } }), false);
});

test('focusUnlessTouch focuses only off a touch device, and tolerates a missing box', () => {
  const touched = box();
  assert.equal(focusUnlessTouch(media(true), touched), false);
  assert.equal(touched.focused, 0);
  const clicked = box();
  assert.equal(focusUnlessTouch(media(false), clicked), true);
  assert.equal(clicked.focused, 1);
  assert.equal(focusUnlessTouch(media(false), null), false);
});
