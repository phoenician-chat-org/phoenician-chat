import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReport, REPORT_KINDS, MAX_REPORT_TEXT } from '../../js/lib/report.js';
import { MESSAGE_FORMAT } from '../../js/core/message.js';

const fields = { kind: 'bug', text: 'It crashed\nwhen I clicked Send', app: 'phoenician-web', appVersion: '0.3.1', platform: 'desktop', os: 'Windows 11' };

test('exports the kinds and the text cap', () => {
  assert.deepEqual(REPORT_KINDS, ['bug', 'feature']);
  assert.equal(MAX_REPORT_TEXT, 4000);
});

test('builds the subject and the body lines in order', () => {
  const { subject, body } = buildReport(fields);
  assert.equal(subject, '[phoenician-web 0.3.1] bug: It crashed');
  assert.equal(body, [
    'Kind: bug',
    'App: phoenician-web',
    'Version: 0.3.1',
    `Message format: ${MESSAGE_FORMAT}`,
    'Platform: desktop',
    'OS: Windows 11',
    '',
    'It crashed\nwhen I clicked Send',
  ].join('\n'));
});

test('returns only subject and body', () => {
  assert.deepEqual(Object.keys(buildReport(fields)).sort(), ['body', 'subject']);
});

test('no field outside the listed ones appears', () => {
  const { body } = buildReport({ ...fields, kind: 'feature', extra: 'SECRET', commit: 'abc123' });
  assert.ok(!body.includes('SECRET'));
  assert.ok(!body.includes('abc123'));
  const labels = body.split('\n\n')[0].split('\n').map((line) => line.split(':')[0]);
  assert.deepEqual(labels, ['Kind', 'App', 'Version', 'Message format', 'Platform', 'OS']);
});

test('unknown kind throws RangeError', () => {
  for (const kind of ['question', '', undefined, 'Bug']) {
    assert.throws(() => buildReport({ ...fields, kind }), RangeError);
  }
});

test('empty and whitespace-only text throw RangeError', () => {
  for (const text of ['', '   ', '\n\t \n', undefined, null]) {
    assert.throws(() => buildReport({ ...fields, text }), RangeError);
  }
});

test('empty app, appVersion, platform or os throws RangeError', () => {
  for (const key of ['app', 'appVersion', 'platform', 'os']) {
    for (const value of ['', '  ', undefined]) {
      assert.throws(() => buildReport({ ...fields, [key]: value }), RangeError, `${key}=${JSON.stringify(value)}`);
    }
  }
});

test('text over the cap is truncated at the cap in code points', () => {
  const text = '😀'.repeat(MAX_REPORT_TEXT + 10);
  const { body } = buildReport({ ...fields, text });
  const kept = body.split('\n\n').slice(1).join('\n\n');
  assert.equal([...kept].length, MAX_REPORT_TEXT);
  assert.equal(kept, '😀'.repeat(MAX_REPORT_TEXT));
});

test('text is trimmed before the cap', () => {
  const text = ' '.repeat(50) + 'a'.repeat(MAX_REPORT_TEXT);
  const { body } = buildReport({ ...fields, text });
  assert.ok(body.endsWith('\n\n' + 'a'.repeat(MAX_REPORT_TEXT)));
});

test('subject takes the first 60 code points of the first non-empty line', () => {
  const line = '😀'.repeat(70);
  const { subject } = buildReport({ ...fields, text: `\n   \n${line}\nsecond` });
  assert.equal(subject, `[phoenician-web 0.3.1] bug: ${'😀'.repeat(60)}`);
});

test('bidi and control characters are neutralised in text and fields', () => {
  const { subject, body } = buildReport({
    kind: 'bug',
    text: 'evil‮txt.exe\u0007',
    app: 'app‮',
    appVersion: '1.0\nInjected: yes',
    platform: 'desk⁦top',
    os: 'OS\u0000‏',
  });
  for (const ch of ['‮', '\u0007', '⁦', '\u0000', '‏']) {
    assert.ok(!subject.includes(ch));
    assert.ok(!body.includes(ch));
  }
  assert.ok(!subject.includes('\n'));
  assert.ok(!body.split('\n').some((line) => line.startsWith('Injected')));
  assert.ok(body.includes('Version: 1.0 Injected: yes'));
  assert.ok(body.endsWith('evil�txt.exe�'));
});

test('equal input gives equal output', () => {
  assert.deepEqual(buildReport({ ...fields }), buildReport({ ...fields }));
});
