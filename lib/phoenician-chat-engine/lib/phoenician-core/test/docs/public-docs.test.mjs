import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gunzipSync } from 'node:zlib';
import { publicTextProblems } from '../helpers/public-text.mjs';

const root = new URL('../../', import.meta.url);
const rootPath = fileURLToPath(root);
const PUBLISHED_FILES = ['README.md', 'SECURITY.md', 'REFINEMENTS.md', 'LICENSE', 'COPYRIGHT', 'package.json', 'package-lock.json'];
const PUBLISHED_FOLDERS = ['css', 'docs', 'fonts', 'formal', 'icons', 'js', 'node', 'test'];

const contentsOf = (path) => {
  const bytes = readFileSync(new URL(path, root));
  return path.endsWith('.gz') ? gunzipSync(bytes) : bytes;
};
const textOf = (path) => contentsOf(path).toString('utf8').replaceAll('\r\n', '\n');
const filesIn = (folder) => readdirSync(new URL(`${folder}/`, root), { recursive: true, withFileTypes: true })
  .filter((entry) => entry.isFile())
  .map((entry) => relative(rootPath, join(entry.parentPath, entry.name)).replaceAll('\\', '/'));

const published = [...PUBLISHED_FILES, ...PUBLISHED_FOLDERS.flatMap(filesIn)];
const checked = ['README.md', 'SECURITY.md', ...filesIn('docs'), ...filesIn('formal')];
const checkedDocs = checked.filter((path) => path.endsWith('.md'));
const formalDocs = checkedDocs.filter((path) => path.startsWith('formal/'));

function sectionsByHeading(text) {
  return text.split(/^(?=## )/m).map((section) => {
    const number = /^## (\d+)\. /.exec(section)?.[1];
    return { number: number ? Number(number) : null, text: section };
  });
}

const refinementsSections = sectionsByHeading(textOf('REFINEMENTS.md'));
const refinementsNumbers = new Set(refinementsSections.map(({ number }) => number).filter(Boolean));

const problemsInSections = (sections) => sections.flatMap(({ number, text }) => {
  const files = published.map((path) => ({ path, text: path === 'REFINEMENTS.md' ? text : '' }));
  return publicTextProblems(files).map(({ rule, match }) => ({ section: number, rule, match }));
});

test('REFINEMENTS.md names nothing private and no missing file', () => {
  assert.equal(refinementsSections[0].number, null);
  assert.deepEqual(problemsInSections(refinementsSections), []);
});

test('a private name in the preamble or a section of REFINEMENTS.md is caught in its section', () => {
  const sections = sectionsByHeading('# Notes\nsee docs/gone.md\n\n## 1. One\nfine\n\n## 6. Six\n**verify** this\n');
  assert.deepEqual(problemsInSections(sections), [
    { section: null, rule: 'missing file', match: 'docs/gone.md' },
    { section: 6, rule: '**verify**', match: '**verify**' },
  ]);
});

test('every section of REFINEMENTS.md has a number of its own, in rising order', () => {
  const numbers = refinementsSections.slice(1).map(({ number }) => number);
  assert.ok(numbers.every(Number.isInteger));
  assert.deepEqual(numbers, [...new Set(numbers)].sort((a, b) => a - b));
});

const SHORT_CODE = /\b[A-Z]{1,2}\d{1,2}[a-z]?\b/g;
const NOT_HOUSE_LABELS = new Set(['D0', 'K2', 'PH4', 'V6', 'Z0']);
const houseLabelsIn = (text) => [...text.matchAll(SHORT_CODE)].map(([label]) => label).filter((label) => !NOT_HOUSE_LABELS.has(label));

test('REFINEMENTS.md uses no house labels', () => {
  for (const { number, text } of refinementsSections) assert.deepEqual(houseLabelsIn(text), [], `§${number}`);
});

test('a house label in REFINEMENTS.md is caught, and K2, P-384 and PH4: are not', () => {
  assert.deepEqual(houseLabelsIn('D8, S14, C2b and NF1, not K2, P-384, SHA-384 or PH4:'), ['D8', 'S14', 'C2b', 'NF1']);
});

