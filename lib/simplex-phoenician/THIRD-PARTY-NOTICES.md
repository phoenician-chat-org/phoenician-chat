# Third-party notices

SimpleX Phoenician is licensed under AGPL-3.0-only (see `LICENSE` and
`COPYRIGHT`). It includes the components below, each under its own license.
Every license listed is compatible with AGPL-3.0.

The Phoenician chat engine (`lib/phoenician-chat-engine/`) and Phoenician
core (`lib/phoenician-chat-engine/lib/phoenician-core/`) are the same
project's own code under GPL-3.0-or-later; in this app they are conveyed
under AGPL-3.0-only with the rest of the program.

| Component | Where it ships | License | Upstream |
|---|---|---|---|
| SimpleX Chat core (`libsimplex.so`) v7.1.10, with simplexmq | Linux: `libsimplex/` next to the addon. Android: `libsimplex.so` in the APK's native libraries | AGPL-3.0 | https://github.com/simplex-chat/simplex-chat |
| GHC 9.6.3 runtime and libraries (`libHSrts`, `libHSbase`, …) | `libsimplex/` | BSD-3-Clause | https://www.haskell.org/ghc/ |
| Haskell libraries from Hackage and SimpleX Chat's forks (`libHS*.so`: aeson, crypton, tls, http2, …) | `libsimplex/` | Mostly BSD-3-Clause, BSD-2-Clause or MIT; each library's license is in the upstream source archive | https://hackage.haskell.org/ |
| SQLCipher (inside `libHSdirect-sqlcipher`) | `libsimplex/` | BSD-3-Clause (Zetetic), SQLite public domain | https://github.com/sqlcipher/sqlcipher |
| libffi 3.4 (`libffi.so.8`) | `libsimplex/` (Android: linked into `libsimplex.so`) | MIT | https://github.com/libffi/libffi |
| OpenSSL 3, GMP, zlib and zstd | Android app only, linked into upstream's `libsimplex.so` (the Linux packages use the system's) | Apache-2.0 (OpenSSL), LGPL-3.0-or-later (GMP), zlib (zlib), BSD-3-Clause (zstd) | https://github.com/simplex-chat/simplex-chat (`flake.nix`) |
| Node.js 24 (`libnode.so`) and its bundled dependencies (OpenSSL, V8, libuv, …) | Android app | MIT, plus the licenses in Node's `LICENSE` file | https://github.com/nodejs/node |
| AndroidX WebKit | Android app | Apache-2.0 | https://developer.android.com/jetpack/androidx/releases/webkit |
| AndroidX CameraX 1.4.2 (`camera-camera2`, `camera-lifecycle`, `camera-view`) and the AndroidX libraries it pulls in (Lifecycle, AppCompat, Core, ...) | Android app (QR scanner) | Apache-2.0; CameraX's `camera-core` also bundles libyuv (BSD-3-Clause) | https://developer.android.com/jetpack/androidx/releases/camera |
| ZXing core 3.5.3 (`com.google.zxing:core`) | Android app (QR scanner) | Apache-2.0 | https://github.com/zxing/zxing |
| Electron and Chromium | Linux desktop app (AppImage) | MIT, plus Chromium's licenses (shipped as `LICENSE.electron.txt` and `LICENSES.chromium.html`) | https://github.com/electron/electron |
| Noto Sans Phoenician | Desktop and Android apps (glyph font) | SIL Open Font License 1.1 (full text: `NotoSansPhoenician-OFL.txt`) | https://github.com/notofonts/phoenician |
| @noble/post-quantum 0.7.1 (ML-KEM-768), with @noble/hashes, @noble/curves and @noble/ciphers 2.4.0 | All packages, bundled in phoenician-core's `js/lib/vendor/mlkem.js` | MIT (full text below) | https://github.com/paulmillr/noble-post-quantum |

The SimpleX libraries are taken unmodified from SimpleX Chat's
`simplex-desktop-ubuntu-22_04-x86_64.deb` for v7.1.10 (SHA-256 pinned in
`scripts/libsimplex-pin.sh`). They use the system's OpenSSL 3, GMP, zlib
and zstd, which are not shipped. The Android app takes `libsimplex.so`
unmodified from SimpleX Chat's `simplex-aarch64.apk` for v7.1.10 (SHA-256
pinned in `scripts/libsimplex-pin.sh`); that library is built by
upstream's `flake.nix` with the GHC runtime, the Haskell libraries and the
C libraries above linked in. The Node.js and Android NDK versions used for
the Android build are pinned, with SHA-256 checksums, in
`lib/phoenician-chat-engine/android/scripts/toolchain.sh`. The Android app
is the engine's Android shell (`lib/phoenician-chat-engine/android/`,
GPL-3.0-or-later, conveyed here under AGPL-3.0-only) built with this app's
brand.

## Source code

The complete corresponding source code for each release is published next
to that release's packages: `simplex-phoenician-<version>-source.tar.gz`
for this program, and `simplex-chat-v7.1.10-source.tar.gz` for SimpleX Chat
and every git dependency its `cabal.project` pins (listed in
`deps/SOURCES`). The Hackage libraries are pinned by version in
SimpleX Chat's `cabal.project` and are available from Hackage.

## @noble/post-quantum license

```
The MIT License (MIT)

Copyright (c) 2024 Paul Miller (https://paulmillr.com)

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the “Software”), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED “AS IS”, WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN
THE SOFTWARE.
```
