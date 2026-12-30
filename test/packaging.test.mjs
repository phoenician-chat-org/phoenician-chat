import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { isUtf8 } from 'node:buffer';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ROOT, LEGAL_FILES, LEGAL_STAGE_DIR, stageLegalFiles, TOX_ADDON, SIMPLEX_ADDON, LIBSIMPLEX_DIR, TERMINAL_LAUNCHER, DESKTOP_EXECUTABLE, PRELOAD,
  terminalFiles, desktopFiles, urlAssets, appImageConfig, debConfig, linuxPackagingBase, DEB_PACKAGE_NAME, DEB_COMMAND_LINK, DEB_APT_KEYRING, DEB_AFTER_INSTALL as AFTER_INSTALL, DEB_AFTER_REMOVE as AFTER_REMOVE, DEB_DEPENDS, nativeFiles, torFiles, lastCommitTime, TOR_DIR, TOR_FILES, TOR_LICENSE_DOCS,
  STORE_NAME, STORE_DEVELOPER, STORE_SUMMARY, STORE_DESCRIPTION, STORE_KEYWORDS, METAINFO_FILE, appStreamMetainfo,
} from '../scripts/package-files.mjs';
import { packageBuildEnv, stagedConfig } from '../scripts/electron-package.mjs';
import { setPackageModes, writableByOthers } from '../scripts/package-modes.mjs';
import { APP_ID } from '../android/assets.mjs';
import { desktopUpdatesOf, packagedInstall } from '../lib/phoenician-chat-engine/desktop/updates.js';
import { rendererBrand } from '../lib/phoenician-chat-engine/desktop/rendererBrand.js';
import {
  DRIVER_TESTS, NOT_SHIPPED, REQUIRED_SOURCE, assertCommitted, assertPublicText, isLeakChecked, isSourceFile, sourceFiles, sourceTextProblems,
} from '../scripts/source-files.mjs';
import { BRAND_WORDMARK_SVG } from '../src/text/marks.js';
import { BUILT_IN_BRIDGES } from '../src/tor/bridges.js';
import { BRAND_WORDMARK_FILE, PHOENICIAN_BRAND } from '../src/brand.js';

const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/\r\n/g, '\n');
const pkg = JSON.parse(read('package.json'));
const IN_WORKING_CHECKOUT = fs.existsSync(path.join(ROOT, '.gitmodules'));

