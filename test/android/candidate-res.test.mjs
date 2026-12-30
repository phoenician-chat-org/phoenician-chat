import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { CANDIDATE_LABELLED, candidateRes, labelledStrings } from '../../android/scripts/candidate-res.mjs';
import { CANDIDATE_LABEL } from '../../android/assets.mjs';

const RES = path.join(import.meta.dirname, '..', '..', 'android', 'res');

function tempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'candidate-res-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const stringsOf = (dir) => fs.readFileSync(path.join(dir, 'values', 'strings.xml'), 'utf8');
const valueOf = (xml, name) => new RegExp(`<string name="${name}">([^<]*)</string>`).exec(xml)?.[1];

function filesUnder(dir) {
  return fs.readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => path.relative(dir, path.join(e.parentPath, e.name)).split(path.sep).join('/'))
    .sort();
}

test('the candidate resources carry the candidate label and are otherwise the app\'s own', (t) => {
  const out = path.join(tempDir(t), 'res-candidate');
  candidateRes(RES, out, CANDIDATE_LABEL);
  assert.deepEqual(filesUnder(out), filesUnder(RES));
  for (const file of filesUnder(RES).filter((f) => f !== 'values/strings.xml')) {
    assert.ok(fs.readFileSync(path.join(out, file)).equals(fs.readFileSync(path.join(RES, file))), file);
  }
  const before = stringsOf(RES);
  const after = stringsOf(out);
  for (const name of CANDIDATE_LABELLED) assert.equal(valueOf(after, name), CANDIDATE_LABEL, name);
  const others = (xml) => xml.split('\n').filter((line) => !CANDIDATE_LABELLED.some((name) => line.includes(`name="${name}"`)));
  assert.deepEqual(others(after), others(before));
});

test('a second run replaces an earlier output', (t) => {
  const out = path.join(tempDir(t), 'res-candidate');
  fs.mkdirSync(path.join(out, 'values'), { recursive: true });
  fs.writeFileSync(path.join(out, 'stale.xml'), 'left over');
  candidateRes(RES, out, CANDIDATE_LABEL);
  assert.deepEqual(filesUnder(out), filesUnder(RES));
});

test('a label is written as XML text, and strings without the labelled names are refused', () => {
  const xml = '<resources>\n<string name="app_name">A</string>\n<string name="notification_title">A</string>\n</resources>';
  const labelled = labelledStrings(xml, 'R&D <RC>');
  assert.equal(valueOf(labelled, 'app_name'), 'R&amp;D &lt;RC&gt;');
  assert.equal(valueOf(labelledStrings(xml, `Amy's "RC"`), 'notification_title'), String.raw`Amy\'s \"RC\"`);
  assert.throws(() => labelledStrings('<resources><string name="app_name">A</string></resources>', 'RC'));
  assert.throws(() => candidateRes(RES, '/nowhere', ' '), TypeError);
});

test('the command line writes the same resources as the function', (t) => {
  const dir = tempDir(t);
  const fromCli = path.join(dir, 'cli');
  const fromCall = path.join(dir, 'call');
  const run = spawnSync(process.execPath, [path.join(import.meta.dirname, '..', '..', 'android', 'scripts', 'candidate-res.mjs'), RES, fromCli, CANDIDATE_LABEL], { encoding: 'utf8' });
  assert.equal(run.status, 0, run.stderr);
  candidateRes(RES, fromCall, CANDIDATE_LABEL);
  assert.equal(stringsOf(fromCli), stringsOf(fromCall));
  assert.equal(spawnSync(process.execPath, [path.join(import.meta.dirname, '..', '..', 'android', 'scripts', 'candidate-res.mjs')]).status, 2);
});
