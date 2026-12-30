# Third-party notices

Tox Phoenician is licensed under GPL-3.0-only (see `LICENSE` and `COPYRIGHT`).
It includes or links the components below, each under its own license.
Every license listed is compatible with GPL-3.0.

| Component | Where it ships | License | Upstream |
|---|---|---|---|
| c-toxcore 0.2.25 | Statically linked into the Tox addon (all packages) | GPL-3.0-or-later | https://github.com/TokTok/c-toxcore |
| libsodium | Statically linked into the Tox addon (all packages) | ISC | https://github.com/jedisct1/libsodium |
| Node.js 24 (`libnode.so`) and its bundled dependencies (OpenSSL, ICU, V8, libuv, …) | Android app | MIT, plus the licenses in Node's `LICENSE` file | https://github.com/nodejs/node |
| Electron and Chromium | Linux desktop app (AppImage) | MIT, plus Chromium's licenses (shipped as `LICENSE.electron.txt` and `LICENSES.chromium.html`) | https://github.com/electron/electron |
| AndroidX WebKit | Android app | Apache-2.0 | https://developer.android.com/jetpack/androidx/releases/webkit |
| AndroidX CameraX 1.4.2 (`camera-camera2`, `camera-lifecycle`, `camera-view`) and the AndroidX libraries it pulls in (Lifecycle, AppCompat, Core, ...) | Android app (QR scanner) | Apache-2.0; CameraX's `camera-core` also bundles libyuv (BSD-3-Clause) | https://developer.android.com/jetpack/androidx/releases/camera |
| ZXing core 3.5.3 (`com.google.zxing:core`) | Android app (QR scanner) | Apache-2.0 | https://github.com/zxing/zxing |
| Noto Sans Phoenician | Desktop and Android apps (glyph font) | SIL Open Font License 1.1 (full text: `NotoSansPhoenician-OFL.txt`) | https://github.com/notofonts/phoenician |
| @noble/post-quantum 0.7.1 (ML-KEM-768), with @noble/hashes, @noble/curves and @noble/ciphers 2.4.0 | All packages, bundled in phoenician-core's `js/lib/vendor/mlkem.js` | MIT (full text below) | https://github.com/paulmillr/noble-post-quantum |

The source code of c-toxcore is included in full under `lib/c-toxcore/` in
the source archive, together with its `LICENSE`. The exact libsodium,
Node.js and Android NDK versions used for the Android build are pinned, with
SHA-256 checksums, in `lib/phoenician-chat-engine/android/scripts/toolchain.sh`. The Linux builds link
the libsodium from the build system's `libsodium-dev` package.

## Source code

The complete corresponding source code for each release is published next
to that release's packages, as `tox-phoenician-<version>-source.tar.gz`.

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
