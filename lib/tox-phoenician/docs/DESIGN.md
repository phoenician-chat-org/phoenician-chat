# Design notes

These are the decisions behind the code that names alone don't explain. Code
comments are kept to one-line warnings where an edit would quietly break
something. Everything longer belongs here.

## The engine build

This app is a build of phoenician-chat-engine
(`lib/phoenician-chat-engine`): the session, the chat engine (contacts, the
automatic handshake, sending and receiving, outbox and receipts, the key
change, kept history and retention, reactions, groups, images), the desktop
host, launcher, preload and renderer, the terminal client and the Android
shell are the engine's, and their reasons are in the engine's
`docs/DESIGN.md` ("Driver contract", "Session", "Host", "Renderer",
"Terminal", "Android shell", "Engine"). This file keeps what is Tox's: the
Tox interface and native addon, the driver, the brand, this app's Android
inputs, the wire formats and the native builds.

- **Core through the engine.** The app has no core submodule of its own. It
  reaches core at `lib/phoenician-chat-engine/lib/phoenician-core`, so one
  process loads one copy of core.
- **Old profiles open.** The engine's session keeps 0.6.0's slot fields and
  sizes (`tox` 4096, `history`, `groups`) and contact fields
  (`toxPublicKey`, `toxRequestAddress`, `toxAddress`). The 0.6.0 fixture slot
  (`test/fixtures/slots/v0.6.0`, "Golden wire transcripts and the fixture
  slot" below) opens with its contact, group and Tox identity. Its kept
  history is dropped, because it was sealed in that release's message
  format, and the contact exchanges keys again. On Linux and Android the
  slot moves into a room at the unlock (the engine's `docs/DESIGN.md`,
  "Migration of an old profile"). The fields an unlock writes, their sizes
  and the number of writes must not depend on which PIN was typed;
  `test/engine-build/fixture-slot.test.mjs` checks the writes.
- **The old wire is refused.** This build speaks message format v6 only, and
  0.6.0 spoke v4. The transcripts recorded at 0.6.0 replay into the engine
  build to check that such a peer changes nothing: see "Golden wire
  transcripts and the fixture slot".
- **Words a Tox user sees** are neutral where the networks differ
  ("Connecting…", "Your ID" for `/id`, `invalid address` for a bad Tox ID),
  because the engine's renderer and terminal serve every network. What names
  Tox comes from the brand ("Brand seam").
- **Bootstrap nodes per launch.** The brand picks the bootstrap nodes when it
  builds the driver, so once per launch and half, not at each unlock.
- **Coverage** counts this repo's files only: the engine and core have their
  own suites and floors. The floor is 84%: what is measured is mostly the Tox
  side, and `src/tox/binding.js` runs only where the addon is built, so 84%
  is what a run without the addon reaches.

## The Tox interface (`src/tox/fake.js`, `src/tox/binding.js`)

The native binding and the in-memory fake expose the same interface, and the
engine depends on nothing else:

```
createTox({ savedata? }) -> tox, an EventEmitter with
  start() / stop() / kill()       join or leave the network (binding: iterate loop)
  bootstrap(host, port, publicKeyHex)
  addTcpRelay(host, port, publicKeyHex)
  address()                       76-hex Tox ID
  publicKey()                     64-hex public key
  savedata()                      Uint8Array to persist: the identity only, never
                                  friends, so its size has a small bound; the engine
                                  re-adds friends from contacts
  friendAdd(address, message)     -> friend number (sends a friend request)
  friendAddNorequest(publicKey)   -> friend number (accepts one)
  friendDelete(friendNumber)
  friendList()                    -> [friendNumber]
  friendPublicKey(friendNumber)   -> 64-hex
  friendByPublicKey(publicKey)    -> friendNumber | null
  friendConnected(friendNumber)   -> boolean
  sendMessage(friendNumber, text) -> message id; throws if offline/too long
  sendLossless(friendNumber, bytes)        throws if offline/bad id/too long
  fileSend(friendNumber, name, bytes)      -> file number; 1 byte to 1 MB, held in
                                  memory until done or cancelled; throws if offline,
                                  the size is out of range or the name is over 255 bytes
  fileSendStream(friendNumber, { id, size, read })   -> file number; a streamed
                                  file of 1 byte to 16 GiB under a 32-byte id, whose
                                  bytes are pulled with read(position, length) ->
                                  Promise<Uint8Array> only after the receiver resumes
  fileControl(friendNumber, fileNumber, 'resume' | 'cancel')
                                  resume only an incoming file; cancel either way
                                  (no event for your own cancel)
  fileSeek(friendNumber, fileNumber, position)   before the resume only: the
                                  incoming file starts at that byte
events
  'selfConnection' (online)
  'friendRequest' (publicKey, message)
  'friendConnection' (friendNumber, connected)
  'friendMessage' (friendNumber, text)
  'readReceipt' (friendNumber, messageId)
  'lossless' (friendNumber, bytes)
  'resumed' (pausedMs)            the binding iterated again after a gap of 5 s or
                                  more (the process was frozen or asleep)
  'file-request' { friend, fileNumber, size, name, id }   an incoming file, not
                                  accepted; fileNumber is (the sender's number + 1) << 16,
                                  as in toxcore; id is the 32 bytes of a streamed file,
                                  null for one sent with fileSend
  'file-chunk' { friend, fileNumber, position, data }  incoming bytes, in order
  'file-done' { friend, fileNumber }                   either direction
  'file-cancel' { friend, fileNumber, reason }         'peer', 'offline',
                                  'bad-position', 'truncated', 'send-failed', or
                                  'read' when a streamed file's read failed
```

The file events carry one object rather than positional arguments. The file
rules are in "File transfer" below.

How the fake behaves:
- **Connections:** two friends are connected when both are running and
  online and each has the other as a friend.
- **Delivery:** everything is delivered asynchronously and in order.
- **Offline friends:** like Tox, a message to a friend who isn't connected is
  refused, not queued.
- **Friend requests:** an undelivered request lives in the sender's running
  instance and is gone once the sender stops.

Test extras on the network object:
- `setOnline(pk, online)`: a peer drops off the network (or comes back) while
  its app keeps running.
- `inject(fromPk, toPk, text)`: delivers text as if `fromPk` sent it,
  bypassing the sender's app. Used for tampering and replay tests.
- `injectFile(fromPk, toPk, name, bytes)`: offers a file as if `fromPk` had
  called `fileSend`, for unsolicited and forged transfers.
- `injectStream(fromPk, toPk, { id, size, read })`: offers a streamed file
  with no checks on the sender's side, so a test can offer one over the
  limit the receiver enforces.
- `resume(pk, pausedMs)`: that peer's Tox emits `'resumed'`, as the
  binding does after its process was frozen for `pausedMs`.
- `misplaceNextChunk()`: the next chunk of any transfer arrives one byte
  past its position, so a test reaches the receiver's `'bad-position'`
  cancel, which a seek no longer provokes.
- `lose(pk, 'messages' | 'receipts' | null)`:
  - `'messages'`: text messages vanish, with no delivery and no receipt, like
    a peer that's gone before the sender's Tox notices.
  - `'receipts'`: messages arrive but their receipts don't come back, like a
    connection that died just after delivery.
  - `null` delivers normally again.
- `wire`: every message and packet sent (file offers as `kind: 'file'`);
  `pending`: requests not yet delivered.

The fake's file transfer sends one 1,371-byte chunk per tick, so a listener
can cancel mid-way, and a friend dropping off cancels open transfers on both
sides with `'offline'`, as toxcore does. A streamed file calls its `read`
for each chunk; a read that fails or returns another length cancels it with
`'read'` to the sender and `'peer'` to the receiver. The receiver refuses an
offer over its limit (1 MiB for `fileSend`, 16 GiB for a streamed file)
before any event, as the addon does.

## Native addon (`native/addon.c`, `src/tox/binding.js`)

The addon is the minimum the engine needs: no conferences, AV, typing or
status. It has file transfer because a sealed image is larger than any Tox
message or custom packet, and Tox file transfer is the only bulk channel
toxcore offers between friends.

- **Threading:** it's single-threaded. `binding.js` calls `iterate()` on a
  timer, at toxcore's suggested interval. When two iterations are 5 s or
  more apart (the process was frozen), it emits `resumed` with the gap
  before the next `iterate()`, so the driver can drop stale links before
  toxcore reads what queued up meanwhile ("Relink after a pause" under the
  driver).
- **Callbacks:** toxcore callbacks that fire inside `tox_iterate()` don't call
  into JavaScript. They append `[name, ...args]` to a list that `iterate()`
  returns, and `binding.js` emits the events after toxcore has returned. So a
  listener may call anything, even `friendDelete` or `kill`, without
  re-entering toxcore.
- **Handle:** every addon function takes the handle from `create()` first.
- **Data types:** keys, addresses and text cross as bytes (`Uint8Array` in,
  `Buffer` out). Hex and UTF-8 conversion happen in `binding.js`. Invalid
  UTF-8 from a peer becomes U+FFFD, which then fails base64 decoding.
- **Errors:** an `Error` whose `code` is toxcore's error name, e.g.
  `TOX_ERR_FRIEND_SEND_MESSAGE_FRIEND_NOT_CONNECTED`.
- **Not handled:** actions (`/me`) arrive as ordinary text, and the engine
  rejects them as unsealed text.

Addon calls:
- `create({ savedata?, ipv6?, udp?, localDiscovery?, holePunching?, startPort?, endPort?, proxyType?: 'none'|'http'|'socks5', proxyHost?, proxyPort? }) -> handle`
- `iterate(h) -> [[eventName, ...args], ...]`
- `bootstrap(h, host, port, dhtId)` / `addTcpRelay(h, host, port, dhtId)`
- `friendAdd(h, address(38 bytes), message) -> friend number`
- `friendByPublicKey(h, key) -> friend number | null`
- `sendMessage(h, friend, utf8Bytes) -> message id`
- `fileSend(h, friend, nameBytes, data) -> file number` / `fileControl(h, friend, fileNumber, 'resume'|'cancel')` / `fileSeek(h, friend, fileNumber, position)`
- `fileSendStream(h, friend, id(32 bytes), size) -> file number` and
  `fileStreamWrite(h, friend, fileNumber, position, bytes)` (see "Streamed
  files" below). Errors: `FILE_SIZE`, `MALLOC`, toxcore's `TOX_ERR_FILE_SEND_*`;
  `fileStreamWrite` throws `NOT_FOUND` for a transfer that is gone, `DENIED`
  for one that is not streamed, and `POSITION` or `LENGTH` (after cancelling
  the transfer) for bytes it did not ask for. A position or size is a JS
  number up to 2^53 - 1.
- events `file-request`, `file-chunk`, `file-done`, `file-cancel` as positional
  arrays; `binding.js` turns them into the objects of the interface. The
  addon's `file-read` event (`friend, fileNumber, position, length`) is
  handled inside `binding.js` and never emitted.
- `constants.maxFileSize` (1 MB), `constants.maxStreamFileSize` (16 GiB),
  `constants.fileIdLength` (32) and `constants.maxFilenameLength` (255).

`createTox()` in `binding.js` takes the same options as `create()`.
- **Defaults:** IPv6 and UDP on, LAN discovery **off** (it announces us on the
  local network), hole punching on, no proxy.
- **No DNS, ever:** `create()` always sets toxcore's
  `experimental_disable_dns`, with no option to turn it back on. A host name
  given to toxcore (proxy, bootstrap node or TCP relay) would be resolved by
  the local resolver, outside any proxy, and leak the lookup. With it set,
  names fail with `TOX_ERR_NEW_PROXY_BAD_HOST` or `TOX_ERR_BOOTSTRAP_BAD_HOST`.
  Bootstrap nodes are IP literals and `--proxy` takes only an IP (see
  "Proxies"), so nothing needs DNS. If upstream renames the option, the build
  fails rather than silently resolving again.
- **Tor:** `{ udp: false, holePunching: false, proxyType: 'socks5', proxyHost:
  '127.0.0.1', proxyPort: 9050 }`, plus TCP relays.
- **`stop()`** pauses the loop, and peers see us go offline after toxcore's
  timeouts. **`kill()`** frees the instance.
- **Extras over the fake:** `dhtId()` and `udpPort()` (to bootstrap one
  instance from another), `addTcpRelay()`, `selfConnected()` and
  `fullSavedata()` (tests only).
- **Android:** it ships the addon as `lib*.so` in the APK's native library
  dir. `require` won't load that as an addon, so `setAddonPath()` opens it
  with `process.dlopen`. The engine's Android runner builds every driver
  twice (one set for the Tor half, one for the Direct half), so the brand
  calls `setAddonPath` a second time after the first build has loaded the
  addon. The same path again is a no-op; a different one still throws "the
  Tox addon is already loaded", since a loaded addon can't be swapped
  (`test/tox/addon-path-reload.test.mjs`, Linux only).

### File transfer

The rules keep toxcore's file transfer from becoming a way for a peer to
write to the device or fill its memory:

- **No filesystem.** The addon never opens a file. `fileSend` copies the
  caller's bytes into one buffer, which it frees when the transfer is done or
  cancelled, when the friend goes offline or is deleted, and on `kill`.
  Incoming bytes are never stored: each chunk is copied into its own `Buffer`
  in the `file-chunk` event as it arrives, so the addon holds one chunk at a
  time and the engine decides what to keep. The name is only ever a string
  the engine matches against its open requests, never a path.
- **Never accepted by itself.** An incoming file stays paused in toxcore
  until the engine calls `fileControl(..., 'resume')`. The engine cancels
  everything it didn't ask for: a client that accepts files by itself lets
  any friend write to the device.
- **1 MB cap.** `fileSend` refuses an empty file or one over
  `MAX_FILE_SIZE` (1,048,576 bytes, `FILE_SIZE`). An incoming offer over the
  cap, of size 0, or of a kind other than `TOX_FILE_KIND_DATA` (avatars from
  other clients) is cancelled at once, with no event: the engine never saw it.
  The engine's own caps (core's `MEDIA_MAX_BYTES`) are lower.
- **Positions are checked.** The addon keeps the next position it expects for
  each incoming file, which `fileSeek` moves. A chunk at any other position,
  or past the announced size, cancels the transfer with `'bad-position'`, so
  the engine can append chunks without checking offsets. toxcore numbers
  positions itself, so this fires only on a toxcore bug. A transfer that
  ends before its announced size is a `'truncated'` cancel, never
  `file-done`.
- **Cancels.** `'peer'` when the friend cancelled, `'offline'` when the friend
  disconnected (toxcore drops transfers silently then; the addon reports them
  after the `friendConnection` event), `'send-failed'` when toxcore refused a
  chunk the addon was asked for. A cancel made through `fileControl` or a
  `friendDelete` raises no event.
- **Sending** happens inside toxcore's chunk-request callback, as toxcore
  expects (it stops asking after a bounded number of requests per iteration
  otherwise). That is toxcore calling toxcore; no JavaScript runs inside
  `tox_iterate`.

### Streamed files

The engine's `fileStream` capability sends a sealed container's body, up to
16 GiB, without holding it in memory.

- **Two kinds.** A streamed file goes with file kind `STREAM_FILE_KIND`
  (`0x50480001`, a value toxcore passes through unread) and the caller's
  32-byte id as toxcore's file id; `fileSend` keeps `TOX_FILE_KIND_DATA`
  and a random id. The receiver tells them apart by the kind alone and
  reports the id (`tox_file_get_file_id`, `tox.h` 1801) only for the
  first; the engine routes an offer with an id to its store transfers and
  one without to images, so image transfers don't depend on streaming.
  Another client's file of the streamed kind is refused by the engine, whose
  acceptance rule names every id it takes.
- **Limits.** A streamed offer over `MAX_STREAM_FILE_SIZE` (16 GiB, the
  largest of core's `CONTAINER_SIZES` and the driver's
  `fileStream.maxFileBytes`), of size 0 or of unknown size is cancelled in
  the addon with no event, as a `fileSend` offer over 1 MiB is; the same
  caps refuse a send. `fileSend` keeps 1 MiB because it copies its bytes.
- **Pulling the bytes.** toxcore's chunk requests come inside
  `tox_iterate`, where no JavaScript runs, and the engine's `read` is
  asynchronous. So the addon keeps, per streamed send, a buffer of 128 KiB
  and the range toxcore has asked for. After each iteration it asks
  `binding.js` for the next 64 KiB (`file-read`) when toxcore has asked
  past what it holds and no read is waiting; `binding.js` calls `read` and
  hands the bytes back with `fileStreamWrite`, which takes only the
  position and length asked and cancels the transfer otherwise. Pieces go
  out in order with `tox_file_send_chunk`, from the chunk request, the
  write or the next iteration; a full send queue (`SENDQ`) waits for the
  next iteration, any other refusal cancels with `'send-failed'`. So one
  send holds at most 128 KiB, and nothing is read before the receiver
  resumes. Only one read per transfer is ever waiting, and it is asked for
  only after an iteration, so a transfer moves at most 64 KiB per
  iteration; toxcore iterates every few milliseconds while it sends, and
  one read at a time keeps the pieces in order without a queue. A read that
  fails or returns another length cancels the file: the sender gets
  `'read'`, the receiver `'peer'`. The buffer is freed with the transfer, as
  `fileSend`'s copy is.
- **Resume at a position.** The driver's `fileControl(ref, file, 'resume',
  { position })` calls `fileSeek` first when the position is above 0;
  toxcore sends the seek and then the bytes from it (`tox_file_seek`,
  `tox.h` 1760: only before the resume, and below the size). The sender's
  first chunk request is then at that position, which the addon takes as
  the start of its range.
- **Unanswered offers.** An offer left unanswered keeps one of toxcore's 256
  incoming file slots for that friend (`MAX_CONCURRENT_FILE_PIPES`,
  `Messenger.h` 45) until the sender cancels it or the friend goes offline,
  when toxcore's `break_files` frees every slot (`Messenger.c` 1714) and the
  addon reports `'offline'`.

## Android (`android/`)

### The Android build

The Kotlin shell, the JNI bridge, the Gradle project, the WebView page and
the Node runner are the engine's (`lib/phoenician-chat-engine/android/`,
its `docs/DESIGN.md`, "Android shell"). The sections after this one give the
reasons for the parts of that shell this app relies on; file names in them
are the engine's. `android/` here holds only the brand's inputs and thin
wrappers that keep the build's entry points in this repo:

- **`android/assets.mjs`** is the brand assets module the engine's
  `stage-assets.mjs` imports: `root` and `nodeRoot` are this repo, `nodeEntry`
  is `android/main.js`, `webAssets` is the engine's
  `androidWebAssets('lib/phoenician-chat-engine/')` (its renderer,
  `index.html` and `bridge.js`), `legalFiles` is `LEGAL_FILES` (this app's
  `LICENSE`, `COPYRIGHT`, third-party notices and the font's licence, which
  cover the engine, CameraX and ZXing), and `rendererBrand` is the engine's
  view of `TOX_PHOENICIAN_BRAND` with the Tox driver's image cap. It also
  keeps `ROOT`, `LEGAL_FILES` and `moduleGraph` (the engine's, rooted here)
  for the Linux package scripts. `APP_ID` is `chat.phoenician.tox`.
- **`android/main.js`** is the Node entry: `runAndroidNode(TOX_PHOENICIAN_BRAND)`.
  The engine's runner parses the arguments ("Node and the bridge") and
  passes `nativeLibDir` to the brand's driver, which opens
  `libtoxaddon.so` there (`setAddonPath`) before checking the addon.
- **`android/res/`** is `brandResDir`: the launcher and notification icons
  (taw), the strings that name Tox (`app_name`, `notification_title`,
  `half_tor_hint`, `scan_denied`, `scan_unavailable`,
  `transport_service_reason`) and `max_image_request_chars` (524288, which
  is what Node computes for the Tox driver's 256 KB images). Every other
  string is the engine's default.
- **`android/gradlew`** runs the engine's `gradlew` in the engine's
  `android/` with `brandApplicationId=chat.phoenician.tox`,
  `brandPackageJson` (this `package.json`), `brandResDir`,
  `brandAssetsModule` and `brandNativeLibs` (`android/build/native-libs`),
  then copies the engine's `app/build/outputs/apk/` to
  `android/app/build/outputs/apk/`, where the release scripts and CI look.
  It copies `android/local.properties` into the engine's `android/` if there
  is one. The engine's Gradle reads the signing key from the environment
  (`TP_KEYSTORE`, `TP_KEYSTORE_PASSWORD`, `TP_KEY_ALIAS` and
  `TP_KEY_PASSWORD`). The release key and the app ID must stay the same, or
  an update won't install over the previous release.
- **`android/scripts/libnode.sh`** runs the engine's (`key`, `pack`,
  `fetch`) and names no release repo of its own: `fetch` takes the
  deps-mirror release `libnode-<key>` through the engine's
  `scripts/deps.sh` (`DEPS_REPO`), as every app does, so a build never
  downloads from this repo's releases. The key and the pinned sums come from the engine's
  `toolchain.sh`, `build-node.sh` and `libnode.sha256`, so an engine bump
  that changes them needs a new libnode build here. libnode lives at
  `android/build/node/<abi>` and is copied into the engine's
  `android/build/node/`, where its scripts look. `build-node.sh` runs the
  engine's and copies the result back the same way.
- **`android/scripts/build-native.sh <abi>`** sources the engine's
  `toolchain.sh`, takes libsodium with its
  `fetch libsodium "$SODIUM_VERSION" <file> "$SODIUM_SHA256"` from the
  deps-mirror release `libsodium-<version>`, builds the Tox addon from `native/` into
  `android/build/native-libs/<abi>/libtoxaddon.so` (`brandNativeLibs`, so it
  is never in the engine's `jniLibs` as well), then runs the engine's
  `build-bridge.sh <abi>` for `libnode.so`, `libphoenicianbridge.so` and
  `libc++_shared.so`. It puts the dev `node` and every library in
  `android/build/devtools/<abi>/`, which `device-test.sh` pushes and CI's
  `device-x86_64` artifact carries.
- **Kept here:** `device-test.sh` and `ci-device-check.sh` (they run this
  repo's suite with its addon), the addon build and the resources.
- **Data across an update.** The app ID, the signing key, the no-backup
  `profiles` and `node-app` directories, the Keystore aliases and the
  preference files must keep their names: a profile from the previous
  release opens after an update install only through them. The Kotlin
  package (`chat.phoenician.engine`) and the class names are stored nowhere
  and may change. Check an update install on a device before each release.

### History on Android (`hardware`, the engine's session)

With the Android Keystore wrapper, history deleted from a profile kept as a
slot file stays deleted, even from someone who has the PIN. A profile in a
room has keys of its own for this (the engine's `docs/DESIGN.md`, "Room
store").

1. Each save seals the slot's records under a fresh random data key
   (AES-256-GCM). Each record inside is sealed under the vault key first, so
   opening one still needs the PIN.
2. The hardware wraps that data key under a brand-new, non-exportable
   Keystore key.
3. The wrapped key goes into the slot file beside the records.
4. Once the slot write lands, `commit(newBlob, previousBlob)` deletes the
   Keystore key named in the previous blob, and no other. Two profiles can
   share a phone, so deleting every older key would destroy the other
   profile's.

Old copies of records that survive on flash then need a key that no longer
exists. The engine's `docs/DESIGN.md` ("Session", "Hardware envelope") says
what this erasure does not cover.

The wrapper is `{ wrap(dataKey) -> blob, unwrap(blob) -> dataKey | null,
commit(newBlob, previousBlob) }`, and it's synchronous. `unwrap` must do the
same Keystore work for a blob it can't open as for one it can. The Keystore
calls, key generations, writes and time of an unlock must not depend on
which PIN was typed.

### Node and the bridge

- **Node runtime:** Node is embedded, one instance per process. It's started
  once and never stopped, because `node::Start` can't run twice. Locking
  locks the host (keys forgotten, Tox stopped), not Node.
  - `NodeRuntime.kt` runs `node <manifest entry>` (`android/main.js` here)
    with `--data-dir=DIR`, `--native-lib-dir` (the APK's native lib dir),
    `--version-code` and `--updates`.
  - `DIR` is the app's no-backup files dir.
  - There is no Tor argument: Node builds the Direct half's drivers and the
    Tor half's at its start, and the PIN screen's switch picks one at each
    unlock, so changing it restarts nothing.
  - Node runs on its own thread, with a big stack for the JavaScript engine.
  - If Node ever exits, the process exits too: nothing unlocked may outlive
    it. The one exception is a failed crypto self-test at the start, before
    anything is unlocked, which shows a screen that says so.
- **Staging:** the engine's `android/assets.mjs#stage`, given this app's
  brand assets module, decides what the APK carries besides native code.
  - `webAssets` is the exact list of files the WebView may load under
    `https://appassets.androidplatform.net/web/`: the engine's renderer and
    core's theme, plus the engine's `bridge.js` and Android `index.html`.
  - `brand.js`, the renderer's brand module, is written at staging from
    `rendererBrand`.
  - The engine's `nodeFiles` walks static imports from `android/main.js`.
    Those files are staged under `assets/node/` at their repo paths, with a
    SHA-256 manifest whose `entry` `NodeRuntime` runs.
  - Before each start, `NodeRuntime.kt` extracts them into no-backup storage,
    checks every hash and re-extracts anything missing or changed.
  - The CSP matches the engine's `desktop/launch.js`. `WebAssets` sends it as a header, and
    the engine's `android/web/index.html` carries it as a `<meta>`.