test('the candidate recipe\'s entry points exist: npm scripts and the shell scripts it runs', () => {
  for (const script of ['build:native', 'test', 'package:terminal', 'package:appimage', 'package:deb', 'package:source', 'package:upstream-source', 'package:tor-source', 'package:toxcore-source']) {
    assert.ok(pkg.scripts[script], script);
  }
  assert.equal(pkg.scripts['build:native'], 'bash scripts/build-native.sh');
  for (const rel of [
    'scripts/fetch-libsimplex.sh', 'scripts/fetch-tor.sh', 'android/scripts/fetch-tor.sh', 'scripts/package-tor-source.sh', 'scripts/package-toxcore-source.sh', 'scripts/check-linux-packages.sh', 'scripts/check-toxcore-source.sh', 'scripts/check-deb-old-purge.sh', 'scripts/build-native.sh', 'scripts/package-upstream-source.sh',
    'android/scripts/libnode.sh', 'android/scripts/fetch-libsimplex.sh', 'android/scripts/build-native.sh', 'android/scripts/build-node.sh', 'android/gradlew',
  ]) {
    const text = read(rel);
    assert.match(text, /^#!\/usr\/bin\/env bash\n# Usage: /, rel);
    assert.doesNotMatch(text, /\r/, rel);
  }
  assert.ok(pkg.devDependencies['electron-builder']);
  assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
});

test('build:native builds each addon from its driver repo, where the driver\'s binding loads it', () => {
  const script = read('scripts/build-native.sh');
  assert.match(script, /cmake -S "\$root\/lib\/tox-phoenician\/native" -B "\$root\/build\/native-tox"/);
  assert.match(script, /cmake -S "\$root\/lib\/simplex-phoenician\/native" -B "\$root\/build\/native-simplex"/);
  assert.match(read('lib/tox-phoenician/src/tox/binding.js'), /const ADDON_PATH = '\.\.\/\.\.\/build\/tox\.node';/);
  assert.match(read('lib/simplex-phoenician/src/simplex/binding.js'), /const ADDON_PATH = '\.\.\/\.\.\/build\/simplex\.node';/);
  assert.equal(TOX_ADDON, 'lib/tox-phoenician/build/tox.node');
  assert.equal(SIMPLEX_ADDON, 'lib/simplex-phoenician/build/simplex.node');
  assert.equal(LIBSIMPLEX_DIR, 'lib/simplex-phoenician/build/libsimplex');
  const fetchWrapper = read('scripts/fetch-libsimplex.sh');
  assert.match(fetchWrapper, /^exec bash "\$root\/lib\/simplex-phoenician\/scripts\/fetch-libsimplex\.sh" "\$root\/lib\/simplex-phoenician\/build\/libsimplex"$/m);
  assert.doesNotMatch(fetchWrapper, /^(export )?[A-Z][A-Z_]*=/m, 'the driver\'s script takes its pin and download cache from its own files');
  assert.match(read('scripts/package-upstream-source.sh'), /^exec bash "\$root\/lib\/simplex-phoenician\/scripts\/package-upstream-source\.sh" "\$\{1:-\$root\/dist\}"$/m);
});

test('both native builds start clean, map their build paths and refuse a library that still holds one', () => {
  const linux = read('scripts/build-native.sh');
  assert.match(linux, /^source "\$root\/scripts\/build-paths\.sh"$/m);
  assert.ok(linux.indexOf('rm -rf "$root/build/native-tox" "$root/build/native-simplex"') < linux.indexOf('cmake -S'));
  assert.ok(linux.indexOf('map_build_paths "$root=/phoenician-chat-app"') < linux.indexOf('cmake -S'));
  assert.ok(linux.indexOf(`refuse_build_paths "$root/${TOX_ADDON}" "$root/${SIMPLEX_ADDON}"`) > linux.lastIndexOf('cmake --build'));
  const android = read('android/scripts/build-native.sh');
  assert.match(android, /^source "\$APP_ROOT\/scripts\/build-paths\.sh"$/m);
  const firstCompile = android.indexOf('./configure');
  for (const step of ['rm -rf "$WORK" "$CACHE/bridge-$ABI"', 'map_build_paths "$CACHE=/cache" "$NDK=/ndk" "$APP_ROOT=/phoenician-chat-app"']) {
    assert.ok(android.includes(step) && android.indexOf(step) < firstCompile, step);
  }
  assert.match(android, /CFLAGS="-O2 -fPIC \$CFLAGS" \.\/configure/);
  assert.match(android, /^ {2}-DCMAKE_C_FLAGS="\$CFLAGS"$/m, 'the NDK toolchain file ignores CFLAGS from the environment');
  assert.match(android, /^refuse_build_paths "\$ADDONS\/libtoxaddon\.so" "\$ADDONS\/libsimplexaddon\.so"$/m);
  assert.match(read('lib/phoenician-chat-engine/android/scripts/build-bridge.sh'), /^WORK="\$CACHE\/bridge-\$ABI"$/m);
});

test('refuse_build_paths fails on a file that holds a mapped path and passes one that does not', { skip: process.platform === 'win32' && 'bash on Linux only' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-build-paths-'));
  try {
    fs.writeFileSync(path.join(dir, 'leaks'), `\0${dir}/addon.c\0`);
    fs.writeFileSync(path.join(dir, 'clean'), '\0/phoenician-chat-app/addon.c\0');
    const refuse = (file) => spawnSync('bash', ['-c', 'set -euo pipefail; source "$1"; map_build_paths "$2=/phoenician-chat-app"; echo "$CFLAGS"; refuse_build_paths "$2/$3"', 'bash', path.join(ROOT, 'scripts/build-paths.sh'), dir, file], { encoding: 'utf8' });
    const clean = refuse('clean');
    assert.equal(clean.status, 0, clean.stderr);
    assert.match(clean.stdout, /-ffile-prefix-map=.*=\/phoenician-chat-app/);
    const leaks = refuse('leaks');
    assert.equal(leaks.status, 1);
    assert.match(leaks.stderr, /holds the build path/);
    assert.equal(refuse('missing').status, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the terminal package carries the terminal\'s module graph, both drivers and the notices', () => {
  const files = terminalFiles();
  for (const rel of ['terminal/main.js', 'src/brand.js', 'src/text/marks.js', 'lib/phoenician-chat-engine/terminal/run.js',
    'lib/tox-phoenician/src/tox/binding.js', 'lib/simplex-phoenician/src/simplex/binding.js', ...LEGAL_FILES]) {
    assert.ok(files.includes(rel), rel);
  }
  for (const rel of files) assert.doesNotMatch(rel, /(^|\/)(test|docs|android)\/|^desktop\//, rel);
  assert.equal(TERMINAL_LAUNCHER, 'phoenician-chat');
});

test('each package carries every file its modules load through import.meta.url, such as the vendored passphrase scorer', () => {
  for (const files of [terminalFiles(), desktopFiles()]) {
    const assets = urlAssets(files);
    assert.ok(assets.includes('lib/phoenician-chat-engine/lib/phoenician-core/js/lib/vendor/zxcvbn.js'));
    for (const rel of assets) assert.ok(files.includes(rel), rel);
  }
});

test('the AppImage carries the desktop module graph, the preload, the window icon and the renderer, with both addons unpacked', () => {
  const files = desktopFiles();
  for (const rel of ['desktop/main.js', PRELOAD, 'desktop/icon.png', PHOENICIAN_BRAND.licenseFile, 'lib/phoenician-chat-engine/desktop/launch.js', ...Object.values(PHOENICIAN_BRAND.assets)]) {
    assert.ok(files.includes(rel), rel);
  }
  for (const rel of files) assert.doesNotMatch(rel, /(^|\/)(test|docs|android)\/|^terminal\//, rel);
  const config = appImageConfig(files);
  assert.equal(config.appId, 'chat.phoenician.app');
  assert.equal(config.productName, 'Phoenician');
  assert.equal(config.executableName, DESKTOP_EXECUTABLE);
  assert.equal(config.linux.artifactName, 'phoenician-chat-app-${version}-${arch}.${ext}');
  assert.equal(config.linux.icon, 'desktop/icon.png');
  assert.deepEqual(config.asarUnpack, [TOX_ADDON, SIMPLEX_ADDON, `${LIBSIMPLEX_DIR}/**`, `${TOR_DIR}/**`]);
  assert.deepEqual(config.extraFiles, [{ from: LEGAL_STAGE_DIR, to: '.', filter: [...LEGAL_FILES] }]);
  assert.equal(config.electronFuses.runAsNode, false);
  assert.equal(config.electronFuses.onlyLoadAppFromAsar, true);
});

test('electron-builder keeps the license in app.asar for About, though the legal files are also copied beside the executable', () => {
  const { getFileMatchers, FileMatcher } = createRequire(import.meta.url)('app-builder-lib/out/fileMatcher.js');
  const config = appImageConfig(desktopFiles());
  const options = { macroExpander: (it) => it, customBuildOptions: {}, globalOutDir: path.join(ROOT, 'dist'), defaultSrc: ROOT };
  const excludePatterns = [];
  for (const matcher of getFileMatchers(config, 'extraFiles', path.join(ROOT, 'dist', 'linux-unpacked'), options)) {
    matcher.computeParsedPatterns(excludePatterns, ROOT);
  }
  const app = new FileMatcher(ROOT, path.join(ROOT, 'dist', 'app'), options.macroExpander, config.files);
  app.excludePatterns = excludePatterns;
  const keeps = app.createFilter();
  const file = { isDirectory: () => false };
  assert.ok(keeps(path.join(ROOT, PHOENICIAN_BRAND.licenseFile), file), 'LICENSE dropped from app.asar');
  assert.ok(keeps(path.join(ROOT, 'desktop', 'main.js'), file));
});

test('the legal files beside the executable are staged copies of the checkout\'s', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'legal-stage-'));
  try {
    for (const file of LEGAL_FILES) fs.writeFileSync(path.join(root, file), `text of ${file}`);
    stageLegalFiles(root);
    for (const file of LEGAL_FILES) assert.equal(fs.readFileSync(path.join(root, LEGAL_STAGE_DIR, file), 'utf8'), `text of ${file}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('the packaged app ID is the brand\'s desktopId, so the window matches the desktop entry the app writes', () => {
  assert.equal(PHOENICIAN_BRAND.desktopId, 'phoenician-chat');
  assert.equal(appImageConfig([]).extraMetadata.desktopName, `${PHOENICIAN_BRAND.desktopId}.desktop`);
  assert.equal(DESKTOP_EXECUTABLE, PHOENICIAN_BRAND.desktopId);
});

test('the .deb shares the AppImage\'s app, fuses, unpacked files and app ID, under its own target, name and package', () => {
  const files = ['desktop/main.js'];
  const appImage = appImageConfig(files, { candidate: 2 });
  const deb = debConfig(files, { candidate: 2 });
  for (const key of ['appId', 'productName', 'executableName', 'files', 'asarUnpack', 'extraFiles', 'electronFuses']) {
    assert.deepEqual(deb[key], appImage[key], key);
  }
  assert.deepEqual(deb.extraMetadata, { ...appImage.extraMetadata, phoenicianInstall: 'apt' });
  assert.deepEqual(deb.linux.target, ['deb']);
  assert.deepEqual(appImage.linux.target, ['AppImage']);
  assert.equal(deb.linux.artifactName, 'phoenician-chat-app-${version}-amd64.${ext}');
  assert.equal(deb.linux.icon, appImage.linux.icon);
  assert.equal(deb.linux.category, appImage.linux.category);
  assert.equal(deb.deb.fpm[deb.deb.fpm.indexOf('--before-install') + 1], path.join(ROOT, 'scripts/deb-preinst.sh'));
  assert.doesNotMatch(fs.readFileSync(path.join(ROOT, 'scripts/deb-preinst.sh'), 'utf8'), /\r/);
  assert.deepEqual(deb.deb.depends, [...DEB_DEPENDS]);
  for (const config of [deb, appImage]) {
    assert.equal(config.executableArgs, undefined);
    assert.equal(config.linux.executableArgs, undefined);
    assert.equal(config.deb?.executableArgs, undefined);
  }
  const base = linuxPackagingBase(files, { candidate: 2 });
  assert.equal(base.linux.target, undefined);
  assert.equal(base.linux.artifactName, undefined);
});

test('only the .deb is marked as installed by apt, and the marked app has no update check of its own', () => {
  const updatesOf = ({ extraMetadata }) => desktopUpdatesOf(PHOENICIAN_BRAND, { appVersion: pkg.version, install: packagedInstall(extraMetadata) });
  assert.equal(updatesOf(debConfig([])), null);
  assert.equal(updatesOf(appImageConfig([])).release, PHOENICIAN_BRAND.updates.release);
  for (const config of [appImageConfig([]).extraMetadata, linuxPackagingBase([]).extraMetadata, pkg]) assert.ok(!('phoenicianInstall' in config));
  assert.doesNotMatch(read('scripts/package-terminal.mjs'), /phoenicianInstall/);
});

const TEMPLATE_VALUES = { executable: DESKTOP_EXECUTABLE, sanitizedProductName: PHOENICIAN_BRAND.productName };
const renderTemplate = (text) => text.replace(/\${([a-zA-Z]+)}/g, (_, name) => {
  assert.ok(name in TEMPLATE_VALUES, `electron-builder has no macro ${name}`);
  return TEMPLATE_VALUES[name];
});
const debScript = (rel) => renderTemplate(read(rel));
const withoutComments = (text) => text.split('\n').filter((line) => line.trim() && !/^\s*#(?!!)/.test(line)).map((line) => line.trimEnd()).join('\n');

const OLD_PROFILE = 'etc/apparmor.d/phoenician-chat';
const NEW_PROFILE = 'etc/apparmor.d/phoenician-chat-desktop';
const COMMAND_LINK = 'usr/bin/phoenician-chat';
const PROGRAM = 'opt/Phoenician/phoenician-chat';
const APT_SOURCE = 'etc/apt/sources.list.d/phoenician-chat.sources';
const APT_SOURCE_TEXT = `Types: deb
URIs: https://phoenician.chat/downloads/apt
Suites: stable
Components: main
Architectures: amd64
Signed-By: /usr/share/keyrings/phoenician-chat.asc
`;

function installedRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'deb-scripts-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  for (const dir of ['usr/bin', 'etc/apparmor.d', 'etc/alternatives', 'etc/apt/sources.list.d', 'opt/Phoenician/resources', 'stubs']) fs.mkdirSync(path.join(root, dir), { recursive: true });
  for (const file of [PROGRAM, 'opt/Phoenician/chrome-sandbox']) fs.writeFileSync(path.join(root, file), '');
  fs.writeFileSync(path.join(root, 'opt/Phoenician/resources/apparmor-profile'), 'new profile');
  fs.symlinkSync(path.join(root, PROGRAM), path.join(root, COMMAND_LINK));
  for (const command of ['update-alternatives', 'apparmor_status', 'apparmor_parser', 'update-mime-database', 'update-desktop-database', 'unshare']) {
    fs.writeFileSync(path.join(root, 'stubs', command), `#!/bin/sh\necho "${command} $*" >>'${root}/calls'\n`, { mode: 0o755 });
  }
  const runScript = (rel, ...args) => {
    fs.writeFileSync(path.join(root, 'calls'), '');
    const script = path.join(root, 'script');
    fs.writeFileSync(script, debScript(rel).replaceAll('\'/', `'${root}/`));
    return spawnSync('sh', [script, ...args], { encoding: 'utf8', env: { PATH: `${root}/stubs:/usr/bin:/bin` } });
  };
  return {
    runScript,
    file: (rel) => path.join(root, rel),
    has: (rel) => fs.lstatSync(path.join(root, rel), { throwIfNoEntry: false }) !== undefined,
    run(rel, ...args) {
      const result = runScript(rel, ...args);
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stderr, '');
      return fs.readFileSync(path.join(root, 'calls'), 'utf8').replaceAll(root, '').split('\n').filter((line) => /--(remove|replace) /.test(line));
    },
  };
}

const needsSh = { skip: process.platform === 'win32' && 'maintainer scripts need a POSIX shell' };

test('the .deb is named phoenician-chat and takes the place of phoenician before 1.1.0, without claiming its name', () => {
  assert.equal(DEB_PACKAGE_NAME, 'phoenician-chat');
  const { packageName, fpm } = debConfig([]).deb;
  assert.equal(packageName, 'phoenician-chat');
  const values = (flag) => fpm.filter((_, i) => fpm[i - 1] === flag);
  assert.deepEqual(values('--conflicts'), ['phoenician (<< 1.1.0)']);
  assert.deepEqual(values('--replaces'), ['phoenician (<< 1.1.0)']);
  assert.ok(!fpm.some((arg) => arg.startsWith('--provides') || arg.startsWith('--deb-field')));
});

test('the .deb ships the phoenician-chat command as a link of its own', () => {
  assert.deepEqual(DEB_COMMAND_LINK, { path: '/usr/bin/phoenician-chat', target: '/opt/Phoenician/phoenician-chat' });
  assert.ok(debConfig([], { commandLinkPath: '/stage/link' }).deb.fpm.includes('/stage/link=/usr/bin/phoenician-chat'));
});

test('the .deb ships the apt repository\'s public key, unchanged, as the keyring the apt source names', () => {
  assert.deepEqual(DEB_APT_KEYRING, { path: '/usr/share/keyrings/phoenician-chat.asc', source: 'keys/apt-repo.asc' });
  assert.ok(debConfig([], { aptKeyringPath: '/stage/key' }).deb.fpm.includes('/stage/key=/usr/share/keyrings/phoenician-chat.asc'));
  assert.ok(APT_SOURCE_TEXT.includes(`\nSigned-By: ${DEB_APT_KEYRING.path}\n`));
  const key = fs.readFileSync(path.join(ROOT, DEB_APT_KEYRING.source), 'latin1');
  assert.match(key, /^-----BEGIN PGP PUBLIC KEY BLOCK-----\n/);
  assert.doesNotMatch(key, /\r|PRIVATE/);
  assert.ok(REQUIRED_SOURCE.includes(DEB_APT_KEYRING.source));
});

test('the maintainer scripts are this repo\'s, for sh, and use only macros electron-builder fills in', () => {
  const { afterInstall, afterRemove, appArmorProfile } = debConfig([]).deb;
  assert.equal(afterInstall, path.join(ROOT, AFTER_INSTALL));
  assert.equal(afterRemove, path.join(ROOT, AFTER_REMOVE));
  assert.equal(appArmorProfile, undefined, 'electron-builder\'s own');
  for (const rel of [AFTER_INSTALL, AFTER_REMOVE]) {
    assert.match(debScript(rel), /^#!\/bin\/sh\n/);
    assert.doesNotMatch(debScript(rel), /\[\[/);
    assert.doesNotMatch(fs.readFileSync(path.join(ROOT, rel), 'utf8'), /\r/);
  }
});

const OLD_PROFILE_REMOVAL = `OLD_APPARMOR_PROFILE='/etc/apparmor.d/\${executable}'
if [ -f "$OLD_APPARMOR_PROFILE" ]; then
  if apparmor_status --enabled > /dev/null 2>&1; then
    if ! { [ -x '/usr/bin/ischroot' ] && /usr/bin/ischroot; } && hash apparmor_parser 2>/dev/null; then
      apparmor_parser --remove "$OLD_APPARMOR_PROFILE" || true
    fi
  fi
  rm -f "$OLD_APPARMOR_PROFILE"
fi`;

const COMMAND_LINK_REPAIR = `if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '\${executable}' '/opt/\${sanitizedProductName}/\${executable}' || true
fi
if [ "$(readlink '/usr/bin/\${executable}')" != '/opt/\${sanitizedProductName}/\${executable}' ]; then
    ln -sfn '/opt/\${sanitizedProductName}/\${executable}' '/usr/bin/\${executable}' || exit 1
fi`;

const APT_SOURCE_REGISTRATION = `APT_SOURCE='/${APT_SOURCE}'
if [ -d '/etc/apt/sources.list.d' ] && ! [ -e "$APT_SOURCE" ] && ! [ -L "$APT_SOURCE" ]; then
  { cat > "$APT_SOURCE.dpkg-new" <<'EOF' && chmod 0644 "$APT_SOURCE.dpkg-new" && sync "$APT_SOURCE.dpkg-new" && mv -f "$APT_SOURCE.dpkg-new" "$APT_SOURCE"; } || rm -f "$APT_SOURCE.dpkg-new"
${APT_SOURCE_TEXT}EOF
fi`;

const APT_SOURCE_REMOVAL = `rm -f '/${APT_SOURCE}'`;

function replaceOnce(text, from, to) {
  assert.equal(text.split(from).length, 2, `electron-builder's template changed near: ${from}`);
  return text.replace(from, () => to);
}

const TEMPLATES_COMPARED_WITH = '26.18.0';
const upstreamTemplate = (name) => path.join(ROOT, 'node_modules/app-builder-lib/templates/linux', name);

test('the locked electron-builder is the one the .deb templates were last compared with', () => {
  assert.equal(JSON.parse(read('package-lock.json')).packages['node_modules/app-builder-lib'].version, TEMPLATES_COMPARED_WITH,
    'compare packaging/deb with app-builder-lib/templates/linux, then change TEMPLATES_COMPARED_WITH');
});

test('outside the link, the apt source and the profile name, the .deb templates equal electron-builder\'s', { skip: !fs.existsSync(upstreamTemplate('')) && 'app-builder-lib is not installed' }, () => {
  const upstream = (name) => replaceOnce(withoutComments(fs.readFileSync(upstreamTemplate(name), 'utf8').replace(/\r\n/g, '\n')), '#!/bin/bash', '#!/bin/sh');

  let install = upstream('after-install.tpl');
  const link = install.slice(install.indexOf('if type update-alternatives'), install.indexOf('\nif ! { [[ -L'));
  assert.equal(link, `if type update-alternatives >/dev/null 2>&1; then
    if [ -L '/usr/bin/\${executable}' -a -e '/usr/bin/\${executable}' -a "\`readlink '/usr/bin/\${executable}'\`" != '/etc/alternatives/\${executable}' ]; then
        rm -f '/usr/bin/\${executable}'
    fi
    update-alternatives --install '/usr/bin/\${executable}' '\${executable}' '/opt/\${sanitizedProductName}/\${executable}' 100 || ln -sf '/opt/\${sanitizedProductName}/\${executable}' '/usr/bin/\${executable}'
else
    ln -sf '/opt/\${sanitizedProductName}/\${executable}' '/usr/bin/\${executable}'
fi`);
  install = replaceOnce(install, link, COMMAND_LINK_REPAIR);
  install = replaceOnce(install, '[[ -L /proc/self/ns/user ]]', '[ -L /proc/self/ns/user ]');
  install = replaceOnce(install, 'if apparmor_status --enabled', `${APT_SOURCE_REGISTRATION}\n${OLD_PROFILE_REMOVAL}\nif apparmor_status --enabled`);
  install = replaceOnce(install, 'APPARMOR_PROFILE_TARGET=\'/etc/apparmor.d/${executable}\'', 'APPARMOR_PROFILE_TARGET=\'/etc/apparmor.d/${executable}-desktop\'');
  assert.equal(withoutComments(read(AFTER_INSTALL)), install);

  let remove = upstream('after-remove.tpl');
  remove = replaceOnce(remove, `if type update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove '\${executable}' '/opt/\${sanitizedProductName}/\${executable}'
else
    rm -f '/usr/bin/\${executable}'
fi`, `case "$1" in
  remove|purge) ;;
  *) exit 0 ;;
esac
${APT_SOURCE_REMOVAL}`);
  remove = replaceOnce(remove, 'APPARMOR_PROFILE_DEST=\'/etc/apparmor.d/${executable}\'', 'APPARMOR_PROFILE_DEST=\'/etc/apparmor.d/${executable}-desktop\'');
  assert.equal(withoutComments(read(AFTER_REMOVE)), remove);
});

test('the apt source is written before any AppArmor step and deleted before any AppArmor step, on remove and purge only', () => {
  const install = withoutComments(read(AFTER_INSTALL));
  const remove = withoutComments(read(AFTER_REMOVE));
  const before = (text, first, second) => {
    for (const part of [first, second]) assert.equal(text.split(part).length, 2, part);
    return text.indexOf(first) < text.indexOf(second);
  };
  assert.ok(before(install, APT_SOURCE_REGISTRATION, 'OLD_APPARMOR_PROFILE='));
  assert.ok(install.indexOf('OLD_APPARMOR_PROFILE=') < install.search(/apparmor_(status|parser)/));
  assert.ok(before(remove, '  remove|purge) ;;\n  *) exit 0 ;;\nesac', APT_SOURCE_REMOVAL));
  assert.ok(before(remove, APT_SOURCE_REMOVAL, 'APPARMOR_PROFILE_DEST='));
});

test('configure writes the apt source, readable by all whatever the umask', needsSh, (t) => {
  for (const mask of [0o077, 0o000]) {
    const deb = installedRoot(t);
    const callerMask = process.umask(mask);
    try {
      deb.run(AFTER_INSTALL, 'configure', '');
    } finally {
      process.umask(callerMask);
    }
    assert.equal(fs.readFileSync(deb.file(APT_SOURCE), 'utf8'), APT_SOURCE_TEXT);
    assert.equal(fs.statSync(deb.file(APT_SOURCE)).mode & 0o7777, 0o644);
  }
});

test('configure leaves an apt source that is there as it is, and writes a missing one after an earlier install', needsSh, (t) => {
  const deb = installedRoot(t);
  const edited = `${APT_SOURCE_TEXT}Enabled: no\n`;
  fs.writeFileSync(deb.file(APT_SOURCE), edited);
  deb.run(AFTER_INSTALL, 'configure', '1.1.0');
  assert.equal(fs.readFileSync(deb.file(APT_SOURCE), 'utf8'), edited);
  fs.rmSync(deb.file(APT_SOURCE));
  fs.symlinkSync(deb.file('etc/gone'), deb.file(APT_SOURCE));
  deb.run(AFTER_INSTALL, 'configure', '1.1.0');
  assert.ok(!deb.has('etc/gone'));
  fs.rmSync(deb.file(APT_SOURCE));
  deb.run(AFTER_INSTALL, 'configure', '1.1.0');
  assert.equal(fs.readFileSync(deb.file(APT_SOURCE), 'utf8'), APT_SOURCE_TEXT);
});

test('configure succeeds without apt\'s source folder, and leaves no half-written source', needsSh, (t) => {
  const deb = installedRoot(t);
  fs.writeFileSync(deb.file('stubs/cat'), '#!/bin/sh\necho Types: deb\nexit 1\n', { mode: 0o755 });
  deb.run(AFTER_INSTALL, 'configure', '');
  assert.deepEqual(fs.readdirSync(deb.file('etc/apt/sources.list.d')), []);
  fs.rmSync(deb.file('stubs/cat'));
  fs.rmSync(deb.file('etc/apt'), { recursive: true });
  deb.run(AFTER_INSTALL, 'configure', '');
  assert.ok(!deb.has('etc/apt'));
  assert.ok(deb.has(NEW_PROFILE));
});

test('the apt source is written and deleted when AppArmor fails', needsSh, (t) => {
  const deb = installedRoot(t);
  fs.writeFileSync(deb.file('stubs/apparmor_parser'), '#!/bin/sh\n[ "$1" = --skip-kernel-load ]\n', { mode: 0o755 });
  assert.equal(deb.runScript(AFTER_INSTALL, 'configure', '').status, 1);
  assert.ok(deb.has(APT_SOURCE));
  deb.run(AFTER_REMOVE, 'remove');
  assert.ok(!deb.has(APT_SOURCE));
});

test('after-remove deletes the apt source on remove and on purge, never on an upgrade', needsSh, (t) => {
  const deb = installedRoot(t);
  for (const args of [['upgrade', '1.1.1'], ['failed-upgrade', '1.1.0'], ['abort-install'], ['abort-upgrade', '1.1.0']]) {
    fs.writeFileSync(deb.file(APT_SOURCE), APT_SOURCE_TEXT);
    deb.run(AFTER_REMOVE, ...args);
    assert.ok(deb.has(APT_SOURCE), args[0]);
  }
  for (const action of ['remove', 'purge']) {
    fs.writeFileSync(deb.file(APT_SOURCE), APT_SOURCE_TEXT);
    deb.run(AFTER_REMOVE, action);
    assert.ok(!deb.has(APT_SOURCE), action);
    deb.run(AFTER_REMOVE, action);
  }
});

test('configure keeps the packaged link and installs the sandbox profile under its own name', needsSh, (t) => {
  const deb = installedRoot(t);
  const calls = deb.run(AFTER_INSTALL, 'configure', '');
  assert.equal(fs.readlinkSync(deb.file(COMMAND_LINK)), deb.file(PROGRAM));
  assert.equal(fs.readFileSync(deb.file(NEW_PROFILE), 'utf8'), 'new profile');
  assert.ok(!deb.has(OLD_PROFILE));
  assert.deepEqual(calls, [
    'update-alternatives --remove phoenician-chat /opt/Phoenician/phoenician-chat',
    `apparmor_parser --replace --write-cache --skip-read-cache /${NEW_PROFILE}`,
  ]);
});

test('configure puts the link back when the old package\'s postrm or update-alternatives took it', needsSh, (t) => {
  const deb = installedRoot(t);
  fs.rmSync(deb.file(COMMAND_LINK));
  deb.run(AFTER_INSTALL, 'configure', '');
  assert.equal(fs.readlinkSync(deb.file(COMMAND_LINK)), deb.file(PROGRAM));
  fs.rmSync(deb.file(COMMAND_LINK));
  fs.symlinkSync(deb.file('etc/alternatives/phoenician-chat'), deb.file(COMMAND_LINK));
  deb.run(AFTER_INSTALL, 'configure', '');
  assert.equal(fs.readlinkSync(deb.file(COMMAND_LINK)), deb.file(PROGRAM));
});

test('configure fails when the command link cannot be made', needsSh, (t) => {
  const deb = installedRoot(t);
  fs.rmSync(deb.file('usr/bin'), { recursive: true });
  const result = deb.runScript(AFTER_INSTALL, 'configure', '');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ln: /);
});

test('configure unloads and deletes a profile that 1.0.x left, before it loads the new one', needsSh, (t) => {
  const deb = installedRoot(t);
  fs.writeFileSync(deb.file(OLD_PROFILE), 'old profile');
  const calls = deb.run(AFTER_INSTALL, 'configure', '').filter((line) => line.startsWith('apparmor_parser'));
  assert.deepEqual(calls, [
    `apparmor_parser --remove /${OLD_PROFILE}`,
    `apparmor_parser --replace --write-cache --skip-read-cache /${NEW_PROFILE}`,
  ]);
  assert.ok(!deb.has(OLD_PROFILE));
  assert.ok(deb.has(NEW_PROFILE));
});

test('after-remove takes the profile away on remove and purge only, and leaves the link to dpkg', needsSh, (t) => {
  const deb = installedRoot(t);
  for (const args of [['upgrade', '1.1.1'], ['failed-upgrade', '1.1.0'], ['abort-install'], ['abort-upgrade', '1.1.0'], ['disappear', 'other', '1.0']]) {
    fs.writeFileSync(deb.file(NEW_PROFILE), 'new profile');
    assert.deepEqual(deb.run(AFTER_REMOVE, ...args), [], args[0]);
    assert.ok(deb.has(NEW_PROFILE), args[0]);
  }
  for (const action of ['remove', 'purge']) {
    fs.writeFileSync(deb.file(NEW_PROFILE), 'new profile');
    fs.writeFileSync(deb.file(OLD_PROFILE), 'another package\'s');
    assert.deepEqual(deb.run(AFTER_REMOVE, action), [`apparmor_parser --remove /${NEW_PROFILE}`], action);
    assert.ok(!deb.has(NEW_PROFILE), action);
    assert.ok(deb.has(OLD_PROFILE), action);
    assert.ok(deb.has(COMMAND_LINK), action);
    assert.deepEqual(deb.run(AFTER_REMOVE, action), [], `${action} again`);
  }
});

test('a package is assembled in the stage, off the checkout, and its modes are set before it is packed', () => {
  const stage = path.join(os.tmpdir(), 'stage');
  for (const config of [appImageConfig([]), debConfig([])]) {
    const staged = stagedConfig(config, stage);
    assert.equal(staged.directories.output, path.join(stage, 'out'));
    assert.equal(staged.linux.icon, path.join(stage, 'icon.png'));
    assert.equal(staged.linux.artifactName, config.linux.artifactName);
    assert.equal(staged.afterPack, path.join(ROOT, 'scripts', 'package-modes.mjs'));
  }
});

test('packaged files are writable by their owner only, and only programs are executable', { skip: process.platform !== 'linux' && 'Unix modes' }, () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'package-modes-'));
  try {
    const files = { 'lib/addon.node': '\x7fELFrest', launcher: '#!/bin/sh\n', 'lib/data.json': '{}', empty: '' };
    fs.mkdirSync(path.join(dir, 'lib'));
    for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(dir, rel), text, 'latin1');
    for (const rel of ['', 'lib', ...Object.keys(files)]) fs.chmodSync(path.join(dir, rel), 0o777);
    fs.symlinkSync('/etc/hostname', path.join(dir, 'link'));
    setPackageModes(dir);
    const mode = (rel) => (fs.statSync(path.join(dir, rel)).mode & 0o7777).toString(8);
    assert.deepEqual(['', 'lib', ...Object.keys(files)].map(mode), ['755', '755', '755', '755', '644', '644']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the package check names every entry a group or another user can write to, and refuses an empty listing', () => {
  const loose = ['-rwxrwxrwx 0/0 1 2026-12-22 20:54 ./opt/Phoenician/phoenician-chat', 'drwxrwxr-x 0/0 0 2026-12-22 20:54 ./opt/Phoenician/', '-rw-r--rw- 0/0 1 2026-12-22 20:54 ./a'];
  const tight = ['drwxr-xr-x 0/0 0 2026-12-22 20:54 ./', '-rwsr-xr-x 0/0 1 2026-12-22 20:54 ./chrome-sandbox', 'lrwxrwxrwx 0/0 0 2026-12-22 20:54 ./link -> target'];
  assert.deepEqual(writableByOthers([...tight, ...loose, ''].join('\n')), loose);
  assert.deepEqual(writableByOthers(tight.join('\n')), []);
  assert.throws(() => writableByOthers(''), /nothing was checked/);
  assert.throws(() => writableByOthers('total 12'), /not a mode listing/);
  const check = read('scripts/check-linux-packages.sh');
  for (const label of ['Terminal', 'AppImage', 'deb']) assert.match(check, new RegExp(`\\| check_modes ${label}\\n`), label);
});

test('App Center shows the landing-page line as the .deb\'s headline and the long text below it, not the same line twice', () => {
  assert.equal(STORE_SUMMARY, 'End-to-end encrypted messaging over Tor using the Tox and SimpleX networks.');
  for (const word of ['ML-KEM', 'ECDH', 'Tor', 'Tox', 'SimpleX', 'No account or phone number']) assert.ok(STORE_DESCRIPTION.includes(word), word);
  assert.doesNotMatch(`${STORE_SUMMARY} ${STORE_DESCRIPTION}`, /v3/);
  assert.doesNotMatch(STORE_DESCRIPTION, /\n/);
  const [, , description, terms] = rendererBrand(PHOENICIAN_BRAND).about.map((line) => line.map(({ text }) => text).join(''));
  assert.equal(STORE_DESCRIPTION, `${description} ${terms}`, 'the store and the About window say the same');
  const fpm = debConfig([], { candidate: 2 }).deb.fpm;
  assert.equal(fpm[fpm.indexOf('--description') + 1], `${STORE_SUMMARY}\n${STORE_DESCRIPTION}`);
  for (const config of [debConfig([]), appImageConfig([])]) {
    assert.equal(config.linux.synopsis, STORE_SUMMARY);
    assert.equal(config.linux.description, STORE_SUMMARY, 'the menu entry\'s Comment stays one line');
  }
});

test('the .deb installs AppStream metainfo with the store name, developer, icon and keywords, candidate or not', () => {
  for (const candidate of [0, 2]) {
    assert.ok(debConfig([], { candidate, metainfoPath: '/stage/metainfo.xml' }).deb.fpm.includes(`/stage/metainfo.xml=/usr/share/metainfo/${METAINFO_FILE}`));
  }
  assert.equal(METAINFO_FILE, `${APP_ID}.metainfo.xml`);
  const xml = appStreamMetainfo();
  const tag = (name) => [...xml.matchAll(new RegExp(`<${name}[^>]*>([^<]*)</${name}>`, 'g'))].map((m) => m[1]);
  assert.deepEqual(tag('id'), [APP_ID]);
  assert.deepEqual(tag('name'), [STORE_NAME, STORE_DEVELOPER]);
  assert.equal(STORE_NAME, 'Phoenician: Private Messenger');
  assert.equal(STORE_DEVELOPER, 'Phoenician Chat');
  assert.deepEqual(tag('summary'), [STORE_SUMMARY.replace(/\.$/, '')]);
  assert.deepEqual(tag('launchable'), [appImageConfig([]).extraMetadata.desktopName]);
  assert.deepEqual(tag('icon'), [DESKTOP_EXECUTABLE]);
  assert.deepEqual(tag('binary'), [TERMINAL_LAUNCHER]);
  assert.deepEqual(tag('project_license'), [pkg.license]);
  assert.deepEqual(tag('url'), [pkg.homepage]);
  assert.deepEqual(tag('keyword'), [...STORE_KEYWORDS]);
  assert.deepEqual(tag('p'), [STORE_DESCRIPTION]);
  assert.equal(PHOENICIAN_BRAND.productName, 'Phoenician', 'the store name stays out of the menu entry and window title');
});

test('the AppImage uses the static runtime, which needs no libfuse2, and puts no --no-sandbox in its desktop entry', () => {
  const config = appImageConfig([]);
  assert.deepEqual(config.toolsets, { appimage: '1.0.3' });
  assert.equal(config.executableArgs, undefined);
  assert.equal(config.appImage?.executableArgs, undefined);
  assert.equal(config.linux.executableArgs, undefined);
});

test('nativeFiles refuses to package without the built addons, libsimplex and the fetched tor', () => {
  const built = [TOX_ADDON, SIMPLEX_ADDON, `${LIBSIMPLEX_DIR}/libsimplex.so`, `${TOR_DIR}/tor`].every((rel) => fs.existsSync(path.join(ROOT, rel)));
  if (built) assert.ok(nativeFiles().includes(`${LIBSIMPLEX_DIR}/libsimplex.so`));
  else assert.throws(() => nativeFiles(), /missing: run/);
});

const ENGINE = 'lib/phoenician-chat-engine/';
const CORE = `${ENGINE}lib/phoenician-core/`;
const TOX = 'lib/tox-phoenician/';
const SIMPLEX = 'lib/simplex-phoenician/';

test('the AGPL source archive holds the app, engine, core, both drivers and toxcore, with their tests, docs and the formal model', () => {
  const files = sourceFiles().map((f) => f.path);
  for (const rel of REQUIRED_SOURCE) assert.ok(files.includes(rel), rel);
  for (const rel of ['README.md', 'SECURITY.md', 'docs/DESIGN.md', 'test/packaging.test.mjs', 'test/docs/public-docs.test.mjs',
    'fastlane/metadata/android/en-US/images/phoneScreenshots/1.png', 'NotoSansPhoenician-OFL.txt', 'art/icon-phoenician-b2.svg', 'art/mark-phoenician-b2.svg',
    'scripts/wordmark-drawable.mjs', 'android/res/drawable/ic_launcher_foreground.xml', 'android/res/drawable/pin_wordmark.xml', 'android/res/values/bools.xml',
    ...['.gitattributes', 'README.md', 'THIRD-PARTY-NOTICES.md', 'docs/DESIGN.md', 'docs/STACK.md', 'android/node/run.js', 'test/session/session.test.mjs'].map((rel) => ENGINE + rel),
    ...['SECURITY.md', 'REFINEMENTS.md', 'package-lock.json', 'icons/icons.mjs', 'formal/v6.spthy', 'test/helpers/public-text.mjs'].map((rel) => CORE + rel),
    ...['src/tox/driver.js', 'docs/DESIGN.md', `${CORE}js/lib/bytes.js`].map((rel) => TOX + rel),
    ...['src/simplex/driver.js', 'docs/DESIGN.md', `${CORE}js/lib/bytes.js`, 'scripts/upstream-sources.txt', `${ENGINE}scripts/deps.sh`].map((rel) => SIMPLEX + rel),
    ...DRIVER_TESTS]) {
    assert.ok(files.includes(rel), rel);
  }
});

test('the source archive holds no file for agents, CI or editors, no threat model and no list of private names', () => {
  const refused = /(^|\/)(CLAUDE\.md|THREAT_MODEL\.md|private-names\.json|VULN-FINDINGS[^/]*)$|(^|\/)(\.github|\.claude|\.vscode)\//;
  for (const { path: rel } of sourceFiles()) assert.doesNotMatch(rel, refused, rel);
  for (const repo of ['', ENGINE, CORE, TOX, SIMPLEX, `${TOX}lib/c-toxcore/`]) {
    for (const rel of ['CLAUDE.md', 'THREAT_MODEL.md', '.github/workflows/ci.yml', '.vscode/settings.json', 'docs/CLAUDE.md', 'src/CLAUDE.md', 'test/.github/ci.yml']) {
      assert.equal(isSourceFile(repo + rel), false, repo + rel);
    }
  }
  for (const rel of ['new-notes.md', 'android/.gitignore', `${CORE}test/helpers/private-names.json`]) assert.equal(isSourceFile(rel), false, rel);
});

test('core\'s docs, tests and formal model are in the archive once, and a driver brings only its listed tests', () => {
  const files = sourceFiles().map((f) => f.path);
  for (const driver of [TOX, SIMPLEX]) {
    const top = new Set(files.filter((rel) => rel.startsWith(driver + CORE)).map((rel) => rel.slice((driver + CORE).length).split('/')[0]));
    assert.deepEqual([...top].sort(), ['COPYRIGHT', 'LICENSE', 'css', 'fonts', 'js', 'node', 'package.json']);
    assert.ok(files.every((rel) => !rel.startsWith(driver + ENGINE) || rel.startsWith(driver + CORE) || rel === `${SIMPLEX}${ENGINE}scripts/deps.sh`));
    assert.deepEqual(files.filter((rel) => rel.startsWith(`${driver}test/`) && rel.endsWith('.test.mjs')),
      DRIVER_TESTS.filter((rel) => rel.startsWith(driver)).sort());
  }
});

test('each file held back from the archive by name still exists, so the list has no stale entry', { skip: !IN_WORKING_CHECKOUT && 'they are not in the archive' }, () => {
  for (const rel of NOT_SHIPPED) assert.ok(fs.existsSync(path.join(ROOT, rel)), rel);
});

test('no file in the source archive names a private repo, path, issue or missing doc', () => {
  assert.deepEqual(sourceTextProblems(sourceFiles()), []);
});

test('the source archive may name the public deps-mirror, and no other org repo', () => {
  const file = (text) => [{ path: 'scripts/x.sh', read: () => Buffer.from(text) }];
  const orgRepo = (name) => ['phoenician-chat-org', name].join('/');
  assert.deepEqual(sourceTextProblems(file(`DEPS_REPO=${orgRepo('deps-mirror')}\n`)), []);
  assert.deepEqual(sourceTextProblems(file(`REPO=${orgRepo('deps-mirror-old')}\n`)).map((p) => p.rule), ['private org repo']);
  assert.deepEqual(sourceTextProblems(file(`REPO=${orgRepo('phoenician-core')}\n`)).map((p) => p.rule), ['private org repo']);
});

test('the leak check reads every file but c-toxcore, vendored code, lockfiles and binaries', () => {
  const skipped = sourceFiles().filter(({ path: rel }) => !isLeakChecked(rel) && !rel.startsWith(`${TOX}lib/c-toxcore/`));
  assert.ok(skipped.length > 0);
  for (const { path: rel, read: bytes } of skipped) {
    assert.ok(/\/vendor\/|(^|\/)package-lock\.json$/.test(rel) || !isUtf8(bytes()) || bytes().includes(0), rel);
  }
});

test('a leak in any archive file stops the packaging and is named; the same text in vendored code does not', () => {
  const leak = Buffer.from(`one\n// ${['', 'mnt', 'c', 'code'].join('/')}\n`);
  const at = (rel) => [{ path: rel, read: () => leak }];
  for (const rel of ['src/a.js', 'scripts/a.sh', `${CORE}js/lib/vendor/NOTICE.md`, `${ENGINE}test/a.test.mjs`, `${CORE}docs/a.md`, `${TOX}docs/DESIGN.md`]) {
    assert.throws(() => assertPublicText(at(rel)), (error) => error.message.includes(`${rel}:2 drive path`), rel);
  }
  assertPublicText(at(`${CORE}js/lib/vendor/a.js`));
  assert.match(read('scripts/package-source.mjs'), /^assertPublicText\(files\);$/m);
});

const LINK = /\]\(([^)\s]+)\)/g;
const QUOTED_PATH = /`((?:src|terminal|desktop|android|scripts|packaging|art|keys|docs|test|lib)\/[^`\s]*)`/g;
const pathsNamedIn = (text) => [...text.matchAll(LINK), ...text.matchAll(QUOTED_PATH)].map(([, target]) => target.split('#')[0])
  .filter((target) => target && !/^[a-z]+:/.test(target));

test('every file and folder that README.md and SECURITY.md name is in the source archive', () => {
  const files = sourceFiles().map((f) => f.path);
  for (const doc of ['README.md', 'SECURITY.md']) {
    const named = pathsNamedIn(read(doc));
    assert.ok(named.length > 0, doc);
    for (const target of named) assert.ok(files.some((rel) => rel === target || rel.startsWith(target.endsWith('/') ? target : `${target}/`)), `${doc}: ${target}`);
  }
});

const IN_GIT = fs.existsSync(path.join(ROOT, '.git'));
const git = (cwd, ...args) => execFileSync('git', [
  '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'protocol.file.allow=always', ...args,
], { cwd, encoding: 'utf8', maxBuffer: 1 << 26, stdio: ['ignore', 'pipe', 'pipe'] });
const blobId = (bytes) => createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function writeTree(root, files) {
  for (const [rel, bytes] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), bytes);
  }
}

function committedEntries(root, commit = 'HEAD', prefix = '') {
  return git(path.join(root, prefix), 'ls-tree', '-r', '-z', commit).split('\0').filter(Boolean).flatMap((entry) => {
    const [, mode, id, rel] = /^(\d+) \w+ (\w+)\t(.*)$/s.exec(entry);
    return mode === '160000' ? committedEntries(root, id, `${prefix}${rel}/`) : [[`${prefix}${rel}`, { mode, id }]];
  });
}

const DRIVER = 'lib/tox-phoenician';

function windowsStyleCheckout(t) {
  const dir = tempDir(t, 'pa-source-git-');
  const driver = path.join(dir, 'driver');
  const app = path.join(dir, 'app');
  writeTree(driver, { 'src/driver.js': 'one\ntwo\n' });
  writeTree(app, { 'scripts/tool.sh': '#!/bin/sh\ntrue\n', 'scripts/plain.sh': '#!/bin/sh\ntrue\n', 'src/crlf.txt': 'kept\r\n' });
  for (const repo of [driver, app]) {
    git(repo, 'init', '-q');
    git(repo, 'config', 'core.autocrlf', 'false');
    git(repo, 'add', '.');
  }
  git(driver, 'commit', '-qm', 'one');
  git(app, 'update-index', '--chmod=+x', 'scripts/tool.sh');
  git(app, 'submodule', '--quiet', 'add', driver, DRIVER);
  git(app, 'commit', '-qm', 'one');
  for (const [repo, rel] of [[app, 'scripts/tool.sh'], [app, 'scripts/plain.sh'], [path.join(app, DRIVER), 'src/driver.js']]) {
    git(repo, 'config', 'core.autocrlf', 'false');
    fs.rmSync(path.join(repo, rel));
    git(repo, '-c', 'core.autocrlf=true', 'checkout', '--', rel);
    assert.match(fs.readFileSync(path.join(repo, rel), 'utf8'), /\r\n/);
  }
  return app;
}

test('the source archive takes tracked files only, with the bytes and modes of the commit and not of the checkout', (t) => {
  const app = windowsStyleCheckout(t);
  writeTree(app, { 'scripts/stray.sh': 'stray\n' });
  assert.deepEqual(sourceFiles(app).map(({ path: rel, executable, read: bytes }) => [rel, executable, bytes().toString()]), [
    [`${DRIVER}/src/driver.js`, false, 'one\ntwo\n'],
    ['scripts/plain.sh', false, '#!/bin/sh\ntrue\n'],
    ['scripts/tool.sh', true, '#!/bin/sh\ntrue\n'],
    ['src/crlf.txt', false, 'kept\r\n'],
  ]);
});

test('an uncommitted change or a moved submodule refuses the source archive; line endings and untracked files do not', (t) => {
  const app = windowsStyleCheckout(t);
  const driver = path.join(app, DRIVER);
  const commit = (repo) => git(repo, 'commit', '-qam', 'next');
  writeTree(app, { 'scripts/stray.sh': 'stray\n' });
  assertCommitted(app);

  writeTree(app, { 'src/crlf.txt': 'changed\r\n' });
  assert.throws(() => assertCommitted(app), /src\/crlf\.txt/);
  assert.equal(sourceFiles(app).find((f) => f.path === 'src/crlf.txt').read().toString(), 'kept\r\n');
  git(app, 'add', 'src/crlf.txt');
  assert.throws(() => assertCommitted(app), /src\/crlf\.txt/);
  commit(app);
  assertCommitted(app);

  writeTree(driver, { 'src/driver.js': 'three\n' });
  assert.throws(() => assertCommitted(app), /lib\/tox-phoenician\/src\/driver\.js/);
  commit(driver);
  assert.throws(() => assertCommitted(app), /lib\/tox-phoenician$/m);
  assert.equal(sourceFiles(app).find((f) => f.path === `${DRIVER}/src/driver.js`).read().toString(), 'one\ntwo\n');
  git(app, 'add', DRIVER);
  assert.throws(() => assertCommitted(app), /lib\/tox-phoenician$/m);
});

test('a submodule that is not checked out refuses the source archive', (t) => {
  const app = windowsStyleCheckout(t);
  git(app, 'submodule', '--quiet', 'deinit', '-f', DRIVER);
  assert.throws(() => sourceFiles(app), /lib\/tox-phoenician is not checked out/);
});

test('the archive time comes from this repo or SOURCE_DATE_EPOCH, never from a repository above an unpacked archive', (t) => {
  const above = tempDir(t, 'pa-epoch-');
  const app = path.join(above, 'app');
  fs.mkdirSync(app);
  git(above, 'init', '-q');
  git(above, 'commit', '-q', '--allow-empty', '-m', 'above');
  const given = process.env.SOURCE_DATE_EPOCH;
  t.after(() => { if (given === undefined) delete process.env.SOURCE_DATE_EPOCH; else process.env.SOURCE_DATE_EPOCH = given; });
  delete process.env.SOURCE_DATE_EPOCH;
  assert.throws(() => lastCommitTime(app), /not a git checkout: set SOURCE_DATE_EPOCH/);
  git(app, 'init', '-q');
  git(app, 'commit', '-q', '--allow-empty', '--date=@1000000000', '-m', 'app');
  assert.equal(lastCommitTime(app), git(app, 'log', '-1', '--format=%ct').trim());
  process.env.SOURCE_DATE_EPOCH = '1234567890';
  assert.equal(lastCommitTime(app), '1234567890');
});

test('BUILDING.md clones the c-toxcore tag that the notices name', () => {
  const [, version] = /^\| c-toxcore (\S+) \|/m.exec(read('THIRD-PARTY-NOTICES.md'));
  assert.ok(read('BUILDING.md').includes(`--branch v${version} https://github.com/TokTok/c-toxcore `));
});

