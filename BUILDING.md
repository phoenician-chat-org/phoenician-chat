# Building Phoenician

Linux (or WSL2), Node.js 22 or newer, CMake, a C compiler, `libsodium-dev`,
`curl` or the GitHub CLI (`gh`), GNU `tar`, and for the SimpleX library
`binutils` and `zstd`. The tests and the source packages also need `git`. The package check also needs `fakeroot`, and
`xvfb` on a computer without a display.

In an unpacked source archive, first read
[From the source archive](#from-the-source-archive). In a git checkout whose
`lib/` folders are submodules, first run
`git submodule update --init --recursive`.

Every pinned third-party file the build downloads, except the Android NDK,
comes from the project's dependency mirror (the deps-mirror): the same bytes
as the upstream release, checked against the same SHA-256 before use and
kept in `~/.cache/phoenician-deps` (`PHOENICIAN_DEPS_CACHE`). The engine's
`lib/phoenician-chat-engine/scripts/deps.sh` does the download.

```sh
npm ci
scripts/fetch-libsimplex.sh        # SimpleX Chat's libsimplex, pinned by tag and SHA-256
scripts/fetch-tor.sh               # the Tor Project's tor and lyrebird, pinned by version and SHA-256
npm run build:native               # the Tox addon (with toxcore) and the SimpleX addon
npm test
npm run package:terminal           # dist/phoenician-chat-app-terminal-<version>-linux-x64.tar.gz
npm run package:appimage           # dist/phoenician-chat-app-<version>-x86_64.AppImage
npm run package:deb                # dist/phoenician-chat-app-<version>-amd64.deb
npm run package:source             # dist/phoenician-chat-app-<version>-source.tar.gz
npm run package:upstream-source    # dist/simplex-chat-<tag>-source.tar.gz
npm run package:tor-source         # dist/tor-expert-bundle-<version>-source.tar.gz
npm run package:toxcore-source     # dist/c-toxcore-<tag>-source.tar.gz
scripts/check-linux-packages.sh dist
```

The `.deb` installs as the package `phoenician-chat`. It replaces the package
`phoenician`, the name up to 1.0.x.

## From the source archive

`phoenician-chat-app-<version>-source.tar.gz` holds the engine, core, both
network drivers and c-toxcore, so there are no submodules to fetch. Unpack it
on Linux with `tar`, which keeps the file times and the executable bits:

```sh
tar -xzf phoenician-chat-app-<version>-source.tar.gz
cd phoenician-chat-app-<version>-source
export SOURCE_DATE_EPOCH=$(stat -c %Y package.json)
npm ci
npm test                           # skips the tests that need the native addons until they are built
```

Then follow the steps above and below. What differs without git:

- **`SOURCE_DATE_EPOCH`** is the time, in seconds, that
  `npm run package:terminal` and `npm run package:source` give every file they
  pack, and the time `npm run package:appimage` and `npm run package:deb` build
  at. They take it from the last commit in a git checkout and stop without
  it here. Every file in the archive carries that commit's time, which is what
  the `stat` line reads. Run it before you change `package.json`.
- **`TOXCORE_DIR`** is the c-toxcore checkout that
  `npm run package:toxcore-source` packs. The copy in the archive has no git
  history, so give it a clone at the same tag:

  ```sh
  git clone --recurse-submodules --branch v0.2.25 https://github.com/TokTok/c-toxcore ../c-toxcore
  export TOXCORE_DIR=$(realpath ../c-toxcore)
  ```

  The Tox addon is still built from the archive's own copy.
  `scripts/check-linux-packages.sh` compares the two file by file.
- **`npm run package:source`** packs what is in the folder. It leaves out
  `node_modules/`, `dist/` and `build/` folders, but not other leftovers, such
  as `android/.gradle/` or `android/local.properties`. Run it in a freshly
  unpacked archive, on Linux, before any other build step.
- **`libnode.so`** for Android isn't in the archive.
  `android/scripts/libnode.sh fetch arm64-v8a` takes the prebuilt library
  from the deps-mirror, checked against the engine's
  `android/libnode.sha256`. `android/scripts/build-node.sh arm64-v8a`
  compiles it from Node.js's source instead (about an hour), which is the way
  to check the prebuilt one.
- **`npm run screenshots`** writes only the app version to `rendered.json`,
  without the engine's commit.

`npm run package:upstream-source` and `npm run package:tor-source` take their
sources from the deps-mirror, so they work here as they are.

Core has its own tests, which `npm test` at the top doesn't run:

```sh
(cd lib/phoenician-chat-engine/lib/phoenician-core && npm ci && npm test)
```

## Android

For arm64-v8a, with a JDK (17 or newer), Python 3, `make`, `gcc`, `g++` and
the Android SDK in `android/local.properties` (`sdk.dir=...`); the NDK, libsodium and Node.js are downloaded and checked
against the pins in `lib/phoenician-chat-engine/android/scripts/toolchain.sh`
(all but the NDK from the deps-mirror):

```sh
android/scripts/libnode.sh fetch arm64-v8a   # or build-node.sh arm64-v8a: libnode.so from Node.js's source (about an hour)
android/scripts/fetch-libsimplex.sh          # libsimplex.so from SimpleX Chat's pinned APK
android/scripts/fetch-tor.sh                 # libTor.so and lyrebird from the Tor Project's pinned bundle
android/scripts/build-native.sh arm64-v8a    # both addons and the JNI bridge
(cd android && ./gradlew assembleRelease)    # android/app/build/outputs/apk/release/app-release.apk
```

## Screenshots

Screenshots for the website and store listings (no native build needed):

```sh
npx playwright install chromium
npm run screenshots -- --out <dir>           # <dir>/store, <dir>/site, <dir>/rendered.json
```

## Bundled tor

`scripts/fetch-tor.sh` and `android/scripts/fetch-tor.sh` fetch the Tor
Project's Tor Expert Bundle from the deps-mirror (release
`tor-<version>`), check it against the SHA-256 in
`scripts/tor-pin.sh` and unpack `tor` and `lyrebird` unchanged (Linux:
`build/tor`; Android: `android/build/tor`). The Linux packages carry
`build/tor`, so run `scripts/fetch-tor.sh` before `npm run package:terminal`,
`npm run package:appimage` and `npm run package:deb`; `scripts/check-linux-packages.sh` then has
the packaged tor check the configuration the app writes for it.
`android/scripts/build-native.sh` copies `libTor.so` and `libLyrebird.so`
into the APK's native libraries; `PHOENICIAN_WITHOUT_TOR=1` builds an APK
without them, which then offers an external tor (Orbot) only.

