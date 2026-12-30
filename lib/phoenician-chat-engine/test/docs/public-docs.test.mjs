import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { publicTextProblems } from '../../lib/phoenician-core/test/helpers/public-text.mjs';

const DESIGN = 'docs/DESIGN.md';

const root = new URL('../../', import.meta.url);
const textOf = (path) => readFileSync(new URL(path, root), 'utf8').replaceAll('\r\n', '\n');
const markdownIn = (folder) => readdirSync(new URL(folder, root)).filter((name) => name.endsWith('.md')).map((name) => `${folder}${name}`);
const namedFiles = [...markdownIn('./'), ...markdownIn('docs/'), ...markdownIn('lib/phoenician-core/'), ...markdownIn('lib/phoenician-core/docs/')]
  .map((path) => path.replace(/^\.\//, ''))
  .filter((path) => path !== DESIGN);

const sectionsByHeading = (text) => text.split(/^(?=## )/m)
  .map((section) => ({ heading: /^## (.+)$/m.exec(section.split('\n')[0])?.[1] ?? null, text: section }));

const problemsInSections = (sections) => sections.flatMap(({ heading, text }) => {
  const files = [{ path: DESIGN, text }, ...namedFiles.map((path) => ({ path, text: '' }))];
  return publicTextProblems(files).map(({ rule, match }) => ({ heading, rule, match }));
});

const HOUSE_NAMES = /\b(?!X11\b)[A-Z]{1,2}\d{1,2}[a-z]?\b|\b20\d\d-\d\d(?:-\d\d)?\b/g;
const OLD_REFERENCES = /\b(?:TS|TM|T|XS|XM|XF|X):\d+/g;
const houseNamesIn = (text) => [...(text.match(HOUSE_NAMES) ?? []), ...(text.match(OLD_REFERENCES) ?? [])];

test('DESIGN.md has a text before its first section and names each section once', () => {
  const headings = sectionsByHeading(textOf(DESIGN)).map(({ heading }) => heading);
  assert.equal(headings[0], null);
  assert.ok(headings.length > 1);
  assert.deepEqual(headings.filter((heading, i) => headings.indexOf(heading) !== i), []);
});

test('DESIGN.md names nothing private and no missing file', () => {
  assert.deepEqual(problemsInSections(sectionsByHeading(textOf(DESIGN))), []);
});

test('DESIGN.md uses no house labels or run dates', () => {
  for (const { heading, text } of sectionsByHeading(textOf(DESIGN))) assert.deepEqual(houseNamesIn(text), [], heading);
});

test('a private name is caught in every section and before the first one', () => {
  const text = '# Design\n**verify** this\n\n## Driver contract\nfine\n\n## A section nobody listed\n**verify** this\n\n## Host (`desktop/`)\nsee docs/gone.md\n';
  const problems = problemsInSections(sectionsByHeading(text));
  assert.deepEqual(problems.map(({ heading }) => heading), [null, 'A section nobody listed', 'Host (`desktop/`)']);
  assert.deepEqual(problems.at(-1), { heading: 'Host (`desktop/`)', rule: 'missing file', match: 'docs/gone.md' });
});

test('a house label or run date is caught, and X11 is not', () => {
  assert.deepEqual(houseNamesIn('D8, S14 and C4b on 2026-12-20, not X11 or P-384'), ['D8', 'S14', 'C4b', '2026-12-20']);
  assert.deepEqual(houseNamesIn('T:903 and XS:12'), ['T:903', 'XS:12']);
});
