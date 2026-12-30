import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../android/assets.mjs';

const DIR = path.join(ROOT, 'fastlane/metadata/android/en-US/images/phoneScreenshots');
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PLAY_MAX_BYTES = 8 * 1024 * 1024;
const RGB = 2;

const screenshots = () => fs.readdirSync(DIR).filter((name) => name.endsWith('.png')).sort();

test('the phone screenshots are numbered 1.png to n.png, between 2 and 8 of them', () => {
  const names = screenshots();
  assert.ok(names.length >= 2 && names.length <= 8, `${names.length} screenshots`);
  assert.deepEqual(names, names.map((_, i) => `${i + 1}.png`).sort());
});

test('each phone screenshot is a 1080x2400 PNG without alpha, under the Play size limit', () => {
  for (const name of screenshots()) {
    const bytes = fs.readFileSync(path.join(DIR, name));
    assert.ok(bytes.subarray(0, 8).equals(PNG_SIGNATURE), `${name} is a PNG`);
    assert.equal(bytes.toString('latin1', 12, 16), 'IHDR', name);
    assert.deepEqual([bytes.readUInt32BE(16), bytes.readUInt32BE(20)], [1080, 2400], name);
    assert.equal(bytes[25], RGB, `${name} has no alpha channel`);
    assert.ok(bytes.length < PLAY_MAX_BYTES, name);
  }
});
