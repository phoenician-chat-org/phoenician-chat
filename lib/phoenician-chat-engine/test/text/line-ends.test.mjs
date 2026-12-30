import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';

const attributes = new URL('../../.gitattributes', import.meta.url);

test('every text file checks out with LF line ends, binaries stay as they are', { skip: existsSync(attributes) ? false : '.gitattributes is not in this copy' }, () => {
  const [first] = readFileSync(attributes, 'utf8').split(/\r?\n/);
  assert.equal(first, '* text=auto eol=lf');
});
