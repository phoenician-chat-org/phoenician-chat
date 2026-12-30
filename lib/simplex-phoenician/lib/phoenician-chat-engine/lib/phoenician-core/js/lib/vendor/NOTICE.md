# Vendored third-party code

## qrcode.mjs

Source: [qrcode-generator](https://github.com/kazuhikoarase/qrcode-generator) v2.0.4
by Kazuhiko Arase. MIT License.

```
Copyright (c) 2009 Kazuhiko Arase

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```

## jsQR.js

Source: [jsQR](https://github.com/cozmo/jsQR) v1.4.0 by Cosmo Wolfe et al.
Apache License 2.0 - full text in `jsQR.LICENSE`.

Loaded lazily (only when the QR scanner is opened) to avoid shipping ~250KB
on every page load.

## zxcvbn.js

Source: [zxcvbn](https://github.com/dropbox/zxcvbn) v4.4.2 by Dan Wheeler /
Dropbox, Inc. MIT License - full text in `zxcvbn.LICENSE.txt`. This is
`dist/zxcvbn.js` from the published npm package (a self-contained UMD
bundle exposing `window.zxcvbn`, including its frequency dictionaries) with
its trailing `//# sourceMappingURL` comment stripped - no `.map` file is
shipped, matching `jsQR.js`/`qrcode.mjs` above.

Loaded lazily (`js/lib/strength.js#loadZxcvbn`, only when a passphrase-entry
screen is shown - onboarding, settings' "Change Passphrases", CLI/Electron
credential setup) to avoid shipping ~800KB on every page load, the same
reasoning as `jsQR.js`. Used to score the unlock passphrase's strength in
every environment (REFINEMENTS.md §14, §17). The browser
extension ships a byte-identical copy with this license.

## mlkem.js

Source: [@noble/post-quantum](https://github.com/paulmillr/noble-post-quantum)
v0.7.1 by Paul Miller, with its dependencies @noble/hashes, @noble/curves and
@noble/ciphers v2.4.0. MIT License - full text in
`noble-post-quantum.LICENSE`; the bundle keeps each package's `/*!` license
line.

`ml_kem768` and `ml_kem1024` are exported. Built as one self-contained ES
module with no imports, so it loads unchanged in a browser, an MV3 extension
page and Node:

```sh
npm install --save-exact @noble/post-quantum@0.7.1 esbuild@0.25.10
echo "export { ml_kem768, ml_kem1024 } from '@noble/post-quantum/ml-kem.js';" > entry.mjs
npx esbuild entry.mjs --bundle --format=esm --platform=neutral --target=es2022 --legal-comments=inline --outfile=mlkem.js
```

followed by a one-line "Generated" marker at the top. npm integrity of
`@noble/post-quantum@0.7.1`:
`sha512-+P9981IiAnVh+rmcubozzVwrEy3XsN/tMhTnvsjV9VDaYpOnNCqWqKo2FLWxbu92YHfjGIlE5XnW175UK+ln+Q==`.
SHA-256 of the esbuild output before the marker line:
`39a202dc5011aa9efdb82c61cad18076f6e01abfd29eced47907a6382643c9fb`.
Size: 36,782 bytes of esbuild output.
Use it only through `js/lib/kem.js`; `test/lib/kem.test.mjs` and
`test/lib/kem1024.test.mjs` check it against NIST ACVP vectors
(`test/fixtures/acvp-ml-kem-768.json`, `test/fixtures/acvp-ml-kem-1024.json`).

## noblesig.js

Source: [@noble/post-quantum](https://github.com/paulmillr/noble-post-quantum)
v0.7.1 by Paul Miller, with its dependencies @noble/hashes and @noble/curves
v2.4.0 (the versions `mlkem.js` was built with). MIT License - full text in
`noble-post-quantum.LICENSE`; the bundle keeps the `/*!` license lines of
@noble/post-quantum and @noble/curves, and @noble/hashes' files carry none.

`blake2b`, `sha256` and `slh_dsa_sha2_128s` (SLH-DSA-SHA2-128s, FIPS 205) are
exported. Built like `mlkem.js`, as one self-contained ES module with no imports:

```sh
npm install --save-exact @noble/post-quantum@0.7.1 esbuild@0.25.10
printf "export { blake2b } from '@noble/hashes/blake2.js';\nexport { sha256 } from '@noble/hashes/sha2.js';\nexport { slh_dsa_sha2_128s } from '@noble/post-quantum/slh-dsa.js';\n" > entry.mjs
npx esbuild entry.mjs --bundle --format=esm --platform=neutral --target=es2022 --legal-comments=inline --outfile=noblesig.js
```

followed by a one-line "Generated" marker at the top. npm integrity of
`@noble/post-quantum@0.7.1`:
`sha512-+P9981IiAnVh+rmcubozzVwrEy3XsN/tMhTnvsjV9VDaYpOnNCqWqKo2FLWxbu92YHfjGIlE5XnW175UK+ln+Q==`.
SHA-256 of the esbuild output before the marker line:
`f4b039958be655b05e2a15111543d1646342d94344387267b92ea55cdb6c2463`.
Size: 55,180 bytes of esbuild output, 55,309 bytes with the marker line
(LF line endings, as committed).
Use its `blake2b` only through `js/lib/blake2b.js`;
`test/lib/blake2b.test.mjs` checks it against the RFC 7693 Appendix A
vector and Node's own BLAKE2b-512. `sha256` is the synchronous SHA-256 the
bundle already carries for SLH-DSA; `test/lib/noblesig.test.mjs` checks it
against Node's. Use `sha256` and `slh_dsa_sha2_128s` only through
`js/lib/releaseSignature.js`, which verifies and never signs;
`test/lib/releaseSignature.test.mjs` checks it against signatures made by
the OpenSSL 3.5 CLI (`test/fixtures/release-signature/`).

## argon2id.js

Source: [hash-wasm](https://github.com/Daninet/hash-wasm) v4.13.0 by Dani
Biró. MIT License - full text in `hash-wasm.LICENSE`; the bundle keeps the
package's `/*!` license header.

Only `argon2id` is exported: Argon2 with its WebAssembly and the BLAKE2b it
needs embedded as base64. Built as one self-contained ES module with no
imports, so it loads unchanged in a browser, an MV3 extension page and
Node, and inside a consumer's own bundle:

```sh
npm install --ignore-scripts --save-exact hash-wasm@4.13.0 esbuild@0.25.10
echo "export { argon2id } from 'hash-wasm';" > entry.mjs
npx esbuild entry.mjs --bundle --format=esm --platform=neutral --main-fields=module,main --target=es2022 --legal-comments=inline --outfile=argon2id.js
```

followed by a one-line "Generated" marker at the top. npm integrity of
`hash-wasm@4.13.0`:
`sha512-GrWl7wsV46fKIXQZB5ebskLZLAmKL6d9RS0fspCxDeQyjoNu1AfTJTMLPOJyfzaQm0ldFiwFN21/w+sE/kgEFQ==`.
SHA-256 of the esbuild output before the marker line:
`4cd17bab0e941b46f1c342078279bc3c89259eaf9fc7e481fb88ae31ebce4c92`.
Use it only through `js/lib/kdf.js` (REFINEMENTS.md §31);
`test/lib/kdf.test.mjs` checks it against the Argon2 reference
implementation's Argon2id vectors.

## NotoSansPhoenician.woff2

Source: [Noto Sans Phoenician](https://fonts.google.com/noto/specimen/Noto+Sans+Phoenician)
by Google. SIL Open Font License 1.1.

Shipped at `fonts/`, and in the browser extension's own folder, because an
extension can't reference files outside it. Self-
hosted deliberately: loading it from `fonts.googleapis.com` made a network
request on every page load, which is incompatible with this app's guarantee
that nothing is ever transmitted.

The full OFL 1.1 text is in `fonts/OFL.txt`.