test('every source file has the bytes and mode its own repo committed', { skip: !IN_GIT }, () => {
  const committed = new Map(committedEntries(ROOT));
  const files = sourceFiles();
  assert.ok(files.some((f) => f.executable));
  for (const { path: rel, executable, read: bytes } of files) {
    const { id, mode } = committed.get(rel);
    assert.equal(blobId(bytes()), id, rel);
    assert.equal(executable, mode === '100755', rel);
  }
});

test('without .git the source list is the unpacked tree: same paths and bytes, no build output', (t) => {
  const dir = tempDir(t, 'pa-source-unpacked-');
  const files = sourceFiles();
  for (const { path: rel, executable, read: bytes } of files) {
    writeTree(dir, { [rel]: bytes() });
    fs.chmodSync(path.join(dir, rel), executable ? 0o755 : 0o644);
  }
  writeTree(dir, Object.fromEntries(['node_modules/x/src/a.js', 'dist/a.js', 'android/build/a.js', 'android/app/build/a.js',
    'lib/tox-phoenician/native/build/a.o', 'lib/tox-phoenician/lib/c-toxcore/build/a.o'].map((rel) => [rel, 'built'])));
  assertCommitted(dir);
  const unpacked = sourceFiles(dir);
  assert.deepEqual(unpacked.map((f) => f.path), files.map((f) => f.path));
  unpacked.forEach((file, i) => {
    assert.ok(file.read().equals(files[i].read()), file.path);
    if (process.platform !== 'win32') assert.equal(file.executable, files[i].executable, file.path);
  });
});

