# SimpleX driver and app: design

How Phoenician messages travel over SimpleX, and why it works this way.
This repo holds the SimpleX driver for the shared chat engine: the native
addon over SimpleX Chat's own library, the binding that turns it into a
small JavaScript interface, the proxy handling, the notifier client and an
in-memory stand-in for tests. It also holds a small app built from them,
SimpleX Phoenician, for Linux and Android.

Everything above the driver belongs to the engine under
`lib/phoenician-chat-engine/`: contacts, encryption, message pieces, kept
history, groups, images, the desktop app, the terminal client and the
Android shell. Its own `docs/DESIGN.md` describes them and is called "the
engine's design doc" below. The message format, the vault and the PIN model
are Phoenician core's, which the engine carries at
`lib/phoenician-chat-engine/lib/phoenician-core/`.

## What it is

A chat driver, for Linux and Android, in which every message is a sealed
Phoenician message carried by SimpleX. SimpleX supplies asynchronous
delivery through relays, a post-quantum double ratchet and no user
identifiers. Phoenician supplies the message format, the encrypted contacts
vault, the PINs and independence from any one transport.

Sealed messages ride *inside* SimpleX's own end-to-end encryption as
ordinary text messages, as they do inside Tox's. SimpleX is treated as an
untrusted carrier.

## Decisions

### The library and the addon

The driver is a thin N-API addon over `libsimplex`'s C API
(`chat_migrate_init`, `chat_send_cmd_retry`, `chat_recv_msg_wait`,
`chat_close_store`), the same calls the official Kotlin and Swift apps
make. Linux and Android share one code path. SimpleX Chat's command-line
app also has a WebSocket mode, which served for the first measurements and
is not used here, because it opens an unauthenticated socket on localhost.
The `simplex-chat` npm package is not used either: it is a runtime
dependency, it downloads a binary on first use, and it was a beta.

`libsimplex.so` and the 166 GHC libraries it needs are **extracted from
upstream's desktop release** (`scripts/fetch-libsimplex.sh`: the tag
and the SHA-256 of `simplex-desktop-ubuntu-22_04-x86_64.deb` pinned in
`scripts/libsimplex-pin.sh`; nothing in the archive is run). The file comes
from the project's dependency mirror ("Pinned files from the deps-mirror"
below). They are not built from source here, which would take
upstream's Nix flake, so the trust in the bundle rests on upstream's
release.

The addon **`dlopen`s the library with `RTLD_DEEPBIND`** instead of linking
it. The libraries embed SQLCipher, and any host that has a global
`sqlite3_*` (Ubuntu's `node` links the system `libsqlite3`) would otherwise
replace SQLCipher's functions. Without the flag, opening the database
crashed in Node; worse, it could have run an unencrypted SQLite underneath.
`test/simplex/native.test.mjs` checks the file header.

One consequence: inside `libsimplex`, `malloc` is libc's, while Electron's
main process replaces `malloc` and `free` with PartitionAlloc. The addon
therefore frees every string `libsimplex` returns with the `free` found in
`libsimplex`'s own scope; the host's `free` crashes Electron (SIGTRAP).
`scripts/smoke-electron.mjs`, run by `scripts/check-linux-packages.sh`,
loads the packaged addon in Electron.

**No `/sql` command in Electron.** PartitionAlloc also reserves the lowest
4 GB of the address space. A `/sql` query hands SQLite a Haskell callback,
for which GHC's runtime needs memory in that range; it finds none, searches
for seconds and then aborts the whole process (`alloc_adjustor_chunk: failed
to allocate`). Plain Node and Android are not affected, so only a test in
Electron shows it: `scripts/smoke-electron.mjs` calls `hasConnections()` for
this reason. `receiveQueues()` still uses `/sql` and must not be called in
Electron.

### Key handshake as text

SimpleX has no custom packet type, but one text message holds a key text
where a Tox packet can't. So the handshake is core's own JSON handshake
text, unchanged, the same text a person could paste. It is an offer and a
ciphertext, each its own SimpleX message of about 2,300 characters (one
merged text would be about 4,500). The driver recognises them by shape
("Handshake text" below); core validates and applies them, and the engine
decides the order, the warnings and what waits for the user to accept
("Contacts, requests and handshakes" and "Key changes" in the engine's
design doc).

### Message size and pieces

The engine sends each sealed message as unpadded base64 and cuts it at the
driver's `maxTextBytes`, 12,000 UTF-8 bytes per SimpleX message ("Wire text"
in the engine's design doc). A message of the largest size (4,635 wire
bytes, 6,180 characters) fits in one.

The cap was measured ("Size" below). It stays below the largest text that
arrived, and below the 13,380-byte limit SimpleX documents for a compressed
message on a post-quantum connection, which leaves room for its JSON
envelope. It does not count on compression, because base64 text barely
compresses. The checks inside the binding (`NATIVE_MAX_TEXT_BYTES`) and the
fake (`FAKE_MAX_TEXT_BYTES`) stay at 15,000 bytes as an outer bound.

The binding sends text inside a JSON argument (`/_send … json`), so no text
is ever read as a SimpleX command. `test/simplex/live.test.mjs` checks over
the preset relays that a run starting with "/", a run of only "/" and "+", a
text that looks like `/_send @1 text hi` and a 12,000-byte run arrive
byte-equal with nothing extra.

An unfinished message is dropped after 10 minutes (`reassemblyTimeoutMs`),
not after Tox's 2. Relays store and forward, so pieces can arrive minutes
apart after a long offline stretch, and the timeout only bounds memory.

### The SimpleX database is the transport identity

SimpleX keeps its queues, ratchets and contacts in a pair of
SQLCipher-encrypted files, `_chat.db` and `_agent.db` ("Database files"
below). The 32-byte database key is random. It is held only in a sealed
Phoenician record and is never derived from a PIN or stored with one.

A PIN change must reseal that record under the new vault key in the same
write, with the same database key inside. A vault key that rotates without
it leaves a record that no longer opens, and the database is then lost with
its key. The engine's session does this in `changeCredentials`, and queues
settings saves and PIN changes together, so a save that races a change is
sealed under the key that is current when it runs.

### Rules for the unlock

The engine's session opens a profile with the normal PIN or with the Wipe
PIN (the duress PIN, in the code). These rules hold for any change in this
repo:

- Nothing here may learn or work out which PIN was typed, and nothing may
  record, log or report it. The driver is told what to open, never why.
- The unlock's work, time, key generations, files and writes must not
  depend on which PIN was typed. `mintIdentity` and `decodeIdentity` run in
  the unlock, so they must stay free of disk writes, deletions, network
  traffic and work that depends on the outcome.
- The records an unlock writes for this driver, in the Direct half and the
  Tor half, must have the same fields, sizes and number of writes whichever
  PIN was typed. After a change to these records, run
  `test/engine-build/fixture-slot.test.mjs`.
- The driver may open, make or delete database files only in `start()` and
  `deleteData`, never in `mintIdentity` or `decodeIdentity`.
- What the driver tells the host about itself (its capabilities, words and
  errors) must not depend on which PIN was typed.
- Notifier registration must never depend on which PIN was typed.
- A received image must never add a write to the unlock.

### SimpleX keeps no messages

