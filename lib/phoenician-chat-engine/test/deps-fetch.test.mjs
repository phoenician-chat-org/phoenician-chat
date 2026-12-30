import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tempDirSync } from './helpers.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const DEPS_SH = path.join(ROOT, 'scripts/deps.sh');
const MIRROR = 'example-org/deps-mirror';

const shellToolsMissing = process.platform === 'win32' ? 'bash here may be the WSL launcher; the candidate build runs this test in WSL'
  : ['bash', 'git', 'tar', 'sha256sum'].find((tool) => spawnSync(tool, ['--version']).status !== 0);

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG/gh"
if [ "$1 $2" = "auth status" ]; then [ "\${FAKE_GH_AUTH:-ok}" = ok ]; exit; fi
[ "$1 $2" = "release download" ] || exit 64
[ -z "\${FAKE_GH_FAIL:-}" ] || { echo "release not found" >&2; exit 1; }
shift 2; while [ $# -gt 0 ]; do case "$1" in --pattern) pattern=$2; shift 2 ;; --dir) dir=$2; shift 2 ;; *) shift ;; esac; done
cp "$FAKE_SERVE/$pattern" "$dir/$pattern"
`;

const FAKE_CURL = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG/curl"
url="\${!#}"
while [ $# -gt 0 ]; do case "$1" in -o) out=$2; shift 2 ;; *) shift ;; esac; done
[ -z "\${FAKE_CURL_FAIL:-}" ] || exit 22
cp "$FAKE_SERVE/\${url##*/}" "$out"
`;

function sandbox() {
  const dir = tempDirSync('deps-fetch-');
  const bin = path.join(dir, 'bin');
  const serve = path.join(dir, 'serve');
  const log = path.join(dir, 'log');
  const cache = path.join(dir, 'cache');
  for (const d of [bin, serve, log]) fs.mkdirSync(d);
  fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), FAKE_CURL, { mode: 0o755 });
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    FAKE_LOG: log,
    FAKE_SERVE: serve,
    DEPS_REPO: MIRROR,
    PHOENICIAN_DEPS_CACHE: cache,
  };
  delete env.FAKE_GH_AUTH;
  delete env.FAKE_GH_FAIL;
  delete env.FAKE_CURL_FAIL;
  const calls = (tool) => {
    const file = path.join(log, tool);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  };
  const run = (script, args = [], extraEnv = {}) =>
    spawnSync('bash', ['-c', script, 'bash', ...args], { env: { ...env, ...extraEnv }, encoding: 'utf8' });
  const fetch = (args, extraEnv) => run(`set -euo pipefail; source "${DEPS_SH}"; deps_fetch "$@"`, args, extraEnv);
  const serveFile = (name, bytes) => fs.writeFileSync(path.join(serve, name), bytes);
  const filesUnder = (d) => (fs.existsSync(d) ? fs.readdirSync(d, { recursive: true }).filter((f) => fs.statSync(path.join(d, f)).isFile()) : []);
  return { dir, cache, calls, run, fetch, serveFile, filesUnder };
}

function assertOnlyMirrorUrls(box) {
  for (const line of box.calls('curl')) {
    const urls = line.split(' ').filter((arg) => /^[a-z]+:\/\//.test(arg));
    for (const url of urls) assert.ok(url.startsWith(`https://github.com/${MIRROR}/releases/download/`), url);
  }
}

const FILE = 'node-v1.2.3.tar.xz';
const BYTES = Buffer.from('pinned node source\n');
const SUM = sha256(BYTES);

test('a cache hit prints the cached path and calls neither gh nor curl', { skip: shellToolsMissing }, () => {
  const box = sandbox();
  const cached = path.join(box.cache, SUM, FILE);
  fs.mkdirSync(path.dirname(cached), { recursive: true });
  fs.writeFileSync(cached, BYTES);
  const r = box.fetch(['node', '1.2.3', FILE, SUM]);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), cached);
  assert.deepEqual(box.calls('gh'), []);
  assert.deepEqual(box.calls('curl'), []);
});

