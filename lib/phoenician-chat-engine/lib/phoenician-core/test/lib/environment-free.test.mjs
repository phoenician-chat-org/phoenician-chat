// Static check: the core logic (js/lib/'s primitives and js/core/'s
// orchestration) must never reference a browser/host API directly - that
// coupling belongs only in js/lib/dom.js, js/lib/qr.js, js/lib/strength.js
// (all DOM-coupled by design, like qr.js's camera/script-loading),
// js/lib/environment.js (the isDesktop() check itself needs `window`),
// js/lib/storage.js (the backend-binding facade), and js/lib/backends/*
// (the backend implementations themselves, not scanned here since this
// check doesn't recurse into subdirectories). node/ is Node-only by
// design (filesystem slots, terminal input) and is not scanned either.
// This is what lets the same core run unmodified under Node (this test
// suite, a command-line app) and in a browser - and it's exactly the coupling that made the original
// js/lib/storage.js need a bespoke, hand-duplicated async rewrite for the
// extension. A test here would have caught that at the time it was
// introduced.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const ENVIRONMENT_FREE_DIRS = [
  fileURLToPath(new URL('../../js/api/', import.meta.url)),
  fileURLToPath(new URL('../../js/lib/', import.meta.url)),
  fileURLToPath(new URL('../../js/core/', import.meta.url)),
];

// Files that are *meant* to touch a browser/host API, by design.
const EXEMPT_FILES = new Set(['dom.js', 'qr.js', 'storage.js', 'environment.js', 'strength.js']);

// Matches an actual property/method access (document.x, chrome.y, ...), not
// a bare word - so a comment that merely mentions "chrome.storage" in prose
// doesn't need special-casing as long as it isn't followed by another `.`
// access in code. Comments are stripped first regardless, so this is a
// second line of defense, not the only one.
const FORBIDDEN = /\b(document|window|localStorage|chrome)\s*\./g;

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '') // block comments
    .replace(/\/\/.*$/gm, '');        // line comments
}

function jsFilesIn(dir) {
  return readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js') && !EXEMPT_FILES.has(entry.name))
    .map((entry) => dir + entry.name);
}

for (const dir of ENVIRONMENT_FREE_DIRS) {
  for (const file of jsFilesIn(dir)) {
    const label = file.replace(fileURLToPath(new URL('../../', import.meta.url)), '');
    test(`${label} does not reference document/window/localStorage/chrome`, () => {
      const src = stripComments(readFileSync(file, 'utf8'));
      const matches = src.match(FORBIDDEN);
      assert.equal(matches, null, `found ${JSON.stringify(matches)} in ${label} - this file is supposed to be environment-free`);
    });
  }
}
