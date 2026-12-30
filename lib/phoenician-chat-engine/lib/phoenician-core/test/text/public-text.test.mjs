import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicTextProblems } from '../helpers/public-text.mjs';
import { loadPrivateNames } from '../helpers/private-names.mjs';

const names = loadPrivateNames();
const needsNames = { skip: names ? false : 'private-names.json is not in this copy' };

const problemsIn = (text, path = 'docs/GUIDE.md') => publicTextProblems([{ path, text }]);
const rulesIn = (text, path) => problemsIn(text, path).map(({ rule }) => rule);
const matchesIn = (text, path) => problemsIn(text, path).map(({ match }) => match);
const issue = (repo, number) => `${repo}#${number}`;
const inFolder = (...parts) => parts.join('/');

const ORG = 'phoenician-chat-org';
const CAUGHT_IN_ALL_TEXT = [
  ['repo issue', `(${issue('engine', 310)})`, issue('engine', 310)],
  ['repo issue', issue('simplex', 4)],
  ['repo issue', issue('vault', 12)],
  ['repo issue', `**${issue('docs', 4)}**`, issue('docs', 4)],
  ['repo issue', `_${issue('Docs', 333)}_`, issue('Docs', 333)],
  ['drive path', ['C:', 'code', 'app'].join('\\'), ['C:', 'c'].join('\\')],
  ['drive path', ['d:', 'code'].join('\\\\'), ['d:', 'c'].join('\\\\')],
  ['drive path', inFolder('d:', 'code'), inFolder('d:', 'c')],
  ['drive path', `cd ${inFolder('', 'mnt', 'c', 'code')}`, inFolder('', 'mnt', 'c', '')],
  ['SSH remote', ['git@phoenician', 'one/two.git'].join(':'), ['git@phoenician', ''].join(':')],
  ['SSH remote', ['ssh', '//host/two.git'].join(':'), ['ssh', '//'].join(':')],
  ['private org repo', `https://github.com/${inFolder(ORG, 'other')}`, inFolder(ORG, 'other')],
  ['private org repo', inFolder(ORG, 'phoenician-other.git'), inFolder(ORG, 'phoenician-other.git')],
];

const CAUGHT_IN_PROSE = [
  ['issue number', 'fixed later (#182)', '#182'],
  ['issue number', '_#12_', '#12'],
  ['issue number', 'closes #333', '#333'],
  ['founder', 'Founder, 2026', 'Founder'],
  ['plans/', 'see plans/one', 'plans/'],
  ['**verify**', '**verify** this', '**verify**'],
  ['missing file', 'see NOTES.md', 'NOTES.md'],
  ['missing file', 'see formal/old.spthy', 'formal/old.spthy'],
  ['missing file', '[the model](formal/old.spthy)', 'formal/old.spthy'],
  ['missing file', '**NOTES.md**', 'NOTES.md'],
  ['missing file', '*NOTES.md*', 'NOTES.md'],
  ['missing file', '_NOTES.md_', 'NOTES.md'],
  ['missing file', '***docs/NOTES.md***, then', 'docs/NOTES.md'],
  ['missing file', '__see NOTES.md__', 'NOTES.md'],
  ['pull request', 'changed in PR 225', 'PR 225'],
  ['pull request', 'pull request 12', 'pull request 12'],
  ['plan id', '(plan D25)', 'plan D25'],
  ['plan id', 'Step C5 does it', 'Step C5'],
  ['plan id', 'by decision D9', 'decision D9'],
  ['home folder', 'in /home/someone/code', '/home/someone'],
  ['home folder', 'in `/c/phoenician-chat/`', '/c/phoenician-chat'],
];

function assertCaught(rule, text, match, path) {
  assert.ok(problemsIn(text, path).some((problem) => problem.rule === rule && problem.match === match),
    `${rule} in ${path}: ${text}\n${JSON.stringify(problemsIn(text, path))}`);
}

test('each rule for all text catches its example in a document, in code and in data', () => {
  for (const [rule, text, match = text] of CAUGHT_IN_ALL_TEXT) {
    for (const path of ['docs/GUIDE.md', 'js/a.txt', 'data/list.json']) assertCaught(rule, text, match, path);
    assertCaught(rule, `const a = \`${text}\`;`, match, 'js/a.js');
  }
});

test('each rule for prose catches its example in a document and in a comment, not in code', () => {
  for (const [rule, text, match] of CAUGHT_IN_PROSE) {
    assert.deepEqual(problemsIn(text), [{ path: 'docs/GUIDE.md', line: 1, rule, match }], text);
    assert.deepEqual(rulesIn(`// ${text}\n`, 'js/a.js'), [rule], text);
    assert.deepEqual(rulesIn(`const a = '${text}';\n`, 'js/a.js'), [], text);
  }
});

