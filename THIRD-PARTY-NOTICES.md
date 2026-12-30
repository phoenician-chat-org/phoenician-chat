# Third-party notices

Phoenician is licensed under AGPL-3.0-only (see `LICENSE` and `COPYRIGHT`).
It includes or links the components below, each under its own license.
Every license listed is compatible with AGPL-3.0.

The Phoenician chat engine (`lib/phoenician-chat-engine/`), Phoenician core
(`lib/phoenician-chat-engine/lib/phoenician-core/`), the Tox driver
(`lib/tox-phoenician/`, GPL-3.0-only) and the SimpleX driver
(`lib/simplex-phoenician/`, AGPL-3.0-only) are the same project's own code;
`COPYRIGHT` says how they combine.

| Component | Where it ships | License | Upstream |
|---|---|---|---|
| c-toxcore 0.2.25 | Statically linked into the Tox addon (all packages) | GPL-3.0-or-later | https://github.com/TokTok/c-toxcore |
| libsodium | Statically linked into the Tox addon (all packages) | ISC | https://github.com/jedisct1/libsodium |
| SimpleX Chat core (`libsimplex.so`) v7.1.10, with simplexmq | Linux: `lib/simplex-phoenician/build/libsimplex/` next to the SimpleX addon. Android: `libsimplex.so` in the APK's native libraries | AGPL-3.0 | https://github.com/simplex-chat/simplex-chat |
| GHC 9.6.3 runtime and libraries (`libHSrts`, `libHSbase`, …) | Linux `libsimplex/` | BSD-3-Clause | https://www.haskell.org/ghc/ |
| Haskell libraries from Hackage and SimpleX Chat's forks (`libHS*.so`: aeson, crypton, tls, http2, …) | Linux `libsimplex/` | Mostly BSD-3-Clause, BSD-2-Clause or MIT; each library's license is in the upstream source archive | https://hackage.haskell.org/ |
| SQLCipher (inside `libHSdirect-sqlcipher`) | Linux `libsimplex/` | BSD-3-Clause (Zetetic), SQLite public domain | https://github.com/sqlcipher/sqlcipher |
| libffi 3.4 (`libffi.so.8`) | Linux `libsimplex/` (Android: linked into `libsimplex.so`) | MIT | https://github.com/libffi/libffi |
| OpenSSL 3, GMP, zlib and zstd | Android app only, linked into upstream's `libsimplex.so` (the Linux packages use the system's) | Apache-2.0 (OpenSSL), LGPL-3.0-or-later (GMP), zlib (zlib), BSD-3-Clause (zstd) | https://github.com/simplex-chat/simplex-chat (`flake.nix`) |
| tor 0.4.9.18, from the Tor Project's Tor Expert Bundle (Tor Browser 16.0.4) | Linux: `build/tor/tor`. Android: `libTor.so` in the APK's native libraries (an executable, with OpenSSL, libevent, zlib and zstd linked in). Run as a separate program for the built-in Tor | GPL-3.0 for this build: tor's own code is BSD-3-Clause, and the bundle's build includes tor's GPL-licensed Equi-X module, so the binary says it is covered by the GNU General Public License. Notices in `build/tor/docs/tor.txt` | https://gitlab.torproject.org/tpo/core/tor |
| OpenSSL 3.5 (`libcrypto.so.3`, `libssl.so.3`) and libevent 2.1 (`libevent-2.1.so.7`), from the same bundle | Linux `build/tor/`, used by tor only | Apache-2.0 (OpenSSL), BSD-3-Clause (libevent); full texts in `build/tor/docs/openssl.txt` and `libevent.txt` | https://github.com/openssl/openssl, https://github.com/libevent/libevent |
| lyrebird (obfs4, snowflake and other pluggable transports) and the Go modules built into it, from the same bundle | Linux `build/tor/lyrebird`; Android `libLyrebird.so` in the APK's native libraries. Started by tor when a bridge is chosen | BSD-3-Clause (lyrebird); its modules are under Apache-2.0, BSD, MIT, ISC or CC0, each listed in `build/tor/docs/lyrebird.txt` | https://gitlab.torproject.org/tpo/anti-censorship/pluggable-transports/lyrebird |
| Node.js 24 (`libnode.so`) and its bundled dependencies (OpenSSL, V8, libuv, …) | Android app | MIT, plus the licenses in Node's `LICENSE` file | https://github.com/nodejs/node |
| Electron and Chromium | Linux desktop app (AppImage) | MIT, plus Chromium's licenses (shipped as `LICENSE.electron.txt` and `LICENSES.chromium.html`) | https://github.com/electron/electron |
| AndroidX WebKit | Android app | Apache-2.0 | https://developer.android.com/jetpack/androidx/releases/webkit |
| AndroidX CameraX 1.4.2 (`camera-camera2`, `camera-lifecycle`, `camera-view`) and the AndroidX libraries it pulls in (Lifecycle, AppCompat, Core, ...) | Android app (QR scanner) | Apache-2.0; CameraX's `camera-core` also bundles libyuv (BSD-3-Clause) | https://developer.android.com/jetpack/androidx/releases/camera |
| ZXing core 3.5.3 (`com.google.zxing:core`) | Android app (QR scanner) | Apache-2.0 | https://github.com/zxing/zxing |
| Noto Sans Phoenician | Desktop and Android apps (glyph font) | SIL Open Font License 1.1 (full text: `NotoSansPhoenician-OFL.txt`) | https://github.com/notofonts/phoenician |
| @noble/post-quantum 0.7.1 (ML-KEM-768, ML-KEM-1024 and SLH-DSA-SHA2-128s), with @noble/hashes, @noble/curves and @noble/ciphers 2.4.0 | All packages, bundled in phoenician-core's `js/lib/vendor/mlkem.js` (ML-KEM) and `js/lib/vendor/noblesig.js` (BLAKE2b for update checks; the bundle also carries SLH-DSA) | MIT (full text below) | https://github.com/paulmillr/noble-post-quantum |

