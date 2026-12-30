import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { loadPrivateNames } from '../helpers/private-names.mjs';

const spec = readFileSync(new URL('../../docs/v6-handshake.md', import.meta.url), 'utf8');
const vectors = readFileSync(new URL('../fixtures/v6-vectors.json', import.meta.url), 'utf8');

const names = loadPrivateNames();
const DOCUMENTS_NOT_CITED = ['REFINEMENTS', 'README'];
const UNFINISHED_TEXT = ['not yet built', '**verify**'];
const HOUSE_NAMES = [/\bfounder\b/i, /\b(?:core|plan|engine) step\b/i, /\bway \([ab]\)/, /\bV1\b/, /\bS[1-8]\b/];

test('the specification points to no design notes or readme', () => {
  for (const phrase of DOCUMENTS_NOT_CITED) assert.ok(!spec.includes(phrase), phrase);
});

test('the specification names no private repo, issue, branch or path', {
  skip: names ? false : 'private-names.json is not in this copy',
}, () => {
  const phrases = [...names.repos, ...names.folders, ...names.files, ...names.branchFolders, ...names.absentFromSpecification];
  for (const phrase of phrases) assert.ok(!spec.includes(phrase), phrase);
});

test('the specification leaves no unfinished text', () => {
  for (const phrase of UNFINISHED_TEXT) assert.ok(!spec.includes(phrase), phrase);
});

test('the specification uses no build-step or decision names', () => {
  for (const name of HOUSE_NAMES) assert.doesNotMatch(spec, name);
});

test('the format version appears only in labels, file names and code names', () => {
  const prose = spec.replace(/```[\s\S]*?```/g, '').replace(/`[^`]*`/g, '').replaceAll('"phoenician/v6…"', '');
  assert.doesNotMatch(prose, /\bv[56]\b/);
});

test('the specification and the vectors have no carriage returns, so their hashes are the same on every checkout', () => {
  assert.ok(!spec.includes('\r'));
  assert.ok(!vectors.includes('\r'));
});
