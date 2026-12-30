#!/usr/bin/env node
// Usage: <tar -tv or find -printf '%M %p\n' listing> | node scripts/package-modes.mjs <label>

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const DIRECTORY_MODE = 0o755;
export const PROGRAM_MODE = 0o755;
export const DATA_MODE = 0o644;

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

function isProgram(file) {
  const head = Buffer.alloc(ELF_MAGIC.length);
  const fd = fs.openSync(file, 'r');
  try {
    fs.readSync(fd, head, 0, head.length, 0);
  } finally {
    fs.closeSync(fd);
  }
  return head.equals(ELF_MAGIC) || head.toString('latin1', 0, 2) === '#!';
}

function setMode(file, mode) {
  fs.chmodSync(file, mode);
  const actual = fs.statSync(file).mode & 0o7777;
  if (actual !== mode) {
    throw new Error(`${file} stays at mode ${actual.toString(8)}: its file system keeps no Unix permissions, so set TMPDIR to one that does`);
  }
}

export function setPackageModes(entry) {
  const stat = fs.lstatSync(entry);
  if (stat.isSymbolicLink()) return;
  if (!stat.isDirectory()) {
    setMode(entry, isProgram(entry) ? PROGRAM_MODE : DATA_MODE);
    return;
  }
  setMode(entry, DIRECTORY_MODE);
  for (const name of fs.readdirSync(entry)) setPackageModes(path.join(entry, name));
}

export default function afterPack({ appOutDir }) {
  setPackageModes(appOutDir);
}

const LISTED_MODE = /^([-dlbcpsh])[-r][-w][-xsS][-r]([-w])[-xsS][-r]([-w])[-xtT]/;

export function writableByOthers(listing) {
  const lines = listing.split('\n').filter(Boolean);
  if (lines.length === 0) throw new Error('empty listing: nothing was checked');
  return lines.filter((line) => {
    const mode = LISTED_MODE.exec(line);
    if (!mode) throw new Error(`not a mode listing: ${line}`);
    return mode[1] !== 'l' && (mode[2] === 'w' || mode[3] === 'w');
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href) {
  const label = process.argv[2] ?? 'package';
  const loose = writableByOthers(fs.readFileSync(0, 'utf8'));
  if (loose.length > 0) {
    console.error(`${label}: ${loose.length} entries that other users can write to:`);
    console.error(loose.slice(0, 10).join('\n'));
    process.exitCode = 1;
  } else {
    console.log(`${label} file modes: ok`);
  }
}
