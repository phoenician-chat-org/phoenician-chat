export const MAX_SMALL_BYTES = 16 * 1024;
export const MAX_ARTIFACT_BYTES = 500 * 1024 * 1024;
export const ARTIFACT_NAME = /^[A-Za-z0-9._-]+$/;
export const POINTER_CHANNELS = Object.freeze(['release', 'rc']);
export const POINTER_FILE = 'latest.json';

const VERSION = /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$/;
const RC_TAG = /^v(.+)-rc\.(0|[1-9][0-9]?)$/;
const APP = /^[a-z0-9][a-z0-9-]*$/;
const SUMS_LINE = /^([0-9a-f]{64}) [ *](.+)$/;
const MAX_CANDIDATE = 99;
const POINTER_KEYS = Object.freeze(['v', 'app', 'channel', 'tag', 'version', 'candidate', 'seq', 'published', 'linux', 'android']);

function refuse(what) {
  throw new Error(`update pointer: ${what}`);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
}

export function isArtifactName(name) {
  return typeof name === 'string' && name.length <= 255 && ARTIFACT_NAME.test(name) && !name.startsWith('.') && !name.includes('..');
}

function checkSize(size) {
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_ARTIFACT_BYTES) refuse('bad size');
}

function checkArtifact(artifact, keys) {
  if (artifact === null) return null;
  if (!isPlainObject(artifact) || Object.keys(artifact).sort().join() !== [...keys].sort().join()) refuse('bad artifact');
  if (!isArtifactName(artifact.name)) refuse('bad artifact name');
  checkSize(artifact.size);
  if ('versionCode' in artifact && (!Number.isSafeInteger(artifact.versionCode) || artifact.versionCode < 1)) refuse('bad versionCode');
  return Object.freeze({ ...artifact });
}

export const pointerCommentOf = ({ app, channel, seq, version }) => `update ${app} ${channel} seq ${seq} v${version}`;

function checkTag(doc) {
  if (doc.channel === 'release') {
    if (doc.tag !== `v${doc.version}`) refuse('the tag does not match the version');
    return;
  }
  const match = typeof doc.tag === 'string' ? RC_TAG.exec(doc.tag) : null;
  if (!match || match[1] !== doc.version || Number(match[2]) !== doc.candidate) refuse('the tag does not match the version');
}

export function parsePointer(bytes, trustedComment, { app, channel }) {
  if (!APP.test(app) || !POINTER_CHANNELS.includes(channel)) throw new TypeError('update pointer: bad app or channel');
  if (!(bytes instanceof Uint8Array) || bytes.length > MAX_SMALL_BYTES) refuse('too large');
  let doc;
  try {
    doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
  } catch {
    refuse('not JSON');
  }
  if (!isPlainObject(doc) || Object.keys(doc).sort().join() !== [...POINTER_KEYS].sort().join()) refuse('bad fields');
  if (doc.v !== 1) refuse('unknown version');
  if (doc.app !== app || doc.channel !== channel) refuse('another app or channel');
  if (typeof doc.version !== 'string' || !VERSION.test(doc.version)) refuse('bad version');
  if (!Number.isSafeInteger(doc.candidate) || doc.candidate < 0 || doc.candidate > MAX_CANDIDATE) refuse('bad candidate');
  if (!Number.isSafeInteger(doc.seq) || doc.seq < 1) refuse('bad seq');
  if (typeof doc.published !== 'string' || Number.isNaN(Date.parse(doc.published))) refuse('bad published date');
  checkTag(doc);
  if (trustedComment !== pointerCommentOf(doc)) refuse('the trusted comment does not match');
  const linux = checkArtifact(doc.linux, ['name', 'size']);
  const android = checkArtifact(doc.android, ['name', 'size', 'versionCode']);
  return Object.freeze({ ...doc, linux, android });
}

function versionNumbers(version) {
  const match = typeof version === 'string' ? VERSION.exec(version) : null;
  if (!match) throw new TypeError('update pointer: bad installed version');
  return match.slice(1).map(Number);
}

function compareVersions(a, b) {
  const left = versionNumbers(a);
  const right = versionNumbers(b);
  for (let i = 0; i < 3; i += 1) if (left[i] !== right[i]) return left[i] - right[i];
  return 0;
}

export function newerThan(doc, installed, platform) {
  if (platform === 'linux') {
    const installedCandidate = installed.candidate ?? 0;
    if (!Number.isSafeInteger(installedCandidate) || installedCandidate < 0 || installedCandidate > MAX_CANDIDATE) throw new TypeError('update pointer: bad installed candidate');
    const byVersion = compareVersions(doc.version, installed.version);
    return doc.linux !== null && (byVersion > 0 || (byVersion === 0 && doc.candidate > installedCandidate));
  }
  if (platform === 'android') {
    if (!Number.isSafeInteger(installed.versionCode)) throw new TypeError('update pointer: bad installed versionCode');
    return doc.android !== null && doc.android.versionCode > installed.versionCode;
  }
  throw new TypeError('update pointer: unknown platform');
}

export function artifactSha256(sumsText, sumsTrusted, doc, name) {
  if (sumsTrusted !== `${doc.app} ${doc.tag}`) refuse('the sums are signed for another release');
  if (!isArtifactName(name)) refuse('bad artifact name');
  const hashes = [];
  for (const line of String(sumsText).split(/\r?\n/)) {
    const match = SUMS_LINE.exec(line);
    if (match && match[2] === name) hashes.push(match[1]);
  }
  if (hashes.length !== 1) refuse('the sums do not list the artifact once');
  return hashes[0];
}

export function releaseBase(pointerUrl, doc) {
  const url = new URL(pointerUrl);
  const tail = doc.channel === 'rc' ? `/downloads/rc/${doc.app}/${POINTER_FILE}` : `/downloads/${doc.app}/${POINTER_FILE}`;
  if (url.protocol !== 'https:' || url.search || url.hash || !url.pathname.endsWith(tail)) refuse('the pointer URL does not match the pointer');
  const directory = doc.channel === 'rc' ? doc.tag : `v${doc.version}`;
  return new URL(`${url.pathname.slice(0, -POINTER_FILE.length)}${directory}/`, url.origin).href;
}
