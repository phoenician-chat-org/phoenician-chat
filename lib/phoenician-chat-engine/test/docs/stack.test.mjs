import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { publicTextProblems } from '../../lib/phoenician-core/test/helpers/public-text.mjs';

const STACK = 'docs/STACK.md';
const README = 'README.md';
const DESIGN = 'docs/DESIGN.md';
const LINKED = [DESIGN, 'THIRD-PARTY-NOTICES.md', 'lib/phoenician-core/README.md', 'lib/phoenician-core/docs/v6-handshake.md'];

const fileUrl = (path) => new URL(`../../${path}`, import.meta.url);
const read = (path) => (existsSync(fileUrl(path)) ? readFileSync(fileUrl(path), 'utf8').replaceAll('\r\n', '\n') : '');

const FENCE = /^```[\s\S]*?^```$/gm;
const NAME = "`(?:#?[A-Za-z_$][\\w$]*|'[a-z]+:[A-Za-z]+')`";
const SYMBOLS_IN_FILE = new RegExp(`(${NAME}(?:(?:,\\s+|\\s+and\\s+)${NAME})*)\\s+in\\s+\`([^\`\\s]+\\.\\w+)\``, 'g');
const FILE_SECTION = /^### `([^`]+)`\n([\s\S]*?)(?=^#{2,3} |$(?![\s\S]))/gm;
const FILE_NAME = /^[\w./-]+\.(?:js|cjs|mjs|kt|html)$/;
const FOLDER_NAME = /^[\w./-]+\/$/;
const TITLE_CELL = /\| ("[^|]+") \|$/gm;

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const quotedIn = (text) => [...text.matchAll(/`([^`]+)`/g)].map(([, name]) => name);

function declares(path, name) {
  const source = read(path);
  if (name.startsWith("'")) return new RegExp(`^\\s*${escaped(name)}: `, 'm').test(source);
  const id = escaped(name);
  const forms = path.endsWith('.kt')
    ? [`^\\s*(?:\\w+ )*(?:class|object|fun) ${id}\\b`]
    : [
      `^\\s*(?:export )?(?:async )?(?:function\\*?|const|let|class) ${id}(?![\\w$])`,
      `^ +(?:async |get )?${id}\\((?:[^;()]|\\([^;()]*\\))*\\) \\{$`,
      `^ +${id}: (?:async )?(?:\\(|\\w+\\()`,
    ];
  return forms.some((form) => new RegExp(form, 'm').test(source));
}

function namedSymbols(text) {
  const inProse = [...text.matchAll(SYMBOLS_IN_FILE)].flatMap(([, names, path]) => quotedIn(names).map((name) => ({ name, path })));
  const inTables = [...text.matchAll(FILE_SECTION)].flatMap(([, path, body]) => body.split('\n')
    .filter((line) => line.startsWith('| `'))
    .flatMap((line) => quotedIn(line.split('|')[1]).map((name) => ({ name, path }))));
  return [...inProse, ...inTables];
}

function problemsIn(markdown) {
  const text = markdown.replace(FENCE, '');
  const symbols = namedSymbols(text);
  const names = new Set(symbols.map(({ name }) => name));
  const quoted = [...new Set(quotedIn(text))];
  const isPath = (item) => FILE_NAME.test(item) || FOLDER_NAME.test(item);
  return [
    ...symbols.filter(({ name, path }) => !declares(path, name)).map(({ name, path }) => `symbol: ${name} in ${path}`),
    ...quoted.filter((item) => isPath(item) && !existsSync(fileUrl(item))).map((item) => `path: ${item}`),
    ...quoted.filter((item) => !isPath(item) && !names.has(item)).map((item) => `no file given: ${item}`),
  ];
}

const WORDS_THAT_ARE_NOT_SYMBOLS = ['#', 'request', 'handshake', 'message', 'vaultMode', '/chat', '/safety'];
const stackText = read(STACK);
const stackProblems = problemsIn(stackText).filter((problem) => !WORDS_THAT_ARE_NOT_SYMBOLS.some((word) => problem === `no file given: ${word}`));

test('every symbol and path STACK.md names exists', () => {
  assert.ok(namedSymbols(stackText).length > 100);
  assert.deepEqual(stackProblems, []);
});

test('every symbol the README places in a file exists', () => {
  const symbols = namedSymbols(read(README).replace(FENCE, ''));
  assert.ok(symbols.length >= 4);
  assert.deepEqual(symbols.filter(({ name, path }) => !declares(path, name)), []);
});

test('the STACK.md check reports a name, a file or a channel that does not exist', () => {
  assert.deepEqual(problemsIn('`startEngine` in `src/engine/engine.js`'), []);
  assert.deepEqual(problemsIn('`startEngin` in\n`src/engine/engine.js`'), ['symbol: startEngin in src/engine/engine.js']);
  assert.deepEqual(problemsIn('`send`, `#gone` in `src/engine/engine.js`'), ['symbol: #gone in src/engine/engine.js']);
  assert.deepEqual(problemsIn("`'chat:gone'` in `desktop/host.js`"), ["symbol: 'chat:gone' in desktop/host.js"]);
  assert.deepEqual(problemsIn('`startEngine` in `src/gone.js`'), ['symbol: startEngine in src/gone.js', 'path: src/gone.js']);
  assert.deepEqual(problemsIn('### `src/engine/engine.js`\n\n| `gone` | Nothing |\n'), ['symbol: gone in src/engine/engine.js']);
  assert.deepEqual(problemsIn('`startEngine` starts it'), ['no file given: startEngine']);
});

test('a call is not taken for a declaration', () => {
  assert.equal(declares('src/engine/engine.js', 'encodeMessageWire'), false);
  assert.equal(declares('desktop/host.js', 'startEngine'), false);
});

test('every section STACK.md names is a heading of the design document', () => {
  const headings = new Set([...read(DESIGN).matchAll(/^#{2,3} (.+)$/gm)].map(([, heading]) => heading.replace(/ \(.*\)$/, '')));
  const titles = [...stackText.matchAll(TITLE_CELL)].map(([, title]) => title.slice(1, -1));
  assert.ok(titles.length > 0);
  assert.deepEqual(titles.filter((title) => !headings.has(title)), []);
});

test('the README and STACK.md name nothing private', () => {
  const files = [README, STACK, ...LINKED].map((path) => ({ path, text: read(path) }));
  assert.deepEqual(files.filter(({ text }) => text === ''), []);
  assert.deepEqual(publicTextProblems(files, { exempt: LINKED }), []);
});
