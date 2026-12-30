import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT } from '../android/assets.mjs';
import { publicTextProblems } from '../lib/phoenician-chat-engine/lib/phoenician-core/test/helpers/public-text.mjs';

const ENGINE = 'lib/phoenician-chat-engine/';
const CORE = `${ENGINE}lib/phoenician-core/`;
const TOX = 'lib/tox-phoenician/';
const SIMPLEX = 'lib/simplex-phoenician/';
const DRIVER_CORES = [TOX, SIMPLEX].map((repo) => `${repo}${CORE}`);
const escape = (prefix) => prefix.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

const ALLOW = [
  /^(package\.json|package-lock\.json|README\.md|SECURITY\.md|LICENSE|COPYRIGHT|THIRD-PARTY-NOTICES\.md|NotoSansPhoenician-OFL\.txt|BUILDING\.md)$/,
  /^(src|terminal|desktop|scripts|packaging|art|keys|docs|test)\//,
  /^android\/(?!\.gitignore$)/,
  /^fastlane\/metadata\/android\/en-US\/images\/phoneScreenshots\/\d+\.png$/,
  /^lib\/phoenician-chat-engine\/(\.gitattributes|README\.md|LICENSE|COPYRIGHT|THIRD-PARTY-NOTICES\.md|package\.json|scripts\/deps\.sh)$/,
  /^lib\/phoenician-chat-engine\/(src|desktop|terminal|docs|test)\//,
  /^lib\/phoenician-chat-engine\/android\/(?!\.gitignore$)/,
  new RegExp(`^${escape(CORE)}(README\\.md|SECURITY\\.md|REFINEMENTS\\.md|package-lock\\.json)$`),
  new RegExp(`^${escape(CORE)}(icons|docs|formal|test)/`),
  ...[CORE, ...DRIVER_CORES].flatMap((core) => [
    new RegExp(`^${escape(core)}(LICENSE|COPYRIGHT|package\\.json)$`),
    new RegExp(`^${escape(core)}(js|css|fonts|node)/`),
  ]),
  /^lib\/(tox|simplex)-phoenician\/(LICENSE|COPYRIGHT|THIRD-PARTY-NOTICES\.md|package\.json|docs\/DESIGN\.md)$/,
  /^lib\/(tox|simplex)-phoenician\/(src|native)\//,
  /^lib\/tox-phoenician\/lib\/c-toxcore\//,
];

export const DRIVER_TESTS = Object.freeze([
  ...['addon-path-reload', 'address', 'proxy', 'savedata', 'wire-fixtures'].map((name) => `${TOX}test/tox/${name}.test.mjs`),
  ...['addon-path-reload', 'binding', 'binding-start', 'notifier', 'proxy', 'room-database', 'wire-fixtures']
    .map((name) => `${SIMPLEX}test/simplex/${name}.test.mjs`),
]);

const DRIVER_TEST_INPUTS = [
  ...['chunked-message', 'group', 'handshake', 'image', 'reaction'].map((name) => `${TOX}test/fixtures/wire/${name}.json`),
  ...['chunked-message', 'group', 'handshake', 'image'].map((name) => `${SIMPLEX}test/fixtures/wire/${name}.json`),
  ...['ca.pem', 'leaf.key', 'leaf.pem', 'other-ca.pem'].map((name) => `${SIMPLEX}test/fixtures/relay/${name}`),
  `${SIMPLEX}test/helpers/fakeRelay.mjs`,
];

const DRIVER_FILES = new Set([
  ...DRIVER_TESTS, ...DRIVER_TEST_INPUTS,
  `${TOX}NotoSansPhoenician-OFL.txt`,
  `${TOX}scripts/smoke-package.mjs`, `${TOX}scripts/update-nodes.mjs`,
  `${SIMPLEX}NotoSansPhoenician-OFL.txt`,
  `${SIMPLEX}android/scripts/fetch-libsimplex.sh`,
  `${SIMPLEX}scripts/fetch-libsimplex.sh`, `${SIMPLEX}scripts/package-upstream-source.sh`,
  `${SIMPLEX}scripts/libsimplex-pin.sh`, `${SIMPLEX}scripts/upstream-sources.txt`, `${SIMPLEX}${ENGINE}scripts/deps.sh`,
  `${SIMPLEX}scripts/smoke-electron.mjs`, `${SIMPLEX}scripts/smoke-package.mjs`,
]);

