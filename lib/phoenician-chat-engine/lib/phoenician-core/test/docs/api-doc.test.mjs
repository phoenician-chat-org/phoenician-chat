import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import * as chat from '../../js/api/chat.js';
import * as seal from '../../js/api/seal.js';

const textOf = (path) => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const page = textOf('docs/API.md');
const chatSource = textOf('js/api/chat.js');
const errorsSource = textOf('js/api/errors.js');
const sealSource = textOf('js/api/seal.js');

const sorted = (values) => [...new Set(values)].sort();
const captures = (text, pattern) => [...text.matchAll(pattern)].map(([, value]) => value);
const quotedWordsOfLine = (source, start) => captures(source.split('\n').find((line) => line.startsWith(start)), /: '([a-z-]+)'/g);
const backticked = (text) => captures(text, /`([^`\n]+)`/g);

function between(text, start, end) {
  const from = text.indexOf(start);
  assert.notEqual(from, -1, `the page has "${start}"`);
  const to = text.indexOf(end, from + start.length);
  return text.slice(from, to === -1 ? undefined : to);
}

const firstCells = (table) => captures(table, /^\| `([^`]+)` \|/gm);

const codesInCode = () => {
  const block = between(errorsSource, 'const MESSAGES', '});');
  return sorted(captures(block, /^ {2}([A-Z_]+): '/gm));
};
const codesOnPage = () => sorted(backticked(page).filter((token) => /^[A-Z][A-Z0-9_]{2,}$/.test(token)));

const statusesInCode = () => sorted([...captures(chatSource, /outcome\(([^,)]+)/g).flatMap((first) => captures(first, /'([a-z-]+)'/g)), 'ignored']);
const reasonsInCode = () => sorted(captures(chatSource, /ignored\('([a-z-]+)'\)/g));
const warningsInCode = () => sorted(quotedWordsOfLine(chatSource, 'const WARNINGS'));
const statesInCode = () => sorted(captures(between(chatSource, 'const PUBLIC_STATES', '});'), /: '([a-z-]+)'/g));
const kindsInCode = () => sorted(quotedWordsOfLine(sealSource, 'const KIND_NAMES'));

const statusTable = () => between(page, 'Statuses of `receiveHandshake`:', 'Error codes:');
const warningTable = () => between(page, 'Warnings of `open`:', '\n## ');

const ownMethods = (object) => Object.getOwnPropertyNames(Object.getPrototypeOf(object)).filter((name) => name !== 'constructor');

async function methodsInCode() {
  const contact = await chat.createContact({ save: async () => {} });
  const identity = await seal.createIdentity();
  return sorted([
    ...ownMethods(contact).map((name) => `contact.${name}`),
    ...[...ownMethods(identity), ...Object.keys(identity)].map((name) => `identity.${name}`),
  ]);
}

const callRows = () => captures(page, /^\| \d+ \| `([\w.]+)` \|/gm);

function importedOnPage(file) {
  const block = captures(page, /^```js\n([\s\S]*?)^```$/gm).find((body) => body.includes(`'./js/api/${file}'`));
  assert.ok(block, `the page shows an import of js/api/${file}`);
  return sorted(captures(between(block, '{', '}'), /(\w+)/g));
}

test('every error code is on the page, and the page names no other', () => {
  assert.deepEqual(codesOnPage(), codesInCode());
});

test('every code the API files raise or map to has a message', () => {
  const raised = ['chat.js', 'seal.js', 'errors.js', 'record.js', 'keyTimes.js', 'keyHistory.js']
    .flatMap((file) => captures(textOf(`js/api/${file}`), /fail\('([A-Z_]+)'\)/g));
  const mapped = captures(between(errorsSource, 'const PUBLIC_CODES', '});'), /: '([A-Z_]+)'/g);
  for (const code of [...raised, ...mapped, 'INTERNAL']) assert.ok(codesInCode().includes(code), code);
});

test('every status of receiveHandshake is in the status table, and the table holds no other', () => {
  assert.deepEqual(sorted(firstCells(statusTable())), statusesInCode());
});

test('every reason of an ignored text is on its row, and the row names no other', () => {
  const row = statusTable().split('\n').find((line) => line.startsWith('| `ignored` |'));
  assert.deepEqual(sorted(backticked(row).filter((token) => token.includes('-'))), reasonsInCode());
});

test('every warning of open is in the warning table, and the table holds no other', () => {
  assert.deepEqual(sorted(firstCells(warningTable())), warningsInCode());
});

test('every contact state is on the page', () => {
  const row = page.split('\n').find((line) => line.startsWith('| 3 | `contact.info` |'));
  for (const state of statesInCode()) assert.ok(backticked(row).includes(state), state);
});

test('the page names no status, reason, warning, state or kind that the code does not have', () => {
  const known = new Set([...statusesInCode(), ...reasonsInCode(), ...warningsInCode(), ...statesInCode(), ...kindsInCode()]);
  const named = backticked(page).filter((token) => /^[a-z]+(?:-[a-z]+)+$/.test(token));
  assert.deepEqual(sorted(named.filter((token) => !known.has(token))), []);
});

test('every function of the entry files has a row, and the rows name no other', () => {
  const functions = (module) => Object.keys(module).filter((name) => name !== 'PhoenicianError');
  const rows = callRows().filter((name) => !name.includes('.'));
  assert.deepEqual(sorted(rows), sorted([...functions(chat), ...functions(seal)]));
  assert.equal(rows.length, new Set(rows).size);
});

test('every method has a row, and the page names no other method', async () => {
  const methods = await methodsInCode();
  const rows = callRows().filter((name) => name.includes('.'));
  const named = backticked(page).flatMap((token) => captures(token, /\b((?:contact|identity)\.\w+)/g));
  assert.deepEqual(sorted(rows), methods.filter((name) => name !== 'identity.recipient'));
  assert.deepEqual(sorted(named), methods);
});

test('the import lines on the page name every export of each entry file and no other', () => {
  assert.deepEqual(importedOnPage('chat.js'), sorted(Object.keys(chat)));
  assert.deepEqual(importedOnPage('seal.js'), sorted(Object.keys(seal)));
});

const versionParts = (version) => version.split('.').map(Number);
const isNotAbove = (left, right) => {
  const difference = versionParts(left).map((part, index) => part - versionParts(right)[index]).find((part) => part !== 0);
  return difference === undefined || difference < 0;
};

test('the page holds the promise in 15 numbered lines, from a version this folder has reached', () => {
  const promise = between(page, '## The promise', '\n## ');
  assert.deepEqual(captures(promise, /^(\d+)\. /gm).map(Number), Array.from({ length: 15 }, (_, index) => index + 1));
  const [promisedFrom] = captures(promise, /from\s+version (\d+\.\d+\.\d+)\./g);
  assert.ok(promisedFrom, 'the promise names the version it starts from');
  assert.ok(isNotAbove(promisedFrom, JSON.parse(textOf('package.json')).version));
});
