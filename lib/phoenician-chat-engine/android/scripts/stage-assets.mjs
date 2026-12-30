#!/usr/bin/env node
// Usage: node android/scripts/stage-assets.mjs path/to/brand-assets.mjs

import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { ROOT, stage } from '../assets.mjs';

const brandModule = process.argv[2];
if (!brandModule) throw new Error('stage-assets.mjs needs the brand assets module (-PbrandAssetsModule)');
const brand = await import(pathToFileURL(path.resolve(brandModule)).href);
const out = path.join(ROOT, 'android', 'app', 'src', 'main', 'assets');
const manifest = stage(out, {
  root: brand.root,
  webAssets: brand.webAssets,
  legalFiles: brand.legalFiles,
  nodeRoot: brand.nodeRoot,
  nodeEntry: brand.nodeEntry,
  rendererBrand: brand.rendererBrand,
});
console.log(`staged ${Object.keys(manifest.files).length} Node files and the WebView assets into ${path.relative(ROOT, out)}`);
