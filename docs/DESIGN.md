# Design notes

Phoenician is one app over SimpleX and Tox. It is built on the chat engine
in `lib/phoenician-chat-engine/`, with a driver for each network in
`lib/simplex-phoenician/` and `lib/tox-phoenician/`. This repo holds only the
app's brand, its entry points, its packaging and its tests. The engine's
design doc (`lib/phoenician-chat-engine/docs/DESIGN.md`) covers everything
else. Where this doc says "the engine's" and names a section in quotes, the
section is there.

## Pins

- `lib/phoenician-chat-engine`: the engine the app runs (session, host,
  renderer, terminal, launchers, Android shell).
- `lib/tox-phoenician`, `lib/simplex-phoenician`: the app imports only their
  driver files, under `src/tox/`, `src/simplex/` and `src/wire/`. Those files
  import core by relative path through each driver's own engine pin
  (`lib/<driver>/lib/phoenician-chat-engine/lib/phoenician-core/`), so those
  nested submodules must be checked out (`git submodule update --init
  --recursive`), but nothing else of the nested engines is loaded.
- What must hold, and what the contract test checks: the three core copies
  are one commit, and the module graph of both Linux entry points reaches
  nothing in a driver folder outside its `src/` and its nested core. The
  nested engine commits may differ from the app's; that is fine because they
  are not imported.
- The engine splits a message by the driver's `maxTextBytes` (Tox 1,372,
  SimpleX 12,000), and SimpleX images go in 3,000-byte pieces. An app after
  v0.7.1 sends and reads base64 text only, so it can't exchange messages with
  v0.7.1 or older.
- The brand does not import the drivers' own `src/brand.js`: those import
  their own engine pin's `desktop/assets.js` and their product's legal
  notice. `src/brand.js` repeats their small driver factories
  (`createPhoenicianToxDriver`, `createPhoenicianSimplexDriver`) with the same
  proxy handling and the same refusal without the native library.

### The tor pin

- `scripts/tor-pin.sh` is the one place that names the Tor Expert Bundle:
  the Tor Browser version, a SHA-256 per platform and the fingerprint of the
  Tor Browser Developers key. Both fetch scripts source it, and it holds the
  helpers they share. It also holds the source pins of the tor source archive
  ("License" under "The built-in Tor").
- **The bundle comes from the deps-mirror.** Both fetch scripts take it
  through the engine's `scripts/deps.sh` (`deps_fetch`, and on Android the
  engine's `fetch`, which links it into the toolchain cache) from the
  mirror's release `tor-<version>`, which holds the Tor Project's files and
  their `.asc` unchanged. A build calls no Tor Project host, so a version
  the Tor Project has taken down still builds.
- **The hash is checked at every fetch; the signature when the pin moves.**
  The hash fixes the bytes. The `.asc` proves that a hash someone is about to
  pin is what the Tor Project signed, which matters at that moment only, so
  the mirror tool checks it when it mirrors a new version (`BUILDING.md`)
  and a build needs no gpg. `--verify-signature` checks the same at the Tor
  Project by hand.
- `keys/tor-browser-developers.asc` is the public key with its subkeys. The
  signing subkey in use expires in November 2028; the file is refreshed when
  the Tor Project moves to a new one.
- **Nothing is patched or stripped.** The files that ship are the bytes of
  the signed bundle. The Linux tor has no RUNPATH, so the engine starts it
  with `LD_LIBRARY_PATH`; lyrebird is only renamed `libLyrebird.so` on
  Android, the name the APK needs to extract it.
- **What is left out:** geoip (a client does not need it), conjure-client
  (not needed, and it carries an LGPL-3.0 module), the `debug/` copies.
- **After unpacking** the scripts check each binary's needed libraries
  against a fixed list, on Linux that `ldd` resolves everything beside the
  binary, and on Android that every LOAD segment is 16 KB aligned and the
  file is a position-independent executable for `/system/bin/linker64`
  (`libTor.so` is an executable, not a library). Those checks pipe
  `llvm-readelf` into `grep … >/dev/null`, not `grep -q`: the toolchain
  sets `pipefail`, and `grep -q` exits at the first match, so readelf can
  die of SIGPIPE and fail a good file.
- `src/tor/bridges.js` holds the bundle's built-in obfs4 and snowflake
  bridge lines, because the brand reads no file at load and a data file has
  no way into the staged Node tree on Android. A fetch fails when the lines
  differ from the bundle's `pt_config.json`.

### The built-in Tor

The engine runs a brand's tor when the brand has a `tor` hook (the engine's
"Bundled tor": when it starts and stops, the settings, the gate controls and
the rules for an unlock). This app supplies the files and says where they
are.

- `src/tor/files.js`, `phoenicianTor({ nativeLibDir })`: on Linux the
  files are in `build/tor` beside the app; inside the AppImage the app's
  root is `app.asar` and the files are in `app.asar.unpacked`, because a
  program cannot be run from inside an asar. On Android they are
  `libTor.so` and `libLyrebird.so` in the native library directory, the
  one place an app may run files from. It returns null when either file is
  absent, and the app then offers an external tor only: a build without the
  files needs no other change.
- The hook is in its own module because `src/brand.js` may not import
  `node:fs` (the brand reads no file at load). It only asks whether two
  paths exist, when the launcher calls it.
- **Linux packages.** `TOR_FILES` and `TOR_LICENSE_DOCS` in
  `scripts/package-files.mjs` name exactly what ships: `tor`, `lyrebird`,
  tor's three libraries, the `SOURCE` stamp and four license texts.
  `nativeFiles()` refuses to package without them, and `asarUnpack` keeps
  the directory outside the asar.
- **The package check** (`check_tor` in `scripts/check-linux-packages.sh`)
  compares each packaged file with the fetched one, requires `tor` and
  `lyrebird` to be executable and `ldd` to resolve everything from the
  directory, and runs `scripts/tor-verify-config.mjs`: the packaged tor
  itself, with `--verify-config`, accepts the torrc the engine writes,
  without a bridge and with each built-in kind. That is the only place tor
  is executed in a build, and it opens no connection.
