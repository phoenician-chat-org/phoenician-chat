// Usage: electron scripts/smoke-electron.mjs ABS_ADDON_PATH   (libsimplex inside Electron's main process, whose malloc is PartitionAlloc)

import electron from 'electron';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { setAddonPath, createNativeSimplex } from '../src/simplex/binding.js';

const { app } = electron;
const addon = process.argv.find((arg) => arg.endsWith('.node'));

app.whenReady().then(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-electron-'));
  try {
    setAddonPath(path.resolve(addon));
    const sx = createNativeSimplex({ dbPrefix: path.join(dir, 'p'), dbKey: randomBytes(32), fresh: true });
    await sx.start();
    await sx.contactIds();
    if (await sx.hasConnections()) throw new Error('a new profile reports a connection');
    await sx.stop();
    console.log(`smoke-electron: libsimplex ran in Electron ${process.versions.electron}'s main process`);
    app.exit(0);
  } catch (err) {
    console.error(`smoke-electron: ${err.stack ?? err}`);
    app.exit(1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
