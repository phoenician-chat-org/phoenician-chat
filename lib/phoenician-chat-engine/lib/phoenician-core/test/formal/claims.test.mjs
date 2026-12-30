import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

const formal = new URL('../../formal/', import.meta.url);
const readFormal = (name) => readFileSync(new URL(name, formal));
const claims = JSON.parse(readFormal('claims.json'));
const results = JSON.parse(readFormal('results.json'));
const model = readFormal('v6.spthy');
const modelText = model.toString('utf8');
const messagesResults = JSON.parse(readFormal('messages-results.json'));
const messagesModel = readFormal('messages.spthy');
const messagesModelText = messagesModel.toString('utf8');

const DEFAULT_RESULTS = 'formal/results.json';
const resultsFiles = { [DEFAULT_RESULTS]: results, 'formal/messages-results.json': messagesResults };
const modelTexts = { 'formal/v6.spthy': modelText, 'formal/messages.spthy': messagesModelText };
const resultsOf = (claim) => resultsFiles[claim.results ?? DEFAULT_RESULTS];
const modelTextOf = (claim) => modelTexts[resultsOf(claim).model];
const handshakeClaims = claims.filter((c) => c.results === undefined);

const CONFIGURATIONS = ['', 'KEYCHANGE', 'CONFIRMFIRST', 'KEMBROKEN', 'REJECTION', 'STEPBACK', 'STEPBACK TOKENS'];
const declaresLemmaIn = (text, name) => new RegExp(`^lemma ${name}\\b`, 'm').test(text);
const declaresLemma = (name) => declaresLemmaIn(modelText, name);
const declaredLemmas = (text) => [...text.matchAll(/^lemma (\w+)/gm)].map((m) => m[1]);

test('the recorded results are for the model as it is now', () => {
  assert.equal(results.model, 'formal/v6.spthy');
  assert.equal(results.sha256, createHash('sha256').update(model).digest('hex'));
  assert.match(results.tamarin, /^\d+\.\d+\.\d+$/);
  assert.match(results.maude, /^\d+\.\d+\.\d+$/);
  assert.match(results.date, /^\d{4}-\d{2}-\d{2}$/);
});

test('the recorded message-layer results are for the message model as it is now', () => {
  assert.equal(messagesResults.model, 'formal/messages.spthy');
  assert.equal(messagesResults.sha256, createHash('sha256').update(messagesModel).digest('hex'));
  assert.match(messagesResults.tamarin, /^\d+\.\d+\.\d+$/);
  assert.match(messagesResults.maude, /^\d+\.\d+\.\d+$/);
  assert.match(messagesResults.date, /^\d{4}-\d{2}-\d{2}$/);
});

test('the models have no carriage returns, so their hashes are the same on every checkout', () => {
  assert.ok(!model.includes(0x0d));
  assert.ok(!messagesModel.includes(0x0d));
});

test('the claims are the four handshake claims and the five message-layer claims', () => {
  assert.deepEqual(claims.map((c) => c.id), [
    'hybrid-key-exchange', 'separate-key-per-contact', 'keys-erased-after-exchange', 'key-confirmation',
    'message-key-separation', 'message-secrecy-after-deletion', 'no-healing-after-state-copy', 'message-origin', 'no-signature-either-holder',
  ]);
});

test('a claim names a results file that exists, or none for the handshake results', () => {
  for (const c of claims) assert.ok(resultsOf(c), `${c.id}: unknown results file ${c.results}`);
});

test('row fields are the same in every results file', () => {
  for (const file of Object.values(resultsFiles)) {
    for (const r of file.rows) assert.deepEqual(Object.keys(r), ['lemma', 'flags', 'result']);
  }
});

test('every claim has a unique slug id and text for each part of its page', () => {
  const ids = claims.map((c) => c.id);
  assert.deepEqual(ids, [...new Set(ids)]);
  for (const c of claims) {
    assert.match(c.id, /^[a-z0-9]+(-[a-z0-9]+)*$/);
    for (const field of ['claim', 'plain', 'attacker']) assert.ok(c[field].trim(), `${c.id}.${field}`);
    assert.ok(c.gaps.length > 0 && c.gaps.every((g) => g.trim()), `${c.id}.gaps`);
    assert.ok(c.lemmas.length > 0, `${c.id}.lemmas`);
  }
});

test('every linked lemma is declared in the model its results file names', () => {
  for (const c of claims) {
    for (const { name } of c.lemmas) assert.ok(declaresLemmaIn(modelTextOf(c), name), name);
  }
});

test('a lemma name the model does not declare is caught', () => {
  assert.equal(declaresLemma('root_secrecy_compared_renamed'), false);
});

test('every linked formula is the model\'s text, word for word', () => {
  for (const c of claims) {
    for (const { name, formula } of c.lemmas) assert.ok(modelTextOf(c).includes(`"${formula}"`), name);
  }
});

test('every linked lemma and configuration has a verified result in the claim\'s results file', () => {
  for (const c of claims) {
    const verified = new Set(resultsOf(c).rows.filter((r) => r.result === 'verified').map((r) => `${r.lemma}|${r.flags}`));
    for (const { name, flags } of c.lemmas) {
      assert.ok(flags.length > 0, name);
      for (const f of flags) {
        assert.ok(CONFIGURATIONS.includes(f), `${name}: unknown configuration "${f}"`);
        assert.ok(verified.has(`${name}|${f}`), `${name} under "${f}"`);
      }
    }
  }
});

test('handshake results hold only verified rows for linked lemmas', () => {
  const linked = new Set(handshakeClaims.flatMap((c) => c.lemmas.flatMap((l) => l.flags.map((f) => `${l.name}|${f}`))));
  for (const r of results.rows) {
    assert.equal(r.result, 'verified', `${r.lemma} under "${r.flags}"`);
    assert.ok(linked.has(`${r.lemma}|${r.flags}`), `${r.lemma} under "${r.flags}" is not linked`);
  }
});

test('message-layer results hold a verified row for every lemma of the message model, helpers included', () => {
  const rows = new Map(messagesResults.rows.map((r) => [r.lemma, r]));
  assert.equal(rows.size, messagesResults.rows.length);
  assert.deepEqual([...rows.keys()].sort(), declaredLemmas(messagesModelText).sort());
  for (const r of messagesResults.rows) {
    assert.equal(r.flags, '', r.lemma);
    assert.equal(r.result, 'verified', r.lemma);
  }
});
