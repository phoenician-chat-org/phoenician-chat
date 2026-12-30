import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { verifyMinisign } from '../../src/updates/minisign.js';
import {
  ARTIFACT_NAME, MAX_ARTIFACT_BYTES, MAX_SMALL_BYTES, artifactSha256, newerThan, parsePointer, releaseBase,
} from '../../src/updates/pointer.js';

const fixture = (name) => readFileSync(new URL(`../fixtures/updates/${name}`, import.meta.url));
const KEY_TEXT = fixture('fixture.pub').toString('utf8');
const RELEASE = Object.freeze({ app: 'phoenician-chat-app', channel: 'release' });
const RC = Object.freeze({ app: 'phoenician-chat-app', channel: 'rc' });
const POINTER = JSON.parse(fixture('latest.json').toString('utf8'));
const POINTER_COMMENT = 'update phoenician-chat-app release seq 1764201600 v0.4.1';
const SUMS_COMMENT = 'phoenician-chat-app v0.4.1';
const SUMS = fixture('SHA256SUMS').toString('utf8');
const APPIMAGE = 'Phoenician-0.4.1-x86_64.AppImage';
const APK = 'phoenician-chat-app-0.4.1-arm64-v8a.apk';

const bytesOf = (doc) => Buffer.from(JSON.stringify(doc));
const commentOf = (doc) => `update ${doc.app} ${doc.channel} seq ${doc.seq} v${doc.version}`;
const rcPointer = (changes = {}) => ({ ...POINTER, channel: 'rc', tag: 'v0.4.1-rc.3', ...changes });

test('the signed fixture pointer verifies and parses', () => {
  const { trustedComment } = verifyMinisign(fixture('latest.json'), fixture('latest.json.minisig').toString('utf8'), KEY_TEXT);
  const doc = parsePointer(fixture('latest.json'), trustedComment, RELEASE);
  assert.equal(doc.version, '0.4.1');
  assert.deepEqual(doc.linux, { name: APPIMAGE, size: 104857600 });
  assert.deepEqual(doc.android, { name: APK, size: 52428800, versionCode: 40103 });
});

test('parsePointer refuses a SHA256SUMS trusted comment, and the reverse holds for artifactSha256', () => {
  const sumsComment = verifyMinisign(fixture('SHA256SUMS'), fixture('SHA256SUMS.minisig').toString('utf8'), KEY_TEXT).trustedComment;
  assert.equal(sumsComment, SUMS_COMMENT);
  assert.throws(() => parsePointer(fixture('latest.json'), sumsComment, RELEASE), /trusted comment/);
  const doc = parsePointer(fixture('latest.json'), POINTER_COMMENT, RELEASE);
  assert.throws(() => artifactSha256(SUMS, POINTER_COMMENT, doc, APPIMAGE), /another release/);
});

test('parsePointer refuses a comment that names another seq, version, app or channel', () => {
  for (const comment of [
    'update phoenician-chat-app release seq 1764201601 v0.4.1',
    'update phoenician-chat-app release seq 1764201600 v0.4.2',
    'update tox-phoenician release seq 1764201600 v0.4.1',
    'update phoenician-chat-app rc seq 1764201600 v0.4.1',
    `${POINTER_COMMENT} `,
  ]) assert.throws(() => parsePointer(fixture('latest.json'), comment, RELEASE), /trusted comment/, comment);
});

test('parsePointer refuses a pointer for another app or channel', () => {
  assert.throws(() => parsePointer(fixture('latest.json'), POINTER_COMMENT, RC), /another app or channel/);
  assert.throws(() => parsePointer(fixture('latest.json'), POINTER_COMMENT, { ...RELEASE, app: 'tox-phoenician' }), /another app or channel/);
});