The source code of c-toxcore is included in full under
`lib/tox-phoenician/lib/c-toxcore/` in the source archive, together with its
`LICENSE`. The Linux builds link the libsodium from the build system's
`libsodium-dev` package; the exact libsodium, Node.js and Android NDK
versions used for the Android build are pinned, with SHA-256 checksums, in
`lib/phoenician-chat-engine/android/scripts/toolchain.sh`.

The SimpleX libraries are taken unmodified from SimpleX Chat's
`simplex-desktop-ubuntu-22_04-x86_64.deb` for v7.1.10 (SHA-256 pinned in
`lib/simplex-phoenician/scripts/fetch-libsimplex.sh`). They use the system's
OpenSSL 3, GMP, zlib and zstd, which are not shipped. The Android app takes
`libsimplex.so` unmodified from SimpleX Chat's `simplex-aarch64.apk` for
v7.1.10 (SHA-256 pinned in `android/scripts/fetch-libsimplex.sh`); that
library is built by upstream's `flake.nix` with the GHC runtime, the Haskell
libraries and the C libraries above linked in.

tor, its three libraries and lyrebird are taken unmodified from the Tor
Project's `tor-expert-bundle-linux-x86_64-16.0.4.tar.gz` (SHA-256 pinned in
`scripts/tor-pin.sh`; the bundle's signature is checked against
`keys/tor-browser-developers.asc` when the pin changes). They are separate
programs, not linked into this one. The bundle's geoip data and its
conjure-client are not shipped. tor uses the system's zlib. The Android app
takes `libTor.so` and lyrebird (renamed `libLyrebird.so`, bytes unchanged)
unmodified from `tor-expert-bundle-android-aarch64-16.0.4.tar.gz`, pinned
and checked the same way; the bundle's licence texts for tor, OpenSSL,
libevent, zlib, zstd and lyrebird are in the APK as
`legal/TOR-BUNDLE-LICENSES.txt`. This product is
not endorsed or sponsored by, or affiliated with, the Tor Project.

## Source code

The complete corresponding source code for each release is published next
to that release's packages: `phoenician-chat-app-<version>-source.tar.gz`
for this program (with the engine, core, both drivers and toxcore), and
`simplex-chat-v7.1.10-source.tar.gz` for SimpleX Chat and every git
dependency its `cabal.project` pins (listed in `deps/SOURCES`). The Hackage
libraries are pinned by version in SimpleX Chat's `cabal.project` and are
available from Hackage.

c-toxcore's source is also published on its own, as
`c-toxcore-v0.2.25-source.tar.gz`: c-toxcore at its tag and the cmp library
it compiles in (`third_party/cmp`), each at the commit listed in the
archive's `SOURCES`. It is the same code as the copy inside the program's
source archive.

The corresponding source of the bundled tor is published the same way, as
`tor-expert-bundle-16.0.4-source.tar.gz`: tor 0.4.9.18, the OpenSSL,
libevent, zlib and zstd it was built with, and the Tor Project's build
recipe (tor-browser-build at `tbb-16.0.4-build1`), each at the commit or
checksum listed in the archive's `SOURCES` and pinned in
`scripts/tor-pin.sh`. lyrebird's source is published by the Tor Project at
the link in the table.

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
