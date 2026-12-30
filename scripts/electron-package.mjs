import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DESKTOP_ICON } from '../src/brand.js';
import { ROOT, lastCommitTime, stageLegalFiles } from './package-files.mjs';
import { setPackageModes } from './package-modes.mjs';

const MODES_HOOK = path.join(ROOT, 'scripts', 'package-modes.mjs');
const stagedIcon = (stage) => path.join(stage, path.basename(DESKTOP_ICON));

export function stagedConfig(config, stage) {
  return {
    ...config,
    directories: { ...config.directories, output: path.join(stage, 'out') },
    afterPack: MODES_HOOK,
    linux: { ...config.linux, icon: stagedIcon(stage) },
  };
}

export function packageBuildEnv(env = process.env) {
  return env.SOURCE_DATE_EPOCH ? env : { ...env, SOURCE_DATE_EPOCH: lastCommitTime() };
}

export function buildElectronPackage({ target, extension, configName, makeConfig, extraFiles = {}, extraLinks = {} }) {
  if (process.platform !== 'linux') throw new Error(`package the ${target} on Linux (the addons are Linux binaries)`);
  process.umask(0o022);
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'pa-electron-'));
  try {
    fs.copyFileSync(path.join(ROOT, DESKTOP_ICON), stagedIcon(stage));
    for (const [name, content] of Object.entries(extraFiles)) fs.writeFileSync(path.join(stage, name), content);
    for (const [name, target] of Object.entries(extraLinks)) fs.symlinkSync(target, path.join(stage, name));
    setPackageModes(stage);
    stageLegalFiles();
    const configFile = path.join(ROOT, 'build', configName);
    fs.writeFileSync(configFile, `${JSON.stringify(stagedConfig(makeConfig(stage), stage), null, 2)}\n`);
    execFileSync(
      path.join(ROOT, 'node_modules', '.bin', 'electron-builder'),
      ['--linux', target, '--x64', '--publish', 'never', '--config', configFile],
      { cwd: ROOT, stdio: 'inherit', env: packageBuildEnv() },
    );
    const out = path.join(stage, 'out');
    const built = fs.readdirSync(out).filter((f) => f.endsWith(extension));
    if (built.length !== 1) throw new Error(`expected one ${extension} from electron-builder, found ${built.length}`);
    fs.mkdirSync(path.join(ROOT, 'dist'), { recursive: true });
    fs.copyFileSync(path.join(out, built[0]), path.join(ROOT, 'dist', built[0]));
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
  }
}