test('the brand wordmark is the art/ mark, byte for byte', () => {
  assert.equal(BRAND_WORDMARK_SVG, read(BRAND_WORDMARK_FILE), BRAND_WORDMARK_FILE);
});

test('one pin file names the tor bundle both fetch scripts take, and the key that signs it', () => {
  const pins = Object.fromEntries(read('scripts/tor-pin.sh').split('\n')
    .map((line) => /^([A-Z0-9_]+)=([^"$\s]+)$/.exec(line)).filter(Boolean).map(([, name, value]) => [name, value]));
  assert.match(pins.TOR_BROWSER_VERSION, /^\d+\.\d+(\.\d+)?$/);
  assert.match(pins.TOR_LINUX_SHA256, /^[0-9a-f]{64}$/);
  assert.match(pins.TOR_ANDROID_SHA256, /^[0-9a-f]{64}$/);
  assert.notEqual(pins.TOR_LINUX_SHA256, pins.TOR_ANDROID_SHA256);
  assert.match(pins.TOR_KEY_FPR, /^[0-9A-F]{40}$/);
  assert.ok(read('keys/tor-browser-developers.asc').startsWith('-----BEGIN PGP PUBLIC KEY BLOCK-----'));
  assert.equal(pkg.scripts['fetch:tor'], 'scripts/fetch-tor.sh');
});

test('the built-in bridges are obfs4 and snowflake lines, one line each', () => {
  assert.deepEqual(Object.keys(BUILT_IN_BRIDGES), ['obfs4', 'snowflake']);
  for (const [kind, lines] of Object.entries(BUILT_IN_BRIDGES)) {
    assert.ok(lines.length > 0, kind);
    for (const line of lines) {
      assert.ok(line.startsWith(`${kind} `), line);
      assert.doesNotMatch(line, /[\r\n]/);
    }
  }
});

test('the packages ship the same notices file the Linux checks compare', () => {
  const check = read('scripts/check-linux-packages.sh');
  assert.match(check, /^legal=\(LICENSE COPYRIGHT THIRD-PARTY-NOTICES\.md NotoSansPhoenician-OFL\.txt\)$/m);
  assert.deepEqual([...LEGAL_FILES], ['LICENSE', 'COPYRIGHT', 'THIRD-PARTY-NOTICES.md', 'NotoSansPhoenician-OFL.txt']);
  for (const name of ['phoenician-chat-app-terminal-$version-linux-x64.tar.gz', 'phoenician-chat-app-$version-x86_64.AppImage',
    'phoenician-chat-app-$version-source.tar.gz', 'simplex-chat-v*-source.tar.gz', 'tor-expert-bundle-', 'scripts/check-toxcore-source.sh" "$dist"', 'scripts/check-deb-old-purge.sh" "$deb"']) {
    assert.ok(check.includes(name), name);
  }
  assert.equal(read('NotoSansPhoenician-OFL.txt'), read('lib/tox-phoenician/NotoSansPhoenician-OFL.txt'));
});

test('the packages take tor, lyrebird, tor\'s three libraries, the stamp and the four licence texts, or refuse', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-tor-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  assert.throws(() => torFiles(root), /missing: run scripts\/fetch-tor\.sh first/);
  const expected = [...TOR_FILES.map((f) => `${TOR_DIR}/${f}`), ...TOR_LICENSE_DOCS.map((f) => `${TOR_DIR}/docs/${f}`)];
  for (const rel of expected) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), '');
  }
  assert.deepEqual(torFiles(root), expected);
  assert.ok(expected.includes(`${TOR_DIR}/tor`) && expected.includes(`${TOR_DIR}/lyrebird`) && expected.includes(`${TOR_DIR}/SOURCE`));
  assert.equal(expected.some((rel) => /geoip|conjure/.test(rel)), false);
  fs.rmSync(path.join(root, TOR_DIR, 'docs', 'lyrebird.txt'));
  assert.throws(() => torFiles(root), /lyrebird\.txt missing/);
});