export const NOT_SHIPPED = new Set([
  `${CORE}test/helpers/private-names.json`,
]);

const DENY = /(^|\/)(CLAUDE\.md|THREAT_MODEL\.md|VULN-FINDINGS[^/]*)$|(^|\/)(\.claude|\.github|\.vscode)\//;

export const REQUIRED_SOURCE = Object.freeze([
  'LICENSE', 'COPYRIGHT', 'THIRD-PARTY-NOTICES.md', 'BUILDING.md', 'scripts/build-native.sh', 'scripts/fetch-libsimplex.sh',
  'scripts/fetch-tor.sh', 'scripts/tor-pin.sh', 'scripts/package-tor-source.sh', 'scripts/package-toxcore-source.sh', 'packaging/deb/after-install.tpl', 'packaging/deb/after-remove.tpl', 'android/scripts/fetch-tor.sh', 'keys/tor-browser-developers.asc', 'keys/apt-repo.asc', 'src/tor/bridges.js',
  'android/gradlew', 'android/scripts/build-native.sh', 'android/scripts/candidate-res.mjs',
  'lib/phoenician-chat-engine/src/engine/engine.js', 'lib/phoenician-chat-engine/android/app/build.gradle.kts',
  `${CORE}js/core/message.js`, `${CORE}README.md`, `${CORE}docs/v6-handshake.md`, `${CORE}formal/README.md`, `${CORE}test/core/message.test.mjs`,
  'lib/tox-phoenician/native/addon.c', 'lib/tox-phoenician/lib/c-toxcore/LICENSE',
  'lib/simplex-phoenician/native/addon.c', 'lib/simplex-phoenician/scripts/fetch-libsimplex.sh',
  'lib/phoenician-chat-engine/scripts/deps.sh', 'lib/simplex-phoenician/scripts/libsimplex-pin.sh', 'android/scripts/libnode.sh',
]);

export function isSourceFile(rel) {
  return (DRIVER_FILES.has(rel) || ALLOW.some((re) => re.test(rel))) && !NOT_SHIPPED.has(rel) && !DENY.test(rel);
}

const BUILD_OUTPUT = new Set(['build', 'dist', 'node_modules', '.git']);
const TRACKED_IN_BUILD = ['lib/tox-phoenician/lib/c-toxcore/build/Makefile.am'];

function git(cwd, args, input = '') {
  return execFileSync('git', ['--no-optional-locks', '-c', 'core.filemode=false', '-c', 'core.autocrlf=true', ...args], { cwd, input, maxBuffer: 1 << 30 });
}

function isCheckout(dir) {
  return fs.existsSync(path.join(dir, '.git'));
}

function readBlobs(cwd, ids) {
  const out = git(cwd, ['cat-file', '--batch'], ids.map((id) => `${id}\n`).join(''));
  const blobs = new Map();
  let at = 0;
  for (const id of ids) {
    const lineEnd = out.indexOf('\n', at);
    const header = out.toString('utf8', at, lineEnd);
    const size = Number(header.match(/^\w+ blob (\d+)$/)?.[1] ?? NaN);
    if (!header.startsWith(`${id} `) || Number.isNaN(size)) throw new Error(`git cat-file in ${cwd}: ${header}`);
    blobs.set(id, out.subarray(lineEnd + 1, lineEnd + 1 + size));
    at = lineEnd + 1 + size + 1;
  }
  return blobs;
}