- **`libphoenicianbridge.so` (the engine's `bridge.cpp`):** the only native code between
  Kotlin and Node. It works in-process only: no socket, and nothing another
  app can reach.
  - `NodeRuntime.startNode(args)` runs `node::Start` on the calling thread
    for the life of the process.
  - A linked N-API module, `phoenician_bridge`, is registered in
    `JNI_OnLoad`, before Node initialises, so Node treats it as linked.
  - JS reaches the module through `process._linkedBinding()`. It calls
    `bridge.listen(fn)` once, then `bridge.reply(id, json)` and
    `bridge.emit(json)`.
  - `bridge.hwWrap`, `hwUnwrap` and `hwCommit`, and the `hwRing…` calls for
    the key ring, call `HardwareKeys` synchronously on the Node thread.
    `hwCommit` takes one byte array, the new blob with the previous one
    behind it. Every intermediate copy of key material is zeroed.
  - `NodeRuntime.call(id, channel, json, secret)` queues a call into JS from
    any thread, through a thread-safe function.
  - The `secret` (the bytes of one or more PINs) is copied into a C buffer
    and handed to JS as a fresh `Uint8Array`, which `dispatch.js` or
    `host.js` zeroes. The C copy is zeroed and freed.
  - Java strings are modified UTF-8, so text goes through `byte[]`.
- **The engine's `android/node/dispatch.js`:** routes bridge calls to the engine host's
  handlers. It has no Android import, so `test/android/dispatch.test.mjs`
  tests it over the Tox fake, with the Tox build's image request cap.
  - A call is `(channel, json, secret?)` and resolves
    `{ ok, value | error }`; it never rejects.
  - Only the native PIN screens send a `secret`, and only for the channels
    that take a PIN: `profile:unlock`, `profile:create`,
    `profile:change-credentials`, `profile:new-identity`, `profile:rekey` and
    `profile:keep-wipe-pin`. The framing:
    - `profile:unlock`: `secret` = the PIN, as UTF-8.
    - `profile:create`: `secret` = u16 BE length of the PIN | PIN |
      confirmation.
    - `profile:change-credentials` (only with `nativeCredentials`, which only
      the engine's `runAndroidNode` passes): `secret` = u16 BE length | current
      PIN | u16 BE length | new normal PIN | new duress PIN. An empty field
      is absent. The JSON carries only `duressMode` (`keep`, `set` or
      `remove`), and it must agree with the duress field.
    - `splitSecrets(secret, count)` reads every framing: every field but the
      last is length-prefixed, and the last is the rest.
    - With `{ bindings: [ids] }` in the JSON, each PIN is one field per
      Keystore key it was bound under (the engine's `docs/DESIGN.md`,
      "Android shell").
  - The host refuses the credentials channel when locked, waits
    `unlockFailureDelayMs` after a wrong current PIN as unlock does, and
    must refuse a new PIN that is already in use with the same words
    whatever it collides with.
  - The WebView's calls never carry a secret, so the WebView can't create or
    unlock a profile. It's only loaded once unlocked anyway.
  - Every secret field is zeroed on every path.
- **The engine's `android/web/bridge.js`:** the Android counterpart of its `preload.cjs`.
  - It exposes the same `window.toxPhoenician` (the brand's `bridgeName`), over the message port that
    `MainActivity` injects (`addWebMessageListener`, pinned to the app's
    origin and the main frame).
  - It takes the port off `window`, so nothing else on the page can post to
    it.
  - It buffers events pushed before `app.js` subscribes.
  - The engine's hardening test checks its channel list against its
    `host.js` and `preload.cjs`.
  - The methods only the shell can serve (`openCredentials`,
    `openNewIdentity`, `openScanner`, `pickSealedFile`, `saveImage`,
    `copyMessage` and the update permission's two) post a message that
    `MainActivity` handles natively. They are written as `native(...)`, not
    `call(...)`, so the channel-list check keeps comparing only host
    channels.

### Activities and locking

- **`PinActivity`:** onboarding (PIN and confirmation, no duress PIN) and
  unlock.
  - The PIN is entered natively, never in the WebView. It's read from the
    field as UTF-8 bytes without making a `String`, and the field is cleared.
  - The bytes go to `HardwareKeys.bindPin`, then over the bridge, and are
    zeroed.
  - The path a PIN takes and the result the screen shows must not depend on
    which PIN was typed.
  - Because Node only ever sees the HMAC, the minimum-length check happens
    here.
- **`CredentialsActivity`:** changing PINs while unlocked (the "Change PINs"
  button, shown only when `app:state` says `credentials: 'native'`).
  - Separate screens rather than a `PinActivity` mode, so nothing here can
    change onboarding or unlock.
  - The renderer asks for it with `credentials:open`. `MainActivity` handles
    that channel itself and never forwards it to Node, so the WebView can
    open the screen but never sends a PIN.
  - It opens one screen per change: the PIN (`NormalPinActivity`), the duress
    PIN (`DuressActivity`: set, or remove, which asks first) and the screen
    lock (`RekeyActivity`). The two PIN screens take the new values first and
    the current PIN on a second step. The notice about a duress PIN, with
    its legal warning, is shown where the choice is made.
  - The screens must never show whether a duress PIN is set, because someone
    may be watching the screen, and must offer the same choices and refusals
    on every profile.
  - Lengths, confirmations and "the duress PIN differs from the current PIN"
    are checked here, because Node only sees HMACs. Comparisons use
    `MessageDigest.isEqual`.
  - Each PIN is bound in `HardwareKeys` and sent as
    `profile:change-credentials` in `splitSecrets`' framing ("Node and the
    bridge"). Raw and bound bytes are zeroed.
  - A wrong current PIN counts toward `Attempts`, like a wrong unlock, and
    success resets it. Every PIN that is not the current one must count the
    same and get the same answer.
  - The screens close on lock (`Session.onLock`), use `FLAG_SECURE`, and
    clear their fields on pause.
- **`MainActivity`:** the engine's `desktop/renderer` in a locked-down WebView. It's
  created only while unlocked and destroyed on lock.
  - Pages come only from `assets/web/` for the app origin. Everything else
    gets a 404.
  - No file or content access, no navigation, no new windows, no permissions
    and no Safe Browsing (it would send URL hashes off the device). The file
    chooser opens only while unlocked and only for JPEG and PNG.
  - It doesn't keep the display on, so a phone left on the chat screen
    reaches screen-off and locks.
- **`Session`:** decides when the app is unlocked, and runs every lock path.
  Locking calls `session:lock`, stops the foreground service and closes the
  WebView.
  - Locks on: the Lock button, **screen off (always, at once)**, 10 minutes
    without a touch while the app is in front, and 60 seconds after leaving
    it (the engine's `docs/DESIGN.md`, "The Android idle lock"). No profile
    stays open in the background.
  - Screen off locks at once. Otherwise whoever got the phone unlocked, by
    force say, would walk into the open conversation without ever meeting
    the app's PIN screen.
  - The screen-off receiver is `NOT_EXPORTED`, so system broadcasts still
    arrive but no other app can send one.
- **`Attempts`:** wrong-PIN backoff, shared by every PIN.
  - After five wrong PINs, each further one doubles the wait: 30 s, 1 min,
    2 min, up to an hour. An attempt is counted before the PIN is sent.
  - Any accepted PIN clears it. The count, the wait and the reset must not
    depend on which PIN was typed.
  - It's kept in plain preferences, excluded from backup. It stops guessing
    on the phone; the hardware-bound PIN is what protects against root.
- **`TransportService`:** a foreground service that runs only while "Notify
  me of new messages" is on, started at an unlock (the engine's
  `docs/DESIGN.md`, "Notices while locked").
  - Its notification is fixed text, hidden on the lock screen, with a Lock
    action.
  - It isn't sticky: if the system kills the process, everything is locked,
    and nothing comes back by itself.
- **`Notifier`:** the opt-in "New activity" notification. The text is fixed;
  only the event type is read.
  - It's shown while unlocked with the chat screen not in front (in
    practice, the 60 seconds after leaving the app). The Tox driver has no
    notice watcher (`takeNoticeWatcher`), so while locked nothing is
    connected to Tox and no notice comes.
  - It's hidden on the lock screen, and cancelled on lock and when the chat
    screen returns.
- **`Insets`:** Android 15+ draws SDK 35+ apps edge to edge and no longer
  resizes for the keyboard. The view pads itself for the bars, the cutout and
  the IME. Older versions already inset the window, so padding there would
  count it twice.

### Scanning a QR code (`ScanActivity`)

The add form's "Scan a code" button, shown only when `app:state` says
`scanner: 'native'` (the host option `nativeScanner`, set by the engine's
`runAndroidNode`; the Electron host never sets it).

- **Why native.** The WebView's camera stays denied (`onPermissionRequest`
  denies every request), so no page script ever gets a camera stream. A plain
  `Intent` to an installed scanner app was ruled out: that app would see the
  address. `ScanActivity` runs CameraX (a preview plus `ImageAnalysis`) and
  hands the luminance plane to ZXing's `MultiFormatReader`, restricted to
  QR codes. Everything stays on the phone; no Play Services.
- **The channel.** The renderer calls `openScanner` (`scan:open`).
  `MainActivity` answers `ok` at once and starts `ScanActivity` for a result
  if the session is unlocked, exactly like `credentials:open`; the channel is
  never forwarded to Node, so it isn't in `host.channels`.
- **The result.** On return `MainActivity` posts `{ type: 'scan', text }`
  through the page proxy, the same path as Node's events. `ScanActivity`,
  `MainActivity` and the renderer (the engine's `desktop/renderer/scan.js`)
  each drop anything over 2600 characters (`ScanActivity.MAX_TEXT_LENGTH`; a
  Tox ID is 76, other networks' links are longer). The text is
  peer-controlled: the renderer takes only printable ASCII, sets it as the
  ID input's value and focuses it. It is never rendered, and `chat:add`
  validates it like a pasted address.
- **Permission.** `CAMERA` is the only permission the scanner adds, asked at
  run time with a one-line reason. Denied, the screen says to paste the ID
  instead. `android.hardware.camera.any` is declared not required, so phones
  without a camera still install the app.
- **Locking.** `ScanActivity` uses `FLAG_SECURE`, closes on lock and returns
  nothing then. It writes nothing; the scanned text lives in the form until
  the user sends the request. Plain `Activity` like the others, so it is its
  own `LifecycleOwner` (a `LifecycleRegistry`) for CameraX.

### Hardware keys (`HardwareKeys`)

Keys live in StrongBox where the phone has it, otherwise the TEE. They're
never exportable.
- **PIN binding:** every PIN becomes HMAC-SHA256 under a Keystore key before
  anything else sees it. Where that key is hardware-backed (the code doesn't
  check) and the phone's secure hardware has no key-extraction flaw, profile
  files copied off the phone can't be searched for the PIN without the phone,
  however short the PIN. This doesn't cover code running as the app or with
  root on the unlocked phone: it can try each guess through the key without
  limit, so a short PIN falls quickly there. The key only works while the
  phone is unlocked, and with the setting for a screen lock at each unlock it
  asks for the phone's own lock on every use. A Keystore refusal usually
  means the phone has no screen lock.
- **History erasure:** `wrap`, `unwrap` and `commit`, as described under
  "History on Android" above.
  - `unwrap` must always do exactly one Keystore decrypt, whether or not the
    key it needs is there.
  - Every fixed key an unlock may use must exist before a PIN is bound: none
    may be made on the unlock path, and `commit` must never delete one.
  - A Keystore delete that fails in `commit` is not retried by later saves.

### Build (the engine's Gradle project)

- **Kotlin:** AGP 9 compiles Kotlin itself, so there's no Kotlin plugin.
- **Dependencies:** androidx.webkit, for the origin-pinned message listener
  and the asset loader's origin; CameraX, androidx.lifecycle and ZXing's core
  for the scanner. Nothing from Play Services.
- **Version:** `versionName` and `versionCode` derive from `package.json`.
  `versionCode = (major*10000 + minor*100 + patch)*100 + candidate`, with 0
  for a build that has no candidate number. It must only grow, so minor,
  patch and the candidate number stay below 100.
- **Native libs:** `jniLibs.useLegacyPackaging`, because Node opens
  `libtoxaddon.so` by path (`process.dlopen`), which needs a real file.
- **No network during builds:** no lint-driven network fetches and no
  dependency info in the APK.
- **Dev-only binary:** the engine's `node_cli.cpp` is a plain `node` over `libnode.so`, for
  `device-test.sh`. It's built into `android/build/devtools/`, never into `jniLibs/`,
  so it's never packaged.

## Brand seam (`src/brand.js`)

Another app can ship this build under its own name by pinning this repo as
a submodule and supplying a brand. `TOX_PHOENICIAN_BRAND` and the other
exports of `src/brand.js`, the fake network (`src/tox/fake.js`) and
`isSourceFile` (`scripts/source-files.mjs`) are therefore a public API, as
core's exports are for this app: renaming one, or adding a brand field, is a
change such an app has to follow. The launcher, host, renderer and terminal
that read a brand are the engine's (its `docs/DESIGN.md`, "Host and brand",
"Renderer", "Terminal").

- **Brand object** (`TOX_PHOENICIAN_BRAND`): `id` (CLI and usage name),
  `productName` (window title), `root` (absolute; every `assets` path is
  relative to it), `origin` (`app://<name>`), `dataDirName` (under
  `$XDG_DATA_HOME`), `dataDirEnv` (desktop override variable), `assets` (URL
  path → file, the exact servable list: the engine's
  `rendererAssets('lib/phoenician-chat-engine/')`), `legalNotice`,
  `groupInvitePolicy`, and the engine's fields: `drivers`, `carrier`
  (`Tox`, the empty conversation's "carried over Tox"), `bridgeName`
  (`toxPhoenician`, the name of the renderer's global),
  `network`, `glyphs` (`𐤕𐤅𐤎`) and `words` (`Tox ID`, `Their Tox ID (76
  characters)`, `Friend requests`). It lives
  in `src/`, not `desktop/`, because the terminal package is built from
  `terminal/main.js`'s imports and must not pull in desktop code.
- **`drivers`** is one entry, `{ id: 'tox', create(options) }`, calling
  `createBrandToxDriver(options)`. The engine's launcher calls it twice, once
  per half: without proxy options for the Direct half, with them for the
  Tor half. The two instances share nothing, so the Direct half's Tox is
  never given the proxy and the Tor half's never runs without it
  (`test/brand.test.mjs`, `test/tox/native.test.mjs`). `createBrandToxDriver`
  parses the proxy flags first, so a bad `--proxy` is a usage error whether
  or not the addon is there. It refuses with `NATIVE_MISSING` when
  `build/tox.node` is not built, and builds the Tox driver with the proxy
  options on every Tox and `pickBootstrapNodes()`.
  Its second argument (`create`, `available`, `bootstrapNodes`, `useAddon`)
  is for tests. On Android the engine's runner passes `nativeLibDir`, and the
  driver calls `setAddonPath(<nativeLibDir>/libtoxaddon.so)`
  (`TOX_ADDON_LIBRARY`) before the addon check; elsewhere `nativeLibDir` is
  absent and the addon is `build/tox.node`.
- **`network`** is `toxNetwork(flags)`: `{ status: networkMode(flags),
  probe() }` over `src/tox/proxy.js` (IP literals only, TCP relays only
  through a proxy), which the overview's `network` and the "nothing answers
  at" warning read.
- **Separate profiles:** each brand has its own data dir and Android app ID,
  so two brands on one machine never open each other's profiles.
- **What is not a brand input:** the CSP, the window hardening, the MIME map
  (the engine's `desktop/assets.js`, and `MainActivity.serve` on Android,
  kept equal by the engine's `test/android/hardening.test.mjs`) and the
  Kotlin package (the engine's `chat.phoenician.engine`, which the JNI
  symbol names depend on). A brand can't weaken the hardening by passing a
  different value.
- **Android:** the Android shell and its Gradle properties
  (`brandApplicationId`, `brandResDir`, `brandAssetsModule`,
  `brandPackageJson`, `brandNativeLibs`) are the engine's (its
  `docs/DESIGN.md`, "Android shell"). This app is one brand of it
  ("The Android build" above); a brand that pins this repo for
  Tox builds from the engine's shell the same way, with `libtoxaddon.so`
  from `android/scripts/build-native.sh` in its `brandNativeLibs`.
- **Capabilities:** `chat:overview` returns the engine's
  `hostCapabilities(driver)`: here `presence`, `history`, `retention`,
  `addById`, `images` and `reactions` true, `invite`, `address` and `store`
  false (`test/brand.test.mjs`). It is a constant of the build, and must
  never depend on the profile or on which PIN was typed.

## Driver for the shared engine (`src/tox/driver.js`)

`createToxDriver({ createTox, bootstrapNodes })` wraps this app's Tox
interface in the engine's driver contract (its `docs/DESIGN.md`, "Driver
contract"). It is the only driver of this app's build: the brand's `drivers`
entry builds it.

- **No engine import in the driver.** `src/tox/`, `src/wire/` and `src/text/`
  import nothing from the engine but its core (`test/tox/driver.test.mjs`
  asserts it); only the brand (`src/brand.js`) and the entry points do.
  `test/tox/driver.test.mjs` runs the engine's conformance suite
  (`test/conformance/driver-conformance.mjs#runDriverConformance`) against the
  driver.
- **Identity.** `id` `tox`, `recordType` `encrypted-tox`, `recordBytes` 4096:
  the sealed `tox` field holds `{ savedata: base64, settings }`.
  `mintIdentity` makes a Tox, reads its savedata and kills it without
  starting it. `decodeIdentity` parses only, and returns `null` for anything
  without a base64 `savedata`. Neither may start a Tox or touch the disk or
  the network, and the work and the writes of an unlock must not depend on
  what `decodeIdentity` returned.
- **Refs and fields.** The ref is the friend's public key (64 upper-case hex);
  the pending handle is `toxRequestAddress`; `addById` returns the fields
  `toxPublicKey`, `toxRequestAddress`, `toxAddress`, `acceptRequest` only
  `toxPublicKey`, and a peer coming online carries `toxRequestAddress: null`:
  the contact fields 0.6.0 wrote. Friend numbers never leave the driver.
- **Shareable address.** `shareableAddress(contact)` is the contact's
  `toxAddress`, which a group proposal by contact id proposes, or `null`
  for a contact accepted from a request (it has none); the engine then
  refuses the proposal and asks for a typed address.
- **Order of start.** `start()` adds the listeners and bootstraps every node
  (one bad node does not stop the rest); `reconcile(peers)` re-adds the vault's
  friends (resending a request to `pending` when there is one, else
  `friendAddNorequest`) and only then calls `tox.start()`. Friends come
  before the first iteration, so no request from an existing
  friend and no peer event can arrive before `reconcile` resolves.
  `ready` is always empty: Tox reports each friend through `reachable`.
- **Pending requests** are the engine's (`MAX_PENDING_REQUESTS`,
  the group check): `acceptRequest` is `friendAddNorequest`, `declineRequest`
  touches nothing on the network. `createInvitation` and `connect` refuse
  (`invite: false`).
- **Sends.** `sendText` and `sendHandshake` refuse a ref that is not a friend
  or not connected, like the Tox interface; each handshake record goes in its
  own key packets (`src/wire/keyPacket.js`, split over two for v6 sizes),
  and only whole reassembled records become `handshake` events. `text.ack` does nothing: Tox has no stored item to
  delete. The `receiptId` is Tox's message id.
- **Relink after a pause.** When the binding reports
  `resumed` with a gap of `TOX_RELINK_AFTER_PAUSE_MS` (20 s) or more, the
  driver deletes and re-adds (`friendAddNorequest`) every friend toxcore
  still shows connected, drops the friend number's half-received key
  record (the re-added friend starts a fresh handshake), and emits
  `reachable: false` for each once it is re-added; toxcore's own `friendConnection` brings it back. Each step is
  guarded: a friend whose re-add throws is retried every
  `TOX_RELINK_RETRY_MS` (1 s) until it is back or the connection stops, and
  the binding swallows a `resumed` listener's throw so iteration never
  stops. The cause, reproduced with two
  native Toxes on 127.0.0.1 (`test/tox/native.test.mjs`, "a peer that wakes
  from a long pause"): while a process is frozen (Android Doze or a
  backgrounded app, a laptop asleep) its Tox does not iterate, so its peer
  times it out after toxcore's `FRIEND_CONNECTION_TIMEOUT` (32 s), and a
  message the peer sent in that window is accepted and lost (toxcore's
  receipt is net_crypto's ack, and `clear_receipts` drops the pending ones
  on the way down; the engine requeues at the `down`). On waking, the frozen
  side's toxcore reads the peer's last packets from its socket and keeps
  its crypto connection `ESTABLISHED`, so it still reports the peer
  connected and accepts sends that go nowhere. The peer's new handshake
  carries the same DHT key, and net_crypto refuses a handshake for an
  established connection with that key (`handle_new_connection_handshake`,
  `handle_packet_crypto_hs`), so the link stays down one way until the
  woken side's own 32 s timeout: 34 s in the test, the field report's
  "connected, sent, never delivered". Re-adding the friend kills the stale
  connection at once and the peer's waiting handshake is accepted: both
  directions deliver within a few seconds. Toxcore has no call to drop one
  friend's connection, hence delete and re-add; it touches only friends
  that were connected, which are confirmed, so no request is needed. 20 s
  is below the peer's 32 s timeout with room for a slow Tor link; after a
  shorter pause the peer's connection is still alive, so nothing is
  relinked. Not covered: a peer that vanishes while its process keeps
  running (its tor or network gone) still shows connected on the other
  side for about 30 s, as toxcore does; the engine's `RECEIPT_FALLBACK_MS`
  and its requeue at the `down` handle that window.
- **File ids.** toxcore numbers an incoming file `(sender's number + 1) << 16`
  and an outgoing one below `1 << 16`, so the two sides of one transfer see
  different numbers, while the contract's suite expects `fileSend`'s return
  and the receiver's `fileOffer.file` to be equal. The driver names a file
  `<sender's public key>:<sender's number>` on both sides and maps it back
  in `fileControl`. The fake network numbers incoming files the toxcore way
  so the tests cover this mapping.
- **Streamed files.** `fileStream` is `{ maxFileBytes: 16 GiB }`
  (`src/tox/limits.js`, equal to the largest of core's `CONTAINER_SIZES`, a
  test keeps them equal). `fileSendStream(ref, { id, size, read })` checks
  the id (32 bytes), the size and `read` and refuses a friend that is not
  connected; `fileOffer` carries `id` (a `Uint8Array` or `null`), and
  `fileControl(ref, file, 'resume', { position })` seeks first (see "Streamed
  files" under the addon). The engine's conformance suite runs the
  streamed check against the fake and the addon.
- **Capabilities.** `presence` true, `storeAndForward` false, `maxTextBytes`
  1372 (toxcore's `TOX_MAX_MESSAGE_LENGTH`; "Wire text"), `reassemblyTimeoutMs` 120000, `media` `file`,
  `groupIntroduction` `address`, `handshake` `records`, `reactions` true,
  `fileStream` `{ maxFileBytes }`,
  `addById` true, `invite` and `address` false; `test/tox/driver.test.mjs`
  pins them.
- **Snapshot.** `snapshot()` is the savedata (identity and network hints only,
  `src/tox/savedata.js`) with the settings it was opened with.

The conformance suite runs on the fake network and, where `build/tox.node`
is built, on two native Toxes bootstrapped to each other on 127.0.0.1 (the
same skip as `test/tox/native.test.mjs`).

### Golden wire transcripts and the fixture slot

The recordings here were made by release 0.6.0, which spoke message format
v4. The formats do not interoperate, by design, so the tests pin the refusal:

- `test/engine-build/wire-replay.test.mjs`: a recorded handshake is refused
  with `OLDER_APP` and no key change, and a recorded message, reaction, image
  announcement or group invitation produces no event and only `OLDER_APP`,
  `UNDECRYPTABLE` or `UNSEALED_MESSAGE` warnings, never an internal error.
  The replay gives the receiver the recorded Tox identity and contacts
  (upgraded with core's `upgradeLegacyContact`, as every unlock does, and
  with an empty replay cache) and plays the sender as a bare fake Tox with
  the sender's recorded public key, at the recording's time. The recorded
  text is Phoenician glyphs, not base64 ("Wire text"), so it warns
  `UNSEALED_MESSAGE` before any decryption is tried.
- `test/tox/wire-fixtures.test.mjs`: core refuses the recorded key packets
  with `OLDER_VERSION` and the recorded message does not open.
- `test/engine-build/fixture-slot.test.mjs`: the 0.6.0 slot still opens with
  its Tox identity, contact and group, drops the v4 history and leaves the
  contact to exchange keys again.

There are no transcripts of the current format: that needs a recorder for the
engine build, which doesn't exist yet.

`test/fixtures/wire/*.json` record what crossed the fake network when 0.6.0
ran a handshake, a chunked message, a reaction, an image and a group
invitation with a group message. Each holds the steps in order (`message`
text, `lossless` packets and the image file's bytes as base64, the file
offer's name), the users' Tox IDs and their contact records at the end, so a
test can replay a message into the receiver's contact. The keys are throwaway
test keys. `node test/fixtures/wire/record.mjs --source <checkout>` records
them again from a checkout of `v0.6.0`, since the recorder drives that
release's own `src/engine/`; the content changes on every run, because keys
and nonces are random.

`test/fixtures/slots/v0.6.0/` is a data dir written by tag `v0.6.0`:
`node test/fixtures/slots/make-slot.mjs --tag v0.6.0` checks the tag out
into a temporary `git worktree` (joined to this checkout's
`lib/phoenician-chat-engine/lib/phoenician-core`, which must first be checked
out at the tag's own core commit; the script refuses otherwise), makes a
profile with the fixed PINs in `manifest.json`, a contact with a complete
handshake and retention `forever`, three history entries and a group, and
copies the data dir. It was made on the fake network, so its savedata is the
fake's.

## Wire formats and text (`src/wire/`, `src/tox/`, `src/text/`)

### Wire text

The engine's `docs/DESIGN.md`, "Wire text", has the format; this is Tox's
side of it.

Every sealed message crosses Tox as unpadded base64 of core's wire
(`COMPACT64`), which the engine cuts with core's `splitTextRun` at the
driver's `maxTextBytes` and joins with `createTextJoiner`, `=` marking a
piece that continues or is continued. A Tox text message is at most 1372
UTF-8 bytes (`TOX_MAX_MESSAGE_LENGTH`), so `maxTextBytes` is 1372 and the
largest wire (4,635 bytes, 6,180 characters) crosses in five texts. The
engine owns the codec, the joiner, the duplicate check and the warnings;
the driver only delivers the text unchanged.

- **The byte check is in the driver.** `sendText` refuses a text over 1372
  UTF-8 bytes before it reaches the addon, so the fake network, the addon
  and the engine's conformance check ("refuses one more") agree without
  depending on toxcore's own `TOX_ERR_FRIEND_SEND_MESSAGE_TOO_LONG`.
  `test/tox/native.test.mjs` sends a 1372-byte base64 text over a local
  network and checks it arrives byte-equal, and that 1373 bytes are refused.
- **No older text.** Releases up to 0.6.0 sent messages as Phoenician glyphs
  (four UTF-8 bytes a glyph, 343 glyphs a message). Base64 is more compact,
  and the two builds can't read each other's messages.
- **Timeout:** an unfinished message is dropped after the driver's
  `reassemblyTimeoutMs` (2 minutes).

### Key packet (`src/wire/keyPacket.js`)

```
first:        [id 0xAC][record bytes 0..1371]          at most 1,373 bytes
continuation: [id 0xAD][index 1..][next 1,371 bytes]   at most 1,373 bytes

offer record:      1,668 bytes, a full first packet and one continuation
ciphertext record: 1,627 bytes, a full first packet and one continuation
```

- **Packet ids:** Tox requires a lossless custom packet's first byte to be 69
  or 160-191. 0xAC (172) and 0xAD (173) are ours.
- **Record:** phoenician-core's binary offer or ciphertext record (its
  `docs/v6-handshake.md`), unchanged. One custom packet holds at most 1,373
  bytes, so each record starts in its own packet; the two never fit
  together. `keyPacket.js` only cuts and joins; core's
  `decodeHandshakePayload`/`applyHandshakePayload` do all the parsing and
  checks (curve point, ML-KEM key, `to`, `check`, own key).
- **Split, size-generic.** A record under 1,372 bytes is one `0xAC` packet.
  A longer one fills the first packet and goes on in `0xAD` continuations
  numbered from 1, each with up to 1,371 bytes; the first continuation
  shorter than that ends the record (an empty one when the record ends on a
  packet boundary). The driver needs no record lengths, so a new message
  format with other sizes needs no driver change. A record is at most 4,096
  bytes.
- **An older peer** that knows only `0xAC` drops `0xAD` silently. The first
  fragment starts with the record's version byte, which core checks before
  the length, so such a peer reads `NEWER_VERSION` from it and shows the
  newer-version warning.
- **Reassembly.** At most one record pends per friend, so at most one per
  record type; `pendingType` names its type byte. A new first packet drops whatever was pending; a
  continuation that is out of sequence, arrives over 30 seconds after the
  first packet, or would pass 4,096 bytes drops it too; a continuation with
  nothing pending is ignored. The driver drops the pending record when the
  friend connects or disconnects and when it is removed. Continuations
  carry no record tag: a lossless packet is delivered in order within one
  Tox connection and never across a reconnect, so dropping on a new first
  packet and on every connection change is what keeps fragments of two
  records from joining. The fake drops a lossless packet still in flight
  when the pair disconnects, as Tox does.
- **When to send:** the engine decides. While a key is owed (the handshake is
  unfinished, or the peer has not confirmed it) it sends when the contact
  becomes reachable: the ciphertext if it has encapsulated to their key, then
  the offer, each as its own record. It also answers an offer that has the
  reply-wanted flag, which an offer carries until its sender holds our
  ciphertext, and a confirmation it derived the keys on. A finished handshake
  sends nothing at a reconnect, so both sides stop.
- **Trust:** Tox already encrypts and authenticates the packet between the
  two Tox identities. Even so, the Phoenician offer it carries is trusted on
  first use only. A different offer later is stored as `pendingTheirOffer`
  (the record, base64), and is never applied without the user accepting it.
  `acceptKeyChange` takes the id of the change that was shown and refuses if
  the stored offer is another one by then. The question shows no safety
  number; after the accept the new number is shown as the one to compare,
  and the contact stays unverified until it is compared.
- **While a change waits,** the engine sends the contact nothing. A
  ciphertext would be sealed to the other side's old key, which they no
  longer have, and would only produce a warning there. Their side stays
  unfinished until the change is accepted; then the engine sends a fresh
  ciphertext to the new key.

### Savedata (`src/tox/savedata.js`)

- **What toxcore stores:** `tox_get_savedata` holds the identity, the friend
  list (a fixed ~2.2 KB per friend) and a DHT node cache of up to thousands
  of nodes.
- **Why it's trimmed:** the identity record has a fixed size (4096 bytes),
  so what goes in it needs a small bound that doesn't depend on the number
  of friends.
- **What's kept:** this app keeps only these sections, so the result has a
  small fixed bound (`MAX_KEPT_SAVEDATA_BYTES`):
  - `NOSPAMKEYS`: nospam (4) + public key (32) + secret key (32).
  - `TCP_RELAY` and `PATH_NODE`: up to 8 packed nodes of at most
    1 + 16 + 2 + 32 bytes.
- **What's rebuilt:** friends are re-added from the contacts vault, and the
  DHT cache is rebuilt from bootstrap nodes.

The format (toxcore `state.c`, little-endian) is `u32 0, u32
STATE_COOKIE_GLOBAL`, then sections of `u32 length, u16 type, u16
STATE_COOKIE_TYPE, data[length]`, ending with `END`. Parsing throws on
anything malformed, and on a kept section bigger than toxcore ever writes.

### Tox IDs (`src/tox/address.js`)

```
address = public key (32) | nospam (4) | checksum (2)   -> 76 hex digits
```

- **Checksum:** toxcore's own: the XOR of the first 36 bytes into two bytes,
  alternating.
- **Normalising:** hex is upper case, as in toxcore. `parseToxAddress`
  accepts surrounding whitespace, inner spaces and a `tox:` prefix, as an ID
  may arrive from copy-paste.

### Proxies (`src/tox/proxy.js`)

- **The Tor half's driver set:** the proxy options belong to the Tor half
  (the engine's `docs/DESIGN.md`, "Halves"). The launcher builds two
  driver sets, the Direct one with `network: {}` and the Tor one with the
  proxy flags, and each half has its own Tox identity in the profile (`tox`
  and `tor:tox`). On the terminal and desktop `--tor` chooses the Tor half
  and `--proxy IP:PORT` names its proxy address; on Android the PIN
  screen's half selector chooses it (`half_tor_hint` is this brand's
  words). Which identities an unlock makes and which records it writes,
  their number and their sizes must not depend on which PIN was typed
  (`test/engine-build/fixture-slot.test.mjs` checks the writes with both
  halves open).
- **TCP only:** through a proxy, Tox uses TCP relays only. UDP and hole
  punching are off, because they would bypass the proxy.
- **Fail closed:** a `--proxy` that is given but empty, blank or valueless is
  an error, never direct mode, so an unset shell variable can't silently
  expose the IP. `--tor` with `--proxy` is also an error instead of one
  silently winning. `networkMode` and `proxyOptions` must share the same
  check, or the app could show one network mode and use another.
- **IP literals only:** `--proxy` takes an IPv4 address or a bracketed IPv6
  one. `localhost` is mapped to `127.0.0.1`. Any other name is an error at
  startup. Toxcore runs with DNS off (see "Native addon"), so it couldn't use
  a name anyway. Resolving one in JS instead would put a lookup outside the
  proxy at every start, and `probeProxy`'s connect would repeat it every few
  seconds. `networkMode` runs the same check, so the desktop and Android
  overviews never show a proxy the app would refuse.
- **The probe:** `probeProxy` only opens a TCP connection and sends nothing.
  It resolves `true` for a direct connection.

### Bootstrap nodes (`src/tox/nodes.js`)

- **Load spreading:** `pickBootstrapNodes()` returns a random few, so load
  spreads across nodes and no single operator sees every start.
- **IPv6:** a node with IPv6 adds a second, UDP-only entry for that address.
- **Generation:** `scripts/update-nodes.mjs` writes the file and
  holds the selection rules.

### Display sanitising (core `js/lib/text.js`, through the engine)

The engine's host and terminal use phoenician-core's `js/lib/text.js`, so
every Phoenician app sanitises peer text the same way and a core fix reaches
this app with the engine bump.

- **`safeText`:** turns U+2028 and U+2029 (line and paragraph separators)
  into newlines, so they can't start a line without the continuation indent.
  It replaces these with U+FFFD:
  - The ASCII control characters except tab and newline, plus DEL.
  - The 8-bit control characters (U+0080 to U+009F), including CSI 0x9B. A
    terminal would act on all of these: cursor moves, screen clears, title
    changes.
  - The Unicode bidi embedding, override and isolate controls and marks,
    which can make text read differently from what it is.
  - Zero-width space, word joiner, BOM and the other invisible format
    characters, which hide characters inside text. The zero-width joiner and
    non-joiner stay, because emoji and some scripts need them.
- **`safeLine`:** also turns newlines and tabs into spaces, for one-line text
  such as names.

### Safety numbers

phoenician-core's (`js/core/safety.js`, label `phoenician/safety/v3`), so
this app's numbers match the other apps'. A safety number is a short
fingerprint of a contact's two Phoenician offers (each P-384 key and the
hash of its ML-KEM-1024 key). It's the same on both sides, for comparing out
of band: in person, or by phone. If the numbers match, nobody swapped a key
during the handshake, including whoever controls the Tox connection. It
shows as 60 decimal digits in groups of five and 44 glyphs in groups of
three, both renderings of the same 192 bits of the digest (phoenician-core
`REFINEMENTS.md` §38).

## Native builds (`native/CMakeLists.txt`, `android/scripts/`)

### Linux

- **One addon for both runtimes:** `build/tox.node` is plain C over N-API,
  with toxcore and libsodium linked in statically. N-API is ABI-stable, so the
  one file works in Node and in Electron's main process, with no shared Tox
  library installed.
- **Linking:** the static `libsodium.a` comes before toxcore's own shared
  sodium dependency, so the static copy is the one used. `--exclude-libs`
  keeps toxcore and sodium symbols private to the addon.
- **Node headers:** the `node` on `PATH` comes first (setup-node in CI, or
  nvm's `<prefix>/include/node`), then the distro's.
- **Scope:** only toxcore's core library is built, with no AV, daemons, tests
  or tools. The pin is v0.2.25. `test/tox/native.test.mjs` checks the
  compiled version, so moving the submodule forces a re-check of the limits
  it asserts.
- **Submodule sources:** `lib/c-toxcore` is fetched from the maintainers'
  git mirror, which holds upstream's tag at the pinned commit, so a build
  doesn't depend on the upstream host staying up and unchanged. toxcore's
  own `.gitmodules` still names upstream for its nested `third_party/cmp`;
  rather than patch toxcore, each build machine carries a git
  `url.<mirror>.insteadOf = https://github.com/TokTok/cmp` rule that sends
  it to the matching mirror. Without the rule git falls back to upstream
  silently, so `test/android/deps-mirror.test.mjs` resolves the URL with
  `git ls-remote --get-url` and fails, rather than skips, on a machine that
  lacks it. A checkout from before the move needs
  `git submodule sync --recursive` once. A build from the source archive
  needs neither: the archive carries toxcore's files.

### Android

The toolchain and libnode scripts below are the engine's
(`lib/phoenician-chat-engine/android/scripts/`); this app keeps the addon
build in `build-native.sh` and wrappers ("The Android build").

- **Inputs:** `toolchain.sh` pins every third-party input by version and
  SHA-256. Node's source, libsodium and libnode come from the deps-mirror
  (`scripts/deps.sh` in the engine, its `docs/DESIGN.md`, "Pinned inputs
  from the deps-mirror"); only the NDK still comes from its upstream.
  Downloads are cached outside the repo, because compiling on a
  Windows drive from WSL is slow.
- **minSdk 28 (Android 9):** Node needs API 24+, and 28 keeps the app on
  reasonably patched devices.
- **Unzipping the NDK:** this uses Python's `zipfile`, because WSL images
  often lack `unzip`. The script restores the executable bits and symlinks
  `zipfile` drops.
- **libnode:** `build-node.sh` builds Node as a shared library from pinned
  source, because nodejs-mobile is stuck on Node 18. It's what
  `android-configure` does, plus `--shared` and a smaller feature set:
  - No npm and no inspector.
  - No ICU: nothing formats or collates locale text, and `localeCompare` on
    ASCII slot ids behaves the same without it. A Unicode property escape
    (`\p{...}`) is a syntax error there, so a file using one fails to load at
    all. The device suite runs every test file in this Node, so the tests are
    held to the same rule as the app's Node code
    (`test/android/hardening.test.mjs`): write a script as a code-point
    range, as in `[\u{10900}-\u{1091F}]`.
  - OpenSSL stays, because Web Crypto needs it.
- **libnode workarounds:**
  - *Trap handler:* WebAssembly's trap handler is disabled on Android by
    replacing V8's whole platform `#if` chain. Node's own
    `android-patches/trap-handler.h.patch` doesn't apply to V8's source in
    Node 24. Without the replacement, an arm64 build on an x64 host would
    pick V8's simulator branch. The script fails if V8's chain has changed
    shape.
  - *Host tools:* V8's host tools (torque, mksnapshot, …) must not be built
    with the Android clang, because bionic has no `backtrace()` below API 33.
  - *zlib:* zlib's `cpu_features.c` calls `android_getCpuFeatures()`. Node
    puts the header on the include path but never builds the source, so the
    script compiles NDK cpufeatures once and links it into target binaries
    only (`LDFLAGS`, not `LDFLAGS_host`).
- **Native libraries:** the APK carries three libraries per ABI (plus
  `libc++_shared.so` and CameraX's own):
  - `libnode.so` and `libphoenicianbridge.so`, the bridge, in the engine's
    `jniLibs/<abi>/` (its `build-bridge.sh`).
  - `libtoxaddon.so`: the same addon as `build/tox.node`, in
    `android/build/native-libs/<abi>/` (`brandNativeLibs`). Android only
    packages `lib*.so`, hence the name. Its subdirectories set the APK's
    ABIs: arm64-v8a and x86_64.
- **Linking the addon:**
  - pthreads are in bionic's libc.
  - The `napi_*` symbols must come from a `DT_NEEDED` `libnode.so`. The app
    loads libnode `RTLD_LOCAL`, so Android's linker wouldn't resolve them
    globally.
  - It uses 16 KB pages, for Android 15+.
  - Android builds go to their own directory, so they never replace the
    Linux `build/tox.node`.
- **C++ runtime:** there's one per process. `libnode.so` already needs
  `libc++_shared.so`, and a static copy in `node_cli` would be exported from
  the executable and interpose on libnode's (`std::bad_cast` at startup).
- **Device testing:** `device-test.sh` runs the repo's own suite in the
  embedded Node over adb. It pushes the tracked and untracked files, and
  the engine's and core's tracked files, and the libraries in
  `android/build/devtools/<abi>/lib/`; toxcore isn't needed, because the
  addon is prebuilt.
  `ci-device-check.sh` also installs the APK and checks it's still running
  after 15 s with no fatal exception.
