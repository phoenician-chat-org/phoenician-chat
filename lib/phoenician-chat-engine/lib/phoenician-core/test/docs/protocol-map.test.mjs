import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { publicTextProblems } from '../helpers/public-text.mjs';

const MAP = 'docs/protocol-map.md';
const SPECIFICATION = 'docs/v6-handshake.md';
const MODEL = 'formal/v6.spthy';

const fileUrl = (path) => new URL(`../../${path}`, import.meta.url);
const read = (path) => (existsSync(fileUrl(path)) ? readFileSync(fileUrl(path), 'utf8') : '');

const mapText = read(MAP);
const specification = read(SPECIFICATION);
const model = read(MODEL);

const HEADER = '| § | Rule | Code | Test | Lemma |';
const RULE_SECTIONS = Array.from({ length: 14 }, (_, index) => String(index + 1));
const SECTION = /^§\d+(?:\.\d+)?$/;
const NAMES = '`[^`]+`(?:, `[^`]+`)*';
const NOTE = '(?:: .+)?';
const SYMBOLS_IN_FILE = new RegExp(`^(${NAMES}) in \`([^\`]+)\`$`);
const TITLE_IN_FILE = new RegExp(`^\`([^\`]+)\` in \`([^\`]+)\`${NOTE}$`);
const LEMMAS = new RegExp(`^(${NAMES})${NOTE}$`);
const RULES = new RegExp(`^rule (${NAMES})${NOTE}$`);
const NO_CODE = /^(?:host|none): .+$/;
const NO_TEST = /^none(?:: .+)?$/;
const NO_LEMMA = /^(?:none|not modelled)(?:: .+)?$/;
const TITLE_LITERAL = /\b(?:test|it|describe)\((?:'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`)/g;
const PROJECT_LABEL = '(?:[A-Z][\\w-]*(?:[^:]*:)? )?';

const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const namesIn = (list) => [...list.matchAll(/`([^`]+)`/g)].map(([, name]) => name);

function rowsOf(text) {
  return text.split('\n').filter((line) => line.startsWith('|') && line !== HEADER && !line.startsWith('|---')).map((line) => {
    const cells = line.split(/(?<!\\)\|/).slice(1, -1).map((cell) => cell.trim().replaceAll('\\|', '|'));
    const [section, , code, tests, lemmas] = cells;
    return { line, complete: cells.length === 5 && cells.every(Boolean), section, code, tests, lemmas };
  });
}

const declares = (source, name) => new RegExp(`^ *(?:export )?(?:async )?(?:function|const|let|class) ${escaped(name)}(?![\\w$])`, 'm').test(source);
const hasSection = (section) => new RegExp(`^#{2,3} ${escaped(section.slice(1))}\\.? `, 'm').test(specification);
const modelHas = (kind, name) => new RegExp(`^${kind} ${escaped(name)}(?!\\w)`, 'm').test(model);

function titlesIn(source) {
  return [...source.matchAll(TITLE_LITERAL)].map(([, single, double, template]) => (single ?? double ?? template.replace(/\$\{[^}]*\}/g, '…')).replace(/\\(.)/g, '$1'));
}

function titlesMatching(title, source) {
  const pattern = new RegExp(`^${PROJECT_LABEL}${title.split('…').map(escaped).join('.*')}$`);
  return titlesIn(source).filter((candidate) => pattern.test(candidate));
}

function codeProblems(item) {
  if (NO_CODE.test(item)) return [];
  const match = SYMBOLS_IN_FILE.exec(item);
  if (!match) return [`unreadable code: ${item}`];
  const [, names, path] = match;
  return namesIn(names).filter((name) => !declares(read(path), name)).map((name) => `symbol: ${name} in ${path}`);
}

function testProblems(item) {
  if (NO_TEST.test(item)) return [];
  const match = TITLE_IN_FILE.exec(item);
  if (!match) return [`unreadable test: ${item}`];
  const [, title, path] = match;
  const found = titlesMatching(title, read(path)).length;
  return found === 1 ? [] : [`test, found ${found} times: ${title} in ${path}`];
}

function lemmaProblems(item) {
  if (NO_LEMMA.test(item)) return [];
  const rules = RULES.exec(item);
  const match = rules ?? LEMMAS.exec(item);
  if (!match) return [`unreadable lemma: ${item}`];
  const kind = rules ? 'rule' : 'lemma';
  return namesIn(match[1]).filter((name) => !modelHas(kind, name)).map((name) => `${kind}: ${name}`);
}

function problemsIn(text) {
  return rowsOf(text).flatMap(({ line, complete, section, code, tests, lemmas }) => {
    if (!complete) return [`incomplete row: ${line}`];
    return [
      ...(SECTION.test(section) && hasSection(section) ? [] : [`section: ${section}`]),
      ...code.split('<br>').flatMap(codeProblems),
      ...tests.split('<br>').flatMap(testProblems),
      ...lemmas.split('<br>').flatMap(lemmaProblems),
    ];
  });
}

const rowWith = ({ section = '§9', code = '`handshakeState` in `js/core/contact.js`', tests = 'none', lemmas = 'none' }) => `| ${section} | A rule. | ${code} | ${tests} | ${lemmas} |`;

test('every section, symbol, test, lemma and model rule the protocol map names exists', () => {
  assert.ok(rowsOf(mapText).length > 0);
  assert.deepEqual(problemsIn(mapText), []);
});

test('the protocol map check reports each kind of name that does not exist', () => {
  assert.deepEqual(problemsIn(rowWith({})), []);
  assert.deepEqual(problemsIn(rowWith({ section: '§99' })), ['section: §99']);
  assert.deepEqual(problemsIn(rowWith({ code: '`handshakeStat` in `js/core/contact.js`' })), ['symbol: handshakeStat in js/core/contact.js']);
  assert.deepEqual(problemsIn(rowWith({ code: '`handshakeState` in `js/core/gone.js`' })), ['symbol: handshakeState in js/core/gone.js']);
  assert.deepEqual(problemsIn(rowWith({ tests: '`equalBytes compares nothing` in `test/lib/bytes.test.mjs`' })), ['test, found 0 times: equalBytes compares nothing in test/lib/bytes.test.mjs']);
  assert.deepEqual(problemsIn(rowWith({ lemmas: '`k2_forward`' })), ['lemma: k2_forward']);
  assert.deepEqual(problemsIn(rowWith({ lemmas: 'rule `Seed`' })), ['rule: Seed']);
  assert.deepEqual(problemsIn(rowWith({ lemmas: 'proved elsewhere' })), ['unreadable lemma: proved elsewhere']);
});

test('the protocol map has a row for each numbered section of the specification', () => {
  const mapped = new Set(rowsOf(mapText).map(({ section }) => section.slice(1).split('.')[0]));
  assert.deepEqual([...mapped], RULE_SECTIONS);
});

test('the protocol map names nothing private', () => {
  const files = [MAP, SPECIFICATION, MODEL].map((path) => ({ path, text: read(path) }));
  assert.deepEqual(publicTextProblems(files, { exempt: [SPECIFICATION, MODEL] }), []);
});
