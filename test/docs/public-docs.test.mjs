import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { publicTextProblems } from '../../lib/phoenician-chat-engine/lib/phoenician-core/test/helpers/public-text.mjs';

const DESIGN = 'docs/DESIGN.md';
const PUBLIC_DOCS = ['README.md', 'SECURITY.md', 'BUILDING.md', DESIGN];
const ENGINE = 'lib/phoenician-chat-engine/';
const CORE = `${ENGINE}lib/phoenician-core/`;
const DOC_FOLDERS = ['', 'docs/', ENGINE, `${ENGINE}docs/`, CORE, `${CORE}docs/`, `${CORE}formal/`,
  'lib/tox-phoenician/', 'lib/tox-phoenician/docs/', 'lib/simplex-phoenician/', 'lib/simplex-phoenician/docs/'];

const root = new URL('../../', import.meta.url);
const inRepo = (path) => existsSync(new URL(path, root));
const textOf = (path) => readFileSync(new URL(path, root), 'utf8').replaceAll('\r\n', '\n');
const markdownIn = (folder) => readdirSync(new URL(folder, root)).filter((name) => name.endsWith('.md')).map((name) => `${folder}${name}`);
const namedFiles = DOC_FOLDERS.filter(inRepo).flatMap(markdownIn).filter((path) => !PUBLIC_DOCS.includes(path));

const problemsIn = (docs) => publicTextProblems([...docs, ...namedFiles.map((path) => ({ path, text: '' }))])
  .map(({ path, line, rule, match }) => `${path}:${line} ${rule}: ${match}`);

const HOUSE_NAMES = /\b(?!X11\b)[A-Z]{1,2}\d{1,2}[a-z]?\b|\b20\d\d-\d\d(?:-\d\d)?\b/g;
const OLD_REFERENCES = /\b(?:TS|TM|T|XS|XM|XF|X):\d+/g;
const houseNamesIn = (text) => [...(text.match(HOUSE_NAMES) ?? []), ...(text.match(OLD_REFERENCES) ?? [])];

const TOP_FOLDERS = ['src', 'terminal', 'desktop', 'android', 'scripts', 'packaging', 'art', 'keys', 'docs', 'test', 'lib'];
const linkTargetsIn = (text) => [...text.matchAll(/\]\(([^)\s]+)\)/g)].map(([, target]) => target.split('#')[0])
  .filter((target) => target && !/^[a-z]+:/.test(target));
const quotedPathsIn = (text) => [...text.matchAll(/`([^`\s]+)`/g)].map(([, quoted]) => quoted)
  .filter((quoted) => TOP_FOLDERS.some((folder) => quoted.startsWith(`${folder}/`)));
const missingTargetsIn = (text) => [...new Set([...linkTargetsIn(text), ...quotedPathsIn(text)])].filter((path) => !inRepo(path));

test('the public docs name nothing private and no missing file', () => {
  assert.deepEqual(problemsIn(PUBLIC_DOCS.map((path) => ({ path, text: textOf(path) }))), []);
});

test('DESIGN.md uses no house labels or run dates', () => {
  assert.deepEqual(houseNamesIn(textOf(DESIGN)), []);
});

test('DESIGN.md names each heading once', () => {
  const headings = [...textOf(DESIGN).matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => heading);
  assert.ok(headings.length > 1);
  assert.deepEqual(headings.filter((heading, i) => headings.indexOf(heading) !== i), []);
});

test('every link target and path the README and SECURITY.md name exists', () => {
  assert.ok(linkTargetsIn(textOf('README.md')).length > 0);
  assert.ok(quotedPathsIn(textOf('README.md')).length > 0);
  for (const doc of ['README.md', 'SECURITY.md']) assert.deepEqual(missingTargetsIn(textOf(doc)), [], doc);
});

test('a leftover note, a private issue and a missing file are caught in each public doc', () => {
  const issue = ['phoenician-core', '12'].join('#');
  for (const path of PUBLIC_DOCS) {
    const problems = problemsIn([{ path, text: `# Title\n**verify** this\nsee ${issue}\nsee docs/gone.md\n` }]);
    for (const line of [2, 3, 4]) assert.ok(problems.some((problem) => problem.startsWith(`${path}:${line} `)), `${path}:${line} in ${problems}`);
  }
});

test('a house label or run date is caught, and X11 is not', () => {
  assert.deepEqual(houseNamesIn('D8, S14 and C4b on 2026-12-20, not X11 or P-384'), ['D8', 'S14', 'C4b', '2026-12-20']);
  assert.deepEqual(houseNamesIn('T:903 and XS:12'), ['T:903', 'XS:12']);
});

test('a missing link target or path is caught; websites, headings and other quoted text are not', () => {
  const text = '[a](docs/gone.md) [b](docs/DESIGN.md#brand) [c](https://phoenician.chat/) [d](#here) `src/gone.js` `src/brand.js` `npm test` `gone`';
  assert.deepEqual(missingTargetsIn(text), ['docs/gone.md', 'src/gone.js']);
});