test('parsePointer refuses another v, a bad name, a size over the cap and extra fields', () => {
  const cases = [
    [{ ...POINTER, v: 2 }, /unknown version/],
    [{ ...POINTER, linux: { ...POINTER.linux, name: '../Phoenician.AppImage' } }, /artifact name/],
    [{ ...POINTER, linux: { ...POINTER.linux, name: 'dir/Phoenician.AppImage' } }, /artifact name/],
    [{ ...POINTER, android: { ...POINTER.android, name: 'a..apk' } }, /artifact name/],
    [{ ...POINTER, android: { ...POINTER.android, name: '.hidden' } }, /artifact name/],
    [{ ...POINTER, linux: { ...POINTER.linux, size: MAX_ARTIFACT_BYTES + 1 } }, /size/],
    [{ ...POINTER, android: { ...POINTER.android, size: 0 } }, /size/],
    [{ ...POINTER, android: { ...POINTER.android, versionCode: '40103' } }, /versionCode/],
    [{ ...POINTER, linux: { ...POINTER.linux, sha256: '00' } }, /bad artifact/],
    [{ ...POINTER, extra: true }, /bad fields/],
    [{ ...POINTER, version: '0.4' }, /bad version/],
    [{ ...POINTER, tag: 'v0.4.2' }, /tag/],
    [{ ...POINTER, published: 'yesterday' }, /published/],
  ];
  for (const [doc, error] of cases) assert.throws(() => parsePointer(bytesOf(doc), commentOf(doc), RELEASE), error, JSON.stringify(doc));
});

test('parsePointer requires candidate to be an integer from 0 to 99', () => {
  for (const candidate of [-1, 100, 1.5, '3', null]) {
    const doc = { ...POINTER, candidate };
    assert.throws(() => parsePointer(bytesOf(doc), commentOf(doc), RELEASE), /candidate/, String(candidate));
  }
  for (const candidate of [0, 99]) {
    const doc = { ...POINTER, candidate };
    assert.equal(parsePointer(bytesOf(doc), commentOf(doc), RELEASE).candidate, candidate);
  }
});

test('parsePointer requires an rc tag that names the version and the candidate', () => {
  const doc = rcPointer();
  assert.equal(parsePointer(bytesOf(doc), commentOf(doc), RC).tag, 'v0.4.1-rc.3');
  for (const tag of ['v0.4.1', 'v0.4.1-rc.2', 'v0.4.2-rc.3', 'v0.4.1-rc.3/../x']) {
    const bad = rcPointer({ tag });
    assert.throws(() => parsePointer(bytesOf(bad), commentOf(bad), RC), /tag/, tag);
  }
});

test('parsePointer refuses more than MAX_SMALL_BYTES and bytes that are not JSON', () => {
  assert.throws(() => parsePointer(Buffer.alloc(MAX_SMALL_BYTES + 1, 0x20), POINTER_COMMENT, RELEASE), /too large/);
  assert.throws(() => parsePointer(Buffer.from('not json'), POINTER_COMMENT, RELEASE), /not JSON/);
  assert.throws(() => parsePointer(Buffer.from([0xff, 0xfe]), POINTER_COMMENT, RELEASE), /not JSON/);
});

test('a pointer may leave out either platform', () => {
  const doc = { ...POINTER, android: null };
  assert.equal(parsePointer(bytesOf(doc), commentOf(doc), RELEASE).android, null);
  assert.equal(newerThan(parsePointer(bytesOf(doc), commentOf(doc), RELEASE), { versionCode: 1 }, 'android'), false);
});

test('ARTIFACT_NAME takes only letters, digits, dot, underscore and dash', () => {
  assert.match(APPIMAGE, ARTIFACT_NAME);
  assert.doesNotMatch('a/b', ARTIFACT_NAME);
  assert.doesNotMatch('a b', ARTIFACT_NAME);
});

test('artifactSha256 requires the sums to be signed as <app> <doc.tag>', () => {
  const doc = parsePointer(fixture('latest.json'), POINTER_COMMENT, RELEASE);
  assert.equal(artifactSha256(SUMS, SUMS_COMMENT, doc, APPIMAGE), '1'.repeat(64));
  assert.equal(artifactSha256(SUMS, SUMS_COMMENT, doc, APK), '2'.repeat(64));
  for (const comment of ['phoenician-chat-app v0.4.0', 'tox-phoenician v0.4.1', 'phoenician-chat-app v0.4.1-rc.3', `${SUMS_COMMENT} `]) {
    assert.throws(() => artifactSha256(SUMS, comment, doc, APPIMAGE), /another release/, comment);
  }
  const rc = parsePointer(bytesOf(rcPointer()), commentOf(rcPointer()), RC);
  assert.equal(artifactSha256(SUMS, 'phoenician-chat-app v0.4.1-rc.3', rc, APPIMAGE), '1'.repeat(64));
  assert.throws(() => artifactSha256(SUMS, SUMS_COMMENT, rc, APPIMAGE), /another release/);
});

