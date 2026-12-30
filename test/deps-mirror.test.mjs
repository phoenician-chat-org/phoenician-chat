import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const ENGINE = 'lib/phoenician-chat-engine';
const MIRROR = 'example-org/deps-mirror';

const shellToolsMissing = process.platform === 'win32' ? 'bash here may be the WSL launcher; the candidate build runs this test in WSL'
  : ['bash', 'git', 'tar', 'gzip', 'sha256sum'].find((tool) => spawnSync(tool, ['--version']).status !== 0);
const elfToolsMissing = shellToolsMissing || ['cc', 'readelf', 'ldd'].find((tool) => spawnSync(tool, ['--version']).status !== 0);

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const realGit = () => spawnSync('bash', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();

const FAKE_GH = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG/gh"
printf 'GH_REPO=%s\\n' "\${GH_REPO:-}" >> "$FAKE_LOG/gh-env"
if [ "$1 $2" = "auth status" ]; then exit 0; fi
[ "$1 $2" = "release download" ] || exit 64
shift 2; while [ $# -gt 0 ]; do case "$1" in --pattern) pattern=$2; shift 2 ;; --dir) dir=$2; shift 2 ;; *) shift ;; esac; done
cp "$FAKE_SERVE/$pattern" "$dir/$pattern"
`;

const FAKE_CURL = `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG/curl"
exit 22
`;

const gitWrapper = (git) => `#!/usr/bin/env bash
printf '%s\\n' "$*" >> "$FAKE_LOG/git"
for arg in "$@"; do [ "$arg" = fetch ] && { echo "git fetch is not allowed here" >&2; exit 1; }; done
exec "${git}" "$@"
`;

function sandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'app-deps-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const bin = path.join(dir, 'bin');
  const serve = path.join(dir, 'serve');
  const log = path.join(dir, 'log');
  const tree = path.join(dir, 'tree');
  for (const d of [bin, serve, log, tree]) fs.mkdirSync(d);
  const git = realGit();
  fs.writeFileSync(path.join(bin, 'gh'), FAKE_GH, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'curl'), FAKE_CURL, { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'git'), gitWrapper(git), { mode: 0o755 });
  const env = { ...process.env, PATH: `${bin}:${process.env.PATH}`, FAKE_LOG: log, FAKE_SERVE: serve, DEPS_REPO: MIRROR, PHOENICIAN_DEPS_CACHE: path.join(dir, 'cache') };
  delete env.GH_REPO;
  const calls = (tool) => {
    const file = path.join(log, tool);
    return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n').filter(Boolean) : [];
  };
  const copy = (rel, replace = (text) => text) => {
    const to = path.join(tree, rel);
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.writeFileSync(to, replace(fs.readFileSync(path.join(ROOT, rel), 'utf8')), { mode: 0o755 });
  };
  const write = (rel, text) => {
    fs.mkdirSync(path.dirname(path.join(tree, rel)), { recursive: true });
    fs.writeFileSync(path.join(tree, rel), text);
  };
  const serveFile = (name, bytes) => fs.writeFileSync(path.join(serve, name), bytes);
  const run = (rel, args = []) => spawnSync('bash', [path.join(tree, rel), ...args], { env, encoding: 'utf8', cwd: dir });
  const downloads = () => calls('gh').filter((line) => line.startsWith('release download')).map((line) => line.split(' '));
  copy(`${ENGINE}/scripts/deps.sh`);
  return { dir, tree, git, calls, downloads, copy, write, serveFile, run };
}

const repoOf = (argv) => argv[argv.indexOf('--repo') + 1];

function gitIn(git, dir, ...args) {
  const r = spawnSync(git, ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false',
    '-c', 'init.defaultBranch=main', ...args], { cwd: dir, encoding: 'utf8', env: { ...process.env, GIT_COMMITTER_DATE: '2026-12-18T07:19:37Z', GIT_AUTHOR_DATE: '2026-12-18T07:19:37Z' } });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function repoTar(git, dir, files) {
  fs.mkdirSync(dir, { recursive: true });
  gitIn(git, dir, 'init', '-q');
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
    fs.writeFileSync(path.join(dir, rel), text);
  }
  gitIn(git, dir, 'add', '-A');
  gitIn(git, dir, 'commit', '-q', '-m', 'fixture');
  const commit = gitIn(git, dir, 'rev-parse', 'HEAD');
  const tar = spawnSync(git, ['-C', dir, 'archive', '--format=tar', commit], { maxBuffer: 1 << 26 }).stdout;
  return { commit, tar, time: Number(gitIn(git, dir, 'log', '-1', '--format=%ct')) };
}

function tarGz(dir, top) {
  const r = spawnSync('tar', ['-czf', '-', '-C', dir, top], { maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, String(r.stderr));
  return r.stdout;
}

function fixtureTorBundle(dir) {
  const work = path.join(dir, 'bundle');
  const tor = path.join(work, 'tor');
  fs.mkdirSync(path.join(tor, 'pluggable_transports'), { recursive: true });
  fs.mkdirSync(path.join(work, 'docs'));
  fs.writeFileSync(path.join(work, 'main.c'), 'int main(void) { return 0; }\n');
  for (const program of ['tor/tor', 'tor/pluggable_transports/lyrebird']) {
    const r = spawnSync('cc', ['-o', path.join(work, program), path.join(work, 'main.c')], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  }
  for (const lib of ['libcrypto.so.3', 'libssl.so.3', 'libevent-2.1.so.7']) fs.writeFileSync(path.join(tor, lib), `${lib}\n`);
  fs.writeFileSync(path.join(tor, 'pluggable_transports/pt_config.json'), JSON.stringify({ bridges: builtInBridges() }));
  for (const doc of ['tor.txt', 'openssl.txt', 'libevent.txt', 'lyrebird.txt']) fs.writeFileSync(path.join(work, 'docs', doc), `${doc}\n`);
  const r = spawnSync('tar', ['-czf', '-', '-C', work, 'tor', 'docs'], { maxBuffer: 1 << 26 });
  assert.equal(r.status, 0, String(r.stderr));
  return r.stdout;
}

function builtInBridges() {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e',
    `const { BUILT_IN_BRIDGES } = await import(${JSON.stringify(new URL('../src/tor/bridges.js', import.meta.url).href)}); process.stdout.write(JSON.stringify(BUILT_IN_BRIDGES));`], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('fetch-tor.sh takes the pinned bundle from the deps-mirror release tor-<version> and installs build/tor without curl', { skip: elfToolsMissing }, (t) => {
  const box = sandbox(t);
  const bundle = fixtureTorBundle(box.dir);
  const pin = fs.readFileSync(path.join(ROOT, 'scripts/tor-pin.sh'), 'utf8');
  const version = /^TOR_BROWSER_VERSION=(\S+)$/m.exec(pin)[1];
  box.serveFile(`tor-expert-bundle-linux-x86_64-${version}.tar.gz`, bundle);
  box.copy('scripts/fetch-tor.sh');
  box.copy('scripts/tor-pin.sh', (text) => text.replace(/^TOR_LINUX_SHA256=.*$/m, `TOR_LINUX_SHA256=${sha256(bundle)}`));
  box.copy('src/tor/bridges.js');
  const dest = path.join(box.dir, 'out');
  const r = box.run('scripts/fetch-tor.sh', [dest]);
  assert.equal(r.status, 0, r.stderr);
  for (const file of ['tor', 'lyrebird', 'libcrypto.so.3', 'libssl.so.3', 'libevent-2.1.so.7', 'docs/tor.txt', 'docs/lyrebird.txt']) {
    assert.ok(fs.existsSync(path.join(dest, file)), file);
  }
  assert.equal(fs.readFileSync(path.join(dest, 'SOURCE'), 'utf8'), `${version} ${sha256(bundle)}\n`);
  const downloads = box.downloads();
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0][2], `tor-${version}`);
  assert.equal(repoOf(downloads[0]), MIRROR);
  assert.deepEqual(box.calls('curl'), []);
});

test('fetch-tor.sh stops when the mirrored bundle does not match the pin, and installs nothing', { skip: elfToolsMissing }, (t) => {
  const box = sandbox(t);
  const bundle = fixtureTorBundle(box.dir);
  const version = /^TOR_BROWSER_VERSION=(\S+)$/m.exec(fs.readFileSync(path.join(ROOT, 'scripts/tor-pin.sh'), 'utf8'))[1];
  box.serveFile(`tor-expert-bundle-linux-x86_64-${version}.tar.gz`, bundle);
  box.copy('scripts/fetch-tor.sh');
  box.copy('scripts/tor-pin.sh', (text) => text.replace(/^TOR_LINUX_SHA256=.*$/m, `TOR_LINUX_SHA256=${'0'.repeat(64)}`));
  box.copy('src/tor/bridges.js');
  const dest = path.join(box.dir, 'out');
  const r = box.run('scripts/fetch-tor.sh', [dest]);
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(dest), false);
  assert.deepEqual(box.calls('curl'), []);
});

const OPENSSL_VERSION = '9.9.9';

function torSourceFixture(t) {
  const box = sandbox(t);
  const repos = path.join(box.dir, 'repos');
  const tor = repoTar(box.git, path.join(repos, 'tor'), { 'src/or/main.c': 'int main;\n', LICENSE: 'tor\n' });
  const libevent = repoTar(box.git, path.join(repos, 'libevent'), { 'event.c': 'int event;\n' });
  const recipe = repoTar(box.git, path.join(repos, 'tor-browser-build'), { 'projects/tor/config': 'version: 1\n' });
  const entries = [
    ['tor', 'https://example.invalid/tor.git', 'tor-0.0.1', tor],
    ['libevent', 'https://example.invalid/libevent.git', 'release-0.0.1', libevent],
    ['tor-browser-build', 'https://example.invalid/tor-browser-build.git', '$TOR_BUILD_TAG', recipe],
  ];
  for (const [dep, , , repo] of entries) box.serveFile(`${dep}-${repo.commit}.tar`, repo.tar);
  const opensslDir = path.join(box.dir, 'openssl-src');
  fs.mkdirSync(path.join(opensslDir, `openssl-${OPENSSL_VERSION}`), { recursive: true });
  fs.writeFileSync(path.join(opensslDir, `openssl-${OPENSSL_VERSION}`, 'README.md'), 'openssl\n');
  const openssl = tarGz(opensslDir, `openssl-${OPENSSL_VERSION}`);
  box.serveFile(`openssl-${OPENSSL_VERSION}.tar.gz`, openssl);
  box.copy('scripts/package-tor-source.sh');
  box.write('scripts/tor-pin.sh', [
    'TOR_BROWSER_VERSION=0.0.1',
    'TOR_BUILD_TAG="tbb-$TOR_BROWSER_VERSION-build1"',
    `TOR_OPENSSL_VERSION=${OPENSSL_VERSION}`,
    'TOR_OPENSSL_FILE="openssl-$TOR_OPENSSL_VERSION.tar.gz"',
    'TOR_OPENSSL_URL="https://example.invalid/openssl/$TOR_OPENSSL_FILE"',
    `TOR_OPENSSL_SHA256=${sha256(openssl)}`,
    'TOR_SOURCES=(',
    ...entries.map(([dep, url, ref, repo]) => `  "${dep} ${url} ${ref} ${repo.commit} ${sha256(repo.tar)}"`),
    ')',
    '',
  ].join('\n'));
  return { box, tor, libevent, recipe, openssl };
}

const TOR_ARCHIVE = 'tor-expert-bundle-0.0.1-source';

test('package-tor-source.sh builds the archive from the mirror\'s source tars and OpenSSL in TOR_SOURCES order, without git fetch or curl', { skip: shellToolsMissing }, (t) => {
  const { box, tor, libevent, recipe, openssl } = torSourceFixture(t);
  const dist = path.join(box.dir, 'dist');
  const r = box.run('scripts/package-tor-source.sh', [dist]);
  assert.equal(r.status, 0, r.stderr);
  const archive = path.join(dist, `${TOR_ARCHIVE}.tar.gz`);
  const sources = spawnSync('tar', ['-xzOf', archive, `${TOR_ARCHIVE}/SOURCES`], { encoding: 'utf8' }).stdout.split('\n');
  assert.deepEqual(sources.slice(1), [
    `tor https://example.invalid/tor.git tor-0.0.1 ${tor.commit}`,
    `libevent https://example.invalid/libevent.git release-0.0.1 ${libevent.commit}`,
    `tor-browser-build https://example.invalid/tor-browser-build.git tbb-0.0.1-build1 ${recipe.commit}`,
    `openssl https://example.invalid/openssl/openssl-${OPENSSL_VERSION}.tar.gz sha256:${sha256(openssl)}`,
    '',
  ]);
  const files = spawnSync('tar', ['-tzf', archive], { encoding: 'utf8' }).stdout.split('\n');
  for (const rel of ['tor/src/or/main.c', 'tor/LICENSE', 'libevent/event.c', 'tor-browser-build/projects/tor/config', 'openssl/README.md']) {
    assert.ok(files.includes(`${TOR_ARCHIVE}/${rel}`), rel);
  }
  const first = spawnSync('tar', ['-tvzf', archive, '--full-time'], { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } }).stdout.split('\n')[0];
  assert.ok(first.includes(new Date(tor.time * 1000).toISOString().replace('T', ' ').slice(0, 19)), first);
  assert.equal(box.calls('git').filter((line) => line.split(' ').includes('fetch')).length, 0);
  assert.deepEqual(box.calls('curl'), []);
  assert.deepEqual(box.downloads().map((argv) => argv[2]),
    [`src-tor-${tor.commit}`, `src-libevent-${libevent.commit}`, `src-tor-browser-build-${recipe.commit}`, `openssl-${OPENSSL_VERSION}`]);
  assert.ok(box.downloads().every((argv) => repoOf(argv) === MIRROR));
  const again = path.join(box.dir, 'again');
  assert.equal(box.run('scripts/package-tor-source.sh', [again]).status, 0);
  assert.ok(fs.readFileSync(archive).equals(fs.readFileSync(path.join(again, `${TOR_ARCHIVE}.tar.gz`))));
});