test('the tor source pins name tor, its four libraries and the build recipe, each by commit and the sha256 of its mirrored tar', () => {
  const pin = read('scripts/tor-pin.sh');
  const sources = [...pin.matchAll(/^ {2}"(\S+) (https:\/\/\S+) (\S+) ([0-9a-f]{40}) ([0-9a-f]{64})"$/gm)];
  assert.deepEqual(sources.map((m) => m[1]), ['tor', 'libevent', 'zlib', 'zstd', 'tor-browser-build']);
  assert.equal(new Set(sources.map((m) => m[5])).size, sources.length);
  assert.match(pin, /^TOR_OPENSSL_VERSION=\d+\.\d+\.\d+$/m);
  assert.match(pin, /^TOR_OPENSSL_FILE="openssl-\$TOR_OPENSSL_VERSION\.tar\.gz"$/m);
  assert.match(pin, /^TOR_OPENSSL_SHA256=[0-9a-f]{64}$/m);
  assert.match(pin, /^TOR_OPENSSL_URL="https:\/\/\S+\/\$TOR_OPENSSL_FILE"$/m);
  assert.ok(read('THIRD-PARTY-NOTICES.md').includes('tor-expert-bundle-16.0.4-source.tar.gz'));
});

const shellToolsMissing = process.platform === 'win32' ? 'bash here may be the WSL launcher; the candidate build runs this test in WSL'
  : ['bash', 'git', 'tar', 'gzip'].find((tool) => spawnSync(tool, ['--version']).status !== 0);