test('artifactSha256 refuses a name missing from the sums, listed twice, or unsafe', () => {
  const doc = parsePointer(fixture('latest.json'), POINTER_COMMENT, RELEASE);
  assert.throws(() => artifactSha256(SUMS, SUMS_COMMENT, doc, 'missing.AppImage'), /once/);
  assert.throws(() => artifactSha256(`${SUMS}${'4'.repeat(64)}  ${APPIMAGE}\n`, SUMS_COMMENT, doc, APPIMAGE), /once/);
  assert.throws(() => artifactSha256(SUMS, SUMS_COMMENT, doc, '../x'), /artifact name/);
  assert.equal(artifactSha256(`${'5'.repeat(64)} *${APPIMAGE}\n`, SUMS_COMMENT, doc, APPIMAGE), '5'.repeat(64));
});

test('newerThan on Linux compares the version, then the candidate', () => {
  const at = (version, candidate) => parsePointer(bytesOf({ ...POINTER, version, tag: `v${version}`, candidate }), commentOf({ ...POINTER, version }), RELEASE);
  assert.equal(newerThan(at('0.4.1', 3), { version: '0.4.1', candidate: 3 }, 'linux'), false);
  assert.equal(newerThan(at('0.4.1', 3), { version: '0.4.2', candidate: 0 }, 'linux'), false);
  assert.equal(newerThan(at('0.4.1', 3), { version: '0.4.1', candidate: 4 }, 'linux'), false);
  assert.equal(newerThan(at('0.4.1', 4), { version: '0.4.1', candidate: 3 }, 'linux'), true);
  assert.equal(newerThan(at('0.5.0', 1), { version: '0.4.9', candidate: 7 }, 'linux'), true);
  assert.equal(newerThan(at('0.10.0', 0), { version: '0.9.0' }, 'linux'), true);
  assert.equal(newerThan(at('0.4.1', 0), { version: '0.4.1' }, 'linux'), false);
  assert.equal(newerThan(at('0.4.1', 1), { version: '0.4.1' }, 'linux'), true);
});

test('newerThan: a release of rc.3 is not newer than installed rc.3, but rc.4 of that version is', () => {
  const release = parsePointer(fixture('latest.json'), POINTER_COMMENT, RELEASE);
  assert.equal(release.candidate, 3);
  assert.equal(newerThan(release, { version: '0.4.1', candidate: 3 }, 'linux'), false);
  const rc4 = rcPointer({ tag: 'v0.4.1-rc.4', candidate: 4 });
  assert.equal(newerThan(parsePointer(bytesOf(rc4), commentOf(rc4), RC), { version: '0.4.1', candidate: 3 }, 'linux'), true);
});

test('newerThan on Android compares versionCode', () => {
  const doc = parsePointer(fixture('latest.json'), POINTER_COMMENT, RELEASE);
  assert.equal(newerThan(doc, { versionCode: 40103 }, 'android'), false);
  assert.equal(newerThan(doc, { versionCode: 40104 }, 'android'), false);
  assert.equal(newerThan(doc, { versionCode: 40102 }, 'android'), true);
  assert.throws(() => newerThan(doc, { versionCode: 40102 }, 'windows'), /platform/);
  assert.throws(() => newerThan(doc, { version: '0.4.1', candidate: 100 }, 'linux'), /candidate/);
});

test('releaseBase gives the release directory or the candidate directory', () => {
  const release = parsePointer(fixture('latest.json'), POINTER_COMMENT, RELEASE);
  assert.equal(releaseBase('https://phoenician.chat/downloads/phoenician-chat-app/latest.json', release), 'https://phoenician.chat/downloads/phoenician-chat-app/v0.4.1/');
  const rc = parsePointer(bytesOf(rcPointer()), commentOf(rcPointer()), RC);
  assert.equal(releaseBase('https://phoenician.chat/downloads/rc/phoenician-chat-app/latest.json', rc), 'https://phoenician.chat/downloads/rc/phoenician-chat-app/v0.4.1-rc.3/');
  assert.throws(() => releaseBase('https://phoenician.chat/downloads/rc/phoenician-chat-app/latest.json', release), /does not match/);
  assert.throws(() => releaseBase('http://phoenician.chat/downloads/phoenician-chat-app/latest.json', release), /does not match/);
  assert.throws(() => releaseBase('https://phoenician.chat/downloads/tox-phoenician/latest.json', release), /does not match/);
});
