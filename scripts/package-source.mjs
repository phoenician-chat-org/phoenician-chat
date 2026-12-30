#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT, writeTarball } from './package-files.mjs';
import { REQUIRED_SOURCE, assertCommitted, assertPublicText, sourceFiles } from './source-files.mjs';

const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const name = `phoenician-chat-app-${pkg.version}-source`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-source-'));
const stage = path.join(tmp, name);

assertCommitted();
const files = sourceFiles();
const paths = files.map((f) => f.path);
for (const required of REQUIRED_SOURCE) {
  if (!paths.includes(required)) throw new Error(`${required} missing (submodules not checked out with --recursive?)`);
}
assertPublicText(files);

for (const { path: rel, executable, read } of files) {
  const dest = path.join(stage, rel);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.writeFileSync(dest, read());
  fs.chmodSync(dest, executable ? 0o755 : 0o644);
}

const tarball = path.join(ROOT, 'dist', `${name}.tar.gz`);
writeTarball(tarball, tmp, name);
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`${path.relative(ROOT, tarball)} (${files.length} files)`);
