#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import {
  ROOT, debConfig, desktopFiles, nativeFiles, appStreamMetainfo, METAINFO_FILE, DEB_COMMAND_LINK, DEB_APT_KEYRING,
} from './package-files.mjs';
import { buildElectronPackage } from './electron-package.mjs';

buildElectronPackage({
  target: 'deb',
  extension: '.deb',
  configName: 'electron-builder-deb.json',
  makeConfig: (stage) => debConfig([...new Set([...desktopFiles(), ...nativeFiles()])].sort(), {
    metainfoPath: path.join(stage, METAINFO_FILE),
    commandLinkPath: path.join(stage, path.basename(DEB_COMMAND_LINK.path)),
    aptKeyringPath: path.join(stage, path.basename(DEB_APT_KEYRING.path)),
  }),
  extraFiles: {
    [METAINFO_FILE]: appStreamMetainfo(),
    [path.basename(DEB_APT_KEYRING.path)]: fs.readFileSync(path.join(ROOT, DEB_APT_KEYRING.source)),
  },
  extraLinks: { [path.basename(DEB_COMMAND_LINK.path)]: DEB_COMMAND_LINK.target },
});