function gitIn(dir, ...args) {
  const r = spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false',
    '-c', 'protocol.file.allow=always', '-c', 'init.defaultBranch=main', ...args], { cwd: dir, encoding: 'utf8' });
  assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}

function fakeToxcore(root) {
  const cmp = path.join(root, 'cmp');
  const toxcore = path.join(root, 'c-toxcore');
  fs.mkdirSync(cmp);
  fs.mkdirSync(toxcore);
  gitIn(cmp, 'init', '-q');
  fs.writeFileSync(path.join(cmp, 'cmp.c'), 'int cmp;\n');
  gitIn(cmp, 'add', '.');
  gitIn(cmp, 'commit', '-q', '-m', 'cmp');
  gitIn(toxcore, 'init', '-q');
  fs.writeFileSync(path.join(toxcore, 'LICENSE'), 'GPL\n');
  gitIn(toxcore, 'submodule', '-q', 'add', cmp, 'third_party/cmp');
  gitIn(toxcore, 'add', '.');
  gitIn(toxcore, 'commit', '-q', '-m', 'toxcore');
  gitIn(toxcore, 'tag', 'v0.0.1');
  return toxcore;
}

const packageToxcoreSource = (toxcore, dist) => spawnSync('bash', [path.join(ROOT, 'scripts/package-toxcore-source.sh'), dist],
  { env: { ...process.env, TOXCORE_DIR: toxcore }, encoding: 'utf8' });

