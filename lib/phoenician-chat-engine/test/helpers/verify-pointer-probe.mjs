import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { verifyMinisign } from '../../src/updates/minisign.js';

const fixture = (name) => readFileSync(new URL(`../fixtures/updates/${name}`, import.meta.url));

function throws(run) {
  try {
    run();
    return false;
  } catch {
    return true;
  }
}

const { trustedComment } = verifyMinisign(
  fixture('latest.json'),
  fixture('latest.json.minisig').toString('utf8'),
  fixture('fixture.pub').toString('utf8'),
);

process.stdout.write(JSON.stringify({
  trustedComment,
  nativeBlake2bThrows: throws(() => crypto.createHash('blake2b512')),
}));
