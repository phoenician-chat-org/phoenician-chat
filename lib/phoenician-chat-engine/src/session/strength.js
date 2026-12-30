import fs from 'node:fs';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ZXCVBN_FILE = fileURLToPath(new URL('../../lib/phoenician-core/js/lib/vendor/zxcvbn.js', import.meta.url));

let zxcvbn = null;

function loadZxcvbn() {
  if (!zxcvbn) {
    const vendored = { exports: {} };
    vm.compileFunction(fs.readFileSync(ZXCVBN_FILE, 'utf8'), ['module', 'exports'], { filename: ZXCVBN_FILE })(vendored, vendored.exports);
    zxcvbn = vendored.exports;
  }
  return zxcvbn;
}

export async function scoreTypedPassphrase(passphrase) {
  const result = loadZxcvbn()(passphrase);
  return { score: result.score, warning: result.feedback.warning };
}