- **Android package.** `android/scripts/build-native.sh` copies
  `libTor.so` and `libLyrebird.so` from `android/build/tor/arm64-v8a` into
  the brand's native libraries, unstripped, so the APK holds the bytes of the
  signed bundle. The engine's Gradle build already extracts native libraries
  (`useLegacyPackaging`, for Node's addons), which is what lets the two
  files be run. `PHOENICIAN_WITHOUT_TOR=1` builds without them. The
  bundle's license texts ship as one file, `legal/TOR-BUNDLE-LICENSES.txt`,
  listed in `legalFiles` only when the bundle was fetched
  (`legalFilesFor` in `android/assets.mjs`). No test here runs the two files:
  that they start from the embedded Node is only seen on a phone.
- **License.** The bundle's tor is built with tor's GPL-licensed Equi-X
  module and says "This build of Tor is covered by the GNU General Public
  License". So the shipped binary is GPL-3.0, and a release that carries it
  owes its corresponding source the way a release owes SimpleX Chat's
  (`package:upstream-source`). `scripts/package-tor-source.sh`
  (`npm run package:tor-source`) writes
  `dist/tor-expert-bundle-<version>-source.tar.gz`: tor, the OpenSSL,
  libevent, zlib and zstd it is built with, and the Tor Project's build
  recipe (tor-browser-build at the bundle's tag). The recipe is included, not
  only linked, because GPL-3.0 asks for the scripts that control compilation.
  Each `TOR_SOURCES` entry in `scripts/tor-pin.sh` is
  `<name> <url> <tag> <commit> <sha256>`; OpenSSL is `TOR_OPENSSL_VERSION`
  with its tarball's SHA-256. The script makes no git fetch and calls no
  upstream host: each source is the deps-mirror's release
  `src-<name>-<commit>`, whose `<name>-<commit>.tar` is
  `git archive --format=tar <commit>`, checked against the fifth field, and
  OpenSSL is its release `openssl-<version>`. The archive's fixed time is
  the tor tar's first entry time (`deps_tar_mtime`), which is tor's commit
  time, so the archive is the same bytes as the one the earlier git-fetch
  version made at the same pins. The tags and commits are read from
  tor-browser-build's `projects/*/config` at the bundle's tag and move with a
  tor bump. tor's pinned commit is the one the binary reports in
  `tor --version`. The archive is reproducible (fixed order, owner and time).
  lyrebird and its modules are permissive and ship notices only.

## Brand

- `drivers` lists SimpleX first, then Tox: the engine's default network for
  a new contact is the first switched-on driver with the capability, and
  SimpleX is the product's default network.
- `defaultDrivers = { tox: true, simplex: true }`: both are on, since Tor
  comes with the app and is the default. The create screen on the desktop and
  on Android lets either be switched off at first run. The terminal asks only
  about a network that is off by default, so with both on it asks nothing
  (the engine's "Network labels, choice and switches screen", "The first-run
  choice"). Profile creation writes `drivers.json` with both values and
  starts the chosen networks at once. Later, a change in the Networks screen
  applies at the next unlock.
- **Adding a contact.** The sidebar has one "+ Add <network> Contact" button
  per running network ("+ Add SimpleX Contact", "+ Add Tox Contact"); with
  Tox off, a muted line points to Networks instead. Tox offers "My Tox ID"
  with its QR code. SimpleX offers a one-time code, which is a new
  invitation, and "My SimpleX ID", its address. Both also offer Use Contact
  Code. On Android that asks for Scan QR or Enter Manually; the desktop app
  goes straight to the form. The Tox ID and the SimpleX address each come
  from their own network.
- The desktop and terminal profiles take a passphrase, checked for strength
  when it is made, and Android takes a PIN. The top bar carries no own ID.
  The intro says how long messages are kept, from the policy's retention
  default, and the brand's `carrier` reads "SimpleX or Tox".
- **Groups.** The sidebar shows Contacts above Groups, and one New Group
  button per running network. A group's network is the one it was made on: its
  invite list offers only contacts with a route on that network. A contact
  with two routes can join a group on its second network, and its group
  frames go there whatever its 1:1 "Send over" choice (the engine's "Two
  drivers", "Joining a group is the consent for group traffic on its
  network"); `test/two-networks.test.mjs` covers it.
- **Halves.** Each profile has a Direct half and a Tor half, chosen at unlock
  (a switch on the desktop and Android unlock screens, `--tor` in the
  terminal), each with its own identities, contacts and SimpleX database. In
  the Direct half the Networks switches apply. In the Tor half both networks
  always run, behind the proxy, and the switches are fixed. The Tor hint on
  the unlock screen is the engine's own. What the Tor half does per network
  (SimpleX with its `onionViaSocks` host mode, Tox over TCP relays with UDP
  off) is not on that screen. The brand overrides one Android string,
  `halves_hint`: the engine's `halvesWords` with the brand's network labels in
  brand order (SimpleX, Tox).
- **Rule for the unlock.** Every unlock must make and write the identity
  records of both networks in both halves, whichever networks are switched
  on. The writes, their order and their sizes must not depend on which PIN
  was typed (`test/duress-parity.test.mjs`).
- **Files in the data directory.** `drivers.json` (the switches) and
  `settings.json` (the policy overrides) are per device, beside the profiles.
  So is the ring of deadline keys, which lets message keys be deleted on
  time: `ring` and `ring-mark` for the current profile format, `ring.json` for
  the older one (the engine's "Deadline keys" and "Key ring"). The ring is
  opened and tended before the unlock screen and every minute. An unlock must
  not write it, and what an unlock reads from it must not depend on which PIN
  was typed (`test/duress-parity.test.mjs`). On Android the older format
  keeps its ring under a Keystore key, and repeated unlocks must not add
  Keystore keys (`test/android/stage.test.mjs`; the PIN binding is the native
  PIN step's own).
- **Contacts from an older format.** The handshake and the message format are
  core's. A contact made before the current handshake exchanges keys again
  once after the update (the engine's "Contacts, requests and handshakes").
- **QR codes.** The app shows the own Tox ID, the own SimpleX address and
  invitations as QR codes, and scans them on Android. On the Linux desktop
  the own ID and own address can be saved as a PNG (`contact-qr.png`) and
  copied as an image, and an invitation copied only; the add and link forms
  read a code from an opened, pasted or dropped PNG or JPEG, decoded in a
  worker. The terminal shows no code (the engine's "QR codes", "QR codes:
  export on the desktop", "QR codes: import on the desktop").
  `rendererAssets(ENGINE_PREFIX)` carries the files.
- With a chat open the narrow top bar shows only Lock, and the chat's
  actions sit in the head's menu on every width. On a touch device a send
  does not focus the message box, so the keyboard stays closed.
- `network(flags)` runs both drivers' proxy parsers, so a `--proxy` must suit
  both (an IP literal; IPv6 in brackets); a bad one stops the app at launch.
- `networkMarks`: the frozen `NETWORK_LABELS`, "Tox" and "SimpleX" as
  short text, which the engine shows as the network's label with no mark.
  Without the field the engine would show the driver ids, "tox" and "simplex".
- `wordmark` and `glyphs`: the brand mark is two chat bubbles carrying the
  letters `𐤐𐤄𐤍𐤎` (pe, he, nun, samekh) in the style of an ancient stele. It
  is one even-odd path, with the letters cut out as holes and a gap where the
  front bubble overlaps the back one. `art/mark-phoenician-b2.svg` is copied
  into `src/text/marks.js` as `BRAND_WORDMARK_SVG`, not read from `art/` at
  load: Android stages only the Node entry's module graph, and the packages
  carry only module graphs too, so a file the brand read would be missing
  there. `test/packaging.test.mjs` fails if the copy and `art/` differ;
  update the copy after changing the mark. The engine's mark parser accepts
  only plain attribute values, which this path satisfies (letters, digits and
  `.,-`). `glyphs` still holds `𐤐𐤄𐤍𐤎` for text-only views.
- **The mark on Android.** `res/values/bools.xml` turns the engine's
  `pin_wordmark` on, and `scripts/wordmark-drawable.mjs` generates
  `res/drawable/pin_wordmark.xml`: 48dp high, `@color/accent`, with a
  transparent margin of 17.5% of the drawable's width on each side, because
  the PIN screen's ImageView fills the column width and the bare mark looks
  too large. Each translated path becomes a `<group>`, since a VectorDrawable
  path has no `transform`. Rerun the script after changing the art;
  `test/android/hardening.test.mjs` fails if the two differ. The website
  carries a copy of the same path.
- `policy` names every key of the engine's "Brand policy", so a change of an
  engine default can't loosen the app: `newContactTransport: 'simplex'`,
  `offerTox: 'offer'`, `acceptSimplexOffer: 'ask'`,
  `routePolicyDefault: 'auto'`, `firstFallback: 'ask'`,
  `retentionDefault: '1d'`, `verificationProminent: true`,
  `crossClassContacts: 'refuse'`, `suggestTor: true`. Three differ from the
  engine's defaults: `offerTox`, `routePolicyDefault` ("Either") and
  `suggestTor`.
- `userSettings` is every key but `crossClassContacts` and
  `verificationProminent`. No override can reach those two, so an unverified
  contact stays marked; `readPolicyOverrides` drops one found in
  `settings.json`. `newContactTransport`, `crossClassContacts` and
  `suggestTor` have no behavior in the engine yet. The settings screen shows
  only the keys it has words for, so Phoenician's has rows for
  `retentionDefault` and `offerTox`.
- With `verificationProminent` an unverified contact carries "not verified"
  in the head and in its list row, and a verified one a check mark. The
  conversation shows no safety-number panel: Safety number in the head's menu
  opens the dialog. `test/brand.test.mjs` checks each policy value against
  the engine's lists; `test/two-networks.test.mjs` checks that a fresh
  profile reports them.
- User-facing text names none of the project's other apps;
  `test/android/hardening.test.mjs` and `test/brand.test.mjs` check it.
  Naming Tor and Orbot is fine.

### Two routes

A contact can hold a route on each network, offered in an encrypted message
over the route it already has (the engine's "Two routes").

- A Tox contact can be offered a relay (SimpleX) route: "Offer relay route"
  in the head's menu, `/offer-relay` in the terminal, after a confirmation.
  With `acceptSimplexOffer: 'ask'` the receiver always sees the accept sheet;
  nothing connects by itself.
- A SimpleX contact can be offered a direct (Tox) route only while
  `offerTox` is `'offer'`. Phoenician ships `'offer'` (Shown), so "Offer
  direct route" and `/offer-direct` appear from the start; the user can set
  it to Not shown in Settings (`offer-direct off`), which applies at the next
  start. A Tox offer received is always held for the user's Accept, whatever
  the policy. The answer to a Tox offer applies without a second tap on the
  offerer's side; while the offer is out the conversation shows it with
  Withdraw.
- **The route mark.** On a contact with two routes every message line carries
  the network label of the route it took (the terminal shows the label in
  brackets). It names the network only and never ranks the routes. The mark
  is kept with the history, so kept lines show it after a restart; a line
  whose route is unknown has none.
- **The choice of route.** A contact with two routes has a "Send over" picker
  in the head's menu (`/route` in the terminal): one network only, or either.
  A contact the user has not set sends by `routePolicyDefault: 'auto'`
  ("Either": direct while the contact is reachable on Tox, else through the
  relay). Reasons: the contact is trusted, the direct route is preferable to
  the relay, and the picker sits in the menu for whoever wants another choice.
- **The fall-back consent** (the engine's "Fall-back consent at the choice").
  With `firstFallback: 'ask'`, choosing "Either" asks for a confirmation and
  records the consent for that contact; no message is held for a question. A
  contact on "either" without the consent sends through the relay only and
  shows a banner with a Confirm button (`/route <name> auto` in the
  terminal). Choosing one network clears the consent. Adding the second route
  records the consent on both sides, so a contact that gains a route sends by
  "Either" at once, with no banner. A contact whose route an older version
  added has none and shows the banner until confirmed once.

## Update checks

The engine's update check (its "Updates") is on for this brand.
`src/updates.js` holds `PHOENICIAN_BRAND.updates`: the release pointer
`https://phoenician.chat/downloads/phoenician-chat-app/latest.json`, the
candidate pointer
`https://phoenician.chat/downloads/rc/phoenician-chat-app/latest.json`,
the release public key (minisign `7DF6B159EE310326`) and, as `releaseKeys`,
the two SLH-DSA release keys (`1dd7396e991b0783`, `a30bd1c11bacbf16`).
The engine offers an update only when both signatures verify.

- The key is a string in `src/updates.js`, not a file read at load, because
  the brand reads no file (Android and the packages carry only module
  graphs). `keys/release-key.pub` is the same text as a file.
  `test/updates.test.mjs` compares the two, the key line with a constant in
  the test, and both with the website's copy of the key when a checkout of
  the website is beside this one. A key rotation changes all of them in one
  change.
- The SLH-DSA keys likewise: `RELEASE_SLH_KEYS` in `src/updates.js` and
  `keys/release-slh-dsa.pub` are the same text, the text of the website's
  `release-slh-dsa.pub`; the test compares the two, pins the key ids, and
  compares both with the website's copy when that checkout is beside this
  one. A rotation of either key changes all three.
- Desktop: `linuxPackagingBase` bakes `extraMetadata.phoenicianCandidate` into
  the packaged `package.json` from `PHOENICIAN_CANDIDATE` (0 to 99, unset or
  empty is 0; anything else stops the packaging), so a candidate build knows
  its number and is offered the next candidate of its own version. The Linux
  packages of a release are those of its last candidate byte for byte, and
  carry the same number.
- An AppImage can replace itself with a checked download.
- An app installed from the `.deb` doesn't check. apt brings its new versions
  ("The apt source"), so `debConfig` alone bakes `phoenicianInstall: 'apt'`
  into the packaged `package.json`, and the engine then starts no update
  check and shows no update settings. About still shows the version.
- Android: `android/gradlew` passes `-PbrandUpdates` from
  `PHOENICIAN_UPDATES`, `true` unless set. `false` is for a build that an app
  store updates: that APK neither asks nor checks, and has no install
  permission.
- Rules: nothing is fetched before an unlock, the settings are written only
  while locked, and the check must add no write to an unlock. The engine's
  tests check them.

## Native libraries and ABIs

Without a driver's native library its `create` throws and the app stops at
launch. Every unlock must make the records of every driver, whichever PIN was
typed, so the app must not run a profile with one of its drivers missing.
Android is arm64-v8a only, because SimpleX Chat publishes Android libraries
for that ABI only.

## Packaging

A release script outside this repo builds each release candidate through fixed
entry points: the npm scripts and shell scripts named here. Don't rename them.

- `scripts/fetch-libsimplex.sh` runs the SimpleX driver's script
  (`lib/simplex-phoenician/scripts/fetch-libsimplex.sh`) into
  `lib/simplex-phoenician/build/libsimplex/`. It takes the `.deb` from the
  deps-mirror through the driver's own engine copy of `scripts/deps.sh`. The
  pin lives in one place, the driver's `scripts/libsimplex-pin.sh`, and moves
  with its submodule pointer.
- `npm run build:native` (`scripts/build-native.sh`) builds each addon from
  its driver's own CMake project: `lib/tox-phoenician/native` (with its
  `lib/c-toxcore` and the system's static libsodium) and
  `lib/simplex-phoenician/native` (over libsimplex). The CMake build trees
  are in this repo's `build/`, but the addons land in
  `lib/tox-phoenician/build/tox.node` and
  `lib/simplex-phoenician/build/simplex.node`, the drivers' ignored `build/`
  directories. That is deliberate: each driver's `binding.js` loads its addon
  by that relative path (and `simplex.node` opens `build/libsimplex/` next to
  itself), and the brand's driver factories call `setAddonPath` only on
  Android. Nothing tracked in a submodule changes.
- **Build paths.** Both `build-native.sh` scripts source
  `scripts/build-paths.sh`. `map_build_paths` sets `CFLAGS` and `CXXFLAGS` to
  `-ffile-prefix-map` flags, so the `__FILE__` strings in the addons and
  libsodium name `/phoenician-chat-app`, `/ndk` or `/cache`, not the folders
  of the machine that built them. The host's own `CFLAGS` are ignored. The
  NDK's CMake toolchain file ignores `CFLAGS` from the environment, so the
  Android script passes them as `CMAKE_C_FLAGS`. `refuse_build_paths` fails
  the build if a mapped path is still in an addon.
  Both scripts also delete their CMake trees first (on Android the libsodium
  build and the engine's `$ANDROID_BUILD_CACHE/bridge-<abi>` too): kept objects
  carried paths from an older checkout, and a release rebuild that reuses the
  candidate's objects compares nothing. `libnode.so` and the bridge are
  not covered: their flags belong to the engine's `build-node.sh` and
  `build-bridge.sh`.

The notices (`THIRD-PARTY-NOTICES.md`) are the union of both drivers' and this
app's: toxcore and libsodium for the Tox addon, libsimplex and what upstream
links into it, tor and lyrebird, Node, Electron, the Android libraries, the
font and the post-quantum library.

### What a package holds

The file lists of `package:terminal`, `package:appimage` and `package:deb` are
module graphs (`moduleGraph` in the engine's `android/assets.mjs`), so a new
import is packaged automatically. To them come:

- every file a packaged module reads through `new URL('…', import.meta.url)`
  (`urlAssets`), such as core's vendored `zxcvbn.js`, which `strength.js`
  reads by path, so no import reaches it. v0.6.1 and earlier shipped without
  it and could not create a passphrase profile on Linux;
- `nativeFiles()`: both addons, every file of `libsimplex/`, and tor's files;
- the engine's preload and renderer assets, for the desktop app;
- `LEGAL_FILES` (`scripts/package-files.mjs`).

### The AppImage

`package:appimage` unpacks both addons, `libsimplex/` and tor from the asar:
the libraries are `dlopen`ed by path, and tor is run as a program. The
Electron fuses are in `linuxPackagingBase`.

It is built with electron-builder's static AppImage runtime
(`toolsets: { appimage: '1.0.3' }`), so it starts without libfuse2, which
Ubuntu 22.04 and later don't install. The legacy runtime also wrote
`--no-sandbox` into the embedded `.desktop` Exec line; the static one
doesn't, and `check-linux-packages.sh` fails if it is there. The generated
`AppRun` still adds `--no-sandbox` at run time when the kernel refuses
Chromium's user namespace (Ubuntu 24.04's AppArmor rule), which the `.deb`
avoids.

`desktop/icon.png` is `art/icon-phoenician-b2.svg` at 512 px (the full-size
tile). It is also packed into the asar and set as the brand's `windowIcon`, so
the window carries it. That covers X11 and XWayland only. GNOME on Wayland
ignores window icons and matches the window's app ID (`desktopName`,
`phoenician-chat`) to a `.desktop` file of that name, which an AppImage doesn't
install. So the brand sets `desktopId: DESKTOP_ID` (`'phoenician-chat'`, also
the packaging's `DESKTOP_EXECUTABLE` and `desktopName`), and the engine asks
once at first launch to write that entry and the icon under `~/.local/share`
(the engine's "Desktop entry for AppImage runs").

### The .deb

`package:deb` (`scripts/package-deb.mjs`, `debConfig`) writes
`dist/phoenician-chat-app-<version>-amd64.deb`, the primary download for Ubuntu
and Debian. It shares everything but the target, the file name and the
`phoenicianInstall` field with the AppImage (`linuxPackagingBase`): the app ID,
`desktopName`, the fuses, the unpacked addons, libsimplex and tor, and the icon.

It installs to `/opt/Phoenician`, ships the link `/usr/bin/phoenician-chat`,
and installs `/usr/share/applications/phoenician-chat.desktop` and the 512 px
icon, so GNOME matches the window by its app ID with no first-launch question
(the launcher offers the entry only to AppImage runs). electron-builder's own
AppArmor profile stays: on Ubuntu 24.04 and later the profile (`userns`,
installed as `/etc/apparmor.d/phoenician-chat-desktop`) is what lets
Chromium's namespace sandbox start under
`apparmor_restrict_unprivileged_userns`.

`deb.depends` is electron-builder's default list, spelled out (`DEB_DEPENDS`)
so that an electron-builder bump can't change it unseen. It installs on Ubuntu
26.04, where the `t64` packages provide `libgtk-3-0` and `libatspi2.0-0`. The
maintainer is `Phoenician <developer@phoenician.chat>`, and fpm needs the
`homepage` in `package.json`. Candidates build the `.deb` under the release's
package name, so a release ships the candidate's bytes.

### Package name and maintainer scripts

Up to 1.0.x the package was named `phoenician`. `phoenician-chat` conflicts
with and replaces `phoenician (<< 1.1.0)`, so both `dpkg -i` and `apt install`
take the old package out in the same run. `Breaks` instead of `Conflicts`
makes `dpkg -i` refuse, and `Replaces` alone leaves both installed. There is no
`Provides`: nothing depends on the old name, and from 1.1.0 up it is free for
another package.

The old package stays in dpkg's config-files state, so `apt purge phoenician`
may run its postrm long after the move. That script ignores its arguments: it
calls `update-alternatives --remove phoenician-chat` and unloads and deletes
`/etc/apparmor.d/phoenician-chat` if the file exists.

- **The command link.** `update-alternatives --remove` deletes whatever
  symlink is at `/usr/bin/phoenician-chat` when it drops the last choice of a
  registered group, also one that a package owns, and does nothing when the
  group isn't registered. With `dpkg -i` the old postrm runs after our files
  are unpacked, so it does take the packaged link once. The after-install
  script therefore drops any group left over and puts the link back when it is
  missing or points elsewhere. From then on no group is registered, and a
  later purge can't touch the link. The new package never registers one.
- **The AppArmor profile** has its own file name for the same reason. Its name
  inside AppArmor is still `phoenician-chat`, so the after-install script
  unloads and deletes an old file before it loads the new one. Were the old
  file to stay, AppArmor would load both files under that one name at boot,
  and the old postrm would unload the new package's profile.
- **Removal.** The after-remove script takes the profile away on `remove` and
  `purge` only; dpkg removes the link with the package's other files, so
  purging a removed `phoenician-chat` can't break a `phoenician` installed in
  its place.

Everything else in both templates (`packaging/deb/*.tpl`), apart from the apt
source below, equals electron-builder's, less its comments and `[[`, since they
run under `sh`.
`test/packaging.test.mjs` compares them with the installed electron-builder and
pins the version they were compared with, so an upgrade fails until someone
compares again. The link is made in the packaging stage and mapped by fpm,
which copies a symlink as one.

### The apt source

The `.deb` sets up its own updates, so a downloaded package needs no second
step. It carries the apt repository's public key and its after-install script
writes `/etc/apt/sources.list.d/phoenician-chat.sources`, which points apt at
`https://phoenician.chat/downloads/apt`. New versions then arrive with
the system's other updates.

- **The keyring** is `keys/apt-repo.asc`, copied unchanged to
  `/usr/share/keyrings/phoenician-chat.asc`. apt reads the ASCII form, so the
  installed file can be compared with the published key byte for byte.
  `Signed-By` limits the key to this source.
- **Written only when missing.** The file is not a packaged one, and an
  administrator may change it, for example with `Enabled: no`. An upgrade
  leaves any file or link at that path alone. The test is the file itself and
  not the version dpkg passes, since dpkg also passes one when a package is
  installed again after a removal, and the file is gone then. A deleted file
  comes back with the next version; `Enabled: no` is the way to turn the
  source off. While it is off, for example after an Ubuntu release upgrade
  that disabled other sources, neither apt nor the app reports new versions.
- **Before AppArmor.** The script ends with an error when AppArmor refuses the
  profile, so the source is written before that. A system without
  `/etc/apt/sources.list.d` gets no source, and a write that fails is undone;
  neither stops the installation. The text goes to a `.dpkg-new` file, which
  apt ignores, and is then renamed: an interrupted write can't leave an empty
  source that later versions would keep.
- **Deleted on `remove` as well as on `purge`.** dpkg takes the keyring away
  on `remove`. A source left behind would name a missing key, and every
  `apt update` would report `NO_PUBKEY`. An upgrade doesn't delete it. An
  administrator's changes go with it, so installing again starts from the
  default.

### File modes

In WSL a checkout on a Windows drive shows every file as 0777 and ignores
`chmod`, and electron-builder and fpm copy the modes they find. The Linux
packages up to 1.0.0 shipped that way, so any local account could replace the
installed app under `/opt/Phoenician`. All three packages are therefore
assembled in a temporary directory (`scripts/electron-package.mjs`,
`scripts/package-terminal.mjs`), and `setPackageModes`
(`scripts/package-modes.mjs`) sets every mode there: 0755 for directories and
programs (ELF files and `#!` scripts), 0644 for the rest. The icon and the
metainfo go through the same directory, since fpm takes them by path. It stops
if a mode doesn't stick (`TMPDIR` on a Windows drive).
`check-linux-packages.sh` fails on any packaged entry that a group or another
user can write to.

dpkg keeps the mode and owner of a directory that already exists, and leaves
one behind on removal when it holds a file dpkg doesn't know. So an upgrade or
a reinstall alone would leave a 1.0.0 install open, with anything planted in
it. The `.deb`'s preinst (`scripts/deb-preinst.sh`) looks at the folder, not
the version: when anything in `/opt/Phoenician` (program files only) is not
root's or is writable by others, it moves the folder into a new root-only
directory and deletes it there, and dpkg unpacks fresh. The move comes first
because a local user could otherwise keep adding files and make the deletion,
and so the upgrade, fail. If unpacking then fails, the old program folder is
already gone while dpkg still lists the old package; installing the new `.deb`
again repairs it. The package check does this over a world-writable 1.0.0
stand-in, upgraded, removed and purged.

### Store text

`STORE_*` in `scripts/package-files.mjs`. Ubuntu's App Center shows a
downloaded `.deb` with the Debian package name as its title, "Unknown
publisher" and no icon, whatever the package holds (`AppTitle.fromLocalDeb` in
its source). From the file it reads only the control `Description`: the
synopsis line as the headline and the extended text as the body.
electron-builder writes both from one `description`, which is also the menu
entry's `Comment`, so `linux.synopsis` and `linux.description` hold the short
line and the `.deb` passes its own `--description` (short line plus long text)
through `deb.fpm`, where fpm takes the last value.

The `.deb` also installs AppStream metainfo
(`/usr/share/metainfo/chat.phoenician.app.metainfo.xml`, written by
`package-deb.mjs`). App Center takes name ("Phoenician: Private Messenger"),
developer ("Phoenician Chat"), summary and icon from AppStream only for
packages from a repository; GNOME Software and Discover read installed metainfo
too. The store name stays out of `productName`, so the menu entry and window
title remain "Phoenician". A candidate carries the same metainfo, since it is
the release's package. There is no `<releases>` list (a pedantic note only), so
the file does not change with each version.

The long text is the About window's description and terms
(`src/text/legal.js`), so the store and the app can't drift apart. About adds
the security page and the report address; the store text has neither.

`LICENSE` is in the asar as well as beside it: the window's license link shows
that copy (the engine's "About: license and source"). electron-builder drops
from the app every path an `extraFiles` pattern names, so the legal files
beside the executable come from copies staged in `build/legal/`
(`stageLegalFiles`), not from the repo root; naming `LICENSE` there would take
it out of the asar. `check-linux-packages.sh` checks the description and
validates the metainfo with `appstreamcli` where it is installed.

### Source archives

- **`package:source`** writes the AGPL archive of this program from the
  allowlist in `scripts/source-files.mjs`: this repo's code, docs, tests and
  store screenshots; the engine with its docs, tests and Android shell, which
  the APK is built from; core with its docs, tests, icons and formal model;
  both drivers; and all of toxcore with its `LICENSE` (statically linked into
  the Tox addon).
  - Core's docs, tests, icons and formal model are there once, under the
    engine. The copy a driver imports has only `js/`, `node/`, `css/`,
    `fonts/`, its license files and `package.json`. The contract test compares
    their hashes with the engine's copy, which works in an archive too.
  - A driver brings its code, its `docs/DESIGN.md`, the scripts the build and
    the package check call, and the tests in `DRIVER_TESTS`. The others need
    the engine or core's test helpers inside the driver's folder, which the
    archive doesn't repeat, so a driver's `docs/DESIGN.md` names some tests
    and scripts that aren't in it. With both addons built, all of the listed ones run
    from an unpacked archive on Linux.
  - `assertPublicText` stops the packaging when a file names a private repo, a
    path on someone's computer, an issue number or a doc that isn't in the
    archive. The rules are core's `test/helpers/public-text.mjs`. It skips
    toxcore, vendored code, lockfiles and binaries. The deps-mirror is public,
    so its name in the download helper (`scripts/deps.sh`, the engine's and
    the SimpleX driver's copy) is not reported; core's list of public repos
    doesn't name it yet.
  - `NOT_SHIPPED` holds back one file of a folder that ships: the list of
    names the check looks for.
  - The scripts that download take every file from the deps-mirror through
    the engine's `scripts/deps.sh`, so the archive carries it, and the
    SimpleX driver's copy of it beside the driver's pin files
    (`scripts/libsimplex-pin.sh`, `scripts/upstream-sources.txt`): the
    driver's scripts read them from its own folder. It is the one file of a
    driver's engine copy that ships besides core.
  - In a git checkout the list, the bytes and the executable bits come from
    `HEAD` and, in each submodule, from the commit its parent pins. The
    working tree is not read: a Windows checkout holds CRLF, and an untracked
    file would ship. `HEAD` and not the index, so the archive always is a
    commit someone else can check out.
  - It refuses staged or unstaged changes and a submodule off its pin
    (`assertCommitted`), because they would otherwise be left out without a
    word; the status check ignores modes and line endings for the reason
    given under `package:toxcore-source`. `sourceFiles()` itself does not
    refuse, so the tests run in a tree with work in progress.
  - Without `.git` at the top, which is an unpacked archive, it walks the tree
    except `build/`, `dist/` and `node_modules/` and reads the files as they
    are; toxcore tracks one file under a `build/` folder, which is named
    (`TRACKED_IN_BUILD`).
  - Build the archive on Linux: Windows has no executable bit, so tar guesses
    it there.
- **`package:upstream-source`** runs the SimpleX driver's
  `package-upstream-source.sh`: SimpleX Chat's source at the pinned commit
  with every git dependency its `cabal.project` pins.
- **`package:tor-source`**: "License" under "The built-in Tor".
- **`package:toxcore-source`** (`scripts/package-toxcore-source.sh`) writes
  `dist/c-toxcore-<tag>-source.tar.gz`: the c-toxcore checkout's tagged
  commit and its `third_party/cmp` submodule, with a `SOURCES` manifest. The
  same code is already in `package:source`. This copy exists so the site can
  link Tox's source beside SimpleX Chat's and tor's. It is made from the local
  checkout, not fetched, and it refuses a HEAD that is not a tag, a missing
  cmp or changes that are not committed. The status check runs with
  `core.filemode=false` and `core.autocrlf=true`: from WSL, a checkout made by
  Windows git otherwise reads as every file modified.

### Comparing a release with a rebuild

`node scripts/compare-release.mjs <published> <rebuilt>` takes two files or
two folders of release files and prints every difference, one per line as
`<file>!/<entry>: <what differs>` (`releaseDifferences()` returns the same
lines). It exits 0 only when nothing differs, 1 on any difference and 2 on a
usage error. Each thing it set aside is printed first, as `set aside: ...`.

- **An APK** is read entry by entry, in central directory order and in file
  order: each entry's content and compressed bytes, compression method, time,
  flags, CRC, sizes, attributes, extra fields and comment, in both the central
  directory and the local header, and any data descriptor. The manifest and
  `resources.arsc` are compared like the rest. A missing, extra, repeated or
  reordered entry is a difference, and so are bytes that belong to no entry.
- **Set aside** are only the signature: the APK Signing Block, and the v1
  signature files directly in `META-INF/` (`*.SF`, `*.RSA`, `*.DSA`, `*.EC`,
  `MANIFEST.MF`). The published APK is signed and a rebuild is not, so these
  can't match; everything else in `META-INF/` is compared. Bytes before the
  central directory count as a signing block only when they have its size
  fields and its `APK Sig Block 42` ending.
- **Alignment padding** (zero bytes and the `0xd935` alignment field in a local
  header's extra field) gets its own line. It is not a signature, but
  `apksigner` may rewrite it, so a padding-only difference reads as one.
- **Other files** are compared by SHA-256. On a mismatch in a `.tar.gz` it
  lists the members that differ: missing, extra, repeated or moved members,
  content, mode, owner, time and the other header fields, read with
  `node:zlib` and a small tar reader (ustar, GNU long names and pax records).
  The `.deb` and the AppImage get the SHA-256 line only.
- **In folders**, files are paired by path. `SHA256SUMS`, `latest.json`,
  `*.minisig` and `*.slhsig` are set aside: they are the release's own
  signatures over the files, which a rebuild does not make.

`apksigcopier` 1.1.1 was tried once on the signed 1.0.2 candidate
APK, which carries no v1 files. With its signing block cut out, the script
reported a match with the block set aside. `apksigcopier extract` from the
signed APK and `patch` onto the cut copy then gave a file byte-identical to
the signed APK. So a match here means the published signature can be copied
onto the rebuild unchanged. `apksigcopier compare` needs `apksigner`, which
was not installed, so it was not tried.

### The package check

`scripts/check-linux-packages.sh dist` checks the built packages: file modes,
the launcher, the notices, the asar file list, the fuses, the libsimplex and
tor bundles, both drivers' `smoke-package.mjs` over the packaged addons,
libsimplex inside Electron, and a 20-second launch. The launch runs for the
AppImage and, when `dist` holds one, for the `.deb`'s extracted tree, after its
name, control fields, file list, apt keyring, maintainer scripts, AppArmor
profile and desktop entry are checked. The packaged `package.json` must carry
`phoenicianInstall: 'apt'` in the `.deb` and no such field in the AppImage.
Last come the source archives: the program's, SimpleX Chat's, tor's and
c-toxcore's. In a git checkout, c-toxcore's `SOURCES` must name the commit the
Tox addon was built from; an unpacked source archive has no commit to compare
with. The script calls the drivers' smoke scripts rather than copying them.

## Android

The APK is the engine's Android shell (`lib/phoenician-chat-engine/android/`,
the engine's "Android shell") built with this app's brand:

- `android/assets.mjs`: the brand assets module (`nodeEntry`
  `android/main.js`, the engine's `androidWebAssets`, `LEGAL_FILES`,
  `rendererBrand`), plus `APP_ID` `chat.phoenician.app`, `SIGNING_PREFIX`
  `PA`, `ABIS` and `NATIVE_LIBS` for the tests.
- `android/main.js`: `runAndroidNode(PHOENICIAN_BRAND)`. Each brand driver
  opens its addon from `--native-lib-dir` (`libtoxaddon.so`,
  `libsimplexaddon.so`); `libsimplexaddon.so` opens `libsimplex.so` from the
  same directory.
- `android/gradlew`: the engine's Gradle with `brandApplicationId`,
  `brandPackageJson`, `brandResDir`, `brandAssetsModule`, `brandNativeLibs`
  (`android/build/native-libs`, one `arm64-v8a` subdirectory, so the APK is
  arm64 only) and `brandSigningPrefix=PA`. The release build is signed from
  `PA_KEYSTORE`, `PA_KEYSTORE_PASSWORD`, `PA_KEY_ALIAS` and
  `PA_KEY_PASSWORD`, read only by the engine's Gradle from the environment;
  the wrapper reads, maps and prints none of them. Without `PA_KEYSTORE` a
  release build is unsigned. The APK is copied to
  `android/app/build/outputs/apk/`, where the release script expects
  `release/app-release.apk`. `versionCode` is `(major * 10000 + minor * 100 +
  patch) * 100 + candidate` from `package.json` and `-PbrandCandidate` (0
  unless the build passes it; 10000 for 0.1.0). `-PbrandUpdates` is in "Update
  checks".
- `android/scripts/build-native.sh arm64-v8a`: both addons from the drivers'
  `native/` with the NDK (libsodium built into
  `$ANDROID_BUILD_CACHE/phoenician-chat-app-native-<abi>/`, a cache directory
  of its own so it never meets another checkout's CMake tree), then the
  engine's `build-bridge.sh` (`libnode.so`, `libphoenicianbridge.so` into the
  engine's `jniLibs`). Into `android/build/native-libs/arm64-v8a/`:
  `libtoxaddon.so`, `libsimplexaddon.so`, `libsimplex.so` and tor's two files.
  A `node` program and the libraries for development go to
  `android/build/devtools/<abi>/`.
- `android/scripts/fetch-libsimplex.sh`: the SimpleX driver's Android script
  with this repo's paths; it sources the driver's
  `scripts/libsimplex-pin.sh`, so the APK, its SHA-256 and the tag are the
  ones the Linux library uses, and takes `simplex-aarch64.apk` from the
  deps-mirror's release `simplex-chat-<tag>`.
- `android/scripts/libnode.sh fetch arm64-v8a`: the engine's `libnode.sh`,
  which takes release `libnode-<key>` from the deps-mirror and checks it
  against the engine's `android/libnode.sha256` before unpacking. The key is
  a hash of the engine's toolchain and build scripts. The wrapper is the same
  as the drivers' (a test compares them). `android/scripts/build-node.sh`
  builds the library from source instead (about an hour), which is how the
  prebuilt one is checked. Both work from the source archive.
- `android/res/`: the strings that name the networks, the
  `max_image_request_chars` integer and the launcher icon. The icon is the
  chat-bubble mark: `art/icon-phoenician-b2.svg` and its 1000-px PNG, the
  full-size tile. The adaptive icon's foreground and monochrome layers are the
  same single even-odd path scaled by 0.648 about the tile center, so the
  farthest gold stays inside a safe radius of 33 and the path inside the 54-dp
  launcher box (27 to 81) of a 108-dp tile (`LAUNCHER_BOX` in core's
  `icons/icons.mjs`); the background is near-black. The full-size mark would
  be cut by a launcher's 72-dp mask. `ic_notification.xml` is the two bubbles
  without the letters (they would be under a dp wide at 24 dp), fitted to the
  24-dp tile; it is white and uses the even-odd fill for the ring.
- **Image request cap.** The engine's `runAndroidNode` sizes the dispatcher by
  `largestImageMaxBytes(drivers)`, Tox here (256 KB images, 524288 JSON
  characters from `imageJsonChars`), and `android/assets.mjs` gives the
  renderer brand the same largest cap over both drivers, so the Kotlin integer
  is 524288 too. Each contact keeps its own network's limit: the renderer, the
  host and the engine refuse a SimpleX contact's image over SimpleX's 64 KB.
  A sending image shows its progress in its chat bubble.
- The transcript stays at the newest message when the keyboard opens or an
  image loads.
- The create screen keeps the user's network choices when another setting
  (background, notifications) changes.
- There is no automated device suite in this repo: it would need both drivers'
  native tests on a phone.

### The candidate app

With `PHOENICIAN_CANDIDATE_APP=1` in the environment, `android/gradlew` builds
`CANDIDATE_APP_ID` `chat.phoenician.candidate` from
`android/build/res-candidate`, a copy of `res/` that
`android/scripts/candidate-res.mjs` writes with `app_name` and
`notification_title` set to `CANDIDATE_LABEL` "Phoenician RC". A phone then
keeps the released app beside a candidate: different packages, separate data.
The Gradle command line is the same either way, so the signing step is the same
for the candidate build and the release rebuild.

The release script rebuilds the release APK as `chat.phoenician.app` from the
candidate's commit with the same `versionCode`, and refuses unless every file
in the two APKs is byte-identical except `AndroidManifest.xml`,
`resources.arsc` and the signature files. The in-app updater installs only an
APK of its own package, so a candidate app updates to candidates (turn on test
builds in it) and the released app to releases.

## Images and the Vault

What the Android and desktop apps offer for images. The code is the engine's.

### Kept images

An image in a kept conversation stays in its history, sent and received. Every
profile has room for a fixed number of images, 32 of up to 256 KB each, made
when the profile is made (the engine's "The image cell file" and "Kept
images"). An image from an expiring message dies with its message key on both
phones; a non-expiring one ("keep until cleared") keeps its own key in the
encrypted profile. Delete on an image removes the kept copy on this device only.

### Vault

- Before sending, the user chooses whether an image expires; the
  conversation's setting is the default.
- A non-expiring image can be kept in the Vault ("File Vault" on the screen):
  room for 32 more images, outside the conversations and untouched by Clear
  Messages. With the kept images, a profile takes about 16 MB for images from
  the start.
- A received non-expiring image can be saved as an ordinary file only after
  its sender allows it (the engine's "The export rule").
- Settings has Reset expiring keys, the recovery for a clock that ran ahead. A
  contact whose keys were lost that way shows a note with what to do.
- The engine can also save an image as an encrypted file, open such a file and
  encrypt one for another device. No screen offers these yet (the engine's
  "The File Vault dialog").

### Send to own devices

A Vault file goes to a device paired under "My other devices" with "Send to
<device name>", over SimpleX or Tox, after a confirmation. Sending is export:
only a file with the export permission is offered, and the copy keeps it. The
receiving app holds the file in "From my devices", in memory only, until Accept
puts it in its Vault; a lock drops what waits. Between two copies of this app
the size limit is the network's image limit (64 KB on SimpleX, 256 KB on Tox).

## Screenshots

`npm run screenshots -- --out <dir> [--set store|site|both]` renders the
app's screens for phoenician.chat and the store listings. The Android app
blocks real screenshots: FLAG_SECURE on every activity, in every build. The
desktop window sets `setContentProtection(true)`, which Electron honors only on
macOS and Windows, so the Linux app does not block them.

The script doesn't capture a shipped window. After unlock, Android and desktop
draw the same renderer over the same `createDesktopHost`, so the script runs
that host in Node and that renderer in headless Chromium (Playwright, a dev
dependency). No build flavor or setting turns the protection off.

- `scripts/screenshots/fixture.mjs`: `buildFixture({ dataDir })`. Fake
  SimpleX and Tox networks (the engine's fake driver, with the capabilities
  the real drivers lack turned off), a fake built-in Tor that reports itself
  running and bootstrapped, the user's new profile with no contacts, and one
  made-up peer, Hanno on SimpleX, a host of its own that knows the user as
  Dido. Before the profile exists it records `createScreen`: `app:state`
  with the network labels and terms Android's dispatcher adds
  (`networkViews`), and `tor:read`. The flow then moves on through
  `hannoUsesLink(link)` (Hanno connects while the fake network holds Hanno
  offline, so the user's side shows the keys being exchanged),
  `finishKeyExchange()` and `exchangeMessages({ sendOwn })`: the scripted
  conversation, the user's lines sent through the composer, and one Vault
  image. The picture, a small olive tree on a table in a window, is drawn in
  code with a seeded random source, so a re-render gives the same bytes. The
  data directory must be under the system temp directory, and the script reads
  no profile.
- `scripts/screenshots/createscreen.mjs`: the first step, Android's native
  create-profile screen (PinActivity), which the headless render can't
  capture, drawn in HTML. Its words come from the engine's and the brand's
  Android `strings.xml`, the PIN lengths from `CredentialInput.kt` and its
  state from `createScreen`, so only the layout is copied by hand; a change to
  PinActivity's layout needs the same change here. Its colors are the
  renderer's theme (core `css/style.css`), not Android's warmer `colors.xml`,
  so it matches the steps after it.
- `scripts/screenshots/page.mjs`: serves the brand's renderer assets and
  brand module from `https://phoenician.invalid`, using the engine's
  resolver and the desktop window's CSP. `bridge.mjs` runs the engine's
  `preload.cjs` in the page with a stub `electron`, whose calls cross to
  the host through a Playwright binding, with bytes as base64.
- `scripts/screenshots/shoot.mjs`: `STEPS` are the onboarding, in order:
  create profile (drawn), the empty contact list, a SimpleX invitation for
  Hanno with its QR code, the keys being exchanged, the safety number (then
  marked verified), the conversation with its image loaded, and "Offer direct
  route" from the conversation menu. Each set builds its own fixture and one
  phone page, and every renderer step clicks the renderer's own controls.
  The store set and the site set are the same steps, at 1080x2400 and
  540x1200. The run stops if the page doesn't match `(pointer: coarse)` and
  `(max-width: 700px)`. `png.mjs` drops the alpha channel, which Google
  Play refuses. `rendered.json` records the app version and the engine commit;
  in an unpacked source archive, where there is no commit, the app version
  alone.
- Not shown: the desktop app, the Android status bar, and the Networks
  screen. The text under the invitation's QR code is the fake network's
  link format, not a SimpleX link.

## Tests

| Test | What it checks |
|---|---|
| `test/phoenician-contract.test.mjs` | The exports the app uses, one core, the module graph |
| `test/brand.test.mjs` | The brand's values, drivers, mark and license files |
| `test/two-networks.test.mjs` | Both drivers' fake networks through the engine's host |
| `test/duress-parity.test.mjs` | The rules for an unlock, with both networks and both halves |
| `test/native.test.mjs` | Both drivers over their native libraries; skipped without both addons |
| `test/packaging.test.mjs` | The packaging entry points, the package file lists, the source allowlist, the mark copy |
| `test/compare-release.test.mjs` | Every kind of APK and `.tar.gz` difference, the signature set aside, the exit codes |
| `test/updates.test.mjs`, `test/electron-updates.test.mjs` | The update pointers and the key, and the signature check inside Electron |
| `test/android/` | The brand inputs and wrappers, statically, and the engine's staging over this brand |
| `test/screenshots.test.mjs` | The fixture, the page bridge, the alpha drop, and that no package reaches the script |
| `test/fastlane-screenshots.test.mjs` | The number, size and format of the store screenshots |
| `test/docs/public-docs.test.mjs` | The public docs: every file they name exists |

The handling of text from other people is the engine's and is tested there.