test('the c-toxcore source archive holds the tagged commit and its cmp submodule, the same bytes on every run', { skip: shellToolsMissing }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-toxcore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const toxcore = fakeToxcore(root);
  const archives = ['a', 'b'].map((run) => {
    const dist = path.join(root, run);
    const r = packageToxcoreSource(toxcore, dist);
    assert.equal(r.status, 0, r.stderr);
    return fs.readFileSync(path.join(dist, 'c-toxcore-v0.0.1-source.tar.gz'));
  });
  assert.ok(archives[0].equals(archives[1]));
  const listing = spawnSync('tar', ['-tzf', path.join(root, 'a', 'c-toxcore-v0.0.1-source.tar.gz')], { encoding: 'utf8' }).stdout.split('\n');
  for (const rel of ['LICENSE', 'third_party/cmp/cmp.c', 'SOURCES']) assert.ok(listing.includes(`c-toxcore-v0.0.1-source/${rel}`), rel);
  const sources = spawnSync('tar', ['-xzOf', path.join(root, 'a', 'c-toxcore-v0.0.1-source.tar.gz'), 'c-toxcore-v0.0.1-source/SOURCES'], { encoding: 'utf8' }).stdout;
  assert.ok(sources.split('\n').includes(`c-toxcore https://github.com/TokTok/c-toxcore v0.0.1 ${gitIn(toxcore, 'rev-parse', 'HEAD')}`));
});

