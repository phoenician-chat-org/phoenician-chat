import test from 'node:test';
import assert from 'node:assert/strict';
import { scoreTypedPassphrase } from '../../src/session/strength.js';
import { MIN_PASSPHRASE_SCORE } from '../../lib/phoenician-core/js/lib/strength.js';
import { moduleGraph } from '../../android/assets.mjs';

test('a dictionary word with digits scores below core\'s minimum, five random words at or above it', async () => {
  const weak = await scoreTypedPassphrase('monkey2024');
  assert.ok(weak.score < MIN_PASSPHRASE_SCORE, `scored ${weak.score}`);
  assert.equal(typeof weak.warning, 'string');
  const strong = await scoreTypedPassphrase('tundra violin pepper kettle orbit');
  assert.ok(strong.score >= MIN_PASSPHRASE_SCORE, `scored ${strong.score}`);
});

test('the scorer leaves no zxcvbn global behind', async () => {
  await scoreTypedPassphrase('anything at all');
  assert.equal(globalThis.zxcvbn, undefined);
});

test('the Android Node bundle carries the scorer module but never stages the zxcvbn file', () => {
  const files = moduleGraph('android/node/run.js');
  assert.ok(files.includes('src/session/strength.js'));
  assert.ok(!files.some((f) => f.endsWith('vendor/zxcvbn.js')));
});