test('the rules for prose read the whole text of files without a comment reader', () => {
  for (const [rule, text] of CAUGHT_IN_PROSE) {
    for (const path of ['a.txt', 'a.spthy', 'a.yml', 'a.yaml', 'a.properties', 'a.pro']) {
      assert.deepEqual(rulesIn(`one\n${text}\n`, path), [rule], `${path}: ${text}`);
    }
  }
});

test('the rules for prose read the values in JSON and not its keys', () => {
  for (const [rule, text] of CAUGHT_IN_PROSE) {
    assert.deepEqual(rulesIn(JSON.stringify({ a: [text] }, null, 2), 'a.json'), [rule], text);
    assert.deepEqual(rulesIn(JSON.stringify({ [text]: 1 }, null, 2), 'a.json'), [], text);
  }
  assert.deepEqual(matchesIn(JSON.stringify({ a: 'one\nNOTES.md "#12"' }), 'a.json'), ['#12', 'NOTES.md']);
});

test('public repos and look-alikes pass', () => {
  const allowed = [
    'https://phoenician.chat/downloads/phoenician-chat-app/v1.1.0/',
    `https://github.com/${ORG}`,
    `https://github.com/${ORG}/phoenician.`,
    `https://github.com/${ORG}/phoenician-chat.git`,
    'https://example.org/a/README.md and https://example.org/a#12',
    'state.away and user-agent/2',
    'PKCS #7, PKCS#11, &#8212; and [one](#1-one)',
    '[a](https://example.org/guide#12), [b](guide#12) and [c](#12)',
    '# 1 One',
    '## 2. Two',
    'the colour #333, `color: #1234` and "#333"',
    '16#12 in a shell',
    'every `*.md` file, `<name>.md`, `*.spthy` and *a word*',
    'plan B, step 5, decision D and the PR',
    'a /home/ folder and https://example.org/home/page',
  ];
  for (const text of allowed) assert.deepEqual(problemsIn(text), [], text);
});

test('a name in a link or in emphasis is found when the file ships', () => {
  const ships = { path: 'docs/NOTES.md', text: '' };
  for (const text of ['**NOTES.md**', '_NOTES.md_', '*[a](NOTES.md)*']) {
    assert.deepEqual(publicTextProblems([{ path: 'docs/GUIDE.md', text }, ships]), [], text);
  }
});

test('a private repo is caught as a path, as a parent folder and as a repo, in any case', needsNames, () => {
  for (const repo of names.repos) {
    for (const name of [repo, repo.toUpperCase()]) {
      assertCaught('private repo path', `see ${name}/js/app.js`, `${name}/`, 'docs/GUIDE.md');
      assertCaught('private repo path', `'see ${name}/js/app.js'`, `${name}/`, 'data/list.json');
      assertCaught('private repo path', `see \`../${name}/\``, `${name}/`, 'docs/GUIDE.md');
      assertCaught('private repo name', `see ../${name}`, `../${name}`, 'docs/GUIDE.md');
      assertCaught('private repo name', `// the ${name} repo`, `${name} repo`, 'js/a.js');
      assertCaught('private repo name', `the repository \`${name}\``, `repository \`${name}`, 'docs/GUIDE.md');
      assertCaught('repo issue', issue(name, 12), issue(name, 12), 'docs/GUIDE.md');
    }
  }
});

test('a private repo that ships no package is caught by its name alone', needsNames, () => {
  for (const repo of names.repos.filter((name) => !names.publicPackages.includes(name))) {
    assertCaught('private repo name', `made for ${repo}.`, repo, 'docs/GUIDE.md');
    assert.deepEqual(rulesIn(`const a = '${repo}';`, 'js/a.js'), [], repo);
    assert.deepEqual(rulesIn(`lib/${repo}/a and downloads/${repo}/b`), [], repo);
  }
});

test('a shipped package passes as a package and as a folder in lib', needsNames, () => {
  for (const name of names.publicPackages) {
    for (const text of [`the \`${name}\` package`, `${name} reads it`, `lib/${name}`, `../lib/${name}/js/a.js`, `lib/${name}/lib/${name}/`]) {
      assert.deepEqual(problemsIn(text), [], text);
    }
  }
});

test('private folders, files and branches are caught in any text', needsNames, () => {
  for (const [rule, list] of [['private folder', names.folders], ['private file', names.files]]) {
    for (const name of list) {
      assertCaught(rule, `see ${name}`, name, 'docs/GUIDE.md');
      assertCaught(rule, `const a = '${name}';`, name, 'js/a.js');
    }
  }
  for (const folder of names.branchFolders) {
    assertCaught('private branch', `on origin/${folder}plan-one`, folder, 'docs/GUIDE.md');
    assertCaught('private branch', `const a = '${folder}one';`, folder, 'js/a.js');
  }
});

test('a problem names its file, line and text, once per line and rule', () => {
  assert.deepEqual(problemsIn('one\ntwo #3 and #4\n'), [{ path: 'docs/GUIDE.md', line: 2, rule: 'issue number', match: '#3' }]);
  assert.deepEqual(problemsIn('a();\n\nb(); // #3\n', 'js/a.js'), [{ path: 'js/a.js', line: 3, rule: 'issue number', match: '#3' }]);
});