To move to a newer bundle, the maintainers run the mirror tool,
`node scripts/deps-mirror.mjs` in the project's workspace:

```sh
node scripts/deps-mirror.mjs bump tor <version>   # checks the .asc, mirrors both bundles, rewrites
                                                  # TOR_BROWSER_VERSION and the two SHA-256s in scripts/tor-pin.sh
# move the source pins in scripts/tor-pin.sh (TOR_BUILD_TAG, the commits in
# TOR_SOURCES, TOR_OPENSSL_VERSION and TOR_OPENSSL_SHA256) to what
# tor-browser-build pins at the new tag: projects/{tor,openssl,libevent,zlib,zstd}/config
node scripts/deps-mirror.mjs add-source <name> <url> <commit>   # for each TOR_SOURCES entry: prints the SHA-256,
                                                                # the entry's fifth field
node scripts/deps-mirror.mjs add openssl <version>              # when OpenSSL moved: prints TOR_OPENSSL_SHA256
node scripts/deps-mirror.mjs check
scripts/fetch-tor.sh && android/scripts/fetch-tor.sh && npm run package:tor-source
```

`scripts/fetch-tor.sh --verify-signature` and
`android/scripts/fetch-tor.sh --verify-signature` (which need `curl`, `gpg`
and `gpgv`) download a bundle from the Tor Project itself and check the bundle's `.asc` against
`keys/tor-browser-developers.asc` (the Tor Browser Developers key,
`EF6E 286D DA85 EA2A 4BA7 DE68 4E2C 6E87 9329 8290`). When a fetch reports
that `src/tor/bridges.js` differs from the bundle, copy the obfs4 and
snowflake lines of the bundle's `tor/pluggable_transports/pt_config.json`
into it. When the Tor Project signs with a new subkey, replace the key file
with a fresh export of the same key and check its fingerprint.

A release build is signed only when the `PA_KEYSTORE`, `PA_KEYSTORE_PASSWORD`,
`PA_KEY_ALIAS` and `PA_KEY_PASSWORD` environment variables are set.
