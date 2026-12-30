#!/usr/bin/env node

import { appImageConfig, desktopFiles, nativeFiles } from './package-files.mjs';
import { buildElectronPackage } from './electron-package.mjs';

buildElectronPackage({
  target: 'AppImage',
  extension: '.AppImage',
  configName: 'electron-builder.json',
  makeConfig: () => appImageConfig([...new Set([...desktopFiles(), ...nativeFiles()])].sort()),
});