test('carriage returns are one problem per file', () => {
  const text = 'one\r\ntwo\r\nthree\r\n';
  assert.deepEqual(publicTextProblems([{ path: 'a.md', text }, { path: 'b.js', text }]),
    ['a.md', 'b.js'].map((path) => ({ path, line: 1, rule: 'carriage return', match: '\r' })));
});

test('a file named in prose may be given from its folder, the root or a parent project', () => {
  const pointers = ['OTHER.md', '../README.md', 'docs/OTHER.md', 'README.md', '`formal/v6.spthy`', '[a](OTHER.md#one)'];
  const files = ['README.md', 'docs/OTHER.md', 'formal/v6.spthy'].map((path) => ({ path, text: '' }));
  for (const root of ['', 'lib/phoenician-core/']) {
    const shipped = files.map(({ path, text }) => ({ path: root + path, text }));
    for (const text of pointers) {
      assert.deepEqual(publicTextProblems([{ path: `${root}docs/GUIDE.md`, text }, ...shipped]), [], text);
    }
  }
});

test('a link must work from the folder of the file that holds it', () => {
  const files = [{ path: 'docs/GUIDE.md', text: '[a](docs/OTHER.md)' }, { path: 'docs/OTHER.md', text: '' }];
  assert.deepEqual(publicTextProblems(files), [{ path: 'docs/GUIDE.md', line: 1, rule: 'missing file', match: 'docs/OTHER.md' }]);
});

test('an exempt file is skipped and still counts as a file that ships', () => {
  const files = [{ path: 'README.md', text: 'see LIST.md' }, { path: 'LIST.md', text: 'by the founder' }];
  assert.deepEqual(publicTextProblems(files, { exempt: ['LIST.md'] }), []);
});

test('an exemption that matches no file is a problem', () => {
  assert.deepEqual(publicTextProblems([{ path: 'docs/A.md', text: '' }], { exempt: ['A.md'] }),
    [{ path: 'A.md', line: 0, rule: 'stale exemption', match: 'A.md' }]);
});

test('code whose comments cannot be read is a problem on its line', () => {
  assert.deepEqual(problemsIn('a();\n  b = "', 'js/a.js'),
    [{ path: 'js/a.js', line: 2, rule: 'unreadable comments: Unterminated string', match: 'b = "' }]);
});

const HELPER_FOLDER = new URL('../helpers/', import.meta.url);

async function copyOfHelpers(t, { withNames = false, extras = [] }) {
  const root = mkdtempSync(join(tmpdir(), 'public-text-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, 'test/helpers'), { recursive: true });
  for (const file of ['private-names.mjs', 'public-text.mjs', 'source-comments.mjs', ...(withNames ? ['private-names.json'] : [])]) {
    cpSync(new URL(file, HELPER_FOLDER), join(root, 'test/helpers', file));
  }
  writeFileSync(join(root, 'package.json'), '{"type":"module"}');
  for (const [name, text] of extras) writeFileSync(join(root, name), text);
  return import(new URL(`file:///${join(root, 'test/helpers/public-text.mjs').replaceAll('\\', '/')}`));
}

test('without the private names an unpacked archive still gets the other rules', async (t) => {
  const { publicTextProblems: check } = await copyOfHelpers(t, {});
  const text = 'the founder, NOTES.md';
  assert.deepEqual(check([{ path: 'a.md', text }]).map(({ rule }) => rule), ['founder', 'missing file']);
});

test('a public clone without the private names still gets the other rules', async (t) => {
  const { publicTextProblems: check } = await copyOfHelpers(t, { extras: [['.git', 'gitdir: elsewhere\n']] });
  assert.deepEqual(check([{ path: 'a.md', text: 'the founder' }]).map(({ rule }) => rule), ['founder']);
});

test('a working checkout that lost the private names is refused', async (t) => {
  const extras = [['.git', 'gitdir: elsewhere\n'], ['CLAUDE.md', '']];
  await assert.rejects(() => copyOfHelpers(t, { extras }), /private-names\.json is missing/);
});

test('the private names are used wherever they are present', needsNames, async (t) => {
  const { publicTextProblems: check } = await copyOfHelpers(t, { withNames: true });
  assert.deepEqual(check([{ path: 'a.md', text: names.folders[0] }]).map(({ rule }) => rule), ['private folder']);
});

test('the check, its helpers and the tests that use it name nothing private', () => {
  const paths = [
    'test/helpers/private-names.mjs', 'test/helpers/public-text.mjs', 'test/helpers/source-comments.mjs',
    'test/spec/public-edition.test.mjs', 'test/text/public-text.test.mjs', 'test/text/source-comments.test.mjs',
  ];
  const files = paths.map((path) => ({
    path, text: readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n'),
  }));
  assert.deepEqual(publicTextProblems(files), []);
});