test('a miss with gh signed in downloads once from the mirror release <dep>-<version> into the cache', { skip: shellToolsMissing }, () => {
  const box = sandbox();
  box.serveFile(FILE, BYTES);
  const r = box.fetch(['node', '1.2.3', FILE, SUM]);
  assert.equal(r.status, 0, r.stderr);
  const printed = r.stdout.trim();
  assert.deepEqual(fs.readFileSync(printed), BYTES);
  assert.ok(printed.startsWith(box.cache));
  const downloads = box.calls('gh').filter((line) => line.startsWith('release download'));
  assert.equal(downloads.length, 1);
  const argv = downloads[0].split(' ');
  assert.equal(argv[2], 'node-1.2.3');
  assert.equal(argv[argv.indexOf('--repo') + 1], MIRROR);
  assert.deepEqual(box.calls('curl'), []);
  const again = box.fetch(['node', '1.2.3', FILE, SUM]);
  assert.equal(again.stdout.trim(), printed);
  assert.equal(box.calls('gh').filter((line) => line.startsWith('release download')).length, 1);
});

test('a download whose sha256 does not match fails and leaves nothing in the cache', { skip: shellToolsMissing }, () => {
  const box = sandbox();
  box.serveFile(FILE, Buffer.from('swapped bytes\n'));
  for (const auth of ['ok', 'none']) {
    const r = box.fetch(['node', '1.2.3', FILE, SUM], { FAKE_GH_AUTH: auth });
    assert.notEqual(r.status, 0);
    assert.equal(r.stdout, '');
    assert.deepEqual(box.filesUnder(box.cache), []);
    assert.deepEqual(fs.readdirSync(box.cache), []);
  }
  assertOnlyMirrorUrls(box);
});

test('a cached file with the wrong bytes is fetched again', { skip: shellToolsMissing }, () => {
  const box = sandbox();
  const cached = path.join(box.cache, SUM, FILE);
  fs.mkdirSync(path.dirname(cached), { recursive: true });
  fs.writeFileSync(cached, 'damaged');
  box.serveFile(FILE, BYTES);
  const r = box.fetch(['node', '1.2.3', FILE, SUM]);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(cached), BYTES);
});

test('with gh signed in, a failing download stops, names the sha256 and never tries curl', { skip: shellToolsMissing }, () => {
  const box = sandbox();
  box.serveFile(FILE, BYTES);
  const r = box.fetch(['node', '1.2.3', FILE, SUM], { FAKE_GH_FAIL: '1' });
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, new RegExp(SUM));
  assert.deepEqual(box.calls('curl'), []);
  assert.deepEqual(box.filesUnder(box.cache), []);
});

test('without a gh login, one curl call on the mirror\'s public download URL and nothing else', { skip: shellToolsMissing }, () => {
  const box = sandbox();
  box.serveFile(FILE, BYTES);
  const r = box.fetch(['node', '1.2.3', FILE, SUM], { FAKE_GH_AUTH: 'none' });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(fs.readFileSync(r.stdout.trim()), BYTES);
  assert.equal(box.calls('curl').length, 1);
  assert.ok(box.calls('curl')[0].endsWith(` https://github.com/${MIRROR}/releases/download/node-1.2.3/${FILE}`));
  assert.deepEqual(box.calls('gh').filter((line) => line.startsWith('release')), []);
  assertOnlyMirrorUrls(box);

  const failing = box.fetch(['node', '9.9.9', FILE, sha256(Buffer.from('other'))], { FAKE_GH_AUTH: 'none', FAKE_CURL_FAIL: '1' });
  assert.notEqual(failing.status, 0);
  assert.match(failing.stderr, new RegExp(sha256(Buffer.from('other'))));
});

test('deps_fetch refuses a malformed sha256 or a file name with a path before any download', { skip: shellToolsMissing }, () => {
  const box = sandbox();
  for (const args of [['node', '1', FILE, 'abc'], ['node', '1', '../x', SUM], ['node', '1', 'a/b', SUM]]) {
    assert.notEqual(box.fetch(args).status, 0, args.join(' '));
  }
  assert.deepEqual(box.calls('gh'), []);
  assert.deepEqual(box.calls('curl'), []);
});

