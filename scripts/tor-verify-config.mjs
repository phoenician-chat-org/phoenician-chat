#!/usr/bin/env node
// Usage: node scripts/tor-verify-config.mjs <TOR_DIR> <WORK_DIR>   (the packaged tor accepts the engine's torrc, without a bridge and with each built-in kind)
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { torCommand, torPaths, TOR_BRIDGES } from '../lib/phoenician-chat-engine/src/tor/bundled.js';
import { DEFAULT_TOR_SETTINGS } from '../lib/phoenician-chat-engine/src/session/torSettings.js';
import { BUILT_IN_BRIDGES } from '../src/tor/bridges.js';

const [torDir, workDir] = process.argv.slice(2).map((given) => path.resolve(given));
if (!torDir || !workDir) throw new Error('Usage: node scripts/tor-verify-config.mjs <TOR_DIR> <WORK_DIR>');
const files = { tor: path.join(torDir, 'tor'), lyrebird: path.join(torDir, 'lyrebird'), libDir: torDir };

for (const bridge of TOR_BRIDGES) {
  const dataDir = path.join(workDir, bridge);
  const paths = torPaths(dataDir);
  const command = torCommand({
    files, dataDir, port: 39050, pid: process.pid, settings: { ...DEFAULT_TOR_SETTINGS, bridge }, bridges: BUILT_IN_BRIDGES,
  });
  fs.mkdirSync(paths.data, { recursive: true, mode: 0o700 });
  fs.writeFileSync(paths.defaults, '');
  fs.writeFileSync(paths.geoip, '');
  const run = spawnSync(command.file, [...command.args, '--verify-config'], { env: command.env, input: command.stdin, encoding: 'utf8' });
  if (run.status !== 0) {
    process.stderr.write(`tor refused the ${bridge} config:\n${run.stdout ?? ''}${run.stderr ?? ''}${run.error ? `${run.error.message}\n` : ''}`);
    process.exit(1);
  }
  console.log(`tor --verify-config, bridge ${bridge}: ok`);
}
