import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadPrivateNames } from '../../lib/phoenician-core/test/helpers/private-names.mjs';
import { publicTextProblems } from '../../lib/phoenician-core/test/helpers/public-text.mjs';

const ROOT = new URL('../../', import.meta.url);
const SOURCE = /^(?:android|desktop|src|terminal|test)\//;
const BINARY = /\.(?:jar|pdf)$/;
const TEST_CODE = /^test\/.*\.m?js$/;

function skipReason() {
  if (!existsSync(new URL('.git', ROOT))) return 'the tracked files are known only in a git checkout';
  return loadPrivateNames() ? false : 'private-names.json is not in this copy';
}
const skip = skipReason();

const TITLE = /(?<![\w$.])(?:t\.)?(?:test|describe|it)(?:\.\w+)*\(\s*(?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|\$\{(?:[^{}]|\{[^{}]*\})*\}|[^`\\])*)`)/gs;
const INTERNAL_ID = /(?<![\w-])(?:[A-Z]{1,2}\d{1,3}[a-z]?|[A-Z]{1,3}\d?[A-Z]?-\d{1,3}[a-z]?)(?!\w|\.\d)/g;
const STANDARD_NAMES = new Set([
  'AES-128', 'AES-256', 'MD5', 'P-256', 'P-384', 'P-521', 'SHA-1', 'SHA-256', 'SHA-384', 'SHA-512', 'SHA3-256', 'SHA3-512',
  'UTF-8', 'UTF-16', 'X11', 'X448',
]);

const tracked = () => execFileSync('git', ['ls-files', '-z'], { cwd: fileURLToPath(ROOT), encoding: 'utf8' }).split('\0').filter(Boolean);
const isChecked = (path) => SOURCE.test(path) && !BINARY.test(path);
const textOf = (path) => (isChecked(path) ? readFileSync(new URL(path, ROOT), 'utf8').replaceAll('\r\n', '\n') : '');
const trackedFiles = () => tracked().map((path) => ({ path, text: textOf(path) }));

function titlesOf(text) {
  return [...text.matchAll(TITLE)].map(({ 1: single, 2: double, 3: template }) => (single ?? double ?? template)
    .replace(/\\n|\s+/g, ' ').replace(/\\(.)/g, '$1'));
}

function titleProblems(files) {
  const titled = files.filter(({ path }) => TEST_CODE.test(path)).flatMap(({ path, text }) => titlesOf(text).map((title) => ({ path, title })));
  const asProse = titled.map(({ path, title }) => ({ path: `${path}.txt`, text: title }));
  const names = files.map(({ path }) => ({ path, text: '' }));
  const inProse = publicTextProblems([...names, ...asProse]).map(({ path, rule, match }) => ({ path: path.replace(/\.txt$/, ''), rule, match }));
  const ids = titled.flatMap(({ path, title }) => (title.match(INTERNAL_ID) ?? [])
    .filter((id) => !STANDARD_NAMES.has(id)).map((match) => ({ path, rule: 'internal id', match })));
  return [...inProse, ...ids];
}

test('the source and the tests name no private repo, issue, plan or missing file', { skip }, () => {
  const files = trackedFiles();
  assert.ok(files.filter(({ path }) => isChecked(path)).length > 300);
  assert.deepEqual(publicTextProblems(files), []);
});

test('no test title names an internal id, a private repo, an issue, a plan or a missing file', { skip }, () => {
  const files = trackedFiles();
  assert.ok(files.flatMap(({ text }) => titlesOf(text)).length > 2000);
  assert.deepEqual(titleProblems(files), []);
});

const CALLS = ['test', 'describe', 'it', 'test.skip', 't.test'];
const QUOTES = ["'", '"', '`'];
const planted = (call, quote, title) => [{ path: 'test/a.test.mjs', text: `${call}(\n  ${quote}${title}${quote}, () => {});\n` }];
const CAUGHT_IN_TITLES = [
  ['internal id', 'V3W-10 the rule', 'V3W-10'],
  ['internal id', 'the rule (V6A-11)', 'V6A-11'],
  ['internal id', 'a key is refused (D17)', 'D17'],
  ['internal id', 'K1a runs at save time', 'K1a'],
  ['internal id', 'SHA-257 is no standard name', 'SHA-257'],
  ['plan id', 'Step E8 holds', 'Step E8'],
  ['issue number', 'the fix (#533)', '#533'],
  ['plans/', 'as plans/x.md says', 'plans/'],
  ['founder', 'told in the founder\\\'s words', 'founder'],
];

test('teeth: a planted leak is caught in a title of every call and quote', () => {
  for (const [rule, title, match] of CAUGHT_IN_TITLES) {
    for (const call of CALLS) {
      for (const quote of QUOTES) {
        const problems = titleProblems(planted(call, quote, title));
        assert.ok(problems.some((problem) => problem.rule === rule && problem.match === match), `${call}(${quote}${title}`);
      }
    }
  }
});

test('algorithm, curve and format names pass in a title', () => {
  const names = [...STANDARD_NAMES, 'ML-KEM-1024', 'X25519', 'Ed25519', 'BLAKE2b-512', 'SHA256SUMS', 'CVE-2024-4367', 'GPL-3.0'];
  for (const name of names) assert.deepEqual(titleProblems(planted('test', "'", `a ${name} value`)), [], name);
});
