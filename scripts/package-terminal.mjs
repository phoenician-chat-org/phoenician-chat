#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ROOT, TERMINAL_LAUNCHER, terminalFiles, nativeFiles, writeTarball,
} from './package-files.mjs';
import { setPackageModes } from './package-modes.mjs';

if (process.platform !== 'linux') throw new Error('package the terminal client on Linux (the addons are Linux binaries)');

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const name = `phoenician-chat-app-terminal-${pkg.version}-linux-x64`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-terminal-'));
const stage = path.join(tmp, name);

const LAUNCHER = `#!/bin/sh
# Phoenician terminal client ${pkg.version}. Needs Node.js 22 or newer.
here=$(dirname "$(readlink -f "$0")")
exec node "$here/terminal/main.js" "$@"
`;

const PACKAGE_JSON = `${JSON.stringify({
  name: pkg.name, version: pkg.version, private: true, license: pkg.license, type: 'module', engines: pkg.engines,
}, null, 2)}\n`;

for (const rel of [...terminalFiles(), ...nativeFiles()]) {
  const dest = path.join(stage, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(path.join(ROOT, rel), dest);
}
fs.writeFileSync(path.join(stage, 'package.json'), PACKAGE_JSON);
fs.writeFileSync(path.join(stage, TERMINAL_LAUNCHER), LAUNCHER);
setPackageModes(stage);

const tarball = path.join(ROOT, 'dist', `${name}.tar.gz`);
writeTarball(tarball, tmp, name);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(path.relative(ROOT, tarball));
