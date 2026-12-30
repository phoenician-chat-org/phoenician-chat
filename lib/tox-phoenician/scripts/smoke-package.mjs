#!/usr/bin/env node
// Usage: node scripts/smoke-package.mjs --addon ABS_PATH [--js-root DIR]

import path from 'node:path';
import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';

const { values } = parseArgs({ options: { addon: { type: 'string' }, 'js-root': { type: 'string' } } });
if (!values.addon) {
  console.error('usage: smoke-package.mjs --addon ABS_PATH [--js-root DIR]');
  process.exit(2);
}
const jsRoot = path.resolve(values['js-root'] ?? path.join(import.meta.dirname, '..'));
const { setAddonPath, createTox, nativeConstants } = await import(
  pathToFileURL(path.join(jsRoot, 'src/tox/binding.js')).href
);

const deadline = setTimeout(() => {
  console.error('smoke: timed out');
  process.exit(1);
}, 60_000);

setAddonPath(path.resolve(values.addon));
const c = nativeConstants();
console.log(`smoke: toxcore ${c.versionMajor}.${c.versionMinor}.${c.versionPatch} from ${values.addon}`);

const make = () => createTox({ ipv6: false, localDiscovery: false });
const a = make();
const b = make();
a.bootstrap('127.0.0.1', b.udpPort(), b.dhtId());
b.bootstrap('127.0.0.1', a.udpPort(), a.dhtId());

const got = new Promise((resolve) => {
  b.on('friendRequest', (publicKey) => b.friendAddNorequest(publicKey));
  b.on('friendMessage', (_friend, text) => resolve(text));
});
const bForA = a.friendAdd(b.address(), 'smoke');
a.on('friendConnection', (friend, online) => {
  if (friend === bForA && online) a.sendMessage(bForA, 'smoke \u{10900}');
});
a.start();
b.start();

const text = await got;
a.kill();
b.kill();
clearTimeout(deadline);
if (text !== 'smoke \u{10900}') {
  console.error(`smoke: wrong message ${JSON.stringify(text)}`);
  process.exit(1);
}
console.log('smoke: request, connection and message over the packaged addon: ok');