const REFINEMENTS_CITATION = /REFINEMENTS(?:\.md)?`?(?:\]\([^)]*\))?,?((?:(?:\s|\/\/|,|and|to)*§\s?\d+)+)/g;
const missingRefinements = (text) => [...text.matchAll(REFINEMENTS_CITATION)]
  .flatMap(([, cited]) => [...cited.matchAll(/\d+/g)].map(([number]) => Number(number)))
  .filter((number) => !refinementsNumbers.has(number));

test('every section of REFINEMENTS.md that a published file cites exists', () => {
  const citing = ['README.md', ...['js', 'node', 'css', 'docs', 'formal'].flatMap(filesIn)];
  const cited = citing.filter((path) => [...textOf(path).matchAll(REFINEMENTS_CITATION)].length > 0);
  assert.ok(cited.includes('js/lib/store.js') && cited.includes('js/lib/vendor/NOTICE.md'));
  for (const path of cited) assert.deepEqual(missingRefinements(textOf(path)), [], path);
});

test('a citation of a section REFINEMENTS.md does not have is caught', () => {
  assert.deepEqual(
    missingRefinements('REFINEMENTS.md §13, §7 and §99; (REFINEMENTS §10); `REFINEMENTS.md` §2; other.md §3'),
    [7, 99, 10, 2],
  );
});

test('the README, SECURITY.md, docs/ and formal/ name nothing private and no missing file', () => {
  const files = published.map((path) => ({ path, text: checked.includes(path) ? textOf(path) : '' }));
  const found = publicTextProblems(files).map(({ path, rule, match }) => ({ path, rule, match }));
  assert.deepEqual(found, []);
});

const THE_LIST_OF_PRIVATE_NAMES = 'test/helpers/private-names.json';

test('the tests, their helpers and their fixtures name nothing private and no missing file', () => {
  const files = published.map((path) => ({ path, text: path.startsWith('test/') ? textOf(path) : '' }));
  const exempt = published.filter((path) => path === THE_LIST_OF_PRIVATE_NAMES);
  assert.deepEqual(publicTextProblems(files, { exempt }), []);
});

const LINK = /\]\((?![a-z][a-z+.-]*:)([^)#\s]*)(?:#([^)\s]+))?\)/gi;
const withoutCodeBlocks = (text) => text.replace(/^```[\s\S]*?^```$/gm, '');
const slugOf = (heading) => heading.toLowerCase().replace(/[^\p{L}\p{N}\s_-]/gu, '').replaceAll(' ', '-');
const anchorsOf = (text) => [...withoutCodeBlocks(text).matchAll(/^#{1,6} (.+)$/gm)].map(([, heading]) => slugOf(heading));

function brokenLinks(path, text) {
  return [...withoutCodeBlocks(text).matchAll(LINK)].filter(([, target, anchor]) => {
    const file = target ? posix.join(posix.dirname(path), target) : path;
    const folder = `${file.replace(/\/$/, '')}/`;
    if (!published.some((other) => other === file || other.startsWith(folder))) return true;
    return anchor !== undefined && !anchorsOf(file === path ? text : textOf(file)).includes(anchor);
  }).map(([link]) => link);
}

test('every link in the checked documents reaches a published file and a heading that exists', () => {
  for (const path of checkedDocs) assert.deepEqual(brokenLinks(path, textOf(path)), [], path);
  for (const { number, text } of refinementsSections) assert.deepEqual(brokenLinks('REFINEMENTS.md', text), [], `§${number}`);
});

test('a link to a missing file or heading is caught', () => {
  const text = '# Here\n[a](STATE.md) [b](README.md#no-such-heading) [c](#gone) [d](#here) [e](README.md)';
  assert.deepEqual(brokenLinks('formal/REPORT.md', text), ['](STATE.md)', '](README.md#no-such-heading)', '](#gone)']);
});

const HOUSE_NAMES = [/\battack round\b/i, /\bway \([ab]\)/i, /\b[DFGTV]\d{1,2}\b/, /\bRQ\d/, /\b20\d\d-\d\d(?:-\d\d)?\b/, /\bon main\b/];
const houseNamesIn = (text) => HOUSE_NAMES.flatMap((pattern) => pattern.exec(text)?.[0] ?? []);

test('the formal documents use no house labels or run dates', () => {
  for (const path of formalDocs) assert.deepEqual(houseNamesIn(textOf(path)), [], path);
});

test('a house label or run date is caught', () => {
  assert.deepEqual(houseNamesIn('way (a), D33 and RQ2 on main, 2026-12-20'), ['way (a)', 'D33', 'RQ2', '2026-12-20', 'on main']);
});

const specificationSections = new Set(
  [...textOf('docs/v6-handshake.md').matchAll(/^#{2,3} (\d+(?:\.\d+)?)\.? /gm)].map(([, number]) => number),
);
const missingSections = (text) => [...text.matchAll(/§\s*(\d+(?:\.\d+)*)/g)]
  .map(([, number]) => number)
  .filter((number) => !specificationSections.has(number));

test('every section the formal documents cite is in the specification', () => {
  for (const path of formalDocs) assert.deepEqual(missingSections(textOf(path)), [], path);
});

test('a section the specification does not have is caught', () => {
  assert.deepEqual(missingSections('§9.2 and §9, §8.2, §7.3, §99'), ['9.2', '8.2', '99']);
});

const namesDeclaredIn = (model) => new Set(
  [...model.matchAll(/^(?:lemma|rule|restriction|tactic:?)\s+(\w+)/gm)].map(([, name]) => name),
);
const v5Names = namesDeclaredIn(textOf('formal/v5.spthy'));
const v6Names = namesDeclaredIn(textOf('formal/v6.spthy'));
const messagesNames = namesDeclaredIn(textOf('formal/messages.spthy'));
const v6AndMessagesNames = new Set([...v6Names, ...messagesNames]);
const droppedTable = textOf('formal/DROPPED.md').split(/^## /m)[0];
const droppedNames = new Set([...droppedTable.matchAll(/^\| `(\w+)` \| /gm)].map(([, name]) => name));

const unknownNames = (text, known) => [...new Set(
  [...text.matchAll(/`((?=\w*[a-z])[A-Za-z]\w*_\w+)`/g)].map(([, name]) => name),
)].filter((name) => !known.has(name) && !droppedNames.has(name));

test('every lemma, rule and tactic the formal documents name is in its model or in DROPPED.md', () => {
  const readme = textOf('formal/README.md');
  const v5Start = readme.indexOf('\n## `v5.spthy`');
  const v6Start = readme.indexOf('\n## `v6.spthy`');
  const messagesStart = readme.indexOf('\n## `messages.spthy`');
  assert.ok(v5Start > 0 && v6Start > v5Start && messagesStart > v6Start);
  assert.deepEqual(unknownNames(readme.slice(v5Start, v6Start), v5Names), []);
  assert.deepEqual(unknownNames(readme.slice(0, v5Start) + readme.slice(v6Start, messagesStart), v6Names), []);
  assert.deepEqual(unknownNames(readme.slice(messagesStart), v6AndMessagesNames), []);
  for (const path of formalDocs.filter((doc) => doc !== 'formal/README.md')) {
    assert.deepEqual(unknownNames(textOf(path), v6Names), [], path);
  }
});

test('the names DROPPED.md lists are not in the model', () => {
  assert.ok(droppedNames.size > 0);
  assert.deepEqual([...droppedNames].filter((name) => v6Names.has(name)), []);
});

test('a name neither the model nor DROPPED.md has is caught', () => {
  assert.deepEqual(unknownNames('`k2_forward_secrets` `tag_sender` `k2_window_step_back`', v6Names), ['k2_forward_secrets']);
  assert.deepEqual(unknownNames('`k2_window_step_back`', v5Names), ['k2_window_step_back']);
});

const CONFIGURATIONS = [
  { heading: 'No flag', report: 'No flag', flags: '' },
  { heading: '`-DSTEPBACK`', report: 'State rollback, snapshot form', flags: 'STEPBACK' },
  { heading: '`-DSTEPBACK -DTOKENS`', report: 'State rollback, token form', flags: 'STEPBACK TOKENS' },
  { heading: '`-DKEYCHANGE`', report: 'KEYCHANGE', flags: 'KEYCHANGE' },
  { heading: '`-DCONFIRMFIRST`', report: 'CONFIRMFIRST', flags: 'CONFIRMFIRST' },
  { heading: '`-DKEMBROKEN`', report: 'KEMBROKEN', flags: 'KEMBROKEN' },
  { heading: '`-DREJECTION`', report: 'REJECTION', flags: 'REJECTION' },
];

function lemmasUnder(flags) {
  const set = new Set(flags.split(' '));
  const holds = (condition) => condition.split('&').every((term) => {
    const [, not, flag] = /^\s*(not\s+)?(\w+)\s*$/.exec(term);
    return set.has(flag) !== Boolean(not);
  });
  const active = [true];
  const names = [];
  for (const line of textOf('formal/v6.spthy').split('\n')) {
    if (line.startsWith('#ifdef ')) active.push(holds(line.slice('#ifdef '.length)));
    else if (line.startsWith('#else')) active.push(!active.pop());
    else if (line.startsWith('#endif')) active.pop();
    else if (active.every(Boolean) && line.startsWith('lemma ')) names.push(/^lemma (\w+)/.exec(line)[1]);
  }
  assert.equal(active.length, 1);
  return names;
}

function sectionOf(text, level, heading) {
  const title = `\n${level} ${heading}\n`;
  const start = text.indexOf(title);
  assert.ok(start >= 0, heading);
  return text.slice(start + title.length).split(/^#{1,6} /m)[0];
}

const lemmaRows = (section) => [...section.matchAll(/^\| `(\w+)` \| ([^|]*) \|/gm)].map(([, lemma, cell]) => ({ lemma, cell }));
const resultRows = (heading) => lemmaRows(sectionOf(textOf('formal/README.md'), '####', heading));
const kindOf = (cell) => ['verified', 'falsified', 'did not finish'].find((kind) => cell.replaceAll('*', '').startsWith(kind));
const countOf = (rows, kind) => rows.filter(({ cell }) => kindOf(cell) === kind).length;

test('each results table has every lemma of its configuration once', () => {
  for (const { heading, flags } of CONFIGURATIONS) {
    assert.deepEqual(resultRows(heading).map(({ lemma }) => lemma).sort(), lemmasUnder(flags).sort(), heading);
  }
});

test('the table of what each lemma says has every lemma of the model once', () => {
  const said = lemmaRows(sectionOf(textOf('formal/README.md'), '###', 'What each lemma says')).map(({ lemma }) => lemma);
  const declared = new Set(CONFIGURATIONS.flatMap(({ flags }) => lemmasUnder(flags)));
  assert.deepEqual(said.sort(), [...declared].sort());
});

test('every recorded result is the one in the results tables', () => {
  for (const { lemma, flags, result } of JSON.parse(textOf('formal/results.json')).rows) {
    const { heading } = CONFIGURATIONS.find((configuration) => configuration.flags === flags);
    const row = resultRows(heading).find((other) => other.lemma === lemma);
    assert.equal(row && kindOf(row.cell), result, `${lemma} ${heading}`);
  }
});

test('the counts in REPORT.md are the counts of the results tables', () => {
  const report = textOf('formal/REPORT.md');
  for (const { heading, report: name } of CONFIGURATIONS) {
    const row = new RegExp(`^\\| ${name} \\| (\\d+) \\| (\\d+)[^|]* \\| (\\d+) \\|$`, 'm').exec(report);
    assert.ok(row, name);
    const rows = resultRows(heading);
    assert.deepEqual(
      row.slice(1).map(Number),
      [countOf(rows, 'verified'), countOf(rows, 'falsified'), countOf(rows, 'did not finish')],
      name,
    );
  }
});
