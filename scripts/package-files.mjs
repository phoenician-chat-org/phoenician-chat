import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { ROOT, APP_ID, LEGAL_FILES, moduleGraph } from '../android/assets.mjs';
import { PHOENICIAN_BRAND, TOR_DIR, DESKTOP_ICON, DESKTOP_ID, LICENSE_FILE } from '../src/brand.js';
import { DESCRIPTION, TERMS } from '../src/text/legal.js';

export { ROOT, LEGAL_FILES, TOR_DIR, moduleGraph };
export const TOR_FILES = Object.freeze(['tor', 'lyrebird', 'libcrypto.so.3', 'libssl.so.3', 'libevent-2.1.so.7', 'SOURCE']);
export const TOR_LICENSE_DOCS = Object.freeze(['tor.txt', 'openssl.txt', 'libevent.txt', 'lyrebird.txt']);
export const TOX_ADDON = 'lib/tox-phoenician/build/tox.node';
export const SIMPLEX_ADDON = 'lib/simplex-phoenician/build/simplex.node';
export const LIBSIMPLEX_DIR = 'lib/simplex-phoenician/build/libsimplex';
export const ADDONS = Object.freeze([TOX_ADDON, SIMPLEX_ADDON]);

export function nativeFiles(root = ROOT) {
  for (const addon of ADDONS) {
    if (!fs.existsSync(path.join(root, addon))) throw new Error(`${addon} missing: run npm run build:native first`);
  }
  const dir = path.join(root, LIBSIMPLEX_DIR);
  if (!fs.existsSync(path.join(dir, 'libsimplex.so'))) throw new Error(`${LIBSIMPLEX_DIR} missing: run scripts/fetch-libsimplex.sh first`);
  return [...ADDONS, ...fs.readdirSync(dir).sort().map((f) => `${LIBSIMPLEX_DIR}/${f}`), ...torFiles(root)];
}

export function torFiles(root = ROOT) {
  const files = [...TOR_FILES.map((f) => `${TOR_DIR}/${f}`), ...TOR_LICENSE_DOCS.map((f) => `${TOR_DIR}/docs/${f}`)];
  for (const rel of files) {
    if (!fs.existsSync(path.join(root, rel))) throw new Error(`${rel} missing: run scripts/fetch-tor.sh first`);
  }
  return files;
}

export const TERMINAL_LAUNCHER = 'phoenician-chat';
export const DESKTOP_EXECUTABLE = DESKTOP_ID;
export const PRELOAD = 'lib/phoenician-chat-engine/desktop/preload.cjs';
export const LEGAL_STAGE_DIR = 'build/legal';

export function stageLegalFiles(root = ROOT) {
  const dir = path.join(root, LEGAL_STAGE_DIR);
  fs.mkdirSync(dir, { recursive: true });
  for (const file of LEGAL_FILES) fs.copyFileSync(path.join(root, file), path.join(dir, file));
}