function committedRepos(root, prefix = '', commit = 'HEAD') {
  const cwd = path.join(root, prefix);
  if (!isCheckout(cwd)) throw new Error(`${prefix.slice(0, -1)} is not checked out: run git submodule update --init --recursive`);
  const entries = git(cwd, ['ls-tree', '-r', '-z', commit]).toString('utf8').split('\0').filter(Boolean).map((entry) => {
    const [, mode, id, rel] = entry.match(/^(\d+) \w+ (\w+)\t(.*)$/s);
    return { mode, id, path: `${prefix}${rel}` };
  });
  return [
    { cwd, prefix, blobs: entries.filter(({ mode }) => mode === '100644' || mode === '100755') },
    ...entries.filter(({ mode }) => mode === '160000').flatMap(({ path: rel, id }) => committedRepos(root, `${rel}/`, id)),
  ];
}

function committedFiles(root) {
  return committedRepos(root).flatMap(({ cwd, blobs }) => {
    const selected = blobs.filter((blob) => isSourceFile(blob.path));
    let contents;
    return selected.map(({ path: rel, mode, id }) => ({
      path: rel,
      executable: mode === '100755',
      read: () => {
        contents ??= readBlobs(cwd, [...new Set(selected.map((blob) => blob.id))]);
        return contents.get(id);
      },
    }));
  });
}

function unpackedFiles(root) {
  const walk = (prefix) => fs.readdirSync(path.join(root, prefix), { withFileTypes: true }).flatMap((entry) => {
    const rel = `${prefix}${entry.name}`;
    if (entry.isDirectory()) return BUILD_OUTPUT.has(entry.name) ? [] : walk(`${rel}/`);
    return entry.isFile() ? [rel] : [];
  });
  const tracked = TRACKED_IN_BUILD.filter((rel) => fs.existsSync(path.join(root, rel)));
  return [...walk(''), ...tracked].filter(isSourceFile).map((rel) => {
    const file = path.join(root, rel);
    return { path: rel, executable: (fs.statSync(file).mode & 0o100) !== 0, read: () => fs.readFileSync(file) };
  });
}

export function sourceFiles(root = ROOT) {
  const files = isCheckout(root) ? committedFiles(root) : unpackedFiles(root);
  return files.sort((a, b) => (a.path < b.path ? -1 : 1));
}

const NOT_OUR_TEXT = /^lib\/tox-phoenician\/lib\/c-toxcore\/|(^|\/)(vendor\/(?!NOTICE\.md$)|package-lock\.json$)|\.(gz|ico|jar|pdf|png|woff2)$/;

export function isLeakChecked(rel) {
  return !NOT_OUR_TEXT.test(rel);
}

const PUBLIC_DEPS_MIRROR = 'phoenician-chat-org/deps-mirror';
const namesThePublicMirror = ({ rule, match }) => rule === 'private org repo' && match === PUBLIC_DEPS_MIRROR;

export function sourceTextProblems(files) {
  return publicTextProblems(files.map(({ path: rel, read }) => ({ path: rel, text: isLeakChecked(rel) ? read().toString('utf8') : '' })))
    .filter((problem) => !namesThePublicMirror(problem));
}

export function assertPublicText(files) {
  const problems = sourceTextProblems(files);
  if (problems.length) {
    throw new Error(`the source archive holds text that must not be public:\n${problems.map(({ path: rel, line, rule, match }) => `${rel}:${line} ${rule}: ${match}`).join('\n')}`);
  }
}

export function assertCommitted(root = ROOT) {
  if (!isCheckout(root)) return;
  const changed = committedRepos(root).flatMap(({ cwd, prefix }) => (
    git(cwd, ['status', '--porcelain', '-z', '--no-renames', '--untracked-files=no', '--ignore-submodules=dirty'])
      .toString('utf8').split('\0').filter(Boolean).map((line) => `${prefix}${line.slice(3)}`)
  ));
  if (changed.length) throw new Error(`the source archive is built from the commit; not committed, or a submodule off its pin:\n${changed.join('\n')}`);
}