test('package-tor-source.sh stops when a mirrored source tar does not match its pinned sha256', { skip: shellToolsMissing }, (t) => {
  const { box, libevent } = torSourceFixture(t);
  box.serveFile(`libevent-${libevent.commit}.tar`, Buffer.from('not the pinned tar\n'));
  const dist = path.join(box.dir, 'dist');
  const r = box.run('scripts/package-tor-source.sh', [dist]);
  assert.notEqual(r.status, 0);
  assert.equal(fs.existsSync(path.join(dist, `${TOR_ARCHIVE}.tar.gz`)), false);
  assert.deepEqual(box.calls('curl'), []);
});

test('the Android libnode wrapper fetches libnode-<key> from the deps-mirror, never from a driver repo', { skip: shellToolsMissing }, (t) => {
  const box = sandbox(t);
  for (const rel of ['android/scripts/libnode.sh', `${ENGINE}/android/scripts/libnode.sh`, `${ENGINE}/android/scripts/toolchain.sh`, `${ENGINE}/android/scripts/build-node.sh`]) box.copy(rel);
  const key = spawnSync('bash', [path.join(box.tree, 'android/scripts/libnode.sh'), 'key'], { encoding: 'utf8' }).stdout.trim();
  assert.match(key, /^[0-9a-f]{16}$/);
  const staging = path.join(box.dir, 'libnode');
  fs.mkdirSync(path.join(staging, 'arm64-v8a/lib'), { recursive: true });
  fs.writeFileSync(path.join(staging, 'arm64-v8a/lib/libnode.so'), 'fixture libnode\n');
  fs.writeFileSync(path.join(staging, 'arm64-v8a/VERSION'), 'v0.0.1\n');
  const file = `libnode-arm64-v8a-${key}.tar.gz`;
  const tarball = tarGz(staging, 'arm64-v8a');
  box.serveFile(file, tarball);
  box.write(`${ENGINE}/android/libnode.sha256`, `${sha256(tarball)}  ${file}\n`);
  const r = box.run('android/scripts/libnode.sh', ['fetch', 'arm64-v8a']);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(fs.readFileSync(path.join(box.tree, 'android/build/node/arm64-v8a/lib/libnode.so'), 'utf8'), 'fixture libnode\n');
  const downloads = box.downloads();
  assert.equal(downloads.length, 1);
  assert.equal(downloads[0][2], `libnode-${key}`);
  assert.equal(repoOf(downloads[0]), MIRROR);
  for (const line of [...box.calls('gh'), ...box.calls('curl')]) assert.doesNotMatch(line, /tox-phoenician|simplex-phoenician|phoenician-chat-app/);
  assert.ok(box.calls('gh-env').every((line) => line === 'GH_REPO='));
});