const URL_ASSET = /new URL\(\s*['"]([^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g;

export function urlAssets(files, root = ROOT) {
  const found = new Set();
  for (const rel of files) {
    if (!/\.(m?js|cjs)$/.test(rel)) continue;
    const source = fs.readFileSync(path.join(root, rel), 'utf8');
    for (const [, target] of source.matchAll(URL_ASSET)) {
      const asset = path.posix.normalize(path.posix.join(path.posix.dirname(rel), target));
      if (fs.existsSync(path.join(root, asset)) && fs.statSync(path.join(root, asset)).isFile()) found.add(asset);
    }
  }
  return [...found];
}

function withUrlAssets(files) {
  return [...new Set([...files, ...urlAssets(files)])];
}

export function terminalFiles() {
  return withUrlAssets([...moduleGraph('terminal/main.js'), ...LEGAL_FILES]);
}

export function desktopFiles() {
  return withUrlAssets([
    ...moduleGraph('desktop/main.js', { external: ['electron'] }),
    PRELOAD,
    DESKTOP_ICON,
    LICENSE_FILE,
    ...Object.values(PHOENICIAN_BRAND.assets),
  ]).sort();
}

export const CANDIDATE_ENV = 'PHOENICIAN_CANDIDATE';

export function packagingCandidate(env = process.env) {
  const value = env[CANDIDATE_ENV] || '0';
  if (!/^(0|[1-9][0-9]?)$/.test(value)) throw new Error(`${CANDIDATE_ENV} must be an integer from 0 to 99, not '${value}'`);
  return Number(value);
}

export const DEB_PACKAGE_NAME = 'phoenician-chat';
export const DEB_REPLACED_PACKAGE = 'phoenician (<< 1.1.0)';
export const DEB_COMMAND_LINK = Object.freeze({
  path: `/usr/bin/${DESKTOP_EXECUTABLE}`, target: `/opt/${PHOENICIAN_BRAND.productName}/${DESKTOP_EXECUTABLE}`,
});
export const DEB_APT_KEYRING = Object.freeze({ path: '/usr/share/keyrings/phoenician-chat.asc', source: 'keys/apt-repo.asc' });
export const DEB_PREINST = 'scripts/deb-preinst.sh';
export const DEB_AFTER_INSTALL = 'packaging/deb/after-install.tpl';
export const DEB_AFTER_REMOVE = 'packaging/deb/after-remove.tpl';
export const DEB_MAINTAINER = 'Phoenician <developer@phoenician.chat>';
export const DEB_DEPENDS = Object.freeze([
  'libgtk-3-0', 'libnotify4', 'libnss3', 'libxss1', 'libxtst6', 'xdg-utils', 'libatspi2.0-0', 'libuuid1', 'libsecret-1-0',
]);

export const STORE_NAME = 'Phoenician: Private Messenger';
export const STORE_DEVELOPER = 'Phoenician Chat';
export const STORE_SUMMARY = 'End-to-end encrypted messaging over Tor using the Tox and SimpleX networks.';
export const STORE_DESCRIPTION = `${DESCRIPTION} ${TERMS}`;
export const STORE_KEYWORDS = Object.freeze([
  'private messenger', 'encrypted chat', 'end-to-end encryption', 'secure messaging', 'post-quantum', 'ML-KEM',
  'ECDH', 'hybrid encryption', 'Tor', 'Tox', 'SimpleX', 'peer-to-peer', 'no account', 'no phone number', 'open source',
]);
export const METAINFO_FILE = `${APP_ID}.metainfo.xml`;

function xmlText(text) {
  return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

export function appStreamMetainfo() {
  const { license, homepage } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<component type="desktop-application">',
    `  <id>${APP_ID}</id>`,
    '  <metadata_license>CC0-1.0</metadata_license>',
    `  <project_license>${xmlText(license)}</project_license>`,
    `  <name>${xmlText(STORE_NAME)}</name>`,
    `  <summary>${xmlText(STORE_SUMMARY.replace(/\.$/, ''))}</summary>`,
    '  <developer id="chat.phoenician">',
    `    <name>${xmlText(STORE_DEVELOPER)}</name>`,
    '  </developer>',
    '  <description>',
    `    <p>${xmlText(STORE_DESCRIPTION)}</p>`,
    '  </description>',
    `  <launchable type="desktop-id">${DESKTOP_EXECUTABLE}.desktop</launchable>`,
    `  <icon type="stock">${DESKTOP_EXECUTABLE}</icon>`,
    `  <url type="homepage">${xmlText(homepage)}</url>`,
    '  <categories>',
    '    <category>Network</category>',
    '    <category>InstantMessaging</category>',
    '  </categories>',
    '  <keywords>',
    ...STORE_KEYWORDS.map((k) => `    <keyword>${xmlText(k)}</keyword>`),
    '  </keywords>',
    '  <provides>',
    `    <binary>${TERMINAL_LAUNCHER}</binary>`,
    '  </provides>',
    '  <content_rating type="oars-1.1"/>',
    '</component>',
    '',
  ].join('\n');
}

export function linuxPackagingBase(files, { candidate = packagingCandidate() } = {}) {
  return {
    appId: APP_ID,
    productName: PHOENICIAN_BRAND.productName,
    executableName: DESKTOP_EXECUTABLE,
    directories: { output: 'dist' },
    toolsets: { appimage: '1.0.3' },
    extraMetadata: { main: 'desktop/main.js', desktopName: `${DESKTOP_EXECUTABLE}.desktop`, phoenicianCandidate: candidate },
    files,
    asarUnpack: [...ADDONS, `${LIBSIMPLEX_DIR}/**`, `${TOR_DIR}/**`],
    extraFiles: [{ from: LEGAL_STAGE_DIR, to: '.', filter: [...LEGAL_FILES] }],
    electronFuses: {
      runAsNode: false,
      enableNodeOptionsEnvironmentVariable: false,
      enableNodeCliInspectArguments: false,
      onlyLoadAppFromAsar: true,
      enableCookieEncryption: true,
      grantFileProtocolExtraPrivileges: false,
    },
    linux: {
      icon: DESKTOP_ICON,
      syncDesktopName: true,
      category: 'Network',
      synopsis: STORE_SUMMARY,
      description: STORE_SUMMARY,
    },
  };
}

export function appImageConfig(files, options = {}) {
  const base = linuxPackagingBase(files, options);
  return {
    ...base,
    linux: { ...base.linux, target: ['AppImage'], artifactName: 'phoenician-chat-app-${version}-${arch}.${ext}' },
  };
}

export function debConfig(files, { metainfoPath = METAINFO_FILE, commandLinkPath = DESKTOP_EXECUTABLE, aptKeyringPath = DEB_APT_KEYRING.source, ...options } = {}) {
  const base = linuxPackagingBase(files, options);
  return {
    ...base,
    extraMetadata: { ...base.extraMetadata, phoenicianInstall: 'apt' },
    linux: {
      ...base.linux, target: ['deb'], artifactName: 'phoenician-chat-app-${version}-amd64.${ext}', maintainer: DEB_MAINTAINER,
    },
    deb: {
      packageName: DEB_PACKAGE_NAME,
      depends: [...DEB_DEPENDS],
      afterInstall: path.join(ROOT, DEB_AFTER_INSTALL),
      afterRemove: path.join(ROOT, DEB_AFTER_REMOVE),
      fpm: [
        '--description', `${STORE_SUMMARY}\n${STORE_DESCRIPTION}`,
        '--before-install', path.join(ROOT, DEB_PREINST),
        '--conflicts', DEB_REPLACED_PACKAGE,
        '--replaces', DEB_REPLACED_PACKAGE,
        `${commandLinkPath}=${DEB_COMMAND_LINK.path}`,
        `${metainfoPath}=/usr/share/metainfo/${METAINFO_FILE}`,
        `${aptKeyringPath}=${DEB_APT_KEYRING.path}`,
      ],
    },
  };
}

export function lastCommitTime(root = ROOT) {
  if (process.env.SOURCE_DATE_EPOCH) return process.env.SOURCE_DATE_EPOCH;
  if (!fs.existsSync(path.join(root, '.git'))) throw new Error('not a git checkout: set SOURCE_DATE_EPOCH (seconds) for the archive mtimes, as BUILDING.md says');
  return execFileSync('git', ['log', '-1', '--format=%ct'], { cwd: root, encoding: 'utf8' }).trim();
}

export function writeTarball(tarball, parent, name) {
  const tar = execFileSync('tar', [
    '--sort=name', '--owner=0', '--group=0', '--numeric-owner', `--mtime=@${lastCommitTime()}`,
    '-C', parent, '-cf', '-', name,
  ], { maxBuffer: 1 << 30 });
  fs.mkdirSync(path.dirname(tarball), { recursive: true });
  fs.writeFileSync(tarball, execFileSync('gzip', ['-9', '-n'], { input: tar, maxBuffer: 1 << 30 }));
}