Every chat item is deleted from the SimpleX database as soon as the engine
has handled it: a received one after decoding, a sent one on its receipt,
and what is left over at start ("Chat items" below). The outbox for
messages that cannot go yet is in memory only. The one kept copy of a
message is the engine's own, sealed, for as long as the person chose for
that contact ("Kept history" in the engine's design doc).

### Contacts

A Phoenician contact gains `simplexContactId` and `simplexConnId`. The vault
is the authority: a ready SimpleX contact that the vault does not know is
deleted at start.

### One display name for everyone

SimpleX requires a display name and shows it to contacts. Every profile uses
the same constant, `SIMPLEX_DISPLAY_NAME` (three Phoenician letters, which
SimpleX accepts), so it identifies nobody. It must stay a constant: the link
data on the relay carries the creator's profile, so a person's own name
there would be published to anyone holding the link.

### Invitations, the address and requests

Both of SimpleX's ways to connect are supported. A one-time invitation
(`createInvitation`) makes a contact that completes when the link is used. A
long-term address yields contact requests to accept or decline, like Tox
friend requests.

**Pending requests are capped.** Anyone with the address can connect to it
as often as they like, and each connection is a new request id. Requests are
kept in memory only, but without a limit a flood would grow them, and the
lists the front ends show, without bound. The engine keeps at most
`MAX_PENDING_REQUESTS` (100) and drops the oldest when a new one arrives.

The trade-off: during a flood a real, older request can be pushed out before
the user sees it. Accepting or declining the ones still listed is
unaffected. Unlike toxcore, SimpleX does not repeat a request, so a dropped
one does not come back: the sender has to connect again, or the two use a
one-time invitation, which never goes through the request list. A dropped
request is only forgotten by the engine, not rejected in SimpleX, so a flood
costs no extra SimpleX commands. In the terminal, the numbers `/accept <#>`
takes shift when the oldest is dropped, and requests carry no identity, so
during a flood confirm with the sender out of band before accepting.

### Servers and their conditions of use

The driver uses the relays SimpleX Chat ships as presets. They are run by
SimpleX Chat Ltd and InFlux Technologies Limited (Flux), under SimpleX's
conditions of use
(https://github.com/simplex-chat/simplex-chat/blob/stable/PRIVACY.md).
Wherever a profile turns SimpleX on, the app shows one line that names both
operators and says that their conditions of use apply, with that address.
The words and the address are the engine's (`src/text/networkTerms.js`
there), keyed by this driver's id, so every app that runs the driver shows
them. Custom servers are not wired.

### Direct and Tor halves

Every profile has a Direct half and a Tor half, each with its own SimpleX
identity (the records `simplex` and `tor:simplex`) and its own database. The
network is a property of the half, not of the device or the profile. Sharing
one database would put the Tor half's contacts and queues where the Direct
half connects without a proxy.

The launcher builds two driver sets, and only the Tor set gets the proxy
options. On the terminal and the desktop `--tor` chooses the Tor half and
`--proxy IP:PORT` names where Tor listens; on Android the PIN screen's half
selector does it. `half_tor_hint` is this app's own text for it.

It fails closed: a bad flag stops the app, and SimpleX is never started in
the Tor half unless it has taken the proxy ("Network (Tor and SOCKS)"
below). Private routing is always on, in both halves ("Private routing"
below).

### Groups

A group is a client-side record, and each group message is one ordinary
sealed message per member over the 1:1 connections ("Groups" in the engine's
design doc). SimpleX's own groups are not used, because they do not seal
text per sender under our keys. What SimpleX changes:

- **Introductions by one-time links.** SimpleX has no public key to
  recognise a stranger by, and the long-term address would let anyone
  holding it send requests, so it is never shared through a group. When a
  newcomer accepts, the engine makes one invitation for each member already
  in the group, keeps a contact for each with that invitation's connection
  id, and sends the links with the accept, relayed by the owner to the named
  member only. An existing member connects only to a link the owner relayed.
  Which member a connection belongs to comes from the link it used, never
  from anything the peer says. Both contacts are in the vault before the
  connection completes, so it survives a restart, although a SimpleX contact
  the vault does not know is still deleted at start.
- **Known gap.** A one-time link is a bearer token: whoever uses it first is
  taken to be the member it was made for. The links travel only inside
  sealed messages via the owner, so this adds nothing beyond trusting the
  owner for the member list.
- **Offline members** get group messages later, because the relays store and
  forward.
- **A proposal carries a pasted link** instead of a contact, because a
  SimpleX contact has no address to share.
- Group frames are chat items too, and are deleted once handled.

### License

`libsimplex` is AGPL-3.0, so this repo is AGPL-3.0-only. The engine and core
are the same project's GPL-3.0-or-later code, conveyed here as part of an
AGPL-3.0 work; `COPYRIGHT` and `THIRD-PARTY-NOTICES.md` name them. Two source
archives go with the packages: this repo's, with the engine and core files
they ship (the allowlist in `scripts/source-files.mjs`), and SimpleX Chat's
with its pinned git dependencies (`scripts/package-upstream-source.sh`).

### Pinned files from the deps-mirror

Every third-party file the build downloads, except the Android NDK, comes
from the project's
dependency mirror (the deps-mirror), through the engine's
`scripts/deps.sh`: `deps_fetch <dep> <version> <file> <sha256>` returns the
file from a cache keyed by its SHA-256
(`${PHOENICIAN_DEPS_CACHE:-~/.cache/phoenician-deps}`), or downloads it from
the mirror's release `<dep>-<version>` and checks it first. The upstream
release stays the origin: the mirror holds the same bytes, pinned by the
same SHA-256.

- `scripts/libsimplex-pin.sh` holds the one SimpleX Chat pin: `SIMPLEX_TAG`,
  `SIMPLEX_COMMIT` (the commit the tag points to), and the names and
  SHA-256s of the desktop `.deb` (`LIBSIMPLEX_DEB`) and the Android APK
  (`LIBSIMPLEX_APK`). `scripts/fetch-libsimplex.sh`,
  `android/scripts/fetch-libsimplex.sh` and
  `scripts/package-upstream-source.sh` source it. Both binaries are the
  mirror's release `simplex-chat-<tag>`.
- `scripts/upstream-sources.txt` lists the sources of the SimpleX Chat
  archive, one `<dep> <url> <commit> <sha256>` per line: simplex-chat
  first, then every git dependency its `cabal.project` pins. Each is the
  mirror's release `src-<dep>-<commit>`, whose `<dep>-<commit>.tar` is
  `git archive --format=tar <commit>` of the full tree, and the SHA-256 is
  that tar's. `<dep>` is `<owner>-<repo>` from the URL in lower case; the
  archive keeps the URL's spelling for its `deps/<owner>-<repo>` folders and
  `deps/SOURCES`, as it always has.
- `scripts/package-upstream-source.sh` makes no git fetch. It extracts the
  simplex-chat tar without `NOT_IN_LIBSIMPLEX`, refuses to go on unless the
  `(url, commit)` pairs of the extracted `cabal.project` are exactly the
  file's other lines, extracts each dependency under `deps/`, and writes
  `deps/SOURCES` in the file's order. Its fixed mtime is the simplex-chat
  tar's (`deps_tar_mtime`), which is the commit time, so the archive is the
  same bytes as the one the git-fetch version made at the same pins.
- `android/scripts/libnode.sh` runs the engine's, which takes the prebuilt
  libnode from the mirror's release `libnode-<key>`.

**Bumping SimpleX Chat** (the mirror tool is `node scripts/deps-mirror.mjs`
in the project's workspace):

1. `deps-mirror.mjs bump simplex-chat <tag>` mirrors the `.deb` and the
   APK and rewrites `SIMPLEX_TAG` and the two SHA-256s in
   `scripts/libsimplex-pin.sh`. Set `SIMPLEX_COMMIT` to the commit the tag
   points to.
2. `deps-mirror.mjs add-source simplex-chat
   https://github.com/simplex-chat/simplex-chat.git <commit>` mirrors the
   source and prints its line; it replaces the first line of
   `scripts/upstream-sources.txt`.
3. Run `scripts/package-upstream-source.sh`. While the dependency lines are
   the old ones it stops and prints the pairs that differ: the `<` lines are
   the new `cabal.project`'s, which the archive's `deps/SOURCES` will list.
   For each, `deps-mirror.mjs add-source <owner>-<repo> <url> <commit>`,
   with the lower-case dep name, mirrors it and prints the line with its
   SHA-256. These lines replace the old dependency lines, in the order
   `LC_ALL=C sort` gives the `<url> <commit>` pairs.
4. Run the script again, then the checks under "Upgrading SimpleX Chat" in
   the developer guide.

## Module map

- `src/simplex/fake.js`: the in-memory network the tests run on. It has the
  same interface as the binding ("The SimpleX interface").
- `src/simplex/binding.js` and `native/addon.c`: the real transport over
  `libsimplex` ("The binding").
- `src/simplex/proxy.js`: the `--tor` and `--proxy` flags (`proxyOptions`,
  `networkMode`), `checkNetwork` (the `network` option of `createSimplex`)
  and `probeProxy`, a TCP connect to the SOCKS port that sends nothing, for
  the "nothing answers" note.
- `src/simplex/driver.js`: this transport in the engine's driver contract
  ("The driver"). It is the only way the app reaches SimpleX.
- `src/simplex/notifier.js`: the client that notices a message while the app
  is locked ("The notifier client").
- `src/wire/keyText.js`: the size limit and type of a key text.
- `src/text/legal.js`: the AGPL notice the front ends show.
- `src/brand.js`: `SIMPLEX_PHOENICIAN_BRAND`, this app's names, driver,
  network and words ("The brand").
- `terminal/main.js` and `desktop/main.js`: the entry points. They call the
  engine's `runTerminal({ brand, argv })` and `launchDesktop(brand)` with
  this brand; `desktop/main.js` refuses `ELECTRON_RUN_AS_NODE` first.
  `desktop/icon.png` is the AppImage icon.
- `android/`: this app's inputs to the engine's Android shell and the thin
  wrappers that build it ("Android").
- `scripts/`: `fetch-libsimplex.sh`, `libsimplex-pin.sh` and
  `upstream-sources.txt` (the pins), the four packaging scripts,
  `check-linux-packages.sh` with `smoke-package.mjs` and
  `smoke-electron.mjs`; `package-files.mjs` and `source-files.mjs` hold the
  file lists.
- `test/`: `helpers.mjs`, `simplex/` (fake, binding, native, live, driver,
  proxy, notifier, wire fixtures, parser fuzz), `engine-build/` (an old
  profile and old recordings on today's engine), `wire/`, `android/`,
  `text/`, `docs/`, `brand.test.mjs` and `phoenician-contract.test.mjs`
  (every engine and core export this repo imports).

## Differences from the Tox driver

| | Tox | SimpleX |
|---|---|---|
| Delivery | both online; the outbox is in memory | relays store and forward; `send` returns `sent` once SimpleX has it |
| Presence | `online` per contact | none; `ready` (can receive) instead |
| Identity on disk | 4 KB sealed Tox savedata | 1 KB sealed record with the database key, and an SQLCipher database of about 2 MB |
| Key handshake | binary records in lossless packets | JSON text messages |
| Largest text | 1,372 bytes | 12,000 bytes |
| Images | a file transfer | sealed text pieces |
| Native dependency | c-toxcore, static, about 1 MB | `libsimplex.so` and 166 GHC libraries, 254 MB on disk, about 48 MB gzipped |
| Startup | instant | in process: about 2 s to load the Haskell runtime, 1.3 s to open and migrate, 1 s to the first relay |
| Idle memory | small | about 205 MB resident (Node and the Haskell runtime) |
| History in the native layer | none | chat items, which the driver deletes |

## The SimpleX interface (`src/simplex/fake.js`)

`createSimplex(options)` returns an EventEmitter that stands for one
profile's SimpleX. The binding (`createNativeSimplex`) and the fake
(`createFakeNetwork().createSimplex`) both have this interface, and the
driver uses nothing else. A change to one goes into the other.

| Option | Meaning |
|---|---|
| `dbPrefix` | Path prefix of the profile's database files. The binding needs an absolute path. |
| `dbKey` | `Uint8Array`: the database encryption key. The binding makes its own copy and wipes that; the caller keeps its key. |
| `fresh` | `true`: delete whatever is at `dbPrefix`, then make an empty database. `false` (the default): open it, or make it if there is none. |
| `makeDirectory` | `true` (the default): make the database directory if needed. `false`: the directory must exist. The binding makes none and refuses a missing one (`noDatabaseDirectory`). |
| `network` | Optional `{ proxyHost, proxyPort }`: connect only through this SOCKS5 proxy. `checkNetwork` in `src/simplex/proxy.js` throws on anything malformed; it never falls back to a direct connection. |

| Call | Returns | Notes |
|---|---|---|
| `start()` | — | Opens the database and joins the network. The binding throws `notADatabase` when the files exist under another key; the fake throws already when it is made. |
| `stop()` | — | Closes the database. The instance cannot be started again. |
| `kill()` | — | `stop()` without waiting for it or its errors. |
| `address()` | a link | The profile's long-term contact address, made on the first call: the short link when SimpleX gives one, else the full link. |
| `createInvitation()` | `{ connId, link }` | A one-time link for exactly one contact, short when there is one. |
| `connect(link)` | `{ connId }` | Starts connecting to an invitation or an address, short or full. `connected` follows with the same `connId`. An unknown link is refused, and so is one's own address. |
| `acceptRequest(requestId)` | `{ contactId }` | |
| `rejectRequest(requestId)` | — | The requester is not told. |
| `deleteContact(contactId)` | — | |
| `contactIds()` | `[contactId]` | The contacts that are connected and ready. |
| `hasConnections()` | `true` or `false` | Whether the database holds any connection: a contact, an invitation, a pending connect or the address. Read from the chat list and the address, not with `/sql` ("No `/sql` command in Electron"). SimpleX's own "Ask SimpleX Team" entry and the note folder have no connection and don't count; a full page of 20 chats counts as `true`. The driver asks it while no relay is connected. |
| `receiveQueues()` | one entry per active receive queue | For the notifier only ("The notifier client"). |
| `sendText(contactId, text)` | `{ itemId }` | Throws when the contact is not ready or the text is too long. |
| `deleteItem(contactId, itemId)` | — | Removes an item from SimpleX's local history. |
| `items(contactId)` | `[{ itemId, text, sent }]` | What is still in the local history; the binding reads one page of 200 and throws `historyPageFull` or `responseTooLarge` when one reply can't hold them. |
| `clearItems(contactId)` | — | Removes all of a contact's items from the local history. |

| Event | Arguments | Meaning |
|---|---|---|
| `online` | `online` | Relay connectivity. |
| `request` | `requestId` | Someone connected to the address. |
| `connected` | `contactId, connId` | A connection completed. `connId` is the one `connect` or `createInvitation` returned. For an accepted request the fake gives `null` and the binding SimpleX's own id. |
| `ready` | `contactId` | The contact can now receive messages. |
| `message` | `contactId, text, itemId` | |
| `unsupported` | `contactId, itemId` | An item that is not text arrived. |
| `receipt` | `contactId, itemId` | The peer's client received the item. |

**The fake network.** Unlike Tox, the network stores and forwards: what is
sent to a peer who is not running waits, and is delivered in order when they
start. Connections also complete without both sides being online at once. The
fake keeps each database in the network object across instances, as the real
files stay on disk, so tests can restart a profile, open one with a wrong key
or start a fresh one.

A connection has two sides. Each is either a pending connect or invitation
(`{ dbPrefix, connId }`) or an accepted request, whose contact already exists
(`{ dbPrefix, contactId }`). Each side completes when it is reachable, and
becomes ready once the other side has completed too.

With `makeDirectory: false` the fake writes the first 16 bytes of the two
main files, so the engine's database check has something to read. Like the
binding, it opens the pair that is there or makes an empty one.

The fake's links are `https://fake.simplex/a#<hex>` for an address and
`https://fake.simplex/i#<hex>` for an invitation. It also takes the older
`simplex:/contact#` and `simplex:/invitation#` forms.

For tests, the network object adds:

- `setOnline(dbPrefix, online)`: that peer loses its relays, or gets them
  back, while its app keeps running;
- `inject(dbPrefix, contactId, text)`: delivers a text as if that contact had
  sent it, for tampering and replay tests;
- `wire`: every text sent; `pending`: how much is in flight; `stores`: the
  databases; `proxyOf(dbPrefix)`: the proxy a running instance uses.

## The binding (`src/simplex/binding.js`)

The binding talks to `libsimplex` in process, with the same text commands and
JSON answers as SimpleX Chat's bots. The facts below were observed with
v7.1.2, the release pinned then. The commands can change between releases, so an
upgrade re-runs the native and live tests.

### Start and events

- `chat_migrate_init(dbPrefix, key, "yesUp")` opens the database. The key goes
  in as text, the 32 random bytes in hex, because SQLCipher takes a
  passphrase string. A wrong key returns `{"type":"errorNotADatabase"}`.
  `/_start main=on` starts the controller.
- The addon runs every blocking call as async work. A receive thread on
  `chat_recv_msg_wait` (200 ms) feeds a threadsafe function. The Haskell
  runtime gets a 16 MB allocation area, where upstream's desktop app uses
  64 MB (`native/addon.c`).
- A first run needs a user:
  `/_create user {"profile":{"displayName":"…","fullName":""},"pastTimestamp":false}`
  answers `activeUser`. `/u` reports the active user.

### Links

- **Invitation.** `/_connect <userId>` answers `invitation` with
  `connLinkInvitation.connFullLink` and `connShortLink`. The app shows the
  short link (`shownLink`: the short one if it is a non-empty string without
  whitespace, else the full one, else the error `badLink`), so that it fits a
  small QR code. Measured with the preset relays: the full invitation is
  2,087 characters and its short link 103; the full address 308 and its short
  link 70. A relay outside the presets adds its port and key hash to the
  short link (not measured).
- **Address.** `/_address <userId>` answers `userContactLinkCreated` with
  `connLinkContact.connFullLink` and `connShortLink`;
  `/_show_address <userId>` reads it later (`contactLink.connLinkContact`).
  An incoming request is `receivedContactRequest` with
  `contactRequest.contactRequestId`; `/_accept <id>` answers
  `acceptingContactRequest` with `contact.contactId`; `/_reject <id>`
  refuses.
- **Connect.** Every link, short or full, is resolved first:
  `/_connect plan <userId> <link>` answers `connectionPlan` with
  `connLink.connFullLink`, `connLink.connShortLink` and
  `connectionPlan.type` (`invitationLink`, or `contactAddress` with
  `contactAddressPlan.type` `ownLink` for one's own address). Then
  `/_connect <userId> <full> [<short>]` answers `sentConfirmation` (an
  invitation) or `sentInvitation` (an address), both with
  `connection.pccConnId`. A short link passed straight to `/_connect` fails
  with `invalidConnReq`, because the command parses a full link first; that
  is why the plan step exists.
- **What `resolvedLinks` accepts.** No full link, or another response type,
  is the error `badPlan`, so `/_connect` is never sent with `undefined`. A
  short link that is not a plain string is dropped. A full link with
  whitespace is refused and a short one dropped, because both are spliced
  into the command line.
- **Before the plan** `connect` refuses a link with any character outside
  printable ASCII (0x21 to 0x7E, `connectableLink`). NUL, the other control
  characters and bidi marks therefore never reach the command line, whether
  the link was typed, read from a QR code or sent by a peer. The engine
  refuses the same set first; this is the binding's own guard.
- **One's own address** is refused (`ownLink`, "That is your own address.")
  before anything connects. The same check is not made for one's own
  invitation, whose plan was never observed.
- **Resolving goes through the proxy.** It fetches the link data from the
  relay, through the SOCKS proxy and private routing. With a dead proxy
  `/_connect plan` fails, and there is no direct connection;
  `test/simplex/live.test.mjs` checks that with a closed proxy port.

### Contacts and messages

- **Refusals.** A refused command throws with `code` set to the error's type.
  For an agent `BROKER` error (a relay could not be reached) the binding also
  sets `reason` to `brokerErr.type` (`NETWORK`, `TIMEOUT`, `HOST`,
  `TRANSPORT`, …) and puts it in the message, so a report can tell "Tor
  reaches nothing" from "the relay refused us". `brokerAddress` is left out:
  it names the relay, which may be the user's own server.
  For `NETWORK`, `TIMEOUT` and `HOST` the driver replaces the message with
  plain words and keeps the reason in it (`relayUnreached`).
- **Completion.** `contactConnecting`, then `contactConnected`, on both sides.
  `contact.contactId` is the local id. `contact.activeConn.connId` equals the
  `pccConnId` from the connect or the invitation. No separate
  `contactSndReady` was seen in 30 s, so `contactConnected` counts as ready.
  It carries `activeConn.connId` also for an accepted request and for a
  connection that completed while the app was stopped, so the engine matches
  on `simplexConnId` first and falls back to `simplexContactId`.
- **Send.** `/_send @<contactId> json [{"msgContent":{"type":"text","text":…}}]`
  answers `newChatItems` with the sent item (`chatItem.meta.itemId`). Text
  above roughly 15 KB gets the store error `largeMsg` at once, locally
  ("Size" below).
- **Receive.** `newChatItems` with `chatItem.content.type` `rcvMsgContent`
  and `msgContent.text`. Other content types are skipped (a `chatBanner` item
  arrives first in every new chat).
- **Receipts.** `chatItemsStatusesUpdated` with `chatItem.meta.itemStatus.type`
  `sndSent`, then `sndRcvd`. Receipts are on by default
  (`sendRcptsContacts`).
- **Contacts.** `/_contacts <userId>`. Ready means `contactStatus` `active`
  and `activeConn.connStatus` `ready` or `sndReady`, which is an object
  (`{ type: "ready" }`) in v7.1.2; `isReadyContact` takes either shape.
  `/_delete @<contactId> full notify=off` deletes one.
- **History.** `/_get chat @<contactId> count=200` reads a page, and
  `/_delete item @<contactId> <itemId> internal` answers `chatItemsDeleted`.
  `/_clear chat @<contactId>` clears all of a contact's items.
- **Not known:** whether deleting a *sent* item before its delivery cancels
  it. The driver deletes sent items on their receipt, so this matters only
  for the sweep at start.

### Network (Tor and SOCKS)

- `/network` answers `networkConfig`, the whole object; `socksProxy` is absent
  when direct. `/_network <json>` takes the **whole** object (a partial one
  fails with `Failed reading: empty`) and ignores unknown keys. Both need an
  active user, so `start()` runs in this order: open (the addon stops the
  controller in the same call and returns the reply as `stopped`); `/u`, or
  `/_create user` (local, no network); read the config, set private routing
  and, with a proxy, `socksProxy`, `socksMode: always` and
  `hostMode: onionViaSocks`; read it back; set the files folder; `/_start`.
  This runs on every start, with or without a proxy.
- **The files folder is `/proc/self`**, set at every start before `/_start`
  and held in memory only. At v7.1.2 the library also stores a small voice
  message that arrives inline, on its own, unencrypted, and in a default
  folder outside the profile when no folder is set. Nothing can be created
  in `/proc/self`, so the library starts no new file. A transfer that an
  older version had begun keeps its own path until `reconcile` deletes its
  item and file. The command is the same for every profile, and a start that
  can't set it fails. Taking up SimpleX's file transfer would need a real
  folder and must decide this again.
- **Start order rule.** The controller is stopped at open and started only
  after the network settings are applied and read back. SimpleX must never
  connect without them. `start()` goes on only when `stopped` is a
  `chatStopped` reply.
- **Stop and close are checked.** Every failed start sends `/_stop`, then
  closes. A stop that is not confirmed, at a failed start or in `stop()`,
  rejects with `controllerNotStopped` and `fatal: true`; a close that fails
  after a confirmed stop rejects with `closeFailed`. At a failed start both
  carry the start error as their `cause`. An open that the addon rejects
  after a controller exists is stopped and closed in native code first, with
  the same two codes. `createNativeSimplex({ addon })` takes an addon object
  in place of the loaded one (`test/simplex/binding-start.test.mjs`).
- **The settings are not persisted.** A reopened database is back to the
  defaults, so they are applied on every start and a stale one can't linger.
- **SimpleX's `socksProxy` parsing is lax.** `10.1.2.3:70000` is taken as port
  4464, `::1:9050` as some other address, and host names are refused. So
  `proxy.js` accepts only an IPv4 or bracketed IPv6 literal with a port of 1
  to 65535, and the binding requires the read-back to match exactly, with
  `socksMode` `always`, or it closes the instance and throws
  `proxyNotApplied`. A non-canonical IPv6 such as `0:0::1` is read back as
  `::1` and fails this way (tested).
- **Measured** against a SOCKS5 server that records each request and refuses
  it: SimpleX authenticates with a username and password (its circuit
  isolation per session), asks for the preset relay's `.onion` host and port
  443, and gets a `BROKER` error. No socket to an address outside loopback
  appeared at any step (`test/simplex/native.test.mjs`). Nothing falls back
  to a direct connection.
- Upstream's `sessionMode` (`session`) is left at its default.

### Private routing

- On for everyone, Tor or not: `smpProxyMode: always` and
  `smpProxyFallback: allowProtected` (`PRIVATE_ROUTING`). Each message goes
  through a forwarding relay, so the recipient's relay sees that relay's IP
  and not the sender's, and the forwarding relay doesn't learn the
  destination queue.
- Why `always`: the library's default is `never`. Upstream's apps use
  `unknown`, which routes privately only to servers that are not in your
  list. Everyone here shares the preset servers, so `unknown` would send
  everything directly.
- Why `allowProtected`: it falls back to a direct send only when the IP is
  already hidden (Tor on). `allow` would fall back silently with the IP
  exposed.
- It is applied on every start and read back like the proxy. A mismatch
  closes the instance and throws `privateRoutingNotApplied`, so every native
  test that starts SimpleX checks it. The library rejects unknown values
  (`Failed reading: empty`).
- Measured over the preset relays: all 30 sent items of a run had
  `meta.sentViaProxy: true`. The cost is one more relay hop per message.

### Size

Measured with two v7.1.2 command-line apps (the ubuntu-24.04 x86_64 release)
in WSL2, over the WebSocket API and the preset relays, with runs of
Phoenician letters, which take four UTF-8 bytes each:

| Measure | Result |
|---|---|
| WebSocket up after start, new database | 6.6 to 7.4 s |
| Resident memory after start, and idle after the run | 75 MB, 85 MB |
| Invitation to `contactConnected` on both sides | 2.9 s |
| Round trip of a short text | 0.4 to 1.2 s |
| Runs that arrived intact | 500 to 3,700 letters (2 to 14.8 KB) |
| First refusal | 3,900 letters (15.6 KB): `largeMsg`, rejected locally |
| Database files after the run | `chat.db` 1.6 MB, `agent.db` 0.5 MB |

The connection negotiated post-quantum keys (`pqEncryption: true`), so the
14.8 KB that passed is above the documented 13,380-byte limit for a
compressed message; zstd compresses such runs well, which explains it. The
12,000-byte cap does not depend on that.

### The library on Android

- **`libsimplex.so` comes from upstream's APK.**
  `android/scripts/fetch-libsimplex.sh` fetches `simplex-aarch64.apk` for the
  same tag as Linux, pinned with its SHA-256 in `scripts/libsimplex-pin.sh`,
  through the engine's `fetch`, and copies out
  `lib/arm64-v8a/libsimplex.so` only. Unlike the desktop build it is one
  218 MB library with the GHC runtime, the Haskell libraries, SQLCipher,
  OpenSSL, GMP, zlib, zstd and libffi linked in. It needs only bionic's
  `libc`, `libm` and `libdl`, which the script checks, along with the C API
  exports and the 16 KB segment alignment that Android 15 and later need.
  Upstream's `libsupport.so` and `libapp-lib.so` are helpers of its own JNI
  layer; the addon needs neither.
- **arm64-v8a only.** Upstream publishes Android builds of `libsimplex` for
  aarch64 and armv7a, not x86_64, so the APK has one ABI and an x86_64
  emulator can't run it. The test suite runs in the embedded Node on a phone
  (`android/scripts/device-test.sh`).
- **No `RTLD_DEEPBIND`.** Bionic has no such flag, and it isn't needed:
  `libnode.so` exports no `sqlite3_*` symbols, and in the app process nothing
  loaded with `System.loadLibrary` joins the global symbol group, so
  `libsimplex`'s own SQLCipher always wins. `test/simplex/native.test.mjs`
  runs on the device and checks the database header.
  `dlsym(libsimplex, "free")` resolves to bionic's `free` through
  `libsimplex`'s own dependencies, which is the allocator its strings come
  from.
- `native/addon.c` loads `libsimplex.so` from its own directory on Android,
  because the APK's native libraries are installed flat.

## The driver (`src/simplex/driver.js`)

`createSimplexDriver({ createSimplex, network })` wraps the SimpleX interface
in the engine's driver contract ("Driver contract" in its design doc).

### Identity and settings

- **No engine import.** `src/simplex/`, `src/wire/` and `src/text/` import
  nothing from the engine but its core; only `src/brand.js` imports the
  engine. `test/simplex/driver.test.mjs` checks it.
- **Identity.** `id` is `simplex`, `recordType` `encrypted-simplex` and
  `recordBytes` 1024. The sealed record is `{ dbKey: base64, settings }`, a
  stored format that stays byte for byte. `mintIdentity` makes 32 random
  bytes, with no disk and no network. `decodeIdentity` only parses, and
  returns `null` for anything without a base64 `dbKey` of exactly 32 bytes.
  `snapshot()` is `null`: the driver never asks for its record to be
  rewritten after an unlock.
- **Refs.** SimpleX ids are positive integers, counted per database; the
  driver's refs are their decimal strings. The contact fields stay numbers.
  `refOf` is `String(simplexContactId)`, `pendingOf` is
  `String(simplexConnId)`, and `contactView` adds nothing, so a view shows no
  transport id. Requests keep SimpleX's request number; `normalizeRequest`
  takes a number or a decimal string.
- **Capabilities** are the constant `SIMPLEX_CAPABILITIES`; "Capabilities" in
  the engine's design doc says what each one means. `addById` throws, because
  SimpleX adds contacts by link, and `parseAddress` only checks the link's
  shape and gives no ref.

### Database files

- **In a slot profile** the driver derives the prefix from the data
  directory, the slot id and the half: `simplexDbPrefix(dataDir, slotId,
  half)` is `db/<slotId>` for Direct and `db/<slotId>-tor` for Tor. Slot ids
  are 16 hex characters, so the two prefixes cannot collide with another
  slot's. SimpleX is made in the connection's `start()`, never earlier.
- **`fresh: true`** goes straight to `createSimplex({ fresh })`, which deletes
  every file `databaseFiles` lists at that prefix before it opens.
- **What `databaseFiles` lists:** each main file, and the same name with
  `-wal`, `-shm`, `-journal`, `.bak` and `.exported`. The library copies a
  database to `<file>.bak` before a schema migration, so a deletion has to
  take that copy too. The `.exported` name is not confirmed in the library's
  source; listing a name that isn't there costs nothing.
- **In a room profile** the engine's context carries `database: { dir, key }`:
  the half's own directory, `db/<id>/<set>/<half>`, and the database key for
  that half. The driver opens `<dir>/_chat.db` and `<dir>/_agent.db` under
  that key, never `fresh`, and passes `makeDirectory: false`. The key in the
  SimpleX identity is not used in a room. A malformed `database` (a relative
  directory, a key that isn't 32 bytes) is refused before SimpleX is made.
- **In a room the driver must not repair, remake or delete database files.**
  The engine checks them before the driver starts. A database that doesn't open under the room's key fails with the
  ordinary `notADatabase` error and is left as it is.
- **What the engine's check relies on**, measured with v7.1.2
  (`test/simplex/room-database.test.mjs`): both main files exist with at
  least 16 bytes when `start()` returns, their first 16 bytes are not the
  plain SQLite header and differ between the two files, and a stop and a
  reopen leave them unchanged. Whether `VACUUM` or a command that rekeys a
  database changes those bytes is not measured; the binding sends neither.
- **Deleting a profile.** `deleteData({ dataDir, slotId })` removes every file
  `databaseFiles` lists at that slot's two prefixes, and ignores missing
  ones, so the engine's New Identity can delete the databases before core
  deletes the slot. The engine stops the connection first, so no handle holds
  the files. One call covers both halves.

### Events and reconcile

- `connected` becomes `linked { pending, ref, fields: { simplexContactId,
  simplexConnId: null } }`, `ready` becomes `reachable` (never false), and
  `request` carries `view: { requestId }`. `online` passes through at once.
  With no relay connected, the driver reads `hasConnections()` after
  `reconcile`, after a relay is lost and after a contact is removed, and
  sends `online { online: false, idle: true }` when there is none: SimpleX
  opens no relay connection for an empty profile, so `online` never comes.
  Making an address, invitation or connection ends `idle` first. A count it
  can't read is never idle. After a request that failed (the own link
  aside) it doesn't report `idle` again until a relay connects or a request
  succeeds, because "nothing to connect to" would hide the failure. It is one read and no write, the same on every
  unlock.
  Every peer event waits in one ordered queue that opens a turn after
  `reconcile` resolves, because SimpleX can deliver stored items while it
  starts.
- **Reconcile** deletes every ready database contact that the vault lacks,
  deletes the chat items still kept for the others, and reports the others
  `ready`. When a contact's items fill a page of 200 or don't fit in one
  reply, one command clears that contact, so no contact can keep SimpleX
  from starting. A contact with nothing stored gets no write. Items whose
  events are still queued are among those deleted; their events are still
  delivered.

### Chat items

- A received **message**: the item stays until the engine calls the event's
  `ack()`, which deletes it once; later calls return the same promise. An
  item that is never acknowledged (a crash) stays in the database until the
  next `reconcile`, which deletes it without delivering it again.
- A received **handshake** text is deleted before the `handshake` event,
  because the contract has no `ack` for it.
- A received **message that is not text** is deleted as it arrives, with no
  event. Other items, such as a group invitation or a call, stay until the
  next `reconcile`.
- A **sent** item is deleted when its receipt arrives, before the `receipt`
  event.

A failed deletion is ignored; the next `reconcile` tries again.

### Handshake text

`sendHandshake` sends each JSON text as one SimpleX message. A received text
is a handshake when `isHandshakeText` holds: a JSON object of at most 4,096
characters. Several may follow each other, and each is its own `handshake`
event, in order.

This is wider than a key text, which also has `type: "public-key"`
(`isKeyText`), because the conformance suite carries any JSON payload. Sealed
messages are base64 and never start with `{`, so none of them is taken for a
handshake. A peer's JSON text that is no key reaches the engine as a
handshake that does not apply, and warns `BAD_KEY_MESSAGE`.

A JSON object over 4,096 characters is deleted and handed over neither as a
handshake nor as text, with no warning, so an oversized key text is never
shown as a message.

### Sends

`sendText` refuses more than `maxTextBytes` (12,000) UTF-8 bytes and returns
the SimpleX item id as `receiptId`. The relays hold a send for a stopped
peer; a contact that is not ready yet is refused by SimpleX itself.

### Proxy, fail closed

`checkNetwork` checks `network` when the driver is made (a malformed one
throws there), and the driver passes it to every `createSimplex`. A proxy
SimpleX does not take makes `start()` reject; the connection is then stopped,
has emitted nothing and refuses every call. The binding's error passes
through unchanged, `fatal` included ("Network (Tor and SOCKS)"). It is tested
on the fake and, with the addon, natively.

### Tests

The engine's conformance suite runs over the fake network. Its check that the
two sides' refs differ assumes refs that are unique across a network, which
per-database SimpleX ids are not (both sides' first contact is `1`), so the
test first connects the second side to a throwaway third identity. The run
over the real library needs the preset relays and the addon, so it skips
without `SIMPLEX_LIVE=1`, like `test/simplex/live.test.mjs`; the tests that
need only the addon skip when it is not built.

`npm test` counts the coverage of this repo's own files (`lib/`, `test/` and
`scripts/` are excluded). The floor is 74% of lines, low enough to pass on a
machine without the addon, where the parts of `src/simplex/binding.js` that
talk to it cannot run.

## The notifier client (`src/simplex/notifier.js`)

**What it is for.** A locked app holds no keys, so it cannot receive. A queue
on a SimpleX relay can carry a second, weaker credential: a *notifier* key.
Its holder can ask the relay to say when a message arrives (`NSUB`, answered
later by `NMSG`) and can do no more: `NMSG` carries no message data, and
receiving, acknowledging and deleting need the recipient key. The sender gets
no delivery receipt until the profile is unlocked and `libsimplex` receives
the message.

**Why a client of our own.** `libsimplex` v7.1.2 makes notifier keys only
while it holds a push token, and its only push providers are Apple's, so on
Linux and Android the queues have none (measured). The recipient may add one
with `NKEY`, which `libsimplex` offers through no command. So this module
speaks the few messages itself: the relay's hello, the client's hello, `NKEY`
and `NSUB`, and it reads `NID`, `OK`, `ERR` and `NMSG`.

**Wire format** (the SimpleX Messaging Protocol, simplexmq's
`simplex-messaging` specification at commit `c1830fb2`):

- TLS 1.3 with ALPN `smp/1`. Every block is 16,384 bytes: a two-byte length,
  the content, and `#` as padding.
- The relay speaks first, with its version range and a session identifier.
  The client answers with the version it chose, the relay's fingerprint and
  `F` (not a proxy).
- A command block holds one transmission: the signature, a random 24-byte
  correlation id, the entity id (the queue's recipient id for `NKEY`, the
  notifier id for `NSUB`) and the command. The signature is Ed25519 over the
  session identifier followed by the rest. `libsimplex`'s recipient keys are
  Ed25519, and the notifier key made here is Ed25519 too.
- A reply carries the command's correlation id. A push (`NMSG`) carries an
  empty one.

**Why protocol version 15.** It was the lowest version the preset relays
offered (15 to 23). At 15 the client's hello has no service field and
commands carry no service signature. The client sends no session key, so the
relay adds no block encryption inside TLS, and commands are authorised by
plain signatures. `NKEY` and `NSUB` are the same at every version.

**The relay's identity.** Relays use their own two-certificate chain, which no
public authority signs, so TLS runs with `rejectUnauthorized: false` and
`relayIdentityMatches` makes the check `libsimplex` makes: the leaf's issuer
certificate is present and is not the leaf, its SHA-256 equals the
fingerprint in the relay's address (`servers.key_hash`), and it signed the
leaf. TLS itself proves that the relay holds the leaf's key. A mismatch
closes the connection before the client's hello, so before any command. The
relay hello's own copy of the chain is not read.

**Tor.** With a `proxy` (`{ proxyHost, proxyPort }`, the shape `proxyOptions`
gives) every connection is a SOCKS5 `CONNECT` by name, to the address's onion
host when it has one. There is no direct fallback: a proxy that refuses or is
down fails the attempt.

**The watcher.** `createNoticeWatcher({ entries, proxy, onActivity })` takes
entries of `{ host, onionHost, port, keyHash, notifierId, notifier }`, opens
one connection per relay, subscribes each entry, and calls `onActivity()`
once, on the first `NMSG` for a notifier id it subscribed. It then stops
itself. `stop()` closes every socket and drops the entries. A lost connection
or a failed attempt is retried after 2 seconds, doubling to 5 minutes, with
jitter, until `stop()`. An entry the relay refuses (`ERR AUTH`: the key was
replaced or the queue is gone) is dropped. A malformed block closes the
connection and counts as a failed attempt. An entry never holds the recipient
key.

**`receiveQueues()` on the binding** reads the open profile's active receive
queues with one `SELECT` through `/sql agent`: the relay's host and onion
host, its port (empty means 5223), its fingerprint (base64 text in the
database), the recipient id and the recipient private key. Only the driver
and the live test call it, to register a notifier. It reads upstream's own
schema (`rcv_queues`, `servers`), so a `libsimplex` upgrade must re-run the
live test.

**What a relay sees.** An `NKEY` on a queue, then a second connection that
subscribes with the notifier key. It already sees the recipient subscribe
while the profile is unlocked. A new `NKEY` replaces the queue's earlier
notifier (measured on the fake relay and in the live test).

**Tests.** `test/simplex/notifier.test.mjs` runs the client against
`test/helpers/fakeRelay.mjs`, a local TLS relay with test-only certificates
(`test/fixtures/relay/`) that verifies every signature, and a local SOCKS5
server. `test/simplex/parser-fuzz.test.mjs` feeds random blocks and rows to
the parsers. `test/simplex/live.test.mjs` (under `SIMPLEX_LIVE=1`) registers
a key on a real queue, locks the profile, and checks the notice, the absence
of a receipt, the replaced key and the delivery after the unlock.

### The driver's part

The engine's driver contract has an optional connection method,
`takeNoticeWatcher(onActivity)`, and the engine's design doc says what the
host does with it. This driver has it.

- **Only when asked.** A connection registers notifier keys only when it was
  opened with `notices: true` in its context, which the host sets when the
  person has turned the setting on. Otherwise no `NKEY` is sent and the relay
  learns nothing new.
- **While the connection runs** it keeps a map from receive queue to
  `{ host, onionHost, port, keyHash, notifierId, notifier }` in memory. After
  `start()`, and whenever SimpleX reports a contact connected or ready, it
  reads `receiveQueues()` and registers the queues it has not registered in
  this session: one connection per relay, a fresh notifier key per queue,
  `NKEY`, then the connection is closed. This runs off the caller's path. A
  failure is not surfaced; it is tried again after 2 seconds, doubling to 5
  minutes.
- **A lock never waits on the network.** `takeNoticeWatcher` returns
  `createNoticeWatcher` over the entries registered so far and empties the
  map. A registration still in flight is left out of that lock's watcher, and
  its late reply is discarded. A second call returns a watcher with no
  entries, and so does a connection opened without `notices`.
- **Keys are made again each session.** Nothing is written: not the notifier
  keys and not a mark per queue. The next session's `NKEY` replaces the
  queue's notifier, and the watcher from the last lock, if it were still
  running, would get `ERR AUTH` and drop the entry.
- **The recipient key** is read from the database for the `NKEY` call and held
  only in that call's variables. It is never in an entry.
- **The proxy is the connection's own** (`network`), for registering and for
  watching alike, so the Tor half uses Tor for both or does neither.
- `stop()` empties the map and cancels the retry.
- **Registering must not depend on which PIN was typed.** It follows
  `notices` and the open database's queues, and it writes nothing.

`createSimplexDriver({ notices })` takes the four notifier functions for tests
(`test/simplex/driver-notices.test.mjs`); no app passes it.

## Images

A still image travels as sealed text pieces: core's media frames, each one an
ordinary sealed Phoenician message. The engine's image code makes, collects
and checks them ("Images" in its design doc); the driver only carries text.

### Why pieces and not SimpleX's file transfer

SimpleX's own file transfer, XFTP, writes every received file to disk, so a
lock, a deletion or a crash would leave files to clean up. Pieces need no
file from SimpleX, no new SimpleX database state and no addon work. The price is a cap of 64 KB per
image (`MEDIA_TEXT_MAX_BYTES.simplex` in core) and up to 23 messages for one:
an announcement and pieces of 3,000 bytes.

What using XFTP would mean, read in the sources of simplex-chat and simplexmq
(their `stable` branches, not compared with v7.1.2, pinned then):

- `libsimplex` sends a file only over XFTP, attached to a message as
  `/_send @<id> json [{"fileSource":{"filePath":…,"cryptoArgs":…},"msgContent":{…}}]`.
  The receiver pulls it with `/freceive <fileId> encrypt=on`. A file received
  over XFTP is written under the files folder (`/_files_folder`), encrypted at
  rest with a random key per file that the chat item returns in
  `fileSource.cryptoArgs`; `chat_write_file` and `chat_read_file` move bytes
  between memory and those files; `/_files_encrypt on` makes encryption the
  default.
- XFTP keeps a file for 48 hours, pads to chunks of 64 KB, 256 KB, 1 MB or
  4 MB, and caps a file at 1 GB.
- With post-quantum encryption on, a message holds at most 13,380 bytes, so a
  full image cannot ride inside one. The inline `image` field is a thumbnail
  of at most 14,000 bytes.

### What pieces change in the engine

- **The sender pushes every piece**, so pieces arrive before the user taps,
  and a fetch frame from a peer is refused with the warning `IMAGE_FETCH`:
  on SimpleX nobody has to ask for a piece.
- **The flush runs beside the engine's queue.** Handing one image's pieces to
  SimpleX takes a while. If the flush held the queue, every other call would
  wait for the whole image. A text sent during an image answers `queued` at
  once and goes after the pieces, so the order is kept.
- **A refused send is tried again** after 5 s, 15 s, then every 60 s
  (`outboxRetryMs`), and warned about once per stall. Without the retry an
  image could stall for good with the receiver waiting.
- **Replays of image frames are caught in memory.** An ordinary message
  records its replay key in the contacts store. Up to 23 such writes per
  image would grow and rewrite the store each time, so the engine keeps the
  keys of image frames in memory, 512 per contact. That set is lost on a
  lock, so a frame replayed after it is not caught by Phoenician. SimpleX's
  own double ratchet already refuses a replayed message, so this is the
  second line, not the only one. Every other message keeps the stored check.
- **A late or repeated piece is ignored** without a warning: after a timeout
  the rest of that image's pieces still arrive, and a warning for each would
  only repeat the timeout.

### Images in the front ends

The code is the engine's (`desktop/renderer/image.js`). These are the rules it
follows and the reasons, most of which come from sending pieces.

- **Placeholder first.** An announcement is a button with words only. No `img`
  exists until the user taps, the bytes arrive and the re-encoded copy is
  ready.
- **Tap before the last piece.** Progress before the tap shows on the
  placeholder ("Image, 60 KB. Arriving 37%. Tap to load."), and the tap keeps
  the count. A tap while pieces are still arriving gets the status
  `arriving`; the renderer stays in `loading` and fetches once more when it
  has seen every piece, whichever of the reply and that progress event comes
  first. A `timeout` is final, because the pieces are gone, so it can't be
  tapped again: "The rest of it never arrived."
- **Sending and stalled.** `image:send` answers `{ id, total }` before any
  piece has gone, so the sender's own picture shows at once with "Sending
  25%" under it. With no progress for 60 s (`STALL_MS`) a loading or sending
  image reads "Stalled at 37%." and keeps waiting: only the engine's timeout
  and the outbox retry end or resume it. The labels are percentages and not
  piece counts, because the same file serves Tox, where the counts are bytes.
- **The 64 KB cap decides the picture's size.** The sender tries JPEG
  qualities from 0.85 down to 0.45 within 1,600 px and 2 megapixels, then
  shrinks by a fifth at a time down to 160 px, and sends the first result
  that fits. Most photos land near 800 px; one that never fits is refused
  with "Image too large for this contact."
- **A picture is re-encoded, never shown or sent as it came.** Sending
  refuses a file over 32 MB or 50 megapixels before decoding, then draws it
  on a white canvas and encodes that, which drops EXIF and every other
  metadata block. A received picture passes a header check (format, the
  announced type, the byte cap, side and pixel caps) before any decode. Then
  it is decoded in the sandboxed renderer and drawn to a canvas, and only that
  canvas's PNG is shown, from a `blob:` URL. The peer's bytes never reach an
  `img`, and the received buffer is zeroed after the decode.
- **Lock.** The Lock button and `pagehide` revoke every `blob:` URL and clear
  the images. The cache holds at most 32; an evicted image reads "Shown
  earlier; no longer held."
- **Content policy.** `img-src 'self' blob:` on the desktop and Android and
  nothing broader: no `data:`, no remote origin, and `connect-src` stays
  `'none'`.
- **The Android bridge** carries JSON strings, so image bytes cross as base64.
  An `image:send` request may carry up to 128 KB of JSON for this driver,
  enough for 64 KB as base64, where an ordinary request is capped at 64 KB.
  The WebView's file chooser opens only for JPEG and PNG, for one file, and
  only while unlocked.
- **The terminal** prints `[image 40 KB, view in the app]` and never fetches,
  decodes or writes an image.

## The brand (`src/brand.js`)

A brand is the data an app gives the engine ("Host and brand" and "Renderer"
in its design doc). `SIMPLEX_PHOENICIAN_BRAND` is this app's. Other apps pin
this repo and use the driver, the binding and the Android scripts with a brand
of their own, so the exports of `src/brand.js`, `src/simplex/driver.js`,
`src/simplex/binding.js` and `src/simplex/proxy.js` are a public API:
renaming one breaks them.

- **The brand object** has the names, the origin, the data directory, the
  group invite policy (`owner-contacts`), the engine's renderer assets and the
  legal notice, and:
  - `drivers`: one SimpleX driver made by `createBrandSimplexDriver`. It
    parses the proxy flags first, then refuses with `NATIVE_MISSING` when the
    addon is not there, then makes `createSimplexDriver` over
    `createNativeSimplex` with the proxy;
  - `carrier`: "SimpleX relays, which hold it until the other app collects
    it";
  - `bridgeName`: `simplexPhoenician`, the global the renderer uses;
  - `network`: `simplexNetwork`, SimpleX's proxy parsing (bracketed IPv6
    allowed) and `probeProxy`;
  - `glyphs`, `words` (`connected`: "Connected to relays") and `helpNote`, the
    line about SimpleX's own database after `/help`.
- **Separate profiles.** Each brand has its own data directory and Android
  app ID.
- **Not brand inputs:** the content policy, the window hardening and the MIME
  map are the engine's.
- **Capabilities.** The host's `chat:overview` answers the engine's view of
  the driver's constant: `history`, `retention`, `invite`, `address` and
  `images` true; `presence`, `addById` and `reactions` false. It must stay a
  constant that no unlock changes.

## Android

The APK is the engine's Android shell (`lib/phoenician-chat-engine/android/`,
"Android shell" in its design doc) built with this brand: the Kotlin app, the
JNI bridge, the Gradle project, the WebView page and the Node runner are the
engine's. `android/` here holds the brand's inputs and thin wrappers that
start the engine's scripts.

- **`android/assets.mjs`** is the brand assets module the engine's staging
  script imports: `root` and `nodeRoot` are this repo, `nodeEntry` is
  `android/main.js`, `webAssets` is the engine's `androidWebAssets`,
  `legalFiles` is `LEGAL_FILES` (the AGPL `LICENSE`, `COPYRIGHT`,
  `THIRD-PARTY-NOTICES.md`, which names the engine, CameraX and ZXing, and the
  font's licence), and `rendererBrand` is the engine's view of the brand with
  this driver's 64 KB image cap. `APP_ID` is `chat.phoenician.simplex`.
- **`android/main.js`** calls `runAndroidNode(SIMPLEX_PHOENICIAN_BRAND)`. The
  engine passes the native library directory to the brand's driver, which
  calls `setAddonPath(<directory>/libsimplexaddon.so)` before the addon check.
  The runner builds every driver twice, one set per half, so the second call
  comes after the first set has loaded the addon. The same path again is a
  no-op. A different one throws "the SimpleX addon is already loaded", because
  a loaded addon can't be swapped (`test/simplex/addon-path-reload.test.mjs`,
  Linux only). Off Android the addon is `build/simplex.node`.
- **`android/res/`** is `brandResDir`: the launcher and notification icons,
  the strings that name SimpleX or differ from the engine's (`app_name`,
  `notification_title`, `half_tor_hint`, `scan_denied`, `scan_unavailable`
  and `transport_service_reason`, the foreground service's reason) and
  `max_image_request_chars` (131072, what Node computes for 64 KB images).
  Every other string is the engine's.
- **`android/scripts/build-native.sh arm64-v8a`** sources the engine's
  toolchain, builds the addon from `native/`, and puts `libsimplexaddon.so`
  and `libsimplex.so` in `android/build/native-libs/arm64-v8a/`
  (`brandNativeLibs`; its one subdirectory makes the engine's Gradle build
  arm64-v8a only). It also runs the engine's bridge build for `libnode.so`,
  `libphoenicianbridge.so` and `libc++_shared.so`. The development `node` and
  every library go to `android/build/devtools/arm64-v8a/`, which
  `device-test.sh` pushes to the phone. Other ABIs are refused.
- **`android/scripts/libnode.sh`** runs the engine's (`key`, `pack`, `fetch`)
  whose `fetch` takes the prebuilt Node library from the deps-mirror's
  release `libnode-<key>`, and keeps it at `android/build/node/<abi>`,
  copied to where the engine's scripts look. `build-node.sh` runs the engine's
  and copies the result back. The key covers the engine's `toolchain.sh` and
  `build-node.sh`, so an engine update that changes either needs a new build,
  about an hour.
- **`android/gradlew`** runs the engine's Gradle project with
  `brandApplicationId`, `brandPackageJson`, `brandResDir`,
  `brandAssetsModule`, `brandNativeLibs` and `brandSigningPrefix`, then copies
  the APKs to `android/app/build/outputs/apk/`. It copies
  `android/local.properties` into the engine's `android/` when there is one.
  The build writes only git-ignored paths inside the engine submodule.
- **Signing by prefix.** The wrapper passes `-PbrandSigningPrefix=SP`, so the
  engine's Gradle reads `SP_KEYSTORE`, `SP_KEYSTORE_PASSWORD`, `SP_KEY_ALIAS`
  and `SP_KEY_PASSWORD` from the environment. The wrapper names only the
  prefix: it reads, exports, prints and passes no signing variable or value.
  Another app's variables in the same environment are not read, and an unset
  `SP_KEYSTORE` gives an unsigned build.
- **What an update must keep.** The app ID, the signing key, the names of the
  app's directories, the Keystore aliases and the preference files are what an
  installed profile is found by. Changing one strands it.
- **Tor** is Orbot's SOCKS port, 127.0.0.1:9050. While Orbot is off, SimpleX
  stays offline.
- **QR codes.** The scanner drops anything over 2,600 characters. A SimpleX
  short link is far shorter, and a full invitation (2,087) fits.
- **Size.** Measured on a Pixel 10a: the release APK is about 64 MB and its
  libraries take about 300 MB installed, because they are extracted
  (`useLegacyPackaging`: Node opens the addon by path, which needs a real
  file). With a chat open the app process holds about 400 MB PSS (560 to
  600 MB resident), without the WebView's renderer, roughly twice the desktop.
  The device suite takes about a minute there, and a new contact's key
  handshake about 4 s over the relays.

## Old recordings and an old profile as tests

Release 0.7.0 used an earlier message format, and its messages do not open in
today's, by design. The tests keep what it wrote and pin what happens to it.

- **`test/fixtures/wire/*.json`** record what crossed the fake network when
  0.7.0 ran a handshake, a chunked message (4,000 bytes, three SimpleX
  messages), an image (sealed text pieces; fetching it sends nothing) and a
  group invitation with a group message. Each holds the steps in order with
  every SimpleX text, and every user's contact records at the end. The keys
  are throwaway test keys.
- `test/engine-build/wire-replay.test.mjs` replays them into today's engine,
  to a contact upgraded with core's `upgradeLegacyContact`. The recorded
  handshake is refused with `OLDER_APP` and no key change. The chunked
  message, the image pieces and the group invitation produce no event, only
  refusal warnings (`OLDER_APP`, `UNDECRYPTABLE`, `BAD_IMAGE_FRAME`, or
  `UNSEALED_MESSAGE` for text that is not base64), never an internal error.
- `test/simplex/wire-fixtures.test.mjs`: the driver still classifies the
  recorded key texts as handshakes, core refuses them with `OLDER_VERSION`,
  and the recorded pieces are not base64 wire text.
- **`test/fixtures/slots/v0.7.0/`** is a data directory written by 0.7.0: a
  profile with the PINs in its `manifest.json`, a contact with a complete
  handshake and history kept forever, three history entries and a group. It
  ran on the fake network, so it holds a sealed database key but no database
  files. `test/engine-build/fixture-slot.test.mjs` opens it: the database key,
  the contact and the group are kept, the old history is dropped, and the
  contact exchanges keys again.
- **Making them again.** `node test/fixtures/slots/make-slot.mjs --tag v0.7.0`
  unpacks the tag's `src/` into a temporary directory and links the engine's
  core there, which must be checked out at the commit the tag pinned.
  `node test/fixtures/wire/record.mjs --source <checkout>` needs a checkout
  from before the shared engine, because `src/engine/` is gone here; the
  content changes on every run, because keys and nonces are random. There are
  no recordings of today's format yet.
