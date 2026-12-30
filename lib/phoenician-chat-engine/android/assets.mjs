import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { RENDERER_ASSETS } from '../desktop/assets.js';
import { BRIDGE_NAME_RE } from '../desktop/brand.js';
import { brandModuleSource } from '../desktop/rendererBrand.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const ORIGIN = 'https://appassets.androidplatform.net';
export const WEB_PREFIX = '/web/';
export const BRAND_ASSET = 'brand.js';

// Same policy as desktop/launch.js; also a <meta> in android/web/index.html.
export const CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "font-src 'self'",
  "img-src 'self' blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
  "frame-ancestors 'none'",
  "object-src 'none'",
].join('; ');

export const LEGAL_FILES = Object.freeze(['LICENSE', 'COPYRIGHT']);

export function androidWebAssets(enginePrefix = '') {
  return Object.freeze({
    ...Object.fromEntries(Object.entries(RENDERER_ASSETS).map(([p, rel]) => [p.slice(1), `${enginePrefix}${rel}`])),
    'index.html': `${enginePrefix}android/web/index.html`,
    'bridge.js': `${enginePrefix}android/web/bridge.js`,
  });
}

export const WEB_ASSETS = androidWebAssets();

const IMPORT_RE = /^\s*(?:import|export)\s[^'"]*?from\s*['"]([^'"]+)['"]|^\s*import\s*['"]([^'"]+)['"]/gm;

export function nodeFiles(entry, { root = ROOT } = {}) {
  return moduleGraph(entry, { root });
}

export function moduleGraph(entry, { root = ROOT, external = [] } = {}) {
  const seen = new Set();
  const stack = [entry];
  while (stack.length) {
    const rel = stack.pop();
    if (seen.has(rel)) continue;
    seen.add(rel);
    const src = fs.readFileSync(path.join(root, rel), 'utf8');
    if (/\bimport\s*\(/.test(src.replace(/\/\/.*$/gm, ''))) throw new Error(`${rel}: dynamic import() can't be staged`);
    if (/\brequire\s*\(\s*['"][./]/.test(src)) throw new Error(`${rel}: relative require() isn't followed`);
    for (const m of src.matchAll(IMPORT_RE)) {
      const spec = m[1] ?? m[2];
      if (spec.startsWith('node:') || external.includes(spec)) continue;
      if (!spec.startsWith('.')) throw new Error(`${rel}: bare import '${spec}' (no node_modules on Android)`);
      const target = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
      if (target.startsWith('..')) throw new Error(`${rel}: import outside the repo`);
      stack.push(target);
    }
  }
  return [...seen].sort();
}

const sha256 = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');

function brandModule(view) {
  if (!view || typeof view !== 'object' || !BRIDGE_NAME_RE.test(view.bridgeName ?? '')) {
    throw new TypeError('the brand assets module exports rendererBrand, with a plain bridgeName');
  }
  return brandModuleSource(view);
}

export function stage(out, {
  root = ROOT, webAssets = WEB_ASSETS, legalFiles = LEGAL_FILES, nodeRoot = root, nodeEntry, rendererBrand,
} = {}) {
  if (typeof nodeEntry !== 'string' || nodeEntry.length === 0) throw new TypeError('the brand assets module exports nodeEntry');
  if (Object.hasOwn(webAssets, BRAND_ASSET)) throw new TypeError(`${BRAND_ASSET} is generated from rendererBrand, not listed in webAssets`);
  const brandSource = brandModule(rendererBrand);
  fs.rmSync(path.join(out, 'web'), { recursive: true, force: true });
  fs.rmSync(path.join(out, 'node'), { recursive: true, force: true });
  fs.rmSync(path.join(out, 'legal'), { recursive: true, force: true });
  fs.mkdirSync(path.join(out, 'legal'), { recursive: true });
  for (const rel of legalFiles) fs.copyFileSync(path.join(root, rel), path.join(out, 'legal', path.basename(rel)));
  for (const [urlPath, rel] of Object.entries(webAssets)) {
    const dest = path.join(out, 'web', urlPath);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(root, rel), dest);
  }
  fs.writeFileSync(path.join(out, 'web', BRAND_ASSET), brandSource);
  const files = {};
  for (const rel of nodeFiles(nodeEntry, { root: nodeRoot })) {
    const dest = path.join(out, 'node', rel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(path.join(nodeRoot, rel), dest);
    files[rel] = sha256(fs.readFileSync(path.join(nodeRoot, rel)));
  }
  fs.writeFileSync(path.join(out, 'node', 'package.json'), '{ "type": "module" }\n');
  files['package.json'] = sha256('{ "type": "module" }\n');
  const manifest = { entry: nodeEntry, files };
  fs.writeFileSync(path.join(out, 'node', 'manifest.json'), `${JSON.stringify(manifest, null, 1)}\n`);
  return manifest;
}