test('the c-toxcore source archive is refused for an untagged commit, uncommitted changes or a missing cmp', { skip: shellToolsMissing }, (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'app-toxcore-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const toxcore = fakeToxcore(root);
  const refused = () => {
    const dist = path.join(root, 'dist');
    const r = packageToxcoreSource(toxcore, dist);
    return r.status !== 0 && !fs.existsSync(path.join(dist, 'c-toxcore-v0.0.1-source.tar.gz'));
  };
  fs.appendFileSync(path.join(toxcore, 'LICENSE'), 'changed\n');
  assert.ok(refused(), 'uncommitted change');
  gitIn(toxcore, 'commit', '-q', '-am', 'after the tag');
  assert.ok(refused(), 'untagged commit');
  gitIn(toxcore, 'checkout', '-q', 'v0.0.1');
  gitIn(toxcore, 'submodule', 'deinit', '-q', '-f', 'third_party/cmp');
  assert.ok(refused(), 'cmp not checked out');
});

const checkToxcoreSource = (dist, toxcore) => spawnSync('bash', [path.join(ROOT, 'scripts/check-toxcore-source.sh'), dist, toxcore], { encoding: 'utf8' });

test('the c-toxcore source archive must be the checkout\'s commit, or without git hold the same files', { skip: shellToolsMissing }, (t) => {
  const root = tempDir(t, 'app-toxcore-check-');
  const toxcore = fakeToxcore(root);
  const dist = path.join(root, 'dist');
  assert.equal(packageToxcoreSource(toxcore, dist).status, 0);
  const accepted = (dir) => {
    const r = checkToxcoreSource(dist, dir);
    assert.equal(r.status, 0, r.stderr);
  };
  const refused = (dir, reason) => {
    const r = checkToxcoreSource(dist, dir);
    assert.equal(r.status, 1);
    assert.match(r.stderr, reason);
  };
  accepted(toxcore);

  gitIn(root, 'init', '-q');
  gitIn(root, 'commit', '-q', '--allow-empty', '-m', 'above');
  const unpacked = path.join(root, 'unpacked');
  fs.cpSync(toxcore, unpacked, { recursive: true, filter: (file) => path.basename(file) !== '.git' });
  accepted(unpacked);
  fs.rmSync(path.join(unpacked, 'LICENSE'));
  accepted(unpacked);
  fs.appendFileSync(path.join(unpacked, 'third_party/cmp/cmp.c'), 'changed\n');
  refused(unpacked, /cmp\.c.*differ/);
  fs.copyFileSync(path.join(toxcore, 'third_party/cmp/cmp.c'), path.join(unpacked, 'third_party/cmp/cmp.c'));
  fs.writeFileSync(path.join(unpacked, 'patch.c'), 'added\n');
  refused(unpacked, /Only in .*unpacked: patch\.c/);

  gitIn(toxcore, 'commit', '-q', '--allow-empty', '-m', 'next');
  gitIn(toxcore, 'tag', 'v0.0.2');
  refused(toxcore, /not the commit the Tox addon was built from/);

  const archive = path.join(dist, 'c-toxcore-v0.0.1-source.tar.gz');
  fs.copyFileSync(archive, path.join(dist, 'c-toxcore-v0.0.2-source.tar.gz'));
  refused(toxcore, /more than one/);
  fs.rmSync(archive);
  refused(toxcore, /c-toxcore-v0\.0\.2-source/);
  fs.rmSync(path.join(dist, 'c-toxcore-v0.0.2-source.tar.gz'));
  refused(toxcore, /no c-toxcore source archive/);
});

const debToolsMissing = process.platform === 'win32' ? 'builds and installs .deb files'
  : ['bash', 'fakeroot', 'dpkg-deb', 'update-alternatives'].find((tool) => spawnSync(tool, ['--version']).status !== 0)
    ?? (!fs.existsSync(upstreamTemplate('')) && 'app-builder-lib is not installed');

function debWithScripts(dir, postinst) {
  const stage = path.join(dir, 'new');
  const files = {
    'DEBIAN/control': `Package: ${DEB_PACKAGE_NAME}\nVersion: 1.1.0\nArchitecture: amd64\nMaintainer: t\nDescription: t\nConflicts: phoenician (<< 1.1.0)\nReplaces: phoenician (<< 1.1.0)\n`,
    'DEBIAN/preinst': read('scripts/deb-preinst.sh'),
    'DEBIAN/postinst': postinst,
    'DEBIAN/postrm': debScript(AFTER_REMOVE),
    [PROGRAM]: '',
    'opt/Phoenician/chrome-sandbox': '',
    'opt/Phoenician/resources/apparmor-profile': 'new profile',
  };
  fs.rmSync(stage, { recursive: true, force: true });
  writeTree(stage, files);
  for (const script of ['preinst', 'postinst', 'postrm']) fs.chmodSync(path.join(stage, 'DEBIAN', script), 0o755);
  fs.mkdirSync(path.join(stage, 'usr/bin'), { recursive: true });
  fs.symlinkSync(`/${PROGRAM}`, path.join(stage, COMMAND_LINK));
  const deb = path.join(dir, 'new.deb');
  execFileSync('dpkg-deb', ['--root-owner-group', '-b', stage, deb]);
  return deb;
}

test('a purge of the 1.0.x package after the move leaves the new link and profile; a package that shares either is refused', { skip: debToolsMissing }, (t) => {
  const dir = tempDir(t, 'pa-old-purge-');
  const check = (postinst) => spawnSync('bash', [path.join(ROOT, 'scripts/check-deb-old-purge.sh'), debWithScripts(dir, postinst)], { encoding: 'utf8' });
  const ours = debScript(AFTER_INSTALL);
  const good = check(ours);
  assert.equal(good.status, 0, good.stderr);

  const refused = (postinst, reason) => {
    const r = check(postinst);
    assert.equal(r.status, 1);
    assert.match(r.stderr, reason);
  };
  const repair = renderTemplate(COMMAND_LINK_REPAIR);
  refused(replaceOnce(ours, repair, ''), /after the move, the command link is missing/);
  refused(replaceOnce(ours, repair, `update-alternatives --install '/${COMMAND_LINK}' '${DESKTOP_EXECUTABLE}' '/${PROGRAM}' 100`), /purging phoenician took the command link/);
  refused(`${ours}\nln -sfn "$APPARMOR_PROFILE_TARGET" '/${OLD_PROFILE}'\n`, /the 1\.0\.x AppArmor profile is still there/);
  refused(`${ours}\ntouch /home/x /root/y\n`, /would act outside the test root/);
});

test('electron-builder runs at the last commit\'s time, or at a SOURCE_DATE_EPOCH already set', () => {
  const { SOURCE_DATE_EPOCH: _, ...unset } = process.env;
  assert.equal(packageBuildEnv(unset).SOURCE_DATE_EPOCH, lastCommitTime());
  assert.equal(packageBuildEnv({ ...unset, SOURCE_DATE_EPOCH: '1700000000' }).SOURCE_DATE_EPOCH, '1700000000');
  assert.equal(packageBuildEnv({ PATH: 'x' }).PATH, 'x');
  assert.match(read('scripts/electron-package.mjs'), /env: packageBuildEnv\(\)/);
});