test('deps_tar_mtime of a git archive is the commit time', { skip: shellToolsMissing }, () => {
  const box = sandbox();
  const repo = path.join(box.dir, 'repo');
  fs.mkdirSync(repo);
  const git = (...args) => {
    const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
      '-c', 'init.defaultBranch=main', ...args], { cwd: repo, encoding: 'utf8',
      env: { ...process.env, GIT_COMMITTER_DATE: '2024-03-05T06:07:08+05:00', GIT_AUTHOR_DATE: '2001-01-01T00:00:00Z' } });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  git('init', '-q');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src/a.c'), 'int a;\n');
  git('add', '.');
  git('commit', '-q', '-m', 'x');
  const tar = path.join(box.dir, 'repo.tar');
  git('archive', '--format=tar', '-o', tar, 'HEAD');
  const r = box.run(`set -euo pipefail; source "${DEPS_SH}"; deps_tar_mtime "$1"`, [tar], { TZ: 'America/Los_Angeles' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout.trim(), git('log', '-1', '--format=%ct'));
});

function engineCopy(box) {
  const root = path.join(box.dir, 'engine');
  for (const rel of ['scripts/deps.sh', 'android/scripts/toolchain.sh', 'android/scripts/build-node.sh', 'android/scripts/libnode.sh']) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.copyFileSync(path.join(ROOT, rel), path.join(root, rel));
  }
  return root;
}

test('toolchain fetch links $CACHE/dl/<file> to the mirror copy', { skip: shellToolsMissing }, () => {
  const box = sandbox();
  const root = engineCopy(box);
  const buildCache = path.join(box.dir, 'build-cache');
  box.serveFile(FILE, BYTES);
  const r = box.run(`source "${root}/android/scripts/toolchain.sh"; fetch node 1.2.3 "$1" "$2"`, [FILE, SUM],
    { ANDROID_BUILD_CACHE: buildCache });
  assert.equal(r.status, 0, r.stderr);
  const link = path.join(buildCache, 'dl', FILE);
  assert.ok(fs.lstatSync(link).isSymbolicLink());
  assert.deepEqual(fs.readFileSync(link), BYTES);
  assert.deepEqual(box.calls('curl'), []);
  const bad = box.run(`source "${root}/android/scripts/toolchain.sh"; fetch node 1.2.3 other.tar.xz "$1"`, [SUM],
    { ANDROID_BUILD_CACHE: buildCache, FAKE_GH_FAIL: '1' });
  assert.notEqual(bad.status, 0);
  assert.ok(!fs.existsSync(path.join(buildCache, 'dl', 'other.tar.xz')));
});

test('libnode.sh fetch takes release libnode-<key> from the mirror, checked against libnode.sha256', { skip: shellToolsMissing }, () => {
  const box = sandbox();
  const root = engineCopy(box);
  const libnode = path.join(root, 'android/scripts/libnode.sh');
  const key = spawnSync('bash', [libnode, 'key'], { encoding: 'utf8' }).stdout.trim();
  assert.match(key, /^[0-9a-f]{16}$/);
  const staged = path.join(box.dir, 'staged');
  fs.mkdirSync(path.join(staged, 'arm64-v8a'), { recursive: true });
  fs.writeFileSync(path.join(staged, 'arm64-v8a/VERSION'), '1.2.3\n');
  const file = `libnode-arm64-v8a-${key}.tar.gz`;
  assert.equal(spawnSync('tar', ['-czf', path.join(box.dir, 'serve', file), '-C', staged, 'arm64-v8a']).status, 0);
  const tarball = fs.readFileSync(path.join(box.dir, 'serve', file));
  fs.mkdirSync(path.join(root, 'android'), { recursive: true });
  fs.writeFileSync(path.join(root, 'android/libnode.sha256'), `${sha256(tarball)}  ${file}\n`);

  const r = box.run(`"${libnode}" fetch arm64-v8a`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(root, 'android/build/node/arm64-v8a/VERSION'), 'utf8'), '1.2.3\n');
  const downloads = box.calls('gh').filter((line) => line.startsWith('release download'));
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0].split(' ')[2], `libnode-${key}`);
  assert.ok(downloads[0].includes(`--repo ${MIRROR}`));
  assert.deepEqual(box.calls('curl'), []);

  fs.writeFileSync(path.join(root, 'android/libnode.sha256'), `${sha256(Buffer.from('other'))}  ${file}\n`);
  fs.rmSync(path.join(root, 'android/build'), { recursive: true });
  const mismatch = box.run(`"${libnode}" fetch arm64-v8a`);
  assert.notEqual(mismatch.status, 0);
  assert.ok(!fs.existsSync(path.join(root, 'android/build/node/arm64-v8a')));
});
