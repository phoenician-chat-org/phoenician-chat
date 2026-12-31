# Design notes

How the chat engine works, and why: the driver contract, the session, the
engine, the desktop host, the renderer, the terminal client and the Android
shell. An app supplies a brand and one **driver** per network. The fake
driver (`src/driver/fake.js`) and the conformance suite
(`test/conformance/driver-conformance.mjs`) are the contract's executable
form.

## Driver contract

A driver carries text, handshakes and files for one network. The engine owns
everything above that: contacts, encryption, reassembly, history, groups and
images.

### Fixed points

- **The engine never imports a driver.** A build passes driver objects in:
  `openProfiles(dataDir, { drivers, hardware })` and `startEngine({ session,
  drivers, now, groupInvitePolicy })`. A driver never imports the engine;
  only its tests import `test/conformance/driver-conformance.mjs`. The fake
  driver and the suite import nothing from core (checked by
  `test/conformance/fake-driver.test.mjs`).
- **A driver supplies** its `id`, `recordBytes` and `capabilities`, the
  minting, opening and destroying of an identity, opaque refs in its own
  contact fields, the way a handshake travels, the events below, and an
  acknowledgement on `text`.
- **The sealed slot field for a driver is its `id`** (`tox`, `simplex`),
  beside `history` and `groups`. The plaintext JSON and its padding are a
  stored format and stay byte for byte.
- **The host has one channel and event set.** A driver contributes only
  `capabilities` and its contact fields (see "Host and brand").
- **Every driver in the build mints and opens its identity** on create and
  at every unlock, whichever PIN was typed, written in the one slot write.
- **`capabilities.reactions`** gates `chat:react` and the `reaction` event.
- **`brand.drivers`** is a list of `{ id, create(options) }`;
  `brand.carrier` and `brand.networkMarks` are brand data, not driver data.

### The driver object

`brand.drivers[i].create(options)` returns one frozen driver object. The
launcher calls it with `options` (`dataDir`, the parsed network flags, the
addon path) and passes the same objects to `openProfiles` and `startEngine`.
A driver object holds no profile state: it outlives every lock and unlock.

| Name | Shape | Tox | SimpleX |
|---|---|---|---|
| `id` | the driver's name, also the slot field name | `'tox'` | `'simplex'` |
| `recordBytes` | integer: exact plaintext size of the sealed identity | 4096 | 1024 |
| `recordType` | the sealed record's `type` | `'encrypted-tox'` | `'encrypted-simplex'` |
| `capabilities` | frozen object, below | | |
| `mintIdentity()` | async, a fresh identity state; no disk and no network | makes and kills a Tox instance that never starts | a random database key |
| `encodeIdentity(state)` | the plain JSON object sealed in the record | `{ savedata: base64, settings }` | `{ dbKey: base64, settings }` |
| `decodeIdentity(plain)` | the state, or `null` for anything it does not accept; never throws | | refuses a `dbKey` that is not 32 bytes |
| `refOf(contact)` | the ref stored in the driver's own contact fields, or `null` | `toxPublicKey` | `simplexContactId` |
| `pendingOf(contact)` | the not-yet-bound handle, or `null` | `toxRequestAddress` | `simplexConnId` |
| `contactView(contact)` | the driver's extra fields on a contact view | `toxPublicKey` | `{}`: a view shows no transport id |
| `shareableAddress(contact)` | optional, for `groupIntroduction: 'address'`: the address of a contact that can be given to someone else, or `null` | `toxAddress` | absent |
| `open(context)` | a connection, not started (below) | | |

A connection may also have `takeNoticeWatcher(onActivity)`, which returns `{
start(), stop() }`: it reports the first arrival while locked, with a
credential that cannot receive ("Notices while locked").

#### Capabilities

| Name | Tox | SimpleX | Meaning |
|---|---|---|---|
| `presence` | true | false | The driver reports peers going away; the engine shows `online` per contact. |
| `history`, `retention` | true | true | Kept history and per-contact retention. |
| `addById` | true | false | Add a contact by their address (`chat:add`). |
| `invite` | false | true | One-time invitation links (`chat:invite`, `chat:connect`). |
| `address` | false | true | A long-term address to give out (`chat:address`). Tox shows its ID through `myToxId` instead. |
| `images` | true | true | Images can be sent and received. |
| `reactions` | true | false | Gates `chat:react` and the `reaction` event. |
| `storeAndForward` | false | true | See "Delivery modes". |
| `maxTextBytes` | 1372 | 12000 | The most UTF-8 bytes one `sendText` takes; the engine cuts its base64 text to it ("Wire text"). Tox's is the network's own limit; SimpleX's stays under its 13,380-byte limit for a message with post-quantum encryption. A safe integer of at least 3 (one symbol and two `=` marks), or `startEngine` refuses the driver. |
| `reassemblyTimeoutMs` | 120000 | 600000 | Given to core's `createTextJoiner`. |
| `outboxRetryMs` | `[5000, 15000, 60000]` | `[5000, 15000, 60000]` | Retry delays for a refused send. Tox does not use it. |
| `media` | `'file'` | `'pieces'` | A file transfer, or sealed text pieces. See "Images". |
| `groupIntroduction` | `'address'` | `'link'` | See "Groups". |
| `handshake` | `'records'` | `'text'` | Which core call makes the key share, and how `pendingTheirOffer` is stored: base64 of the record, or the text. |
| `fileStream` | `{ maxFileBytes }` | absent | Optional: the driver streams a file through `fileSendStream` and resumes it at a position. `maxFileBytes` is the largest file it carries; on Tox it is the largest of core's `CONTAINER_SIZES` (16 GiB). Only with `media: 'file'`. The suite accepts it absent. |

`chat:overview`'s `capabilities` are the eight names the host shows a front
end (`HOST_CAPABILITY_NAMES`): `presence`, `history`, `retention`,
`addById`, `invite`, `address`, `images` and `reactions`. The others stay in
the engine.

### Identity, unlock and duress

This is how a slot profile keeps driver identities. "Session" describes a
room session, which keeps them in the room's state.

The session does, for each driver in `drivers`, in the same order at every
unlock, whichever PIN was typed:

1. `fresh = await driver.mintIdentity()`.
2. Decrypt `slot.doc[driver.id]` under the vault key when its `type` is
   `driver.recordType`; parse it; `stored = driver.decodeIdentity(parsed)`.
   A missing, foreign or undecryptable record gives `null` without calling
   `decodeIdentity`.
3. Normal keeps `stored ?? fresh`; duress keeps `fresh`. The session
   remembers per driver whether it kept the fresh one.

Then one `writeSlot` carries every driver's record, `history` and `groups`.
Each record is `JSON.stringify(driver.encodeIdentity(state))` padded with
spaces to exactly `driver.recordBytes`, refused if larger.

On both branches, mint every driver in the build, open every stored record
and write the slot once, with the same fields at the same sizes, whether or
not a network is switched on. Nothing outside the session may be told which
branch ran. A slot made by a one-driver build gains the second driver's record in that same single
write. A driver must make `mintIdentity` and `decodeIdentity` free of disk
writes, network traffic and branch-dependent work; the conformance suite
checks that both run without a connection.

**Per half.** With two halves ("Session", "Halves"), the three steps run for
every opened half in turn, Direct first, then Tor, each half over every
driver in build order, the Tor half reading `slot.doc['tor:' + driver.id]`.
A two-half build with two drivers mints four identities and opens four
records at every unlock, whichever PIN was typed, and its one write carries
all four.

`create` mints every driver's identity in every opened half and makes the
same one write. `changeCredentials` re-seals every opened half's driver
record with `history` and `groups` through core's `sealExtras`. `lock` drops
every identity and zeroes any `Uint8Array` in a state it drops.

**Destroy.** A connection opened with `fresh: true` first deletes whatever
an earlier identity left in the driver's own files. A driver that keeps
nothing outside the record ignores the flag. `mintIdentity` and
`decodeIdentity` never delete anything.

**Saving the identity.** `connection.snapshot()` returns the state to save,
or `null` for nothing; the engine passes a non-null one to
`session.saveIdentity(id, state)` before `connection.stop()`. Tox saves its
savedata this way; SimpleX never rewrites its record after unlock. The
contract carries the `settings` stored in both records and has no setter for
them.

### The connection

`driver.open(context)` returns an EventEmitter. `context` is `{ identity,
fresh, dataDir, slotId, half, notices }`; the driver derives its own paths.
`half` is the engine's half (`'direct'` or `'tor'`, "Engine", "Halves"). A
driver may ignore it; SimpleX uses it for its database path, since one
slot's two halves hold two identities. In a room session the context also
carries `database: { dir, key }`: the absolute half directory `db/<id>/<live
set>/<half>` and the room's database key for that half and driver ("The
drivers' databases in a room"). A driver that keeps a database puts its
files there, under that key, and makes no directory; a slot session gives no
`database`. Calls that touch the network are async.

| Call | Returns | Notes |
|---|---|---|
| `start()` | — | connects |
| `reconcile(peers)` with `peers = [{ ref, pending }]` from the vault | `{ ready: [ref] }` | Tox adds its friends again and answers `[]`; SimpleX deletes the database contacts the vault lacks, purges leftover items, and answers the rest |
| `address()` | the shareable address | |
| `parseAddress(text)` | `{ ref, address }`; throws on a bad one or one's own | SimpleX has no ref until the contact is linked |
| `addById(address, { accepting })` | `{ ref, fields }` | `addById` only; `accepting` when a request from that address waits |
| `normalizeRequest(input)` | the request ref; throws | a public key on Tox, a request id on SimpleX |
| `acceptRequest(request)` | `{ ref, fields }` | |
| `declineRequest(request)` | — | on Tox nothing is sent on the network |
| `createInvitation()` | `{ pending, link, fields }` | `invite` only |
| `connect(link)` | `{ pending, fields }` | `invite` only |
| `remove(ref)` | — | |
| `sendText(ref, text)` | `{ receiptId }`; throws when refused | |
| `sendHandshake(ref, items)` | —; throws when refused | Tox sends each record as a lossless packet, SimpleX the JSON text as one message |
| `fileSend(ref, name, bytes)` | file number | `media: 'file'` only |
| `fileControl(ref, file, 'resume' \| 'cancel', { position }?)` | — | `media: 'file'` only; `position` is the number of bytes the receiver already holds: the sender continues from that byte, and absent means 0 |
| `fileSendStream(ref, { id, size, read })` | file number | `fileStream` only: offers a file of `size` bytes (1 to `maxFileBytes`) under a 32-byte `id`, and pulls each piece with `read(position, length)` → `Promise<Uint8Array>` of exactly `length` bytes, only after a `resume`; a failed or short read cancels it on the sender's side |
| `snapshot()` | identity state or `null` | |
| `stop()` | — | |

A `start()` or `stop()` error with `fatal: true` (for SimpleX, a controller
whose stop was not confirmed) ends the unlock for every lane; the host
locks, then ends the process ("A driver that fails"). One with `code:
'closeFailed'`, a close that failed after a confirmed stop, is an ordinary
failure of that lane, plus the warning `DRIVER_CLOSE_FAILED`.

`fields` is a patch in the driver's own contact field names, which the
engine spreads into the contact record it stores: `toxPublicKey`,
`toxRequestAddress`, `toxAddress`; `simplexContactId`, `simplexConnId`.
These names are a stored format. The engine never reads them except through
`refOf`, `pendingOf` and `contactView`.

The engine makes the driver call first and writes the contact after it. If
the write of a new contact fails, it removes the ref the call returned, where
the call returned one. A crash in between
leaves nothing behind, because `reconcile` repairs both directions.

### Events

Every event is one object. A driver emits no peer event (every event but
`online`) before `reconcile` resolves. A driver whose network can deliver
stored items while it starts buffers them; the suite checks it.

| Event | Payload | Notes |
|---|---|---|
| `online` | `{ online, idle? }` | `idle: true` with `online: false`: the driver has started and has nothing to connect to yet. Left out or `false`: it is connecting |
| `request` | `{ request, view }`; `view` is the front end's fields | `{ publicKey }` on Tox, `{ requestId }` on SimpleX |
| `linked` | `{ pending, ref, fields }` | binds a pending handle to a ref; Tox knows its ref at once and never sends it |
| `reachable` | `{ ref, reachable, fields? }` | on Tox, `fields` clears `toxRequestAddress` when the peer comes up; SimpleX never reports `false` |
| `text` | `{ ref, text, ack }` | |
| `handshake` | `{ ref, payload }`: a `Uint8Array` record or a string | |
| `receipt` | `{ ref, receiptId }` | |
| `fileOffer` | `{ ref, file, size, name, id }` | `media: 'file'`; `id` is the 32 bytes given to `fileSendStream`, and `null` for a file sent with `fileSend`: the engine routes the first to its store transfers and the second to images, so a driver must tell them apart by its own means |
| `fileChunk` | `{ ref, file, position, data }` | `media: 'file'` |
| `fileDone` | `{ ref, file }` | `media: 'file'` |
| `fileCancel` | `{ ref, file, reason }` | `media: 'file'` |
| `error` | an `Error` | the connection stopped working; the engine stops it and runs the other drivers ("Two drivers") |

**Acknowledgement.** The engine calls `text.ack()` once it has handled the
message, whatever the outcome was; calling it again does nothing. The
SimpleX driver deletes the chat item then. A crash before the
acknowledgement leaves an item that the next `reconcile` purges, so nothing
is shown twice.

**Front-end events from driver events.**

- `online` → `online { online }`. In a build with two drivers the host's
  `online` event also carries `transports: [{ id, online }]`, each lane's
  live state, so the problem report shows each network as it is now.
- `request` → `request` with `view` spread and the lane's `transport`;
  `pendingRequests()` returns `{ ...view, receivedAt }`. Before emitting,
  the engine applies the group check: a request from an expected group
  member is introduced, not shown.
- `linked` → the contact whose `pendingOf` equals `pending`, or failing that
  whose `refOf` equals `ref`, takes `fields`. On the contact's primary
  network `connected { contactId }` follows; on a further route, `routeAdded
  { contactId, transport }`. No such contact: `connection.remove(ref)`.
- `reachable` with `presence: true` → `presence { contactId, online }`; then
  on `true` the key and the outbox, on `false` the reassembler resets and
  unconfirmed sends are requeued.
- `reachable` with `presence: false` → `ready { contactId }`; then the key
  and the outbox. The refs in `reconcile`'s `ready` are marked reachable
  without an event, and their unfinished handshakes resent.
- `handshake` → core's `applyHandshakePayload`. A payload that does not
  apply warns `BAD_KEY_PACKET` (`handshake: 'records'`) or `BAD_KEY_MESSAGE`
  (`'text'`), except the old-key refusals in "Engine".
- `text` → reassembly, decode, replay, groups, media, reactions, history and
  `message`.
- `receipt` → `receipt { contactId, localId }` and `groupReceipt`.

A contact view carries, besides the shared fields, `online` when `presence`
is true, and `connected` (`refOf` is not null) with `ready` when it is
false, plus `contactView(contact)`. The `message` event and `send` carry
`target` when `reactions` is true.

### Wire text

Every sealed message, control frame and image piece crosses every network as
the same text: the wire from core's `encodeMessageWire`, written as unpadded
base64 (`COMPACT64` in core's `js/lib/wire-text.js`). The engine owns the
codec on every lane; a driver checks only the UTF-8 byte length against
`maxTextBytes` and delivers the text unchanged. Phoenician glyphs would cost
four UTF-8 bytes each.

- **Sending.** The outbox holds `COMPACT64.encode(wire)`; the flush cuts it
  with `splitTextRun(text, { codec: COMPACT64, unit: 'bytes', limit:
  maxTextBytes })`, which sends a text that fits whole and otherwise marks
  pieces with `=` (`CHUNK_MARK`) at the end of every piece but the last and
  the start of every piece but the first. Tox (1,372) takes a 4,635-byte
  wire (6,180 characters) in five texts; SimpleX (12,000) in one. The kept
  copy and the reaction target are `toBase64(wire)`.
- **Receiving, in this order.**
  1. `createTextJoiner({ codec: COMPACT64 })` per ref: `invalid` (whitespace
     or `=` inside a piece) warns `UNSEALED_MESSAGE`, `orphan`
     `INCOMPLETE_MESSAGE`, `oversize` (more than 6,180 characters)
     `OVERSIZE_MESSAGE`. The joiner checks a piece's length before its
     symbols, so a very long text, spaced words included, is
     `OVERSIZE_MESSAGE` rather than `UNSEALED_MESSAGE`; so is a run of
     pieces that together pass 6,180 characters, once, with no message. A
     trailing `=` means "more follows", so a text that ends in one `=`
     (padded base64 such as `AAA=`) is held as a piece: the next text from
     that ref, a new start or a continuation after `reassemblyTimeoutMs`,
     drops it with `INCOMPLETE_MESSAGE`.
  2. `COMPACT64.decode` in a `try`: any refusal (a character outside the
     alphabet, length 1 mod 4, nonzero trailing bits) warns
     `UNSEALED_MESSAGE`. So does canonical base64 whose wire is shorter than
     the shortest wire core seals: `MESSAGE_OVERHEAD_BYTES` plus
     `bucketLength(PAYLOAD_HEADER_BYTES + 1)`, 60 bytes (80 characters). A
     short word from a peer, such as "test", "okay" or "Yes", is valid
     base64 and was never sealed, so it is `UNSEALED_MESSAGE` and never
     reaches `decodeMessageWire`; a test seals the shortest message to check
     the bound. The decoder can't tell foreign text, such as a word typed in
     another SimpleX client, from non-canonical base64, and both are text
     that was never sealed by us; the label is computed from public text, so
     it gives nothing away. Decoding allocates at most one 4,635-byte wire.
  3. The duplicate digest is `sha256` over the decoded wire, not the text:
     the joiner trims surrounding whitespace and a wire can arrive cut at
     other points, so " X", "X" and a re-chunked X are one wire and are
     accepted once.
  4. The duplicate drop.
  5. `decodeMessageWire`: a failure warns `UNDECRYPTABLE`, or the
     `MessageError` code. Each untrusted text gives exactly one warning and
     never a message (`test/engine/receive-wire.test.mjs`).
- **Measured** by `test/engine/wire-size.test.mjs` over the fakes at 1,372
  and 12,000 bytes, which prints the texts and text bytes per short text,
  1,000 characters and a 54.6 KB image.

### Delivery modes (`storeAndForward`)

- **false (Tox).** `sendText` throws while the peer is not reachable. The
  engine keeps the outbox in memory, flushes only while reachable, keeps
  sent messages until their receipt (at most 100 per contact), requeues them
  when the peer goes away, and drops an exact resend it already accepted.
- **true (SimpleX).** `sendText` succeeds whenever the peer is linked; the
  network holds it until the peer collects it. An accepted send is `sent`. A
  refused one warns `SEND_FAILED` once and retries after `outboxRetryMs`;
  messages wait in memory only while the peer is not ready or a key change
  is open.

Either way nothing unsent is written to disk.

### Images (`media`)

- `'file'` (Tox): announce and fetch frames are sealed texts; the image
  travels as a file (`fileSend`, `fileControl` and the four file events).
  The engine's media session gets the connection, not a Tox object.
- `'pieces'` (SimpleX): the image travels as sealed text pieces through
  `sendText`; the driver adds nothing. The pieces cap is core's
  `MEDIA_TEXT_MAX_BYTES[driver.id]`, the file cap
  `MEDIA_MAX_BYTES[driver.id]`. The piece size is core's
  `MEDIA_TEXT_PIECE_BYTES_FOR[driver.id]`, else `MEDIA_TEXT_PIECE_BYTES`
  (2,048): SimpleX 3,000, the largest that keeps every full piece's frame in
  the 4,096-byte bucket of one sealed message. The engine passes it to
  `imageFrames` and `createImageInbox` (`textPieceBytes`), so a 54.6 KB
  image is 19 pieces and one announcement on SimpleX.

Return values stay per kind: `sendImage` answers `{ id }` or `{ id, total
}`, and `fetchImage` answers `{ id, status }` or the bytes. The host hides
the difference: its `image:fetch` always answers `{ id, status }`, and the
bytes travel only in `imageData`.

**Export permission.** The `export` frame (core `REFINEMENTS.md` §34) is a
sealed text on both kinds, so the driver adds nothing; what the engine does
with it is "The export rule" under "The Vault in the engine".

**One key per image.** A blob is sealed under a key made for that image
(core `generateMediaKey`) and the announce frame carries it as `k`; the
receiver opens the blob with the `k` of the announce it holds. Message keys
change by time slot, so a blob sealed under one and fetched in a later slot
than its announce could not name its key. The announce is a sealed message,
so the image key travels under the conversation's key. An announce without
`k` is `BAD_IMAGE_FRAME`. On the `'pieces'` kind the pieces are sealed
messages themselves and `k` is carried unused (core `REFINEMENTS.md` §21).

### Groups (`groupIntroduction`)

- `'address'` (Tox): accepting an invitation gives one's own address; a
  proposal names a contact's shareable address (`shareableAddress(contact)`)
  or a typed one; an introduced member is added by `addById(address)` with
  `introducedBy`, a request from an expected member is matched by
  `parseAddress(member.address).ref`, and unbound members are re-introduced
  at start.
- `'link'` (SimpleX): accepting makes one `createInvitation()` per member
  and sends the links under the constant address `GROUP_LINK_ADDRESS`; an
  introduction calls `connect(link)`.

What the engine keeps of group messages and what a member view carries are
the same for both drivers but for the presence fields; see "Engine".

### Reactions

Reaction frames are sealed text, so the engine handles them for every
driver, and `capabilities.reactions` gates `chat:react` and the `reaction`
event. Kept reactions sit in the history entry's `r` field, which has one
shape for every driver.

### Host and brand

- One channel and event set for every driver. A channel the build's driver
  lacks by `capabilities` answers `{ ok: false }` with the host's error for
  a refused call. `chat:accept` and `chat:decline` take a public key or a
  request number and pass it through `normalizeRequest`.
- In a two-driver build `chat:overview` carries `transports` (`{ id,
  capabilities, online }` per driver) and so does the `online` event (`{ id,
  online }` per driver). Contact views and requests carry `transport`, and
  the channels that add or accept a contact take an optional `transport`.
  Each contact stores `transport` (the driver `id`); one without it takes
  the build's only driver.
- `brand.drivers`: `[{ id, create(options) }]`; a brand with the Tox driver
  closes over its bootstrap nodes. `brand.carrier`: what carries the
  messages, the words after "carried over" in About. `brand.networkMarks`:
  driver id → SVG or a short text; a brand without them shows the driver id
  ("Network labels, choice and switches screen").
- `brand.windowIcon`: an absolute path to a PNG that `launchDesktop` passes
  as every window's `icon` (`windowIconOption`). That icon reaches X11 and
  XWayland taskbars only: GNOME on Wayland ignores window icons and takes
  the icon of the `.desktop` file whose name matches the app ID, which is
  `brand.desktopId`'s entry ("Desktop entry for AppImage runs"). A path
  inside the app's asar works, as Electron reads images from it. A brand
  without it keeps Electron's default.
- `brand.desktopId`: optional, `/^[a-z][a-z0-9-]{0,63}$/`, the app ID the
  packaging bakes in as `desktopName` (`<id>.desktop`). With `windowIcon` it
  turns on the AppImage's apps-menu entry.
- The engine's front ends read `capabilities`, never a network name.
## Session (`src/session/session.js`)

`openProfiles` opens a data directory's profiles, and a session is one open
profile over the build's drivers, as "Identity, unlock and duress" lays out.
A profile has one of two formats. A **room** is the default on Linux, and on
Android with a keystore ("Rooms beside slots" says when rooms are on). A
**slot** is the older format: one sealed file per profile in `slots/`. A
profile with a container always keeps the slot format; any other slot
profile moves into a room at its next unlock where rooms are on ("Migration
of an old profile"). This part and "Container" describe the slot session;
the parts from "Room store" on describe rooms.

A profile can have a second PIN. The app's text calls it the Wipe PIN, the
code the duress PIN. An unlock with it opens the profile empty and destroys
the keys of what it held. The rule for every change to an unlock is in
"Identity, unlock and duress": what an unlock does, writes, asks of the
Keystore and shows, in which order and for how long, must not depend on
which PIN was typed.

### Interfaces

- `openProfiles(dataDir, { drivers, hardware, keystore, halves = ['direct'],
  now = Date.now, kdf, containerBlocks, rooms })` → `{ dataDir,
  listProfileIds, rooms, bindingIds, unlock(pin, { bound }), create({
  normalPin, duressPin, name, containerBytes, room, bound }),
  screenLockAtUnlock, rekey, close }`. `unlock` returns `{ outcome: 'reject'
  }` or `{ outcome, session }`; what else `outcome` says is for tests only,
  and nothing outside the session may read it. `halves` is `['direct']` or
  `['direct', 'tor']`; anything else is a `RangeError` at open. `now` is the
  clock the key ring is tended by ("Engine", "Key ring").
- A session: `slotId`, `store`, `ring` (the device's key ring, `{ get(),
  tend(now), close() }`, also on every half's view), `dataDir` (for the
  driver's `open` context), `identity(id)`, `fresh(id)`, `saveIdentity(id,
  state)`, `history`, `groups`, `saveHistory`, `saveGroups`,
  `changeCredentials`, `imageCells` (also on every half's view; "The image
  cell file" below), `vault` ("The Vault" below), `container` (the file
  store of a profile made with `containerBytes`, else `null`; "Container"),
  `destroy`, `lock`, `locked`, `forHalf(name)`. The bare `identity`, `fresh`
  and `saveIdentity` are the Direct half's.
- `session.destroy(pin, { stop })` → `{ outcome: 'deleted' | 'reject' }`
  ("New Identity"). Refused when locked. It does not hold the session's
  write queue: stopping the engine flushes a history save through that
  queue, so after `stop()` it waits for the queued writes to settle instead.
  It calls core's `deleteProfile` (core `REFINEMENTS.md` §27), so either PIN
  of the open slot deletes it and any other PIN deletes nothing. On a match,
  and before the slot file goes: `stop()` (the host stops the engine, so no
  connection holds a driver's files), then the container and the cell files,
  then the optional `driver.deleteData({ dataDir, slotId })` once per driver
  in the build (SimpleX's database prefix has no half in it, so one call
  covers both halves; Tox keeps nothing outside the record and has none),
  then `envelope.discard()`. Then the session locks. A step that throws
  leaves the slot and the error propagates. A destroy is not on the unlock
  path, and it must be the same code whichever PIN opened the session.
- `session.forHalf(name)` → a frozen view `{ half, identity(id), fresh(id),
  saveIdentity(id, state), history, groups, saveHistory, saveGroups, slotId,
  store, dataDir, lock, locked }` bound to that half; a name outside the
  opened `halves` is a `RangeError`.
- Exports `fitHistory`, `emptyHistory`, `defaultDataDir(name)`,
  `HISTORY_RECORD_BYTES` (256 KB), `GROUPS_RECORD_BYTES` (core's),
  `HARDWARE_BLOB_BYTES` (84), `HALVES` (`['direct', 'tor']`) and
  `recordField(half, id)`.

The slot has one record per driver under the driver's `id` (`tox` 4096
bytes, `simplex` 1024 bytes, from the driver's `recordBytes` and
`recordType`), then `history`, `groups` and `vault`, each padded to a fixed
size, and on Android the hardware envelope below.

### Hardware envelope

`src/session/envelope.js`. With a `hardware` object (Android), every write
of a slot seals the whole document under a key made for that one write.
`createEnvelope(hardware)` → `{ open(doc), seal(doc),
skipUnreadableDuring(task), discard(), forget() }`:

- `seal` makes a fresh 32-byte data key, replaces every field not in
  `ENVELOPE_PLAIN_FIELDS` (`v`, `seq`, `security`, `meta`, `envelope`)
  with `{ env: 1, iv, ciphertext }` (AES-256-GCM over the field's JSON,
  base64), and sets `envelope: { blob }`, the data key wrapped by
  `hardware.wrap`. The plain fields are the ones read before a credential
  is known: the profile scan needs `security`, and the slot file needs
  `seq`.
- `open` unwraps the blob once (the key is cached until `forget`, which
  `lock` calls) and replaces each field of exactly that shape by its
  value. A field in any other shape passes through, which is how a slot
  written before the envelope opens; that unlock's writes then envelope it.
  A missing or malformed blob costs one unwrap of a zero blob, the same
  hardware call.
- "No key" and "no answer" are two results. `hardware.unwrap` gives the 32
  key bytes, or an empty array when the blob has no key: its alias is
  missing, the blob is malformed or foreign, or the GCM tag fails. Anything
  else (`null` over the bridge) means that the Keystore didn't answer, and
  says nothing about the blob. `unwrapDataKey` in `envelope.js` turns it into
  an error with the code `KEY_STORE_NO_ANSWER`. In Kotlin,
  `HardwareKeys.unwrapUnder` catches `AEADBadTagException` alone, as
  `DeviceKeys.unwrap` does; `NodeRuntime` and `bridge.cpp` make `null` of
  every other failure.
- **No answer refuses the unlock.** `openProfiles().unlock` ends with
  `RoomUnlockError` `UNLOCK_ERROR` ("Something went wrong. Try again."), the
  line a room gives when its key store can't answer. An unlock must make
  every unwrap before its first write, whether it opens a slot
  (`openSlotFields`, the check of the cell files included) or moves one into
  a room (`openOldInMemory`), so a refusal writes, wraps and commits nothing.
  The Login PIN and the Wipe PIN make the same calls up to it and get the
  same error; the Wipe PIN wipes at the next unlock that is answered. A PIN
  that matches no slot never reaches the envelope, so it makes no unwrap and
  gets the wrong-PIN answer, as at every other unlock. Nothing is retried
  within an unlock, and the failure is not cached: the next unlock asks
  again. The old `hw: 1` history key follows the same rule, its dummy unwrap
  included, because whether that blob is real depends on the PIN. A document
  without a blob has no key whatever the Keystore says, which is public, so
  it opens without an answer. `rekey` fails with the same error, rolls its
  journal back and keeps the old keys and the setting; a save or a PIN change
  raises `KEY_STORE_NO_ANSWER` before it seals. Tests:
  `test/session/keystore-answer.test.mjs`.
- Two failures, two answers. A blob that gives no key (its Keystore key
  deleted, a zero or foreign blob: the unwrap is AES-GCM, so a wrong key
  never comes back) drops every enveloped field: that is how an old copy
  of the slot opens empty, by design. A field that fails AES-GCM under a
  key the blob did give is never a state the engine writes (every `seal`
  covers the whole document under one key, and the slot file is replaced
  whole), so it is damage or tampering: `open` throws
  `ENVELOPE_FIELD_UNREADABLE` (`error.field` names it) in place of
  dropping it, except inside `skipUnreadableDuring(task)`.
- The unlock skips; nothing else does. Two paths run inside
  `skipUnreadableDuring`, both only from `unlock`: the unlock of a slot
  profile (`openWithContainer`'s gate when `openDecided` is called with
  `unlocking: true`: the first open, the store's reads under the wipe or
  the contact move, `writeExtras`), and the move of an old slot into a
  room (`openOldInMemory`'s one open). Both behave exactly as an open that
  drops the field, under both credentials: the damaged field is left out,
  the duress credential wipes and opens the decoy, the normal one opens
  (or moves) without the field (a damaged identity field takes a fresh
  identity), with no new output, hardware call or write. That unlock's own
  writes seal the slot (or the room) without the field, so the field is
  lost at that unlock and no later write sees it: a later save does not
  refuse. Every other path raises: the store's reads and `inOneWrite`,
  `writeExtras` from `saveHistory` and the other savers, the credential
  change's `slotIo.readSlot`, and `rekey`, whose `openDecided` runs
  without `unlocking`, so damage that arrives after the unlock throws
  before any seal. A save or PIN change leaves the file as it was; a rekey
  rolls its journal back, which restores every field and moves only
  `seq`, and keeps the hardware keys. The skip ends with its task, also
  when it fails. No caller relies on the drop: no other state seals a
  field into this slot, and other profiles' slots are never opened. Tests:
  `test/session/envelope-unreadable.test.mjs` (the same hardware calls,
  files, sizes and slot fields under both credentials, damaged or not; the
  room move under both credentials against an undamaged one; the refusals
  of a save, a PIN change and a rekey).
- `seal` returns `{ doc, commit }`. `commit`, called after the slot file is
  written, calls `hardware.commit(newBlob, previousBlob)`: the key of the
  blob this envelope last opened or sealed is deleted, and no other. Two
  profiles on one device therefore keep each other's keys. Deleting every
  other `history-*` key instead would erase the other profile.
- `discard()` deletes the key of the blob the envelope last opened or
  sealed, through the same `hardware.commit`: a zero blob as the new one, so
  its alias never equals the current one and `commit` deletes the current
  key. That needs no native call of its own. Then it forgets. Without
  `hardware` it does nothing. Only `session.destroy` calls it.
- Where it sits: `unlock` opens the slot before it reads any record; the
  store's host opens the bound slot on every read and seals on every write;
  `writeExtras` and the credential change (core's `slotIo`) do the same. An
  unlock must never open or write another profile's slot envelope.
- **What an unlock must keep.** The envelope is opened before any record is
  read and sealed after every record is, and it is never told which PIN was
  typed. An unlock's Keystore calls are `unwrap, wrap, commit, wrap, commit`
  (the store's write, then the session's); their number and order must not
  depend on which PIN was typed, and an enveloped field's size must depend
  only on the size of the record inside, so the slot keeps its fixed sizes.
- What it gives: once a write's key is deleted, an older copy of the slot
  file opens as an empty profile, every record and not only the history. The
  history is sealed under the vault key like the other records, inside the
  envelope. A history record in the old `hw: 1` form still opens, with an
  unwrap of its own that every unlock must make, whichever PIN was typed. An
  unlock must not delete that record's own key: the key's name is inside the
  sealed record, so the delete would depend on what the unlock could open.
- What it costs: a Keystore key is generated for every slot write, and a
  slot whose key is gone (app data moved to another phone, a device
  restore) opens empty. The Android shell has no export and no restore
  ("Screen lock at each unlock"), so the app can't bring the data back.
- Without `hardware` (desktop, terminal) the four functions do nothing and
  the slot file is unchanged.

Deleting a Keystore key is not guaranteed to be permanent for an app's key.
Android makes a deleted key unrecoverable only when it was created with
KeyMint's `ROLLBACK_RESISTANCE` tag, which `KeyGenParameterSpec` does not
let an app request. The erasure therefore holds against an old copy of the
slot file, and against storage that was copied and later read again, and it
does not hold against someone who copied the device's Keystore database
beforehand and can write it back with root access. This limit applies to
every record in the slot.

### Unlock and records

- **Driver ids.** An id must be lower-case letters and digits, unique in the
  build, and not a field core or the session already uses in the slot
  (`contacts`, `security`, `history`, `groups` and the rest), so a driver
  can never overwrite another record.
- **Unlock order.** For every driver in build order: mint, then open the
  stored record. Then history, then groups, then the Vault index, then the
  container record when the slot has one. Then core's contacts step, then
  the one `writeSlot` of every driver's record, `history`, `groups` and
  `vault`. The choice between stored and fresh must come after all the
  shared work, whichever PIN was typed. Never zero an unused fresh identity
  there: that would be work that depends on the choice.
- **A `decodeIdentity` that throws** is treated as `null`: whether an unlock
  fails must not depend on which PIN was typed, a driver bug included.
- **A slot made by a one-driver build** has no record for the second driver,
  which opens as `null`; the second driver's fresh identity is written in
  the same one write, so the write count does not change.
- **`saveIdentity` seals before it commits**: a state too large for
  `recordBytes` is refused and the session keeps the old one. History and
  groups saves put the in-memory value first.
- **Settings** live in the identity state, so a front end that changes them
  passes the new state to `saveIdentity`; there is no `saveSettings`.
- **`lock`** zeroes every `Uint8Array` directly in each identity state it
  holds (SimpleX's database key, Tox's savedata), then forgets them;
  `identity(id)` returns `null` after it. A state replaced by
  `saveIdentity` is not zeroed, because the running connection may still
  hold it.
- **`defaultDataDir` needs the app name** and `openProfiles` needs a
  `dataDir`: the engine has no name of its own.

### History entries

`fitHistory` keeps one entry shape for every build: `w` or a reaction `r`,
and a group id `g` ("Reactions" above); SimpleX profiles never hold `r` or
`g`. It also keeps a route mark `o` ("Two routes", "Route of a history
line").

A kept image is a fourth body kind, `i: { id, mime, b, w, h, k, cell?, o?
}`, exclusive with `w`, `k` and `r`, with an optional `x` as for `k`:

- `id` matches host's `MEDIA_ID_RE` (`/^[A-Za-z0-9_-]{21}[AQgw]$/`, a copy
  here because the session imports nothing from `desktop/`), `mime` is one
  of core's `MEDIA_MIME_TYPES`, `b`, `w` and `h` are positive integers and
  `k` is base64 of 32 bytes. `i.w` is the width and does not clash with the
  text body `m.w`.
- `cell` is an integer below `IMAGE_CELLS` or absent, with `z`, the sealed
  blob's length in the cell (1 to `IMAGE_CELL_BYTES`); `fitHistory` keeps
  the two together or neither.
- An optional `o: 1` ("out allowed") is the export permission (core
  `REFINEMENTS.md` §34): absent means not exportable, and an entry whose
  `i.o` is anything else is not a kept image and is dropped whole, so a
  malformed record never reads as permission. It is `i.o`, inside the image,
  and is unrelated to the entry's route mark `o`. The field lives inside the
  padded history record, so the stored record has the same length with and
  without it. The engine sets it while unlocked; no unlock may write
  anything for it.

`fitHistory` copies only those fields.

### The image cell file

`src/session/imageCells.js`. One file per profile at
`<dataDir>/media/<slotId>` (`imageCellsPath`): `IMAGE_CELLS` (32) cells of
`IMAGE_CELL_BYTES` = `sealedSizeRange(262_144).max`, so a cell holds the
largest sealed Tox image and the file is about 8 MB on every profile, used
or not. A cell is the sealed blob, then random bytes to the end, and nothing
else: the blob's length is the `z` beside `cell` in the image's history
entry or Vault record, both sealed, and `read(cell, length)` returns `null`
without a length a cell can hold. The file is made full of random bytes
(mode 0600, in a 0700 directory, by a temporary file and a rename). A sealed
blob is a nonce, ciphertext and a tag, so a used, a wiped and a never-used
cell are all random-looking bytes. A blob's length must never be stored in
the clear in the cell: it would show without a key which cells are used.
Only a changed cell is written, in place, with an fsync. A file of the wrong
size, which includes one of an earlier layout, is remade at the next unlock;
an entry that names a cell without a `z` loses its `cell`. The slot file is
rewritten whole on every save, which is why images do not live in it.

- **Unlock.** `ensureImageCells` runs in `create`, and in `unlock` before
  the PIN's result is used, once every unwrap was answered ("Hardware
  envelope"). It remakes the file when it is missing or the wrong size and
  otherwise only reads its size. An unlock must write nothing else to it, and
  that write must not depend on which PIN was typed. Making
  the file at the first image instead would let its existence say that
  images were used.
- **Protection.** The file is outside the slot document, so the hardware
  envelope does not wrap it. Each cell holds a blob sealed under its image's
  own key, and that key lives only in the image's `i` entry in the enveloped
  history record, so forgetting the entry (expiry, clear, contact removal,
  key change, a new history) makes the cell unreadable without touching the
  file.
- **Claims.** `session.imageCells.claim(conversation)` is synchronous and
  picks the lowest cell that neither the last saved history names (`i.cell`
  of its entries) nor was claimed since. With all 32 taken it picks, among
  the cells that conversation (the entry's `c`) holds, the one whose entry,
  or claim, is oldest by `at` (the lowest cell on a tie), and returns `null`
  when it holds none: the image is then shown but not kept. A newer image so
  takes a cell only from an older entry of the same conversation; that entry
  no longer opens (AES-GCM fails) and the engine drops its `cell`. A
  conversation never takes another's cell, because the peer decides how fast
  its cells fill and on a `'pieces'` network an image is kept without a tap:
  one queue for the whole profile would let one contact's 32 images push out
  every other conversation's kept images. The cost is that a conversation
  holding every cell keeps the others' new images from being kept until one
  of its entries ends or is deleted. The claims live in the session object,
  so the Direct and Tor views share them and never get the same cell. A save
  replaces the saved references and ends the claims they now cover; `wipe`
  ends a claim too, so a cell freed before any save is free again.
- **Writes.** `read`, `write` and `wipe` go through the session's one write
  queue. Each checks the vault key when its turn comes and does nothing
  after `lock()` (`read` gives `null`), so a write still queued at a lock
  neither throws nor writes, and `writesSettled` waits for cell writes too.
  The handle opens at the first use and `lock` closes it at the end of the
  queue. `destroy`'s `beforeDelete` closes it and removes the file after
  `writesSettled`. The 0600 mode is ignored on Windows.

### The Vault

A second cell file `<dataDir>/vault/<slotId>` of `IMAGE_CELLS` cells
(`VAULT_CELLS_DIR`; the cell functions take the directory, `'media'` by
default), made at create and checked at every unlock by the same call as the
image cells (`ensureProfileCells`), and a slot field `vault`: `{ v: 1,
files: [{ id, mime, b, w, h, k, cell, z, at, o? }], devices }` padded to
`VAULT_RECORD_BYTES` (32 KiB, room for 32 files and four device cards of the
largest length), sealed by `sealExtraFields` in every write, as `history`
and `groups` are.

- A file may carry `o: 1`, the export permission; absent means the file is
  not exportable: no plain save and no sealing to a device card, both
  enforced by the engine. Any other `o` drops the file from the record. The
  session only stores the field; the engine decides when to pass it. The
  Vault records no origin, so a file added without the permission stays
  without it.
- `session.vault`: `list()` (no keys; each file reports `exportable`, a
  boolean), `add({ mime, bytes, w, h, at, exportable })` → id (`o: 1` only
  for `exportable === true`, anything else is not exportable; a fresh media
  key per file, the lowest free cell; the 33rd is `VAULT_FULL` before any
  write), `read(id)` → `{ mime, bytes }`, `remove(id)` (the record first,
  then the cell is wiped), and `devices()`, `addDevice`, `removeDevice` for
  the device cards. `lock` closes the file; `destroy` removes it with the
  profile. Clear Messages does not touch it.
- **It is sealed under the slot's vault key, not the history key.** The
  record follows `history`'s pattern, so the one write an unlock makes
  anyway stores it, with no extra write and no history-key lookup in the
  session. An unlock must always open the stored record and always write
  one, whichever PIN was typed. A cell no record names is free for the next
  `add`.

### Queues, the gate and the lock

- **One write queue** per session for every session save and
  `changeCredentials`. Their slot work also goes through the profile's gate,
  with the store's calls.
- **One gate per profile.** Each profile has one promise chain in the
  process, keyed by its resolved data directory and slot id and shared by
  every session object for that profile (the live session, `rekey`'s
  per-profile sessions, a later unlock). An entry leaves the map when its
  chain goes idle. These run inside it, one at a time and whole:
  - every call on `session.store`, which is the object `forHalf(half).store`
    returns too. Once the session is locked a call is refused with "session
    is locked". The setters (`setBackend`, `setVaultKey`, `clearVaultKey`)
    pass through, and only the session calls them. Core's store methods call
    each other by closure, so none of them takes the gate again;
  - every session write (`saveIdentity`, `saveHistory`, `saveGroups`, the
    Vault and container records);
  - `changeCredentials` from its slot read to the key switch. It hands core
    the unwrapped store and slot I/O, so nothing inside takes the gate
    again. It checks the lock before sealing and again before the key
    switch, and if the session was locked meanwhile it throws "session is
    locked" and keeps the old key. The host's `serial` also keeps a lock
    and a credential change apart;
  - unlock's open and write. The slot is read again inside the gate, and a
    security block that differs from the scan's throws, as `rekey` does.
    Every unlock must make that read, whichever PIN was typed;
  - `lock`'s clearing. `lock()` marks the session locked and replaces the
    in-memory records at once; the store key clear, the zeroing of the old
    identity states and the envelope's `forget` run as one gate task behind
    the work already in the gate, and `lock()` returns its promise.
    `destroy` runs the envelope's `discard` and marks the session locked in
    one gate task.

  **One lock order: session queue, then gate.** A session task may take the
  gate; nothing inside the gate waits for the session queue, the engine's
  queue or the host's `serial`, and no gate task awaits another. Unlock's
  `mintIdentity` runs inside the gate and can't reach it. The host's
  `lockNow` calls `lock()`, then its fatal-stop check, then awaits the
  clearing, so the next unlock, `rekey`'s `beforeWrite` and New Identity
  start after the old session's slot work; the terminal awaits it before it
  exits. A file call that never returns holds the lock reply too. A store
  call made after a lock rejects instead of reading nothing; the engine's
  background sends catch it and its queued work turns it into a warning.
  The cost: a save waits behind a running credential change. Profile
  creation takes no gate (no one else knows the slot yet), and a second
  process is kept off the data directory by its lock file.

### Halves

- A profile holds a Direct half and a Tor half whose network mode never
  changes, each with its own identity per driver, so no identity is ever
  seen both through Tor and from the real address. Both halves open with the
  same PINs and live in the same slot. The field scheme is
  `recordField(half, id)`: the Direct record keeps the driver's `id` (so no
  older slot has to change) and the Tor record is `tor:<id>`, which no
  driver id can equal because ids hold no colon. The halves share `history`
  and `groups`; `lock` zeroes every half's states.
- **A slot made before the halves** has no `tor:*` records. A two-half
  unlock opens them as `null` and writes fresh Tor identities in the same
  one write, as a one-driver slot gains a second driver's record. Which
  fields that write holds, and their sizes, must not depend on which PIN was
  typed.
- **A one-half build never reads or rewrites `tor:*`**: it opens and seals
  only the Direct records, and the one write spreads the slot as read, so a
  two-half slot's Tor records survive byte for byte. A credential change
  re-seals only the opened halves' records, so a Tor record left sealed
  under the old key by a one-half build opens as `null` later and is minted
  fresh.

### Container (`src/session/container.js`)

Phoenician Vault's fixed-size file store. The block format, the shift
through the spare positions and the crash scheme are core's
(`REFINEMENTS.md` §32, the per-interval order included). This section holds
what the engine decided.

#### Interfaces of the container

- `create({ normalPin, duressPin, name, containerBytes })`: one of core's
  `CONTAINER_SIZES` or absent (no container). Another value is a
  `ContainerError` `BAD_SIZE` before the profile is made. The engine takes
  all three sizes; the front end offers only 1 GiB until the larger ones are
  measured.
- `session.container` (also on every half's view), `null` for a profile
  without a container or with one that cannot be used
  (`session.containerState`: `'none'`, `'open'`, `'unusable'`): `size()`
  (the file's length), `free()` (body bytes that still fit), `list()` → `[{
  id, mime, bytes, title, at }]` (no key, no blocks), `add({ mime, title,
  size, read, into })` → id (`into` `'files'`, the default, or
  `'quarantine'`), `addSealed({ id, key, n, bodyKind, read, title, into })`
  → id (a chunked body already sealed under `key`, `n` bytes, of core body
  kind `bodyKind` (2 or 3; another is `BAD_FILE`), copied as it is after
  each chunk opens; `into` defaults to `'quarantine'`; `EXISTS` for an id
  already held), `read(id, { from, to })` → the plaintext range, `body(id, {
  from, to })` → that range of the sealed body, `identity()` (a copy of the
  record's seal identity), `remove(id)`, `index()` (a copy of the index
  document), `upgradeIdentity()` (gives the record's identity the newest
  version, saved with the record), `saveIndex(change)` (`change(draft)`
  edits the draft or returns a new document), and for a streamed transfer
  ("Engine", "Streamed transfers"): `beginTransfer({ id, h, n, from })` → `{
  got }` (takes the blocks and commits the `transfers` entry, or returns the
  stored one's `got`; `MISMATCH` when it differs), `writeTransfer(id, at,
  payload)` (seals one block of the body into its place, no commit),
  `saveTransfer(id, got)` (data sync, then the entry's `got` in one commit),
  `finishTransfer(id, { key, title, mime, into })` (hash and chunks checked,
  entry moved into the list `into` names, `'files'` by default or
  `'quarantine'`, or dropped on any failure, a bad `into` among them) and
  `dropTransfer(id)`. All return promises. `read` callbacks are
  `read(position, length)` → exactly `length` bytes. Refusals are
  `ContainerError`s: `CONTAINER_FULL`, `BAD_FILE` (unknown type, bad size,
  no `read`), `BAD_READ`, `NO_SUCH_FILE`, `BAD_RANGE`, `BAD_INDEX`,
  `CORRUPT`, `EXISTS`, `MISMATCH`; a chunk that does not open is core's
  `VaultError` `CORRUPT`.
- `CONTAINER_DIR` (`'container'`), `containerPath`, `containerCursorPath`,
  `createContainer(dataDir, slotId, bytes)`, `openContainer(dataDir,
  slotId)` → `{ blocks, bytes, cursor, rewrite(root), store({ record,
  saveRecord, now }), close() }` (`NO_CONTAINER`, `BAD_SIZE` or
  `BAD_CURSOR` when it cannot be used), `removeContainer(dataDir, slotId)`.

#### Files and creation

- **Files.** `<dataDir>/container/<slotId>` and `<slotId>.cursor`, mode
  0600 in a 0700 directory; `.tmp` beside each while it is being
  replaced. The module uses the synchronous `node:fs` calls on a file
  descriptor, so the order of writes and syncs is the order of the code.
- **Which profile has one.** The slot has a field `container` or it does
  not. Field names are readable without a PIN, so an unlock knows this
  before it has judged one. Without the field an unlock must do no container
  work at all: no file, no field, no extra slot write.
- **Create writes the whole file.** Random bytes in pieces of 4 MiB to a
  temporary file, `fsync`, the cursor `{ up, 0 }`, then the rename. No
  `truncate` and no `fallocate`: a hole or a zeroed extent would show
  which blocks were never used. Creating a profile so takes as long as
  writing the size chosen.
- **A create that fails leaves nothing.** `createContainer` removes its
  temporary file, the cursor and the file on any error, and `create`
  then removes the profile's cell files and its slot before the error
  propagates, so a full disk does not leave a profile without its
  container. If that cleanup fails too, the first error is still the one
  thrown, with the second as its `cleanupError`.
- **The directory `fsync` is skipped on Windows**, where Node cannot sync
  a directory (`EPERM` or `EISDIR`, and only those are passed over); the
  rename is still atomic there. The Vault ships on Linux.
- **`containerBlocks`** on `openProfiles` is for the suite, like `kdf`;
  no app passes it and `create`'s options do not reach it. A container
  then has that many blocks plus the spares while its record says 1 GiB,
  so tests run the real code on a file of tens of MiB. A file whose size
  does not match is "a container that cannot be used".

#### Unlock and the rewrite

- **The record** is the slot field `container`: core's `sealContainerRecord`
  text (1,024 bytes whatever it holds) sealed under the slot's vault key by
  `sealExtraFields`, in every slot write, the one write of an unlock and a
  credential change included. The duress PIN gets a new record, and with it
  a new root key; the normal PIN keeps the stored one, or gets the new one
  when the stored one does not open. An unlock must always make a new record
  (`newContainerRecord`) and always try the stored one, whichever PIN was
  typed.
- **Unlock order.** (1) Before the PIN's result is used: open the file,
  check its size and read the cursor, all public. (2) The shared work of
  every unlock, plus the two record calls above. (3) The one slot write,
  with the record. (4) The rewrite, under the root of the record just
  written. `unlock` resolves when the rewrite has finished and reports no
  progress of it. The slot must be written first: the old root has to be
  gone from it before the first block moves. A rewrite that throws (a full
  or failing disk) rejects `unlock`, after the slot write, whichever PIN was
  typed.
- **The rewrite** follows §32 step for step: per interval of up to 256
  steps, read every block of the interval at its read position, in step
  order; run `rewriteBlock` on all of them; write them at their written
  positions, in step order; `fdatasync`; write the cursor to
  `<slotId>.cursor.tmp`, `fsync`, rename, `fsync` the directory; only then
  the next interval. After the last interval the cursor is the other
  direction at 0, and then 256 blocks of random bytes go to the vacated
  spare positions, with one more `fdatasync`. The rewrite is given a root
  and nothing else about the unlock, and its reads, writes, syncs, their
  order and its time must not depend on which PIN was typed. The 256
  `rewriteBlock` calls of an interval run together, because Web Crypto works
  on a thread pool; the order of reads and writes does not depend on which
  finishes first.
- **After a stopped pass, one more full pass.** When the cursor read in step
  1 shows a pass in progress (`next` is not 0), the unlock finishes that
  pass and then runs a whole further pass in the other direction. The
  resumed pass never touches the blocks the stopped one had already moved,
  so without the second pass they would stay sealed under the root the
  stopped unlock held. The condition is public and must be read before the
  PIN's result is used, and the number of passes must not depend on which
  PIN was typed. A stop while the cursor is still at 0, or in the closing
  writes, needs no second pass: the pass that follows starts at 0 and writes
  every position. Cost: the unlock after a stop takes up to twice as long.
- **A container that cannot be used** is one whose file is missing, not of a
  known size or does not open, whatever the error (`EACCES`, `EMFILE`,
  `EIO`), or whose cursor file is missing, not 16 bytes, refused by
  `decodeCursor`, or at or past the last block. An unlock then must not read
  or write the container, the session's `container` is `null`, its
  `containerState` is `'unusable'`, and the unlock goes on as usual. The
  decision is taken in step 1, from public state, and must not depend on
  which PIN was typed. The record is handled as always, and the new one
  takes the file's real size when that is known. Failing the unlock instead
  would let damage to 16 public bytes switch off the rest of an unlock.
  Starting a pass from `{ up, 0 }` instead would destroy the files over a
  fault that restoring the cursor could repair. Nothing in the engine
  repairs a cursor.
- **`containerState`** is `'none'`, `'open'` or `'unusable'`, so a front end
  can tell a profile without a container from one whose container needs
  attention. A fourth value, `'closed'`, is only on the short-lived sessions
  `rekey` opens: the container is usable and that session does not hold it
  (`containerStateOf`).
- **The index is read at the first store call, not in `unlock`**, because
  what an unlock reads must not depend on which PIN was typed. A head that
  does not open or a broken chain is `BAD_INDEX` from the store calls, never
  a failed unlock.
- **`rekey` runs no rewrite and its sessions have no store.** A rekey is
  not an unlock, and a second pass under a session that is still open
  would move the blocks that session holds positions for. The record is
  carried through like every other.

#### Files in the store

- **A file in the store** is its chunked body (core `vault.js`, a fresh file
  key and file id per add) laid over block payloads, the last one padded
  with zero bytes. Its index entry is `{ id, mime, n, h, k, b, title, at,
  blocks }`: `id` the file id in hex, `n` the body's length, `h` its SHA-256
  in hex, `k` the file key in base64, `blocks` picked at random among the
  free ones (`crypto.randomInt`). `title` is stored as given; cleaning it is
  the engine's.
- **`b` is the body's core body kind**, because a stored body has no header
  to carry it: 3 (`chunkedV2`, HKDF-SHA-384) for every body `add` seals, the
  header's kind for `addSealed`, the kind that opened for a transfer. An
  entry without `b` was kept by version 0.9.0 and is kind 2 (`chunked`,
  HKDF-SHA-256) (`storedBodyKind`). Every read, size and Save sealed opens
  the body by its entry's kind, and Save sealed writes that kind into the
  new `vaultV2` header: an old body is re-wrapped under a SHA-384 slot,
  never sealed again (core `REFINEMENTS.md` §30). An unlock does not touch
  it.
- **A transfer tries body kind 3 then 2 on chunk 0.** The mirror's `add`
  frame (core `mirror.js`) carries no body kind, and a 0.9.0 vault sends
  kind 2 bodies, as does a newer one for a file it kept from 0.9.0. So
  `finishTransfer` opens chunk 0 under kind 3 and, when that fails, under
  kind 2, and records the one that opened. The cost is one more key
  derivation and a failed chunk open for an old body; both run after unlock,
  on a body from an own device. A body kind 3 mirrored to a 0.9.0 vault does
  not open there. That is accepted rather than adding a kind to the `add`
  frame: a 0.9.0 device can't pair with one that has the v6 handshake
  anyway.
- **`add` checks the space before it reads or writes anything**: the body's
  blocks plus the pages of the index that would hold it must fit in the free
  blocks, or it is `CONTAINER_FULL`. Then the blocks, an `fdatasync`, then
  the index. An add that fails later overwrites the blocks it wrote.
- **Saving the index**: the new pages go to free blocks, `fdatasync`, the
  slot is saved with the new head through the session's one write queue, and
  only then the old pages go. A stop in between leaves blocks no index
  names, which are free.
- **Freed blocks are overwritten with random bytes.** This goes beyond core
  `REFINEMENTS.md` §32, which says old pages "are free". `rewriteBlock`
  keeps every block that opens, so a freed block would be carried through
  every later unlock: a removed file's body, and the old index page holding
  its key, would stay until some add happened to reuse them. After the slot
  is saved, every block the previous index named and the new one does not,
  and every old page, is overwritten and synced. The cost: a remove writes
  as many blocks as the file had.
- **Free blocks** are those named by no `blocks` array of an entry in
  `files`, `quarantine` or `transfers`, and by no index page. That is wider
  than §32's "the index's files", so that the quarantine can hold blocks.
  `saveIndex` refuses (`BAD_INDEX`) a block named twice or outside the
  container.
- **`free()` is an estimate**: free blocks, less the index's pages and
  one more, times the payload size. `add` does the exact check, and can
  refuse a file slightly under `free()` when its entry makes the index
  grow by more than a page (a file of several GiB).
- **`read`** opens chunk 0 for the type and length, then only the chunks
  the range covers.
- **Its own queue.** Store calls run one at a time on a queue of their
  own, so a long `add` does not hold a history save; the record save
  inside goes through the session's write queue. After `lock`, `list()`
  gives `[]` and every other call rejects; the file closes at the end of
  that queue. `destroy` closes it and removes both files (and any `.tmp`)
  before the slot goes.

### Room store (`src/session/roomStore.js`)

The file side of a room. The format is core's (`js/lib/room.js`, core
`REFINEMENTS.md` §35, where the names used here are defined: the two head
slots, the regions `r0` and `r1`, the stage, the cursor, and `M`, `vP`,
`rho` and `slotP`). The store does every read, write, sync, rename and
unlink of a room, the Keystore calls on Android, and the pass, which
re-encrypts both regions at every unlock that opens the room.

The store does not decide what a room holds. The caller (the room unlock)
derives the seed `D`, the new session id, the two records, the state and the
cell table, runs the trial opens and picks what to show. Only draws that
never reach a screen are made here: the head's `X`, the envelope key, fills
and tails, cursor cell ids and fills, block salts, filler keys and payloads,
and every scrub, each from `D` under core's draw labels. When `create` seals
the two regions, every block draws a salt, a filler key and a filler
payload, the state and cell blocks too, which don't use the last two. That
draw is not waste: the core work of a create must come in the same order
whichever region is live and whichever positions hold cells.

#### Crypto on node:crypto

The room's HKDF, HMAC, SHA-256 and AES-GCM run on node:crypto, not WebCrypto
(`src/session/roomCrypto.js`, `nodeRoomCrypto`, passed to core as
`opts.crypto`). The pass makes thousands of small calls, and WebCrypto's
promise and key-import cost per call was most of the unlock's time. The
bytes do not change: HKDF takes the same 32 zero bytes of salt, AES-GCM
appends the 16-byte tag, a failed tag opens to `null`, and
`dummyDatabaseBytes` is AES-256-CTR from a zero counter, which equals
WebCrypto's 64-bit counter form for 64 KiB. The store, the unlock, the Linux
keys and the database dummies all use it; the store and the unlock take
`crypto` (default `nodeRoomCrypto`, `null` for core's WebCrypto) so the
tests can compare the two. A draw that core leaves out of the `count` tally
stays out of it with either backend (`{ crypto }` alone), so the backend
must not change a tally (`test/session/room-crypto.test.mjs`).

The room's Argon2id runs on node:crypto too (`roomCrypto.js` `nodeStretch`,
`stretchFor(kdf)`). Every derivation the unlock makes (the attempt, the
taken check, create, migrate, keeping a Wipe PIN, and core
`deriveCredential` for an old slot's duress PIN) goes through one
`stretchSecret` option of `createRoomUnlock`, default `nodeStretch`. An
Argon2id v19 kdf (core `checkedKdf`) goes to the async `crypto.argon2` with
the kdf's memory in KiB, passes and lanes and a 32-byte tag; a null kdf
(PBKDF2) always goes to core `stretchSecret`, and a Node without
`crypto.argon2` (before 24.7) gets core's hash-wasm path, which gives the
same bytes. Before its first Argon2id derivation, each stretch awaits one
memoized probe (`argon2Matches`: fixed inputs, m 8, t 1, p 1, compared with
hash-wasm); a throw or a wrong tag (Electron's BoringSSL Node throws
`ERR_CRYPTO_ARGON2_NOT_SUPPORTED`) sends every derivation to hash-wasm, and
no secret reaches the probe. The `derive` tallies are made by the callers,
outside the stretch, and must be the same on either path and whichever PIN
was typed. The form is async, not `argon2Sync`: hash-wasm and `argon2Sync`
both hold the Node thread for the whole derivation (64 MiB, three passes at
DEFAULT_KDF, several per unlock), and the same thread carries the drivers
and the bridge to the screen. The async form runs in the libuv pool and
leaves that thread free. Each derivation must be awaited in turn, so their
order never depends on which finishes first
(`test/session/room-stretch.test.mjs`, which also checks the RFC 9106 vector
when the Node has `crypto.argon2`).

#### Interfaces of the store

- `createRoomStore({ files, keys, bootId, layout, minFree, random, count,
  crypto })` → `{ layout, failed(), start({ afterTmp }), read(id),
  resync(read), readStates(read, { M, vP, rho, slotP }), readCell(read, {
  rho, cell, id, key }), commit(read, plan), sessionCommit(read, plan),
  create(id, plan), removeOld(plan), remove(id) }`. `files` is
  `nodeRoomFiles(root)` in the apps and a fake in the tests; `keys` is
  `linuxRoomKeys()` or the Android Keystore bridge (`platform: 'android'`,
  `headTag`, `cursorCheck`, `wrap`, `unwrap`, `deleteEnvAlias`,
  `deleteAlias`); `bootId()` returns the 16-byte id of the running boot.
  `count` passes through to core's operation counter, for the tests.
- `start` returns `{ status, ids }`, `status` one of `ok`, `unwritable`
  (a room file, a database directory or the free space below `minFree`
  fails the check), `reboot` (the failure mark holds this boot's id, or a
  sync failed in this process) or `failed`.
- `read(id)` returns both head slots and cursor cells as stored, the opened
  head bodies (their records), the current slot, the counting cell and
  `readable`. It must make the same calls whatever the slots hold.
- `resync(read)` is a commit's first step: it writes the current head slot
  and the counting cell again with the bytes just read, each synced (so a
  write lost before this process can't undo what the commit builds on). The
  caller makes it once a PIN has matched and before `readStates`, so it also
  runs when the state then fails to open and nothing else is written.
- `readStates` reads the state from all four places it could be (two
  regions, two `P` slots) and the stage slot the head names, and selects
  in constant time; the caller picks the stage copy while a pass is owed.
- `commit` is the full commit, `sessionCommit` the save in a session
  (refused with `PASS_OWED` while a pass is owed), `create` makes a room and
  its database directories, `remove` deletes one, and `removeOld` unlinks
  the names an older profile leaves ("Migration of an old profile").
- Refusals are `RoomStoreError`s: `STORAGE` (a write, read or sync
  failed), `KEYS` (a Keystore call failed), `UNREADABLE`, `PASS_OWED`,
  `EXISTS`, `BAD_PLAN`.

#### Files, failures and commits

- **Files.** `rooms/<id>/{head, r0, r1, stage, cursor}`, sizes from
  `roomFileSizes(layout)`; `db/<id>/{a,b}/{direct,tor}`; the device-wide
  `fail-mark`, 4 KiB. A room is made as `rooms/<id>.<16 hex>.tmp` and
  renamed into place; `remove` renames it back to a `.tmp` and the `.tmp`
  rule deletes it. On Android the hex names the alias of the room's first
  head slot, so a `.tmp` left by a stop can still delete it.
- **One failure rule.** A failed write or read is `STORAGE`. A failed
  file or directory sync writes this boot's id into `fail-mark`, syncs it,
  and is `STORAGE`; every later `start` in that process or boot returns
  `reboot` and does nothing else, because the kernel's cache may now be
  ahead of the disk. A failed Keystore call is `KEYS`. Nothing retries.
- **The start.** Check the mark (opened read-only, so a read-only file
  system reads as `unwritable`, not `reboot`), make it again whole if it is
  missing or of another size,
  sync `rooms/` before acting on anything listed there, then the `.tmp`
  rule for each `.tmp`: on Android delete the alias its name names and the
  aliases its head slots name, then the database tree if no room of that
  id is left (each emptied directory synced before it is removed, then
  `db/`), then the files, the directory, and a sync of
  `rooms/`. The directory goes last so a stop anywhere leaves something the
  next start finds.
- **Full commit order.** After `resync`: seal the new state into the other
  stage slot and sync; on Android delete the alias of the slot about to be
  overwritten (never the current one's) and wrap the new envelope key; write
  the owe cell and sync; write the new head slot and sync (the commit
  point); on Android delete the formerly current slot's alias; scrub the old
  slot and sync; run the caller's database check (also when that scrub
  fails, before the error), which gets the store's `sync` and `syncDir` so
  that a failed sync there sets the mark too; the pass; scrub both stage
  slots, two writes and one sync. The owe cell goes before the head so a
  stop after the head always leaves a pass owed.
- **The pass.** Interleaved over both regions, block `s` of `r0` then of
  `r1`; before each cursor write `fdatasync(r0)` then `fdatasync(r1)`, so
  the cursor never says an interval is done that one region has not made
  durable. Every block must get one open attempt and one seal whatever it
  holds: the room's own state and cells are opened and resealed, anything
  else is tried under a filler key and replaced with a filler. A cursor
  write never goes over the counting cell. After each pass's last cursor
  write, fillers go over the spare positions and both regions are synced.
  The phases come from the counting cell as read before the commit: one pass
  when none was owed, else the owed one is finished and a second follows.
  Cells that fail to open are sealed as fillers under the filler key, not
  their next key, so the next pass fails on them again, and returned as
  `damagedCells`. The pass can't mark them in the state: going down, the
  state blocks are sealed before any cell is reached. So the caller, when
  the list is not empty, saves the state with those entries marked damaged
  (one `sessionCommit`) before it shows the error, and the next unlock shows
  the file as damaged instead of failing again. A stop before that save
  lands loses only the mark: the cell still fails to open, so the next
  unlock finds it again.
- **Session commit order.** Resync as above; seal the state into the `P`
  slot the room is not using and any new cells into their blocks, at the
  positions the cursor gives, and sync the region; the head as in a full
  commit (alias delete, wrap, write, sync, alias delete, scrub); then
  fillers over the old `P` slot and a sync.
- **Create.** `rooms/` if missing (and a sync of the root), the `.tmp`
  directory and a sync of `rooms/`, each file written whole and synced,
  a sync of the `.tmp` directory, the database directories each synced in
  its parent, the rename and a sync of `rooms/`. The rename is the commit
  point; before it the start's `.tmp` rule removes everything.
- **Equal calls.** The store must not branch on which PIN was given, on the
  mode or on which region holds the room. The file, Keystore and core calls
  of an unlock, and their order, are a fixed list, and the tests record it.

Tests: `test/session/room-store.test.mjs` (behaviour, the Node file layer on
a temporary directory), `room-store-rules.test.mjs` (the orders above),
`room-store-teeth.test.mjs` (each rule check run against a copy of the store
with that rule broken, and expected to fail;
`test/helpers/roomVariants.mjs`),
`room-crash-{linux,android}-{unlock,save}.test.mjs` (a stop at sampled
operations in three modes, failures, and stops during the recovery, each
judged by what every PIN then opens). The helpers are a fake disk with a
page cache, torn sector writes and stops or failures at any operation
(`roomFakeFs.mjs`), fake Android keys (`roomKeys.mjs`), a driver that plays
the caller (`roomDriver.mjs`) and the crash judge (`roomCrash.mjs`). `npm
run test:room-crash-slow` runs every single stop and failure, the
stop-in-recovery pairs and sampled triples on worker threads; it is not part
of `npm test`.

A boot id that can't be read, like one of the wrong shape, makes `start`
return `reboot` and do nothing else: the mark can't be judged without it.

### Device keys (`src/session/deviceKeys.js`, `android/.../DeviceKeys.kt`)

The keys a room holds outside its files. Core's `js/lib/room.js` and
`js/lib/deadline.js` hold the derivations. On Android `androidRoomDevice`
wires them into the room unlock ("Rooms beside slots").

**The bridge.** Every Keystore call from Node goes through one typed
channel, `hwKey(op, input)` in `android/native/bridge.cpp`, to
`NodeRuntime.hwKey` and `DeviceKeys.call`. The answer is a status byte (`0`
ok, `1` absent, `2` invalidated, `3` failed) and then the value. A Kotlin
exception is status 3; an empty or unknown answer reads as 3 in Node too.
The ops are `KEY_OPS` in `deviceKeys.js` and the `when` in `DeviceKeys.run`;
the two lists change together. The bridge wipes the input and output arrays
after the call, Kotlin wipes its answer once it has copied it, and Node
wipes the answer it read and the data key it sent. The older `hwWrap`,
`hwUnwrap`, `hwCommit` and `hwRing*` channels (`HardwareKeys.kt`) serve the
slot format and its ring; a room uses them only to open an older profile and
its ring before the move ("Migration of an old profile").

**The keys on Android.**

- `kh`: HMAC-SHA-256 in the TEE (not StrongBox, so it is fast), with no
  unlocked-device requirement, because a locked-screen tend and a
  first unlock after boot both need it. It gives the head tag, the cursor
  check, the draw tag and the block salt tag. `kh.make` makes it if it is
  missing (it never replaces one) and makes the unwrap decoy below at the
  same time; it is never made on a call that only reads, so a missing
  `kh` is an error, not a fresh key.
- History keys: AES-256-GCM, StrongBox when the phone has one, one per head
  slot, named `history-<16 hex>`. `history.wrap` takes the 24 ASCII bytes of
  the name and the 32-byte data key, makes the key and returns the envelope:
  the name, a 12-byte IV and the 48-byte ciphertext and tag, 84 bytes.
  `history.unwrap` makes two key lookups and exactly one decrypt for every
  envelope: it looks up the named key (or the never-made `decoy-delete` when
  the name is not a history name) and the decoy key; an envelope whose key
  is not there is decrypted under the decoy and fails its tag; a tag failure
  answers an empty value (`null` in Node), not an error. The Keystore's work
  must not depend on what the envelope holds. `history.delete` deletes the
  named key, or the never-made `decoy-delete` when the input is empty, so
  the store's "delete the alias this envelope names, unless it is the
  current one" is one Keystore delete in every case.
- Binding keys: HMAC-SHA-256, StrongBox when present, unlocked-device
  required, and per-use device authentication when the user turned it on.
  Binding id 0 is the older alias (`pin-binding`, or `pin-binding-auth` for
  a profile made with authentication); ids from 1 are `bind-<n>`.
  `bind.make` makes the key if it is missing and never replaces one.
  `ScreenLockAuth.bindEach` binds a list of ids in turn, asking for the
  device credential once for each id whose key needs it, and returns, per
  id, the MAC or that the key was invalidated; any other failure, a missing
  key included, ends the whole call.
- Deadline keys: `rk-<g>-<cls>-<slot>`, HMAC-SHA-256 in the TEE.
  `rk.key` answers `HMAC_rk("v1 deadline")`, so the key value never leaves
  the Keystore except as that tag. `rk.list` lists the names, `rk.make`
  makes one if it is missing, `rk.delete` deletes one.
- `all.delete` deletes every alias the app holds (the destroy path).
- `ring.delete` deletes every `ringkey-` alias, the keys the older ring
  was sealed under (`HardwareKeys`); `deleteRingAliases()` in Node. The
  migration calls it when it removes the old ring.

**Creating a room.** `judgeCreateKeys` asks whether `kh` and the binding
key exist before it makes either. A missing key is made only when nothing
could have used it: `kh` when no room exists, a binding key when no room
exists and (for id 0) no older profile slot is bound to it. Otherwise it
throws `DEVICE_KEY_MISSING` and makes nothing, because a fresh key would
answer differently from the lost one and every existing room would read
as damaged without saying why.

**Linux.** `linuxDeviceKeys({ machineId, clockNs })` gives the same
interface without a Keystore: the head tag and cursor check are core's
`linuxHeadTag` and `linuxCursorCheck`, the draw tag is empty, and the
block salt mixes `/etc/machine-id` (32 zeros when it can't be read or
has another shape) and the clock. `readBootId(read)` reads
`/proc/sys/kernel/random/boot_id`; a missing or malformed id throws an
`EIO`, so the room store's start returns `reboot`. On Linux no key lives
outside the data directory, so an erasure there is an overwrite and does not
hold against a copy of the directory taken earlier.

### Deadline keys (`src/session/deadlineKeys.js`)

The keys that let an expiring item open only until its deadline, over core's
`deadline.js` (mark, tend plan, cache). `createDeadlineKeys({ device, files,
now, monotonic, seenFloor })` → `{ tend({ headExists }), ask(cls, slot),
reset({ headExists }), effective(), forget, clear, cached }`; `device` is
`androidDeadlineDevice(bridge)` or `linuxDeadlineDevice(files)`.

- **The mark.** `ring-mark` holds the generation, the time the keys were
  last tended and, per class, the newest slot made. It is replaced whole
  (a `.tmp` written and synced, renamed, the directory synced).
- **The first mark after a move.** A fresh mark's time starts at the later
  of now and the old ring's highest time seen (`seenFloor`, from
  `linuxRoomDevice(dataDir, { oldRing })`: `ring.json`'s `seen`, or the
  sealed old ring's once `ring.json` is gone), so a clock set back across a
  move can't bring an old deadline back.
- **Mark before key.** For each key the tend makes, it first writes a mark
  that already counts that slot as made, then makes the key. A stop between
  the two leaves a mark that claims a key the device lacks, which reads as
  "gone" (the item has expired); the other order would leave a key the mark
  doesn't know, which a later tend would make a second time under the same
  name.
- **Order of a tend.** Read the mark and list the device's keys; delete the
  keys that are past their deadline or from another generation; make sure
  the Linux ring exists; write the mark if it changed; then mark and make
  each new key. A failed list makes the tend answer "not now" and change
  nothing. A failed write stops the tend and keeps the last mark written.
  A failed delete of one key is retried at the next tend. A failed make
  is skipped and that slot answers "gone" for good, as after a stop
  between its mark and its key: the mark already counts it, and making it
  later could give a second key under that name. Only I/O and Keystore
  errors (a code `E…` or `KEY_…`) are caught; anything else is a bug and
  is thrown.
- **Answers.** `ask` returns the key, `expired` (past the deadline by the
  mark's time, which only moves forward), `gone` (the mark says it was
  made and the device has no such key), or `not now` (no mark yet, or the
  device could not answer). Keys handed out are cached; `clear` wipes them.
  An `ask` made while a tend runs waits for it, so it never reads a mark
  that counts a key the tend has not made yet. A tend queues behind one
  already running.
- **The Linux ring.** `ring` holds one 128-byte cell per slot that can be
  live: for each class its grace slots, lead slots and the current one (hour
  79, day 31, week 10; 15,360 bytes). A cell is the generation (4 bytes),
  class (1), slot (8), key (32), SHA-256 of those 45 bytes, and random fill;
  a cell whose hash fails reads as empty. Slot `s` of a class lives at index
  `s mod count`. The file is made whole with random bytes. Making a key into
  a cell that still holds a live key of the same generation is refused
  (`EBUSY`); removing one writes random bytes over its cell and syncs.
- **`reset`** (queued behind a running tend) tends, writes a mark of the
  next generation with `createRingMark(g + 1)` keeping `seen`, and clears
  the cache. If `seen` is later than the clock, it then deletes every key of
  an older generation, lists the device's keys again, and only when every
  delete succeeded and none is left writes the mark once more with `seen` at
  the present. It ends with a tend, which deletes any older key left and
  makes the live slots' keys anew. Without a mark it throws
  `RingNotReadyError` and writes nothing.
- **Why the reset may move the time back.** `seen` keeps a deleted deadline
  from coming back when the clock is set back, and nothing but this reset,
  which the user confirms while unlocked, lowers it in a readable mark. Two
  things keep old items shut. A key is asked for under the mark's generation, so from the
  first write on no older key can be asked for; and the time moves back only
  after every older key is deleted, before the new generation has made one.
  The order holds across a stop: before the second write the mark still has
  the later time, and the next tend deletes what is left; after it no older
  key exists. If a key can't be deleted, the list fails or the second write
  fails before its rename, the later time stays: the reset has still destroyed
  the expiring items, contacts stay stranded, and the user can reset again.
  The reset doesn't apply `seenFloor`, which may hold the same wrong time.
- **A clock still wrong at the reset.** Still ahead, the later time stays, as
  a tend would set it. Behind, the new generation starts at that earlier
  time, and the first tend after the clock is corrected moves it forward and
  deletes what has passed.
- **`effective`** answers the time the tend last judged deadlines by (the
  mark's time moved on by the monotonic clock since), or the wall clock
  before any mark; the room unlock expires held keys by it.

Tests: `test/session/device-keys.test.mjs` (the bridge, envelopes, the
decoy, create judgement, the binding names, boot id, wiping),
`deadline-keys.test.mjs` (mark before key, a stop at every operation of a
tend on both platforms in three modes, a reset stopped or failing around its
writes and deletes, lost keys read as gone, an ask during a tend, the ring
layout) and `device-keys-teeth.test.mjs`, which runs those
checks against copies of the modules with one rule broken
(`test/helpers/deviceVariants.mjs`) and expects each to fail. The fake
Keystore is `fakeKeystoreBridge` in `test/helpers/roomKeys.mjs`; it plays
`DeviceKeys.kt`'s side of the channel, so the room store's tests run over
the real Node layer.

### Room unlock (`src/session/roomUnlock.js`, `roomState.js`, `roomDatabases.js`)

The unlock and create of a room, over the room store, the device keys and
the deadline keys. Rooms are the default on Linux and on Android with a
keystore, and a profile with a container stays in the slot format; "Rooms
beside slots" says how `openProfiles` reaches this unlock.

#### Interfaces of the room unlock

- `createRoomUnlock({ store, files, keys, deadlines, drivers, halves, kdf,
  random, clock, format, count, crypto, unboundBindingId })` → `{ start,
  afterScreen, bindingIds, attempt(pin, { bound }), taken(pin, { bound }),
  create({ pin, name, id, bound }), migrate, save(room, state, { newCells
  }), change, keepDuress, opens, remove, toggleBinding, bindingState,
  screenLock, ids, started, abandon, format }`. Most calls answer `{ screen
  }`, one of `ROOM_UNLOCK_SCREENS`; `attempt` adds the open `room` on
  `open`, `create` the new `id` on `created`. `deadlines` is
  `createDeadlineKeys(...)`; `clock` (seconds) replaces it in the tests.
  `count` passes through to core's operation counter.
- `start` runs the store's start and then the deadline tend. Any call made
  after a failure runs `start` again first, so no PIN is tried against a
  store whose last write may not have landed.
- A failure inside a call, the start's included (`RoomStoreError`,
  `DeviceKeyError` or an I/O error with a code), answers `error` and
  marks the start as due. A `RoomStateError` or core `RoomError` is a bug
  and is thrown; the caller checks a new room's name against the profile
  record's size before `create`.
- `afterScreen()` closes the database entries the last commit holds open.
  The caller must call it only once the screen, or the error line, is shown,
  and off the UI thread: a close can take time, which must not be part of
  the unlock's answer. The next call closes any left open first.

#### An attempt

Read every room. One scan in core's `scanRooms` derives `A`, the stretched
PIN, once for every room, a room whose head can't be read included (with a
zero salt and binding id 0), and trial-opens the records. No match answers
`wrong` and writes nothing. On a match the commit runs, in this order:

1. Draw the seed `D` from fresh randomness, `A`, the first 24 bytes of
   each current record and the device's draw tag.
2. `resync`, then `readStates`.
3. Make a fresh state (`genRoomSession`), then select in constant time: the
   fresh state when the room opens fresh (its duress PIN), else the stage
   copy while a pass is owed, else the region's. The fresh state must be
   made at every unlock.
4. Decode the selected bytes. If they do not open or decode the answer is
   `corrupt`, and nothing after step 2 has been written.
5. Expire held keys (`expireHeldKeys`, over core's `tombstoneSealedChain`):
   every contact's send and receive chains in every class are walked, empty
   entries over a dead chain, because the walk's length must not depend on
   what the state holds. It writes tombstones only and moves no chain
   cursor: a cursor's move costs a step per slot the chain lay unused, so it
   waits for the first advance after the screen.
6. Draw the next cell keys, the moved cell keys and the new session id,
   then the two records (`commitRecords`).
7. `store.commit`, whose database check is `checkRoomDatabases` (below).
8. Cells the pass could not open are marked damaged in one session save,
   and the answer is `corrupt`; the next unlock opens with those cells
   marked. Otherwise the answer is `open`.

The database entries the check opened stay open until `afterScreen`,
whatever the commit answered.

Every step's work, writes and order must not depend on which PIN was typed.

#### Create

Refused with `taken` when the PIN already opens a room (core's
`roomPinTaken`, the same derivations as an attempt). Then `judgeCreateKeys`,
the salt from the device's salt tag, `A`, a seed with zero nonces, and draws
for the session id, predecessor, region, position and `S` (labels
`ROOM_UNLOCK_LABELS`). The first state is a fresh state with the name given.
The room is bound under the screen-lock toggle's target, or under binding id
0 when no toggle was made ("The screen-lock toggle in a room").

#### The session state

`roomState.js`. Before the screen the unlock needs only the cell table, the
flags, the pending roots, the database salts and each contact's key chains;
everything else is read after the screen. So the state has two forms.
`packRoomSession(values)` gives the packed form, which
`encodePackedRoomSession` writes into core's room content and
`decodeRoomSession` returns; `openRoomSession(packed)` gives the values, and
only it parses JSON.

- A contact record is a fixed binary chain block (`ROOM_CHAIN_BLOCK_BYTES`:
  for `fsSend` and `fsReceive`, each class `h`, `d` and `w` as a flag byte,
  epoch and cursor as 8-byte signed integers, the chain key, the period key
  or zeros, the nonce and the held table; `roomChainBytes(cls)`), then the
  rest of the contact as length-prefixed JSON (`roomContactRestBytes()`). A
  chain that is not a sealed chain stays in the JSON. In the packed form
  every class of every direction holds `{ flag, chain }`, with an all-zero
  chain where the flag is 0, and the rest is the whole fixed area. The
  encode, the decode and the expiry of held keys must do the same work for
  an empty slot as for a sealed chain: the encode always writes the chain
  and then picks it or zeros by the flag (`ctSelect`), and the expiry walks
  every slot. A chain key or period key of the wrong length is refused when
  the contact is packed.
- Every other table (`ROOM_STREAM_TABLES`) and the container record are one
  stream each: length-prefixed JSON over the table's records in order
  (`roomStreamBytes(name)`), opaque before the screen.
- `deadlines` holds the pending-root table first (`ROOM_PENDING_ROOTS`
  entries of `ROOM_PENDING_ENTRY_BYTES`, 74: a state byte, the contact's
  index, the send and receive roots of 32 bytes each and the handshake time
  as 8 bytes; 4,736 bytes in all), filled from each contact's `pendingSeed`,
  which is kept out of the contact's JSON, and then the kept inbox in the
  rest of the section (`roomInboxRoom()`; its capacity `roomInboxBytes()`,
  44,066 bytes): a count (2 bytes), the dropped, expired and lost counts (4
  bytes each), then per entry the contact's index (1), the arrival (8), the
  length (2) and the sealed wire. An entry of a contact no longer present is
  dropped at the pack. The inbox never makes a save fail: the pack keeps the
  newest entries that fit the room and counts the rest, and any entry
  shorter than `ROOM_INBOX_MIN_WIRE_BYTES` (the shortest sealed wire, 29) or
  longer than 65,535, as dropped; the three counts stop at 2^32 - 1 instead
  of wrapping. The capacity is that of the session's own format
  (`unlock.format`). Before the screen the inbox stays raw bytes;
  `openRoomSession` parses it after.
- `databaseSalts` holds, per set, half and database file
  (`ROOM_DATABASE_FILES`), a started byte, a flag byte and a 16-byte salt.

The decode reads every chain block and copies every stream, whichever PIN
was typed: its work may follow the state's fixed size, never what it holds,
and nothing before the screen may parse JSON. A record or stream over its
room is `ROOM_RECORD_TOO_LARGE`, too many contacts `ROOM_TOO_MANY`, both
before any write. A stream that doesn't parse after the screen opens as
empty: the region is sealed, so only this code could have written it.
`genRoomSession(D, { drivers, halves, clock })` draws everything from `D`
under `ROOM_FRESH_LABELS` (no call to the system's randomness): 64 free
cells, the flags, an entry per half and driver for its identity (which the
driver makes after the open) with its database key, the history key, and the
profile with an empty name.

#### The database check

`roomDatabases.js`, `checkRoomDatabases`, part of every commit. A room has
two sets of database directories (`db/<id>/<set>/<half>`), and
`liveDatabaseSet(rho)` says which one is in use. The check lists every
directory, opens each entry read-only and holds it until `afterScreen`, and
reads the first 16 bytes of every database file present, in both sets.
The check then leaves the live set as the opened state records it, by each
half's salts, and writes the other set anew: the two database files as
64 KiB of keystream each under `D` (`dummyDatabaseBytes`). Each of the four
directories then gets `.v1-touch` made and unlinked, and a directory sync. A
failed call is a `STORAGE` error, a failed sync also sets the store's mark.

`recordDatabaseSalts` reads the salts of the live set's database files and
returns the salts table with them, for the caller to save once the drivers
have started their databases.

#### The drivers' databases in a room

A room session's `databaseOf(id)` gives a lane `{ dir, key }`: the absolute
half directory in the live set (`liveDatabaseSet(rho)`) and the half's
database key from the room state (drawn by `genRoomSession`, sealed with the
room). The engine passes it as the context's `database`. The check above is
the only place the salt rule runs: it has run in the same unlock before any
lane starts, so a driver opens what it finds there and repairs nothing.
After a lane's `start()`, whether it succeeded or threw (a start can fail
after the library made its files), the engine calls `databaseStarted()`,
which reads the live set's salts and marks the session dirty when they
differ from the recorded table, so a start that made or remade a database
file is recorded by the next batched commit. A lock commits it too. A read
that fails also marks the session dirty: the commit reads the salts again,
and a failure there is a failed save like any other (the session locks). The
files of a start that a stop cuts off before that commit are removed by the
next unlock. The tests are in `test/engine/room-databases.test.mjs`.

#### Tests of the room unlock

`test/session/room-unlock.test.mjs` covers create, open, a wrong PIN and
`taken`; `room-unlock-parity.test.mjs` the order of the file calls, key
calls and core work of an unlock, with one, two and three rooms;
`room-unlock-teeth.test.mjs` runs those checks against copies of the unlock
or the database check with one rule broken
(`test/helpers/roomUnlockVariants.mjs`), each expected to fail;
`room-unlock-paths.test.mjs` the database check, failures and the start
after them, damaged state and cells, a lost damage mark, an unreadable room
and the entries held until `afterScreen`; `room-state.test.mjs` the format,
its limits, the fresh state, the walk's length and that no cursor moves;
`room-unlock-crash.test.mjs` a stop at the commit's main writes and at
sampled operations, in three modes, judged by what each PIN then opens
(`ROOM_UNLOCK_CRASH_STOPS` sets the sample). The world is
`test/helpers/roomUnlockWorld.mjs` over the room store's fake disk.

### Room session (`src/session/roomSession.js`)

`makeRoomSession({ unlock, store, files, room, drivers, halves, layout,
ring, timers, onFailure, deadlines, oldRings })` turns an opened room into a
session with the shape of `makeSession`'s, so the engine and host need no
change. `openProfiles` calls it through the room side (below).

#### After the screen

It opens the packed state into values. A driver identity that is missing or
that its driver can't decode is made here, after the screen, and `fresh(id)`
says so. Contacts go through core's `createStore` over an in-memory backend
with no vault key (the room seals them), one contact per record;
`getHistoryKey` gives the profile's history key. A moved room's carried
chains are held beside the contacts, out of the store's view, packed back
into each carried record at every commit and converted by `convertCarried()`
(`carriedContacts` counts what is left; "Migration of an old profile",
"Carried chains").

#### Saves

A save changes memory and marks the session dirty. The first change starts a
timer of `ROOM_SAVE_BATCH_MS` (5 s); when it fires, one session commit
carries every change made since. A session commit records the live set's
database salts, packs the state and calls the unlock's `save`: it re-opens
the room's record and ends the session if its position, `M`, `slotP` or `vP`
differ from what this session last saved; it expires every held key at the
moment of sealing, so a deadline that passed inside the window is saved as a
tombstone; then it writes through the store's `sessionCommit` (`resync`, the
other state slot, new cells, the region sync, the head, the scrub and the
sync again). `flush()` runs a pending commit now; `lock()` commits a dirty
session once, then clears memory, and nothing writes after it. Commits, cell
calls, saves and the lock run on one queue, one at a time: a call made
before `lock()` is in the last commit, and one made after it is refused as
locked, never dropped. Clearing memory zeroes the cell keys, the waiting
blobs, the room's own keys and every `Uint8Array` directly in each identity
state (as the slot session's `lock` does), and drops the room's state, the
identities and every stream.

#### Failure ends the session

If any write, sync or key call of a session commit fails, or the re-opened
record differs, the session locks at once: memory is cleared, what changed
since the last commit is lost, and `onFailure({ code: 'SAVE_FAILED' })` is
called once. There is no retry. The unlock starts again before the next PIN.
The host shows "Couldn't save. Unlock again." ("Rooms beside slots", "A
failed save").

#### Cells

The region's cells are split in two halves (`roomCellKinds`): kept images,
then vault files. A blob is stored with a 4-byte length in a cell's blocks
(`roomCellRoom(layout)` bytes; a larger one is refused at the write with
`TOO_LARGE`). A session writes only a cell that is free in the last
committed state and in memory: a new image or vault file gets a fresh cell
key and is written by the next session commit; a removed one is freed in
memory and can't be written again until a commit has saved it free, and the
next full commit's pass overwrites it. So no referenced cell is ever
overwritten in a session. `claim` returns `null` when no image cell is
writable. A write to a cell the session neither claimed nor found free is
refused with `CELL_NOT_CLAIMED`, and the session stays open. A blob waiting
for its commit is read from memory.

#### Sizes

A save never fails for size: the limits apply where a change enters. History
is trimmed oldest first to its stream (`fitRoomHistory`); groups over their
stream are refused by `saveGroups`; a contact over its record first drops
its oldest replay-cache entries (`fitRoomContact`) and is otherwise refused
by the store call that made it; an identity whose table would pass its
stream is refused by `saveIdentity` with `TOO_LARGE`. A stored identity of a
driver this build lacks is kept as it is.

A room has no attached container (`container` is `null`). Changing PINs and
deleting the room are in "PINs and delete in a room" below.

Tests: `test/session/room-state.test.mjs` (no JSON parsed before the screen
and a fixed count of work, the chain block, the streams),
`room-session.test.mjs` (identities made after the screen, one commit per
window, what comes back after a lock, cells, held keys expired at save time,
a failed write, a changed record, the lock, the size rules, a new cell after
a commit, cell calls during a commit, a write to an unclaimed cell),
`room-session-teeth.test.mjs` (copies with one rule broken,
`test/helpers/roomSessionVariants.mjs`, each caught) and
`room-session-crash.test.mjs` (a stop at the region sync, the head write and
sampled operations of a session commit, in three modes: the room then holds
exactly the state before or after it, and every PIN still opens what it
opened; `ROOM_SESSION_CRASH_STOPS` sets the sample). Helpers:
`test/helpers/roomSessionWorld.mjs`, `roomSessionChecks.mjs`.

### PINs and delete in a room

A room session's `changeCredentials({ currentPin, normalPin, duressPin })`
and `destroy(pin, { stop })` keep the slot session's contract (a boolean;
`{ outcome: 'deleted' | 'reject' }`), so the host, the terminal and Android
need no room branch. They go through the room unlock's `change(room,
request)`, `opens(room, pin)` and `remove(room)`.

#### Change

In the session's queue: stop the batch timer, commit what is pending, then
`change`. It must run every check whatever the first one found: the current
PIN, stretched under this room's salt, against the session's `KEK` and `KC`
in constant time; each new PIN against every record of every room
(`roomPinTaken`) and every older-format slot (`scanProfiles`, passed in as
`slotTaken`); and the new Login PIN against the new Wipe PIN. Any failure is
one `false` with no write, which the host turns into its one refusal after
the wrong-PIN delay: the refusal must not say which check failed.

A change that passes is one full commit from disk with `keepOther` 1 for a
new Wipe PIN, the room's own for "keep" and 0 for "remove". A new Wipe PIN's
`S` gets the duress keys from its own stretch under the room's salt and a
fresh `M`, `rho` and fill of its own from the commit's seed `D` (labels `v1
duress M`, `v1 duress rho`, `v1 duress fill`). `M` rotates as on every full
commit. The session then takes the committed state as its own (cells,
contacts, history and the rest), zeroes the old keys it no longer uses and
carries on: the drivers keep running. Every session must offer the change
and do the same work and writes for it, whichever PIN opened the session.

The commit's database check runs with `keepLive`: it still rewrites the
set not in use but never deletes a file of the live set, since a driver
may have that database open, or may have just made it after the pending
salts were recorded.

#### When a change fails

`change` reports whether it reached the commit (`committing`). An error
before that (a slot or room file that can't be read) has written nothing:
the change throws and the session stays open. Once the commit has started,
the new head may be on disk, so the session locks as a failed save does
(`saveFailed`). A commit that wrote the new head and then found a damaged
cell (the unlock's `corrupt`) has changed the PINs: it answers `true` and
then locks, so the user unlocks with the new PIN. Any other failure after
that point throws, and the next unlock shows which PIN is in force. The PIN
copies the change derives are zeroed when it ends; the room's keys stay
until `adopt` replaces them.

#### Delete

`destroy` stretches the PIN under the room's salt and tries both records of
the current head, so the Login PIN and the Wipe PIN of a pair each delete
it. A wrong PIN is `reject` with no write. On a match it calls `stop`
outside the session's queue (the engine's stop saves through that queue),
then in the queue `store.remove`, whether or not the session locked or
failed a save while the engine stopped, since the PIN was accepted: the
room's directory is renamed to a `.tmp` name and removed by the `.tmp` rule
with its database tree. The session is then locked and wiped.

Tests: `test/session/room-credentials.test.mjs` (set, change and remove the
Wipe PIN with the session still saving, each refusal writing nothing, the
order of the work of a change and of a refusal, delete by either PIN, a
change that lands and then finds a damaged cell, an error before any write,
a lock while the engine stops for a delete) and
`test/desktop/host-rooms.test.mjs` (the host's change and New Identity over
a room).

#### Bound PINs

On Android a PIN reaches Node already bound by the Keystore, once per
binding id (`ScreenLockAuth.bindEach`). `attempt`, `taken`, `create`,
`change`, `opens` and `keepDuress` take `bound`, a map from binding id to
the bound secret (for `change`, one map each for `current`, `normal` and
`duress`), and stretch the secret for the id of the head they derive under.
Without a map (Linux) the PIN's bytes stand for every id; on Android
(`androidRoomDevice` gives `unboundBindingId: 0`), where the shell binds a
PIN under id 0 before it sends one, they stand for id 0 only. With a map, an
id it lacks gets 32 random bytes, so that derivation still runs and matches
nothing; it never falls back to the PIN's bytes, which would seal a record
no bound unlock could open. For the same reason a room moves only when the
map holds the target, and `create` answers `error` when it lacks the id it
would bind to. On Android the host's native PIN channels pass the map
("Android shell", "Rooms on Android"); `bindingIds()` names the ids to bind
("Rooms beside slots").

### The screen-lock toggle in a room (`src/session/roomBinding.js`)

Turning "ask for the screen lock at each unlock" on or off asks for no PIN.
The room unlock's `toggleBinding({ perUseAuth })` (through
`openProfiles().rooms.toggleBinding`) makes a binding key under a fresh id,
the smallest from 1 that no head, no earlier toggle and no target uses, with
or without per-use authentication, and records it as the target in
`room-binding` (35 bytes: a version byte, the target id, its authentication
flag and a 256-bit set of the ids toggles have made, replaced whole through
a `.tmp`). The file is written once before the key is made, listing the new
id, and once after, naming it the target, so a stop between the two leaves
an id the next start can prune and the old target in force. A damaged file
reads as no toggle: every room still opens under its own head's binding. A
toggle refuses (`error`) while any head is unreadable, since that head's
binding id is unknown. Linux has no binding keys and throws.

#### One change at a time

A toggle is pending while some room's head, or an older profile in `slots/`
(which binds under id 0), names an id other than the target (`bindingState({
oldSlots })`: the target, whether anything names it, and the pending ids).
With nothing pending a toggle goes forward as above, after first deleting
the key of every earlier toggle that is neither the target nor in a head, so
at most two binding keys exist; if one of those deletes fails it refuses
(`error`). With exactly one id pending the toggle goes back: it writes that
id as the target with the asked setting and makes no key, and the rooms
already moved become the pending ones; the start then deletes the unused key
as above. With more than one pending (only a damaged file can name a third)
it refuses (`pending`, thrown as `TOGGLE_PENDING`).
`openProfiles().rooms.screenLockState()` gives the switch its state: `on`
(the target's setting, or `pin-binding.json`'s for id 0), `pending`,
`toggles` (forward or back is possible) and, while a move is pending and no
room is on the target yet, `newBindingId`.

#### Moving a room

Each room moves at its own next unlock. While any readable head's binding id
differs from the target, every attempt derives twice for every room: once
under the head's binding and salt (the match) and once under the target with
a fresh salt (`saltTag` over 32 random bytes and the room's id). Rooms
already on the target derive the second time too and drop it: the work must
follow the device's state only, never which PIN was typed. A match in a room
still on an old binding is one full commit that writes the new salt and the
target id into the head, with new records under the second derivation's
keys, `keepOther` 0 and `S` fresh (core's `commitRecords` draws it whenever
`keepOther` is 0). The record of the room's Wipe PIN is gone with that,
because it can only be made again from the PIN itself: until the user types
the Wipe PIN once more, it opens nothing. The regions are re-sealed as at
every full commit (`M` rotates). The head write is the commit point: a stop
before it leaves the room on the old binding, to move at the next unlock.

The state's 16 bytes of `flags` go out in the same commit, so a kill before
the screen can't lose them. What a move writes there must not depend on
which PIN was typed.

#### The one-time screen

After a move the app asks once for the Wipe PIN, so that it can be kept. It
must ask after every move, whichever PIN was typed and whether or not the
room had a Wipe PIN. The move hands the session `restore`, in memory only:
the old salt, the old binding id and 32 bytes to compare with. `keepDuress({
pin, bound })` checks that the PIN is free (rooms and older slots), then
stretches it under the old binding and salt and compares its `KEK` with
`restore.KEK` in constant time; every check must run every time, and any
failure is one `false` with no write. A match is one full commit in the
session with the PIN's keys under the room's new salt as the Wipe PIN and
`keepOther` 1. `skipDuress()` drops `restore`; so do a lock and a failed
save. The old binding key is still on the device while the screen is up:
pruning runs at the first start of a process only, not when the unlock
restarts after a failure. Setting or removing the Wipe PIN through the PINs
form also ends the ask.

In the desktop app the question comes after unlock, before the chats, with
Skip and Keep. `profile:keep-wipe-pin` takes `{ pin }` (a refusal waits the
wrong-PIN delay and answers `false`) or `{ skip: true }`. On Android it is a
native PIN channel; an empty secret means skip. The terminal asks the same
question after every unlock that moved a profile (`askKeepWipePin` in
`terminal/run.js`: the same text, an empty entry skips, a wrong one waits
the same delay and asks again). Every front end has to ask, or a profile
first opened there after a move loses its Wipe PIN without a word. The words
are in `src/text/credentials.js`. Apart from this question, no screen may
bring up the Wipe PIN before the user opens its settings.

#### Old keys

Each start, before the PIN screen, deletes every binding key a toggle made
that is neither the target nor in any head, and drops it from the file; it
skips this while a head is unreadable. A delete or a file write that fails
is retried at the next start and doesn't stop this one. `create` makes a
missing target key with the toggle's authentication setting. Id 0
(`pin-binding`) is never deleted here: older-format profiles use it, and so
does a room that moved under id 0. The migration leaves it, and
`pin-binding.json`, which still picks `pin-binding` or `pin-binding-auth`
for id 0. A room never unlocked keeps its old key on the device, and every
attempt keeps deriving twice, until it moves.

Tests: `test/session/room-binding.test.mjs` over the fake Keystore (toggles
and ids, the move and its salt, the question after a move and its refusals,
the derivations while a room waits to move, pruning, create under the
target, a damaged file, a Wipe PIN set, removed or kept after a move, bound
secrets without the target, no prune on a restart inside the process),
`test/desktop/host-rooms.test.mjs` and
`test/desktop/renderer-wipe-pin.test.mjs`.

### Rooms beside slots (`src/session/roomProfiles.js`)

`openProfiles` opens rooms beside the older `slots/` profiles; an older
profile's PIN moves it into a room (see "Migration of an old profile"). Its
room side is `createRoomProfiles({ files, keys, deadlines, bootId, drivers,
halves, kdf })` → `{ start, ready, tend, attempt, taken, create, migrate,
present, listed, toggleBinding, screenLock, screenLockState, bindingIds }`,
over the room store and the room unlock. On Linux without `hardware` (the
desktop and the terminal) it is on with `linuxRoomDevice(dataDir)`:
`nodeRoomFiles` at the data directory, `linuxDeviceKeys` over
`/etc/machine-id`, the deadline keys in `ring` and `ring-mark`, and the boot
id. On Android it is on when `openProfiles` gets both `hardware` and
`keystore` (the typed `hwKey` channel), with `androidRoomDevice(dataDir, {
keystore, oldRing })`: `nodeRoomFiles`, `androidRoomKeys` over the channel
(binding id 0's alias picked by `pin-binding.json` at each call), the
deadline keys in the Keystore (`androidDeadlineDevice`) and the boot id.
`hardware` alone leaves it off. `openProfiles({ rooms })` takes the parts
for the suite, as it takes `kdf`; `rooms: false` turns it off.

#### The ids to bind

`bindingIds()` (on `openProfiles()`; `app:state` field `bindingIds` when
rooms are on and the host has the Keystore channel) lists the binding ids a
front end binds the PIN under before an attempt: the id of every current
head when rooms exist, else the toggle's target (0 without a `room-binding`
file), and 0 too while `slots/` holds an older profile, which binds under
id 0. Sorted, no repeats, at most `MAX_BINDING_IDS` (4) through the host. It
never throws and is never empty: a start that fails or is refused lists the
toggle's target. The host asks it in its own queue, and only while locked
for `app:state`; the native screens that take a PIN while unlocked ask
`profile:binding-ids` (native credentials only), which answers the same at
any time. Both add `newBindingId` while a move is pending and no room is on
the target yet: a bind under that id may fail without ending the attempt
(the room then opens on its old binding and stays pending). While the open
session asks to keep the Wipe PIN, `profile:binding-ids` also lists the old
binding id the move handed over in `restore` (the session's
`keepBindingId`), so the keep screen binds the PIN under the id the check
stretches it under. A session opened with the Wipe PIN holds the same
`restore` id, so the list is the same whichever PIN opened it.

#### Dormant until `rooms/` exists

Without that directory the room side does no work at all: no start, no
failure mark, no deadline tend, no file opened. A device with only older
profiles behaves as before. The deadline tend runs only after a start that
was ready (`unlock.started`): a start refused for the failure mark or for
space, or one owed after a failure, tends nothing, so the mark's rule that
nothing is written or deleted holds for the keys too, and the tend never
reads "no head" from an empty id list. `listed()` names the rooms on disk
when the start was refused, so a device whose only profiles are rooms never
shows the first-run screen; its create and unlock both meet the refusal.

#### Both scans on every attempt

`unlockBoth`: the older scan runs first and only reads; then the room
attempt runs, and it writes only on a match. A room match opens the room
session; a room refusal is thrown; otherwise an older match opens its slot,
or, for a profile without a container, moves it into a room first; and no
match is a reject. Both scans must run on every attempt, and the work in
each must not depend on which PIN was typed. A PIN can't open both formats:
a room's create refuses a PIN an older profile takes, and an older create or
PIN change refuses a PIN a room takes (`taken`, the room check without a
commit). A refused create must run both checks, every PIN through the room
check and through the older scan: the refusal must not say which format
holds the PIN.

#### What the host sees

`unlock(pin)` still answers `{ outcome, session }`. A room's `outcome` is
`open` or `reject`, and the host may read only `reject`. A
room refusal is a `RoomUnlockError`. Its code names a state of the device
or of the stored room, the same whichever of a room's PINs was typed; it is
not an answer that no PIN matched: `STORAGE_RESTART` (a sync failed in this boot: only a restart
ends it), `STORAGE_UNWRITABLE`, `CORRUPT` (the room's own state didn't open)
and `UNLOCK_ERROR` (a failure between the match and the screen, or a room
session that can't be made after the commit: its keys are wiped; either way
the start's work runs again before the next PIN). Once `rooms/` exists, a
start that can't go on refuses every PIN, older profiles' included, because
no PIN can be checked against the rooms. The host waits the wrong-PIN delay
and shows one sentence per code (`roomUnlockText`), on unlock and on create;
the terminal prints it and gives the try back.

#### A failed save

A room session that fails a save calls its `onSaveFailed` listeners once and
has already locked itself; a listener added after the failure hears it at
once, so a failure before a front end listens is not lost. The host watches
the session from the start of `begin` to the next unlock: a failure while it
locks (the lock's own commit) still sets the flag and sends the event, and a
failure while `begin` waits (tor's start) starts no engine and locks once
`begin` ends. Otherwise the host locks (engine stopped, session dropped),
sends the event `saveFailed`, and `app:state` carries `saveFailed: true`
until the next unlock or create, so the unlock screen shows "Couldn't save.
Unlock again." after the renderer reloads. The terminal ends the chat with
that line and returns to the PIN prompt.

#### A network that can't start

When the engine can't start after an unlock or a create, when the device's
network switches can't be written after a create, or when a lock arrives
while tor is still starting, the host must wait for the session's lock to
end before it answers. A room's lock is a commit, and the room unlock
doesn't queue behind a session's commit: an unlock that read the room while
that commit was still writing would find a damaged state and answer
`CORRUPT` for a room that is whole.

#### Create with rooms on

`create` makes a room with one PIN and opens it with that PIN, unless it is
given a container, which makes a slot profile; `room: false` asks for a slot
without one. A room session has `ring: null` and carries the deadline keys
as `session.deadlines`. A create that brings a duress PIN and no container
is refused (`CREATE_WITH_DURESS`) before it writes anything: it would make a
slot profile that moves into a room at its next unlock and loses the duress
PIN there unless it is typed again. A room gets its Wipe PIN from inside a
session. The container stays out of rooms, and a container profile may still
bring a duress PIN.

Tests: `test/session/room-profiles.test.mjs` (a room through `openProfiles`,
a wrong PIN writes nothing, both formats on one device, a failed save, a
failed sync, a device without rooms, the order of the scans and copies with
it broken, `test/helpers/roomProfilesVariants.mjs`, a late listener, no tend
while refused, the refused device's list, both create checks, a PIN change,
a session that can't be made), `duress-parity.test.mjs` (the order of an
unlock's room calls and core work through `openProfiles`, over one and three
rooms beside an older profile, and an unlock copy with a rule broken),
`test/desktop/host-rooms.test.mjs` (the host over both formats, its refusal
sentences and their delay, `saveFailed` on a timer, during a lock and during
`begin`, a network that can't start, a lock while tor starts),
`renderer-save-failed.test.mjs` and the terminal's `chat` and `unlockByPin`
tests. Helper: `test/helpers/roomProfilesWorld.mjs`.

### Migration of an old profile (`src/session/migrate.js`)

With rooms on, a PIN that opens an older-format profile without a container
moves that profile into a room in place, then opens the room. The normal PIN
carries the profile over; the duress PIN makes a fresh room and destroys the
keys of what the profile held. A container profile stays in the older format
(its `container` field is public in the slot). The rule for a move is the
rule for an unlock: up to the one-time screen, its work, writes, key calls,
order and time must not depend on which PIN was typed.

#### Before the PIN's result is used

The old open runs in memory: the envelope, every identity record (none is
made), history, groups, the vault index, and the in-memory store in which
the contacts are read. Nothing is written. All of it must run for every PIN.
The deadline keys are asked a fixed number of times: for each lifetime
class, every slot from `slotAt(effective) - grace` through
`slotAt(effective) + lead` (grace + lead + 1 asks per class). The image
remask uses only the answers so fetched; a slot whose deadline passed has no
key and its image moves without one. A window with a not-now answer is asked
once more after one tend of the deadline keys: the last tend ran up to a
minute before (the 60 s timer, or the room start), and when a 10-minute slot
boundary has passed since, the window's last lead slot has no key yet. The
tend and the second ask may depend on the time only, never on the PIN. An
answer of "not now" on the second ask (the device's key store can't answer
yet) refuses the move: every slot must still be asked, the unlock ends with
the error line whichever PIN was typed, nothing is written, and the next
unlock tries again. A not-now answer is never stored as gone. An unwrap of
the old slot's envelope, or of the old ring, that the key store didn't
answer refuses the move in the same way ("Hardware envelope", "Key ring").

#### What moves, and what is left out

What moves with the normal PIN:

- the history: text and the keys of its images, remasked under the room's
  deadline keys;
- the Vault index;
- contacts, each through core's drop-only `upgradeLegacyContact`, one call
  per contact record of the room, the records without a contact included, on
  a dummy (counted as `MIGRATION_WORK.upgrade`). A contact from before v6
  keeps no keys and gets its identity in the engine's `start`; ring-masked
  legacy chains of a v6 contact are carried in place ("Carried chains"
  below);
- identities: the stored identity and its database key, made only after the
  screen when none was stored;
- devices, groups, the profile name and the history key.

The room state is fitted as a whole before it is encoded, with the encoder's
own limits: a move must never fail because of what the profile holds. The
history is fitted first and only its kept images move; the Vault index is
fitted before its cells move, so no cell stays referenced by an entry that
was dropped; each contact must fit its record and pack (its replay cache
trimmed oldest first), with a well-formed pending seed, and at most 64 move;
the identities are fitted together, the largest moved one replaced by the
fresh entry until the list fits; groups and devices keep a prefix that fits;
a name that doesn't fit the profile record is left out. A cell file of the
wrong size is not read and its images or files don't move. Image and vault
cells must be read whole at every move, and written as the room's cell
blocks in its live region. The database salts of the live set are read from
the first 16 bytes of each main database file of a half that was started.

What was left out is returned as `session.notMoved` (`{ contacts: [names],
identities, images, vaultFiles, groups, devices, name, cellFiles }`, in
memory only) and shown after the one-time screen (host `notMoved` in the
overview, `profile:not-moved-seen` to clear it; renderer and terminal
`showNotMoved`). Whether a cell file of the wrong size is listed must not
depend on which PIN was typed.

#### Fixed work up to the screen

The steps below run a fixed count, with a dummy where the content has
nothing:

- 32 ring unmaskings, one per old image cell;
- 64 cell opens at the full cell size (a referenced cell's open fails like a
  dummy's; only its blob, cut to its recorded length, is kept);
- one remask per image cell of the room (moved images first, then other
  masked images, newest first; a masked image beyond that count keeps no key
  and is listed);
- two chain-set carries for each of the room's 64 contact records (the dummy
  chains are seeded once per move under a fresh ring and stay in memory, and
  a record without a contact must be written as an empty one);
- one fit and pack per contact record;
- a fixed count of random draws.

Don't make any of these follow the content or the PIN. The counts reach the
work tally (`count`) as `MIGRATION_WORK` kinds, each tied to its call, so
the tests compare them with core's own tally. The padding is sized for a
profile with 64 contacts. The time of a move has a test of its own,
`npm run test:room-migrate-timing-slow`, outside `npm test`; run it after a
change here. `createRoomProfiles` takes `migratedContacts` (default 64) only
so the fake-disk crash tests can pad fewer records; every product path uses
the default.

#### Carried chains

No chain is converted before the screen. Each old ring-masked chain is
copied into the contact record's chain block as it is, flagged carried (flag
2; 0 absent, 1 sealed): its epoch, its nonce, its cursor at `epoch + lead`,
its chain and period keys, and one held row per slot of the record's table.
A slot whose old masked key exists and has not passed its deadline holds
that 32-byte masked key in a row of state 3 (masked); every other row is
dead. A chain already sealed keeps flag 1. The room's state is no larger
than the converted one, and the copy must be the same fixed work for every
record (`carriedClassChains` in `src/session/carriedChains.js`). Every save
tombstones a carried row whose slot passed its deadline (`expireHeldKeys`
walks every flag), like a sealed one.

A plain legacy chain (one not masked under the ring: a pre-held chain with
its past keys still in the chain key, or a chain seeded without a ring) can
still be in an old profile: such a chain is rebound to the ring only at its
first advance. It is carried with every row dead, the cursor at its epoch,
and its chain key kept, so new keys still derive; its past slots are lost,
which costs nothing in practice because an unadvanced chain's slots are
past their deadline long before such a profile is moved.

After the screen the room session converts the carried chains, one contact
at a time (`convertCarried`, started by the engine's first deadline tend,
and again on each tend until none is left). A front end holds that first
tend until the unlock has answered (`mintLater`, "Contacts made before v6").
Neither `roomProfiles.attempt` nor `migrate` may start it: both run inside
the unlock, and none of the conversion's ring reads, deadline-key asks
(Keystore calls on Android) and chain work may come before the unlock has
answered. The old ring's keys are the conversion's source: `ring.json` while
it exists, and the sealed old ring (below) after it (`oldRings` in
`roomProfiles.js`). Each masked row records the id of the ring that masked
it in its spare 16 bytes (a 49-byte row holds a 32-byte key), and a chain
converts only under the ring of that id; a row whose ring is not there
converts as dead. A `ring.json` made after the last move (by an older-format
profile with a container) has a new id, so it never unmasks a carried row.
The deadline keys are asked through the session's `deadlines`. A conversion
is computed outside the commit queue and lands inside it only if the contact
still carries the same chains (compare-and-set): a contact deleted or reset
meanwhile drops its carried chains. A store call reads and saves the contact
list inside the same queue, so a list read before a conversion can't be
saved over it. A key store that answers not now, any other failure (an
unreadable clock, a ring that can't be read) and any error but a malformed
carried chain (`CarriedChainError`) leave the contact carried for a later
try. Only a contact whose carried chains are malformed keeps its keys and
loses its chains. A stop before the conversion's commit leaves the carried
block, and the next unlock converts again; a deadline that passed meanwhile
has killed that row.

Until it is converted a carried contact is open in memory with no chains
and a carried pending seed, so every message path answers not now: sending,
receiving and the kept inbox (a wire stays kept and opens after the
conversion), media, and the engine's pending-seed pass skips it.

#### The database files are hard-linked, not renamed

The old names `db/<id>{,-tor}{_chat,_agent}.db{,-wal,-shm,-journal}` that
exist are linked into the live set of the room's `.tmp` directory before the
rename puts the room in place. Until the rename the old profile is whole and
a stop leaves a `.tmp` the next start removes (with its `db/<id>` tree);
after the rename the room opens and the old names are only extra links.
Every move must link them, whichever PIN was typed; the commit of the unlock
that follows runs "The database check" on them.

#### A link that fails is a copy

`linkOrCopy` in `roomStore.js`. Some file systems have no hard links
(`EPERM`, `ENOTSUP`, `EXDEV`). On any I/O error from `link` other than
`ENOENT` and `EEXIST` the file is copied instead: a new file made
exclusively, written in `COPY_CHUNK_BYTES` (1 MiB) chunks and `fdatasync`ed
before the next file; whether a move copies must not depend on which PIN was
typed. The old names are still unlinked at the end of the move, so the copy
never leaves two live copies after the move. A failed copy ends the unlock
like a failed link; the `.tmp` and its partial file go at the next start.

#### Removing the old names

After the room is created the old cell files and database names are
unlinked, their directories synced, and the slot file `slots/<id>` last, its
directory synced after it. An unlink that fails ends the unlock with the
error line, whichever PIN was typed, like any failure between the PIN and
the screen: the slot file stays, and the start's work runs again in the same
process before the next PIN is taken (`openProfiles`' unlock starts the room
side before it scans the slots). Every start (inside the room store's start,
after the `.tmp` rule) finishes the removal for each room whose `slots/<id>`
still exists, strictly, so the old slot never answers a PIN beside its room.
Once `slots/` holds no entry the old ring files (on Android first every
`ringkey-` alias, then `rekey-journal.json`, then `ring.json` last) are
removed the same way, and repeated on each start and each room tend until
they are gone. While rooms are on, the old ring is tended only while
`slots/` has an entry or `ring.json` is still there (a seal that keeps
failing holds it, and its keys must still go at their deadlines;
`oldRingTendDue`), so the tend never makes `ring.json` again. An
older-format profile made while rooms are on (one with a container) tends
the ring as soon as its slot exists, before its session masks anything, so
its ring is on disk even when it is the first old profile.

#### The move on Android

The old open goes through the hardware envelope: the slot's document is
opened with `createEnvelope(hardware)` and the envelope forgotten at once
(no Keystore write), and the history opened with the same `hardware`. The
Keystore calls and their order must not depend on which PIN was typed. The
old ring is opened before the PIN screen through its `ringkey-` key, and the
seal takes the ring so opened (`createRoomProfiles({ sealSource })`), never
`ring.json`'s bytes, which on Android are sealed. The removal of the old
names also deletes the moved slot's `history-` alias, read from the slot's
envelope before the slot is unlinked: after the old names and before the
syncs, one Keystore delete per moved slot (the never-made `decoy-delete`
when the slot can't be read). A stop between the delete and the slot's
unlink leaves the slot, and the next start's removal deletes its alias
again, which finds nothing and goes on. A failed delete ends the unlock like
a failed unlink. The old ring's removal deletes every `ringkey-` alias after
the seal and before `rekey-journal.json`; a failed delete leaves the ring
files, the unlock goes on, and the next start or tend tries again. A ring
tend that runs between that delete and the unlink of `ring.json` can leave
at most one orphan `ringkey-` alias, which seals nothing still on disk. A
stop in that same window leaves a `ring.json` no key opens: the next start
opens a fresh ring in its place, whose id differs from the sealed file's, so
the seal is refused (`SEALED_RING_HELD`) and `ring.json` stays until the
sealed file has no live cell, as for any ring made after a move; the keys
are already in the sealed file. On Linux the seal still reads `ring.json`'s
bytes. The move must not delete the `history-` alias inside an older `hw: 1`
history record: its name is in the ciphertext, so the delete would depend on
what the unlock could open. With a bound map the room is made under the
toggle's target when the map holds it, else under id 0 (the PIN is always
bound under 0 while old slots exist), so a phone whose screen-lock check
fails at the move still moves. `pin-binding.json` and the id 0 key stay.

#### The sealed old ring

`src/session/sealedOldRing.js`; core `js/lib/sealedRing.js` and core
`REFINEMENTS.md` §36. Before `ring.json` is unlinked its live keys are
sealed into `ring-sealed`, one public file of fixed size (8305 bytes, 120
cells) beside it, each key under the deadline key of its own class and slot:
a key opens until that slot's deadline, as in the ring, and not after. The
file is written as a `.tmp`, synced, renamed and the directory synced, all
before the unlink. The removal runs in three places: at the end of a move
(after the old names, before the screen; it may depend only on `ring.json`
and the deadline keys, never on the PIN); at every start; and at every room
tend, which follows the deadline tend. With the real deadline keys the
start's seal is refused, because no key answers before the first tend, so in
practice the first tend seals. One queue runs the start's work, the removals
and the sealed file's own removal one at a time. A seal that a deadline key
refuses "not now", or that can't write, leaves `ring.json` in place and the
unlock goes on; the next start or tend tries again. The seal counts a key
live by the later of the deadline keys' time and the ring's own `seen`.
Without `rooms/` nothing can be carried, so the ring is unlinked without a
seal. A `ring.json` whose id differs from a sealed file that still has a
live cell is not sealed over it: the seal is refused (`SEALED_RING_HELD`)
and `ring.json` stays, tended, until that file has no live cell, then it is
sealed and removed as usual. Such a ring was made after the last move and
normally masks nothing carried, but an old profile made under it and moved
meanwhile would need it. The room tend removes the sealed file once every
cell's deadline has passed, at most about ten days after the seal, and only
a file it read as dead: a seal that lands between its read and its unlink
stays. `ring.json` itself stays until `slots/` holds no entry, because an
older-format profile with a container, and every old profile not yet moved,
still uses it.

#### When a move fails

Any error while the room's content is built from the old profile (a key that
doesn't decode, a record of the wrong shape) must end the unlock with the
same error line as a storage failure, whichever PIN was typed, and the
start's work runs before the next PIN; nothing has been written by then, so
the old profile stays whole. The old-ring removal syncs every directory it
unlinked in, so `rekey-journal.json` is removed durably also when
`ring.json` is already gone. Two moves of one profile can't run in two
processes, because `openProfiles` holds the data directory's lock for its
lifetime; two unlocks at once in one process move it once, and the second
ends in the error line when its rename meets the room already in place.

#### The one-time screen of a move

A move asks once for the old Wipe PIN, as a screen-lock move does ("The
one-time screen" under "The screen-lock toggle in a room"), and has to ask
whichever PIN was typed. `room.restore` is `{ old: true, salt, kdf, hash }`:
the old slot's salt and KDF and a 32-byte value to compare with
(`oldRestore` in `migrate.js`). The PIN entered on the screen is derived
with that salt and KDF and compared in constant time; a match makes it the
room's duress PIN. The comparison must cost the same whatever the value is.
The screen is the existing keep-Wipe-PIN path (`keepWipePin` in the host and
renderer); its text says that the old Wipe PIN wipes nothing until it is
entered again.

What doesn't move: settings outside the profile (autolock), and the older
ring's keys beyond the fixed window.

#### Tests of the migration

- `test/session/room-migrate.test.mjs`: what a move keeps, the PBKDF2
  fixture, the one-time screen with keep, skip and a refusal, a container
  profile, two profiles and the ring, 64 contacts at their caps, an Argon2id
  profile, two unlocks at once, the order of a move's calls, the 64 cell
  reads on a real disk, a failed unlink that ends the unlock and is finished
  before the next PIN and by the next start, the ring's removal retried, a
  cell too big, a short database file.
- `test/session/room-migrate-crash.test.mjs`, over the fake disk: the order
  of the calls and of the core work over several seeds, a full profile of 64
  capped contacts with masked chains and image and its fixed counts and
  deadline asks, a failed link then the PIN again in one process, the orders
  of the ring's removal, the old names and the link syncs, the strict start,
  sampled stops, stops just after the first link and the slot unlink, and
  one broken copy per rule from `test/helpers/roomMigrateVariants.mjs`.
- `test/session/room-migrate-state.test.mjs`: a profile over every limit
  encodes, lists what was left out and leaves no orphan cell.
- `test/session/room-migrate-carry.test.mjs`: the carried chains, their
  conversion and the sealed old ring.
- `test/desktop/host-rooms.test.mjs` and
  `test/desktop/renderer-wipe-pin.test.mjs`: the question after a move, its
  delay and its text, and the list of what was left out.

`npm run test:room-migrate-slow` stops at every operation of a move in each
crash mode, outside `npm test`. Helpers:
`test/helpers/roomMigrateWorld.mjs`, `roomMigrateFake.mjs`.

## Bundled tor (`src/tor/bundled.js`)

A brand may ship the Tor Project's own `tor` and `lyrebird` binaries, and
the launcher then runs tor itself instead of asking for a SOCKS proxy that
is already there. This module only builds the command and runs the process.
The host decides when (see "Host").

Interfaces:

- `torCommand({ files, dataDir, port, pid, settings, bridges, pasted, env })` →
  `{ file, args, env, stdin }`, pure. `files` is `{ tor, lyrebird, libDir }`
  (absolute paths; `libDir` is null where the binary is self-contained, as on
  Android). `settings` is `{ provider, bridge, keepState }`; `bridges` is
  `{ obfs4: [line…], snowflake: [line…] }`; `pasted` (default `[]`) is the
  holder's `lines()`. `stdin` is the whole configuration; `args` are
  `['-f', '-', '--defaults-torrc', <torrc-defaults>]`.
- `createBundledTor({ files, dataDir, port, pickPort, readSettings, bridges,
  pastedBridges, spawn, pid, probe, env, startTimeoutMs, bootstrapTimeoutMs,
  stopTimeoutMs, probeEveryMs, stallMs, now })` → `{ start(), stop(),
  restart(), status(), onExit(listener) }`. `pastedBridges` defaults to an
  empty holder. `start()` reads the settings and the held lines, prepares
  the directories, spawns tor, writes the configuration to its stdin and
  ends it before the first probe; it resolves when the SOCKS port accepts a
  connection and tor has reported Bootstrapped 100%, and rejects, with the
  child ended, when tor exits first, the stdin write fails or the port stays
  closed for 60 s. It waits for bootstrap because the host starts the engine
  as soon as it resolves: a driver that connects through a port tor has
  opened but not finished bootstrapping fails its first attempts, and its
  retry backoff can outlast tor's bootstrap, which would leave the app on
  "Connecting" until the next unlock. If bootstrap is not done after 30 s,
  `start()` resolves anyway and leaves tor running, so a slow bridge is not
  killed. The unlock waits for it inside the host's serial queue, so a
  `session:lock` that arrives meanwhile stops tor first: the wait ends, the
  unlock refuses with `locked`, no driver opens and the session stays
  locked. `app:state` reports unlocked only after the wait. A second
  `start()` while one runs spawns nothing. `stop()` sends SIGTERM, then
  SIGKILL after 5 s, then clears (below). `status()` is `{ running, port,
  bootstrap, versionWarning, stalled, restarts, bridge }`.
- **Stalls and the restart.** With bridges, tor can sit below 100% for many
  minutes on retry waits it holds only in memory (a failed bridge is retried
  after 10 min, a silent directory connection is dropped after 5); a restart
  clears them, and no client option shortens them safely. `status().stalled`
  is true while tor runs below 100% and either `stallMs` (`TOR_STALL_MS`,
  120 s) has passed since launch or since the last "Bootstrapped" line with
  a higher percentage, or tor has written `[warn] Problem bootstrapping.`
  (tor writes that line at warn level only once problems pile up, and an
  idle stall writes nothing, hence the clock). `now` drives only that clock.
  `restart({ bridge })` (`TOR_RETRY_BRIDGES`: `same`, `none`, `obfs4`,
  `snowflake`) waits for a start still running, ends the child and starts
  tor again **on a fresh port** (`pickPort` again), so the drivers built for
  the old port are no longer valid: the host stops the engine before it
  calls `restart()` and rebuilds the Tor half after it ("When tor runs
  (host)"). It also runs after tor has exited by itself, as long as no
  `stop()` came in between; after a `stop()` or before a `start()` it
  rejects. A restart is not a start: it never empties the data directory,
  even with `keepState: false`, which applies once per `start()`, and it
  keeps `tor/session` while the run still uses pasted lines. A bridge other
  than `same` is a session override: it replaces the saved bridge and
  ignores the held lines for the runs that follow, without touching
  `tor.json` or the holder. `stop()` and the next `start()` end it and set
  `restarts` back to 0. A `stop()` during a restart wins: the restart
  rejects and spawns nothing. `status().bridge` is the kind in use (`none`,
  `obfs4`, `snowflake`, or `given` for pasted lines), `null` when stopped.
- **An exit nobody asked for.** `onExit(listener)` sets the one listener
  that is called, with nothing, when a child that had finished starting
  exits without a `stop()` or `restart()` having ended it. An exit during
  `start()` or `restart()` is not reported: that call rejects instead.
  `status().running` is already false when the listener runs.
- **The host's stall watch.** Once `tor.start()` has resolved in `begin()`,
  on the line both branches reach, the host reads `tor.status()` every
  `torStallCheckMs` (`TOR_STALL_CHECK_MS`, 5 s). It ends at 100%, when tor
  is not running, and first thing in `lock()` and `lockNow()`, so no watch
  runs while locked, not even while tor is held for notices. On the first
  stall (`restarts === 0`) it reopens the Tor half once (below) and ends.
  When the engine started while tor was below 100% (the 30 s wait ran
  out), the watch reopens the Tor half once tor reaches 100%, keeping tor
  as it is: the drivers' first attempts went to a tor that could not build
  circuits yet, and their retry backoff can outlast the bootstrap (the Tox
  driver adds its bootstrap nodes only when it opens), which left
  "Connecting" with no percentage until the next unlock. An engine started
  at 100% is not reopened.
  Its only inputs are tor's output and the clock, never the unlock outcome,
  and it writes nothing outside tor's own directory
  (`test/desktop/host-tor.test.mjs`). `chat:overview`'s `network` adds
  `torBridge` (the bridge tor runs with: `none`, `obfs4`, `snowflake` or
  `given`) whenever the bundled tor reports one, and `torStalled: true`
  while `stalled && restarts >= 1`: the renderer's hint. Channel `tor:retry`
  (`{ bridge }` from `TOR_RETRY_BRIDGES` → `true`) refuses with `locked`
  without a session and with `invalid request` without a bundled tor, off
  the Tor half or for another bridge. It starts reopening the Tor half with
  `{ bridge }` and answers at once. The wait for `tor.restart()` is not
  inside the host's serial queue: a restart can wait up to 30 s for
  bootstrap, which would hold every other channel, and `lock()`'s
  `tor.stop()` already wins over a running restart. A restart that fails
  sets `torFailed` while the session lasts, and the network view then shows
  `torRunning: false`.
- `clearTorSession(dataDir)` removes the session directory. `freeLoopbackPort()`
  → a port number that was free on 127.0.0.1 a moment ago. `torPaths(dataDir)`
  (`root`, `data`, `session`, `torrc`, `defaults`, `geoip`), `TOR_DIR`,
  `TOR_BRIDGES`, `TOR_LOOPBACK`.

Files, all under `<dataDir>/tor` (mode 0700, files 0600), one set per device
and outside the profile slots: `torrc-defaults` (empty), `geoip-empty`
(empty), `data/` (tor's DataDirectory when no line is held: the kept
directory) and `session/` (its DataDirectory while pasted lines are held).
No `torrc` file is written, because it would hold every bridge argument and
outlive the session; `prepare()` removes one if it is there.

Why each option is there:

| Option | Reason |
|---|---|
| `-f -`: the configuration on stdin | No file holds a bridge line, built-in or pasted, and a `--Bridge` argument would put it in `/proc/<pid>/cmdline`. The pipe is ended at once, so tor reads it to the end before it starts |
| `--defaults-torrc` names our empty file | tor's compiled-in default torrc is under a world-writable `/var/tmp`, and `$HOME/.torrc` is a fallback |
| `SocksPort 127.0.0.1:<port>` | The drivers take IP:PORT only. The launcher picks the port; it is never 9050, so a system tor or Orbot is not disturbed |
| No ControlPort | One local listener fewer. Bootstrap progress and the version notice are read from stdout instead; the lines are parsed for a percentage and a flag and never shown |
| `__OwningControllerProcess <pid>` | tor exits by itself within 15 s when our process is gone, so a killed app leaves no tor behind |
| `AvoidDiskWrites 1` | tor's own default in Tor Browser |
| `GeoIPFile`, `GeoIPv6File` name an empty file | We ship no geoip data, and the compiled-in default paths are in world-writable directories |
| `ClientTransportPlugin <kind> exec <absolute lyrebird>` | The bundle's own defaults use a relative path |
| `LD_LIBRARY_PATH` starts with `libDir` | The Linux tor has no RUNPATH; the binaries are never patched, so their hashes stay those of the signed bundle |
| No `Sandbox` | The bundle's builds have no seccomp support |

`keepState: false` empties `data/` before each start and after each stop.
That gives new guards at every start, which the Tor design warns against; it
is the user's choice, and the default keeps the state. Emptying it after a
stop closes the window between a lock and the next start; emptying it before
a start as well is the backstop after a kill.

Limits: a bridge line, a path or a pid that is not a single line is refused,
so a setting can never add a second option to the configuration. tor splits the
`ClientTransportPlugin` value on spaces and offers no quoting, so a lyrebird
path with a space is refused when a bridge is chosen; the start then fails
and the session stays offline.

#### Pasted bridge lines (`src/tor/bridgeLine.js`)

A user may be given a bridge line (WebTunnel above all, which has no
built-in lines).

- `parseBridgeLines(text)` → a frozen array of `{ kind, line }`, or a
  `TypeError` whose message never repeats the text. `PASTED_BRIDGE_KINDS`
  (`obfs4`, `webtunnel`, `snowflake`), `MAX_PASTED_BRIDGES` (4),
  `MAX_BRIDGE_LINE_CHARS` (2048).
- `createPastedBridges()` → `{ set(text), clear(), lines(), view() }`: the
  holder. `set` parses and replaces, and on a refusal throws and keeps what
  was held. `view()` is `{ count, kinds }` (kinds distinct and sorted) and is
  the only thing a front end is ever shown: no reply, error, event, log or
  file carries a held line.

The parser accepts only what tor reads as one `Bridge` value, so a paste can
never add a second option. Lines are split on `\n` or `\r\n`; spaces (only
spaces) at the ends are trimmed and blank lines skipped. A line may hold
only 0x20 to 0x7E, so a tab, a NUL, a lone CR, a non-ASCII look-alike space
and any control character are refused. Tokens are split on runs of spaces
and joined with one. A first token `Bridge` (any case) is dropped. Then: the
kind (exact, lower case); `host:port`, the host a dotted IPv4 address
without leading zeros or a bracketed IPv6 address, the port 1 to 65535 (a
host name is refused: tor wants an address there); an optional 40-hex
fingerprint; any number of `key=value` with a key of letters, digits and
`-`. A line is only ever written after `Bridge `, so `%include` and every
other directive are an unknown kind. The whole text is also capped, so a 100
KB paste is refused before it is split.

**At a start with lines held** the held lines take the place of
`settings.bridge`, which is ignored for that start; `tor.json` is not
changed by pasting (the holder lives in `src/tor/` because it is not a
setting and writes nothing). The configuration has `UseBridges 1`, one
`ClientTransportPlugin` per distinct kind, the held `Bridge` lines, and
`DataDirectory` set to `session/`. lyrebird already serves `webtunnel`.

**The session directory** (`<dataDir>/tor/session`) is a fixed name that
exists only while a pasted-bridge session runs. It is removed in `prepare()`
on every start (with or without lines held), after every `stop()` and when a
start fails (the failure path calls `stop()`), and made with mode 0700 only
when lines are held. `data/` is not touched by a pasted-bridge start or stop
(it is not even made), so the kept directory is byte-identical after one.
tor writes the bridge's address, fingerprint and descriptor into its
DataDirectory and saves `state` at every clean exit, which is why that
directory is the session's own and is deleted. A killed app leaves it until
the next launch, when `bundledTorFor` removes it (below); tor exits by
itself within 15 s of our process.

### When tor runs (host)

`createDesktopHost` takes `tor` (the provider above, or null),
`torAvailable` (the brand ships the files, whether or not this run uses
them) and `pastedBridges` (the holder the provider reads, from
`bundledTorFor`; default null). Both launchers pass all three.

- **Start:** in `begin()`, when the half is Tor, before the engine starts.
  **Stop:** in `lockNow()`, after the engine stops, and on the path where
  the engine fails to start. tor runs while locked only under a notice
  watcher ("Notices while locked") and never in a Direct session, so a
  Direct session makes no Tor connection, and a second profile's session
  never inherits the first one's circuits.
- **What the provider is told.** The provider is called with nothing: no
  session, no profile, no unlock outcome. The half is chosen before the
  credential is typed, and the tor calls must not depend on the unlock
  outcome. tor's directory is one per device. Don't make it one per
  profile. `test/desktop/host-tor.test.mjs` compares the two branches (calls,
  answer, network view, file list, settings bytes).
- **Pasted lines.** The holder is set only by `tor:bridge-set` and
  `tor:bridge-clear`, both refused while a session is open; no unlock,
  create, lock or New Identity path reads or changes it. The provider reads
  it at each start, and the value came from the user before the credential,
  so the provider reads the held line without knowing which profile opens or
  how. Don't seal a line in a profile: what tor is given must not depend on
  the unlock. The tests compare the branches with
  a line held, with the recording provider (calls, answer, network view,
  holder view) and with the real provider over a fake spawn (stdin bytes,
  the tor tree, the data directory's names), and search every reply, event
  and file for the line's tokens. A held line stays held while the Tor
  switch is off or "Use my own Tor" is chosen; it is simply not used.
- **A tor that fails to start** is stopped and no driver opens. Starting the
  engine all the same is not safe: another local process could take tor's
  port, and the drivers would hand it their SOCKS requests. The session
  opens with no engine instead: `chat:overview` has `torFailed: true` (and
  `noNetwork: false`), every engine channel refuses with `TOR_NOT_STARTED`,
  and the renderer shows "Not connected" with the "did not start" note until
  the user locks and unlocks. A squatter on the port makes tor fail too: tor
  cannot bind it and exits, and `start()` rejects even though the port
  answers the probe. The unlock answer must never depend on tor, the calls
  must not depend on which PIN was typed (`host-tor.test.mjs`), and there is
  no path to a direct connection. The terminal says so, locks and exits
  with `EXIT.ERROR`.
- **A tor exit or restart closes the Tor half.** While tor is dead or
  restarting nothing of ours may dial its port, because another local
  process can bind it and would receive the drivers' SOCKS requests. So the
  three causes (the provider's `onExit`, the stall watch, `tor:retry`) share
  one path, `reopenTorHalf(options)`:
  1. stop the stall watch and the update checker, take the engine, close every
     driver connection at once (`engine.cutConnections()`), start
     `engine.stop()` and send `{ type: 'online', online: false }`, with
     `transports` listing every lane offline in a two-driver build (the
     renderer also reads `online: false` without `transports` as every lane
     offline). The stall watch and `tor:retry` do this in the serial queue,
     while tor still runs. An exit does it at once, without waiting for the
     queue, because another call may hold it. The restart waits in the queue
     until the stop has finished (`engineClosing`);
  2. outside the queue: `tor.restart(options)`, which picks a fresh port;
  3. in the queue again, only if the same session is still open and has no
     engine: `rebuildTorHalf()` on the new port, start the engine with the
     arguments `begin()` used and start the update checker again.

  `cutConnections()` takes each connection's `snapshot()`, calls its
  `stop()` and returns without waiting for them, with a promise of those
  closes that only the bound below uses; it isn't queued in the engine. The
  `engine.stop()` after it saves the history and those snapshots, then
  waits for the closes, so a slow save or queued work never keeps a socket
  on a dead port, and a close that fails is still reported. A plain lock
  keeps the usual order, save then close, because tor still runs then. If
  tor exits during a lock's save, the exit cuts the engine that is stopping
  (`stoppingEngine`). A connection is closed once, whichever of the two gets
  to it first.

  An engine that is still starting is cut through the signal
  `buildEngine({ cut })`: the engine closes each driver whose `start()` has
  returned and opens no other one. After an unlock the engine starts once
  the answer is out (`startup`, with its own `cut`): an exit takes the
  startup at once (aborts its `cut`, `cancelStartup()`), and an exit while
  the unlock still holds the queue takes it when the queue reaches it. A
  restart's engine starts in the queue (`startingCut`, `openSessionEngine`):
  `startBuiltEngine` still answers with an engine, which the host stops at
  once and replaces after the restart. A driver inside its own `start()` is
  closed when that returns, not during it: SimpleX's `stop()` does nothing
  before its controller is there, so the controller would come up after it
  and stay. For that time SimpleX can still dial the old port. Tox can't:
  its network starts in `reconcile()`, which a cut start never reaches. Work
  that was queued before the cut and fails on a closed connection gives no
  `INTERNAL` warning.

  `lockNow` and New Identity wait for `engineClosing` before they lock or
  delete the session. A room's lock is a commit, and an unlock that reads
  the room during it can fail.

  **The wait on a starting driver is bounded** (`DRIVER_START_WAIT_MS`,
  10 seconds; `driverStartWaitMs` in tests). The engine's `stop()` is queued
  behind its start, so a driver whose `start()` never returns would hold a
  lock, a New Identity and the Tor half's close forever. Each waits at most
  the bound for a startup (`cancelStartup`). A restart's start in the queue
  waits without a limit until a lock, New Identity or another close of the
  Tor half asks for the queue (`closeWaiting`); from then, or from an
  exit's cut, it waits at most the bound. When the bound passes, the host
  cuts the engine (`cutConnections()`, awaited until the drivers that had
  started are closed), leaves the start behind and goes on: the session
  locks and tor stops. The engine left behind is never attached, so it
  sends nothing. Its stop is already queued: when the driver's `start()`
  returns, the engine closes it (`#startLane` sees `#stopping`) and shuts
  down. Its own saves fail on the locked or destroyed session, but the
  driver's files are the driver's: a late start can still write them (a
  SimpleX start creates its database). After New Identity the host
  therefore deletes again the data of each driver that was still starting
  at the bound (`engine.startingNetworks()`, `deleteAfterLateStarts`,
  `driver.deleteData`) once that late start has returned and its engine
  has stopped, in the background; the answer still comes at the bound.
  This second delete is chained into `lateStarts`, so it runs before any
  next engine starts, and a new profile that reuses the slot id can't lose
  its data to it. A limit: if the app is killed between the bound and that
  second delete, the files the late start wrote stay on disk (a SimpleX
  database is encrypted with a key that was kept only in the deleted
  profile). A close failure from an engine left behind gives no warning; a
  fatal one from its start or stop is not lost but surfaces at the host's
  next stop check, which ends the process. The bound covers a start that
  never returns, not a stop that never returns: a driver whose `stop()`
  hangs still holds the lock. The next engine, in this session
  or the next, starts only after every start left behind has returned
  (`lateStarts`), so two connections never share a driver's identity or
  database; a lock while it waits ends at the bound too.

  A New Identity that fails (a wrong PIN, or input refused) asks for the
  queue as soon as it is queued, before its PIN is checked, because the
  check runs in the queue behind the restart; waiting for the PIN would
  leave a stuck restart holding it forever. So a restart's start can be
  left behind for a New Identity that then does not happen. When that New
  Identity returns without deleting and the session is still open with no
  engine, the host reopens the Tor half (`reopenLeftRestart`, the same
  path as a restart with tor kept running); that engine starts once the
  late start has returned (`lateStarts`), and the networks run again
  without a lock. It reads only the session and tor's state, never the PIN.

  Why 10 seconds: long enough that a slow but working driver start
  finishes inside it, so a lock rarely leaves one behind, and short enough
  that a lock still ends in a time a person waits for. The bound decides
  only when the lock answers, not what is closed: a cut start is closed
  when it returns either way, and until then it can still dial, as above.
  The bound, its timer and this path read nothing of the unlock outcome
  and are the same under either PIN; the only write they add is New
  Identity's second delete, which runs under either PIN alike and only
  when a start was left behind.
  `test/desktop/answer-before-networks.test.mjs` runs a lock, a lock with
  one of two drivers stuck, a lock that asks for a notice, New Identity
  with one and with two drivers (one stuck), the Tor half's close on an
  exit and on `tor:retry`, a lock during a restart's start, an unlock while
  a late start is out, and a wrong-PIN New Identity during a slow restart,
  each under both PINs, and checks that the late start is closed, sends
  nothing, that its files are deleted again after New Identity and that
  the networks come back after the failed New Identity.

  If the restart rejects, tor is not running when step 3 gets its turn, the rebuild throws or
  the engine does not start, tor is stopped and the session stays open with
  no engine and `torFailed: true`, as after a failed start; there is no path
  to the old port or to a direct connection. Between steps 1 and 3 the
  session has no engine: `chat:overview` answers with `noNetwork: false` and
  no `torFailed` (the renderer's "Connecting"), and engine channels refuse
  with `TOR_RESTARTING`. A lock in that window wins: `lockNow` stops tor,
  the restart rejects and step 3 finds another session, so it does nothing.
  An exit report is ignored when tor runs again by the time it is handled,
  when no engine runs, and in a Direct session. Exits are restarted at most
  `TOR_EXIT_RESTARTS` (3) times in a row, so a tor that dies at once does
  not loop; after that the half fails as above. An exit after tor has run
  for `TOR_HEALTHY_MS` (10 minutes) starts the count again. After every reopen the
  stall watch starts again: it never restarts tor a second time by itself
  (`restarts` is no longer 0), but it reopens the engine when the restart
  answered below 100% and tor gets there later. A reopen with tor kept
  skips step 2 and does not count as a restart. While tor restarts, the network view
  makes no probe (`reachable` is null; false, also without a probe, once the
  half has failed), the update checker has no route, and
  `updates:check` and `updates:download` refuse with `TOR_RESTARTING`, since
  the known port is the old one. **While locked** (tor held for a notice
  watcher) an exit ends the watch: the watchers stop at once and tor is
  cleared, with no `activity` event. If tor exits before the lock has
  finished, its watchers are never started. A watcher is built from a live
  connection and bound to its proxy, so it cannot be rebuilt on a new port
  without the session; the next unlock starts a new tor and the next lock a new watch.
  The path reads the half, tor's state and whether an engine runs, never the
  unlock outcome, and it starts the engine with the same call as `begin()`.
  `host-tor.test.mjs` compares a normal and a duress session through an exit
  (calls, views, events, file list, and for a room the order of closes and
  writes) and holds a listener on the old port that must see no connection
  after the exit. It is not on the unlock path and adds no write there.
  A network start that fails at about the moment tor exits is handled as
  whichever is seen first: the session restarts tor, or it locks with
  `startFailed`, and the other is dropped. Both ends close every network
  path, neither reads the unlock outcome, and the same race goes the same
  way under either PIN, so the case is accepted rather than ordered.
  With an external tor (Orbot, a system tor) there is no provider and nothing changes.
- **The terminal ends instead of restarting.** `runTerminal` listens for the
  provider's exit from before `tor.start()`. On an exit it closes the
  connections (the engine's `cut` signal) and stops the engine at once, ends
  the chat (`chat`'s `cut` signal, after which the chat prints nothing more),
  says `TOR_STOPPED`, saves, locks and ends with `EXIT.ERROR`. A session the
  user had already locked or quit ends as they asked; the next unlock starts
  a new tor. The engine starts after the unlocked screen, so an exit
  before that, or while the proxy is probed, opens no driver and the chat
  never opens; one while the engine starts closes each driver as its start
  returns and ends the chat. The path reads tor's state only, never the
  unlock outcome. `test/terminal/halves.test.mjs` runs the four cases.
- **Connected** over Tor needs tor itself to run: `networkStatus()` carries
  `torRunning` (the provider's `status().running`), and the renderer's dot
  and "Connected" words require `online` and `torRunning !== false`, so a
  tor that exits after the start does not read as connected while the
  drivers still report online. With several networks the first line shows
  Tor's own state ("Each network's connection state").
- **A fresh port at each start and each restart.** The provider picks its
  port in `start()` and `restart()` (`pickPort`, `freeLoopbackPort` by
  default) and reports it as `status().port`. After a successful start the
  host calls `torHalfAt({ proxy: '127.0.0.1:<port>' })`, which the desktop
  and Android launchers build from the same `brandDrivers` and
  `brandNetwork` calls they make at launch, and runs the Tor half on the
  drivers, network view and probe it returns. A driver's constructor does no
  native or network work (both drivers open their connection in `open`), so
  building them again costs nothing and needs no driver change. A rebuild
  that throws counts as a failed start: tor is stopped and no driver opens.
  The call must stay the same on both branches. Every start gets a new port.
  The terminal does the same in its loop, and says "Starting the built-in
  Tor…" without a port, because the port is known only once tor runs.
- **Not done**: random SOCKS credentials per start. They do not authenticate
  the listener (SOCKS5 authenticates the client to the server; a foreign
  listener accepts any username), and tor ignores them except for stream
  isolation, so they are no control here. A failed start opens no driver and
  every start uses a new port, so a process that holds a port can only make
  one start fail, not read the traffic.
- **The first profile** is offered the Tor half when the bundled tor is in
  use (`preselectedHalf`). With an external tor the probe decides.
- `networkStatus()` adds `torRunning`, `bootstrap` and `versionWarning` in the Tor half
  when a provider is present.

### Unlock progress (`unlock:progress`)

The renderer gets nothing from `profile:unlock` until the call answers, and
the call holds the credential check, tor's start with its bootstrap wait (up
to 30 s, "Bundled tor") and the engine's start, so a cold unlock would look
frozen. The host names the step it is in, and the front ends show it while
the call is pending.

- **Stages** (`UNLOCK_STAGES`): `profile` from the moment the serial queue
  reaches `profile:unlock` or `profile:create` (the KDF, the slot open and
  the one write, or the profile's creation), `tor` in `begin()` just before
  `tor.start()` (the Tor half with a bundled tor only), `networks` just
  before `startEngine` (the drivers open and start). The stage is cleared
  when the handler settles, whatever the answer: success, a wrong PIN
  (after `unlockFailureDelayMs`), a failed tor start (`torFailed`), a lock
  while tor starts (`locked`) or a thrown error.
- **Channel `unlock:progress`** (no argument, locked or unlocked, not in the
  serial queue) answers `{ stage: null }`, `{ stage: 'profile' }`,
  `{ stage: 'networks' }` or `{ stage: 'tor', bootstrap, slow }`, with
  `bootstrap` the provider's `status().bootstrap`. Preload and Android
  `bridge.js` name it `unlockProgress`. It is a pull, not an event: the
  host adds no timer, the renderer and Android already have one, and a test
  reads it at a point it holds (a held `tor.start()`, a held slot read, a
  held `connection.start()`) without waiting on time.
- **The slow hint** (`slow: true`) comes when tor has been in the `tor`
  stage for `UNLOCK_TOR_SLOW_MS` (15 s) or at once when the provider reports
  `stalled`, which includes tor's own "Problem bootstrapping" warning (a
  relay or bridge that refused). 15 s is half of the 30 s bootstrap wait, so
  the hint is up for the second half of the longest wait: a start with tor's
  kept state usually reaches 100% within a few seconds, and a first start
  that fetches a fresh consensus over a good link usually does within 15 s,
  so the hint rarely shows on a healthy network and always shows before
  `start()` gives up waiting. These timings are estimates, not measured on
  our builds; if the hint shows too often, raise the constant, never above
  the 30 s wait. It uses the host's `now`, so tests drive it with a fake
  clock.
- **What the answer is built from.** The stage and tor's status only, never
  the unlock outcome: the stage must be set only on lines every unlock runs,
  and the slow check reads the clock and the provider. The channel writes
  nothing. `host-tor.test.mjs` checks the answers at every held point.
- **Renderer**: `withUnlockProgress(kind, fn)` in `app.js` puts a dialog
  over the unlock or create form (spinner, the stage in words from
  `unlockStageWords`, a `<progress>` bar with the percent in the `tor`
  stage, and `UNLOCK_PROGRESS_WORDS.slow` when `slow`), polls every 400 ms
  and removes the dialog when the call settles. It cannot be dismissed. On
  unlock it covers the call and `enter()`, so it closes as the chat screen
  opens; on create it covers the call only, because the duress question
  follows. A wrong PIN, `locked` or any refusal closes it and the form shows
  the error; a failed tor start closes it and the chat screen shows "did not
  start". A build whose bridge has no `unlockProgress` shows the profile
  words without polling.
- **Android**: the unlock runs in `PinActivity`, not the web renderer, so
  `showWorking()` shows the same stages (spinner, `unlock_stage_*`, a
  horizontal bar for tor, `unlock_tor_slow`) and polls the channel every
  400 ms through `NodeRuntime.request`, which keeps a reply per request id,
  so a poll runs beside the pending unlock. `showForm` (every error path)
  and `onPause` stop the poll.
- **Terminal**: no progress view. It prints "Starting the built-in Tor…"
  before tor starts.

### The launchers (`desktop/tor.js`)

A brand that ships the binaries has `brand.tor(options)`, which returns
`{ tor, lyrebird, libDir, bridges }` or null when the files are absent
(`options` is `{ nativeLibDir }` on Android and `{}` elsewhere).
`brandTor(brand, options)` in `desktop/brand.js` checks the answer.

`bundledTorFor(brand, { dataDir, proxyGiven, nativeLibDir, override })` →
`{ available, tor, flags, pastedBridges }` is the one decision all three
launchers share:

| Case | `available` | `tor` | `pastedBridges` | Tor drivers are built with |
|---|---|---|---|---|
| The brand has no files | false | null | null | the brand's external default (9050) or `--proxy` |
| `--proxy` is given, or `provider` is `external` | true | null | null | the same |
| Otherwise | true | a provider | an empty holder, the one the provider reads | `{ proxy: '127.0.0.1:<port>' }` (`torFlagsAt`), a port picked now for the drivers built at launch; each start picks again and the host rebuilds them (`torHalfAt`) |

As soon as the brand has tor files, before it looks at `--proxy` or
`provider`, `bundledTorFor` calls `clearTorSession(dataDir)`, so a session
directory a killed app left is gone at the next launch, before any unlock,
also when this run uses an external tor. The desktop and Android launchers
call it at every launch; the terminal only for a Tor run, the one case in
which it might start tor. The holder lives in the launcher's memory and
nothing writes it to disk; on Linux a held line is gone when the app closes.

The drivers read their proxy when they are created. The launcher builds a
first set at launch, which only lends the host its capabilities and the
locked screens their view, and the host builds the set that opens after
each start, on the port tor opened then. The choice between the bundled and
an external tor still applies at the next app start. A port can be taken
between the pick and tor's bind; that start fails, no driver opens, and the
next unlock picks another port.

- `desktop/launch.js` and `android/node/run.js` pass `tor`,
  `torAvailable` and, with a provider, `torHalfAt` to the host.
- `terminal/run.js` has no host: it asks only when `--tor` is given, starts
  the provider before the engine and stops it after. When the start fails
  it opens no driver, prints `TOR_NOT_STARTED`, locks and exits with
  `EXIT.ERROR`. `--tor-bridge KIND` and `--tor-forget-state` override the
  stored settings for one run and write nothing.

### Gate controls

Both gates show the same three controls under the Tor switch, only while
the switch is on and `tor:read` says `available`:

- **Use my own Tor** (`provider`): off is the built-in Tor, on is a Tor the
  user runs at 127.0.0.1:9050 (Orbot on Android). The launcher read the
  provider at start, so when the saved choice differs from `active` the
  next-start note shows. With it on, the two controls below are not shown.
- **Bridge** (`bridge`): None, obfs4, Snowflake, and **A bridge I was
  given** when `tor:read` reports `pasted` (a holder exists).
- **Forget Tor's files at every start** (`keepState`, inverted).

The given-bridge choice:

- Its radio is the selected one when `pasted.count > 0`; otherwise the
  radio of `settings.bridge` is. Choosing it shows a multi-line field and
  **Use**; with lines held it also shows `TOR_WORDS.given.held(count,
  kinds)` and **Remove**. The held text is never shown: the field starts
  empty and is emptied as soon as Use is pressed, whether the host accepts
  the text or not, so a line stays in the page no longer than it must.
- **Use** sends `setTorBridges({ text })`; a refusal shows
  `TOR_WORDS.given.refused` inline. **Remove** sends `clearTorBridges`.
  After either the gate reads `torSettings` again for the new `pasted`.
- **Choosing a built-in kind** sends `setTorSettings` first and
  `clearTorBridges` second, and only when the first succeeded, so a failed
  write leaves the held lines in use and shown. With nothing held a failed
  write shows the usual error dialog.
- On the desktop these controls sit in the Advanced Tor Options dialog with
  the others. Their errors are shown inline in that dialog, not in a second
  modal, except as above.
- The words (`TOR_WORDS.given`) say what happens to the line, on Linux that
  it is "kept until you close the app and is not saved"; nothing says a
  connection or Tor use is hidden.

Each change is sent at once with `tor:write`, before any credential, and the
create and unlock requests carry no field for them. The words say what the
code does and nothing about being hidden or anonymous: `TOR_WORDS` in
`desktop/renderer/words.js`, repeated in the Android `tor_*` strings
(`test/android/stage.test.mjs` compares them).

- Desktop: `createTorSettings(tor)` inside `createHalfChoice`
  (`desktop/renderer/app.js`); `start()` reads `torSettings` once into
  `state.tor`. The Tor hint is `TOR_WORDS.builtInHint` when the built-in Tor
  is active. Under the Tor switch the gate shows one "Advanced Tor Options"
  button (`TOR_WORDS.advanced`, action `tor-advanced`); own Tor, the bridge
  choice and forget-state, with their hints and the next-start note, are in
  the modal it opens, and each change saves at once. Under the bridge hint,
  `NEXT_UNLOCK_WORDS` (`data-note="tor-bridge-next-unlock"`): the bridge is
  read at each tor start, and the next one after a change is the next unlock
  (Android: `tor_bridge_next_unlock` in `fillTorOptions()`).
- Desktop and Android (the same renderer): `torStallHint()` in
  `desktop/renderer/app.js`, a block under the top bar while the network
  view has `torStalled` (after the host's one automatic restart). Its words
  are `TOR_WORDS.stalled` and name only our own bridge kind. Its buttons
  (`data-action="tor-retry"`) are `same` and every one of `none`, `obfs4`
  and `snowflake` other than `torBridge`; a click sends `retryTor({ bridge
  })` and refreshes. The choice lasts until the lock and never writes
  `tor.json`.
- Android: `readTorSettings()`, `saveTorSettings()`, `showTorPanel()` (the
  button) and `showTorOptions()`/`fillTorOptions()` (the dialog with the
  same controls) in `PinActivity.kt`; `tor:read` is requested after `app:state` in `onResume`.
  `tor:write` goes without a secret, and the dispatcher refuses one on any
  channel outside its PIN channels.
- Android, the given-bridge choice: the same fourth radio in
  `fillTorOptions()`, with a paste field, **Use**, **Scan** and (with lines
  held) **Remove** from `addGivenBridgeControls()`; strings
  `tor_bridge_given`, `tor_bridge_given_hint`, `tor_bridge_use`,
  `tor_bridge_scan` (and the scanner's `tor_bridge_scan_hint`,
  `_permission`, `_denied`, `_unavailable`), `tor_bridge_remove`,
  `tor_bridge_held`, `tor_bridge_refused`, `tor_bridge_not_saved`.
  `onResume` calls `BridgeStore.ensure` before `readTorSettings()`, so the
  sealed file exists from the first PIN screen. When `tor:read` reports the
  bundled tor active with nothing held, the stored text (if any) is sent
  with `tor:bridge-set`, at most once per process (`storedBridgeOffered`); a
  text the host refuses stays in the file and is not sent again until the
  next process. **Use** sends `tor:bridge-set` and saves the text with
  `BridgeStore.save` only after the host accepts it; if the save fails the
  line is still held for this run and `tor_bridge_not_saved` says so (the
  Android hint promises that it is saved). **Remove** clears the store, then
  the host. **Choosing a built-in kind** with lines held sends `tor:write`
  first and clears both only after it succeeds. Every call is before the
  credential.
- The field's text is read through `BridgeStore.takeText`, which returns it
  and clears the field. It is in `BridgeStore.kt` because `PinActivity.kt`
  must never turn a field into a String (`test/android/hardening.test.mjs`,
  "the PIN screen never turns the PIN into a String"), a rule kept for the
  PIN. A bridge line is sent as JSON text, so it has to be a String.
- **Scan** sits beside Use and fills the paste field from a QR code; it
  sends nothing. The text goes to the host only when the user presses Use,
  exactly as a pasted one, and is saved only after the host accepts it. How
  `ScanActivity` may run before unlock:
  - **Two modes, one per side of the lock.** `ScanActivity` reads
    `EXTRA_GATE`. Without it (MainActivity's contact scan) it runs only
    while unlocked; with it (only `PinActivity.scanBridge()`) it runs only
    while locked. `allowedNow()` is the one place either reads
    `Session.unlocked`, at create, at every resume and before the result is
    delivered, so a scan begun on one side of a lock change never returns to
    the other. The activity stays unexported, so no other app can pass the
    extra.
  - **The camera prompt may appear on the PIN screen.** The `CAMERA`
    permission is the one the manifest already holds for the contact scan;
    nothing is added to the manifest. Android's prompt is shown by
    `ScanActivity` itself, the first time either scan is used, with the
    gate's own `tor_bridge_scan_*` words. The grant is device state that the
    contact scan also sets, so it says nothing about a bridge, and it is
    granted before any credential. `POST_NOTIFICATIONS` is already asked for
    on this screen.
  - **What it may return:** one QR code's text, at most
    `ScanActivity.MAX_TEXT_LENGTH` (2600) characters, as the activity
    result. `PinActivity.onActivityResult` keeps it only while locked, with
    the Tor dialog open and the given-bridge controls shown, and only if it
    is printable ASCII and line breaks (`SCANNED_BRIDGE_TEXT`); whether it
    parses as bridge lines is the host's check at Use, as for a paste.
  - **Nothing is kept after the scan.** `ScanActivity` writes no file and no
    preference and holds the text only in the result `Intent`. The PIN
    screen keeps it in `scannedBridge` until the dialog is rebuilt on resume,
    puts it in the field and clears `scannedBridge` at once; closing the
    dialog clears it too. From the field it goes like a paste: Use empties
    the field through `BridgeStore.takeText`, so after Use the line is not on
    screen. No Kotlin file logs anything and the app's SharedPreferences
    hold no text at all (only booleans and numbers); the hardening test
    pins both. The String itself cannot be zeroed, as for a paste.
  - **Before the credential.** Scanning, like pasting, happens before any
    credential and changes only what Use later sends with `tor:bridge-set`;
    neither unlock branch reads or writes anything new.
- **No scan on the desktop gate.** On Linux a bridge QR would have to come
  from an image file, which puts the line on disk next to an app that
  promises it is "not saved", and `qrRead.js` returns only what `codeText`
  accepts, which refuses spaces and so every bridge line. Linux users paste.
  `TOR_WORDS.given.scan` exists only so the Android `tor_bridge_scan` is
  compared like the other shared words.
- The Android `tor_bridge_held` is `%1$d` and `%2$s` (the kinds joined with
  ", "); `test/android/stage.test.mjs` compares it, formatted with one
  sample, with `TOR_WORDS.given.held`, and the other shared strings word for
  word. The hint differs by design: the Android one says the line is saved
  under a key the phone releases only while unlocked.
- No unit test runs the Kotlin; its behaviour is checked on a device.
- With several networks, the top bar's status line in the Tor half is Tor's
  own state (`TOR_LINE_WORDS`, "Each network's connection state"). The rest
  of this item is the line in the direct half and in a build with one
  network, which has no second line to carry the network's state.
- The top bar's status line carries the half in its own words
  (`ROUTE_WORDS`): "Connected via Tor" or "Connected without Tor", and
  "Connecting via Tor…" or "Connecting without Tor…" before it is online; a
  build with one half keeps "Connected". With the built-in Tor running a
  bridge (`torBridge` other than `none`) it reads "via a Tor bridge" instead
  (`ROUTE_WORDS.bridge`): the torrc's `UseBridges 1` lets tor connect only
  through the listed bridges, so the words are true once it is online.
  External Tor keeps "via Tor", since the engine cannot know its bridges,
  and a failed start keeps "Not connected via Tor". The line is coloured by
  half (`.route-tor` green, `.route-direct` yellow) so the two read apart at
  a glance on a phone, where wording alone looks alike; a failed tor start
  or no network keeps the plain colour. `networkNote` adds only what the
  status line does not say: the bootstrap percentage if tor is still
  bootstrapping after the unlock's 30 s wait (a slow bridge), a note when it
  did not start, and a notice when tor reports its own version as not
  recommended. With your own Tor it names the proxy address.
- Opening a Vault file and sending it to an own device each cover the screen
  with a progress note (`withProgress`, `VAULT_PROGRESS_WORDS`) until the call
  returns, so the file cannot be opened twice while it loads. In a dialog the
  Vault image is centred at its own proportions (`.modal .picture`).

### Device settings (`src/session/torSettings.js`)

`tor.json` in the data directory, on the pattern of `drivers.json`:
`{"v":1,"tor":{"provider","bridge","keepState"}}`. `provider` is `bundled`
or `external`, `bridge` is `none`, `obfs4` or `snowflake`, `keepState` a
boolean; defaults `bundled`, `none`, `true`. A missing, malformed or
oversized file reads as the defaults. Interfaces: `readTorSettings(dataDir)`,
`writeTorSettings(dataDir, settings)`, `checkTorSettings`, `torSettingsText`,
`TOR_SETTINGS_FILE`, `DEFAULT_TOR_SETTINGS`, `TOR_PROVIDERS`,
`TOR_BRIDGE_CHOICES`.

The settings are per device and readable before any credential, because tor
starts from the switch. So they hold nothing secret: built-in bridge kinds
only, no pasted bridge line. Host channels: `tor:read` → `{ settings,
available, active, pasted }` and `tor:write` (`{ settings }`), both usable
while locked; `tor:write` is refused while a session is open. No unlock or
create writes the file. `provider` is read by the launcher at start, so a
change applies at the next start; `bridge` and `keepState` are read at each
tor start.

A pasted line is device-level too but is not a setting and is never written
by the engine: it lives in the launcher's holder ("Pasted bridge lines"
above). Channels, all usable before any credential and none a PIN channel
(the Android dispatcher refuses a secret beside them):

- `tor:read`'s `pasted` is `{ count, kinds }` when the host has a provider
  and its holder, and null otherwise (no bundled tor in use). It is the only
  view of the holder.
- `tor:bridge-set` (`{ text }` → `true`) parses and replaces the held lines.
- `tor:bridge-clear` (→ `true`) empties them.

Both are refused with `'Lock first.'` while a session is open and with
`'invalid request'` for everything else: no provider or holder, a text that
does not parse. The refusal never carries the text, and a refused set keeps
the earlier lines. Preload and Android `bridge.js`: `setTorBridges`,
`clearTorBridges`.

## Driver switch (`src/session/switches.js`)

Which of the build's drivers start is a device-level setting outside the
sealed slot. Interfaces:

- `readDriverSwitches(dataDir, brand)` → a frozen `{ [id]: boolean }` with
  one entry per `brand.drivers` id, in brand order. A missing id, a value
  that is not a boolean, or a missing, malformed, oversized or unreadable
  file takes the default; ids the brand does not have are ignored.
- `writeDriverSwitches(dataDir, switches)`: refuses anything but booleans
  under driver ids, then writes `drivers.json` atomically (exclusive temp
  file `0600` in the data dir, fsync, rename), as core's `writeSlot` does.
- `switchedOn(drivers, switches)`: the drivers to start, in build order; no
  switches means all on. `defaultDriverSwitches(brand)`,
  `driverSwitchesText(switches)`, `DRIVER_SWITCHES_FILE`.
- `TOR_HALF_NETWORKS` ("The Tor half connects to every network."): the
  refusal the host and the terminal share. The switches are the Direct
  half's: the Tor half ignores them and runs every driver ("Host", "Tor and
  Direct halves"), so its `drivers:write` is refused.

The format is `{"v":1,"drivers":{"<id>":<value>,...}}` and a newline, ids
sorted, each value written as ` true` or `false`, so every combination of
switches for one brand has the same byte size and shape.

**Brand default.** `brand.defaultDrivers` (optional, checked by
`checkBrand`: booleans for ids the brand has) gives each driver's default; a
driver it does not name is on, so a one-driver build needs nothing. Which
networks a product ships on is set in the app's brand file, not in the
engine.

**When it is written.** At profile creation (host `profile:create`, the
terminal's new profile) with every driver's value, on and off alike, and on
each change (the switches screen). The first profile's creation may carry a
choice: `profile:create { pin, confirm, switches }`, where `switches`
follows `drivers:write`'s rule (a boolean for every driver, every network
off allowed). The host checks it and that `listProfileIds()` is empty before
it creates or writes anything; with a profile present it refuses with
"Networks are chosen in the Networks screen." and writes nothing, because
`drivers.json` is per device and a second profile's creation must not change
what the first one starts. With a choice, the host writes it instead of the
saved set and starts the chosen networks at once, so an onboarding opt-in
needs no restart. Creation is not an unlock. Never by an unlock: the file is
read before the PIN is asked (`launchDesktop` hands the host its `switches`;
`runTerminal` reads it before `openProfiles` and again after `/lock`), and
neither unlock branch may read or write it there. Which saved set an unlock starts: "A change takes effect at
the next unlock" under "Network labels, choice and switches screen". A
malformed file is left as it is by an unlock; the next change rewrites it.
Tests: `test/session/switches.test.mjs`,
`test/desktop/host-switches.test.mjs`, `test/terminal/switches.test.mjs`.

**What the unlock does with it.** The session mints and writes every
driver's record on both branches whatever the switches say; only the set
handed to `startEngine` is filtered. With every driver off the host unlocks,
`chat:overview` answers `noNetwork: true` with empty lists and no
capabilities, the other engine channels refuse with "No network is switched
on.", and the renderer shows that line in the top bar; the terminal prints
that it is unlocked with no network on and exits. The host and the engine
run every switched-on driver ("Two drivers").

**What the disk shows.** Someone holding the disk can read `drivers.json`:
it lists every network the brand has and which are switched on. It says
nothing about contacts, which profile uses which network, or whether any
profile was ever unlocked, and since it is written whole at creation, its
presence and size say nothing about use. The SimpleX database files and the
proxy setting show which networks are on in the same way.

## Brand policy (`src/policy/policy.js`)

The knobs that differ between a strict brand and a more lenient one. The
engine implements the behaviours; the brand sets the default and which knobs
the user may move. A brand file sets values; it never replaces an engine
function.

| Key | Values | Default without `brand.policy` |
|---|---|---|
| `newContactTransport` | a brand driver id | the first brand driver `defaultDrivers` switches on, else the first |
| `offerTox` | `'off'`, `'offer'` | `'off'` |
| `acceptSimplexOffer` | `'ask'`, `'auto'` | `'ask'` |
| `routePolicyDefault` | `'tox'`, `'simplex'`, `'auto'` | `'simplex'` |
| `firstFallback` | `'ask'`, `'silent'` | `'ask'` |
| `retentionDefault` | a `RETENTION_MS` key (`off`, `1h`, `1d`, `1w`, `forever`) | `'1d'` (`DEFAULT_RETENTION`) |
| `verificationProminent` | `true`, `false` | `true` |
| `crossClassContacts` | `'refuse'`, `'ask'` | `'refuse'` |
| `suggestTor` | `true`, `false` | `false` |

The defaults are the strict values, so a brand that sets nothing is a strict
one. Interfaces: `POLICY_KEYS`, `POLICY_VALUES`, `checkBrandPolicy(brand)`
(also run by `checkBrand` and at the start of `runTerminal`),
`resolvePolicy(brand, overrides)` → a frozen object with every key,
`readPolicyOverrides(dataDir, brand)`, `writePolicyOverrides(dataDir,
overrides, brand)`, `policyOverridesText`, `POLICY_FILE`. Both I/O functions
take the brand because only the brand knows `userSettings` and its driver
ids.

**Validation.** An unknown key in `brand.policy` or `brand.userSettings`
(including inherited names such as `constructor`), a value outside the
key's list, a driver id the brand lacks, or a key named twice throws a
`TypeError` at start: `launchDesktop` and `runAndroidNode` through
`checkBrand`, `runTerminal` before it opens the profiles (exit
`EXIT.ERROR`). An override of a key outside `brand.userSettings` is refused
by `resolvePolicy` and by `writePolicyOverrides`, which then writes nothing.
`readPolicyOverrides` is lenient like `readDriverSwitches`: a missing,
malformed, oversized (64 KiB) or unreadable file gives no overrides, and a
stored value for a key the brand does not let the user change, or a value
outside its list, is dropped, so a brand that narrows `userSettings` in an
update starts with its own default rather than refusing to start.

**`settings.json`.** Beside `drivers.json`, device-level, outside the sealed
slot: `{"v":1,"settings":{...}}` and a newline, every key in sorted order,
unset ones as `null`, each value padded with spaces to that key's widest
encoding (34 characters for a driver id), so the file has one byte size
whatever is chosen. It is written atomically (exclusive `0600` temp file,
fsync, rename) only by `writePolicyOverrides`, which only a user's explicit
change calls (the settings screen, below). It is never written by profile
creation or by an unlock: the launchers read it before the PIN is asked,
beside `drivers.json`, and hand the resolved policy to the host (`policy`,
`userSettings`) or, in the terminal, its `retentionDefault` to
`startEngine`. Neither unlock branch may read or write it
(`test/desktop/host-policy.test.mjs`). An override takes effect at the next
start.

**What the disk shows.** Someone holding the disk can read `settings.json`
when it exists: which of the user-changeable knobs were moved away from the
brand's default, to what, and (from the file's times) roughly when. It says
nothing about contacts, profiles or whether any profile was unlocked, and
its size says nothing about which values were chosen. Its presence does
say that someone changed a setting on this device once; a file written
whole at creation would hide that too, but creation must not write a file
the user never chose, so the trade-off is left as it is (the same holds for
the SimpleX proxy setting).

**What reads each value.** The engine reads `retentionDefault` for every new
contact (`startEngine({ retentionDefault })`, checked against
`RETENTION_MS`; an existing contact keeps its stored `retention`).
`chat:overview` carries `policy` (the resolved values) and `userSettings`
(the keys the user may change), with or without a network on. The front ends
read `verificationProminent` (below). The engine takes `routePolicyDefault`,
`firstFallback` and `acceptSimplexOffer`, which the host and the terminal
pass to it, and the front ends read `offerTox` to show the direct-route
offer ("Two routes"). `newContactTransport`, `crossClassContacts` and
`suggestTor` have no behaviour yet (see "Not built yet" below). Tests:
`test/policy/policy.test.mjs`, `test/desktop/host-policy.test.mjs`, the
`retentionDefault` tests in `test/engine/history.test.mjs`.

### Settings screen and verification prominence

**Channels.** `settings:read` and `settings:write`, unlocked only (`locked`
otherwise), in every build, also with one driver: preload and Android bridge
methods `settings()` and `setSettings({ settings })`. `settings:read`
answers `{ settings: [{ key, value, values }] }` from `settingRows(brand,
inForce, saved)` in `src/policy/policy.js`: one row per `brand.userSettings`
key, in the brand's order, the value saved in `settings.json` or else the
one in force, and the key's choices (`settingChoices`: the brand's driver
ids for `newContactTransport`). `settings:write` takes one or more of those
keys with a listed value (anything else is `invalid settings` and writes
nothing), merges them over what is saved and calls `writePolicyOverrides`.
Reading the file on the screen is not on the unlock path, and the write
happens only on the user's Save or `/set`, so neither unlock branch reads or
writes it.

**When it applies.** At the next start: the launchers resolve the policy
once, before the PIN. The screen says so in the shared `NEXT_START_WORDS`
("A change takes effect the next time the app starts."). Applying a change
at the next unlock instead would need a read of `settings.json` on the
unlock path, and it stays off that path.

**Which rows show.** A front end draws a row only for a key with words in
`SETTING_WORDS` (`desktop/renderer/words.js`, shared with the terminal):
`verificationProminent`, `retentionDefault` and `offerTox`. A brand that
lists any other key in `userSettings` shows no row for it, rather than a
switch that does nothing. With no row to show, the renderer has no Settings button
and the terminal answers `/settings` and `/set` with "This app has no
settings to change." Each value has a terminal word (`on`/`off`, the
`RETENTION_MS` keys) and screen words (the retention words are the
per-contact picker's).

**Renderer.** A Settings button in the top bar opens a dialog with one
`select` per row and the next-start line; Cancel saves nothing, Save calls
`setSettings` with every row and confirms with the same line.

**Terminal.** `/settings` lists each row as `  <name> <word> - <label>:
<screen words>` with its choices; `/set <name> <choice>` writes one key.
Names: `safety-number`, `retention`, `offer-direct`. `runTerminal` passes `settings` (read
and write over the brand) only when the brand has a row to show.

**Verification prominence.** `verificationProminent` (default `true`, the
strict value):
- `true`: a contact whose keys are exchanged and who has no key change
  waiting carries a "not verified" tag, in the list row and in the
  conversation head, until it is verified; a verified contact shows the gold
  check in its row instead. The conversation head's menu has a Safety number
  item, which opens the safety dialog (the digits and "They match - mark
  verified"). The terminal prints the number on `/chat` and keeps the "Not
  verified yet" line and the `unverified` state in `/contacts`.
- `false`: the number is only behind the same menu item (renderer) or
  `/safety` (terminal); no tag, no "Not verified yet" line, and `/contacts`
  says `keys exchanged` for an unverified contact.

**The safety dialog opens at once.** `chat:safety` runs in the engine's one
queue, behind whatever frames, saves and sends are waiting, and stays there:
a queued read returns the keys as they are at that point, never a key that
is changing. So `safetyModal()` in `desktop/renderer/app.js` opens the
dialog first (`modal(…, { opened })`) with "Working out the safety number…"
(`data-note="safety-waiting"`) and the confirm button disabled, and fills in
the digits when the call answers. A refused call closes the dialog and shows
the error. Only one safety dialog is open or loading at a time; a second tap
does nothing. Accept new key does not open it: it asks for a confirm and
sends the ID of the key change it showed (`change`), which the engine checks
again, and `chat:safety` is refused while a key change waits. The new number
is there to compare after the accept.

**The safety number's layout.** The digits show as a fixed grid of 3 rows of
4 groups of 5 digits on every width (`safetyNumberRows` in `words.js`;
renderer `.safety-row`, a CSS grid of four columns that does not wrap, and
the terminal's three indented lines). Comparing by voice goes row by row, so
both people must see the same rows whatever the font size and the screen
width. The renderer's own-device pairing dialog shows its digits the same
way. The digits node carries the whole number as `aria-label`. The
Phoenician glyph form of the number (core's `glyphs`) is not shown where the
number is compared: 44 glyphs of a right-to-left script wrap differently on
every screen, and the digits carry the same value. The text says what a
match proves: "If they are exactly the same, no one has replaced the keys
between you."

The number is not kept open in a panel under the conversation head: on a
phone that takes most of the screen, and the "not verified" mark keeps an
unverified contact visible. The renderer asks for `safetyNumber` only when a
safety dialog opens, not when a conversation opens or on `refresh`. The tag
says "not verified", the words the group member tag uses: the word
"unverified" appears only in the safety dialogs and the group invite note
(`renderer-hardening.test.mjs`). A key change waiting is shown by the
key-change banner and tag in both values. Tests:
`test/desktop/host-settings.test.mjs`,
`test/desktop/renderer-settings.test.mjs`,
`test/terminal/settings.test.mjs`, the `/set` test in
`test/terminal/run.test.mjs`.

**Not built yet: the Tor suggestion.** A one-time sentence at the first Tox
contact needs a probe of a local SOCKS port while the app connects directly
(the present probe only checks a proxy the user chose), a place for that
probe, and a way to remember "shown once" across starts that is not a write
the user did not ask for. Those are open, so `suggestTor` has no behaviour
and no settings row yet.

## Host (`desktop/`)

The desktop host (`desktop/host.js`), the preload (`desktop/preload.cjs`),
the launcher (`desktop/launch.js#launchDesktop(brand)`), the brand checks
(`desktop/brand.js`), the asset resolver (`desktop/assets.js`), the warning
words (`src/text/warnings.js`) and the `--idle-lock` parser
(`src/flags/idleLock.js`). The Android shell runs the same host. Tests in
`test/desktop/`, `test/text/` and `test/flags/`, with the ipc injected as
plain handler calls (no Electron) and the fake driver in both delivery
modes.

Interfaces:

- `createDesktopHost({ dataDir, drivers, switches, send, now,
  unlockFailureDelayMs, network, probe, hardware, nativeCredentials,
  nativeScanner, groupInvitePolicy, policy, userSettings, torDrivers,
  torNetwork, torProbe, defaultHalf, tor, torAvailable, pastedBridges,
  torHalfAt, noticeWhileLocked, scorePassphrase, vaultMode, updates,
  appVersion, rooms, … })` → `{ handlers, channels, capabilities, lock, unlocked, idle, close
  }`. Every handler answers `{ ok: true, value }` or `{ ok: false, error }`
  with the error passed through `safeLine`. Exports `EVENTS`,
  `HOST_CAPABILITY_NAMES`, `hostCapabilities(driver)` and
  `CHANNEL_CAPABILITY`.
- `desktop/preload.cjs` exposes one object, under the name given by the
  renderer argument `--phoenician-bridge=<name>`, with one method per host
  channel and `onEvent`. The launcher passes `brand.bridgeName` as that
  argument (`additionalArguments`), so a brand with its own renderer finds
  the bridge under its own global. A missing or odd name makes the preload
  throw and expose nothing.
- `desktop/brand.js`: `checkBrand(brand)`, `brandDrivers(brand, options)`,
  `brandNetwork(brand, flags)`.
- `desktop/assets.js`: `MIME`, `createAssetResolver({ origin, assets, root
  })` (the origin and the asset map are the caller's).

**Tor and Direct halves.** The host takes a second driver set, `torDrivers`,
built by the launcher with the proxy options; its ids and order must equal
`drivers`' ("torDrivers must match drivers by id and order", a `TypeError`
at construction), because the session sizes both halves' records from
`drivers`. With `torDrivers` the host opens profiles with `halves: HALVES`,
without it `['direct']`, and a one-half build's answers carry no `half` and
no `halves`. `defaultHalf` (`'direct'` unless given) must be one of the
build's halves.

- `profile:unlock { pin, half? }` and `profile:create { pin, confirm,
  switches?, half? }`: `half` defaults to `defaultHalf` and anything outside
  the build's halves is `invalid half`, refused before any PIN work, with a
  PIN buffer wiped. The host starts the engine on `session.forHalf(half)`.
  The half is chosen by the caller, not by the credential.
- `laneState(chosen, half)`: the Tor half runs every driver of `torDrivers`
  whatever the switches; the Direct half runs the switched-on drivers of
  `drivers`.
- `app:state` carries `appVersion` when the host was given one. The
  launcher passes the version it read from the packaged `package.json` at
  start, or `app.getVersion()` when that file gives no x.y.z version, with
  updates on or off.
- `app:state` gains `halves` and `half` in a two-half build. `half` is the
  pre-selected half (`preselectedHalf({ creating })`). On the unlock screen
  it is the half last unlocked or created in this process (the active one
  while unlocked; after a lock the one just used, held in the host's memory
  because the launcher reloads the renderer on a lock); otherwise `'tor'`
  when `defaultHalf` is `'tor'` (the launcher's `--tor` wins); otherwise the
  remembered half in `half.json`; otherwise the create screen's rule below.
  On every create screen, the first profile's and the one after a New
  Identity alike (`create`; also the `profile:new-identity` reply), it is
  `'tor'` when `defaultHalf` is `'tor'` or a bundled tor is in use, else
  `'tor'` when `await torProbe()` is true, else `defaultHalf`: Tor is
  offered first, but only when a tor is there, and a New Identity does not
  carry over the half last used. The launcher's `--tor` sets `defaultHalf:
  'tor'`.
- The remembered half (`src/session/halfSetting.js`, `half.json`, `{ v: 1,
  half }`, device-level beside `tor.json`) is the desktop's counterpart of
  Android's `Settings.tor`: the half offered first survives a restart. It is
  written in the same two places as on Android: the renderer's half switch
  calls `half:write` (`{ half }`, locked only, a two-half build only;
  preload and bridge `setHalf`) on every user change, and `profile:create`
  writes the half it created in (best effort: a failed write does not fail
  the create). `profile:unlock` never writes it. The file holds which half
  the device offers first, not which profile or PIN opened it.
- `chat:overview` gains `half`, and `network` is the active half's: `{ mode:
  'tor', proxy, reachable }` from `torNetwork` and `torProbe` in the Tor
  half, `{ mode: 'direct', proxy: null, reachable: null }` in the Direct
  half; the probe runs only in the Tor half and its cache resets on each
  unlock. A one-half build reports `network` and `probe` as given.
- `drivers:read` in the Tor half lists the Tor set, every driver on, with
  `fixed: true`; `drivers:write` there refuses with `TOR_HALF_NETWORKS` and
  writes nothing.
- The launcher builds `drivers` with `network: {}` and, when the brand has
  `network`, `torDrivers` plus `torNetwork`/`torProbe` from
  `brandNetwork(brand, …)`. Both get the bundled tor's flags when it is in
  use ("Bundled tor"), else `EXTERNAL_TOR_FLAGS`: `{ proxy }` when `--proxy`
  is given, `{ tor: true }` otherwise. A brand without `network` passes none
  of them, so `--tor` and `--proxy` change nothing there, and the build has
  one half.

Rules of the host:

- **Credential words.** Desktop types a passphrase and Android's native
  screens take a PIN, so the words follow the existing `credentials` value
  (`'native'` on Android, in `app:state` and the host's `nativeCredentials`)
  rather than a new brand flag. `src/text/credentials.js` holds
  `CREDENTIAL_WORDS = { native, typed }` (two tables with the same keys) and
  `credentialWords(credentials)`: `'native'` gets `native`, anything else
  `typed`. It lives under `src/text/`, not `desktop/renderer/`, because the
  host needs it and the Android Node bundle must carry no renderer file
  (`test/android/hardening.test.mjs`); the renderer gets it as
  `/credentials.js` from `RENDERER_ASSETS`, which `androidWebAssets` copies.
  `profile:create` takes `tooShort` and `mismatch` (native only, see the
  next item), and the collision refusal `different`, from
  `credentialWords(nativeCredentials ? 'native' : undefined)`. The unlock
  path is the same for both.
- **Passphrase strength.** With `nativeCredentials` false, `profile:create`
  checks the new passphrase with core's
  `strength.js#validatePassphraseCredential` (at least
  `MIN_PASSPHRASE_LENGTH` characters, zxcvbn score at least
  `MIN_PASSPHRASE_SCORE`) and refuses with core's `message`, so the renderer
  cannot skip the rule and shows the host's words. Oversized input is
  refused as `invalid PIN` before scoring; bytes are decoded to a string to
  score (core compares strings, so the bytes' constant-time compare does not
  apply here; a byte entry with a string confirmation is a mismatch).
  Android's native screens have their own rule, checked in Kotlin ("New
  credentials and the unlock field"); a native `profile:create` never
  scores. The check runs at creation only, never at unlock, so it adds no
  work to the unlock path (`test/desktop/host-strength.test.mjs` counts
  scorer calls across unlocks), and a profile whose passphrase would not
  pass it still unlocks. The scorer is
  `src/session/strength.js#scoreTypedPassphrase` (host option
  `scorePassphrase`, injectable for tests). It reads core's vendored
  `js/lib/vendor/zxcvbn.js` on the first call and runs it through
  `vm.compileFunction` with its own `module`, not through `require`: core's
  `package.json` is `"type": "module"`, so `require` loads the UMD bundle as
  ESM and it sets a `zxcvbn` global instead of exporting. Reading the file
  by path keeps it out of the Android module graph (`android/assets.mjs`
  follows only static imports), so the APK never stages the 800 KB file.
- **Changing typed credentials.** `profile:change-credentials` `{ current,
  normal, duress, duressMode, normalConfirm, duressConfirm }` is registered
  for typed credentials too, so the desktop's Change Passphrase and duress
  screens use the same `changePins` as Android's Change PINs;
  `profile:rekey` stays native only. Every field is a `Uint8Array` or
  absent, and all of them are wiped on every path. Without
  `nativeCredentials`, a new normal or duress passphrase passes the create
  rule, `checkTypedPassphrase` with its confirm and `scorePassphrase`, and
  is refused with core's message; with `nativeCredentials`, the confirms are
  not checked (the Kotlin screens check them) and `MIN_NEW_PIN_LENGTH`
  applies. The check runs before the current credential is tried, so a
  refusal says nothing about it. A wrong current credential still answers
  `false` after `unlockFailureDelayMs`, and a collision still maps to
  `credentials.different`, whichever mode was asked. Tests in
  `test/desktop/host-typed-credentials.test.mjs`.
- **A credential change holds the app until it ends.** The reseal takes
  seconds. If the app stayed usable while it ran, a second change would wait
  in the host's queue and then fail against the old credential, and a lock
  would wait behind it unseen. So `changePins` refuses a second change while
  one runs with `credentials.alreadyChanging` ("Your PINs are already being
  changed."), wiping its buffers; the flag drops when the change ends,
  whether it succeeded, was refused or threw. The renderer shows a spinner
  over the app with `credentials.changing` ("Changing your PINs…" or
  "Changing your passphrases…") and "Keep the app open until it finishes.",
  and marks everything behind it `inert`, so no click or key reaches send,
  lock, the menus or a second change; both come off in a `finally`.
  Android's `NormalPinActivity` and `DuressActivity` show an indeterminate
  `ProgressBar` with `changing_pins` and ignore Back and the Back button
  until the host answers.
- **One channel set.** The channels that every build registers include
  `app:state`, `profile:create`, `profile:unlock`, `session:lock`,
  `chat:overview`, `chat:add`, `chat:address`, `chat:invite`,
  `chat:connect`, `chat:accept`, `chat:decline`, `chat:send`, `chat:react`,
  `image:send`, `image:fetch`, `chat:safety`, `chat:verify`,
  `chat:accept-key`, `chat:reject-key`, `chat:undo-refusal`, `chat:rotate`,
  `chat:remove`, `chat:history`, `chat:clear`, `chat:clear-all`,
  `chat:retention`, the five route channels ("Two routes"), the `group:`
  channels, `profile:change-credentials` (both credential kinds) and
  `profile:rekey` with `nativeCredentials`. Each checks its arguments
  (types, lengths, the id patterns, the PIN byte rules). `group:history` is
  open to every driver because the engine serves it for every driver.
  `chat:delete` `{ contactId, historyId }` and `group:delete` `{ groupId,
  historyId }` (preload and Android bridge `deleteMessage`,
  `deleteGroupMessage`) are open to every driver too, with no
  `CHANNEL_CAPABILITY` entry, checked by the same contact, group and history
  id rules as `group:history`. A `historyId` exists only when history is
  kept, so a front end without kept history never has one to send.
- **A channel the driver lacks** (`CHANNEL_CAPABILITY`: `chat:add` needs
  `addById`, `chat:invite` and `chat:connect` `invite`, `chat:address`
  `address`, `chat:react` `reactions`, `image:send` and `image:fetch`
  `images`) stays registered and answers `{ ok: false, error }` before any
  other check, locked or not, with the engine's own refusal words ("This
  network cannot add a contact by address.", "This network has no invitation
  links.", "This network has no reactions.", "This network carries no
  images."; "This network has no long-term address." for `chat:address`,
  which the engine does not gate). So the preload is the same for every
  build and a front end sees an ordinary refusal.
- **Requests.** `chat:accept` and `chat:decline` take `publicKey` (a string
  of at most 64, Tox's form) or `requestId` (a positive integer, SimpleX's
  form) and pass it to the engine, whose `normalizeRequest` names it. A
  malformed but well-typed key is "No such pending request." (the engine's
  rule), and declining twice refuses the second time. The `request` event
  and the overview's `requests` carry the driver's request view as given
  (string fields through `safeLine`, integers as they are, anything else
  dropped) plus `receivedAt` in the overview.
- **The overview.** `myToxId` is there only when a running driver has
  `addById`. `online` is the engine's `online`, which follows the
  connection's events; the host attaches its event listeners after
  `startEngine` resolves, so an `online` event during start is not forwarded
  and the overview is where a front end learns it. `capabilities` is
  `hostCapabilities(driver)`, the eight names of `HOST_CAPABILITY_NAMES`,
  and the brand's `store` ("The store channels"), frozen; the renderer needs
  `reactions` to hide the reaction buttons on a driver without them.
- **Peer text.** Every contact view a channel returns has its name through
  `safeLine`; message and history text through `safeText`; group and member
  names, the proposal's `fromName`, `name` and `address`, and `groupEnded`'s
  `reason` through `safeLine`; `chat:address` and an invitation link through
  `safeLine`. `target` on `message` and on history lines only when the
  engine gives one (a driver with `reactions`). `groupMessage` carries
  `historyId` for every driver. `image:failed` reasons come from one list
  for both media kinds (`interrupted` for a file transfer, `timeout` for
  pieces); anything else is `invalid`.
- **Images.** The cap is `imageMaxBytes(driver)`; with two drivers, the
  largest one first and then the contact's driver's ("Two drivers").
  `image:fetch` answers the engine's `{ id, status }` for `media: 'file'`,
  and for `'pieces'`: `{ id, status: 'ready' }` with the bytes only in
  `image:data`, or `{ id, status: 'arriving' }` while pieces are missing
  (`NOT_READY`). A kept image answers `{ id, status: 'kept' }` for both
  kinds (a complete `'pieces'` image is kept on its last piece, so its first
  fetch already opens the cell). `image:announced` carries `expiring`
  (`false` only when the engine says so). `chat:history` image lines are `{
  id, kind, image: { id, mime, bytes, w, h, state, expiring, exportable, own
  }, at, expiresAt }` (and `route` with two drivers), checked by
  `historyImageView` as `imageAnnounced` is plus `state` one of `kept`,
  `announced`, `gone`; a line that fails the check is dropped. `exportable`
  and `own` are `true` only when the engine says exactly `true`.
- **Export channels** ("The export rule" under "Engine").
  `image:allow-export` and `image:export` take `{ contactId, historyId }` or
  `{ contactId, imageId }`, checked as `vault:keep` is (`imageRef`);
  `vault:export` takes `{ vaultId }`. All three need the `images` capability
  and are refused while locked. `image:allow-export` answers `{ id }`;
  `image:export` and `vault:export` answer `{ mime, bytes }`. A refusal by
  the engine is the ordinary `{ ok: false, error }` with no bytes: the host
  adds no rule of its own and never reads the image, so a renderer that asks
  for an export the engine refuses gets nothing. `vault:list` entries gain
  `exportable`. The engine's `imageExportable` reaches the renderer as
  `image:exportable { contactId, id }`. `image:ask-export` takes the same
  argument as `image:export`, answers `{ id }`, or `{ already: true }` when
  the engine says `ALREADY_ASKED` (the renderer forgets its asked marks at a
  page reload and the engine at a stop, so the two can differ; the renderer
  then marks the image as asked instead of showing an error), and the
  engine's `imageExportAsked` reaches the renderer as `image:export-asked {
  contactId, name, id }`; the bridge and the preload name it `askExport`.
  `image:announced` says nothing about it: a new line starts not exportable.
  `desktop/preload.cjs` and `android/web/bridge.js` name them `allowExport`,
  `exportImage` and `exportVaultImage`; the bridge decodes the two replies'
  `bytes`.
- **Neutral words.** Host input errors name no network (`invalid address`,
  not a Tox ID). The warning words in `src/text/warnings.js` say "the
  network" or "another app", and `OVERSIZE_IMAGE` states the build driver's
  cap (`engineWarningText(warning, name, { imageMaxBytes })`). Group
  warnings include `LINK_FAILED`, `BAD_GROUP_ADDRESS` and `REPLAY`, which
  the engine emits.
- **Duress.** The host must not read which PIN opened a profile: of
  `outcome` it reads only `reject`, and it must add no write to an unlock.
  The tests cover string and byte PINs in both delivery modes.
- **Drivers.** `createDesktopHost` takes one or more drivers and runs the
  switched-on ones ("Two drivers").
- **Brand.** `brand.drivers` is `[{ id, create(options) }]`; the launcher
  calls `create({ dataDir, network })` for each half's set, and
  `brandDrivers` refuses a driver whose `id` differs from its entry. The
  addon path and Tox's bootstrap nodes are the brand's to close over, so the
  launcher passes neither. `brand.network(flags)` (optional) returns `{
  status: { mode, proxy, ... }, probe() }`: proxy parsing differs per
  network (Tox refuses host names, SimpleX takes bracketed IPv6), so it is
  brand code, called once at launch so a bad `--proxy` stops the app; a
  brand without it connects directly. `brand.carrier` (a string) and
  `brand.bridgeName` (a plain identifier) are required by `checkBrand`.
- **The launcher.** Every window turns on content protection, and
  `--idle-lock` goes through a strict parser. `launchDesktop` refuses
  `ELECTRON_RUN_AS_NODE` and checks the brand before it touches Electron;
  the apps' `main.js` entry points keep their own refusal before importing
  it.
- **Chromium has no way out.** The page is local (`app://`, served from
  files by `protocol.handle`), and the app's own traffic (drivers, tor,
  update checks) uses Node or native sockets, so Chromium needs no network
  at all. The CSP (`connect-src 'none'`) and the `webRequest` cancel see
  only the requests Chromium reports to them, so the launcher also closes
  the layer beneath, the same way with Tor on or off:
  - Proxy: the switches `proxy-server=socks5://127.0.0.1:9` and
    `proxy-bypass-list=<-loopback>`, appended before `ready`, and the same
    rule through `ses.setProxy` on `session.defaultSession` and the window's
    session, awaited before the window is made. Nothing is expected to
    listen on loopback port 9, so a request that reaches the network stack
    is refused on the machine. The switch covers traffic that belongs to no
    session, so the launcher drops the other proxy switches
    (`no-proxy-server`, `proxy-pac-url`, `proxy-auto-detect`) a command line
    may carry. A session whose proxy can't be set ends the start before the
    window is made. `<-loopback>` removes Chromium's rule that sends `localhost`
    and `127.0.0.0/8` direct, so the page can't reach a local service such
    as tor's SOCKS port. With SOCKS5, Chromium leaves name lookups to the
    proxy.
  - Resolver: `host-resolver-rules=MAP * 127.0.0.1:9` answers every name
    that is looked up outside the proxy with the same closed address. It is
    an IP address and not Chromium's not-found token because Electron
    doesn't document the token and its spelling has changed; a version that
    doesn't know it would look it up as a host name.
  - WebRTC: the renderer uses none, and the CSP doesn't govern it.
    `force-webrtc-ip-handling-policy=disable_non_proxied_udp`, and
    `setWebRTCIPHandlingPolicy` on every web contents, leave it only TCP
    through the closed proxy.
  - Request filter: `onBeforeRequest` cancels `*://*/*`, `ws://*/*` and
    `wss://*/*`. In a Chromium URL pattern the scheme `*` stands for `http`
    and `https` only, which is also why `app://` still loads.

  `test/desktop/launch.test.mjs` runs `launchDesktop` against a fake
  `electron` (`test/fixtures/desktop/electron.mjs`) and checks what was
  asked of Chromium, and in which order. Only a run of the packaged app
  shows that Chromium obeys.
- **The store channels.** A brand asks for Phoenician Vault's store with
  `vaultMode: true` (`checkBrand` refuses a non-boolean); the launcher
  passes it to `createDesktopHost({ vaultMode })`, which adds `store:
  vaultMode` to `capabilities` (the overview's and the host's; not to a
  transport's, since it comes from the brand, not a driver). The channels
  below need `'store'` in `CHANNEL_CAPABILITY`, so a brand without the vault
  mode gets "This app has no file store." from every one, locked or not, as
  with a driver capability; with it, every one is `locked` until an unlock.
  They run over the engine's "Store" methods, so a session with no network
  switched on answers `NO_NETWORK`. No channel names a device or the mirror.
  - `store:list` `()` → `[{ id, mime, bytes, title, at }]`, the title
    through `safeLine` again on the way out; `store:quarantine` `()` →
    `[{ id, mime, bytes, at }]`.
  - `store:add` `{ mime, title?, bytes }`: `mime` one of `VAULT_MIME_TYPES`,
    `title` a string of at most 1,024 (the engine cuts it to 80), `bytes` a
    `Uint8Array` of 1 to `STORE_FILE_MAX_BYTES` (core's
    `VAULT_CHUNKED_MEMORY_MAX_BYTES`, what one IPC call carries in memory);
    the host's copy is zeroed after the add. → the file id.
  - `store:read` `{ id, from, to }` → `{ size, bytes }`: plaintext goes only
    to the renderer, and only in ranges of at most `STORE_READ_MAX_BYTES`
    (4 MiB). `size` is `storeFileSize`, so a first read of `{ from: 0, to:
    0 }` learns it; a `to` past `size` is refused before any read.
  - `store:seal` `{ id }` → the sealed file (`sealStoreFile`'s pieces
    joined), refused as `TOO_LARGE` once the sealed output, header included,
    passes `STORE_FILE_MAX_BYTES`;
    the renderer saves it. `store:take` `{ bytes }` (a sealed file of the
    same bounds) → `{ quarantineId }`.
  - `store:card` `()` → `{ text, fingerprint }`, both through `safeLine`.
    `store:upgrade-identity` `()` replaces an identity made by an older
    version, for which `store:card` is refused.
  - `store:remove`, `store:accept`, `store:discard` `{ id }` → `true`.
  - Ids are 32 lowercase hex characters; anything else is refused before
    the engine. Nothing here writes a file outside the container: the test
    looks for the plaintext in every file under the data directory.
  - The size at create. With `vaultMode`, `app:state` carries
    `containerSizes` (`CONTAINER_SIZE_CHOICES`: every one of core's
    `CONTAINER_SIZES` as `{ bytes, on }`, only 1 GiB is on) whenever a
    profile may be made, and so does the `profile:new-identity` reply.
    `profile:create` then needs `containerBytes`, one of the sizes that are
    on, and passes it to the session's `create`; without `vaultMode` a
    `containerBytes` is refused. Both refusals come before anything is
    written.

## Renderer (`desktop/renderer/`)

One renderer for every build, on the desktop and in the Android web view.
`RENDERER_ASSETS` lists its files; `app.js` holds the screens.

Interfaces:

- `desktop/assets.js`: `RENDERER_ASSETS` (URL path → path from the engine
  root) and `rendererAssets(enginePrefix)`, the same map with a prefix, for
  an app whose engine is a submodule:
  `rendererAssets('lib/phoenician-chat-engine/')` as its `brand.assets`,
  plus its own files.
- `desktop/rendererBrand.js`: `rendererBrand(brand, { imageMaxBytes })` → `{
  bridgeName, productName, glyphs, wordmark, carrier, legalNotice, about,
  license, words, networks, imageMaxBytes }`, `readBrandLicense(brand)`,
  `brandModuleSource(view)`, `brandModuleOf(brand, drivers)` (the launcher's
  module, with `largestImageMaxBytes(drivers)`), `BRAND_MODULE_PATH`
  (`/brand.js`), `DEFAULT_WORDS`. `checkBrand` runs `rendererBrand` so a bad
  brand stops the app at launch.

### Tor and Direct halves

With two entries in `app:state.halves`, `showUnlock()` and
`showOnboarding()` put a selector in the gate's `extras`:
`halvesWords(labels)` first (the brand's `BRAND.networks` labels in order),
then a `.switch-row` reading "Tor: On" or "Tor: Off" (`SWITCH_STATE_WORDS`,
green `--success` or red `--danger`, in a fixed-width `.switch-state` so the
switch does not move when the word changes) with one switch to its right, an
`input type=checkbox role=switch class=switch` named `HALF_WORDS.tor.label`
by `aria-label` (on is Tor, off is Direct), then one hint line showing the
selected half's `HALF_WORDS` hint (both updated on `change`). The fieldset
has no border or padding, and `.gate .switch` fixes the switch's width
against `.gate input`'s `width: 100%`. A checkbox with `role=switch` keeps
native form semantics and keyboard (Space toggles it, `:focus-visible` shows
focus), and `.switch` in `app.css` draws it from core's colour tokens.

The switch is pre-set from `app:state.half`, which after a lock in this
process is the half just used; the host keeps it, because the launcher
reloads the renderer on every lock. `unlock` and `createProfile` send `half`
only from a two-half gate; a one-half build, or any pair other than exactly
`tor` and `direct`, draws no selector and sends no `half`.

`HALF_WORDS` and `halvesWords` live in `words.js` so the terminal and the
Android strings use the same words; `test/desktop/words.test.mjs` checks
their wording. `halvesWords` names the brand's networks: two labels give "a
separate pair of Tox and SimpleX IDs", one gives "a separate Tox ID", none
gives "separate IDs"; the second sentence is the same in all three, and no
form says "half", which is vague. The engine's own Android `halves_hint` is
the no-label form, and each brand overrides it with its own, as it does
`half_tor_hint`.

`topbar()` shows the active half in the status line ("Gate controls" under
"Bundled tor") next to `networkNote()`. With an external Tor the note is
"Tor at <proxy>" and, when the probe says `reachable === false` and the app
is not online, "Nothing answers at <proxy>." and the credential set's
`torStart` ("Start Tor." on desktop, "Start Tor (or Orbot)." in the Android
web view; see "Credential words" under "Host"). It names no other half and
no flag. The Networks button is hidden when `state.half === 'tor'`, because
the Tor half runs every network and its `drivers:write` is refused.

### Brand data reaches the renderer as a generated module

The launcher serves `app://<origin>/brand.js` (exact URL match) from
`brandModuleSource`, which writes the view as a JSON string parsed by
`JSON.parse`, so brand text is data, never code. It is not in the asset map.
It needs no channel, and the CSP (`script-src 'self'`) allows it. The
renderer finds its bridge as `window[BRAND.bridgeName]`, so it names no
global of its own.

### Brand fields

All are optional except `carrier` and `bridgeName`: `productName` (title,
top bar), `glyphs` (PIN screen and top bar), `wordmark` (a mark shown in
place of `glyphs`), `networks` (each network's label and mark),
`legalNotice` (a string of lines; the first line is the About title),
`words` (`connected`, `ownId`, `idPlaceholder`, `requests`, with defaults in
`DEFAULT_WORDS`; a Tox brand says "Tox ID"). Unknown word names are dropped;
each is 1 to 80 characters. `carrier` fills "carried over …" on the empty
screen.

### About: license and source

`about` (optional) is the About window's text: a list of lines, the first
the title, each a string or a list of parts: a string, `{ text, license:
true }`, `{ text, address }` (https only) or `{ text, report }` (a plain
email address). Without it About shows the `legalNotice` lines, which the
terminal always prints. `licenseFile` is a path under `brand.root`. A
license part opens that file's text in the app, and works with no network.
An address part shows the address with a Copy button. About never opens a
browser: the app has no way out to one (Android blocks every WebView
navigation, the desktop denies navigation and new windows), and one added
for About would let a tap make a request outside the app's Tor and leave the
visit in the browser's history. The person pastes the address where they
choose. The license travels in the brand module, read once by
`readBrandLicense` when the module is built (at desktop launch, at Android
staging), so About needs no host channel, and no file read at run time.
`checkBrand` doesn't read it: Android's Node tree has no license file. A
link whose license wasn't given is plain text. Copy is `clipboard:text` on
the desktop (below) and the native `text:copy` on Android.

### About: report a problem

A report part opens a window with the email address and a short text, each
with a Copy button. It opens no email app, for the same reason About opens
no browser. The text is `problemReport` in `desktop/renderer/words.js`:
product, version, platform name, the status line the top bar shows, and each
network as connected, not connected or off. It has no IDs, contacts,
profile, proxy address, device model or system version. The app sends and
stores none of it. The version is the update view's `current`, or
`app:state`'s `appVersion` when there is no update view; with neither it
says "unknown".

### Copying text on the desktop

Every Copy button goes through the launcher's write-only channel
`clipboard:text` (`desktop/textClipboard.js`, bridge method `copyText`,
outside `host.channels`). The deny-all permission handlers refuse the page's
own `navigator.clipboard.writeText` (`NotAllowedError` in Electron 44 on
Linux). A channel, and not an exception for `clipboard-sanitized-write`,
keeps every permission denied. The main process refuses a sender outside the
app's origin and a locked app, and writes only a non-empty string of at most
`MAX_COPY_CHARS` (8,192; a message is at most 4,096 bytes). Nothing reads
the clipboard. The accepted cost: a compromised page can put any text of
that size on the clipboard while the app is unlocked. A refused copy is
reported and never falls back to the page's clipboard. Copied text is not
cleared or marked on the desktop.

### Image limits

They are `imageLimits(BRAND.imageMaxBytes)`: the shared limits with the
largest cap over the brand's drivers, which the launcher passes into the
brand module (`brandModuleOf(brand, drivers)`). A missing cap gives
`maxBytes: 0`, so nothing can be prepared; the picker is hidden anyway
without `images`. A tap after an interrupted transfer keeps the last count
instead of resetting it to 0.

### Progress patches the image; structural changes re-render

`render()` rebuilds the whole screen, so calling it on every image piece
would take focus and the caret from the message box while an image moves
(and on Android make the soft keyboard flicker). `updateImage` (progress,
sent counts, tap, data, shown, failed, and eviction from the cache) changes
`state.images` and replaces only the elements carrying that image's
`data-image-key`, built by the same `imageView` a full render uses, so the
result is identical; an image not on screen changes state only. The
ten-second in-flight timer (stall words) patches the same way. A new image
line (announced, or sent from the picker), messages, receipts, presence,
lock and unlock call `render()`. The key is compared with `getAttribute`,
not put in a selector, since it holds a newline and a peer-chosen id.

### The message boxes are kept inputs

They carry `data-keep` (`composer-<contactId>`, `composer-group-<groupId>`),
so a full render puts back focus, caret and scroll only into the same
conversation's box, and only when it was focused. `render()` carries the
draft text into whichever box is on screen.

### The transcript sticks to the bottom

When the keyboard opens on a phone the WebView shrinks (the activity is
`adjustResize`), which would push the newest message out of view if the
renderer scrolled only inside `render()`. `createTranscriptStick({ win })`
in `stick.js` holds one rule: it remembers whether the transcript is at the
bottom (within 40 px, updated on its `scroll` event), and whenever the
transcript's viewport or content changes height it scrolls back to the
bottom only if it was there, never when the user has scrolled up to read.
The triggers are the window's `resize` and `visualViewport`'s `resize` (the
keyboard), the composer's `focus`, a `ResizeObserver` on the transcript and
each of its bubbles (an image bubble appearing, its picture decoding,
`patchImage` swapping its label, a progress label wrapping) and any image's
`load` (caught in the capture phase, since `load` does not bubble). One
observer on the content rather than a scroll call in each feature means a
new bubble type needs no code of its own. `ResizeObserver` is
feature-detected (jsdom has none); the other triggers still work without it.
`render()` rebuilds the transcript, so it calls `attach(messages, key,
composer)` each time: a new conversation key starts at the bottom, the same
key keeps the remembered state and, if scrolled up, the remembered
`scrollTop`. Only the transcript's `scrollTop` is set, never the focus or
caret of the kept inputs. In `app.css` the transcript is the one scroller
(`min-height: 0`, `flex: 1`) and the composer does not shrink (`flex-shrink:
0`), so with `adjustResize` the transcript shrinks and the composer stays
pinned below it. Tests: `test/desktop/stick.test.mjs` drives a fake
scroller, window, composer and observer; real layout and the keyboard are
checked on the phone.

### On a touch device the app never focuses the message box itself

Focusing the box after a send, an image send or opening a conversation or
group would bring the soft keyboard back up, and on a small screen it hides
the messages. `touch.js#isTouchDevice(win)` asks `win.matchMedia('(pointer:
coarse)')`, feature-detected (no `matchMedia`, a `null` result or a throw
counts as not touch, so the desktop default holds); the renderer has no
Android host flag, and the Android WebView reports a coarse pointer.
`focusComposer()` in `app.js` goes through `focusUnlessTouch(window, box)`,
so on touch the keyboard opens only when the user taps the box; with a mouse
the box is focused after a send and on opening a conversation. The
kept-input restore after a full render is not a programmatic focus of this
kind: a box the user focused keeps focus, caret and draft on touch too.
Dialog, form and scan focus (`modal`, `gate`, the add forms, `applyScan`)
are not the message box and stay. The query is read at each call, so a
convertible that switches pointer follows it. Tests:
`test/desktop/touch.test.mjs` and the touch cases in
`renderer-focus.test.mjs` (a fake `matchMedia` passed to `runRenderer` as
`win`).

### With a chat open the narrow top bar shows only Lock; the chat's actions sit in one menu

The layout is chosen by both a state flag and a media query: `render()` puts
`chat-open` on `.layout` and on `.topbar` when a conversation or group is
open, and only inside `@media (max-width: 700px)` does `.topbar.chat-open
.off-chat` hide. Every top-bar button but Lock carries `off-chat`, and so do
the connection line and the plain proxy note; a proxy warning (`net warn`)
stays, since it explains why nothing arrives. A wide window, where sidebar
and conversation are both visible, keeps the full top bar. The conversation
head keeps back, the online dot, the name, the network labels (one per
route), the verified check or the not-verified tag and the state tag, and
ends in a × close button (`closeButton()`, the same `closeConversation` as
back): back shows only at phone width, × only above it, so a wide window can
close a conversation without opening another. Everything else goes into
`headMenu()`: Safety number, Offer relay route, Offer direct route, Withdraw
(also in the waiting banner), the Send over and Keep messages pickers as
labelled rows, Clear, the undo of a refused key, New key and Remove. The
menu folds on every width, so the head is the same on desktop and phone.
Banners that need a decision (route offer sheet, waiting for their answer,
fall-back confirm, key change) stay in the conversation body. It is a
disclosure: a button with `aria-haspopup`, `aria-expanded` and
`aria-controls`, and a panel that is always in the DOM with `hidden` while
closed, so a picker keeps its value and tests reach the items without
opening it. The pickers are `menuChoices()` groups (`role="radiogroup"`, one
`role="radio"` button per choice with `aria-checked`), not `select`s: a
native `select` opens its list in a separate popup window, and under some
window managers (seen in WSLg) a click outside raises the main window over
that popup instead of closing it, leaving both open. The panel takes no
`role="menu"`. It closes on a choice (an item's or a choice button's click),
on Escape (focus back to the button), on a click outside (one `document`
listener) and on the button. The open state is kept per conversation key
across a full render, so an incoming message does not shut it, and is
dropped when another conversation or none is shown. The panel opens to the
left of the button (`right: 0`) unless that would cross the screen's left
edge: on the button's click the renderer measures the button and the panel,
and when `button.right - panel.width` is under `HEAD_MENU_EDGE_PX` (8) the
panel takes `data-align="start"` and opens from the button's left edge (a
long name on a narrow screen wraps the button to the start of a line). The
side is measured only on that click and kept beside the open state
(`headMenuAlignStart`), because a full render builds the head detached,
where every rect is zero; a button with no width never flips. A group head
folds its actions (Invite, Allow or Stop proposals, Propose someone, Leave)
only when it has more than one; a member who can only Leave keeps the plain
button. Tests: `test/desktop/renderer-chat-menu.test.mjs`, the menu case in
`renderer-routes.test.mjs` and the group case in `renderer-run.test.mjs`.

### Each network's connection state

The top bar has two lines. In the direct half, and with one network, the
first is the overall status: "Connected" (with its route) once any network
is online, else "Connecting…", and "Not connected" after a failed tor.

In the Tor half with several networks the first line and its dot are Tor's
own state (`torState()`, `TOR_LINE_WORDS`), since each network has its own
on the second line. An overall status there said "Connecting via Tor…" with
Tor up, whenever SimpleX had nothing to connect to and Tox was still
looking for the network, which read as SimpleX going around Tor.

| Line | When |
|---|---|
| Connecting to Tor… | tor is starting or restarting, or the device has no connection |
| Connected to Tor | tor has bootstrapped, or a network is online over it |
| Connected to a Tor bridge | the same, with the built-in tor running a bridge |
| Not connected to Tor | tor failed to start or stopped, or nothing answers at the proxy |

The add-contact buttons follow the same state (`canReachNetwork()`), so the
line and the buttons can't disagree. Two limits:

- tor's bootstrap percentage stays at 100 after its connection is lost, and
  with no ControlPort nothing it logs says so: with its connections cut for
  100 s it wrote only path errors, different ones for a silent and a refused
  connection. The renderer therefore also reads `navigator.onLine` in the
  Tor half (`deviceOffline()`), at the overview poll. That sees a device
  with no connection, not a router without internet. Android is left out:
  its WebView needs `ACCESS_NETWORK_STATE` to know, which the app doesn't
  hold. A network that is online outweighs it. In the cases it misses, the line stays
  "Connected to Tor" while each network says "Connecting…" once it notices.
- With your own Tor, the app knows only that something answers at the proxy.

With more than one
network, the second line (`networkLine()`) lists every network with a dot
and one of `NETWORK_STATE_WORDS`: "Connected" (green dot), "Connecting…"
(grey), "Failed to Connect" (grey dot, red words, because the network tried
and stopped) and "Disabled" (grey: switched off on the Networks screen,
`state.switchedOff`). A single line naming both networks ("SimpleX
connected · Tox connecting…") read as confusing on the phone. "Failed" is the engine's lane failure (`transports()`'s
`running: false`), which the host passes as `failed` in the overview and in
the `online` event's `transports`; a failed tor marks every network failed.
"Ready" (green dot, since it can be used) is a network that has started and
has nothing to connect to: SimpleX opens a relay connection only once the profile has a contact,
an invitation or an address, so an empty profile would otherwise say
"Connecting…" for good. The driver reports it as `idle` on `online`,
the engine keeps it per lane (`transports()`'s `idle`), and the host sends
`idle: true` per transport, and at the top level once every running network
is idle (`engine.nothingToConnect`): then the overall status says "Ready"
too, also with a green dot, where the first line shows it.
Neither line says "Ready" while tor is starting, stopped or failed, or while
nothing answers at the proxy (`routeUp()`).
The drivers give only a yes or no otherwise (Tox's self connection, SimpleX's relay
connection), so there is no bootstrap percent. Since the narrow top bar is
hidden with a chat open, the conversation itself carries the state of its
own network: `networkWaitNote(id)` adds a `.net-wait` line under the head
while that network is not online (its label and "connecting…"; with one
network, or with no network or a failed tor, the top bar's first line), and
drops it on the `online` event that brings it up. A
group's note follows the group's network. A chat on a network with
`presence` (Tox) whose network is connected while the contact is not shows
`lookingNote(c)` in the same place: "Looking for Bob…", with the minutes
added once one has passed (`lookingForWords`). The time is local: from when
this renderer first saw the contact looked for (its network up, the contact
not), kept in `lookingSince`, dropped once that stops being true
(`pruneLooking` on every overview and `online` event), so it restarts at
each unlock. `patchLooking` rewrites the words every 30 s without a render.
It tells the user their own side is online and searching; Tox gives no
state between "not connected" and "connected" for a friend, so it can't
say whether the contact is offline or not found yet, and it shows nothing
the contact sent (no last-seen time). A store-and-forward network has no
such note. Tests:
`test/desktop/renderer-network-status.test.mjs`.

### Sending progress shows in the bubble

For `media: 'pieces'`, `sendImage` answers `{ id, total }` once the pieces
are queued, before any goes. The renderer adds the `sending` line with the
sender's own picture at once, `sentEarly` keeps a count that beats the
reply, `image:progress { sent }` moves it, and `ready` comes at the last
piece. Pinned by `test/desktop/renderer-image-send.test.mjs` (a two-driver
host with the pieces driver gated at `sendText`: the bubble is up at
"Sending 0%" before any piece, counts one piece at a time, ends as the bare
picture, and the transcript stays at the bottom throughout) and the
two-driver case in `test/android/dispatch.test.mjs`. For `media: 'file'` the
answer is `{ id }` only, so a Tox image shows as sent at once with no count.

### The sidebar with more than one network

With `state.transports`, `shownOwnId()` is empty, so the empty conversation
has no own-ID paragraph: the own Tox ID is one network's address among
several, and the Add contact flow for that network shows it (`showMyId`). A
one-network build keeps the paragraph. The sidebar lists requests, then
Contacts with its add buttons or open form, then Groups, so the add buttons
stay next to the list they add to. `contactRoutes(c)` is `c.routes` (primary
first, as the engine's `#routesOf` orders it), or `[c.transport]` when a
view has no routes; the contact row draws one `contactBadge` per route and
the conversation head one `networkBadge` per route, each labelled from
`networkView`. The keyed state on every pill is the contact's one handshake,
since keys are per contact, not per route. Tests:
`test/desktop/renderer-two-drivers.test.mjs` (no own-ID button or paragraph,
Contacts before Groups, two badges on a two-route row and head, one on a
one-route row) and `renderer-run.test.mjs` (a one-network build keeps the
paragraph).

### Top bar, add flow and intro

The top bar carries no own ID and no address: it is Networks, Settings,
Change PINs (native credentials) or Change Passphrase (typed), File Vault,
Clear Messages, New Identity, Lock, each shown under its own condition and
each with a `data-action` (`networks`, `settings`, `change-pins` or
`change-passphrase`, `vault`, `clear-messages`, `new-identity`, `lock`) so
tests read the order without the words. With more than one network,
`chooseAddContact` opens from a network's add button and offers three ways:
your own code on that network ("My {label} ID": the own ID with `addById`,
else the long-term address with `address`, asked with `myAddress` on that
network only), a one-time code with `invite`, and "Use Contact Code". A
one-network build has no add dialog, so with `address` and no `addById` it
gets a "My address" (`MY_ADDRESS_WORDS`) ghost button
(`data-action="my-address"`) under "Use a link I was given"; a one-network
Tox build shows its ID in the empty conversation only. The PIN screen
(`gate()`) has no About; About is in Settings. The intro's keep sentence is
`keepMessagesWords(state.policy.retentionDefault)`, so a brand or user with
another default reads a true sentence; an unknown value reads as a day.
`.sidebar section > .btn.block + .btn.block` spaces the group openers like
the add openers, which the sidebar's flex gap spaces.

### Capabilities, never a network name

The renderer reads `overview.capabilities`; a missing one is off, so a
capability-less build renders the shell, the contact list and the
conversation only:

- `addById`: "+ Add contact" and the own ID on the empty screen, read from
  `overview.myToxId` only with `addById`.
- `invite`: "+ Invite a contact" and "Use a link I was given" (the host
  gates `chat:connect` on `invite` too). The invitation link and "My
  address" get Copy and Share buttons.
- `address` without `addById`: "My address" (`myAddress`), in the add dialog
  or, with one network, in the sidebar.
- `presence`: the dot follows `online`. Without it (SimpleX) nobody can tell
  whether the contact is online, so the dot is grey until a message or an
  image arrives from them in this unlock, then green until the lock. It used
  to follow `ready`, which stays true for good once the handshake is done, so
  every SimpleX contact read as online. The host keeps who was heard in
  memory, keyed by the session object (`heardBySession`), and passes `heard`
  in the contact and member views: nothing is written, a lock drops it, no
  profile sees another's, and a window recreated while unlocked (Android)
  still shows it. Nothing is sent to the contact. A message that waited on
  the relay counts when it arrives, so green means "heard from since this
  unlock", not "online now". A contact with two routes follows both rules
  and is green when either holds: online on Tox, whichever route is the
  primary (`onlineOnSecondRoute` in the contact view when Tox is the second
  one), or heard over SimpleX in this unlock. A message that came over a
  route with presence doesn't count as heard, so a contact who wrote over
  Tox and left is grey. Without
  presence, a contact with `connected: false` reads "link not used yet" and
  gets a "waiting for them to use the link" banner; a contact without keys
  gets a waiting banner worded by `presence`.
- `history`/`retention`: gate Clear all, Clear, Keep messages, every
  `history` call and the empty-screen and New key copy.
- `images`: the picker. `reactions`: the renderer has no reaction buttons
  and ignores the `reaction` event.
- Requests: a request with `publicKey` shows the key (Tox), one with
  `requestId` the time (SimpleX), and accept/decline pass that one field
  back; any other view (the fake's `{ requester }`) is not shown.

### States and warnings

`stateWords` never says "unverified": that word appears only in the safety
dialogs and the group invite note. Send and Image are disabled until keys
are exchanged and while a key change waits. Request cards and every side
form show their buttons busy while a call runs. The clear-all warning says
that deleted data may still be recoverable from the device's storage.
"Remove" says "connect anew"; retention and Clear say "on this device".

### Bubble actions

A tap or click on a 1:1 or group bubble opens one sheet (`bubbleActions`):
Copy text on text lines, the Vault and export actions on a 1:1 image
(below), Delete, Cancel. A system line opens nothing; a click on an image
placeholder loads the image, and a click that ends a text selection is left
to the selection, so long-press and native selection stay untouched. Copy
puts the bubble's own `line.text` on the clipboard, the already-safe text it
shows (`share.js#copyMessageText`: through the bridge's `copyMessage` where
it has one, otherwise as an address is copied, `share.js#copyText`). On
Android that is the native channel `text:copy`: `MainActivity.copySensitive`
sets the clip with `ClipDescription.EXTRA_IS_SENSITIVE`, so Android 13 and
later hide it in the paste preview and a keyboard that honours the flag
keeps it out of its clipboard history. A copied message may be an expiring
one: below Android 13 the flag is ignored, and the clip is not cleared at
expiry or at lock. A refused native copy is reported as "Couldn't copy" and
does not fall back to the page's clipboard. Copy reports "Copied" or
"Couldn't copy" in a `role="status"` line under the bubble for `COPIED_MS`;
the sheet shows no peer text. Delete asks a second time ("removed from this
device; they keep their copy"), then calls
`deleteMessage`/`deleteGroupMessage` only for a line with a `historyId`
(and, 1:1, with `history` on), and removes the line from the transcript; a
line never kept, such as a live one with history off, is only taken off the
screen. Nothing is sent to the peer.

- **Kept images in history.** `loadHistory` maps a history image line to `{
  kind, image: imageKey(contactId, id), at, historyId, route, expiresAt,
  expiring }` and registers its `state.images` entry unless one is there:
  `kept` and `announced` as an announced placeholder, so a tap fetches it (a
  kept one opens from its cell and answers `kept`); `gone` as failed with
  reason `not-available` (the copy is gone and no new one is asked for),
  also over an existing entry that is not shown. A merge without `force`
  drops a history line whose image key a live line already holds.
- **The expiring choice before a send.** A picked file opens a `modal`
  before anything is prepared or sent (`chooseAndSendImage`): Cancel,
  Expiring with its time (`imageExpiryWords(retention)` in `words.js`: the
  conversation's time, one day for a non-expiring conversation) and
  Non-expiring, each with one line on what it means for both devices. The
  conversation's own setting is the primary button, last, so it has the
  focus. Cancel or a click outside sends nothing; a choice reaches the host
  as `image:send { expiring }` (refused unless it is a boolean). `busy.js`:
  `whileBusy` also releases every button `showBusy` drew busy under its key,
  so the Image button redrawn by the send's own `render()` comes back when
  the send ends.
- **Save to Vault and the Vault dialog.** The sheet offers Save to Vault on
  a shown or kept 1:1 image whose line has `expiring` exactly `false`
  (`canKeepInVault`); the engine refuses anything else. The top bar's File
  Vault (`data-action="vault"`, with `images` and without `store`) lists the
  files newest first, by date and size, with "From my devices" when files
  wait there and "My other devices". Picking a file shows it through
  `imageView` with Remove (confirmed) and Close, and for an exportable file
  a send button for each own device and the export action; then the list
  again.
- **Sealed image files.** The messenger's screens have no control for them;
  the host keeps two channels, gated by `images`. `vault:seal` takes exactly
  one of the shapes in `sealShape` and answers the sealed bytes;
  `vault:open` takes 1 to `VAULT_FILE_MAX_BYTES` bytes and answers `{
  status: 'opened', mime, bytes, expiresAt }` or `{ status: 'refused',
  reason }` (`SEALED_FILE_REFUSALS`: `expired`, `other-profile`,
  `not-sealed`). A sealed file is named `sealedFileName(now)` =
  `phoenician-YYYYMMDD-HHMMSS.phv`, `application/octet-stream`. No content
  provider, share intent or drag source is added.
- **Image lines.** Delete on an image line drops its cache entry
  (`createImageCache().drop`, which revokes the blob URL) and its image
  state, and calls `deleteMessage` with the image's `imageId` (host
  `chat:delete { contactId, imageId }`, engine `deleteImage(contactId,
  imageId)`), live line or history line alike: `imageAnnounced` is emitted
  before the kept entry is recorded, so it cannot carry a `historyId`, and
  the image id is what both lines share. A delete tapped on that line still
  finds the entry: the engine records it in the same `#run` task that
  emitted the event ("Engine", "Kept images", "The hooks"). The engine drops
  that contact's entry for the image (not a group's) and the save wipes its
  cell; an id with no entry (keep time off, or already gone) changes
  nothing. The peer keeps its copy.
- **Exporting an image.** The save action is offered only for a shown or
  kept 1:1 image whose line has `expiring` exactly `false` and is one's own
  or `exportable` (`canExport`): an image from an expiring message has no
  plaintext exit. For a peer's image that is not exportable the sheet offers
  to ask (`canAskExport`), and for one's own to allow it (`canAllowExport`).
  The engine sends `expiring` on `imageAnnounced` and on history image
  lines, and a picture sent from this renderer carries the value `sendImage`
  answered. A confirm comes first and says that the copy is an ordinary file
  which the app can't delete later (`exportWords`). The bytes are the host's
  answer to `image:export` or `vault:export`, not the cached picture, and
  are zeroed after the save (`saveExported`). The file is named
  `savedImageName(mime, now)` = `phoenician-YYYYMMDD-HHMMSS.png|jpg`, never
  a contact name. With `app:state` `imageSave: 'native'` (host option
  `nativeImageSave`, set by `android/node/run.js`) the renderer calls the
  shell's `saveImage({ name, mime, bytes })` and says whether it was saved;
  otherwise it clicks an `a[download]` on a blob URL, revoked after
  `SEALED_URL_MS` (60 s). Desktop `launch.js` installs `guardDownloads(ses,
  ORIGIN)` (`desktop/downloads.js`): `will-download` cancels every URL that
  is not `blob:<ORIGIN>/…` and gives the rest a save dialog with the
  suggested name, so nothing else in the window can start a download.

### Native shell methods

`openCredentials`, `openNewIdentity`, `openScanner` and `saveImage` are the
Android shell's bridge methods, not preload channels; the renderer calls the
first two only when `app:state` says `credentials: 'native'`, the scanner
only with `scanner: 'native'` and `saveImage` only with `imageSave:
'native'`. The hardening test lists the shell's methods beyond the preload
(`NATIVE_SHELL_METHODS`) and allows no other. In a one-driver build "Scan a
code" sits on the add and the link forms; with two drivers the scanner opens
from "Scan QR" under Use Contact Code. Either way a scan fills whichever
form is open.

### QR codes

`qr.js` (`qrModules`, `qrSvg`) encodes in byte mode, error correction M,
versions 1-10, so at most 213 UTF-8 bytes. It imports nothing and builds the
code as one `svg` of `rect`s through `createElementNS`, with no HTML or
`style` attribute; the white background and size come from `app.css`
(`.qr`). `test/desktop/qr.test.mjs` checks every version edge against core's
vendored `qrcode.mjs` and decodes with its `jsQR.js`. `linkBox` puts
`qrBlock(link)` above the text for every caller (own ID, own address,
invitations, the empty screen's ID); a link over 213 bytes shows "Too long
for a QR code" instead, and the text and Copy stay. Only the Android shell
scans; the desktop reads codes from images (below) and the terminal client
shows no code.

### A scan that outlives its screen

Android may destroy `MainActivity` while `ScanActivity` is in front: under
memory pressure, or always with the developer option "Don't keep
activities". The result then reaches a new `MainActivity` whose page has
just loaded, with no form open, and the code used to be dropped. So
`scan:open` takes `{ purpose, network }` (`add`, `connect` or `device`,
and a driver id or `null`); `MainActivity.scanIntent` checks both against
`SCAN_PURPOSE` and `SCAN_NETWORK`, `ScanActivity` hands them back with the
text, and the `scan` event carries them. A page that receives a scan before
it has finished starting (`startedUp` in `app.js`) keeps it, and once the
unlocked screen is drawn it opens that form and fills the code as a live
scan would: nothing is sent until the user submits. A scan after start-up
with no open form is still dropped, as before, and so is a kept scan whose
purpose is unknown or whose network isn't one of the page's networks. The
purpose and network are not secret: the page chose them, and they only
pick which form opens.

### QR codes: export on the desktop

A code on the screen can be saved or copied as a picture:

- `linkBox(link, title, { oneTime })` encodes the code once and passes the
  modules to `addressActions`, which adds "Save QR image"
  (`data-action="save-qr"`) and "Copy QR image" (`copy-qr`) beside Copy. The
  own ID, the own address and the empty screen's ID get both. A one-time
  invitation (`inviteContact` passes `oneTime: true`) gets Copy QR image
  only, so its single-use link is never left in a file. A link too long for
  a code shows neither.
- PNG only, no SVG. `qrPixels(modules, { scale = 8 })` in `qr.js` (still
  import-free) draws black modules on white with the 4-module quiet zone
  into an RGBA `Uint8ClampedArray`. `qrExport.js` (`qrPngBlob`,
  `QR_FILE_NAME`) puts those pixels on a canvas with `putImageData` and
  encodes them with `toBlob('image/png')`; nothing goes through SVG or an
  `<img>`. The file is always `contact-qr.png`, with no timestamp. It is
  saved through the existing `blob:` download that `guardDownloads` turns
  into a save dialog, and the URL is revoked after `SEALED_URL_MS`. The
  renderer can't tell whether the dialog saved or was cancelled, so a save
  shows no "Saved" note, only "Not saved" when encoding fails; the dialog is
  the feedback.
- Copy QR image goes through one write-only channel, `clipboard:qr`
  (`QR_CLIPBOARD_CHANNEL`, bridge method `copyQrImage`), and the note under
  the actions says whether it worked. The renderer sends the **text**, not
  image bytes. `handleQrClipboard(senderUrl, arg, { origin, clipboard,
  nativeImage, ClipboardItem })` in `desktop/qrClipboard.js` (async) refuses
  a sender outside `${origin}/` (`forbidden`), runs `qrClipboardBitmap`
  (`codeText`, `qrModules`, `qrPixels`, then BGRA), encodes it with
  `nativeImage.createFromBitmap(...).toPNG()` and writes
  `clipboard.write([new ClipboardItem({ 'image/png': Blob })])`; any text
  that fails, or a write that rejects, gives `{ ok: true, value: false }`.
  Electron 44's main-process clipboard has no `writeImage` or `readImage`:
  it is promise-based (`clear`, `has`, `read`, `readText`, `write`,
  `writeText`, `selection`), and `write` takes `ClipboardItem`s by MIME
  type. So a compromised renderer can put only a QR code of printable ASCII
  on the clipboard, and the main process never decodes an image. The
  renderer's own `navigator.clipboard.write` would need an exception for
  `clipboard-sanitized-write` in the deny-all permission handlers, which is
  why it isn't used.
- The handler lives in `launch.js`, registered beside the host channels but
  outside `host.channels`, because `host.js` is shared with Android and
  imports no Electron. The preload exposes it; the Android bridge doesn't,
  and the renderer shows Copy QR image only when the bridge has
  `copyQrImage` (`bridgeHas`). The hardening tests pin both.
- Export reads only the text already on screen, on a click, and writes
  nothing to the store. Linux keeps its own traces that Electron can't
  prevent: GTK's file chooser adds the saved file to
  `~/.local/share/recently-used.xbel` (`dontAddToRecent` and
  `clearRecentDocuments` are Windows and macOS only), and a clipboard
  manager may keep the copied image or text in its history. No warning is
  shown for these.
- `codeText(text)` in `scan.js` is the one filter for code text: a string of
  1 to `MAX_SCAN_LENGTH` characters, all in 0x21-0x7E, or `null`.
  `applyScan` uses it, so an Android scan with a control character, bidi
  mark or space fills nothing, and the clipboard channel uses it. Tox IDs,
  SimpleX links and `PHD1:` device cards are all printable ASCII.

### QR codes: import on the desktop

With no webcam scanner, the desktop reads a code from an image: a picked
file, a pasted image or a dropped file.

- Where. `formModal(..., { qrInput })` adds a hidden `input type=file
  accept=PICKER_ACCEPT` (`data-action="qr-file"`) and "Open QR image"
  (`open-qr`) to the form's buttons, and `paste`, `dragover` and `drop`
  listeners to that `form`, only when `!state.nativeScanner`.
  `addContactById` passes the `add-address` input and `connectContact` the
  `connect-link` input. The Vault's Add device form has no import. Each
  listener takes the first file whose type is PNG or JPEG. It fills only its
  own form's input, only if `input.isConnected` when the read finishes, then
  focuses it. The user still presses the form's button. A paste or drop
  without such a file is left to the browser (no `preventDefault`), so a
  link can be pasted as text. Nothing listens on `document`, and
  `scanTarget()` is not used: a paste into one form can't fill another, and
  a read that finishes after Cancel fills nothing. Only the newest read in a
  form may write to it, so a slow image dropped first can't overwrite or
  flag the code read from a later paste. A failure shows one `errorBox` in
  the form's error area. `FORMAT` and `NOT_FOUND` share "No QR code found in
  this image.", because the user's next step is the same.
- The worker. `readQrImage(blob, { makeWorker })` in `qrRead.js` refuses a
  blob over `maxInputBytes` before any worker exists. Otherwise it makes one
  fresh module worker (`new Worker(new URL('./qrWorker.js',
  import.meta.url), { type: 'module' })`) per read and posts it the blob. It
  terminates the worker on its single reply, on `error`/`messageerror`, or
  after `timeoutMs`, whichever comes first; a late reply changes nothing. A
  worker that can't be made or posted to answers `FORMAT`. It passes the
  reply's text through `codeText` again and keeps only the four error codes.
  `qrWorker.js` only imports `qrDecode.js`, side-effect imports core's jsQR
  UMD bundle (which binds `self.jsQR` when no `exports` or `define` exists)
  and sets `self.onmessage`. `handleQrMessage` in `qrDecode.js` imports only
  `./image.js` and `./scan.js`, so it runs under Node in the tests with the
  real jsQR. It reads the header with `readImageHeader` from the blob's
  first `QR_HEADER_BYTES` (256 KiB, not 64: a phone photo's EXIF and ICC
  segments can push the JPEG frame header past 64 KiB, and a header it can't
  find is `FORMAT`). It then refuses `TOO_LARGE` by the header before
  decoding, decodes with `createImageBitmap(blob, { imageOrientation: 'none'
  })`, and refuses `FORMAT` when the decoded size differs from the header.
  `'none'` keeps EXIF rotation from swapping width and height; QR detection
  doesn't care about orientation. It scales onto an `OffscreenCanvas` with
  `scanSize`, reads it with `getImageData`, and runs `jsQR(..., {
  inversionAttempts: 'dontInvert' })`, one pass instead of two. Decoded
  pixels never reach the main thread: only `{ text }` or `{ error }` comes
  back. The worker is not used for anything else. The main process never
  sees the image: a jsQR hang there would block IPC and auto-lock.
- Caps (`QR_READ_LIMITS`): `maxInputBytes` 16 MiB, `maxSide` 8192,
  `maxPixels` 32,000,000, `scanMaxSide` 2560, `scanMaxPixels` 4,000,000,
  `timeoutMs` 5000. jsQR allocates a greyscale matrix and bit matrices of
  `width*height` each on top of the RGBA input, and has open freeze and CPU
  reports upstream, so the decoder never sees more than 4 MP. A 1080x2400
  phone screenshot (2.6 MP) is read unscaled. A tiny code in a huge image
  may not survive the scaling; the answer is "crop it", not a higher cap.
  Only PNG and JPEG pass, by magic bytes, so SVG, GIF, WebP and AVIF never
  reach a decoder.
- Seen in Electron 44.11.5 on WSLg, with this window's CSP, sandbox,
  deny-all permission handlers and request blocking, over `app://`: jsQR's
  UMD bundle runs as a side-effect import in a module worker.
  `OffscreenCanvas` `getImageData` works in the worker. A PNG Tox ID, a JPEG
  SimpleX link and a 3000x3000 PNG (scaled to 2560) decode; GIF bytes give
  `FORMAT` and a blank PNG `NOT_FOUND`. The first read, which compiles jsQR,
  took about 2 s and later ones 0.4-1.6 s, inside the 5 s timeout. The CSP
  has no `worker-src`, so `script-src 'self'` applies: the same-origin
  worker runs and a `blob:` worker is refused. `'share' in navigator` is
  false there. Not seen yet: a phone photo with an EXIF orientation of 6 or
  8, the case where `imageOrientation: 'none'` must keep the decoded size
  equal to the header's.
- Nothing runs before a click, paste or drop: no worker, no jsQR and no
  reader state at unlock (a renderer test counts zero workers). The page
  itself never imports jsQR; only the worker does. All four files are in
  `RENDERER_ASSETS`, so Android stages them too (about 270 KB of jsQR it
  never loads; accepted).

### Host field names

`overview.myToxId` and `addFriend`'s `toxId` argument are the host's names,
which a brand's own renderer may read; they are the only network words the
renderer test allows.

### A brand's own renderer

A brand may bring its own renderer over the same preload.
`test/desktop/other-renderer.test.mjs` runs such a renderer's transport
adapter (`test/fixtures/other-brand/transport.js`, with stubs for the files
it imports) over `desktop/preload.cjs` (run in `vm` with a fake electron
whose `invoke` calls the host) for a tox-like and a simplex-like build. The
fakes rewrite the fake driver's request view to the real drivers' `{
publicKey }` and `{ requestId }` (`withRequestView`); the test also shows
that the adapter drops the fake's own `{ requester }`.

### Groups

The Groups section, new group, invitation view, group conversation (members
bar, Invite, Allow/Stop proposals, Propose someone, Leave, Remove), the five
group events and `groupHistory`:

- The section shows for every build, a capability-less one too: no
  capability gates groups (the engine runs them over every driver), so that
  build shows "+ New group" and "No groups yet."
- How a member is introduced decides the words. `introducedByLink()` is
  `invite` without `addById` (the host's rule is the driver's
  `groupIntroduction`, which the renderer does not see; the two agree for
  both drivers). By link: a propose dialog with a name and a link, and words
  about one-time links. Otherwise: a propose dialog that picks a contact
  (the host takes `contactId` for every driver), the words "be offered a
  connection", and the propose note names the brand's `words.ownId`. A
  proposal offers "Add contact" (`addFriend`) with `addById`, "Connect"
  (`connect`) with `invite`, and only "Dismiss" with neither.
- Kept group history (`groupHistory`, merged by `historyId`) for every
  driver ("Engine", "What is kept"); it loads when a group opens and after
  Join. Clear all also forgets the shown group transcripts and reloads the
  open one, since `clearAllHistory` drops group entries too.
- `forgetGroup` drops the transcript, loaded mark, unread count and
  proposals on `groupEnded`, Leave and Decline.
- Member tags come from `memberTag` (`stateWords` for an invited member);
  the member dot follows `presence` like a contact's.
- Remove says "no further group messages", a partial send "not connected
  yet, or unreachable", and a proposal adds a "You proposed … to the owner."
  line.

### Two drivers

With `overview.transports` (a build with more than one driver), a contact's
controls follow its own network: `capsOf(contact)` is the capabilities of
the `transports` entry whose `id` is the contact's `transport`; without
`transports` it is `overview.capabilities`. That gates the presence dot
(`online` or `ready`), the state tag, the waiting banners, Clear and Keep
messages, the `history` calls, the image picker and New key's "kept messages
are gone" line. The top bar, the side forms, the empty screen and Clear all
stay on the build's union.

- **A contact on a network that is not running** (switched off, or a stored
  `transport` the build lacks: absent from `transports`) gets no
  capabilities, a banner in the engine's words ("That contact's network is
  not running. Nothing can be sent to … or received from them until it
  is."), and disabled Send, Image, New key, Accept new key and Keep old key.
  Remove and Safety number stay: the engine serves both without the lane. A
  lane that failed is still in `transports` (the host's entry has no
  `running`), so its contacts keep their controls and their sends queue, as
  the engine does.
- **The `transport` argument.** `call(method, arg, transport)` adds
  `transport` only when given. "+ Add contact" passes the first `transports`
  entry with `addById`, "+ Invite a contact" and "Use a link I was given"
  the first with `invite` (the host's default rule, made explicit); accept
  and decline pass the request's own `transport`. With one driver nothing is
  passed. Choosing among networks: "Network labels, choice and switches
  screen".
- **Groups by their network.** The engine's group view carries `transport`
  (the derived network of its bound members, `null` for a group with none);
  the host leaves it out with one driver, like a contact's.
  `introducedByLink(g)`, the proposal's action (with the group's `transport`
  on `addFriend`/`connect`) and the member dots read that network's
  capabilities; a group without one falls back to the build's.
- **New groups and invitations by network.** With `transports`, Groups ends
  with one "+ New {label} Group" button per running network in brand order
  (`newNetworkGroupWords`, with `networkBadge`), as Contacts has one add
  button per network; a group needs no capability, so every running network
  gets one. The dialog is titled `newNetworkGroupTitle` and `createGroup`
  gets the network as `transport`. A one-network build keeps "+ New group"
  and passes none. `inviteToGroup` lists only contacts with a route
  (`contactRoutes`) on the group's network, so a listed candidate never
  meets the engine's `CROSS_NETWORK` refusal, and says `groupNetworkWords`
  ("Group messages go over {label}."), the consent note "Two drivers" asks
  for. With nobody to list, the text names the network. A group with no
  network yet (made by the host without one, with no member) lists every
  candidate with its network labels, since the first invitation sets the
  network. Labels come from `networkView`, never from a peer.
- **Image limits** for sending are the contact's network's
  (`imageLimitsOf(c)`: the `transports` entry's `imageMaxBytes`); shown
  images keep the build's largest cap (`BRAND.imageMaxBytes`). See "Two
  drivers", "Image caps over two drivers".
- Labels, the add form's network choice and the switches screen: "Network
  labels, choice and switches screen" below.

Test: `test/desktop/renderer-two-drivers.test.mjs`, both fakes (`prefix:
'tox'` and `'simplex'`), the forms' `transport`, per-contact controls,
groups on each network, and a restart with one network switched off.

### Tests run the renderer

`test/desktop/renderer-run.test.mjs` copies the served files to a temp dir
as the resolver maps them, writes the brand module, and imports `app.js`
against a small fake DOM (`test/desktop/renderer-helpers.mjs`) whose
`innerHTML` throws, over the real host through the preload: a
capability-less build, and a tox-like and a simplex-like build that add a
contact, open the conversation and show a peer message with markup as one
text node, and in both builds create a group from the dialog, invite the
contact, send, show a peer's group message with markup as one text node, and
act on a proposal with the button its capabilities give.

### Change Passphrase, the duress screen and the question after create

Typed credentials only; native builds have Change PINs, which opens the
Kotlin screens. The top bar's Change Passphrase (`change-passphrase`) opens
a modal with two sections and Close. `.normal-section` has the button that
opens the login passphrase screen (`normal`); `.duress-section` has the
`duressNotice` and the button that opens the duress screen (`duress`), under
its own heading so the button does not read as another passphrase field.

Both screens work the same way. The first step takes the new values: the
login screen the new passphrase and its confirm, the duress screen Set or
Remove (`duress-mode`, Set first; Remove asks first), the new duress
passphrase and its confirm (hidden for Remove), and the remove note. Save
leads to a second step, "Confirm your current passphrase", with Back and
Confirm. A wrong current passphrase shows `incorrect` and keeps that step
open; any other refusal shows the host's words on the first step. An empty
new passphrase is refused by the host's create rule. Every field is
`TextEncoder`-encoded, sent through `changeCredentials`
(`profile:change-credentials`) and wiped after the call; the current field
is emptied before each call and every field when the screen closes. A change
that succeeds shows "Passphrases updated."

After `createProfile` succeeds, `showOnboarding` asks `duressAsk` with
`duressNotice` under it (No `duress-no`, Yes `duress-yes`), so the notice is
read where the choice is made. Yes opens the duress screen, and its Save or
Cancel, like No, then enters the app. The words are `credentialWords(...)`'s
(`src/text/credentials.js`). Tests: `renderer-credentials.test.mjs`; tests
that create through the gate answer the question with `submitCreate`
(`renderer-helpers.mjs`).

### Image viewer (`desktop/renderer/viewer.js`)

The viewer's geometry is a pure module: `viewer.js` imports nothing and
touches no DOM, so the gesture maths is tested without a page
(`test/desktop/viewer.test.mjs`) and the renderer only applies the views it
returns. `renderer-hardening.test.mjs` checks it is served, imports nothing
and reads no `document`.

- **The view model.** The picture's natural size and the viewer box are
  `{ width, height }` in CSS px, points are `{ x, y }` in box CSS px, and a
  view is `{ scale, x, y }`: the picture's top-left in the box, drawn as
  `transform: translate(x px, y px) scale(scale)` with
  `transform-origin: 0 0`. Every function takes a view and returns a new
  clamped one (`clampView`), so no gesture can leave the allowed range.
  Zero, missing or non-finite sizes and inputs still give a finite view:
  a stray `NaN` in a transform would blank the picture.
- **Zoom range: fit to `MAX_ZOOM` (4) × fit.** `fitScale` is `min(1,
  box/image)` on both axes: fit shows the whole picture, but never more than
  one image pixel per CSS pixel, so a small picture on a large window is
  shown at its own size and centred instead of blown up into a blur. Zooming
  in goes past 1 only on purpose. `zoomAt` keeps the point under the cursor
  or fingers in place, `ZOOM_STEP` (1.25) is one key press or wheel notch,
  and `toggleZoom` (double tap or click) goes between fit and
  `DOUBLE_TAP_ZOOM` (2) × fit. On each axis a picture larger than the box
  cannot be panned to uncover it, and a smaller one stays centred. `pinch`
  scales by the ratio of the finger distances about their midpoint and pans
  by the midpoint's move, from the view at the pinch's start, so out and
  back in returns to fit exactly.
- **Swipe to dismiss.** `isDismissSwipe({ dx, dy, ms }, atFit)` is true
  only at fit (a zoomed picture's drag is a pan), for a mostly downward
  move (`dy > 0` and `|dx| < dy`), that is either long
  (`SWIPE_DISMISS_PX`, 120 px) or fast (`SWIPE_DISMISS_SPEED`, 0.5 px/ms).
  A short slow nudge or a sideways drag never closes the picture.

### PDF viewer (`desktop/renderer/pdf.js`)

The Vault shows a PDF only in its own window, never through an outside
viewer.

- **pdf.js 4.2.67, vendored unchanged.** `desktop/renderer/vendor/pdfjs-4.2.67/`
  holds `pdf.mjs` and `pdf.worker.mjs` from `build/` of the release asset
  `pdfjs-4.2.67-dist.zip` (github.com/mozilla/pdf.js, tag `v4.2.67`, zip
  SHA-256 `81099f4fe6345c7ca7c2ab53a8ec0547fd5757a53dc46db68f5077dcd67d56f4`), and the release's `LICENSE` (Apache-2.0,
  compatible with GPL-3.0-or-later; `THIRD-PARTY-NOTICES.md`). `pdf.mjs`
  is byte-identical to the npm `pdfjs-dist@4.2.67` one; the worker differs
  from npm's only in one build path string. `SHA256SUMS` lists the three
  files; `test/desktop/pdf.test.mjs` checks them and that nothing else is in
  the folder. `.gitattributes` marks the folder `-text` so a Windows
  checkout keeps the bytes. Source maps, the viewer, `standard_fonts/` and
  `cmaps/` are not vendored. 4.2.67 is the first release with the
  CVE-2024-4367 fix. A newer version is a new folder and a new checksum
  file, never an edit in place.
- **`pdfView(bytes, { doc, loadPdfjs, scale })` → `Promise<element>`.**
  It never throws: bad input, a library that fails to load, or a file
  pdf.js rejects gives a `div.pdf-view` with `data-state="refused"` and
  one line of text. Otherwise `data-state="shown"`, `data-pages`, and one
  canvas per page. The bytes are copied before pdf.js sees them (it
  transfers its buffer to the worker); limits `PDF_MAX_BYTES` (64 MiB),
  `PDF_MAX_PAGES` (500), `maxImageSize` 16 MP. pdf.js loads on the first
  call, so a window that shows no PDF never loads it.
- **Options (`PDF_DOCUMENT_OPTIONS`).** `isEvalSupported: false` (no
  compiled PostScript functions). `disableFontFace: true`: glyphs are drawn
  as paths pdf.js builds from the font program, so no font bytes from a
  file reach the browser's font stack; this is the code path of
  CVE-2024-4367, which the vendored version closes by checking the font
  dictionary's `FontMatrix` and by no longer compiling glyphs to code.
  `useSystemFonts: false`, `useWorkerFetch: false` and no `cMapUrl` or
  `standardFontDataUrl`: pdf.js fetches nothing. Consequence: text in one
  of the 14 standard fonts that the file does not embed, and CJK text that
  needs a CMap, is not drawn. `enableXfa: false`; pages render with
  `annotationMode` 0 (off) and `intent: 'display'`, with no text or
  annotation layer, so no link, form field or print action exists.
- **The window.** With `brand.vaultMode === true`
  (`desktop/windowSession.js`, `windowSessionFor`) the window, the `app:`
  protocol and the session hardening use the in-memory partition
  `VAULT_PARTITION` (no `persist:` prefix, `cache: false`): no cookies,
  storage or cache reach the disk. Other brands keep the default session.
  Every window gets `CONTENT_SECURITY_POLICY`, whose `script-src 'self'` has
  no `'unsafe-eval'` or `'wasm-unsafe-eval'`: eval, `new Function` and
  WebAssembly are refused in the page and in pdf.js's worker (a module
  worker served by the same protocol). pdf.js detects that and stays on its
  interpreted paths; JPEG 2000 images, which its worker decodes with
  WebAssembly, are not drawn. `checkBrand` checks `vaultMode` itself.
- **Serving.** `PDF_VIEWER_ASSETS` / `pdfViewerAssets(prefix)` in
  `desktop/assets.js` is a map apart from `RENDERER_ASSETS`, so only a
  brand that adds it (the Vault) serves pdf.js; Android does not stage it.
  `.mjs` is served as JavaScript through `contentTypeOf` and
  `PDF_VIEWER_MIME`, outside `MIME`, which the Android shell mirrors.
- **Fixtures.** `test/fixtures/pdf/make.mjs` builds `plain.pdf` (two
  pages of filled rectangles) and `script.pdf`: an embedded Type 1 font
  whose font dictionary carries `/FontMatrix [1 0 0 1 0 (0\); globalThis.phoenicianPdfScriptRan = true; \(0)]`,
  drawn with `Tj`, the CVE-2024-4367 shape. A test pins the files to the
  generator and shows the matrix is live script to a viewer that compiles
  it into `c.transform(...)` as pdf.js before 4.2.67 did; `pdfView` draws
  the glyphs as paths (the recording canvas sees them) and the marker stays
  unset. In Node pdf.js runs its worker in-process; the test canvas is a
  recording 2D context.

### Vault mode

With `store` in the overview's `capabilities` (a brand with `vaultMode`,
"The store channels") the renderer's home screen is the vault on this one
device. It calls only the preload methods of the store channels,
`createProfile`, `state` and the image and PDF views; it adds no channel.
The screens are in `app.js`; the limits, the type check and the refusal
words are in `desktop/renderer/store.js` (`STORE_TYPES`,
`STORE_ADD_MAX_BYTES`, `STORE_IMAGE_LIMITS`, `checkStoreFile`,
`checkStoreFileSize`, `storeRefusalOf`, `StoreRefusal` with a `code`).

- **Home screen.** `render()` draws the top bar and the vault in place of
  the sidebar and the conversation; there is no contact, request, group or
  conversation control, and the top bar drops the image Vault and Clear
  Messages. `refresh()` reads `storeFiles` and `quarantined` after the
  overview; if either fails, both lists are emptied and the screen shows
  the error alone, with no heading, list or controls. The 10 s poll that
  refreshes a build while it is offline does not run in the vault mode,
  so it neither reads the store nor redraws the list under the user.
  Controls (`data-action`): `store-add` and its file input `store-add-file`,
  `store-take` and `store-take-file`, `store-card`, and per file
  `store-view`, `store-seal`, `store-remove`; per waiting file
  `quarantine-accept`, `quarantine-discard`. Each per-file control runs
  under a busy key `<action>:<id>`, shared with the same action in the view
  dialog, so a second press does nothing while the first runs.
- **Add from disk.** A 0-byte file is refused as empty and a file over
  `STORE_ADD_MAX_BYTES` (60 MiB) as too large, before it is read. 60 MiB
  is chosen so that the file's sealed form (chunked body with core's
  padding, header included) stays within the host's `STORE_FILE_MAX_BYTES`
  (64 MiB) and Save sealed cannot fail for size; `test/desktop/store.test.mjs`
  checks it with `chunkedBodyBytes`. The type comes from the first bytes
  (PDF, PNG, JPEG), never from the name. An image whose header is past the
  view limits (`STORE_IMAGE_LIMITS`: 32 MiB, 50 MP, 16,384 pixels a side;
  `readImageHeader`) is refused too, so nothing is stored that the vault
  cannot show. Every refusal comes before any store call. Then a dialog
  takes a title (the file name without its extension, at most 80
  characters, editable) and `addToStore` gets `{ mime, title, bytes }`. The
  renderer's copy is zeroed after the call.
- **Refusals.** A host refusal from add, take, seal or accept whose text is
  an engine code (`TOO_LARGE`, `CONTAINER_FULL`/`VAULT_FULL`,
  `EXPIRING`/`EXPIRED`, `WRONG_VAULT`/`WRONG_RECIPIENT`, `CORRUPT`/
  `NEWER_VERSION`, `BAD_TYPE`, `QUARANTINE_FULL`, `EXISTS`) is shown in
  plain vault words (`storeRefusalOf`); any other text is shown as it
  came.
- **View.** `readStoreFile` gives the size with a `{ from: 0, to: 0 }` read
  and then the bytes in 4 MiB ranges. A PDF goes to `pdfView`, loaded with
  `import('./pdf.js')` on the first view, so only a brand that serves
  `PDF_VIEWER_ASSETS` needs it; an image goes through `displayImage` with
  `STORE_IMAGE_LIMITS` in place of the sending limits, into the image cache
  and `imageView` (alt text the file's title), and is dropped from the cache
  when the dialog closes. The renderer zeroes its own copy of the bytes once
  the view is made; `pdfView` works on a copy of its own, which pdf.js holds
  until the view is gone. The dialog offers Save sealed, Remove and Close.
- **No way out but sealed.** No vault control saves, copies or prints
  plaintext: the only save is `sealStoreFile`'s bytes through
  `saveSealedBytes` (`SEALED_FILE_TYPE`, a `.phv` name, natively or as a
  download). The PDF view has no text, annotation or print layer. Every
  picture (chat bubble, Vault sheet, vault image) and the PDF view carry
  `draggable="false"`, and the document stops every `dragstart` in every
  mode, so a picture or page cannot be dragged out to another program past
  the export rule.
- **Remove.** `confirmAction` first; `removeFromStore` only on its confirm.
- **New Identity.** In the vault mode its warning says that the vault and
  every file in it are deleted from this computer, that saved sealed copies
  are not affected, and that deleted data may still be recoverable.
- **Quarantine.** "Open sealed file" refuses a 0-byte file and one over 64
  MiB, then calls `takeSealedFile`; the host and engine decide whether it
  opens (a card file or this profile's own Save sealed; an expiring one is
  refused). A waiting file shows type, size and date only, since it cannot
  be read before it is accepted. A file a paired device sent waits in the
  same list ("Mirror", "A source") and shows no date: its `at` is 0. Accept
  calls `acceptQuarantined`; Discard asks first, then `discardQuarantined`.
- **Card.** `storeCard`'s text and fingerprint in a dialog, as text. No
  vault screen names, lists or picks another device. When `storeCard` is
  refused because the identity was made by an older version, the screen
  asks, then calls `store:upgrade-identity`.
- **Size at create.** When `state` (or the New Identity reply) carries
  `containerSizes`, the create gate shows one radio for each size that is
  on, the first one checked, and passes the checked one as `containerBytes`.
  Sizes that are off are not shown.
- **Text.** Titles arrive through the host's `safeLine` and are drawn as
  text nodes (`el` children), never as markup; so are the card fields.
- Tests: `test/desktop/renderer-vault.test.mjs`, a run of `app.js` against
  the fake DOM over a real vault-mode host (`containerBlocks` for the
  suite), with `PDF_VIEWER_ASSETS` served (`runRenderer({ assets })`);
  `test/desktop/store.test.mjs` for `store.js`.

## Terminal (`terminal/`)

The terminal client over the engine: `terminal/run.js`, `controller.js` and
`format.js`. An app has a `main.js` entry, which calls `runTerminal({ brand,
argv: process.argv.slice(2) })`.

Interfaces:

- `terminal/run.js`: `runTerminal({ brand, argv, overlay, io })`, `chat`,
  `parseTerminalOptions(argv, brand)`, `usage(brand, { withAnimations })`,
  `overlayFor`, `observeEngine`, `exitWith`, `EXIT`, `OVERLAY_EVENTS`,
  `NO_PROXY`. `io` is optional and only for tests: `{ input, output, errors,
  readSecret }`, defaulting to the process streams and core's `readSecret`.
- `terminal/controller.js`: `createController({ engine, capabilities, write,
  confirm, now, about, helpNote, imageMaxBytes, transportImageMaxBytes,
  networks, driverSwitches, startedOn, policy, settings, fixedNetworks, half
  })`, `requestRef(view)`.
- `terminal/format.js`: `messageLines`, `contactRow`, `helpText(capabilities,
  note)`, `reactionLine`, `imagePlaceholder`, `clock`, `GESTURE_MARKS`, and
  core's `safeText`/`safeLine` and the warning words re-exported.
- Brand fields the terminal reads: `id`, `dataDirName`, `legalNotice` (usage
  and `/about`), `drivers`, optional `network`, optional `groupInvitePolicy`
  and optional `helpNote` (a line after `/help`). It does not call
  `checkBrand`, because `bridgeName` and the renderer fields mean nothing
  here, but it runs `checkBrandPolicy`. `desktop/brand.js` imports no
  Electron, so a terminal package may carry it and the files it imports,
  plus `desktop/renderer/words.js` for the network words.

Rules of the terminal:

- **Passphrase, not PIN.** The terminal types its secret, so it says
  passphrase everywhere: its own prompts, usage, `/lock` help and storage
  note. A new profile goes through `promptNewPassphrase(io)` in `run.js`
  instead of core's `promptNewCredentials`, which other core users share and
  which says PIN: "New passphrase: " then "Confirm passphrase: ", both
  decoded and checked by core's `validatePassphraseCredential` with
  `scoreTypedPassphrase`, the host's rule. A refusal prints core's `message`
  and asks for both again. Each rejected entry and every confirmation is
  wiped; it returns `{ normalPin, duressPin: null }` (no duress at
  onboarding, as in core). The trade-off: scoring needs the passphrase as a
  JS string, which cannot be wiped like the `Uint8Array` buffers the
  terminal otherwise keeps; it lives until garbage collection, once, at
  creation (the desktop renderer already holds it as a string). Unlock never
  scores. The unlock's "Incorrect passphrase." is `CREDENTIAL_WORDS.typed`.
- **Flags.** `--data-dir`, `--new-profile`, `--tor`, `--proxy`,
  `--tor-bridge`, `--tor-forget-state` ("Bundled tor"), `--idle-lock`
  (through `parseIdleLockMinutes`, a strict parser), `--no-anim`, `--help`.
  **A brand without `network` refuses `--tor`, `--proxy` and the two
  bundled-tor flags** (`NO_PROXY`, usage code): `brandNetwork` would
  otherwise connect directly and quietly ignore the flag. Usage lists these
  flags only for a brand with `network`. The two bundled-tor flags need
  `--tor` (`TOR_FLAGS_NEED_TOR`).
- **Tor and Direct halves.** A brand with `network` opens profiles with
  `halves: HALVES`, one without it with `['direct']`. `--tor` chooses the
  Tor half for the whole run (the terminal has no selector; a lock and
  unlock stay in that half), and `--proxy IP:PORT` only names where Tor
  listens: without `--tor` it is `PROXY_NEEDS_TOR` at the usage code (there
  is no plain SOCKS mode). `parseTerminalOptions` returns `half`, `torFlags`
  (`{ proxy }` with `--proxy`, else `{ tor: true }`, as the launcher's
  `EXTERNAL_TOR_FLAGS`), `proxyGiven` and `torOverride` (the two bundled-tor
  flags). The drivers are `brandDrivers(brand, { dataDir, network: torFlags
  })` in the Tor half and `network: {}` in the Direct half; the status in
  the Tor half is `{ mode: 'tor', proxy }` from `brandNetwork(brand,
  torFlags)` whichever flag named the address, so a bad `--proxy` is the
  brand's thrown error at the usage code, before any profile is opened. The
  engine starts on `session.forHalf(half)`. The Tor half runs every driver
  whatever the switches, and `/networks` and `/network` there answer
  `TOR_HALF_NETWORKS` (the controller's `fixedNetworks`). Creating a profile
  prints `halvesWords` with the brand's `networkViews` labels and the chosen
  half's `HALF_WORDS` label and hint before the passphrase. The unreachable
  warning says only to start Tor, never to run without `--tor`. The half
  comes from the flag, never from the credential.
- **A driver that cannot be built** (the native library missing) is the
  error the brand's `create` throws, through `safeLine`, with `EXIT.ERROR`.
  A check that the library is there, and its wording, belong to the brand.
- **Neutral words.** Nothing names a network: "Connecting…" / "Connecting
  via Tor (127.0.0.1:9050)…" (printed before starting, so the line shows
  while the engine starts), "● Connected to the network.", "Your ID" for
  `/id`, "Request #n received", "There are no requests." The words that
  depend on the network are capability data: the lost-connection line adds
  "Messages wait on the network meanwhile." with `storeAndForward`, the
  waiting-for-keys and queued lines say "and they are online" with
  `presence` and "once they are connected" without, and the contact row says
  online or offline when the view has `online`, connected or ready when it
  has not. "On this device" everywhere, as in the renderer.
- **Commands by capability.** `/id` and `/add <id> <name>` with `addById`;
  `/address` with `address` (with `addById` it is `/id`, and `/id` without
  `addById` is `/address`); `/invite` and `/connect` with `invite`; `/keep`
  with `retention`, `/clear` and `/clear-all` with `history`. A missing one
  answers with the engine's refusal words. `/help` lists only what the
  build has. A group proposal says `/connect` for `groupIntroduction:
  'link'` and `/add` for `'address'`.
- **Requests by either naming.** `/accept <n|ref> <name>` and `/decline`: a
  number within the list picks that request and passes its view's one field
  (`publicKey`, `requestId`, the fake's `requester`: `requestRef`) to the
  engine, whose `normalizeRequest` names it; anything else that is not a
  number goes to the engine as given (a public key, any case). `/requests`
  shows a string field (the key) and the time received; a request with only
  a number shows the time. Declining says "Declined request #n."
- **Peer text and lookups.** Every peer string printed goes through
  `safeLine`/`safeText`, including the address, invitation link, retention
  word, proposal address and group-ended reason. Names typed by the user are
  matched against the names after `safeLine`, so a name holding a control
  character can still be chosen. Accepting a key change and rotating forget
  the shown transcript, so the next `/chat` reloads from the engine.
  Removing a contact or rejecting a key also forgets the safety number
  shown. Commands are looked up as own properties only, so `/constructor` is
  an unknown command. A reaction with an unknown gesture prints nothing.
- **Reactions and images.** Reactions are printed (events come only with
  `reactions`); there is no command to send one. An image is a placeholder
  line only; the terminal never fetches or writes one. A history image line
  prints the same placeholder at its place among the text lines, whatever
  its state; one already printed live is not printed again (the live line is
  noted under `image <id>`, since `imageAnnounced` carries no `historyId`).
- **Groups.** The commands call the engine's group methods; a group failure
  is shown through `groupErrorText`.
- **Two drivers.** `run.js` passes `terminalCapabilities(running)` (the one
  driver's capabilities, or with more the union of the switched-on ones: a
  boolean is on when some driver has it, any other value the first
  driver's), `terminalImageMaxBytes(running)` (the largest cap) and
  `transportImageMaxBytes` (each driver's), so `/help`, the unlocked line
  and the lost-connection line follow every switched-on driver, not the
  first. The controller reads `engine.transports()` on each command:
  - A contact's driver gates `/keep` and `/clear` (after the build-level
    check), kept history on `/chat`, the waiting-for-keys and queued lines
    (`presence`), and an oversized-image warning's cap. With one running
    driver and no other a contact's capabilities are the given ones.
  - A contact whose network is not running (switched off, failed, or not in
    the build) has no capabilities, `/chat` says "(That contact's network
    is not running. Nothing can be sent or received until it is.)" and its
    `/contacts` row ends "its network is not running".
  - With more than one transport, `/id` and `/add` go to the first with
    `addById`, `/invite` and `/connect` to the first with `invite`, and
    `/address` to the first with `address` but not `addById` (so a Tox plus
    SimpleX build has both `/id` and `/address`, and `/help` lists both);
    otherwise `/address` is an alias of `/id`. `/accept` and `/decline` by
    number pass that request's `transport`; `requestRef` skips the
    `transport` field. A group proposal says `/connect` or `/add` by the
    group's network (`transport` on the group view).
  - With more than one network running and labelled, `/group new` takes the
    network first (`/group new <network> <name>`, by id or label as `/use`),
    refuses one that is not running, and passes it to `createGroup`;
    `/help`, the usage error and the empty `/groups` line show that form.
    The network is required there because a group made without one takes its
    first invitee's network, which the user did not choose. With one network
    it stays `/group new <name>`.
  - Labels, `/use` and the switches commands: "Network labels, choice and
    switches screen".
  Tests: `test/terminal/two-drivers.test.mjs` over both fakes, with the
  engine calls recorded, and a restart with one network switched off.
- **Duress.** The unlock loop asks only "reject or not" (one-line warning in
  `run.js`). Never branch on which unlock ran. `test/terminal/run.test.mjs`
  runs both unlocks of a profile that holds a contact through `runTerminal`,
  end to end over the fake driver in both delivery modes.
- **Tests** (`test/terminal/`): controller, events, format, groups, lookups,
  ambiguous-name and run tests, each over a tox-like and a simplex-like
  build (`test/desktop/renderer-helpers.mjs`'s `BUILDS`: capabilities and
  the real drivers' request views), plus the full `runTerminal` runs above.
  "Queued then sent" runs on the tox-like build only (it needs presence),
  "send before the handshake" and "request through the address" on the
  simplex-like one.

## Android shell (`android/`)

One Android shell serves every app: the Kotlin shell, the WebView rules, the
PIN screens, the hardware Keystore layer, the scanner and the screen-off
lock. An app adds its driver addons, resources and brand assets module
("Brand differences").

**Keys made before a PIN is bound.** `HardwareKeys.prepare(perUseAuth)`
makes `pin-binding` and `decoy-unwrap` together (and `pin-binding-auth`,
"Screen lock at each unlock"), and `PinActivity.send` calls it before it
binds any PIN, on onboarding and on every unlock. `unwrap` uses the
`decoy-unwrap` key whenever the blob's `history-*` key is missing, so it
always does one Keystore decrypt. Only a failed tag there means "no key";
any other error goes to Node as `null` ("Hardware envelope"). Every fixed
key an unlock may use must exist before a PIN is bound: don't make one
lazily on the unlock path.
`decoy()` keeps its lazy fallback only for a key the Keystore lost. The test
fake (`test/helpers/fakeHardware.mjs`) makes its decoy lazily too, and
`hardware.test.mjs` runs unlocks with and without `prepare()`; the fake's
`counts()` gives `{ unwrap, wrap, generate, delete }` and `ringCounts()` the
same for the ring. One `ringkey-` alias exists after a completed ring
commit. The tests check the Kotlin by its source text only
(`test/android/hardening.test.mjs`).

**WebView usage statistics are off.** The page's own requests never leave
the app (`shouldInterceptRequest` answers each from `WebAssets`), but the
system WebView can send usage statistics to Google, outside Tor, for people
who share usage and diagnostics. The manifest's `<application>` carries
`android.webkit.WebView.MetricsOptOut` = `true`, which turns that off for
this app. It doesn't turn off WebView crash reports; an app can't.
`test/android/hardening.test.mjs` reads the value from the manifest.

**Two-argument commit.** `HardwareKeys.commit(newBlob, previousBlob)`
deletes the `history-*` key named in `previousBlob` and nothing else; with
no previous blob it deletes nothing. The native bridge passes one byte
array: the Node side sends the new blob with the previous one behind it
(`android/node/run.js`), and `NodeRuntime.hwCommit` splits them, so
`bridge.cpp` knows nothing of the pair. An unlock unwraps the slot's real
blob; the decoy key serves a slot whose blob is missing, so `prepare()` has
to stay. This Kotlin, too, is checked by source text only.

**Rooms on Android, the Node side.** `runAndroidNode` gives `openProfiles`
the bridge as `keystore` beside `hardware`, so rooms are on ("Rooms beside
slots"). `app:state` carries `bindingIds`, the ids the native PIN screens
bind the PIN under, at most `MAX_BINDING_IDS` (4). A channel that takes PINs
(`profile:unlock`, `profile:new-identity`, `profile:keep-wipe-pin` one PIN,
`profile:create` two, `profile:change-credentials` three) takes `{ bindings:
[ids] }` in its argument and then holds, per PIN, one framed field per id in
that order: the PIN bound under each id (`splitBoundSecrets`). The host gets
the fields as a `bound` map from id to secret, and the older scan gets id
0's field, the secret an older profile was bound under (the first field when
0 is not listed). Within one PIN every field is empty (no PIN) or none is; a
mix, a list longer than four, an id outside 0 to 255 or a repeat is refused
and every field wiped. Without `bindings` a channel takes one field per PIN.
Every field, and every value of the maps, is wiped once the call ends.

**Rooms on Android, the shell's side.** Every PIN screen asks
`profile:binding-ids` after the PIN is typed and binds each PIN under each
listed id through `ScreenLockAuth.bindUnder` (`bindEach` per PIN; id 0's
alias is picked by the old setting, `Settings.screenLockAtUnlock`, which
mirrors `pin-binding.json`), with a prompt per id whose key needs per-use
authentication. An id leaves the list for every PIN when its key reports
invalidated, or when it is `newBindingId` and its bind fails for any reason;
any other failure ends the attempt with the PIN screen's usual three
messages, and an empty list is the invalidated message. `BoundPins` frames
the fields (`secret(copies)`; create sends its one bound set twice) and puts
the ids it kept in `bindings`. The ids and the prompts must depend only on
the device's state, never on which PIN was typed. With no `bindingIds`
(rooms off) the screens bind once.

`PinActivity` opens `KeepWipePinActivity` above the app when `app:state`
asks for it. That screen sends its PIN (bound per id) to
`profile:keep-wipe-pin`; Skip, and Back, send an empty secret. Keep shares
`Attempts` with the unlock screen, so the two make one count: the wait
check first, the count before the request, `uncount` on an error reply and
`reset` when the PIN is kept. Skip and Back neither count nor wait. In a
session opened with the Wipe PIN every keep is refused, so the count climbs
as for a wrong PIN, and the next accepted PIN clears it. `PinActivity` shows the save-failed
line (`save_failed`) when `app:state` has `saveFailed`. The words are the
host's (`CREDENTIAL_WORDS.native`, `SAVE_FAILED_WORDS`), compared in
`test/android/bound-pins.test.mjs`.

**The screen-lock switch with rooms.** `app:state` carries `roomScreenLock`
(`on`, `pending`, `toggles`) and `profile:rekey` with no profiles toggles
the room binding (locked or unlocked; a list of PINs is refused): "Nothing
to change." when it already is, and `SCREEN_LOCK_PENDING` when neither
direction is open. `CredentialsActivity` shows the room setting, disables
the switch when `toggles` is false and says the last screen-lock change
finishes when each profile has been opened once; `RekeyActivity` in rooms mode asks for no
PIN, sends the toggle and locks the app, so the open room moves at the next
unlock. The create screen's switch and its first-run default go through
the same channel. `Settings.screenLockAtUnlock` keeps meaning the old
setting, id 0's alias, and is not written by a room toggle.

**The pasted-bridge key and `BridgeStore`.** On Android a bridge line the
user pasted is kept between app starts, sealed under a Keystore key of its
own. Linux keeps it in memory only.

- `HardwareKeys.bridgeSeal(plain)` → the 12-byte IV, then the AES-GCM
  ciphertext and tag. `HardwareKeys.bridgeOpen(blob)` → the plaintext, or
  null on any failure (no key, a short blob, a failed tag, a key that cannot
  be used now). They only encrypt and decrypt bytes.
- The key: alias `tor-bridge`, the shared `aes` spec (GCM, 256 bit, no
  padding) plus `setUnlockedDeviceRequired(true)`, made through `generate`
  (StrongBox first), with **no user-authentication requirement**. A prompt
  at every app start is not wanted, and the app's own PIN is deliberately
  not involved: the line belongs to the device. Don't tie the key or the
  file to a profile or a credential. It is independent of `pin-binding`,
  `decoy-unwrap` and every `history-*` or `ringkey-` key, and nothing
  deletes it.
- `object BridgeStore { ensure, load, save, clear }` owns one file,
  `tor-bridge.sealed` in the app's private files directory: `bridgeSeal` of
  an 8192-byte plaintext (a 2-byte big-endian length, the UTF-8 text, zero
  padding), so the file is always 8220 bytes. `ensure` writes the padded
  empty text when the file is missing; `PinActivity` calls it at every PIN
  screen, so the file exists on every install whether or not a line was ever
  saved and its size never says which. `load` is null for an empty text and
  for any failure. `save` refuses an empty text or one over `MAX_TEXT_BYTES`
  (8190). `clear` writes the padded empty text and never deletes the file.
  Writes go to `tor-bridge.sealed.next` and are renamed over the file, so a
  crash leaves the old file or the new one. Plaintext buffers are zeroed
  after use. `takeText(field)` returns a field's text and clears it (see
  "Gate controls").
- Nothing is written to SharedPreferences and nothing is logged. Android
  backup is off and the extraction rules exclude every domain.

What `setUnlockedDeviceRequired(true)` gives, from
https://developer.android.com/reference/android/security/keystore/KeyGenParameterSpec.Builder#setUnlockedDeviceRequired(boolean):

- It exists from API 28, the app's `minSdk`. The key "is authorized to be
  used only while the device is unlocked". It can be generated while the
  device is locked once the device has been unlocked since the last reboot,
  but not used until it is unlocked.
- **On API 28 to 30 (Android 9 to 11) only decryption is restricted:** "In
  Android 11 (API level 30) and lower, encryption and verification
  operations with symmetric keys weren't restricted either." So on those
  versions `save`, `clear` and `ensure` work on a locked phone, and `load`
  does not. What a locked phone protects is the read, which is the case that
  matters (a taken, locked phone).
- **Android 12 to 14 had bugs**, fixed in Android 15: without a secure lock
  screen such a key "couldn't be generated, imported, or used"; removing the
  secure lock screen deleted these keys; and unlocking with a non-strong
  biometric (face on many phones) did not re-authorize them. Each case reads
  as "no line held": `ensure` cannot make the file, `load` is null, a save
  fails and the gate says so. The line has to be pasted again after the lock
  screen is removed or the key is lost. Without a lock screen on those
  versions no file exists, so the file's absence shows that the phone has no
  secure lock screen, not whether a line was saved.
- The documentation names no exception for a locked phone; `bridgeOpen`
  treats every exception as null.
- What it does not protect: code that runs as the app on an unlocked phone
  can open the line, and the gate words say so.

This Kotlin has no unit-test harness here. The source-text tests in
`test/android/hardening.test.mjs` list the file and its functions; its
behaviour is checked on a device.

Layout:

- `android/app/` — the one Gradle app: Kotlin package
  `chat.phoenician.engine` (namespace too), one `TransportService`,
  `PhoenicianApp`, `Theme.Phoenician`, the default resources a brand
  overrides.
- `android/native/` — `bridge.cpp` and `CMakeLists.txt`: the JNI and N-API
  bridge, built as `libphoenicianbridge.so`; it registers the linked binding
  `phoenician_bridge` and finds `chat/phoenician/engine/NodeRuntime`. It
  names no network. `node_cli.cpp` is the dev-only `node`.
- `android/node/run.js#runAndroidNode(brand, { argv, bridge })` — the Node
  side: checks the brand (`checkBrand`), parses `--data-dir`,
  `--native-lib-dir`, `--updates` and `--version-code` (`parseAndroidFlags`;
  there is no `--tor`), builds the Direct set with `brandDrivers(brand, {
  dataDir, network: {}, nativeLibDir })` and, when the brand has `network`,
  the Tor set with `network: { tor: true }` plus `torNetwork`/`torProbe`
  from `brandNetwork(brand, { tor: true })`, and runs `createDesktopHost`
  with both sets, `defaultHalf: 'direct'`, `nativeCredentials`,
  `nativeScanner`, `nativeImageSave` and the hardware wrapper over the
  bridge (see "Tor / Direct selector"). `BRIDGE_BINDING` is
  `'phoenician_bridge'`. `android/node/dispatch.js` is the dispatcher
  (`createDispatcher(host, { maxImageJsonChars })`, `imageJsonChars`,
  `splitSecrets`, `encodeEvent`, `MAX_JSON_CHARS`).
- `android/web/` — `index.html` (the desktop renderer's plus the CSP
  `<meta>` and `bridge.js`) and `bridge.js`, which exposes the preload's
  method set under `BRAND.bridgeName` from the generated `brand.js`, plus
  `openCredentials`, `openScanner` and `saveImage` (`image:save`). The
  injected port is `phoenicianPort`; it is private between `MainActivity`
  and `bridge.js`, which deletes it.
- **A locked chat screen goes back to the native unlock.** The bridge takes
  a PIN only from `PinActivity` (`PIN_CHANNELS`), so the renderer's own
  unlock and create forms cannot work there. When `app:state` says
  `credentials: 'native'` and `unlocked: false`, `start()` shows neither
  form and calls `lock` (`session:lock`). `MainActivity` answers that
  channel itself and runs `Session.lock()`, whose `onLock` listener opens
  `PinActivity` and finishes the chat screen. The renderer does the same
  whichever PIN opened the last session. `credentials: 'native'` is the
  rule's flag: only `android/node/run.js` sets `nativeCredentials`, and
  its dispatcher has refused a page-sent PIN since the shell began, so no
  native host takes the page's forms. Renderer tests that drive those
  forms use typed credentials. Test:
  `test/desktop/renderer-native-locked.test.mjs`.
- **Sealed files on Android.** `image:save` also takes
  `application/octet-stream` under a `phoenician-<8 digits>-<6 digits>.phv`
  name, only when the bytes start with `PHV1` and are at most
  `SEALED_FILE_MAX_BYTES` (core's `VAULT_FILE_MAX_BYTES`, 278,668; the
  hardening test compares them) (`savable`). `vault:pick` is native like
  `scan:open`: refused while locked, it opens `ACTION_OPEN_DOCUMENT` for any
  type, reads at most `SEALED_FILE_MAX_BYTES` (a longer file is refused),
  answers the bytes as base64 and zeroes its copy; the bridge's
  `pickSealedFile` decodes them. `image:save` and `vault:open` have the
  request cap `max(max_image_request_chars, SEALED_FILE_REQUEST_CHARS)`
  (524,288, the dispatcher's `SEALED_FILE_JSON_CHARS`), so a pieces-only
  brand can still save and open a sealed file. Node's replies go through
  `encodeEvent` like events, so a reply's bytes cross as base64; the bridge
  decodes `sealImage`'s value and `openSealedFile`'s `bytes`. The dispatcher
  passes `image:send`'s `expiring` through.
- **Save image** (`image:save`, no storage permission): `MainActivity`
  answers it itself, never through Node. It therefore cannot check the
  export rule: it writes whatever bytes the renderer hands it. The renderer
  gets the bytes for a save only from `exportImage` or `exportVaultImage`,
  and the engine's answer there is the authority (the stock renderer is
  trusted here). It refuses ("Not saved.") while locked, for a MIME other
  than JPEG or PNG, a name other than `phoenician-<8 digits>-<6
  digits>.jpg|png`, bytes that are not base64 or empty, and a request over
  `max_image_request_chars` (the same cap as `image:send`; a larger received
  picture can't be saved on Android). Otherwise it holds the decoded bytes
  and opens the system "Save as" picker (`ACTION_CREATE_DOCUMENT`,
  `SAVE_REQUEST`). On the result it answers `cancelled` for a cancelled
  picker; writes the bytes only while still unlocked, and on a lock or a
  failed write deletes the created document and answers "Not saved."; else
  `saved`. The held bytes are zeroed when answered, when a second save
  replaces the first and in `onDestroy` (a lock while the picker is open
  finishes the activity, so that save gets no answer and an empty document
  the user created may remain).
- `android/assets.mjs` — `ROOT`, `ORIGIN`, `CSP`, `LEGAL_FILES` (the
  engine's `LICENSE` and `COPYRIGHT`), `WEB_ASSETS`,
  `androidWebAssets(enginePrefix)`, `BRAND_ASSET`, `moduleGraph(entry, {
  root, external })`, `nodeFiles(entry, { root })`, `stage(out, options)`.
  `android/scripts/stage-assets.mjs <brand-assets.mjs>` stages into
  `app/src/main/assets/`.
- **Permissions** are a fixed list, which
  `test/android/hardening.test.mjs` checks with the exports, the backup
  rules and the cleartext setting. `CAMERA` is there for `ScanActivity`
  only, `USE_BIOMETRIC` for the screen-lock prompt in `ScreenLockAuth`
  only.
- `android/scripts/` — `toolchain.sh`, `build-node.sh`, `libnode.sh` and
  `android/libnode.sha256`. The apps' Android scripts wrap these.
  `test/android/hardening.test.mjs` pins their git blobs: a change to
  `toolchain.sh` or `build-node.sh` changes the libnode key and needs new
  tarballs, their lines in `android/libnode.sha256` and a release
  `libnode-<key>` in the deps-mirror, which `libnode.sh fetch` reads
  through `deps_fetch` ("Pinned inputs from the deps-mirror"). The key is
  printed by `libnode.sh key`. `toolchain.sh` caches in
  `~/.cache/tox-phoenician-android` by default, outside the repository
  because compiling on a mounted Windows drive is slow, and pins Node, the
  NDK and libsodium. `build-node.sh` builds Node itself because nodejs-mobile has
  stayed on Node 18. It does what Node's `android-configure` does, plus
  `--shared`, and leaves out npm, the inspector and ICU (nothing here
  formats or collates locale text). Three more things in it are needed. It
  turns off the JavaScript engine's WebAssembly trap handler, because an
  arm64 build on an x64 machine would otherwise pick its simulator branch.
  It names the host compilers, because the JavaScript engine's build-time
  tools run on the build machine and would otherwise be built with the
  Android clang and fail. And it compiles the NDK's `cpu-features.c` and
  links it into the target, because zlib calls it and Node never builds it.
  `build-bridge.sh <abi>` builds the bridge, not a driver's addon, and puts
  `libnode.so`, `libphoenicianbridge.so` and, when libnode needs it,
  `libc++_shared.so` in `app/src/main/jniLibs/<abi>/`. It deletes its CMake
  tree first, so a release rebuild compiles the bridge again, and maps the
  checkout, the NDK and the cache to `/phoenician-chat-engine`, `/ndk` and
  `/cache` (`-ffile-prefix-map`), so no folder of the build machine ends up
  in the library; it fails if the checkout's does. The cache is mapped for
  the build ID, a hash that also covers the debug information. The flags go
  in as `CMAKE_CXX_FLAGS` because the NDK's CMake toolchain file ignores
  `CXXFLAGS`.
- **Tor / Direct selector.** `halves_hint`, then a row (10dp above and
  below) of `half_tor_state` ("Tor:"), `torState` (`half_on` in `success`
  green or `half_off` in `danger` red, as wide as the wider of the two so
  the switch stays put) and one `android.widget.Switch` (`torSwitch`, no
  text, `contentDescription` `half_tor`; on is Tor, off is Direct), then one
  hint line (`halfHint`: `half_tor_hint` or `half_direct_hint` for the
  selected half; hint and state set by `showHalfHint(on)`), the renderer's
  order and words (`HALF_WORDS`, `SWITCH_STATE_WORDS`, `halvesWords([])`)
  word for word, except that `half_tor_hint` adds "(Orbot on Android)"
  before its full stop, show on the create and unlock forms when
  `app:state.halves` has two entries, and never in a one-half build. The
  switch is the platform widget because the shell has no AppCompat or
  Material dependency, tinted `accent` when on and `text_dim` when off. On
  Android 11+ its `stateDescription` is `half_tor` / `half_direct`, so a
  screen reader names the half rather than "on/off". It is pre-set from
  `Settings.tor` (the remembered selector) or, on the create form, from
  `app:state.half` (the host's probe). Choosing a half writes
  `Settings.setTor`, and creating a profile writes the half it was created
  in, so the next unlock offers that half; the programmatic pre-set writes
  nothing: `showHalfChoice` detaches the listener, sets `isChecked`, calls
  `showHalfHint` directly, then attaches the listener. Neither write is on
  the unlock path, and every PIN goes through the same `submit()` with the
  same argument; keep both so. The JSON argument is `{"half":…}` for
  `profile:unlock` and `{"switches":{…},"half":…}` for `profile:create`
  (`requestJson()`), and `dispatch.js` passes `half` beside the PINs from
  the secret; the host refuses anything that is not one of its halves
  (`invalid half`). The half comes only from the selector, never from the
  PIN. **Why Node builds both sets at start.** A start-up flag would reach
  the drivers only at Node's first start in a process, so changing it would
  mean a new process. With both sets built at start and the host choosing
  one per unlock, the selector changes nothing in the running process before
  the next unlock, and nothing restarts.
- **Wrong-PIN backoff on the uptime clock.** `Attempts` (`Session.kt`)
  allows five wrong PINs, then waits 30 s, doubling per further wrong PIN up
  to one hour (`backoffWaitMs`). On `System.currentTimeMillis()`, moving the
  date forward in the system settings would end the wait. The deadline is
  therefore a `SystemClock.elapsedRealtime()` value, which the date setting
  does not move and which counts through sleep. That clock starts again at
  every boot, so the deadline is stored with the boot it belongs to
  (`Settings.Global.BOOT_COUNT`): preferences `attempts` hold `failures`,
  `until_elapsed` and `boot`. When the stored boot is not the current one
  and the failure count carries a wait, `waitSeconds` starts that wait again
  in full from now and stores it under the current boot, so a reboot never
  shortens a wait and can lengthen one that had already run out. A deadline
  further away than the full wait can only come from an earlier boot,
  because uptime falls only at a reboot, so it restarts the wait the same
  way whatever the boot count says. A device that gives no `BOOT_COUNT`
  reads as one constant boot (`BACKOFF_BOOT_UNKNOWN`) and has that rule
  alone: a reboot it does not catch leaves a deadline no nearer than the
  full wait after the boot, so the wait is never shorter than the full one.
  A number per process in its place would restart the wait every time
  Android killed the app and could lock the owner out for as long as that
  went on. `backoffRemainingMs` never answers more than the full wait for
  the failure count, so the first five wrong PINs, which carry no wait and
  no restart, leave none after a reboot either. The old `until` (wall clock)
  is not read; an install that upgrades with more than five failures stored
  has no `boot`, which reads as another boot, and waits once in full. The
  arithmetic is four functions without Android types (`backoffWaitMs`,
  `backoffAfterFailure`, `backoffOnThisBoot`, `backoffRemainingMs`) over
  `Backoff(failures, untilElapsedMs, boot)`; `Attempts` only reads the
  clock, the boot count and the preferences. `waitSeconds` writes only when
  it restarts a wait. The screens call it in `submit()`, after the PIN is
  typed and before it is bound or checked, so a restarted wait begins at the
  first submit after the reboot, whatever was typed. An attempt is counted
  before its PIN is sent: `Attempts.count` stores the failure and its wait
  just before the request to Node and returns what was stored before; a
  rejected PIN then writes nothing more, every accepted PIN calls the same
  `reset`, and a reply that is an error and no verdict on the PIN (and a
  profile created beside existing ones, which never cleared the count) puts
  the earlier state back with `uncount`. Counting in the reply would leave
  the second by which the host delays a rejected unlock as a window: stop
  the app inside it and the guess is never counted. The cost is that an app
  killed during an unlock with the right PIN keeps one counted failure until
  the next accepted PIN. The backoff is enforced by the app: code running as
  the app or as root can rewrite or skip it. No JVM test runs the Kotlin;
  the check is on a device (six wrong PINs, move the date forward, the wait
  holds; reboot, the wait restarts).
- **The duress screen and the question after create.** Change PINs
  (`CredentialsActivity`) is a hub with no fields: a Login PIN section
  (`normal_heading`, then `normal_button` "Change Login PIN"; user-facing
  text calls the PIN that opens the profile the Login PIN, Login Passphrase
  in typed builds, while code and docs keep "normal") opens
  `NormalPinActivity`, which takes the new PIN and its confirmation with the
  `new_credential_note` rules first and "Confirm your current PIN" on a
  second step, exactly as the duress screen below does, and sends
  `duressMode: "keep"` with the frame `[current, new, empty]`; the desktop's
  Change Passphrase is the same hub, with `showNormal` in two dialogs
  (`normalHeading`, `normalButton`). Its Wipe PIN section (heading
  `duress_heading`, `duress_notice`, then the `duress_button` "Wipe PIN
  Settings", so it doesn't read as one of the normal PIN options) opens
  `DuressActivity`. The screen lock setting below it is the PIN screen's
  switch row (`SwitchRow.kt`: `appSwitchRow`, `paintAppSwitchState`; label,
  bold On/Off, tinted `Switch`), so every native toggle looks alike;
  changing it opens `RekeyActivity` for the new state and closes the PINs
  screen. That screen offers Set and Remove first, with the new Wipe PIN
  fields, and Save (after the `NewCredential` check, or Remove's question)
  moves to a second step, "Confirm your current PIN", with the current PIN
  field alone, Confirm and Back (the current PIN authorizes the change and
  is not part of the form; the desktop's `showDuress` does the same in two
  dialogs, `confirmCurrentTitle`). A wrong current PIN stays on the second
  step; a refusal of the new PIN, `onPause`, Back and the system back (an
  `OnBackInvokedCallback` registered only on the second step, as
  `MainActivity` does, and `onBackPressed` below API 33) return to the
  first, and wipe the new Wipe PIN's bytes, which Save took from the field
  (`takeUtf8` empties it, so step two never reads step one's fields; the
  wipe also runs in `onDestroy`). Step two sends a copy, so a wrong current
  PIN can be retried, and `onPause` clears every field. It offers Set and
  Remove (no Keep, since it is reached only to change the duress PIN), and
  must offer the same choices and refusals on every profile, whether or not
  a duress PIN is set. It sends no normal PIN: the frame is `[current,
  empty, duress]` (`duress` empty for Remove), through `ScreenLockAuth.bind`
  and `Attempts` as Change PINs does, with the same `NewCredential` rule and
  a duress PIN equal to the current one refused in Kotlin. Remove asks
  `remove_duress_confirm` first. The host refuses a wrong current PIN after
  `unlockFailureDelayMs` and maps a collision to `credentials.different`
  (`changePins`), as for Change PINs. After a successful create (never an
  unlock), `PinActivity` calls `AfterCreateActivity.openAboveMain`, which
  starts `MainActivity` and the question "Do you want to set a Wipe PIN?",
  with `duress_notice` under it, above it in one `startActivities`, so Yes
  (`DuressActivity` replaces the question), No, Back, and Save or Cancel on
  the duress screen all end on the app beneath without any extra or
  back-press handling. The question's activity has a neutral name and is
  opened from its own file, so `PinActivity.kt` still never names duress.
  The duress screen asks for the current PIN right after create too, on its
  second step, so it is one screen for both entry points. Both activities
  and `NormalPinActivity` keep the PIN screens' guards: `FLAG_SECURE`,
  `finish()` unless `Session.unlocked`, `Session.onLock`/`offLock`,
  `Session.touch()` on interaction, and the fields cleared in `onPause`.
  `duress_notice` is the native `duressNotice` of `src/text/credentials.js`,
  word for word; the question after create, Change PINs and `RekeyActivity`
  show it, and the duress screen does not: the notice goes where the choice
  is made. User-facing text calls the feature Wipe PIN (Wipe Passphrase in
  typed builds), title case; code, resource names and docs keep "duress".
  The screens are checked on a device; the tests read the Kotlin as text and
  drive the channel through `dispatch.js` (`test/android/`).
- What stays in each app: its addon build
  (`android/scripts/build-native.sh`, which builds the addon into its
  `brandNativeLibs` directory and calls the engine's `build-bridge.sh`),
  `fetch-libsimplex.sh`, `device-test.sh` and `ci-device-check.sh` (they run
  the app's own suite with its addon), its resources and its brand assets
  module.

### Gradle properties (`android/app/build.gradle.kts`)

`namespace` and the `brandApplicationId` default are
`chat.phoenician.engine`; `brandNativeLibs` is read, added as a `jniLibs`
source directory, and its subdirectories set `abiFilters`; `checkNativeLibs`
requires `libnode.so` and `libphoenicianbridge.so` in `jniLibs` and at least
one `.so` per ABI in `brandNativeLibs`, none of them also in `jniLibs`;
`brandSigningPrefix` names the signing variables. The release config reads
`<prefix>_KEYSTORE`, `<prefix>_KEYSTORE_PASSWORD`, `<prefix>_KEY_ALIAS` and
`<prefix>_KEY_PASSWORD`, only from the environment, and a release build is
unsigned only when `<prefix>_KEYSTORE` is unset. The prefix defaults to
`TP`. It must be 2 to 4 capital letters (the build fails otherwise), so a
property can't make the build read a surprising variable. Nothing in the
build prints a signing variable or its value.

Each app's wrapper (`android/gradlew` or `android/build.sh`) passes its own
prefix:

| App | Wrapper passes |
|---|---|
| tox-phoenician | nothing (`TP`) |
| simplex-phoenician | `-PbrandSigningPrefix=SP` |
| phoenician-chat-app | `-PbrandSigningPrefix=PA` |

| Property | Meaning | Default |
|---|---|---|
| `brandPackageJson` | The `package.json` whose `version` sets `versionName` and `versionCode` (`(major * 10000 + minor * 100 + patch) * 100 + brandCandidate`). | `../package.json` (the engine's, which has no version: a brand build always passes it) |
| `brandCandidate` | The release candidate number, the last two digits of `versionCode`; an integer 0 to 99, or the build fails. An F-Droid repository and the update pointer need a distinct code per candidate (rc.N+1 above rc.N), and a release keeps its candidate's code, so the released APK is the tested one. Every new code is above every code from before this property. | `0` (dev builds) |
| `brandUpdates` | `true` adds `src/updates/AndroidManifest.xml` (`REQUEST_INSTALL_PACKAGES`) to the `debug` and `release` manifests, merged into `main`, and sets `BuildConfig.UPDATES`, which `NodeRuntime` passes to Node as `--updates` and which the PIN screen and `UpdateActivity` require ("Updates", "Android: the question and the installer"). The updates manifest also declares `UpdateActivity`. The main manifest never holds the permission, so a brand without updates ships none, and the f-droid.org build passes `false` because that store updates the app itself. Anything but `true`, `false` or absent fails the build. | absent (`false`) |
| `brandApplicationId` | The `applicationId`. | `chat.phoenician.engine` |
| `brandResDir` | A resource directory overlaid on `src/main/res` for both build types: the brand's strings, icons and integers (below). | none |
| `brandAssetsModule` | The brand assets module `stage-assets.mjs` imports (below). | none: staging refuses to run without it |
| `brandNativeLibs` | A directory of `<abi>/*.so`: the build's addons and the libraries they load (`libtoxaddon.so`; `libsimplexaddon.so` and `libsimplex.so`). Its subdirectories are the APK's ABIs. | none: `checkNativeLibs` refuses to build without it; with no ABI subdirectory `abiFilters` falls back to `arm64-v8a`, `x86_64` |
| `brandSigningPrefix` | The prefix of the four release signing environment variables (`<prefix>_KEYSTORE`, `_KEYSTORE_PASSWORD`, `_KEY_ALIAS`, `_KEY_PASSWORD`); 2 to 4 capital letters. | `TP` |

Pass absolute paths: `brandResDir` and `brandNativeLibs` resolve against
`android/app/`, `brandAssetsModule` against the engine root.

### Build pins for reproducible builds

For reproducible builds, two
machines building one commit must use the same tools and the same
artifacts, so the build refuses anything else instead of taking the newest.

- **Build-tools.** `buildToolsVersion = "36.0.0"`, so AGP uses that SDK
  build-tools version and not whichever one the SDK has newest. A machine
  without it fails the build; install it with
  `sdkmanager "build-tools;36.0.0"`.
- **JDK.** The app's build script stops at configuration unless Gradle runs
  on JDK 21 (`pinnedJdkMajor`), the major version both routes use
  (`~/opt/jdk-21` through `~/opt/android-env.sh`). The JDK's major version
  changes the output of `javac` and the dexer; the minor version is recorded in the
  candidate's `build-info.json`, not pinned here.
- **No VCS info.** The release build type sets `vcsInfo.include = false`, so
  AGP writes no `META-INF/version-control-info.textproto` holding the
  commit: a rebuild from a source archive outside git gives the same APK.
- **Artifact checksums.** `android/gradle/verification-metadata.xml` lists a
  SHA-256 for every artifact and POM the build resolves (plugins, AGP and
  its tools, the app's dependencies), with `verify-metadata` on.
  Gradle refuses a download that isn't listed or whose hash differs. It has
  no trusted or ignored entries and no signature checks: a hash pins the
  exact bytes, which is what a rebuild needs. A later dependency mirror
  may serve these artifacts from the org mirror; the file stays
  the check.

Refresh the checksums after a change to a plugin, a dependency, the Gradle
wrapper or `compileSdk`, in WSL or on Ubuntu, from `android/`:

```sh
source ~/opt/android-env.sh
echo '{"version":"0.0.0"}' > /tmp/version.json
GRADLE_USER_HOME=$(mktemp -d) ./gradlew --write-verification-metadata sha256 \
  -PbrandPackageJson=/tmp/version.json -x stageAssets -x checkNativeLibs \
  assembleDebug assembleRelease
```

Run it from an empty Gradle home, as above. From a home that already
holds the artifacts Gradle lists only the files it reads from the cache,
and a fresh machine then fails on the ones it fetches beyond them (the
first attempt left out a BOM's `.module` file this way).

Both build types run, so an artifact AGP resolves only while one of their
tasks runs is listed too, which `help` alone could miss. `-x` skips the staging and native-library checks, which need a
brand's assets and addons but resolve nothing. Gradle adds the new entries
and keeps the old ones: delete the file first to drop versions no longer
used, then read the diff, since every new hash is trusted from then on.

### The brand assets module

`stage-assets.mjs` reads these exports:

- `root` (optional, default the engine root), `webAssets` (optional, default
  `WEB_ASSETS`; a brand that keeps the engine renderer passes
  `androidWebAssets('lib/phoenician-chat-engine/')`), `legalFiles`
  (optional, default `LEGAL_FILES`). The brand lists the notices for
  everything in its APK, CameraX and ZXing included.
- `nodeEntry` (required): the Node entry, relative to `nodeRoot`. It is the
  app's three-line file that imports its brand and calls
  `runAndroidNode(brand)`; the engine has no default, because the engine
  imports no driver. `stage` writes it as the manifest's `entry`, and
  `NodeRuntime` runs that entry.
- `nodeRoot` (optional, default `root`): the root the entry's module graph
  is read from.
- `rendererBrand` (required): the engine's `rendererBrand(brand, {
  imageMaxBytes })` view. `stage` writes it as `web/brand.js`, which the
  renderer and `bridge.js` import; a `webAssets` entry named `brand.js` is
  refused.

`moduleGraph` follows static imports from the entry, refuses dynamic
`import()`, relative `require()`, bare specifiers and anything above the
root, so every file Node needs is in the manifest and nothing outside the
app's repository is (`test/android/hardening.test.mjs`, over the fixture
brand in `test/fixtures/android/`).

### Button text color

The native screens use plain `Button`s under `Theme.DeviceDefault`, whose
text color on Android 12 and later comes from the system's dynamic colors
(the wallpaper), so each phone tinted it differently. `Theme.Phoenician`
sets `android:buttonStyle` to `Widget.Phoenician.Button`, whose text is
`res/color/button_text.xml`: the theme's `text` color, `text_dim` when
disabled. Every `Button(context)` takes it; dialog buttons keep `colorAccent`.

### Brand differences

What differs between the apps' Android builds is the brand's:

- **Addon file names**: `NodeRuntime` passes `--native-lib-dir` and each
  brand driver's `create` gets `nativeLibDir` and opens its own addon there,
  so the engine names no addon.
- **Image request cap**, in `MainActivity` and in `dispatch.js`: Node
  computes it from the brand's drivers,
  `imageJsonChars(largestImageMaxBytes(drivers))`: the smallest power of two
  from 64 KB up that holds the largest image as base64 plus 1 KB. That is
  512 KB for Tox and 128 KB for SimpleX; a brand with both gets Tox's 512
  KB. Kotlin reads the integer resource `max_image_request_chars` (default
  524288); a brand whose only driver sends pieces sets 131072 in its
  `brandResDir`, and a brand with a file-transfer driver keeps the default.
  The brand assets module's `rendererBrand` view takes the largest cap too,
  like `brandModuleOf`.
- **ABIs**: `brandNativeLibs`'s subdirectories (SimpleX builds for arm64-v8a
  only).
- **Libraries checked**: the engine requires its own two and whatever
  `brandNativeLibs` holds.
- **Words**: `app_name`, `notification_title`, `notify_mode_hint`,
  `half_tor_hint`, `scan_denied`, `scan_unavailable` and
  `transport_service_reason` (the special-use subtype in the manifest) are
  string resources with neutral defaults; each app keeps its own in
  `brandResDir`.

### OpenSSL assembly in the arm64 libnode

Node's bundled OpenSSL has assembly configurations for Linux and OpenHarmony
but none for Android, so an asm build for Android is broken out of the box.
`--openssl-no-asm` would leave OpenSSL on its portable C code, and the room
pass spends much of its time in AES-256-GCM. The arm64 build therefore keeps
the assembly, and `build-node.sh` fills Node's two gaps before configuring:

- **The gyp sources.** `deps/openssl/openssl*_asm*.gypi` pick the
  linux-aarch64 sources only for `OS in ("linux", "openharmony")`; for
  `android` the conditions fall through to the x86_64 assembly. The script
  adds `"android"` to that arm64 branch.
- **The config headers.** Every `deps/openssl/config/*_asm.h` selects its
  architecture header under `OPENSSL_LINUX`, which is not defined with
  `__ANDROID__`, so an Android build fell to the 32-bit linux-elf headers
  (wrong bignum word sizes). The script adds a `__ANDROID__ &&
  __aarch64__` branch that includes the linux-aarch64 header.

Every run extracts the source again and patches it, so a build cache with
an older tree is never configured as it is and packed, without assembly,
under the libnode key ("A reproducible libnode").

Both edits are pattern matches that stop the build when Node's files no
longer match ("update build-node.sh"), so a Node bump can't silently drop
them. x86_64 Android keeps `--openssl-no-asm`: it is the emulator ABI, no
phone runs it, and its headers would need the same patching, untested. On a
Pixel the assembly takes AES-256-GCM from 87 to 230 MiB/s.

**The crypto self-test** (`src/session/knownAnswers.js`). A miscompiled
assembly routine gives wrong answers, not errors, and comparing WebCrypto
with `createCipheriv` can't see it: both run the same OpenSSL. So
`runAndroidNode` first runs `requireKnownAnswers()`: published vectors with
fixed answers, through the calls the rooms and the session make.

- AES-256-GCM seal, open, and a flipped tag refused, through
  `nodeRoomCrypto` and through WebCrypto (the session's slot history and
  envelope fields still use it): McGrew-Viega test cases 13 to 16 (case 16
  with AAD, through `setAAD`) and Wycheproof `aes_gcm_test.json` tcId 115
  (513 bytes: many whole blocks and a partial last one, so the bulk GCM
  routine runs, not only the one-block path; C2SP/wycheproof
  `testvectors_v1`, file at commit `e0df04e`).
- AES-256-CTR: NIST SP 800-38A F.5.5, through `createCipheriv` (the room
  dummies use a zero counter, which has no published vector).
- SHA-256: FIPS 180-2 B.1 to B.3 ("abc", the 448-bit message, a million
  "a"). HMAC-SHA256: RFC 4231 cases 1 to 4, 6 and 7. HKDF-SHA256: RFC 5869
  A.1 to A.3; A.3 (empty salt, which equals the rooms' zero salt) through
  `nodeRoomCrypto.hkdfSha256`, A.1 and A.2 through `hkdfSync` with their
  salts.
- Argon2id: RFC 9106 5.3 (32 KiB, 3 passes, 4 lanes, with secret and
  associated data) through the native `crypto.argon2` the rooms stretch
  with (`nativeArgon2`); about a millisecond. Where Node has no native
  Argon2 (Node 22 on the desktop) the vector is skipped: the rooms then
  stretch in core's code, not OpenSSL's.

It runs once, at Node start, before the bridge listens and before any
driver, switch, policy or profile file is read. It reads and writes nothing,
takes no input and is no part of the unlock path; keep it so. About 6 ms on
a desktop, most of it the million-"a" SHA-256.

On a wrong answer (or any throw from the self-test) `runAndroidNode` logs
the error naming the failed vectors, sets `process.exitCode` to
`SELF_TEST_FAILED_EXIT_CODE` (70, outside Node's own codes and the signal
range) and returns `null` without throwing: the bridge never listens, no
file is read and no profile is opened. It must not call `process.exit` or
throw: on the main Node instance both end the whole app process, so Kotlin
never sees why. With the event loop empty, `node::Start` returns 70 to
`NodeRuntime`, which opens `SelfTestFailedActivity` (a new task that clears
the PIN screen's, which was still on "Starting…"): one fixed sentence,
`self_test_failed` with the brand's `app_name`, and a Close button; no
technical detail, which stays in the log. Leaving the screen kills the
process, and a relaunch in the same process opens the screen again instead
of a PIN screen waiting on a Node that is gone. Any other Node exit still
kills the process at once.

### Pinned inputs from the deps-mirror

`scripts/deps.sh` is sourced by every script that needs a pinned input.
`deps_fetch <dep> <version> <file> <sha256>` prints a path to the file:

- It first looks in `${PHOENICIAN_DEPS_CACHE:-~/.cache/phoenician-deps}/<sha256>/<file>`,
  a content-addressed cache shared by every checkout and worktree on the
  machine. A cached file is used only when its SHA-256 matches.
- Otherwise it downloads the file from the release `<dep>-<version>` of
  the deps-mirror repository, `DEPS_REPO`: with
  `gh release download` when `gh auth status` succeeds, else with curl
  on `https://github.com/<DEPS_REPO>/releases/download/<dep>-<version>/<file>`,
  the one URL it may name, so a build without `gh` works once the mirror
  is public. With
  `gh` signed in and its download failing it stops and never tries curl.
- The download goes into a temporary directory inside the cache. It moves
  into place only when its SHA-256 matches the pin; otherwise the directory
  is removed and nothing stays behind.
- Any failure exits 1 with one line naming the dep, version, file and
  SHA-256 and the command that mirrors it (`deps-mirror.mjs add <dep>
  <version>`). No upstream host is ever tried.

`deps_tar_mtime <tar>` prints the first entry's mtime as Unix seconds (GNU
`tar -tv --full-time`, in UTC); for a `git archive` of a commit that is
the commit time, the epoch of a source archive built from it.

`toolchain.sh`'s `fetch <dep> <version> <file> <sha256>` calls
`deps_fetch` and links `$CACHE/dl/<file>` to the cached copy, so the
build reads `$CACHE/dl/<file>` as before. The NDK alone stays on its
upstream URL (`fetch_upstream`): it is installed per machine, not
mirrored. `libnode.sh fetch`
reads the release `libnode-<key>` the same way, against the line in
`android/libnode.sha256`, so libnode is cached across runs too. Releases
are written only by the maintainers' `deps-mirror.mjs`; a new libnode is
published with `deps-mirror.mjs add libnode <key> --from dist` after `build-node.sh` and `libnode.sh pack`
for both ABIs. Tests: `test/deps-fetch.test.mjs` (fake `gh` and curl,
skipped on Windows; the candidate build runs them in WSL).

### A reproducible libnode

Two builds of one key at two `ANDROID_BUILD_CACHE` paths give the same
`libnode-<abi>-<key>.tar.gz`. `build-node.sh`:

- extracts and patches a fresh source tree on every run, configures it
  every time and compiles `cpu-features.c` into that tree, so nothing from
  an earlier run is reused;
- passes `-ffile-prefix-map` for `$CACHE`, `$NDK` and `$REPO_ROOT` in
  `CFLAGS`, `CXXFLAGS` and `ASFLAGS` (gyp compiles assembly with the C
  flags) and to the `cpu-features.c` compile, and sets them and
  `LDFLAGS` outright, so the environment can't change the output;
- sets OpenSSL's `modules_dir` in `deps/openssl/openssl.gyp` to the fixed
  `/build-cache/out/Release/...`: gyp passes it as the `MODULESDIR` define
  from the absolute output path, which no prefix map reaches. The phone
  never loads OpenSSL modules from it;
- after stripping, refuses a `libnode.so` that still contains any of the
  three paths (`grep -c -F`) and removes the output;
- copies Node's `LICENSE`, which collects the notices of OpenSSL, the
  JavaScript engine, libuv and the other bundled code, to `android/build/node/<abi>/LICENSE`.
  `libnode.sh pack` refuses a tree without it, so every published tarball
  carries it.

The pack is already deterministic (sorted names, owner 0, mtime 0,
`gzip -n`). The key still hashes the whole of `toolchain.sh` and
`build-node.sh`, so a change to a pin or the fetch helper rebuilds libnode
with identical output.

### Tests (`test/android/`)

`dispatch`, `hardening`, `stage`, `rekey` and `bound-pins`, over the
tox-like and simplex-like fake builds, plus `run.test.mjs` for
`runAndroidNode` over a fake bridge (driver options, one driver set or two,
the half from the selector's argument, PIN bytes, the hardware wrapper, the
image cap, both unlocks). The engine's suite does not run on the phone; each
app's device suite does.

### Device build checklist

The tests don't build the APK or run it on a phone. After a change to the
shell or its build, check the points it touches:

- [ ] `android/scripts/libnode.sh fetch <abi>` finds the release
  `libnode-<key>` in the deps-mirror, and the sums in
  `android/libnode.sha256` match.
- [ ] `build-bridge.sh arm64-v8a` builds `libphoenicianbridge.so` and the
  dev `node`; `x86_64` too.
- [ ] Gradle accepts the edited file: `brandAbis` at configuration time,
  `sourceSets["main"].jniLibs.srcDir(brandNativeLibs)`, the
  `checkNotNull` in `checkNativeLibs`.
- [ ] `aapt2` resolves `android:value="@string/transport_service_reason"`
  on the `PROPERTY_SPECIAL_USE_FGS_SUBTYPE` property, and Play's review
  reads the text (otherwise make it a manifest placeholder).
- [ ] `resources.getInteger(R.integer.max_image_request_chars)` compiles and
  a brand's `brandResDir` value overrides the default.
- [ ] The APK holds `lib/<abi>/libnode.so`, `libphoenicianbridge.so` and the
  brand's addons, with `extractNativeLibs`, and nothing twice.
- [ ] `NodeRuntime` starts the manifest's `entry`; `process._linkedBinding(
  'phoenician_bridge')` finds the bridge; JNI finds
  `chat.phoenician.engine.NodeRuntime` after code shrinking
  (`proguard-rules.pro`).
- [ ] `bridge.js`, as a module importing `./brand.js`, still deletes
  `window.phoenicianPort` before `app.js` runs, and the renderer finds the
  host under the brand's `bridgeName`.
- [ ] The brand's driver opens its addon from `nativeLibDir`.
- [ ] Create, unlock, duress unlock, lock on screen off, background mode
  with the one `TransportService`, the scanner, image send and receive at
  each brand's cap, Tor through Orbot, on a phone, for a Tox and a SimpleX
  build.
- [ ] Updates, on a `brandUpdates=true` build: the merged manifest holds
  `REQUEST_INSTALL_PACKAGES` and `UpdateActivity` (the `debug`/`release`
  source-set manifest merge); a `brandUpdates=false` build holds neither.
  `getPackageArchiveInfo(…, GET_SIGNING_CERTIFICATES)` fills `signingInfo`
  for a v2/v3-signed APK on API 28 and on API 36 (without it `verify`
  refuses every update). The installer's `PendingIntent` (`FLAG_MUTABLE`)
  reaches `UpdateActivity` and starts the confirmation from the PIN screen,
  with no background-activity-start block. Granting "install unknown apps"
  and coming back: whether the process survives (if it restarts, the staged
  file is gone and the user downloads again).

## Engine (`src/engine/engine.js`)

`startEngine({ session, drivers, … })` runs the switched-on drivers over one
open session. Tests in `test/engine/`.

### Start, contacts and requests

The options of `startEngine`: `switchedOff`, `now`, `groupInvitePolicy`,
`retentionDefault`, `routePolicyDefault`, `acceptSimplexOffer`,
`firstFallback`, `acceptTransfer`, `notices` and `mintLater`. Exports
`RETENTION_MS`, `DEFAULT_RETENTION` and `MAX_PENDING_REQUESTS`; the
connection's life (`open`, `start`, `reconcile`, `snapshot` into
`session.saveIdentity`, `stop`); `contacts`, `pendingRequests`,
`safetyNumber`, `addFriend`, `createInvitation`, `addContact`,
`acceptRequest`, `declineRequest`, `removeContact`, `verify`, `myAddress`,
`myToxId`, `idle`, `stop`, `online`; the automatic handshake; events
`online`, `request`, `presence`, `connected`, `ready`, `handshake`,
`warning`. The tests run in both delivery modes.

### The contact cap

A profile holds at most core's `MAX_CONTACTS` (64), because its contacts
record has one fixed size (core `REFINEMENTS.md` §29). Every path that
stores a new contact calls `#requireRoom()` (`store.hasRoomForContact()`)
before its first network call: `#addFriend` (so also `#introduceByAddress`),
`createInvitation`, `addContact`, `acceptRequest`, `#acceptWithLinks`
(before each member's link) and `#introduceByLink`. So a refused contact
leaves nothing on the network: no request sent, no link made or used up, a
pending request still pending. The refusal is an `Error` with `code:
'CONTACTS_FULL'` and `contactsFullText`'s words, shown like any other add
error. A group introduction that hits the cap fails as `LINK_FAILED`, like
any failed introduction. `#keep` stays the fallback: core's `addContact`
also refuses at the cap, and `#keep` removes the network ref then. Tests:
`test/engine/contact-cap.test.mjs`.

### Links are printable ASCII

`validLink` trims the link, then refuses an empty one, one over
`MAX_LINK_LENGTH`, and one with any character outside 0x21-0x7E, with the
same "not a link this network knows" error. That covers NUL and every other
control character, bidi marks and every other non-ASCII character, which no
network's link contains and which a driver could splice into a command line
(SimpleX's `/_connect plan`). It guards every link that reaches
`connection.connect`: the user's `addContact`, an accepted route offer,
manual or automatic (core's route codec already drops the ASCII controls,
but not 0x80-0x9F or bidi marks), and a member's link in `#introduceByLink`,
where a refused link warns `LINK_FAILED` like any failed introduction. It
also guards a link the user types into a link-mode proposal. A peer's
proposed address in link mode is stored without it, through `safeLine` only,
and is checked when it is connected. A pasted link and one read from a QR
code get the same check. Tests: `test/engine/links.test.mjs`.

### Messages, key changes, history and groups

**Messages.** `send`, receive on `text` (reassembly, decode, replay, `ack`),
chunking at `maxTextBytes`, the outbox in both delivery modes with retry and
requeue, `receipt`; `MAX_UNCONFIRMED`, `MAX_ACCEPTED_REMEMBERED`; events
`message`, `sent`, `receipt` and the warnings `UNSEALED_MESSAGE`,
`UNDECRYPTABLE`, `INCOMPLETE_MESSAGE`, `OVERSIZE_MESSAGE`, `SEND_FAILED`
(`REPLAY` is a code in `message.warnings`); `queued` in the contact view.
Tests: `test/engine/messages.test.mjs`, `chunking.test.mjs`,
`parser-fuzz.test.mjs`, each in both modes.

**Key changes.** The waiting key change (`pendingTheirOffer`, event
`keyChanged { contactId }`), `acceptKeyChange(contactId, changeId)`,
`rejectKeyChange`, `undoRefusal`, `rotateKey`. Tests:
`test/engine/key-change.test.mjs` and the waiting-change tests in
`handshake.test.mjs`, each in both modes.

**History.** Kept history, retention and reactions: `history`,
`setRetention`, `clearHistory`, `clearAllHistory`, `sendReaction`,
`deleteMessage`, `deleteGroupMessage` ("Deleting one message"); event
`reaction`; `historyId` on `send` and `message`; exports
`HISTORY_SAVE_DELAY_MS` (1500) and `EXPIRY_INTERVAL_MS` (five minutes).
`removeContact`, `acceptKeyChange` and `rotateKey` forget the contact's kept
history and save it when anything was forgotten. Tests:
`test/engine/history.test.mjs` (history and retention) and
`test/engine/reactions.test.mjs` (reactions, a hostile peer's frames, and a
driver without reactions), each in both modes.

**Groups.** Groups run over core's group layer (`createGroupLayer`,
`node/groups.js`): `groups`, `createGroup`, `inviteToGroup`,
`acceptGroupInvite`, `declineGroupInvite`, `leaveGroup`, `removeFromGroup`,
`setGroupInvitePolicy`, `proposeToGroup`, `sendGroup`, `groupHistory`;
events `group { group, invitation }`, `groupMessage`, `groupEnded { groupId,
reason }`, `groupReceipt { groupId, n, memberId }`, `groupProposal`; both
`groupIntroduction` kinds; exports `groupErrorText`, `GROUP_LINK_ADDRESS`,
`MAX_GROUP_RECEIPTS` (500) and `INTRODUCED_NAME_FALLBACK`. `removeContact`
forgets the contact's group memberships (`forgetContact`). Tests:
`test/engine/groups.test.mjs` (with the hostile-peer tests listed below),
each in both modes.

### Halves

An engine runs one half: `startEngine` reads `session.half ?? 'direct'` (a
`session.forHalf(name)` view carries `half`, the bare session has none, so
it is Direct). Contact and group records carry `half`; a record without it
is Direct (as `transport` without a value is the driver whose fields it
has), a contact gains `half` on its next patch, as it gains `transport`, and
new contacts and groups get the engine's half. The halves share one contact
store and one `groups` record, so the engine filters: every list
(`contacts`, `groups`, `history`, `groupHistory`), every lookup by id and
every ref match (a `request`, `linked` or `reachable` event, a group's
member walk) sees only this half's records, and an id of the other half is
an unknown contact (`No such contact.`) or group. The same peer key in both
halves is therefore two contacts: a Tor request from a key that is a Direct
contact is a new request and, once accepted, a new `half: 'tor'` contact,
and the Direct contact is untouched. The group layer is handed this half's
groups and its saves are written back with the other half's groups kept as
read, so its limits (`GROUPS_MAX`) count per half. `clearAllHistory` drops
the entries of this half's contacts and groups only; expiry still runs over
the whole history record, so a Tor-half session drops an expired Direct
entry, as retention promises, and nothing else. Pending requests and the
outbox live in memory for the running lanes and need no tag. Tests:
`test/engine/halves.test.mjs` (simplex-like only) and the group case in
`test/engine/two-drivers.test.mjs`.

### Images

Images in both `media` kinds are in `src/engine/media.js`
(`createMediaSession` for `'file'`; `createImageInbox` and `imageFrames` for
`'pieces'`; `isMediaFrameText`, `imageMaxBytes`, `sealedSizeRange`, and
Tox's limits `MAX_HELD_PER_CONTACT` 8, `MAX_HELD_BYTES` 32 MB, `MAX_SERVES`
3, `MAX_PENDING_ANNOUNCEMENTS` 16, `MAX_SEEN_IMAGE_FRAMES` 512); engine
`sendImage`, `fetchImage`; events `imageAnnounced`, `imageProgress`,
`imageFailed`, `imageData`; the image warnings `OVERSIZE_IMAGE`,
`BAD_IMAGE_FRAME`, `IMAGE_PIECE`, `IMAGE_FETCH`, `IMAGE_FETCH_REFUSED`,
`UNSOLICITED_FILE`, `IMAGE_FILE_SIZE`, `IMAGE_TRUNCATED`, `BAD_IMAGE_FILE`.
`acceptKeyChange`, `rotateKey`, `removeContact` and a newly arrived key
change drop the contact's media; `rotateKey` also drops the unsent pieces
and emits `imageFailed { reason: 'dropped' }` for each image they belonged
to. Tests: `test/engine/images.test.mjs` (with the hostile-peer tests
below). The common ones run each `media` kind on its own network (`file,
tox-like` and `pieces, simplex-like`), the kind-specific ones on that
network; a test that reads the delivery mode (a dropped connection) or keeps
both modes by name (duress, slot) runs in every combination ("Deterministic
tests").

How images work:

- **The cap.** `imageMaxBytes(driver)` is `MEDIA_MAX_BYTES[id]` for
  `'file'` and `MEDIA_TEXT_MAX_BYTES[id]` for `'pieces'` (core's tables, so
  a Tox build keeps 256 KB and a SimpleX build 64 KB). A driver whose id has
  no entry, or whose `capabilities.images` is false, carries no images:
  `sendImage` and `fetchImage` refuse ("This network carries no images.")
  and a peer's image frames are dropped silently, never shown as text. A
  test runs `'pieces'` over a Tox-like delivery mode with the fake's id set
  to `simplex` for that reason.
- **Announce first, fetch on tap.** Nothing is fetched or shown without
  `fetchImage`. With `'file'` the sender holds the sealed image and sends
  the file only when a fetch frame asks for it; with `'pieces'` the pieces
  travel at once (SimpleX has no way to ask) and the inbox holds them, and
  only `fetchImage` hands the bytes out. The engine never decodes or shows
  image bytes: it checks the header with core's `readImageHeader` (PNG or
  JPEG only, no animation, at most 1600 px a side and 2 Mpx, no trailing
  bytes, the announced type, size and dimensions) and passes the bytes to
  the front end in `imageData` and, for `'pieces'`, `fetchImage`'s answer.
  Event payloads carry only values core validated (the id pattern, the type
  list, integers), engine reason words and warning codes, so no peer text
  reaches a front end through them.
- **Both checks before anything is sent.** `sendImage` needs the contact, a
  complete handshake and bytes that pass the cap and `readImageHeader`.
  `fetchImage` refuses an unknown contact.
- **Routing.** A decoded text that `isMediaFrameText` (prefix `m1{`) goes to
  media after groups and before reactions, in every mode, and is never a
  `message` nor kept; `send` of such a frame by hand is not kept either.
  Image frames skip core's persistent replay check: each media session keeps
  the newest 512 cache keys per contact in memory, so a replayed frame in
  one engine life does nothing. A frame that arrives while a key change
  waits is dropped.
- **A key change arriving drops media** for that contact in both kinds, so
  an image announced under the old key is never fetched under the new one.
- **Pieces go out in the background.** `sendImage` with `'pieces'` queues
  the announce and every piece, starts the flush and answers `{ id, total }`
  at once; `imageProgress { sent, total }` follows as each piece is sent.
  With `storeAndForward: false` a refused piece waits for the next
  `reachable` like any message.
- **Stopping stops the outbox at once.** `stop` sets a flag before it saves
  history and the identity, and the flush checks it, so no piece or message
  is handed to the driver, and no `sent` or `imageProgress` is emitted,
  after `stop` was called. The flag that is set once everything has stopped
  is not enough: saving the identity takes time, and the flush would run on
  during the save.
- **Files through the connection.** The media session gets the connection,
  not a Tox object; file numbers are the driver's `file`, contacts are found
  by `ref`. A `fileOffer` from a ref with no contact is cancelled. A file
  `cancel` is fire-and-forget.
- **A dropped connection interrupts transfers.** toxcore's `break_files`
  (`Messenger.c:1714-1723`, called from `check_friend_connectionstatus`)
  kills every transfer of a friend who went offline and tells the client
  nothing, so no `fileCancel` ever arrives. Left alone, the receiver's entry
  would stay `receiving` (a new tap throws `NOT_READY`), a reused file
  number would meet a stale `incomingFiles` key and fail the image as
  `mismatch`, and the sender would count the dead transfer against
  `MAX_SERVES`. So `#onReachable(false)` calls the lane's
  `media.interrupt(contactId)`: every `receiving` entry of that contact goes
  back to `announced` with `imageFailed { reason: 'interrupted' }` and no
  warning (the network dropped, the peer did nothing wrong), and the
  contact's outgoing files are forgotten by their `${contactId}\n` key
  prefix with no file control, since the transfer is already gone. Each
  forgotten outgoing file gives its serve back. Serves are still counted at
  `fileSend`, not at `fileDone`: a peer that asks for a file and cancels it
  keeps using up the three serves, so the cap still bounds what a hostile
  peer can make the sender upload; only a transfer the connection killed is
  refunded. Only that lane's media: a file transfer belongs to the lane that
  carries it.

Hostile-peer tests for images: an oversize, unknown-type or too-many-pixels
announcement is a warning; a fetch for an image never announced fails with
`NOT_AVAILABLE`; a fetch is served at most three times; a file nobody asked
for, with a path-like name or a replayed id is cancelled; a file whose size
does not fit the announcement, or that does not open under the contact's
key, fails the image; a transfer cut before its last chunk is interrupted
and, after the reconnect, arrives on the same file number; three transfers
killed by a dropped connection still leave a fourth fetch served; unknown,
duplicate and out-of-range pieces, more pieces than announced, a header that
does not match the announcement and bytes that are no image fail cleanly;
pieces that stop coming time out after ten minutes; the inbox holds at most
`MEDIA_MAX_PENDING_PER_PEER` (4) unfetched images per contact and the sender
eight held images; frames of the wrong kind or malformed are warnings, never
text; frames received while a key change waits are not shown.

### Contacts, requests and handshakes

- **Drivers.** The engine runs any number ("Two drivers") and assumes
  nothing about which driver it has.
- **Driver call, then store write.** Every add calls the driver first,
  because only its answer gives the contact fields; a failed store write
  then calls `remove(ref)` when there is a ref. A crash in between leaves a
  peer the vault lacks, which the next `reconcile` removes. Writing first
  and deleting on a failed call would need the fields before the call.
- **Requests.** Keyed by `normalizeRequest`'s form, the newest
  `MAX_PENDING_REQUESTS` kept, `request` emitted only for a new one. A
  request whose id is already a contact's ref is ignored when the driver has
  `addById` (such a driver names a request by the requester's ref; for
  SimpleX a request id is not a ref). `addFriend` to a pending requester
  accepts the request (`addById(address, { accepting: true })`).
  `acceptRequest` and `declineRequest` refuse an id that is not pending. A
  malformed id is "No such pending request." too, so a front end has one
  message.
- **Reachability.** The engine keeps the set of reachable refs: `reconcile`'s
  `ready`, then `reachable` events. `presence: true` emits `presence`,
  `false` emits `ready` (only on true). `fields` on a `reachable: true` are
  written when they differ (Tox's `toxRequestAddress` cleared). The key is
  sent on every `reachable: true` and, after `reconcile`, to every ready
  contact whose handshake is unfinished. A refused `sendHandshake` is
  ignored: the next `reachable` sends it again.
- **Handshake.** Each item goes alone: `shareHandshakeRecords` or
  `shareHandshakeTexts` gives the offer and, once this side has
  encapsulated, the ciphertext, and the engine sends `[ciphertext, offer]`
  as separate items (texts stay under 4,096 characters). The ciphertext goes
  first because a contact that made a new key takes a peer offer only with
  or after a ciphertext addressed to its new key (core `REFINEMENTS.md`
  §39); offer first, the strict marker would refuse it as `STALE_OFFER`. A
  payload of the wrong carrier for `capabilities.handshake` is refused like
  one that does not decode (`BAD_KEY_PACKET` or `BAD_KEY_MESSAGE`); version
  5 and 7 payloads warn `OLDER_APP` and `NEWER_APP`. A payload that carries
  an offer clears a stored `pendingTheirOffer`. A confirmation tag that does
  not match warns `KEY_CONFIRMATION_MISMATCH`. A ciphertext alone that is
  addressed to a key this side has replaced (core's `STALE_REPLY`) is
  dropped without a warning: it is the peer's resend crossing this side's
  new key, and the offer that travels with it is judged on its own.
- **Contacts made before v6** are upgraded with core's
  `upgradeLegacyContact` (drop-only) in two places only: the room migration
  (`carriedContact`) and the engine's mint, which upgrades any contact still
  loaded in an older format and gives each contact marked `needsIdentity`
  its P-384 and ML-KEM-1024 identity from `mintContactIdentity`. The mint
  runs after the screen. Never mint in the unlock: its key generations,
  writes and time must not depend on which branch runs. `startEngine({ mintLater:
  true })` leaves it out of `start`; the front end calls
  `engine.mintUpgraded()` once the unlock has answered. The host does that
  for `profile:unlock` and `profile:create` in a `setImmediate` queued when
  the channel's answer is returned, so the Electron and Android replies go
  out first (`host.idle()` waits for that mint); the terminal calls it from
  `chat`'s `onShown`, after the unlocked line and the prompt. Until then the
  engine holds every background job (lane events, timers, the first deadline
  tend, and so the carried chains' conversion) in arrival order;
  `mintUpgraded` puts the mint first on the engine's queue and the held jobs
  behind it, so no handshake or text of an upgraded contact is handled
  against the dropped keys (an offer that came before the mint is taken
  against the minted identity, not dropped). After the mint the engine sends
  the new key to every minted contact that is reachable, as a lane start
  does. A contact still in an older format (a room made before v6 holds
  them; a slot unlock drops them) is treated like one that needs an identity
  until then: a lane start that finds it reachable sends it no key and takes
  no handshake from it. A `stop()` before `mintUpgraded()` (a lock, a Tor
  exit or a failed save between the answer and the mint) runs the held jobs
  ahead of the shutdown, without the mint, so a text received in that window
  is kept and the next unlock mints. Public calls are not held: one made
  before `mintUpgraded()` on a contact still waiting for its identity (or in
  an older format) is refused with `IDENTITY_PENDING` and a sentence to try
  again, rather than queued behind a mint that has not been asked for (a
  queued call could wait forever, and the hosts make no call in that
  window). Once `mintUpgraded()` is called, every call queues behind the
  mint. Don't let a call run ahead of the mint: it would show a contact's
  dropped keys and its pre-v6 key change, which the mint clears. Without
  `mintLater` (tests, and the host's engine restart after a Tor exit, which
  is not an unlock) `start` mints first. The mint patch also clears
  `pendingTheirOffer`: a change waiting from before v6 was computed against
  the dropped keys, and its prompt could not be accepted. All minted
  contacts are saved together with the store's `updateContacts`: in a slot
  session one slot write, the slot document held in memory while core's
  `updateContact` runs for each and then written once; in a room session one
  batched commit. A crash between the answer and the mint loses nothing: the
  contacts stay `needsIdentity` on disk and the next unlock mints them. A
  mint that fails the same way warns `MINT_FAILED` ("Some contacts could not
  get their new keys. They will get them the next time you unlock.") in
  place of the generic `INTERNAL`, whose text carries the raw error; other
  failed jobs keep `INTERNAL`. The warning names no contact, so the host's
  `warning` event carries the engine's `code` too (through `safeLine`) and
  the renderer shows the codes in `PROFILE_WARNINGS` (only `MINT_FAILED`) in
  a dialog; other warnings without a contact stay unshown. The terminal
  prints every warning. The mint also drops `ownDevice` and `ownKind`:
  core's upgrade keeps them, and a plain `verify()` after the new exchange
  would then make a device from before v6 count again without the new
  digits. The owner pairs it again with `markOwnDevice` (see "Own devices").
  Both upgrade places end in this mint (a room move leaves `needsIdentity`
  for it), so the one patch covers both.
- **A contact gets `CORRUPT_REPLY_LIMIT` (3) failed reply checks per
  `CORRUPT_REPLY_WINDOW_MS` (24 h).** Core decapsulates ciphertext records
  addressed to a contact, and the vendored ML-KEM is not constant-time, so
  repeated replies would be timed chosen-ciphertext queries against that
  contact's seed. After the third `CORRUPT_REPLY` in the window, the
  ciphertext of every payload from that contact is dropped without a warning
  until the window has room again: a ciphertext record is ignored, and a
  merged JSON payload is applied as its offer alone, so a key change still
  reaches the user. The counts live in memory only and must stay out of the
  store and the unlock, so a restart resets them: this bounds the rate, not
  the total. Only failed checks count; that is enough because a contact that
  holds a ciphertext never decapsulates again, so a valid ciphertext is
  decapsulated once and the limit matters only before the reply has arrived.
  The cost of the limit: an injector who keeps sending corrupt replies keeps
  a pending contact from completing, silently, until a restart or a quiet
  window (it could already block it by sending a valid reply first). The
  root fix is a native constant-time ML-KEM. Records reach a contact only
  over its own linked route, and seeds are per contact, so the queries help
  only a third party able to inject into that route, not the peer itself.
- **Key change:** see "Key changes".
- **`myAddress` and `myToxId`** are the same call over `address()` and
  async; `myToxId` picks the running driver that adds by ID.
- **Text shown to a front end.** The request `view` and `contactView` fields
  pass through core's `safeLine` when they are strings. Contact names are
  the user's own.
- **Start and stop.** Every peer event is handled on the engine's one queue;
  `start` runs on it too, so no event is handled before `reconcile` and the
  resent handshakes. A connection that fails to start is stopped and
  `startEngine` rejects. `stop` saves `snapshot()` (when not `null`) before
  `connection.stop()`, and stops the connection even when the save fails.
  After `cutConnections()`, or an aborted `cut` signal, the connections are
  closed first and `stop` saves the snapshots taken then ("When tor runs
  (host)").
  `stop` marks the engine stopping the moment it is called, before its turn
  on the queue: outbox drains run beside the queue, so a lock that waits
  behind a slow task would otherwise let an image's pieces keep going out.
- **Duress.** The engine opens the connection with `session.fresh(id)` and
  the identity the session chose. It must never learn or show which unlock
  branch ran.

### Messages and the outbox

- **One outbox loop for both modes.** `send` seals with `encodeMessageWire`,
  queues `{ localId, text }` in memory, `text` being the wire as unpadded
  base64 (`COMPACT64`), and awaits a flush, which splits it with
  `splitTextRun(text, { codec: COMPACT64, unit: 'bytes', limit: maxTextBytes
  })` ("Wire text"). It returns `{ localId, status }`, `status` being
  `'sent'` when the driver took every piece and `'queued'` otherwise, plus
  `target` when `reactions` is true. The flush is one loop with one run per
  contact, and a second request while one runs makes it run again; oldest
  message first, only while the handshake is complete, no key change waits
  and the ref is reachable. A message that fails part-way stays queued and
  goes again whole; the receiver's joiner drops the broken copy. `idle()`
  waits for the queue and every running flush.
- **Where the outbox flushes.** After `send`, after a handshake payload
  applies, on every `reachable: true`, for every ref in `reconcile`'s
  `ready` (after its key), and on a retry. Handlers await the flush. A
  received message does not flush.
- **`storeAndForward: false`.** A refused `sendText` leaves the message
  queued without a warning; the next `reachable: true` sends it. A sent
  message is kept as unconfirmed until its receipt, at most
  `MAX_UNCONFIRMED` (100) per contact; the oldest loses its receipt when
  more are sent. `reachable: false` resets the ref's joiner and puts the
  unconfirmed messages back at the head of the queue. A received message
  whose wire equals one already accepted in this engine's life is dropped
  silently, without `REPLAY`: each sealing has a fresh nonce, so only the
  sender's own resend matches. The newest `MAX_ACCEPTED_REMEMBERED` (512)
  digests are kept per contact; older copies, and copies after a restart,
  meet core's replay check.
- **`storeAndForward: true`.** A refused `sendText` warns `SEND_FAILED`
  once per stall and retries after `outboxRetryMs[attempt]` (the last delay
  repeats). `reachable: true` keeps the stall (no second warning) and
  restarts the delays. There is no unconfirmed list and no exact-resend
  drop: a copy is flagged `REPLAY` by core's check at once.
- **Receipts.** Keyed by ref and the `receiptId` of a message's last piece;
  `receipt { contactId, localId }` once, then forgotten. A receipt the
  engine does not know is ignored. Receipts are handled on the engine's
  queue.
- **Receiving.** One `createTextJoiner({ codec: COMPACT64 })` per ref with
  `reassemblyTimeoutMs`, then the steps in "Wire text". `invalid` warns
  `UNSEALED_MESSAGE`; `orphan`, and an unfinished message a new one drops,
  `INCOMPLETE_MESSAGE`; `oversize` `OVERSIZE_MESSAGE`; joined text that
  `COMPACT64.decode` refuses, or whose wire is shorter than any sealed wire,
  `UNSEALED_MESSAGE`; a failed `decodeMessageWire` `UNDECRYPTABLE` or its
  `MessageError` code (altered, foreign and incomplete alike). A text that
  is not a string is treated as empty, so it is `UNSEALED_MESSAGE`. Warnings
  carry `code` and `contactId`, never peer text. The replay check is core's,
  through `store.checkAndRecordReplay`; `REPLAY` goes before
  `HIDDEN_CHARACTERS`. `message` is `{ contactId, text, warnings, receivedAt
  }` plus `target` when `reactions` is true. `text` is `decodeMessageWire`'s
  plaintext, which core already passes through `safeText`; the engine
  applies `safeText` again (a no-op on safe text) so the rule holds in the
  engine as well.
- **Acknowledgement.** The `text` handler calls `ack()` in a `finally`, so
  every handled text is acknowledged once: shown, refused, a partial piece,
  a dropped copy, a text from a ref with no contact, or a handler that
  threw. A text still waiting when the engine stops is not acknowledged;
  the driver's next `reconcile` purges it (see "Events").
- **Nothing unsent on disk.** The outbox, the unconfirmed list, receipts,
  joiners and accepted digests live in memory only; `stop` and
  `removeContact` drop them. A send writes nothing to the store: the test
  compares every file in the profile directory before and after a queued
  send, and a restart starts with `queued: 0`.

### Key changes

The key-replacement invariant: a contact's key is replaced only by
`acceptKeyChange` with the change the user was asked about, and the new
safety number is shown after the accept. A key the user refused is never
taken afterwards: it goes on the replaced-key list.

- **A key change waits.** A handshake whose offer carries a different key
  than the settled one (core's `keyChange` result) writes only
  `pendingTheirOffer`, the offer alone re-encoded (`encodeOfferRecord` for
  `handshake: 'records'`, `encodeHandshakeJson({ offer })` for `'text'`).
  The settled key, its KEM secrets and `verified` stay; the outbox does not
  flush; `send` and `verify` refuse; `safetyNumber` refuses with
  `KEY_CHANGE_WAITING_TEXT`. No number is shown for the waiting key: core
  computes `keyChange` with the old own key, and the accept mints a new one,
  so that number is never the one compared afterwards. Nothing applies it
  but `acceptKeyChange`, and nothing is sent to the contact while it waits
  (the accept makes a new own key, so an answer would be stale). A later
  handshake with the settled key leaves the change waiting: only the
  user's answer (`acceptKeyChange` or `rejectKeyChange`) or a newer key,
  which takes its place, ends it. If the settled key cleared it, anyone who
  kept an old handshake text could replay it to take the warning away,
  show the contact as verified again and let messages go to the old key,
  with no answer from the user.
- **The change id.** The view's `keyChangeId` is `offerKeyId(offer)`: the
  first 16 bytes, as hex, of SHA-256 over the offer's raw EC point and its
  ML-KEM key. It names the change without being shown as a number.
  `keyChanged { contactId }` is emitted when the id differs from the one
  already waiting; a repeat writes nothing. The event carries only the id.
- **`acceptKeyChange(contactId, changeId)`** refuses with no change waiting,
  a missing id, or an id that is no longer the waiting one; a refusal writes
  nothing. Otherwise it applies the pending offer with `{ acceptKeyChange:
  true }`, adds the replaced key to `replacedPeerKeys`, sets
  `keyChangeAccepted` and `peerConfirmed: false`, drops what was sealed
  under the old keys as `rotateKey` does (outbox, unconfirmed sends,
  receipts, retry timer, waiting image pieces with `imageFailed`
  `'dropped'`), and sends the key. An outbox kept across the accept would go
  out under the old keys once the new exchange completed: the sender would
  see it sent and a receipt, and the peer could not open it. The contact
  stays unverified until the user compares the new number. The renderer's
  `acceptKey` reloads a conversation that keeps messages (`loadHistory(...,
  { force: true })`) and only then adds the line "You accepted X's new key.
  Compare the new safety number with X once the keys are exchanged.": added
  before the reload, the rebuilt transcript would drop it, and with it the
  reminder to compare. The line is not kept in history: nothing is written
  for it.
- **The own new key's words.** After Make new key the line is "You made a
  new key. Messages wait until X has it; X may be asked to accept it." (X is
  asked only when its side had a finished exchange), and until the exchange
  completes the banner is "Waiting for X to get your new key. You can write
  once the keys are exchanged." The renderer knows a rotation only for this
  unlock (`state.newKeyMade`, cleared by the `handshake` event, removal and
  lock); after a restart the generic key-exchange banner shows instead. The
  head status stays "waiting for them to accept".
- **Replaced keys are refused unless an offer is awaited.**
  `replacedPeerKeys` holds every peer key an accept, a rotation or an
  overdue seed replaced, and every key change the user refused, packed into
  one base64 string of 17-byte entries: one byte for why it was replaced
  (`REPLACED_BY`: 0 this side made a new key, 1 this side accepted the
  peer's new key, 2 the user refused it as a key change), then two 8-byte
  halves, the first 8 bytes of SHA-256 over the raw EC point and of SHA-256
  over the stored SHA-384 hash of the ML-KEM key (`theirKemKeyHash`; for an
  offer, over SHA-384 of its ML-KEM key). It keeps the last
  `REPLACED_PEER_KEYS_MAX` (8). An offer of exactly the key the contact
  holds is never matched against the list. An offer whose EC half or ML-KEM
  half matches an entry of reason 0 or 1, or whose two halves both match a
  refused entry (reason 2), is `STALE_OFFER`, in every state but one: a
  contact that
  awaits an offer after a ciphertext to its current key (`awaiting-offer`)
  hands the offer to core, whose held reply tag then decides, unless the
  offer matches a refused key (reason 2), which is refused there too. That
  is the lost-reply case: this side took the peer's key, its answer was
  lost, it made a new key (the peer's key went into the list), and the peer
  answers the new key with a ciphertext and its unchanged offer. A replay of
  a replaced key cannot pass the tag without that key's private EC key, so
  it ends as `CORRUPT_REPLY` below. A refused key needs no such exception:
  this side never took it, so no lost reply can be answered under it, and
  the peer who holds it can make a valid reply tag, so core's tag would not
  stop it. A refused entry matches only the whole key, not one half: a
  peer's real EC key sent with a forger's ML-KEM key, once refused, would
  otherwise refuse every later offer of the peer's own key, old or new.
  Refused keys share the list and its cap: when it is full, the oldest
  refused entry goes first, and the oldest entry only when none is refused,
  so a run of refusals cannot push a replaced key out and make it a prompt
  again.
- **The size.** A room contact has `roomContactRestBytes()` (9,449 bytes)
  for everything but its chains. The largest contact the key rules make, one
  that took an offer (it holds its own private keys and its KEM ciphertext)
  with a key change waiting and the longest name, is about 8,470 bytes
  without the list; a full list adds about 184, which leaves about 790 for
  driver fields (`test/engine/room-key-rules.test.mjs` asserts 768 spare).
  That margin leaves out `pendingRouteOffer`, a route offer the peer sent
  and the user has not answered, which can take up to about 1,060 bytes: a
  contact at the largest size above with the largest route offer is over the
  record (simplex-like, 9,454 of 9,449 bytes), and after a new own key the
  next handshake write fails with `ROOM_RECORD_TOO_LARGE`, so a key change
  does not reach the user. This is an open problem;
  `test/engine/route-offer-margin.test.mjs` holds both cases, skipped until
  it is solved. The failed write is told in words: `fitRoomContact`'s error
  carries the contact's id and whether it held a route offer, and a
  background job that fails on it for such a contact warns
  `ROUTE_OFFER_TOO_LARGE` ("{name}'s offered route is too large to keep with
  this contact's keys. Decline the route offer to free the space.") for that
  contact in place of `INTERNAL`, whose text would show the raw contact id.
  A longer list, or one of hex strings, would not fit the record. A key
  older than 8 replacements falls to core's marker rules and, if it differs
  from the held key, to a key-change prompt the user decides.
- **Old-key notices.** A refused offer is told by why its key went: a key
  this side accepted a change from is `STALE_KEY` ("sent a key that was
  already replaced"), and the third such refusal in this engine's life
  `STALE_KEY_AGAIN`, which adds "remove and add them again". A key the user
  refused is `REFUSED_KEY` ("sent the key you refused. It was ignored. To
  accept it after all, use Undo refusal.") and at the third
  `REFUSED_KEY_AGAIN`: `STALE_KEY` would not say that the user had refused
  it or how to take that back. The two are counted apart, and `undoRefusal`
  starts the `REFUSED_KEY` count over. A key this side's own new key
  replaced, and core's marker refusal (`STALE_OFFER` from
  `regeneratedSideTakes`), are the usual race of a resend with the new key
  and get the calm `OLD_KEY_IGNORED` ("sent a key older than your new key.
  It was ignored."). The three lines share one form, "... It was ignored."
  Each code is warned once per contact per engine life; the counts live in
  memory, one small record per contact, dropped with the contact.
- **Keys keep changing.** After one accept, a second key change before any
  completed exchange is not prompted: the contact gets `keysKeepChanging`,
  `keyChanged` is emitted once for it, no offer is stored, and the front
  ends show "{name}'s key changed again before the last change finished.
  Make a new key, and ask {name} by voice or in person to accept it."
  (`keysKeepChangingWords`) with one action, `rotateKey`; the conversation
  line is its first sentence (`keysChangedAgainWords`), and the head and
  list status is "keys changing" (terminal `KEYS CHANGING - /rotate`), not
  "new key", since nothing waits to be accepted. The desktop host adds
  `keysKeepChanging` to the `keyChanged` event it passes on, so the
  renderer's line says which of the two it was. A completed handshake clears
  both flags; `rotateKey` clears them too. This bounds the loop of crossed
  keys that an accept which mints a new own key makes possible (one prompt
  per rotation). It does not end that loop without the user, so the
  ordinary reinstall must not start it.
- **An unasked first offer is ignored.** A contact that holds no peer key,
  has received no ciphertext and carries no new-key marker ignores, without
  a warning, a bare offer that wants no reply. Such an offer answers an
  offer this side never sent: a reply in the normal exchange comes after
  its ciphertext (`#sendKey` sends the ciphertext first), and a first offer
  wants a reply. The case is a contact that reinstalls (or removes and adds
  the contact again on the same address) and first gets this side's resend
  from the old exchange. Taking that old key made the reinstall loop: the
  peer then saw the key this side minted at its accept as a key change,
  accepted it, minted another key in turn, and this side saw a second change
  (`keysKeepChanging`), so the exchange completed only after a new key.
  Ignored, the old key is never held: the peer's first offer is prompted on
  this side as a key change, the accept answers with a ciphertext and the
  new key, and the reinstalled side takes both as a first exchange. One
  accept settles it, with the new safety number to compare. A contact whose
  app still takes the old key gets `keysKeepChanging` as before. Ignoring
  only removes a transition: no key is taken by it.
- **A forged first ciphertext.** A ciphertext alone can move an offered
  contact to awaiting-offer with a tag the real peer's offer then fails
  (`CORRUPT_REPLY`). In that state the engine does not count the failure
  toward `CORRUPT_REPLY_LIMIT`: it writes
  `regenerateContactIdentity(contact)`, sends the new key and warns
  `NEW_KEY_MADE` ("A key reply from X failed its check, so this device made
  a new key for X and sent it": the device acted, not X), at most once per
  contact per `SILENT_NEW_KEY_WINDOW_MS` (24 h). A further failure in that
  window counts toward the limit and warns `BAD_KEY_PACKET` or
  `BAD_KEY_MESSAGE`. Without the bound a forger could cause a new key per
  injected offer, and each would give the honest peer a key-change prompt
  and then "Keys keep changing". The time of the last silent key is kept in
  memory, like the corrupt-reply count, and must stay out of the store and
  the unlock; a restart forgets it, which allows one more silent key.
- **`rejectKeyChange`** clears `pendingTheirOffer` and adds the refused key
  to `replacedPeerKeys` (reason 2); with no change waiting it writes
  nothing. If a refused key were forgotten, then after the user made a new
  key (`rotateKey` clears the peer key) a resend of the refused offer would
  be taken with no prompt through core's reply-wanted exception (core
  `docs/v6-handshake.md`), and the key the user said no to would become the
  contact's key. A resend of it is therefore refused in every state, and the
  peer must make another key, which is prompted, or be removed and added
  again.
- **`undoRefusal`** takes a refusal back: it drops the contact's reason-2
  entries from `replacedPeerKeys` and keeps the others, so a key replaced by
  an accepted change or by this side's own new key stays refused. It does
  not take the refused key and opens no prompt: the peer's next offer of
  that key goes through the key rules again and, as a key change, is
  prompted like any other (no number in the prompt, unverified until the
  user compares). With no refused key it writes nothing. The contact view's
  `keyRefused` says whether a refused key is on the list; the renderer
  offers "Undo refusal" in the conversation menu while it is set and no
  change is waiting (with a confirm), the terminal `/undo-refusal [name]`,
  and Android has it through the same renderer. Without it the only way back
  from a mistaken refusal would be to remove the contact and add it again.
- **`rotateKey`** writes `regenerateContactIdentity(contact)` (core keeps
  the replaced peer key as its marker) with `verified: false`,
  `pendingTheirOffer: null`, the replaced key added to `replacedPeerKeys`
  and the flags cleared, then
  drops what was sealed under the old keys (outbox, unconfirmed sends,
  receipts, retry timer) and sends the new key.
- **The last transfer goes again until the peer speaks.** The key is sent at
  every `reconcile` and `reachable: true` while the handshake is unfinished
  or the peer has not confirmed it (`peerConfirmed`): set by a confirmation
  tag that matches, a confirm-tagged ciphertext that completes the
  handshake, or the first message that opens. The offered state has no time
  limit. On a contact already complete, a confirm-tagged ciphertext whose
  tag does not match (`KEY_CONFIRMATION_MISMATCH`) leaves `peerConfirmed` as
  it was: if it set it, a forged ciphertext could stop the resend to a peer
  that has never derived.
- **The side that derives on a confirmation confirms once.** A
  confirm-tagged ciphertext that derives this side's keys (a pending seed
  included) sends this side's key items once, its ciphertext now carrying
  its own confirmation tag. The other side, already derived, marks
  `peerConfirmed` and sends nothing back, so after a rotation and its accept
  both sides stop resending without waiting for a first message. Otherwise
  two items, about 4.7 KB, would go again at every start.
- **A pending seed seeded or replaced** (`seedPending`) clears
  `keyChangeAccepted` and `keysKeepChanging` in both outcomes, as a
  completed handshake does; the overdue one adds the replaced key to
  `replacedPeerKeys` like a rotation.

### Kept history

- **What is kept.** Each kept entry is the sealed wire as base64 (`w`),
  never plaintext, with `c` (contact id), `d` (`in` or `out`), `at` and, for
  a sent message, `s` (`sent`, then `delivered`; none is shown as `unsent`).
  A reaction is kept as `r: { target, gesture }` instead of `w` ("Reactions
  with `reactions: true`"). Nothing is kept for a contact whose retention is
  `off`; `historyId` is then `null`. Each entry gets an in-memory `id`,
  numbered from 1 at every start: the `historyId` of `send` and `message`
  and the `id` of a `history` line, so a front end merges live events with
  history without duplicates. `sendReaction`'s frames are not kept as
  messages.
- **Deleting one message.** `deleteMessage(contactId, historyId)` forgets
  that contact's 1:1 entry, wire `w` or vault-kept `k`, and
  `deleteGroupMessage(groupId, historyId)` that group's entry. Both also
  forget the reaction rows pointing at the entry's `target`, so no orphan
  row is saved. It is on this device only: nothing is sent and the peer
  keeps their copy, so the protocol does not change. The id is the
  session-local one `history`/`groupHistory` gave; a reaction row's id,
  another contact's or group's entry and an unknown id are `No such
  message.` and nothing is saved. It writes only on a user action after
  unlock; keep it off the unlock path.
- **Saving.** Through `session.saveHistory`, which fits the record
  (`fitHistory`, oldest first). New entries and status changes are saved
  after `HISTORY_SAVE_DELAY_MS`; `clearHistory`, `clearAllHistory`,
  `deleteMessage`, `deleteGroupMessage`, `setRetention` and every forget
  save at once; `stop` saves a pending change before the identity snapshot,
  and saves the snapshot even when the history save fails. Entries the fit
  dropped also leave the map from `localId` to sent entry, so a late receipt
  marks nothing and no reference stays behind.
- **Lifetimes.** The keep time of a conversation is also the lifetime its
  messages ask the other side for: `lifetimeFor(retention)` is 1 hour for
  `off` and `1h`, 1 day for `1d`, 1 week for `1w` and none for `forever`; a
  group message asks for a day (`GROUP_MESSAGE_LIFETIME`). Core seals the
  message under the key of that lifetime's class, and both devices delete
  that key at most one slot after the lifetime ends, so the lifetime is a
  statement about keys, not only about what an app shows.
- **Each entry has its own end, `x`** (ms). Received: the earlier of
  `at` plus this side's keep time and the message's own expiry. Sent: the
  message's expiry, or `at` plus the keep time when it has none. A reaction
  takes the `x` of the message it points at. `history` lines carry it as
  `expiresAt` (`null` for none).
- **`w` or `k`.** An entry stays the sealed wire (`w`) when it ends no
  later than its message key (`keyLifeEnd`), and then ends with that key:
  once the key is gone the entry no longer opens and is forgotten, without
  a warning. An entry that outlives its key ("keep until cleared" on both
  sides, or a keep time longer than the key's life) is stored as `k`
  instead: the text, and for a received message its warnings, sealed with
  core's `sealHistoryEntry` under the profile's history key
  (`store.getHistoryKey()`, read once at start), with the reaction target
  beside it as `t`. A `k` entry is protected by the vault only.
  Group messages and reactions are never `k`.

### Kept images

An image is an `i` entry, `{ id, mime, b, w, h, k, cell? }` ("Session",
"History shape"), whose bytes live in the session's cell file ("Session",
"The image cell file") sealed under the image's own key `k`, which lives
only in the entry.

- **What is kept.** Tox (`'file'`): the sender keeps the sealed blob it
  serves, at send; the receiver records the announce at once (no `cell`) and
  keeps the received blob, the same bytes, once `openMedia` and
  `readImageHeader` have passed (`keep.received` after `fileDone`'s checks),
  so a blob that fails them writes no cell. SimpleX (`'pieces'`): the sender
  seals the image under the announce's `k` itself; the receiver keeps the
  image when the set completes, sealed under the announce's `k`, before any
  tap. The inbox takes the completed set out of core's collector into its
  own done map (at most `MEDIA_MAX_PENDING_PER_PEER` per contact, oldest out
  as `dropped`), so the tap is still answered. A set whose header does not
  match its announce never completes and keeps nothing.
- **The hooks.** `createMediaSession` and `createImageInbox` take an
  optional `keep: { announced({ contactId, frame, x }), received({
  contactId, id, blob?, image? }) }`, no-ops by default. The engine passes
  each lane its own. A hook that throws is a warning `IMAGE_NOT_KEPT`, never
  a lost image on screen. Both also take an optional `divert(contactId,
  id)`, which returns `null` (the default) or a sink `{ done({ mime, bytes
  }), failed(reason) }` for an announced id; a diverted image causes no
  image event and no keep hook ("Mirror", "Files from my devices").
- **Delete before keep.** Every driver event reaches the media session
  through `#handle`, on the engine's `#run` queue, and both media kinds
  await `keep.announced` before the receive returns. So `imageAnnounced`
  and the `#record` of the entry happen in one queued task, and a
  `deleteImage` the event provokes (a tap on the new line) runs after the
  entry exists, finds it and drops it; its later `keep.received` finds no
  entry and writes no cell. `#keepAnnounced` is not itself put on `#run`:
  it runs inside the receive's task, and queueing it there would wait on
  that task forever. Nothing is remembered for a delete that finds no
  entry, in memory or on disk: with the order above there is no later
  record to stop, and after a restart an entry never written has nothing
  to tombstone. A sent image is recorded before `sendImage` returns
  (`#keepSent` is awaited), so its line exists only once the entry does.
  `test/engine/kept-images.test.mjs` deletes from inside the
  `imageAnnounced` listener in both kinds; making `keep.announced`
  fire-and-forget fails the `'file'` kind.
- **Expiry.** A sent image's `x` is computed as `#queueText` computes it
  for the announce; a received one's is `#expiryOf(contact, now,
  messageExpiresAt)` of the message that carried the announce, passed as
  `{ x }` to `media.receive`/`inbox.receive` and on to `keep.announced`.
  Retention `off` records nothing and writes no cell; the image still
  shows from its live events.
- **Lines.** `history()` returns `{ id, kind, image: { id, mime, bytes,
  w, h, state }, at, route, expiresAt }`. `state` is `kept` with a
  `cell`; `announced` for an incoming entry without one whose lane
  (`route`, the lane the announce came on) is running with `'file'`
  media, so a tap can still fetch it from the sender; otherwise `gone`,
  shown as "no longer kept".
- **Fetch.** `fetchImage` on an entry with a `cell` reads it, checks
  `openMedia` and `readImageHeader` against the entry, emits `imageData` and
  returns `{ id, status: 'kept' }` on either media kind; bytes travel only
  in the event. A cell that no longer opens (another image took it) drops
  the entry's `cell`, emits `imageFailed { reason: 'not-available' }`,
  saves, and throws `NOT_AVAILABLE`.
- **After a restart.** The Tox sender's held blobs live in memory, so
  `serve` falls back to `keep.blob(contactId, id)`, which reads the `d:
  'out'` entry's cell and returns it only when it still opens under the
  entry's key; a cell another image took gives `null`, and the fetch is
  refused with `IMAGE_FETCH_REFUSED` and no file. Such serves count under
  the same `MAX_SERVES` in a per-run map, refunded like the held ones when a
  dropped connection kills them. At lane start, after `reconcile`, the
  engine hands every incoming `i` entry without a `cell` on that `'file'`
  lane to `media.restore(contactId, frame)`, oldest first, with the frame
  `prepare` encodes (`{ id, mime, bytes: b, w, h, k }`). `restore` emits
  nothing and keeps the newest `MAX_PENDING_ANNOUNCEMENTS` (16), dropping
  the oldest silently, so a tap after a restart fetches from the sender as
  before it. SimpleX entries without a `cell` stay `gone`: their pieces
  lived in memory.
- **Wiping.** The engine knows which cells its entries name. After every
  save it wipes the cells no entry names any more, so expiry, retention,
  clearing, deleting one message, removing a contact, a key change and
  rotation all wipe through the one save they already make, and only once
  the key is gone from the saved record. Never wipe a cell in the unlock.
- **Protection: an expiring image dies with its message.** The `k` of an
  image whose message has a lifetime is stored masked with core's `maskKey`:
  XOR with the ring key of the message's class `c` (`lifetimeClass`) and
  send slot `s` (`slotAt(timestampSeconds, CHAIN_SPECS[c])`; on receive
  `timestampSeconds = expiresAt - lifetime`), under a random 16-byte nonce
  `n`, with the message's expiry `e` (Unix seconds) beside it. The four
  fields are all present or all absent; `s` present is what "expiring" means
  for an image line. Sender and receiver each mask with their own ring, so
  each device loses its means of opening the cell when its ring key of that
  slot is deleted, which a timer does also while locked. A non-expiring
  image (`NO_LIFETIME`, "keep until cleared" on the sending side) keeps its
  raw key, as a `k` text entry does, protected by the vault and the hardware
  envelope. Every read of `k` (a fetch from the cell, the restart serve,
  sealing a completed SimpleX set, the restored announce) unmasks first; a
  ring key that is gone takes the not-available path (the cell is dropped
  and `imageFailed { reason: 'not-available' }`). An image whose ring key is
  already gone when it would be kept is not kept. Without a ring (a session
  that has none) the key stays raw, as chains do with `ring = null`. History
  image lines carry `image.expiring`, and `imageAnnounced` carries
  `expiring` (the lifetime of the message that carried the announce), also
  when nothing is kept.
- **Expiring or non-expiring, per image.** `sendImage(contactId, bytes, {
  expiring })` takes the lifetime from `imageLifetime(retention, expiring)`:
  no option is the conversation's (`lifetimeFor`); `false` is `NO_LIFETIME`;
  `true` is the conversation's lifetime, or one day
  (`EXPIRING_IMAGE_FALLBACK`) when the conversation is non-expiring;
  anything else throws `TypeError`. `#queueText` takes it as the `lifetime`
  option for the announce and, on `'pieces'`, for every piece, so a
  non-expiring image in a one-hour conversation still completes after the
  one-hour keys are deleted. The sender's kept entry (`#keepSent`) masks or
  not by the same lifetime, and `sendImage` answers `expiring` so the front
  end knows at once. The receiver reads the lifetime of the announce. A
  non-expiring image is not tied to a message key, but its kept entry still
  ends with the conversation's keep time (`#expiryOf`, as for text); only
  the deadline on the key and the save are different. Text messages have no
  such choice. The other side learns the choice with the image, as it learns
  the conversation's lifetime from every message: that is the sender's own
  setting, and it reports nothing about what either person does.

### The Vault in the engine

`keepInVault(contactId, { historyId } | { imageId })` copies a kept 1:1
image into the Vault under a fresh key (the conversation's copy stays and
follows the conversation); refused with `EXPIRING` for an expiring image,
`NOT_AVAILABLE` for one without a cell, `VAULT_FULL` when full.
`vaultFiles()`, `vaultImage(id)` → `{ mime, bytes }`, `removeFromVault(id)`,
`sealVaultImage(id)` (a non-expiring `PHV1`). Host channels `vault:list`,
`vault:keep` (`{ contactId, historyId }` or `{ contactId, imageId }`),
`vault:image`, `vault:remove`, and `vault:seal { vaultId }`, all gated by
`images`. `keepInVault` passes the export permission to the Vault file ("The
export rule" below).

### The export rule

Core's side is `REFINEMENTS.md` §34. A non-expiring 1:1 image leaves the app
as an ordinary file only when this profile sent it or its sender allowed
export. The engine decides this from the kept entry (or, for an image shown
but not kept, from its `#shownImages` record), never from what the renderer
says: the renderer already holds the bytes it shows, so the rule is what the
stock app offers, and the engine call is its authority.

- **What is recorded.** `i.o: 1` on the kept entry ("Session", "History
  shape"). A shown record carries two in-memory booleans, `out` (set by
  `sendImage`) and `exportable` (set by the frame); they last as long as the
  record and are never stored, so a receiver with keep time off loses the
  permission with the image. "Sent by this profile" is the entry's `d ===
  'out'`. Non-expiring is `i.s === undefined` on an entry and `place.cls ===
  null` on a shown record.
- **Receiving the frame.** Both `receive` functions in `src/engine/media.js`
  pass kind `export` to the hook `onExport(contactId, { id })`. The engine
  sets `i.o = 1` only on an entry of that contact with that id that is
  received, not a group entry, non-expiring and not past its end, marks the
  shown record when its place is non-expiring and it is not `out`, schedules
  a history save and emits `imageExportable { contactId, id }`. A frame from
  another contact, for an unknown id, for an image this profile sent, for a
  group or expiring entry, or repeated does nothing: no state change, no
  warning, no event. Keep it silent: a frame for an image this session does
  not hold must have no visible effect, whatever the reason. A frame that
  arrives before its announce is not remembered: keeping it would store
  something for an id the session does not hold. The sender allows again.
  Nothing is ever sent in answer.
- **A send to a paired device is export.** `markOwnDevice` takes any contact
  with a complete handshake and matching digits, so a pairing binds to no
  owner, as a device card does not. `sendVaultFileToDevice` therefore
  refuses a Vault file without `o` with `NOT_EXPORTABLE` before any frame,
  to a device of either kind, and the `add` of a file it does send carries
  `o: 1`, so the copy can be exportable there. The renderer offers Send only
  for a file with the permission; the engine call is the authority.
- **`allowExport(contactId, { historyId } | { imageId })`** → `{ id }`, for
  the sender's own non-expiring 1:1 image. It queues core's `encodeExport({
  id })` as a sealed non-expiring text that is not kept, then sets `i.o = 1`
  on the sent entry so the sheet can show it. The permission needs no flag
  on the sender's side: the mark only records that the frame was sent.
  Calling it again sends the frame again. There is no revoke.
- **`exportImage(contactId, { historyId } | { imageId })`** → `{ mime,
  bytes }` when the image is non-expiring, 1:1, not past its end, and
  either sent by this profile or allowed. The bytes come from the entry's
  cell, or from the shown record when the image has no cell.
  `exportVaultImage(vaultId)` → `{ mime, bytes }` for a Vault file with
  `o`. Neither queues a message or writes anything: nothing records or
  reports that an export happened.
- **Refusals** are `VaultError`: `NOT_AVAILABLE` for an unknown, group or
  unkept image and one past its keep time; `EXPIRING` for an expiring one
  (the code `keepInVault` uses); `NOT_EXPORTABLE` when only the permission
  is missing, and from `allowExport` for an image this profile did not send.
- **The Vault.** `keepInVault` writes `exportable: true` for a sent image or
  a received one with `i.o`. The Vault records no origin, so a copy kept
  before the sender allowed export stays Vault-only; the user keeps the
  image again from the conversation. `sealVaultImageFor` refuses a file
  without the permission (`NOT_EXPORTABLE`): a device card is a key the
  receiver chose, so sealing to one is export. `sealVaultImage`, the
  same-profile sealed file, needs no permission and is unreachable in the
  renderer.
- **The first announce wins.** If a second announce of an id, after a
  completed receive, replaced the shown record's place, a contact could
  announce an expiring image again without a lifetime. So `#keepAnnounced`
  does nothing for an id it has a shown record or a kept entry for, except
  that with only a kept entry it makes the shown record from the entry
  (`placeOfKept`), not from the new message. In particular it records no
  kept entry from a second announce: an image first shown with keep time
  off, as expiring, cannot gain a non-expiring entry when the user later
  turns keeping on and the contact announces it again. `exportImage` takes
  bytes from a shown record only when that record's own place is
  non-expiring. An announce of an id this profile sent to that contact is
  ignored, and `#noteShownBytes` does not replace a sent image's bytes. The
  `imageAnnounced` event still carries the second message's `expiring`; the
  engine's refusals do not depend on it. The limit: with keep time off the
  engine knows an image only while its shown record lasts (the session,
  `MAX_SHOWN_IMAGES`, Delete, Clear Messages); after that a new announce of
  the id is a new image with the new message's lifetime, and the sender has
  to deliver its bytes again.
- **No key ring.** Without a ring an image with a lifetime is not kept
  (`#keptBody` answers `null`) and `#sealPlaintext` refuses an expiring
  place instead of sealing it as non-expiring: kept without `s`, it would
  read as non-expiring. A ring always exists in normal use of a slot profile
  (`openRing` makes one). `i.s === undefined` therefore means non-expiring;
  an entry a ring-less profile kept in an old version also has no `s` and
  reads as non-expiring.
- **Lines.** `history()` image lines gain `image.exportable` (`i.o ===
  1`) and `image.own` (`d === 'out'`).
- **Asking.** The receiver may ask the sender to allow export.
  `askExport(contactId, { historyId } | { imageId })` → `{ id }` is for a
  received, non-expiring, 1:1 image that is not exportable yet: it queues
  core's `encodeExportRequest({ id })` as a sealed non-expiring text that is
  not kept. Refusals as above, and `NOT_AVAILABLE` for an own or already
  exportable image; a second ask for the same image in one session is
  `ALREADY_ASKED`. The asked ids are an in-memory set, cleared at `stop`;
  nothing is stored, so after a lock and an unlock the user can ask again.
- **Receiving a request.** Both `receive` functions pass kind `request`
  to `onExportRequest(contactId, { id })`. It counts only for an image
  this profile sent to that contact (an entry with `d === 'out'`, or a
  shown record with `out`), not a group entry, non-expiring and not past
  its end. Then the engine emits `imageExportAsked { contactId, id }`, at
  most once per image per session, also when export is already allowed,
  so the sender can send the permission again. Anything else is dropped
  with no warning and no event, for the reason the permission frame is.
- **The app answers nothing itself.** No frame is sent on a request: no
  decline, no receipt, no automatic repeat of a permission already given. A
  decline or a receipt would tell the asker what the sender's app holds and
  when it was read, which is activity reporting. An automatic answer would
  also depend on what this session holds. The sender's only answers are
  Allow export or nothing, so the asker cannot tell "ignored" from "not
  held", "older version" or "not seen". The ask itself is a confirmed action
  of the user and is the equivalent of a typed message.

### Devices in the Vault

Core's side is `REFINEMENTS.md` §23 and §30. The Vault record has `devices:
[{ name, card, at }]`, at most `VAULT_DEVICES` (4), names
`^[a-z0-9][a-z0-9-]{0,31}$`, the card kept as its `PHD1:` text; the record
stays `VAULT_RECORD_BYTES` with 4 devices and 32 files. `session.vault` has
`devices()`, `addDevice({ name, card, at, replace })` (`DEVICE_EXISTS`
without `replace`, `DEVICES_FULL`, `BAD_DEVICE_NAME`) and
`removeDevice(name)`. The engine parses cards (core's `parseDeviceCard`):
`describeDeviceCard(text)` → `{ fingerprint, label, purpose }` without
storing, `vaultDevices()`, `addVaultDevice(name, card, { replace })` → `{
fingerprint }` (a name that exists, without `replace`, throws
`DEVICE_EXISTS` carrying `fingerprint` and `previous` and saves nothing),
`removeVaultDevice(name)` and `sealVaultImageFor(vaultId, name)` → a
`slotKind` 2 `PHV1`. Only Vault files can be sealed for a device, and the
Vault holds only non-expiring files, so no engine path seals a conversation
image or an expiring file for a device. A Vault file needs the export
permission to be sealed for a device ("The export rule"). Host channels
`vault:devices`, `vault:device-check`, `vault:device-add` (a name that
exists answers `{ exists: true, fingerprint, previous }`),
`vault:device-remove`, `vault:seal-for`; a card's label and command tokens
pass through `safeLine` before they leave the host. Renderer (built, but not
reachable yet: "The File Vault dialog"): the Vault dialog's Devices lists
each device by name, fingerprint in groups of four and command; Add device
takes a name and the card (the card field is the scan target while it is
open, so a scanned code fills it), then shows the fingerprint and the
command and says that a file sealed for a device does not expire there and
is not covered by the duress PIN, before anything is stored; replacing shows
both fingerprints and waits; a Vault file's Seal for a device asks which
device, shows its fingerprint and command again and saves the `.phv` through
the sealed save path. The scan cap is 2,600 characters on both sides
(`scan.js` `MAX_SCAN_LENGTH`, `ScanActivity.MAX_TEXT_LENGTH`), core's
`MAX_DEVICE_CARD_CHARS`.

### Sealed files

`sealImage(contactId, historyId)` seals a kept 1:1 image line,
`sealShownImage(contactId, imageId)` an image of this session: the kept
entry when there is one, otherwise the plaintext the engine noted when the
image was shown (`imageData`) or sent. Both open the image (the cell under
the unmasked key, or the noted bytes) and seal it again with core's
`sealVaultFile` under a fresh file key: an expiring image carries its
message's class, slot and expiry (the entry's `c`, `s`, `e`, or `placeOf`
the announce's lifetime), so the sealed file dies with the same ring key; a
non-expiring one has class `null` and no deadline. `openSealedFile(bytes)` →
`{ mime, bytes, expiresAt }` (ms, or `null`); a `VaultError` code otherwise
(`EXPIRED`, `WRONG_VAULT` for a file sealed under another history key,
`CORRUPT`, `NEWER_VERSION`, `TOO_LARGE`). An unknown id, a text entry, a
group entry or another contact's image is `NOT_AVAILABLE`.
- **Shown images are held in memory.** The engine keeps, for at most
  `MAX_SHOWN_IMAGES` (32, the renderer's cache size) images of this session,
  the announce's place and a copy of the plaintext it emitted or sent, so an
  image that is not kept (keep time off) can still be sealed while it is on
  screen. The copies are zeroed when pushed out, replaced and at `stop` (a
  lock), and when the image stops being the user's to see: `deleteImage`, a
  deleted or forgotten history entry (`deleteMessage`, `clearHistory`,
  `clearAllHistory`, a removed contact, a key change, retention), the expiry
  pass once the image's own deadline has passed, and `resetExpiringKeys` for
  expiring ones. They are never written.
- **A chunked file opens too:** when byte 5 of the file is
  `VAULT_BODY_KIND.chunked`, the size cap is core's
  `VAULT_CHUNKED_MEMORY_MAX_BYTES` (64 MiB, opened in memory) instead of
  `VAULT_FILE_MAX_BYTES`; core does the rest.

### Store

The store holds Phoenician Vault's files, over `session.container`
("Session", "Container"). Every method refuses with `VaultError`
`NOT_AVAILABLE` when the profile has no container, except `storeFiles` and
`quarantined`, which give `[]`. A container refusal comes out as a
`VaultError` with the same code (`NO_SUCH_FILE` becomes `NOT_AVAILABLE`), so
a front end sees one error class.

- `storeFiles()` → `[{ id, mime, bytes, title, at }]`; `addToStore({ mime,
  title, size, read })` → id; `storeFile(id, { from, to })` → the plaintext
  range; `storeFileSize(id)` → the plaintext size (`bytes` in the list is
  the sealed body's, which is padded, so a front end reading in ranges needs
  this one; it opens chunk 0 only); `removeFromStore(id)`.
- **Types.** `mime` is one of core's `VAULT_MIME_TYPES` (JPEG, PNG, PDF),
  and the first bytes must be that type's signature (the JPEG and PNG
  signatures, `%PDF-`); otherwise `BAD_TYPE` before anything is written. The
  engine does not parse the file further: the PDF viewer is what meets a
  hostile PDF. A file from disk is the user's own and non-expiring; its only
  limit is free space.
- **Titles.** `storeTitle(title)`: `safeLine`, runs of white space to one
  space, trimmed, cut to `STORE_TITLE_MAX` (80) code points, so a title is
  stored as one line with no control or bidi character; a non-string is
  `BAD_TITLE`. The renderer still shows it through `safeText`.
- **Save sealed.** `sealStoreFile(id)` → an async iterable of `Uint8Array`:
  first a header with a vault slot (`chunkedVaultHeader` under the history
  key and the file's own key and id from the index), then the stored body in
  pieces of at most `VAULT_CHUNK_BYTES`, read from the container
  (`container.body`) without sealing again. Joined, the pieces are a `PHV1`
  file that `openSealedFile` opens only under this profile's history key
  (`WRONG_VAULT` otherwise).
- **The card.** `storeCard()` → `{ text, fingerprint }`: a device card
  (`encodeDeviceCard`) over `sealIdentityOffer` of the seal identity in the
  container record, with label `STORE_CARD_LABEL` (`PHOENICIAN_VAULT`) and
  pattern `STORE_CARD_PURPOSE` (three tokens, the last the label), and its
  `deviceFingerprint`. The identity lives in the record in the slot; showing
  the card must write nothing. The pattern names no real command: it only
  has to hold the label token once, as every card does, and the opener
  passes the same tokens as its argv.
- **Version 1 store identities.** A record made before seal v2 holds a P-256
  identity. `storeCard` refuses it with `OLDER_IDENTITY`, so no card is
  issued for it, and none is ever issued from `priorIdentity`. The user
  upgrades explicitly (`upgradeStoreIdentity`, host
  `store:upgrade-identity`): core's `upgradeIdentity` mints a v2 identity
  and keeps the v1 one as `priorIdentity`; the record is written on both
  outcomes (a v2 record is written unchanged), so the call costs the same
  either way. Taken files open with `openingIdentities()` (the identity,
  then the prior one), so files sealed to the old card still open. Never
  upgrade one at unlock. `addVaultDevice` refuses a v1 device card with
  `OLDER_VERSION` and core's text, which names the action.
- **The quarantine.** `takeSealedFile({ size, read })` → `{ quarantineId }`
  takes a `PHV1` file into `index.quarantine`, never into `files`. In order,
  before any write: `QUARANTINE_FULL` once `STORE_QUARANTINE_MAX` (32) files
  wait (they are counted against the size, since their bodies are in the
  container); `EXPIRING` when the header's class, slot or expiry bytes (6 to
  18) are not all zero (checked on the raw bytes before any key work, for
  either slot kind); then the key slot opens: a recipient slot under the
  record's seal identity (`WRONG_RECIPIENT` for a file sealed to another
  card), a vault slot under this profile's history key (`WRONG_VAULT`). A
  chunked body is copied as it is (`container.addSealed`): each sealed chunk
  is opened with `createChunkOpener` before its bytes are kept, the padding
  after the data must be zero, and any failure frees the blocks already
  written (`CORRUPT`, `BAD_FILE`). A media body (an image a phone sealed
  with `sealVaultFileFor`, at most `VAULT_DEVICE_FILE_MAX_BYTES`) is opened
  in memory and sealed again as a chunked body under a fresh key. The file's
  own id becomes its store id; an id already held is `EXISTS`. A quarantined
  file has no title. `quarantined()` → `[{ id, mime, bytes, at }]`;
  `acceptQuarantined(id)` moves the entry into `files` in one index write;
  `discardQuarantined(id)` drops it, and the commit overwrites its blocks
  with random bytes. A file a paired device sent as a source waits here too
  ("Mirror", "A source"): it arrives as a streamed transfer and is admitted
  into `quarantine`, with `at` 0 (no arrival time is kept) and with the
  cleaned title of its `add`, which Accept carries into `files`. Its `h` is
  the body's hash, so an accepted one is named in the next exchange like any
  file. Accept and Discard send nothing to any device. A card brings files
  only: nothing taken through it can remove a file. A profile's own sealed
  file goes through the quarantine too, so everything that comes from
  outside the store waits for the user's accept the same way.

### Streamed transfers

The code is `src/engine/transfer.js`. A stored file's sealed body crosses to
a contact over a lane whose driver has `fileStream` ("Driver contract", "The
connection"), and arrives into container blocks, never a path outside the
container. No mirror frame is involved: what may arrive is the caller's
rule.

- `startEngine({ acceptTransfer })`: `accept({ ref, contactId, id, size })`
  → `{ h, key, title? } | null`. `id` is the offer's 32 bytes, `size` the
  offer's size, `h` the SHA-256 the body must have (64 lowercase hex) and
  `key` the file key the body is sealed under: the store keeps every file
  with its key, and the mirror's `add` frame carries it, so the rule hands
  it over with the hash. With no rule, or a rule that returns `null`,
  throws, or gives a malformed `h` or no key, every streamed offer is
  cancelled and nothing is written. The rule is called as `accept(offer,
  contact)`; with no `acceptTransfer` the engine's own rule is the mirror's
  ("Mirror"). It can also answer `{ h, key, title?, mime?, into? }` (with
  `mime`, admission also refuses a chunk 0 of another type or size; `into`
  is the list the admitted file joins, `'files'` when absent, `'quarantine'`
  for a source's send); `'silent'` (no file control, nothing written, later
  pieces of that offer ignored; the offer stays pending in the driver); `{
  h, memory: true }` (the bytes, at most `MIRROR_LIST_MAX_BYTES`, are taken
  into memory, checked against `h` and handed to `onBytes({ ref, contactId,
  id, bytes })`; no block is written); and a promise of any of these. A
  promise does not hold the engine's queue: the offer waits undecided, and
  the answer is applied through `later` (the engine's queue) when it
  settles, unless the offer was cancelled or its peer went away meanwhile.
- **Ids.** The offer id of a store file is `fileId(16) | zero(16)`
  (`streamIdOf`); `storeIdOfStream` gives the store id back, or `null` for
  another length or a second half that is not zero. Any 32-byte id is put to
  the rule (a list object's is `list.id(16) | 0x01
  | zero(15)`); one of another length is cancelled first, and a store
  answer for an id that is not a store id is a cancel.
- **For the mirror:** `sendBytes(contactId, { id, bytes })` offers bytes
  from memory under a 32-byte id; `cancelAll(contactId)` cancels every
  transfer with that contact in both directions (the sending side's
  `fileControl(ref, file, 'cancel')`), keeps the saved offset of an incoming
  one and forgets silent and undecided offers without a file control;
  `onMove({ contactId, stream, direction, state })` reports every piece
  (`'chunk'`, a read on the sending side) and every end (`'sent'`,
  `'cancelled'`, `'cut'`, `'stored'`, `'failed'`, `'full'`, `'refused'`),
  with `stream` the offer id in hex. Memory transfers emit no
  `storeTransfer` and are not in `storeTransfers()`. A driver may reuse a
  sending file number once a transfer ended, before the engine has handled
  that end: an offer that comes back with a number still held moves the old
  record aside, the next `fileDone` or `fileCancel` for that number settles
  the old one, and the one after it the new one. A `{ memory: true }` answer
  over `MIRROR_LIST_MAX_BYTES` is left unanswered as `'silent'`. An offer of
  another id length or a size outside 1 to `maxFileBytes` is still put to
  the rule: a `'silent'` answer leaves it unanswered, anything else cancels
  it. An undecided offer that is cancelled or whose peer goes away reports
  `'cut'` to `onMove`, so the mirror forgets a held offer.
- **Sending.** `sendStoreFile(contactId, id)` → `{ id }` offers the stored
  body (`n` bytes) with `fileSendStream`, whose `read(position, length)`
  reads `container.body`: nothing is sealed again and nothing is held in
  memory beyond one piece. The contact must be reachable on a lane with
  `fileStream` and `maxFileBytes` ≥ `n`; otherwise `NOT_AVAILABLE`. Nothing
  resumes by itself on `reachable`: a cut transfer continues when the sender
  sends again.
- **Receiving.** An offer with an `id` goes to the transfers, one without to
  the image session, so image transfers don't pass here. In order, before
  anything is written: no container, a bad id, an id already arriving, a
  size under 1 or over the lane's `maxFileBytes`, then the rule; then
  `container.beginTransfer({ id, h, n, from })` refuses an id already in
  `files` or `quarantine` (`EXISTS`), one whose stored transfer has another
  `h`, `n` or sender (`MISMATCH`) and a body that does not fit with its
  index (`CONTAINER_FULL`). Each is a `cancel`. A new transfer takes all
  `ceil(n / 65,504)` blocks at random and commits `transfers: [{ id, h, n,
  from, blocks, got: 0 }]` (no time; `from` is the contact id) before it
  resumes at `got`.
- **Blocks and the saved offset.** Arriving bytes fill one block's
  payload in memory; a full block (or the last, shorter one) is sealed
  into its place (`container.writeTransfer`). `got` counts the bytes in
  written blocks, so it is a whole number of payloads until the end. It
  is saved in the index every `TRANSFER_SAVE_BYTES` (16 MiB), when the
  peer goes unreachable, when the sender cancels and when the engine
  stops (lock), so a later offer of the same id resumes at the saved
  `got` and the bytes before it are not sent again. A chunk at another
  position than expected cancels the transfer and keeps the offset.
- **Admission.** At `fileDone` with every byte written,
  `container.finishTransfer(id, { key, title, mime, into })` reads the
  body back, checks its SHA-256 against `h` and opens every chunk under
  the key (`createChunkOpener`, the padding after the data zero, as
  `addSealed`), then moves the entry into the rule's list (`files`, or
  `quarantine` for a source's send) with the type from chunk 0 and `at`
  0 in one index write. An `into` that is not one of the two lists is
  refused as `BAD_FILE`. Any failure drops the entry and
  the commit overwrites its blocks with random bytes, so a changed chunk
  is never admitted and its space is free again.
- Event `storeTransfer { contactId, id, direction, state }`: `'in'` with
  `'stored'`, `'failed'` or `'cut'`; `'out'` with `'sent'` (the driver's
  `fileDone` on the sending side, which a source's send reads as accepted),
  `'cancelled'` or `'cut'`. `storeTransfers()` lists the transfers held in
  memory.
- The container file and its cursor keep their sizes throughout: a
  transfer only writes blocks inside the file and the index. The slot
  is rewritten at each index commit, at the same size but for its `seq`
  counter's digits.

### Mirror

The code is `src/engine/mirror.js`. The store of a vault is mirrored with
the owner's other vaults only inside a window that a press ("Sync") on both
devices opens. Nothing is sent, answered or resumed on `reachable` alone,
and nothing may be at unlock.

- **Own devices.** `markOwnDevice(contactId, shownDigits)` takes the digits
  of `safetyNumber` and sets the contact fields `ownDevice: true` and
  `verified: true`; it sends nothing. Refusals carry a `code`:
  `KEY_CHANGE_PENDING`, `OWN_DEVICES_FULL` (`OWN_DEVICES_MAX` = 4),
  `WRONG_DIGITS` (also before the handshake is complete) and `INTRODUCED`: a
  contact that came through a group (one with `introducedBy`) is not marked,
  because its name came from a roster a peer sent; an own device is added by
  its own link. That refusal comes before every other answer, so a contact
  with `introducedBy` that an old version marked is refused too. It keeps
  its mark, so it stays in `ownDevices()` and can be unmarked, but it does
  not count: `#isOwnDevice` is false for it, so no frame from it is read,
  nothing is sent or answered to it and a press or send is refused with
  `NOT_OWN_DEVICE`. `unmarkOwnDevice(contactId)` and `ownDevices()` return
  `[{ contactId, name, keyChangePending }]`. An unmark cuts an open send to
  the device (`SEND_CUT`), drops the files from it that wait in "From my
  devices", and ends the mirror with it; the contact stays. The host channel
  is `vault:unmark-own` (`{ contactId }` → `{ devices }`, `unmarkOwnDevice`
  in the preload and the Android bridge), and the renderer's "My other
  devices" has an Unpair button per device behind a confirm. A contact view
  carries `ownDevice` (the mark, not whether the device counts), and the
  contact row and chat header show a "My device" tag for it. A device counts
  only while it is `verified`, has no `introducedBy`, its handshake is
  complete and no key change waits: until then every mirror frame from it is
  dropped, its offers are left unanswered, and a press is refused
  (`KEY_CHANGE_PENDING` while a key change waits, `NOT_OWN_DEVICE`
  otherwise). Accepting a key change of an own device (`acceptKeyChange`)
  unpairs it, through the same path as
  `unmarkOwnDevice`: the new key may belong to whoever holds a lost or taken
  device, and a contact's digits answer "is this the same person", not "is
  this still my device", so the owner pairs it again with `markOwnDevice`
  and the new digits. A device paired before v6 loses its mark when its
  contact gets the new identity, for the same reason. `rotateKey` on an own
  device clears it, so after rotating, the owner marks the device again with
  `markOwnDevice` and the new digits before it syncs. The field adds a few
  bytes to at most four records, so the fixed-size contacts record keeps its
  size. A second field, `ownKind` (`'vault'` or `'messenger'`), is absent
  until the device's first `answer` names it ("Sending from the phone"); an
  unmark and an accepted key change remove it. No call returns it yet. It is
  on the same four records at most (`test/engine/contacts.test.mjs` holds
  the record size with 64 large contacts).
- **Frames.** Core's `mr1` frames (`hello`, `manifest`, `add`, and the
  `answer` of a source's send) go as sealed non-expiring messages on the
  text path (`NO_LIFETIME`, split and joined as any text), are control
  frames (never kept) and are queued with the outbox option `once`: an entry
  with it gets no receipt wait, so `#requeueUnconfirmed` never sends it
  again, and it is removed from the outbox when the device goes unreachable
  and when the window ends. `send` refuses a typed text that is a mirror
  frame. A received mirror frame is handled only from an own device, not
  replayed: by the mirror on a profile with a container, and on a profile
  without one as "Files from my devices" says (a source's `hello` and `add`,
  and the `answer` of its own open send; every other frame is dropped
  there). A frame sent with a lifetime counts as malformed. Nothing of it is
  shown. A frame dropped outside a window writes nothing to the container;
  the contacts store's replay bookkeeping for a received message still runs,
  as for any message.
- **The press.** `startExchange(contactId)` refuses with `NO_CONTAINER`,
  `NOT_OWN_DEVICE`, `KEY_CHANGE_PENDING`, `EXCHANGE_OPEN` (one window at a
  time) or `DEVICE_UNREACHABLE` (also a lane without `fileStream`), sending
  nothing; otherwise it opens the window and sends `hello` (`v` 1, role
  `'vault'`). On the first `hello` or `manifest` from that device inside the
  window, this side sends its `manifest` once and then its list object as a
  memory transfer; a press on one side alone therefore shows the other only
  one `hello`. `exchange()` is `null` before the first press of a session,
  then `{ contactId, state }` with `state` `'waiting'` or `'running'`, and
  `{ contactId, state: 'ended', ended }` after it, kept in memory until the
  next press or lock. `ended`: `'done'`, `'full'`, `'no-answer'` (nothing
  heard for `MIRROR_WINDOW_MS` = 120,000), `'stalled'` (heard, then nothing
  moved for `MIRROR_WINDOW_MS`: no frame and no piece in either direction),
  `'cut'` (unreachable, unmark, contact removed, key change), `'version'` (a
  `hello` whose `v` is not 1; nothing more is sent). The bound restarts at
  every movement, so a transfer that keeps moving runs however long it
  takes. At the end this side cancels its own transfers with the device,
  forgets a held offer and drops its queued frames. When a `manifest` or an
  `add` is not taken by the driver at once, the window ends as `'cut'` with
  its frames dropped, so no half-open exchange is left. No timer starts an
  exchange; a change after the lists were sent waits for the next press on
  both.
- **Lists.** The list holds the live files `{ id, h }` and `removed`, sealed
  by core (`sealManifestList`) and sent only from memory; it is never
  written to a block or a path. A peer's list offer is taken only when the
  window's `manifest` names its id and size; with equal digests it is
  cancelled. Applying a peer's list, in one index write: its removed ids are
  appended to `removed` (at most `MIRROR_REMOVED_MAX`, the oldest dropped
  first), files and `transfers` entries with those ids go, and a `transfers`
  entry from that device whose id its live part does not name with the same
  `h` goes. Then each id in the peer's live part that this side does not
  hold, has not removed and does not hold under another hash is awaited, and
  each id of this side's own sent list that the peer's list names in neither
  part is sent: an `add`, then the body, one file at a time. An `add` is
  taken only for an awaited id with the same `h`, and its offer only with
  the same `n`. A title from an `add` (a vault's or a source's) is cleaned
  with `storeTitle` (`safeLine`, at most 80 characters) before it is stored.
  An `add` that arrives before the list is applied is kept until then (at
  most `MIRROR_EARLY_ADDS_MAX`). An id in `removed` is never taken from a
  list, an `add` or a source. A local remove appends its id to `removed` in
  the same write while at least one own device is paired; unpairing the last
  one empties it.
- **Offers.** Outside a window, from a device that has not opened as a
  source, every offer is `'silent'`. Inside one, an offer that arrives
  before its `add` (or before the `manifest` that names a list) is held, one
  per device, until it can be decided or for `MIRROR_WINDOW_MS`, then left
  unanswered; a second is decided at once. A held offer that its sender
  cancels, or whose device goes away, is forgotten. An oversize offer or one
  with an id of another length from an own device outside a window is left
  unanswered too, not cancelled. Admission checks the hash, every chunk and
  that chunk 0 gives the `add`'s type and a size whose `chunkedBodyBytes` is
  `n`; the file enters with `at` 0. A body that does not fit is cancelled
  before any write (`'full'`, nothing evicted) and is named again by the
  next exchange. A transfer cut by a disconnect keeps its `transfers` entry
  and resumes from it only inside a later window whose lists name the same
  id and hash.
- **A source.** A device that sends `hello` with the role `'source'` (on
  this connection) has a source's rights only: its next `add` is judged at
  once (well formed, sent without a lifetime, `v` 1, id neither stored,
  waiting, arriving nor removed, it fits, a place is left in the quarantine,
  no other send from it arriving) and its offer is resumed (taken) or
  cancelled (declined), with no window and no press here. An unlocked vault
  still takes the bytes by itself, but the admitted file lands in
  `index.quarantine`, not in `files`: it joins the files only at the owner's
  Accept on this vault ("The quarantine"). Files that cross in a two-sided
  exchange are admitted into `files` directly: both owners pressed for
  those. A place is left while the waiting files, plus the sends of other
  devices that were judged to fit and have not ended, are fewer than
  `STORE_QUARANTINE_MAX` (32). A full quarantine is one more reason for the
  same cancel as a file that does not fit: no reason is carried.
  `takeSealedFile` does not count arriving sends, so a file opened from disk
  while a send arrives can put the list one over the cap; nothing depends on
  the cap being exact. The vault sends a source one text: the `answer` frame
  `{ k: 'answer', id, code: 'ok', kind: 'vault' }` (core `REFINEMENTS.md`
  §33), queued `once` like every mirror frame, for an `add` that is well
  formed, sent without a lifetime, after a source `hello` of `v` 1, while no
  other send from that device is arriving. Those four conditions are all it
  depends on: whether the id is stored, waiting or removed, whether the file
  fits and whether the quarantine has a place decide only resume or cancel,
  so the answer does not vary with what the store holds, and neither varies
  with an earlier Accept or Discard: the frames and file controls a source
  receives for a send that fits are the same with files waiting, after an
  Accept and after a Discard, and a full quarantine draws the same answer
  and cancel as a full store (`test/engine/mirror.test.mjs`,
  `test/engine/vault-send.test.mjs`). An `add` that fails one of the four
  gets no answer. The answer is queued with `orDrop`, as a Messenger's is
  ("Files from my devices"): one the network did not take at once is removed
  from the outbox and the `add` is forgotten, so no answer is sent late,
  which would tell the device of a later moment this vault was unlocked, and
  a body offered for it is cancelled when its window passes. When the source
  goes unreachable its `transfers` entries are discarded with their blocks;
  a body whose hash fails is dropped and nothing more is sent. An `add` with
  no source `hello` before it is not a source's send: it is the
  outside-window case and gets no answer. A device that opened as a source
  is answered only as a source until it goes unreachable: its vault frames
  are dropped meanwhile. Known gap: a source's interrupted `transfers` entry
  is discarded when the source goes unreachable, but a lock in mid-send
  keeps it (no write is added to the lock path); it stays, counted against
  free space, until the device is unmarked or removed.
- **Sending from the phone** (`src/engine/mirrorSource.js`).
  `sendVaultFileToDevice(vaultId, contactId)` sends one Vault image to a
  paired device of either kind.
  - **Order.** Local checks, then the frames, then the answer, then the
    body. The call reads the image, seals it with `createChunkSealer`
    under a fresh file id and key (no slot), and queues `hello` with the
    role `'source'` and the `add` with `once` (never requeued). The
    `add` carries `o: 1` and `n` is `chunkedBodyBytes({ mime, size })`
    for every receiver (one meaning for `n`). Nothing of the body is
    offered until the device's `answer` arrives.
  - **The answer.** `#receiveMirrorFrame` reads an `answer` on every
    profile, with or without a container, and never hands one to the
    mirror. It is honoured only from the device the open send goes to,
    for that send's id, once, and only when it came without a lifetime
    and is not a replay; any other is dropped with no state change. The
    answer's `kind` is stored on the contact as `ownKind` whatever its
    code. `ok` sends the body; `type`, `size` and `unsupported` reject
    with `WRONG_TYPE`, `TOO_LARGE` and `CANNOT_RECEIVE` and send
    nothing more.
  - **The body by kind.** To a `vault` it is the sealed chunked body as a
    stream (`sendBytes`). To a `messenger` the sealed body is zeroed unsent
    and the image goes on the lane's image path with no lifetime, no
    conversation entry and no kept copy, under the media id
    `deviceFileMediaId(add.id)` ("The id marks a device file" under "Files
    from my devices"): `prepare(bytes, { id })`, `hold` and the announce on
    a `media: 'file'` lane, `imageFrames(bytes, maxBytes, { id })` and its
    pieces on a `'pieces'` lane, every frame queued `once`. The
    `imageProgress` events of that id are taken by the send and not emitted.
  - **Outcome.** `'accepted'`: `ok` arrived and the lane reported the
    whole body sent (the stream's `'sent'`; on a `'file'` lane the
    driver's `fileDone` for the fetched blob, which c-toxcore raises on
    the sending side only after the friend acknowledged the last data
    packet, `do_all_filetransfers` in its `Messenger.c`; on a `'pieces'`
    lane the last piece handed to the network, which is not proof that
    every piece arrived). `'declined'`: a vault cancelled the offered stream;
    no reason is carried. It says sent, not kept.
  - **Refusals before any frame**, in this order: `NOT_OWN_DEVICE`,
    `KEY_CHANGE_PENDING`, `NOT_EXPORTABLE` ("The export rule"),
    `NO_CARRIER` (the lane has neither `fileStream` nor an image path;
    or the remembered kind needs the one the lane lacks), `TOO_LARGE`
    (the file is over `lane.imageMaxBytes` and the lane has no
    `fileStream` or the remembered kind is `'messenger'`),
    `DEVICE_UNREACHABLE`; and `SEND_OPEN` (one send at a time). With no
    kind remembered a device on a lane with `fileStream` is never
    refused for size: its answer decides.
  - **Refusals after the frames.** `NO_CARRIER` and `TOO_LARGE` again
    when the answered kind needs a path the lane lacks or the file is
    over the image limit; `NO_ANSWER` (no answer, or nothing moved, for
    `MIRROR_WINDOW_MS`); `SEND_CUT` (a disconnect, engine stop, a
    rotate, an unmark or a remove of that device); `KEY_CHANGE_PENDING`
    (a key change arrived from it). A local cut is reported with its own
    reason before the mirror's cut cancels the stream, so it never reads
    as `'declined'`. Every ending but `'accepted'` and `'declined'`
    drops the frames still queued `once` for that device; every ending
    releases the held blob and cancels its outgoing file
    (`media.unhold(contactId, id)`), so a late fetch is refused and
    nothing resumes: the owner presses again.
  - The call never waits inside the engine's work queue. A profile with
    no container is a source: it opens no window, keeps no mirror state
    and takes of the mirror's frames only the `answer` of its open send
    and another source's `hello` and `add` ("Files from my devices").
  - **Host and renderer.** The host answers the three channels
    `vault:own-devices`, `vault:mark-own` (`{ devices }` or `{ code }`,
    `MARK_OWN_CODES`) and `vault:send-own` (`{ outcome }`, a value above or
    a code in `SEND_OWN_CODES`) under the `'images'` capability. The
    renderer's Vault has "My other devices" (the digits are shown and
    confirmed before `markOwnDevice` is called, with the sentence that
    paired devices see when each other is online and may see each other's IP
    address). On a Vault file with the export permission it lists every
    paired device from `sendChoices(vaultId)`: a device it can go to has
    "Send to <device name>" (`data-action` `vault-send-own`), and one it
    cannot go to for a reason known here shows that reason as text in place
    of Send (`data-blocked` with the code); nothing is shown for a file
    without the permission. `sendChoices` → `[{ contactId, name,
    keyChangePending, kind, blocked }]` is built from local facts only and
    sends nothing: `kind` is the remembered `ownKind` or `null`, and
    `blocked` is `'NO_CARRIER'` or `'TOO_LARGE'` by the same rule the send
    applies before any frame (above; one function, `#sendBlocked`, serves
    both), else `null`. So a device with no kind remembered on a lane with
    `fileStream` is never blocked, and the sheet never refuses what the send
    would try. A key change waiting is not a block: the send names it.
    `ownDevices()` and `vault:own-devices` serve the pairing screen. A press
    shows a confirm (`vault-send-confirm`) with three statements before
    anything is called: a copy goes to that device and the copy here stays;
    the copy there does not expire and this profile's duress PIN does not
    cover it (the device warning's words); it waits there until accepted,
    and, unless the device is known to be a vault (whose quarantine outlives
    a lock), that the brand's app drops waiting files when it locks (the
    name is `BRAND.productName`, since the renderer is every brand's).
    Cancel calls nothing. The result sheet's button carries the outcome in
    `data-outcome`, `DRIVER_OFF` when the contact's network is switched off
    (nothing is called and no confirm is shown then). The device's name
    comes through the host's `safeLine` and is set as text. A source's retry
    is not built.
- **Files from my devices** (`src/engine/deviceFiles.js`). A profile with a
  Vault (`session.vault`) and no container receives a source's send into a
  waiting list that lives in memory only. Nothing enters the Vault without a
  press on this device.
  - **The answer.** `#receiveMirrorFrame` hands every frame that is not an
    `answer` to `createDeviceFiles` when the profile has no container. A
    source `hello` of `v` 1 sent without a lifetime makes the device a
    source until it goes unreachable or is cut. Its `add`, sent without a
    lifetime while no arrival from that device is open, is answered once
    with `{ k: 'answer', id, code, kind: 'messenger' }`: `unsupported` when
    the profile has no Vault or the device's lane has no image path, `type`
    when `mime` is not JPEG or PNG, `size` when `n` is over
    `chunkedBodyBytes({ mime, size: lane.imageMaxBytes })`, else `ok`. The
    code is judged from the `add` and the lane alone: the list being empty
    or full, the Vault being full, and an earlier Accept or Discard change
    nothing a source receives, so an answer reports nothing the owner did.
    An `add` in any other case (no source `hello`, a lifetime, an arrival
    open, a device that does not count) gets no answer. `add.title`, `add.h`
    and `add.key` are not read.
  - **One arrival per device.** `ok` opens the arrival; it closes
    when the body ends, when the device goes unreachable or is cut, or
    when nothing has moved for `MIRROR_WINDOW_MS`: the window starts
    at the answer and starts again at the announce and at every piece
    (`'pieces'` lane) or chunk (`'file'` lane) of the diverted body,
    as the source's does, because a 64 KB body on a store-and-forward
    lane can take longer than one window. Until it closes a second
    `add` from that device gets no answer. That bounds what an answer
    tells (this device is unlocked now) to once per arrival. A refusal
    opens no arrival.
  - **The id marks a device file.** `deviceFileMediaId(addId)` is the last 8
    bytes of the `add`'s id followed by the 8 bytes `ownfile1`, as
    base64url: a media id of the usual shape (core accepts only 16 bytes)
    that `isDeviceFileMediaId` tells from a chat image's, whose 16 bytes are
    random (one in 2^64 ends in the mark). The mark is the engine's on both
    sides and needs no core change. Without it the receiver could tell a
    device file only while its arrival was open, and a body whose announce
    came after the arrival closed (a lock and an unlock, the window, a relay
    that delivered late) would become a non-expiring chat image, written to
    history and a kept cell before any Accept.
  - **The body is diverted.** `createMediaSession` and `createImageInbox`
    take `divert(contactId, id, { expiring })`, to which the engine adds the
    lane's id. For an id without the mark it returns `null`: an ordinary
    chat image. For an announce sent without a lifetime whose id is the open
    arrival's the engine returns a sink once, and that instance then emits
    no `imageAnnounced`, `imageProgress`, `imageData` or `imageFailed` for
    the id, calls no keep hook, tells `sink.progress` of every piece or
    chunk, and hands the finished `{ mime, bytes }` to `sink.done` or the
    reason to `sink.failed`. For every other announce under a marked id (no
    arrival open, another id than the arrival's, a second announce, a
    lifetime), from any contact, it returns `{ ignored: true }` and the
    instance drops the announce before it holds anything: no event, no keep
    hook, no fetch, and the pieces or file that follow belong to nothing. So
    a device file reaches no conversation, no history entry and no kept
    cell, with or without an arrival, and a chat image (an id without the
    mark) never reaches the list. On a `media: 'file'` lane the engine sends
    the `fetch` for the diverted id itself (`fetchFrame`, `requested`),
    queued `once` without a lifetime: that frame and the answer are the only
    frames an arrival causes. The arrival records the lane that diverted it
    and the fetch goes on that lane only, so an image frame from the same
    device on its other network neither fetches nor closes the arrival.
  - **A frame that cannot go is dropped.** The answer and the fetch are
    queued so that one the network did not take at once is removed from
    the outbox (`#queueMirrorFrame` with `orDrop`) and the arrival is
    closed. No answer is left queued, so it is never sent late and never
    removed by `#dropOnce` when a send of this device to the same
    device fails.
  - **Checks on the arrived image.** It is held only when its type
    equals `add.mime`, `chunkedBodyBytes({ mime, size: bytes.length
    })` equals `add.n` (that function does not decrease as the size
    grows; `test/engine/device-files.test.mjs`), and
    `readImageHeader` reads it within the pixel cap (each side at most
    1,600, at most 2,000,000 pixels). Width and height are the header's,
    never the peer's.
  - **The list.** At most `DEVICE_FILES_PER_DEVICE` (4) files from one
    device and `DEVICE_FILES_MAX` (8) in all, about 2 MiB. A body that
    arrives with no room is taken off the wire and zeroed, and the source
    sees the same frames as for a file that was held: "sent" is not "kept".
    `deviceFiles()` returns `[{ id, contactId, name, mime, bytes }]`
    (`bytes` is the size; `name` the contact's name, which the host cleans);
    the `id` is made here, so no id a peer chose reaches a front end. No
    image is drawn before Accept.
  - **Accept and Discard.** `acceptDeviceFile(id)` is
    `session.vault.add` with the header's `w` and `h`, `at` the time
    of Accept (as `keepInVault`) and `exportable` only when the `add`
    carried `o: 1`; it returns the Vault file id and refuses with
    `NOT_AVAILABLE` or `VAULT_FULL`, which leaves the entry.
    `discardDeviceFile(id)` zeroes the bytes. Neither sends anything.
  - **Nothing is written before Accept.** An arrival writes no Vault cell
    and no slot Vault record; the only write is the contacts store's replay
    bookkeeping every received message causes. The list is zeroed when the
    engine stops (lock). It must add no slot field, no record and no unlock
    work.
  - **Event** `deviceFiles { contactId, taken }`: `taken: true` when
    a file joined the list, `false` when a body arrived or failed and
    was not held (no room, a failed check, an interrupted or mismatched
    transfer), and when an arrival whose body was announced closes
    before the body ends (its window, a disconnect, a cut, a fetch the
    network did not take). An arrival that closes before any announce
    emits nothing, and a lock emits nothing. `{ contactId }` with no
    `taken` when a
    cut removed that device's waiting files.
  - **Host and renderer.** Channels under `'images'`: `vault:send-choices`
    (`{ vaultId }` → the `sendChoices` list, each name through `safeLine`,
    `kind` and `blocked` passed only as one of their known values, else
    `null`), `vault:from-devices` (→ `[{ id, contactId, name, mime, bytes
    }]`, the name through `safeLine`, an entry with another type or a size
    that is not a count left out), `vault:from-devices-accept` (`{ id }` →
    `{ vaultId }`, or `{ code }` for a code in `DEVICE_FILE_CODES`,
    `NOT_AVAILABLE` and `VAULT_FULL`, which leave the entry) and
    `vault:from-devices-discard` (`{ id }` → `true`, also for an id no
    longer listed). The ids are the list's own 32-hex ids. The event
    `deviceFiles` reaches the renderer as `{ type: 'device-files',
    contactId, name, taken? }`, `taken` only when the engine gave it. The
    host does not forward `mirrorChanged` or `storeTransfer`: the vault
    mode's waiting list is read when its screen draws, and a Messenger's
    list when its dialog opens. The renderer's Vault dialog always has the
    row "From my devices (<n>)" (`data-action` `from-devices`), drawn the
    same with zero entries; don't hide it when the list is empty. It lists
    each file by device name, type and size (`device-file`), with no image;
    a file's sheet has Accept (`device-file-accept`) and Discard
    (`device-file-discard`, after a confirm), and the list is read again
    after either. A refused Accept says why and leaves the entry. `taken:
    false` adds one notice line to that device's conversation; the other
    events only refresh.
  - **Known limits.** A waiting file is lost at lock, app close or crash. A
    body that stops moving for one window, or whose announce comes after a
    lock, is dropped though the source saw every piece go; the device says a
    file was not taken only when the announce had arrived before the arrival
    closed. On a store-and-forward lane a `hello` and `add` that wait on the
    relay are answered at the next unlock. A device that still carries a
    mark and an `introducedBy` stays in `ownDevices()` so it can be
    unmarked, but `sendChoices` leaves it out and a send to it is refused. A
    Vault that answered `ok` to a source counts that send against its
    quarantine until the stream ends, and when no stream follows until that
    device says `hello` or `add` again, goes unreachable or is cut.
- **Unmark, remove, key change, rotate.** Each ends an open window with that
  device as `'cut'`, cancels this side's transfers with it, forgets a held
  offer and discards the `transfers` entries from it; admitted files stay.
  An open send to that device ends with its own reason first ("Sending from
  the phone"). On a profile with no container each of the four also closes
  that device's open arrival and zeroes its waiting files; files already
  accepted into the Vault stay, and nothing resumes by itself. Removing the
  contact unmarks it first. The other side, which still lists the device,
  gets no answer to its presses (`'no-answer'`) and its offers are cancelled
  as any contact's are.
- **Event** `mirrorChanged { contactId }` at every change of the
  exchange state, of the own-device list (mark, unmark, a key change
  arriving or accepted) and when the mirror adds or removes a file.
  The waiting list has its own event ("Files from my devices").
- **What a paired device learns.** The presence a Tox friend connection
  shows (online and offline, a last-seen time on its disk, the IP address on
  direct UDP) is accepted for this carrier and is a property of the product,
  stated on the pairing screen. Beyond that: that the owner pressed Sync, as
  one `hello`; and, at an exchange both pressed for, the other's list, that
  is the difference between two exchanges. No acknowledgement but the one
  `answer` to a source's `add` ("A source"): it tells that device this vault
  is unlocked now and that it is a vault, and nothing that changes with what
  the owner does. No stored time (`removed` holds ids only, a mirrored file
  has `at` 0, a `transfers` entry has no time), no per-device map. A vault
  nobody is at answers nothing. A profile with no container tells a source
  the same and no more: that it is unlocked now, at most once per arrival,
  that it is a `messenger`, and whether the `add`'s type and size fit its
  lane; on a `'file'` lane also the `fetch` for an answered body. Not
  whether the list or the Vault had room, and not what the owner did with
  the file.
- **What a taken device can do.** An unlocked vault taken from the owner
  can, at an exchange the owner also pressed for on the other vault, remove
  files there (through its list) and add files; it can do nothing to a vault
  nobody presses Sync on. A taken, unlocked phone (a source) can push files
  into the quarantine of an unlocked vault unattended, up to its 32 places
  and the container's free space, and learns only taken or declined; nothing
  it sends is among the vault's files, or crosses to another vault, before
  the owner accepts it there, and it cannot read or remove anything there.
  It can keep the quarantine full, which also refuses a sealed file opened
  from disk (`QUARANTINE_FULL`) until the owner discards. To an unlocked
  profile with no container it can fill its own four places in the waiting
  list, each with a JPEG or PNG within the lane's image limit and the pixel
  cap, and no more than that: it cannot put a file into the Vault, cannot
  use another device's places, cannot read, list or delete there, and causes
  no write but the replay record of each message. It learns "unlocked now"
  once per arrival and the kind. An unverified device, one with a key change
  waiting and one that sent no source `hello` get no answer and hold
  nothing.

### The export controls on the image sheet

The engine's side is "The export rule". `bubbleActions` builds the sheet of
a 1:1 image line from three helpers in `image.js` that take the line and its
`state.images` entry: `canKeepInVault`, `canExport` (non-expiring, still
there, and `line.own` or `line.exportable`) and `canAllowExport`
(non-expiring, still there, `line.own`). They only decide what is offered;
the engine refuses what it does not allow, and a refused `exportImage` saves
nothing. Lines get `own` and `exportable` from `chat:history`, a sent line
starts with `own`, and `image:exportable` sets `exportable` on the received
line.
- `data-action` `allow-export` on the sender's non-expiring image, and
  `allow-export-again` once the line is `exportable`: both ask first
  (`confirmAction`), because each sends a frame and a frame goes out only on
  a confirmed action. The choice is here and nowhere else: the send dialog
  offers no export choice and every image is sent Vault-only. Its
  non-expiring line does not say that either side can save the image as a
  file: that is not true until the sender allows export, and what a saved
  file is exposed to is said in the allow confirm, when it becomes true.
- `data-action` `export` when `canExport`: a confirm that says what an
  ordinary file is exposed to, then `exportImage`, then the save.
- A received non-expiring image without the permission shows one muted
  line saying so, with the contact's name set as text, and no export
  control.
- **The save** (`saveExported`). On Android the native `saveImage` with
  `savedImageName(mime, Date.now())`: the name carries the time of the
  save, not of the message. On desktop a blob URL and a download link,
  as `saveSealedBytes` does. The bytes are zeroed afterwards.
- **The Vault view.** `showVaultFile` offers `data-action` `vault-export`
  for a file `vault:list` reports as `exportable`, behind the same
  confirm, through `exportVaultImage`.
- The words are `exportWords({ name, product })` in `words.js`. They say
  what the receiver's app offers and that a screenshot or a photo of the
  screen is not affected; they do not say the setting stops copies.
- `data-action` `ask-export` on a received non-expiring image without the
  permission (`canAskExport`), behind a confirm that says the request may
  not be seen. Once used it is not offered again in the session
  (`state.askedExports`, cleared at lock) and the sheet says so. On
  `image:export-asked` the sender's conversation gets one system line, live
  only and not kept, with the contact's name set as text; the sender then
  uses the image's sheet. The renderer sends nothing on that event.
- A group image has no sheet controls (`target.groupId`); no group image
  exists yet.

### The File Vault dialog

- **What it does not offer.** The renderer offers no Save sealed and no Seal
  for a device: without the sender's permission a received non-expiring
  image goes to the Vault (Save to Vault) and nowhere else on disk. The
  Vault dialog has no Devices button. The Devices screen, Add device and
  Seal for a device code stay in `app.js` unreachable, and the engine and
  host calls (`vaultDevices`, `addVaultDevice`, `sealVaultImageFor` and the
  rest) stay. Add device has no instructions for where a device card comes
  from, so it could not be used; the feature waits for a vault to connect
  to. There is no Open sealed file button either: with no Save sealed there
  is nothing to open. The host and bridge calls (`openSealedFile`,
  `pickSealedFile`) stay.
- **Wording.** The Vault dialog is titled File Vault, and the action on an
  image is Save to Vault.

### Add contact in one modal flow

The add-contact forms (`addContactById`, `inviteContact`, `connectContact`)
open in a `formModal` over the page, from the same choice dialog as the
buttons, instead of in the sidebar; the sidebar keeps only the openers (the
network is passed to `networkChoice` and `chosenNetwork`). A form stays open
on an error and closes only when its call succeeds; the scan result fills
the form's field in the page body (`scanTarget`). The choice dialog names
the buttons for the person: the network that adds by ID offers `My <network>
ID` (its own ID, as a QR code), the network with links offers `One-Time
Code` (an invitation) and `My <network> ID` (its address), then `Use Contact
Code`. The New Group name field is larger on touch screens (`pointer:
coarse`). An image bubble's meta line shows `expires in …` from the line's
`expiresAt`, as text does, or `non-expiring`, and a picture has its own
opaque backing so the tint of the bubble or dialog never shows through it.

### Stored entries and chains

- **Entry rules in the session** (`session.js#fitHistory`). An entry holds
  exactly one of `w`, `k`, `r`, `i`. A `w` entry needs a finite `x`; `x` is
  optional on `k` and `r` (JSON has no infinity, so "no end" is no field).
  This is also how history kept before v5 goes: its `w` entries have no `x`,
  so they are left out when the stored record is read at unlock, in the
  session write the unlock already makes. Don't add a write for it. A
  reaction whose target is no longer in the history is dropped when the
  engine loads.
- **Chains are saved by the periodic pass.** Core does not advance key
  chains in the unlock, and must not: both unlock branches have to do the
  same work (core `REFINEMENTS.md` §26). Every `EXPIRY_INTERVAL_MS` the
  engine tends the ring (`session.ring.tend(now)`), then calls
  `store.advanceStoredChains(now, { ring })`, which writes the contacts once
  when a chain moved and not otherwise: six writes in an idle hour, one per
  ten-minute slot. The ring is tended first, so a crash between the two
  writes leaves held keys either readable or cleanly lost, with the chain
  key intact. The stored chains hold their slots' keys masked by the ring,
  so a key past its window is unreadable on disk once the ring has dropped
  its ring key, whether or not a pass ran since ("Key ring").

### Key ring

The code is `src/session/ring.js`; it serves the older `slots/` profiles
("Deadline keys in a room" for rooms). Core holds each chain's message keys
for `leadSlots` ahead and masks each one with a random ring key of its class
and slot (core `REFINEMENTS.md` §25). The ring is one device-level file,
`RING_FILE` (`ring.json`) in the data directory, for every slot, half and
side, outside the vault. No unlock may write it. `openProfiles` opens it
(absent, unreadable or failing core's `isRing`: a fresh `createRing()`),
tends it once before it returns, so before the PIN screen, and then every
`RING_TEND_INTERVAL_MS` (60 s, an unref'd interval cleared by `close`), with
the `now` it is given. Tends of one data directory run one at a time in the
process; `ringTended(dataDir)` is the tail of that queue, so a test that
ticks the interval waits on the tend itself, not on the clock. A tend takes
`ring.lock` in the data directory (exclusive create; a lock file older than
30 s is stale; a tend that cannot get it within 2 s skips the round),
re-reads the file, runs `tendRing`, and writes through a temporary file and
a rename when the ring changed or the file did not hold a ring. A ring read
back from the file wins over the one in memory, so two processes on one
directory end with one ring.

**The latest-time mark** (core `REFINEMENTS.md` §25). The handle keeps a
monotonic reading (`performance.now()`, injectable as `openRing`'s
`monotonic` option for tests), taken when it loads the ring, when it writes
one and when a re-read finds a `seen` other than the one it last knew, and
passes the whole seconds since that reading to `tendRing` as
`elapsedSeconds`. So a wall clock set back does not stop deletion while the
app runs: the tend runs at the later of the clock and `seen` plus the
running time. Time while the process is not running is not counted. `seen`
is written only with a key change, so the mark adds no ring write (on
Android no extra Keystore key). The ring is device-level and tended before
the PIN screen; keep both so, and never move the mark in an unlock.

**A clock ahead while unlocked strands contacts** (core `REFINEMENTS.md`
§25, `chainsStranded`). If the device clock runs ahead while the app is
open, the periodic pass advances every contact's chains to the future time
and tends the ring there, which sets the ring's mark. Once the clock is
corrected the current slot is below each chain's `first`: nothing can be
sealed for now and nothing new can be read. `test/engine/stranded.test.mjs`
records it (30 days ahead, both delivery modes). The view carries `stranded`
(either chain set is stranded at the engine's `now`) and `strandedRing`
(stranded and the ring's `seen` still more than one `h` slot ahead).
`#queueText` refuses a stranded contact with `STRANDED` (`strandedText`)
before anything is sealed, queued or recorded, so text, images, reactions
and group sends all stop with one clear error; the terminal prints the same
text. **Recovery takes two steps.** A new key alone is not enough: the
ring's mark keeps deletion at the future time, so the ring keys of the real
present are gone and stay gone, and the re-seeded chains have nothing to
mask with (`KEYS_UNAVAILABLE`). The device first resets expiring keys once,
which drops the mark, and then makes a new key with each stranded contact
(`rotateKey`; the other side sees the ordinary key-change prompt). The
renderer's stranded note says so: with `strandedRing` it offers Reset
expiring keys and holds New key back; after the reset it offers New key,
which runs the usual confirm. A jump smaller than a class's grace strands
nothing. `stranded` is computed from the contacts after unlock; write
nothing for it.

**Reset expiring keys.** The handle's `reset()` writes `createRing()` under
the ring lock through the same write path as a tend (on Android the Keystore
commit deletes the old ring key), with a new id and no `seen`; another
handle adopts it at its next tend, as it adopts any newer file. The engine's
`resetExpiringKeys()` resets, tends at the current time, advances the stored
chains under the new ring, forgets the kept image entries that carry `s`
(their masked keys can no longer open; the save wipes the cells) and saves.
What it destroys: every expiring message, image and sealed file this device
holds, **in every profile on the device**, because the ring is one file per
device. Non-expiring entries (`k` text, raw-key images) and the Vault are
not touched. Sending and receiving resume within one lead per class (at most
2 days, the `w` lead). A sealed expiring file made before answers `EXPIRED`:
its key slot still opens under the history key, but the body does not open
under the new ring key of that slot, and the engine reads that case
(`CORRUPT` with a class in the header) as `EXPIRED`. **It is not a way
around the mark**: the mark makes deletion run at the latest time seen, and
the reset only deletes more (every ring key); it never brings a deleted key
back. It is the recovery for a device whose clock ran ahead while locked.
Host channel `ring:reset` (unlocked only); renderer: Settings, "Reset
expiring keys" beside About (`data-action="reset-expiring"`), behind a
danger confirm that says so. It is a user action after unlock; keep it off
the unlock path.

**On Android** the ring is under a Keystore key replaced at every change.
With `hardware.ring` (`{ wrap(dataKey), unwrap(blob), commit(blob) }`,
`android/node/run.js` over the bridge's `hwRingWrap`, `hwRingUnwrap`,
`hwRingCommit`) the file is `{ v: 1, hw: 1, blob, iv, ciphertext }`: the
ring's JSON under AES-256-GCM with a fresh 32-byte data key per write,
`blob` that key wrapped by a new `ringkey-` Keystore key
(`HardwareKeys.ringWrap`, `ALIAS_CHARS` and `BLOB_BYTES` as for `history-`).
After the rename, `commit(blob)` deletes every other `ringkey-` alias and no
`history-` one (`HardwareKeys.ringCommit`; the history `commit` deletes only
the previous `history-` alias). So a copy of `ring.json` taken before a
change no longer opens after it, which is what makes the clock deletion hold
against a copied disk. A blob that has no key, or a plain-form file
while `hardware.ring` is present, gives a fresh ring (its held keys are
lost, as above). A Keystore that doesn't answer ("Hardware envelope") is not
that case: the tend writes and deletes nothing, keeps the ring it holds and
leaves the work to the next one, so a key's deletion can wait for it. A ring
not read since the start holds no keys and says `answered: false`. Until a
tend reads it, a send fails with `KEYS_UNAVAILABLE`, a move into a room is
refused with `UNLOCK_ERROR` before the old slot is opened, whichever PIN was
typed, and the old ring is neither sealed nor removed. `reset`, a user
action, still writes a fresh ring. A crash after the rename and before the
commit leaves the new file, which opens, and one spare alias, which the next
commit removes.
`ringUnwrap` always does one Keystore decrypt, as `unwrap` does. The fake
(`test/helpers/fakeHardware.mjs`) has `ring`, `ringAliases()`, `ringOps` and
`ringCounts()`, kept apart from the history `ops` and `counts()` because
tends run on the clock, not in an unlock.

**The lock and the limits.** `ring.lock` is not the data-directory `lock`:
`openDataDir` holds that one for as long as the profiles are open, and
`writeSlot` does not take it. The ring is tended on a clock alone, so a
locked app deletes a key at most one slot after its deletion time, and a
1-hour message is unreadable from the disk within about 70 minutes. A lost
or replaced ring loses the held keys: messages sealed before then do not
open, and a send fails with `KEYS_UNAVAILABLE` until the lead has passed
(`src/text/warnings.js#keysUnavailableText`, "Sending works again by
{time}", the time being now plus `(leadSlots + 1) * slotSeconds` of the
class sent; the error carries `code` and `until`). The limits: a copy of the
storage made while keys are live opens them with the credential, and on
desktop the ring is in the copy; a device that is off or an app that is not
running deletes nothing until the app next starts; whoever controls the
clock controls the ring; past a lock longer than the lead, keys of messages
sent after `lock + lead` are derivable from the stored chain key until the
first pass after unlock.

### Deadline keys in a room

A room session has `ring: null` and `session.deadlines`; the engine then
passes core `{ keys: (cls, slot) => session.deadlines.ask(cls, slot) }` in
place of `{ ring }` on every chain, message, contact, store and vault call
(`#chainOption`), so the chains are sealed chains (core `REFINEMENTS.md`
§36) and stay in the room state's chain block. A slot session keeps the
ring. This is engine work after the unlock: none of it may run in an unlock
or add a write to one.

- **The tend.** `startEngine` tends once after the lanes start and then
  every `DEADLINE_TEND_INTERVAL_MS` (60 s; `engine.tendDeadlines()` for
  tests): the keys' tend, `effective()`, `advanceStoredChains`, the pending
  seeds, then the kept inbox. `#ringAhead` judges by the keys' effective
  time, not the wall clock.
- **"Not now".** A key that can't answer now (no mark yet, the device
  refused) is not a lost key. A send refused so throws `NOT_NOW` with
  `notNowSendText(name)` ("Can't send to {name} right now. Try again in a
  moment.") and queues nothing. A kept history entry that can't be opened
  now shows as a line with `notNow: true` and `NOT_OPENABLE_NOW_TEXT`
  instead of being dropped. A received text no key opens now goes into the
  kept inbox (`session.inbox`, core `inboxAdd`), shows nothing and is opened
  at a later tend (`inboxRetry` with `openKeptMessageWire`) as if it had
  arrived then, at its arrival time. An entry does not keep the lane it came
  in on; it opens on the contact's lane at the time. A text whose key is
  past its deadline is refused and never kept.
- **The kept inbox.** One inbox serves both halves of a room (the store
  is shared), so its rules count the whole room:
  - *What is kept.* A wire shorter than the shortest sealed text is
    refused as `UNSEALED_MESSAGE` before any key is asked ("Wire text"),
    never kept.
    A wire already kept for that contact is not kept again, nor one
    already shown (below).
  - *Room.* The share is `inboxAdd`'s capacity over the room-wide contact
    count, and after the add the oldest entries of the whole room go
    until the inbox fits `capacityBytes` (`trimKeptInbox`), each counted
    as dropped. So a contact added later can't push the inbox past its
    section, which would fail every save.
  - *The retry.* An entry opens with the wall clock as its arrival time
    (`now` is `arrival * 1000`), so a text that waited is judged fresh,
    stale or future as when it came; whether it has expired, or its key
    was deleted, is still judged at the real time. An entry whose contact
    is in the room but in the other half, or has no running lane, stays
    kept; one whose contact is in no half is lost. An open that throws
    anything but "not now" is lost, that entry alone, so one bad entry
    can't stop the tend or a reset.
  - *Shown once.* In a room the engine remembers the SHA-256 of every
    wire it opened, per contact (`MAX_KEPT_OPENED`, 256, in memory, gone
    at lock): a redelivered copy of a text already shown is skipped
    without a line, a warning or a kept entry, and such entries are taken
    out of the inbox at the retry without counting them. The digest is
    over the wire bytes.
  - *Told.* A kept text dropped to make room, or that ends lost or
    expired at a retry, emits the warning `KEPT_LOST` with its
    `contactId` ("A message from {name} couldn't be saved and was lost."),
    once per contact per event.
  - *Purged.* `rotateKey`, `acceptKeyChange`, an overdue pending seed and
    `removeContact` take that contact's entries out without a warning:
    they were sealed under keys that no longer exist.
- **Pending seeds.** A handshake whose seed is refused "not now" keeps the
  roots in `pendingSeed` (core `isPendingSeed`; the view shows the contact
  as pending). Each tend tries `seedPendingContact`: seeded, it emits
  `handshake` and sends what waited; past `PENDING_SEED_LIMIT_SECONDS` it is
  a new identity, handled like `rotateKey` (unverified, the old sealed items
  dropped, the new key sent, so the peer sees the usual key change). The
  limit is 7 days.
- **Images.** A kept expiring image's key is masked with `deadlineMaskKey`
  under its message's class and slot; sealed files pass `keys`. An image
  whose key answers "not now" is refused with `MediaError` `NOT_NOW`
  (`notNow: true`) and keeps its cell; one whose key is gone or expired is
  forgotten. An expiring image whose key answers "not now" when it is to be
  kept (announced, received or sent) waits in memory (`MAX_WAITING_IMAGES`,
  8, the oldest wiped first): its record and cell are written after a later
  tend, with the time it came or went, and a key gone or expired by then
  drops it. If the session locks first, the image is lost: its key never
  answered, so its record could not be sealed. The waiting copies are wiped
  at lock, at a reset and when the contact's key changes.
- **Reset** (`resetExpiringKeys`) is device-wide in a room:
  `session.deadlines.reset()` writes a mark of the next generation, clears
  the cache and tends, so every key of the old generation is gone at once.
  After a clock that ran ahead, the new generation starts from the present
  time ("Deadline keys", `reset`), so `strandedRing` ends with the reset and
  a new key with each stranded contact works at once in both directions.
  The chains then hold dead entries and texts flow again once the new keys
  cover a slot (after the lead); pending seeds hold roots, not deadline
  keys, so they stay; expiring images are forgotten as with a ring, and the
  history is saved; only then are kept texts retried, and they are lost (the
  inbox's `lost` count, with `KEPT_LOST`). A reset the keys refuse "not now"
  throws `NOT_NOW` with `RESET_NOT_NOW_TEXT` ("Expiring keys can't be reset
  right now. Try again in a moment.") and changes nothing.
- **Create.** With rooms on ("Rooms beside slots") `create` makes a room
  unless a container is given, which still makes an old-format profile;
  `room: false` asks for one. A duress PIN without a container is refused
  (`CREATE_WITH_DURESS`): it is set from inside the profile. Changing PINs
  and deleting are in "PINs and delete in a room".

Tests: `test/engine/room-deadlines.test.mjs` (both delivery modes, over two
room profiles from `test/helpers/roomEngine.mjs`, whose deadline keys can be
made to answer "not now", all at once or only under a named caller,
`gate.only`), `test/engine/stranded-room.test.mjs` (a clock that ran ahead,
the reset and the new key), `test/engine/room-kept.test.mjs` (the inbox's rules above and
the waiting images), `test/session/room-profiles.test.mjs`, and
`test/session/room-state.test.mjs` (the pack of an inbox past its room).

### Reading history, expiry and reactions

- **A past-end entry is not shown.** `history` and `groupHistory` leave out
  an entry whose `x` is at or before the clock, without forgetting it:
  viewing causes no write, and the next pass removes it.
- **Refused messages.** A received message core refuses after opening it
  is a `warning` with core's code, `EXPIRED`, `LIFETIME_MISMATCH` or
  `UNSUPPORTED_FRAME`; nothing is kept and the contact is not changed. A
  message no held key opens stays `UNDECRYPTABLE`. After an accepted
  message the engine stores the class that opened it as the contact's
  `lastClassIn`, when it changed, so the next message tries that class
  first.
- **Words.** `src/text/expiry.js#expiryText(expiresAt, now)` is the one
  wording of an entry's end for the renderer and the terminal: nothing for
  no end, "expires in N min" under an hour, "N h" under two days, "N d"
  after, "expired" once past. The host passes `expiresAt` through on
  `chat:history` lines; the renderer shows the text after the time and the
  terminal on a line of its own in parentheses. A live `message` event
  carries no end, so a line shows it once it comes from history. The
  renderer's paragraph on keeping messages says what the keep time does on
  both devices and that "Keep until cleared" is protected by this device's
  passphrase only. A message that no held key opens is worded "could not be
  opened: wrong key, too old, or damaged", since a late message is the
  ordinary case; it is not called tampered.
- **Older and newer apps.** A handshake core refuses with `OLDER_VERSION` or
  `NEWER_VERSION` is the warning `OLDER_APP` or `NEWER_APP`, which tells the
  user who has to update; every other handshake failure stays
  `BAD_KEY_PACKET` or `BAD_KEY_MESSAGE`, except the old-key notices and the
  silent `STALE_REPLY` ("Contacts, requests and handshakes", "Key changes").
  The contact is not changed.
- **Expiry.** An entry is kept while `now` is before its `x` and `now - at`
  is under its contact's `RETENTION_MS` window; an entry whose contact is
  gone expires too. Expiry runs at start, every `EXPIRY_INTERVAL_MS`, before
  every save, and so at once on `setRetention`. Loading and expiring run
  before `connection.start()`, inside `start`'s turn of the queue. Start
  expires in memory only and marks the history dirty; the next save writes
  it: the first `EXPIRY_INTERVAL_MS` tick (which saves when anything expired
  or the history is dirty), any earlier save, or `stop`. Don't save at
  start: how often the slot is written then must not depend on what the
  stored history holds (`duress-parity.test.mjs`, "an expired kept message:
  an unlock does not write the slot again before the first expiry tick").
  The dropped entries stay on disk until that save.
- **`history(contactId)`** opens each entry again with the contact's current
  keys: `decodeMessageWire` over `fromBase64(w)` at the entry's own `at` for
  `in` (so no staleness or replay warning), `openSentMessageWire` for `out`.
  `w` is the padded base64 of the wire in every version, so older entries
  open unchanged. An entry that no longer opens is forgotten and the history
  saved. `in` text passes `safeText`. Lines carry `target` when `reactions`
  is true; reaction rows are shown only when their target is among the shown
  lines, and never when `reactions` is false. Group entries (`g`) are
  skipped; `groupHistory` reads them.
- **`setRetention`** refuses anything but the five names ("Keep messages
  for: off, 1h, 1d, 1w or forever.") and keeps the old value.
- **Reactions with `reactions: true`.** A decoded text that
  `isReactionFrame` is never a `message` and never kept as one. Core's
  `decodeReaction` decides: a frame over 64 bytes, with extra or missing
  keys, a target that is not 22 base64url characters, or a gesture outside
  `GESTURES` is dropped silently: no event, no entry, no warning (a warning
  would give a front end nothing to act on, and must never carry the frame).
  A valid frame is dropped too while the handshake is incomplete or a key
  change waits. Otherwise it replaces the sender's earlier reaction to that
  target (one row per sender and target; a `null` gesture removes it) and
  emits `reaction { contactId, target, gesture, self: false }`. A reaction
  to a target the engine has not seen is kept but not shown, so a reaction
  that overtakes its message shows once the message arrives. Such orphans
  are bounded only by the history record's size, like any other kept entry
  from that contact. `sendReaction(contactId, target, gesture)` checks the
  gesture and the target through `encodeReaction`, queues the frame like a
  message (so it waits in the same outbox and is refused while a key change
  waits), keeps the row, emits `reaction` with `self: true` and returns `{
  localId, status }`.
- **Reactions with `reactions: false`.** `sendReaction` refuses ("This
  network has no reactions."). A reaction frame from a peer is not
  recognised: it is a plain `message`, kept and shown as text, without
  `target`.

### Groups

- **The layer.** One `createGroupLayer` per engine, built in `start` after
  history loads and before `connection.start()`, over `session.groups` and
  `session.saveGroups` (which refuses a record `groupsFitRecord` rejects, so
  the record stays `GROUPS_RECORD_BYTES`). Its `sendToContact` is the
  engine's own outbox, so a group frame waits, chunks, retries and is
  refused while a key change waits exactly like a message (a refusal is a
  `failed` member in `sendGroup`'s result). Every layer event is handled on
  the engine's queue. Don't add a write to the
  layer's start.
- **Where frames go.** A decoded text that `isGroupFrameText` goes to the
  layer before reactions and `message`, in every mode and whatever
  `reactions` says; it is never a `message` and never kept as one. `send` of
  a group frame (a front end or a test sending one by hand) is not kept
  either. A group frame that core's replay check flags `REPLAY` is dropped
  with the warning `{ code: 'REPLAY', group: true, contactId }` (without it
  a relay could replay an old invitation after the user declined it; the
  exact-resend drop already covers `storeAndForward: false` within one
  engine life).
- **What is kept.** The same for both drivers: one copy of each sent group
  message, sealed to the first member it went to, with `g`; each received
  one under the contact it came through. They follow that contact's
  retention, are skipped by `history`, are read by `groupHistory` (lines `{
  id, kind, text, at, from }`, with `status: 'sent'` on `out`) and are
  forgotten when the group ends. `groupMessage` carries `historyId` and
  `receivedAt`.
- **Views.** A group view has `id`, `name`, `invitePolicy`, `rev`,
  `isOwner`, `invitation` and `members`. A member carries `id`, `name`,
  `self`, `owner`, `status`, `paired`, `introduced` (until the contact is
  verified), the driver's `contactView` fields (null for self and unpaired
  members), and `online` when `presence` is true or `ready` (reachable and
  handshake complete) when it is false, as a contact view does. The engine
  cannot name its own ref for self, so a host that wants it reads
  `myAddress`.
- **Peer text.** Group and member names, a proposal's name and address and
  every name in a warning pass `safeLine`; group text passes `safeText`
  (core already applies both; the engine does again). An empty member name
  shows as `INTRODUCED_NAME_FALLBACK`. Group errors are `GroupFrameError`
  codes worded by `groupErrorText`.
- **Membership follows the layer's policy.** Only the owner's `members`
  frame changes membership (core refuses others with `NOT_OWNER`), only the
  owner invites, a proposal under `member-proposals` reaches the owner as
  `groupProposal` and nothing more, and an invitation stays `pending` until
  `acceptGroupInvite`: nothing is introduced, added or connected for a
  group the user has not joined. `createGroup`'s default policy is
  `startEngine`'s `groupInvitePolicy`.
- **`groupIntroduction: 'address'`** (Tox). Accepting gives
  `connection.address()`. An introduction is used only when its address
  equals the address the group record holds for that member (from the
  invitation or the owner's member list), so a `link` frame never adds
  anyone in this mode: honest address-mode members send none. The address
  goes through `parseAddress` (a refused one, such as another network's,
  warns `BAD_GROUP_ADDRESS`); an existing contact with that ref is bound,
  otherwise the engine adds one by `addById` with `introducedBy` when it
  initiates or when a request from that ref waits. A request from an unbound
  member of a group one is active in is not shown but accepted that way (the
  driver names a request by the requester's ref, as "Requests" assumes).
  Unbound members are introduced again at start, after `reconcile`.
- **`groupIntroduction: 'link'`** (SimpleX). Accepting makes one
  `createInvitation()` per member other than self and the owner, stores a
  contact for each with `introducedBy`, and sends the links through the
  owner under `GROUP_LINK_ADDRESS` (`'simplex-one-time-links'`, a fixed
  value on the wire); if the accept fails those contacts are deleted again.
  An introduction connects only to a link the owner relayed (`initiate`, not
  `GROUP_LINK_ADDRESS`, and not the address the record holds for the member,
  which a hostile invitee chose in its own accept); a link `connect` refuses
  warns `LINK_FAILED`.
- **Proposals.** `proposeToGroup(groupId, { contactId, name, address,
  link })`. With `contactId` (address mode only) the contact's name and
  `driver.shareableAddress(contact)` are proposed; a driver without the
  call, or a contact with none, is refused ("Give their address
  instead."). A typed `address` (or `link`) goes through `parseAddress` in
  address mode and `validLink` in link mode. In link mode `contactId` is
  refused: a one-time link cannot be read back from a contact.
- **Receipts.** A `groupReceipt` is registered for each member's copy of a
  `sendGroup` message as it is queued (keyed by contact and `localId`, at
  most `MAX_GROUP_RECEIPTS`), so a receipt during the fan-out is not lost;
  it is emitted after that copy's `receipt`. The member is looked up in the
  frame's own group only.
- **Binding.** A member already bound is never bound again; a bind the layer
  refuses (the contact already stands for another member) warns
  `LINK_FAILED` in both modes.
- **Another network's members.** A group stays on one network ("Two
  drivers"): a contact of another network is refused, and a group frame that
  arrives on another network warns `CROSS_NETWORK`. A member address the
  group's driver does not accept is refused by `parseAddress` or `connect`
  as above, so nothing is added.
- **`idle()`** also waits for work queued while it waited, so a chain of
  handlers (a request, its introduction, the reachable event) settles in
  one call.

Hostile-peer tests for groups (both modes): a `members` frame from a member
who is not the owner changes nothing; a contact outside the group cannot
post, re-invite with the group's id (`INVITE_DUPLICATE`) or end it; a fresh
invitation from a contact introduces nobody and adds no contact; an
invitation listing nine members is dropped (`FRAME_INVALID`); a replayed
invitation does not come back after a decline; a member address from the
other network is never used; a link not relayed by the owner is refused;
peer names with control and direction characters show as one safe line.

## Two drivers

One profile runs any number of switched-on drivers in one process, and a
contact is on **one network** unless the user adds a second route to it
("Two routes"). Nothing ties a ref of one driver to a contact of another.
Interfaces:

- `startEngine({ session, drivers, switchedOff, now, groupInvitePolicy })`:
  `drivers` are the switched-on ones (at least one), `switchedOff` the rest
  of the build (default `[]`), used only to name and show their contacts.
  Every id appears once. The engine keeps one **lane** per switched-on
  driver: its connection, `online`, requests, reachable refs, reassemblers
  and media session. State keyed by contact id (outbox, receipts waiting,
  retries, history, groups) stays shared.
- `engine.transports()` → `[{ id, capabilities, online, running }]` in
  build order. `engine.online` is true while any lane is online.
- `addFriend(address, name, transport)`, `createInvitation(name,
  transport)`, `addContact(link, name, transport)`, `acceptRequest(input,
  name, transport)`, `declineRequest(input, transport)`, `myAddress(transport)`,
  `myToxId(transport)`: `transport` is optional.
- Contact views and `pendingRequests()` entries carry `transport`; so does
  the `request` event. No other engine event has it.
- Host: `chat:overview` has `transports` (`{ id, capabilities, online }`,
  `capabilities` being `hostCapabilities` of that driver); `chat:add`,
  `chat:invite`, `chat:connect`, `chat:accept`, `chat:decline` and
  `chat:address` take `transport`. `buildCapabilities(running)` is exported.
- Warning codes: `DRIVER_FAILED`, `DRIVER_CLOSE_FAILED` (engine), `CROSS_NETWORK` (group). Engine
  errors `NOT_RUNNING`, `NO_SUCH_NETWORK`, `CROSS_NETWORK` are exported.

How it behaves:

- **Which driver a contact is on.** A new contact stores `transport` (the
  driver id). A contact without it (made by an older one-driver build) is
  taken at read time as the driver whose `refOf` or `pendingOf` finds its
  own fields in it, in build order; in a one-driver build it is that driver;
  with no match, the build's first driver. Nothing is written for this on
  unlock or on start: `transport` is added only in the patch of the next
  change to that contact (a key, retention, verification, a driver's field
  update). A stored `transport` the build does not have keeps the contact
  visible with no driver fields and on no lane, so no driver ever sees it.
- **A peer cannot move a contact.** Driver `fields` patches (`linked`,
  `reachable`, add and accept answers) and request views are stripped of
  `transport` and `id` before they reach the store or a view, so neither a
  driver nor a peer can rewrite which network a contact is on.
- **Routing.** Every driver event is handled on its own lane, and a ref is
  looked up only among that lane's contacts (`transport` equal to the lane's
  id), even when two drivers read the same contact fields (the test runs
  both fakes with one prefix). Receipt keys carry the lane id. So input on
  one network naming the ref of a contact on another is not that contact:
  it is ignored like any unknown ref, makes no call on the other driver,
  and emits nothing about that contact. Every outgoing call (send, key,
  remove, image, introduction) goes to the lane of the contact or group.
- **Nothing links two contacts.** Each driver mints its own identity and
  each contact its own keys, so a person who is a contact on both networks
  is two contacts with two pseudonyms. Activity with one makes no traffic on
  the other network and no event that names the other contact, its ref or
  one's own identity there (`test/engine/two-drivers.test.mjs`, both with
  distinct fields and with one prefix). The lanes share the engine's one
  queue, so the order and timing of handling across networks is a local
  matter: nothing the engine sends on one network depends on what arrives on
  another.
- **Default driver.** Without `transport`, an add, invitation, link or
  address goes to the first switched-on, running driver (build order, which
  is `brand.drivers` order) that has the capability the call needs
  (`addById`, `invite`, `address`), else the first running one, which
  refuses with the usual words. Accept and decline without `transport` take
  the first running lane whose `normalizeRequest` names a request it holds.
  A given `transport` that is not a switched-on driver is `NO_SUCH_NETWORK`
  in the engine and `invalid network` in the host; one that failed is
  `NOT_RUNNING`. `brand.policy` plays no part in this.
- **Own Tox ID and address.** `myToxId()` without `transport` takes the
  first running lane with `addById` and refuses with `NOT_RUNNING` when none
  runs; it never falls back to another lane, whose `address()` would be
  another network's address shown under "My Tox ID". With two drivers,
  `chat:overview` asks `myToxId(id)` of the running `addById` transport from
  `e.transports()` and leaves `myToxId` out when there is none, so the
  overview still answers while Tox has failed. The renderer sets
  `state.ownId` from `myToxId` being a string alone, shows the own-ID
  paragraph of the empty conversation only when it is set and the build has
  one network ("Renderer"). The add dialog of each transport with `address`
  and without `addById` offers that address as "My <label> ID" and passes
  the transport to `chat:address`. A one-driver build keeps its rule: the
  own ID when the driver has `addById`, the sidebar "My address" when it has
  `address` without `addById`, and no `transport` on the call.
- **Capabilities.** A one-driver build's `chat:overview` and host answers
  have no `transports`, and `transport` is left out of contact views and
  requests. A build with more than one driver (switched on or not) shows
  them, and its `capabilities` are the union of the switched-on drivers' (a
  channel is offered when some network has it). Gating is then per driver: a
  channel given a `transport` is gated by that driver's capabilities in the
  host, and the engine refuses per contact (reactions, images, media kind,
  maximum glyphs, delivery mode, handshake carrier) by the contact's driver.
  `image:fetch` answers in the shape of the contact's driver's `media`; an
  oversized-image warning states the contact's driver's cap.
- **Image caps over two drivers.** Every build-wide image bound is the
  largest cap over the brand's drivers (`largestImageMaxBytes(drivers)` in
  `src/engine/media.js`): the Android dispatcher's request cap, the renderer
  brand's `imageMaxBytes` (the launcher's `brandModuleOf(brand, drivers)`),
  the host's first check and the terminal's `terminalImageMaxBytes`. Taking
  the first driver's cap instead would hold Tox contacts to SimpleX's size
  in a SimpleX-first build. The contact's own cap still holds on send, in
  three places: each `chat:overview` `transports` entry carries its driver's
  `imageMaxBytes` and the renderer prepares an image by the contact's entry
  (`imageLimitsOf(c)`); the host refuses bytes over the contact's driver's
  cap ("The image is too large for this contact."); and the engine's lane
  refuses them (`TOO_LARGE`) and warns `OVERSIZE_IMAGE` on a peer's
  announcement over its lane's cap. A one-driver build uses its driver's cap
  everywhere. Tests: `test/engine/two-drivers.test.mjs`,
  `test/desktop/host-two-drivers.test.mjs`,
  `test/desktop/renderer-brand.test.mjs`, `test/android/run.test.mjs`.
- **Proposing a member.** `group:propose` with two introduction kinds
  running takes a link when one is given, else an address; the engine checks
  it by the group's driver.
- **A driver error marked fatal.** A `start()` or `stop()` error with
  `fatal: true` is never treated as one lane's failure. `Engine.start`
  rethrows it whatever the number of lanes, `startEngine` stops the lanes
  that started, and a fatal error from a `stop()` is rethrown once every
  lane was stopped (it wins over another lane's error). The host
  (`createDesktopHost({ endProcess })`, default `() => process.exit(1)`)
  stops tor and locks the session first, then calls `endProcess`: in `begin`
  for a start, in the lock and in New Identity for a stop. The terminal
  locks, then `exitWith` calls `process.exit(EXIT.ERROR)`. On Android the
  Node process ending ends the app process (`NodeRuntime.kt`). These calls
  must not depend on which PIN was typed, and they must write no file and
  add no timer (`test/engine/fatal-driver.test.mjs`,
  `test/desktop/host-fatal.test.mjs`). A connection that emits `error` while
  running and whose stop then fails fatally is not covered: neither the Tox
  nor the SimpleX driver emits `error`.
- **A close that failed.** A `start()` or `stop()` error with `code:
  'closeFailed'` is not fatal. The lane fails like any other;
  `engine.closeFailedLanes()` lists the lanes it happened on at start, and
  a rejected `engine.stop()` carries `network`. The host sends the warning
  `DRIVER_CLOSE_FAILED` once, after the unlock or after the lock ("A
  network did not close cleanly. Restart the app before using it again.").
  Like `DRIVER_FAILED` it names no network.
- **A driver that fails.** One that throws in `start` or `reconcile` is
  stopped and marked not running; the others start, and the host sends one
  warning after the unlock ("A network could not start or stopped working.
  Lock and unlock to try it again."), which names no network and says
  nothing a locked screen would not (the error's text is not shown). If
  every driver fails, `startEngine` throws; with one driver that is what any
  failed start does. A connection that emits `error` later (a crash) is
  stopped the same way: `DRIVER_FAILED` once, `online` recomputed,
  `presence` false for its reachable contacts, unconfirmed sends requeued;
  its contacts stay, their sends queue in memory, and the other lanes go on.
  A failed lane's `snapshot` is not saved at stop: the identity stays as
  unlocked, and the next `reconcile` restores the peers from the vault, so
  nothing is lost. A driver that throws on send fails only its own contacts'
  sends (retried or kept as each mode does), and one whose peers never
  become reachable keeps only its own contacts waiting. A driver call that
  never returns would hold the shared queue; the contract requires calls to
  settle, and the engine puts no time limit on them.
- **Switched off.** Its contacts are listed (offline, not ready) and kept;
  calls to its network are refused; `reconcile` of another driver never
  sees them.
- **Groups stay on one network.** A group record carries its network as
  core's `transport`, set locally and never from a peer's frame.
  `createGroup(name, invitePolicy, transport)` stores the lane `#pickLane`
  gives for `transport` (`NO_SUCH_NETWORK` for one the build lacks or has
  switched off, `NOT_RUNNING` for one that failed); without it, a
  one-network build stores its one driver, and a build with more than one
  leaves it unset until the first invitation (the renderer's per-network
  buttons and the terminal's `/group new <network> <name>` pass it). Host
  `group:create` takes `transport`, checked against the running driver ids
  as the other per-network channels are (`invalid network`, no group made).
  The group's network is the stored one, else (an older group record) that
  of its first bound member, else none: `inviteToGroup` on a group with none
  stores the invited contact's primary network before the invitation goes
  out. An invitation that arrives stores the lane it arrived on; a second
  invitation to a group already held is core's `INVITE_DUPLICATE` and
  changes nothing, and accepting an invitation that was stored without a
  network stores the derived lane. These writes emit no second `group`
  event. A contact joins when any of its routes (`#routesOf`) is on the
  group's network: inviting or proposing one with none is refused with
  `CROSS_NETWORK` ("A group stays on one network; that contact is on
  another."). A group frame that arrives on another lane than the group's
  network is dropped with the group warning `CROSS_NETWORK`. Accepting an
  invitation, introductions, re-introduction at start and expected-member
  requests all use the group's driver and its `groupIntroduction`, so an
  address or link from one network is never tried on another. Member rows
  show the group driver's fields and reachability for a member on its
  network. `groupInvitePolicy` is one setting for every network.
- **Joining a group is the consent for group traffic on its network.** Group
  frames to a member go on the group's network whatever that contact's 1:1
  "Send over" choice (`routePolicy`) is: a contact added on SimpleX who
  accepted a Tox route and joins a Tox group gets its frames on Tox while
  their messages stay on SimpleX. The invite dialog says which network a
  group uses (`groupNetworkWords`). If "Send over" were ever to cover group
  frames too, the invitation check would also have to require a policy that
  allows the group's network.
- **Duress.** Every unlock must mint and write every driver's record,
  whichever PIN was typed and whichever networks are switched on, and the
  engine must add no write on unlock or start, with one driver or two
  (`two-drivers.test.mjs`, "with two drivers engine start adds no slot write
  to an unlock").
- **Front ends.** The renderer and terminal gate each contact by its own
  network and pass `transport` where the network is known ("Renderer" and
  "Terminal", "Two drivers"). Group views carry `transport`, the group's
  network (`null` for a group with none yet), left out by a one-driver host.
  Labels, the network choice and the switches screen: "Network labels,
  choice and switches screen".

Tests: `test/engine/two-drivers.test.mjs` (both fakes, so both delivery
modes, in both build orders) and `test/desktop/host-two-drivers.test.mjs`.

## Two routes

One contact can be reached over two drivers. Interfaces:

- Contact fields: `routes` (the driver ids beyond `transport`, which stays
  the primary), `routePolicy` (`ROUTE_POLICIES`: `'tox'`, `'simplex'`,
  `'auto'`), `pendingRouteOffer` (`{ transport, address }` as core's
  `decodeRouteOffer` gives it) and `outgoingRouteOffer` (this side's open
  offer: `{ transport }` for one by address, `{ transport, fields }` for one
  by link). The second driver's own fields (`toxPublicKey`…,
  `simplexContactId`…) sit beside the first's.
- `startEngine({ routePolicyDefault })`, default `DEFAULT_ROUTE_POLICY`
  (`'simplex'`); a contact without a stored `routePolicy` takes it at read
  time, so nothing is written for it. The host and the terminal pass
  `brand.policy.routePolicyDefault`.
- `offerRoute(contactId, transport)`, `acceptRouteOffer(contactId)`,
  `declineRouteOffer(contactId)`, `withdrawRouteOffer(contactId)`,
  `setRoutePolicy(contactId, policy, { consent })`, each returning the
  contact view. Views have `routes` (primary first), `routePolicy` and
  `routeOffer` (`{ transport }` or `null`; the address is never in a view).
- Events `routeOffered { contactId, transport }` and `routeAdded {
  contactId, transport }`; `sent` and `message` have `route` (driver id),
  and `send()` returns `route` (`null` while queued).
- Warnings `BAD_ROUTE_OFFER` and `ROUTE_OFFER_REFUSED`, each with
  `contactId` and no text.

### Which lanes carry a contact

The primary and every id in `routes` that the build has. `routes` is stored
rather than derived from which driver's `refOf` finds fields, because two
drivers may read the same fields (one test runs both fakes with one prefix)
and a contact must never appear on a lane it did not join. A route whose
driver is not in the build is ignored, as an unknown `transport` is.

### The offer is held like a key change

`offerRoute` needs a complete handshake and no waiting key change; it makes
a fresh `createInvitation()` on the offered driver, stores its fields and
the route on the offerer's contact (the invitation is pending until the peer
connects), and sends core's `ro1` frame through the sealed channel, kept out
of history. On the other side the frame is decoded only after the message
opens under the contact's key, so a stranger cannot offer and a forged or
altered frame is `UNDECRYPTABLE`; an unsealed one is `UNSEALED_MESSAGE`. A
frame core refuses is `BAD_ROUTE_OFFER`; one for a driver the build lacks,
that is not running, has no invitations, or that the contact already has (or
whose fields it already holds) is `ROUTE_OFFER_REFUSED`; a replayed copy is
ignored. An offer before the handshake completes is `UNDECRYPTABLE`: core
opens a message only with the peer's key and both KEM secrets, which is what
`isHandshakeComplete` checks, so no frame of any kind decodes earlier and
the engine needs no second check (the test clears a KEM secret behind the
engine and sees that warning). Otherwise it is stored as `pendingRouteOffer`
and `routeOffered` fires. Nothing runs on the offered driver until the user
calls `acceptRouteOffer`, which runs `connect` with the held address and
spreads the returned fields. The engine never answers an offer by itself,
except a relay offer under `acceptSimplexOffer: 'auto'` (below); a later
offer replaces a held one. Declining only clears it and sends nothing, so
the offerer learns nothing from a decline (its pending invitation simply
never links). `routeAdded` fires on both sides when the new driver first
reports `linked` for the contact.

### An offer waits, and can be cleared

Without a way to clear it, an offer whose accept failed on the other side
would show the offerer a connection that does not exist, and the peer's own
offer would be refused because the contact "already has that route". A link
offer (`createInvitation`) also sets `outgoingRouteOffer: { transport,
fields }`, `fields` being the names of the driver fields the invitation
stored. The contact view's `routes` lists the primary and each route whose
driver has linked the contact, so a route that only has a pending invitation
is not shown as connected and gives no route picker; the front ends show the
open offer as "Offered, waiting". `#onLinked` clears `outgoingRouteOffer`
when that driver links. `withdrawRouteOffer` ends a stuck offer: while the
driver has not linked the contact it nulls the stored fields and removes the
route, so a new offer can be made at once; the dropped invitation is not
told to the network and simply never links. A peer's offer for the network
we have an unanswered link offer on replaces ours: the engine drops our
invitation as a withdraw does, then holds theirs as any offer (the user
still accepts or declines it). An offer by address is cleared by its answer.

### What the offered route carries

Messages from `send` may take any route. Handshake records, image frames and
reactions stay on the primary (their queue entry is pinned to it): the
carrier and media kind are the primary driver's, and a second route never
replaces or bypasses the safety number. A group frame is pinned to the
group's network, which may be the second route ("Two drivers"). `#drain`
takes an entry's lane from its `pin` and only an unpinned entry from
`#sendLane` (the policy), so the narrowest override is a `route` option on
`#queueText` that sets the pin; nothing else in the send path changes. A
frame pinned to a route that is not reachable stays queued for it, like a
1:1 message under a one-route policy, and is never moved to the other route;
while it waits it holds the entries behind it in that contact's queue, as
any pinned head does. A handshake that arrives on the second route is
ignored. `presence`, `ready` and `connected` come from the primary lane
only. A second lane with `presence` emits `routePresence { contactId }` when
it gains or loses the contact, and the view has `onlineOnSecondRoute: true`
while it reaches them. The desktop and Android dot is the only reader:
the words, banners and calls still follow the primary.

### Send policy

Among the routes whose driver has linked the contact (`refOf` set) and is
running: `'tox'` or `'simplex'` sends on that route only and waits while it
is unreachable; `'auto'` takes the first route whose driver has `presence`
and reaches the contact now, else the first `storeAndForward` route (Tox
while reachable, else SimpleX). A policy naming a route the contact lacks,
or a contact with one linked route, sends on what it has. Chunks are split
at send time by the chosen driver's `maxTextBytes`. `auto` uses the
reachability the driver already reports and adds no probe or signal, because
the app does not report what a person is doing. Switching lanes is driven by
events: a route going unreachable requeues the sends it had not receipted
and flushes, so `auto` resends them on the other route; a route coming back
flushes again.

### A receipt that doesn't come

Tox can report a contact reachable while its messages don't arrive, and then
nothing above moves them: sends would sit on Tox, sent and never delivered,
until the peer turned Tox off. So under `auto`, an unpinned send on a route
without store-and-forward starts a `RECEIPT_FALLBACK_MS` (10 s) timer when
the contact also has a linked store-and-forward route. With no receipt by
then, that send is requeued at the head of the queue pinned to the
store-and-forward route (SimpleX), as a lost route would requeue it, and the
old receipt key is dropped. Later sends still try Tox first. A copy that Tox
delivers late is dropped by the receiver as a wire already accepted on the
other route ("Duplicates"). A fixed `tox` or `simplex` policy never falls
back. Every path that drops a receipt key (`#dropReceipt`) also clears its
timer. Why 10 s: a Tox receipt over Tor takes about a second, and toxcore
keeps reporting a peer that vanished (its tor or network gone, no goodbye)
connected for about 30 s, accepting and losing every message sent in that
window; the `down` that ends it requeues them, but only after the window. 10
s moves them to SimpleX while the window is still open.

### Duplicates

Each contact remembers the digest of every accepted wire
(`MAX_ACCEPTED_REMEMBERED`) and the route it came on, on direct lanes as
before and on every lane once the contact has two routes. A wire already
accepted on the *other* route is dropped before decoding, silently, so a
requeued resend is shown once and raises no `REPLAY`. A copy on the same
store-and-forward route still reaches the replay check, as with one route;
after a restart the memory is empty and the replay check catches every copy.

### Receipts

The receipt key carries the lane id and the outbox entry records the route
it was sent on (`sentOn`), so a receipt on the other route is ignored and
requeueing on one route's loss touches only that route's unconfirmed sends.

### Identity classes

A Tox identity is one for all contacts and a SimpleX identity is one per
contact. One contact may join the two, and no driver declares a class, so
the `crossClassContacts` policy has nothing to refuse.

### Route state and unlock

Route state lives in the contact record, written only by a user's call or a
driver event after start. An unlock must not read or write it, and engine
start must add no slot write for a two-route contact (`two-routes.test.mjs`,
"with a two-route contact engine start adds no slot write to an unlock").

### Offering a route by address

A driver with `addById` and no `invite` (Tox) is offered by address:
`offerRoute` sends `ro1` with the offered lane's own address (never the
default lane's), queued like the invitation offer, stores
`outgoingRouteOffer: { transport }` and calls nothing on the driver;
`routes` is unchanged until the answer. The acceptor's `acceptRouteOffer`
checks that no other contact holds the offered key, runs `addById(address, {
accepting: true })`, adds the route and sends its own address back as the
answer, a `ro1` pinned to the primary (the new route does not reach the peer
yet, so an answer under policy `tox` would wait on itself). `routeAdded`
fires on both sides when the route is added, not on `linked`, which
`addById` never reports.

### Why both sides add without a request

In the pinned toxcore a friend added with `tox_friend_add_norequest` is
never sent a friend request, and two peers that add each other that way
connect; a key neither side has added is refused. So no friend request is
part of the exchange, and a stranger's request that arrives on the offerer's
Tox lane between offer and answer stays an ordinary request in
`pendingRequests()`: nothing ties a request to the contact. The key bound to
the contact is only ever the one that arrived sealed under the contact's
key.

### The answer

`ro1` carries no answer marker: an `ro1` for a lane the contact has an
`outgoingRouteOffer` for is the answer, and it applies without a second tap,
so crossed offers (both sides offer at once) link once, each side taking the
other's offer as the answer. An answer naming a key another contact on that
lane holds is `ROUTE_OFFER_REFUSED` and leaves the offer out; one with a
stale timestamp (`TIMESTAMP_STALE`) is not applied but held as an ordinary
offer for the user. An `ro1` for a route the contact already has with the
same key is ignored silently (a late copy of the answer); a different key
there stays `ROUTE_OFFER_REFUSED`; an address the driver refuses is
`BAD_ROUTE_OFFER`. With no offer out, an `ro1` by address is held like any
offer.

### Withdrawing

`withdrawRouteOffer(contactId)` clears `outgoingRouteOffer`, for an offer by
link also the pending route, and sends nothing ("This contact has no route
offer out." when none); a later answer is then held as an ordinary offer.
Views have `outgoingRouteOffer` (`{ transport }` or `null`); no address is
ever in a view. An unlock must not read or write it (`two-routes.test.mjs`,
"with a Tox offer out engine start adds no slot write to an unlock").

### Host channels

`chat:offer-route` (`{ contactId, transport }`; the transport is required
and must be a running lane), `chat:accept-route`, `chat:decline-route`,
`chat:withdraw-route` (each `{ contactId }`) and `chat:route-policy` (`{
contactId, policy, consent }`, the policy one of `ROUTE_POLICIES`, the
consent as under "Fall-back consent at the choice") call the engine method
of the same meaning and answer the contact view. They need an unlocked
profile, check the contact id like every chat channel, and are registered in
every build (a one-driver build refuses every transport as "invalid
network"); `preload.cjs` and the Android bridge expose them as `offerRoute`,
`acceptRoute`, `declineRoute`, `withdrawRoute` and `setRoutePolicy`. No
`brand.policy` gate (`offerTox`, `acceptSimplexOffer`) is applied at the
channels: they do what the user asks. `firstFallback` is the engine's
("Fall-back consent at the choice").

### Route events and fields at the host

The host forwards `routeOffered` and `routeAdded` as `{ type, contactId,
name, transport }` (labels through `safeLine`); the renderer refreshes its
contact list on them, as on any event it does not handle itself. In a build
with two drivers, `message` and `sent` events and `chat:history` lines carry
`route` (a driver id, or `null`); a one-driver build leaves the field out,
as it does `transport`. Contact views carry `routes`, `routePolicy`,
`routeOffer` and `outgoingRouteOffer` unchanged through `chat:overview` and
every channel that returns a contact.

### Route of a history line

`history()` lines carry `route`: the lane an incoming message arrived on, or
the lane an outgoing one was last sent on. The engine stores it as the
history entry's `o` field when it saves history and reads `o` back into
`route` when it loads it, so a kept line shows its mark after a restart.
`fitHistory` keeps `o` only as a string of 1 to 16 characters of `[a-z0-9-]`
(every driver id fits) and drops any other value while keeping the entry, so
a stored value never reaches a front end unchecked; `chat:history` still
passes it through `safeLine`. The history record keeps its fixed size
(`HISTORY_RECORD_BYTES`) and its `v: 1`: `o` costs 10 to 23 bytes
(`,"o":"tox"`) per routed entry out of the same budget, so a contact with
two routes keeps slightly fewer lines, and an older reader ignores the
unknown field. Records written before `o` have none, and their lines load
with `route` `null` and show no mark. The field must change no write of an
unlock (`duress-parity.test.mjs`, "routed history entries change no slot
write of an unlock").

### The route mark

On a contact with more than one route, every message line in the renderer
carries the network's label for its `route` (`networkBadge`, class `network
route`; see "Labels, not symbols"), and in the terminal the label in
brackets after the name (`Bob [Relays]: …`). A contact with one route, and a
line whose route is unknown, have no mark. The mark names the network only:
it never ranks the routes or says why one was taken.

### Offering a relay route

The conversation head of a contact whose keys are exchanged, with no key
change waiting and no offer either way, has "Offer relay route" while a
running network with `delivery` `relays` and `invite` is one the contact
does not have yet; the terminal's `/offer-relay [name]` is the same. Both
confirm first in `offerRelayWords` (what the contact gets, then
`DELIVERY_WORDS.relays` unchanged), because the offer hands the contact a
connection the user made. The direct route has its own entry ("Offering a
direct route").

### The accept sheet

For any offer the engine holds (`routeOffer` on the view, so also a Tox
offer to a SimpleX contact), the conversation shows a banner with
`routeOfferWords` and Accept/Decline
(`chat:accept-route`/`chat:decline-route`); the terminal prints the same
lines on `routeOffered` and on `/accept-route`, which asks before it
accepts, and has `/decline-route`. The words say who offered which network,
what the contact will hold (by address: your address on that network, the
one every contact there has; by link: a connection made for this contact
alone), then the brand's `DELIVERY_WORDS` sentence for the offered network
as it is; a Tox offer adds the IP address sentence only outside the Tor half
("Offering a direct route"). Labels are the brand's; names are already
`safeLine`d by the host, and the terminal runs `safeLine` on both. Nothing
is shown, and nothing can be accepted from the terminal, for an offer from a
contact whose handshake is incomplete or whose key change is waiting (the
engine keeps holding it: the view stays as it was), or for an offered
network that is not running.

### `acceptSimplexOffer`

`startEngine({ acceptSimplexOffer })` (`OFFER_ANSWERS`: `'ask'`, the
default, or `'auto'`); the host and the terminal pass
`brand.policy.acceptSimplexOffer`. Under `'auto'` the engine connects a held
offer by itself when the offered lane is a relay network offered by link
(`storeAndForward`, not by address) and no key change is waiting, and fires
no `routeOffered`; `routeAdded` fires on `linked` as after a tap. It is the
engine, not the front ends, so the renderer, Android and terminal behave
alike and an offer that arrives while no window is open is taken too. If
`connect` fails the offer is held and `routeOffered` fires, so the sheet
shows. A by-address (Tox) offer is always held for the user whatever the
policy, because the contact would see the IP address and online state.

### Route added

The renderer adds "<label> route added for <name>." to the conversation on
`routeAdded`, and the terminal prints the same line.

### The policy control

The conversation head of a contact with two or more routes, on a running
network, has a "Send over" picker (`select.route-policy`) whose choices come
from `routePolicyChoices` in `words.js`: one "<label> only: <way>" per route
in the contact's order (primary first), the way being "direct to the
contact" for a `direct` network and "through a relay" for a `relays` one,
then `auto` as "Either: direct to the contact when it can be reached,
otherwise through a relay" (or "Either route" when the routes are not one of
each). The choices are listed in route order, not ranked, and say only what
the network does. Picking one calls `chat:route-policy`; picking the one
already set calls nothing. A one-route contact has no picker. The terminal's
`/route [name]` prints "Messages to <name>: <choice>." and each choice as a
`/route` line; `/route [name] <network|auto>` (id or label) sets it, and a
one-route contact is refused ("<name> has one route."). Labels are the
brand's, through `safeLine` in the terminal. The policy is a contact field
written only by the user's call; an unlock must not read or write it.

### Fall-back consent at the choice

`brand.policy.firstFallback` says whether the app asks before the first
fall-back to a relay for each contact: `'ask'` (Phoenician) or `'silent'`.
The consent is given at the choice, not at the first send, so no message is
ever held for a question. A question at send time would need a held outbox
entry and answers for what counts as the first fall-back, what "no" sets and
what a never-answered question does; at the choice there is nothing to hold.
The model:

- `startEngine({ firstFallback })`, `FIRST_FALLBACKS` (`'ask'`, `'silent'`),
  default `'silent'`; the host and the terminal pass the resolved
  `brand.policy.firstFallback`.
- The contact field `fallbackConsent` (boolean), written by
  `setRoutePolicy(contactId, policy, { consent })`: `'auto'` with `consent:
  true` stores `true`; `'tox'` or `'simplex'` stores `false`, so choosing
  "Either" again asks again; `'auto'` without consent leaves it. Adding a
  second route also stores `true`: the write that adds `routes` carries it,
  in `offerRoute`'s link branch, `#acceptRouteByLink` and
  `#addRouteByAddress`, so both sides of every route add hold it. The user
  has just agreed to both networks, and without it Phoenician's
  `routePolicyDefault: 'auto'` would leave every two-route contact pending.
  It rides in a write a user act already causes, so nothing new is written.
  A Tox offer that is withdrawn or declined adds no route and records
  nothing. The consent is independent of the stored policy: a contact on
  `'tox'` that gains a route keeps `'tox'`, and the front ends still confirm
  a later switch to "Either". `consent` that is not a boolean is refused. An
  unlock must not read or write it (`two-routes.test.mjs`, "the fall-back
  consent survives a restart and no unlock writes it").
- Under `'ask'` a contact on `auto` without the consent sends as
  `'simplex'` does: on the first `storeAndForward` route, even while the
  direct route reaches the contact. With the consent, or under
  `'silent'`, `auto` is as above.
- The view carries `fallbackConsent` and `fallbackPending` (`'ask'`, policy
  `auto`, no consent, two or more routes). A contact whose second route was
  added by an older version, which did not record the consent, has none: on
  `auto`, whether chosen or from `routePolicyDefault`, it is pending and
  sends through the relay until confirmed once. Nothing migrates it, because
  an unlock and the start after it must add no write.
- `chat:route-policy` takes `{ contactId, policy, consent }`, `consent`
  a boolean or absent ("invalid fall-back consent" otherwise).
- Front ends ask only where the overview's `policy.firstFallback` is `'ask'`
  (`fallbackAsked` in `words.js`). The renderer's picker, on "Either",
  confirms with the title "Send over", the "Either" label's own words as the
  body and a "Confirm" button, then sends `consent: true`; Cancel changes
  nothing. A pending contact shows the banner `FALLBACK_PENDING_WORDS`
  ("Messages go through a relay until you confirm.", the relay delivery
  words unchanged) with Confirm, which opens the same confirm. The
  terminal's `/route <name> auto` asks "Messages to <name>: <Either label>?
  (yes/no)" ("Not changed." on no), and `/route <name>` prints the banner
  words with the `/route <name> auto` hint while pending. The words say what
  the network does, rank no route and name no situation.

The route mark shows each message's route under either setting.

### Offering a direct route

Shown only where the resolved `offerTox` (the overview's `policy`) is
`'offer'`; the engine default is `'off'` and Phoenician ships `'offer'`, and
a brand that lists `offerTox` in `userSettings` gets a settings row for it
(`SETTING_WORDS.offerTox`, terminal `offer-direct on|off`), applied at the
next start like every setting. With it on, the conversation head of a
contact whose primary network has `delivery` `relays`, whose keys are
exchanged, with no key change waiting, no offer either way and no route yet
on a running `direct` network that adds by address (`addById` without
`invite`), has "Offer direct route"; the terminal's `/offer-direct [name]`
is the same and is listed in `/help` only while the gate is on (the terminal
reads `storeAndForward` for "relays" and "direct", as `/offer-relay` does).
`offerTox` is a `brand.policy` key fixed by `POLICY_VALUES`, so the
renderer's no-network-name test allows it beside the host's `toxId` field
names. The engine channels are not gated: the gate is in the front ends
because it decides only whether the entry is offered. Both confirm first in
`offerDirectWords`: what the contact gets (your address on that network, the
one every contact there has), then `DELIVERY_WORDS.direct` unchanged and
`DIRECT_ADDRESS_WORDS` ("A contact's device can see the IP address this app
connects from."), because the offerer's own IP address is seen by the
contact once the route links. "The accept sheet" shows the same sentences
for that offer. The IP address sentence is left out in the Tor half: there
Tox runs through Tor on TCP relays with UDP off, so the contact does not see
the address. `offerDirectWords` and `routeOfferWords` take the half (`half:
'tor'` drops it); the renderer passes `state.half`, the terminal the `--tor`
half. A build without halves passes none, connects directly, and keeps the
sentence. `DELIVERY_WORDS.direct` itself does not carry the IP sentence:
everywhere else (the Networks screen, the create list, the add flow, the
terminal and Android's `network_delivery_direct`) the Tor or Direct choice
at unlock already says who sees the address, so only a route offer, which
concerns one contact, repeats it.

### The open offer

While `outgoingRouteOffer` is on the view the conversation shows "You
offered <name> a <label> route. Waiting for their answer." with Withdraw;
the terminal prints the same line, with the `/withdraw-route [name]` hint,
on `/chat` and after `/offer-direct`. The answer applies without a second
tap, so nothing else is shown until `routeAdded` adds its line. Withdraw
confirms in `withdrawOfferWords` and calls `chat:withdraw-route`. It clears
only local state. For an offer by address the contact already holds the
address, so the words say so, and that a later answer comes as an ordinary
offer to accept or decline (the engine holds it). For an offer by link they
say that the link stops working and that a new one can be offered. No front
end ever shows the offerer's address: the view carries only the
transport id.

Tests: `test/engine/two-routes.test.mjs`.

## Network labels, choice and switches screen

How the front ends name the networks, let the user pick one for a new
contact, and switch them on and off. Interfaces:

- `desktop/networkMarks.js`: `networkViews(brand)` → `[{ id, label, mark, terms? }]`,
  one per `brand.drivers` entry in brand order; `networkMarkView(id, mark)`;
  `deliveryOf(driver)` (`'relays'` with `storeAndForward`, else `'direct'`).
- `desktop/marks.js`, served to the renderer at `/marks.js` and importing
  nothing: `markNode(doc, tree)`, `MARK_ELEMENTS`, `MARK_ATTRIBUTES`,
  `isMarkValue`, `SVG_NS`.
- `desktop/renderer/words.js`: `DELIVERY_WORDS`, `DIRECT_ADDRESS_WORDS`, `deliveryWords`,
  `switchWords`, `NEXT_UNLOCK_WORDS` (the terminal imports them too).
- Brand field `networkMarks` (optional): driver id → an SVG string or a short
  text. `rendererBrand` adds `networks` (the views above) to the brand module.
- Brand field `wordmark` (optional, an SVG string):
  `brandMarkTree('wordmark', svg)` parses it through the same allow-list as
  the network marks, and `rendererBrand` adds it as `wordmark` (`null`
  without one). The PIN card and the top bar draw it in place of `glyphs`. A
  font draws some Phoenician letters off the line (Noto's shin starts a
  fifth of the way up), so a brand that wants an even mark draws it. On
  Android a brand sets `bool/pin_wordmark` to true and supplies
  `drawable/pin_wordmark` in its resource folder. PinActivity then shows
  that drawable instead of the `pin_heading` text. The engine's default is
  off, with an empty drawable. The wordmark is at most `WORDMARK_HEIGHT_DP`
  (48dp, the generated drawable's own height) tall rather than filling the
  column's width, which would draw it about 1.5 times as large as on the
  desktop gate, and has a 24dp margin above the title. On the desktop the
  gate draws the mark 3.4rem high and the top bar 1.8rem, each capped in
  width (8.1rem and 3.75rem) so a nearly square mark gets the full height
  and a wide wordmark is held by its width.
- Host: each `transports` entry has `delivery`. Channels `drivers:read` → `{
  drivers: [{ id, on, startedOn, running, delivery }] }` and `drivers:write`
  (`{ switches }`); preload and Android bridge methods `driverSwitches` and
  `setDriverSwitches`. `ONE_NETWORK` is exported.
- Terminal: controller options `networks` (`[{ id, label, delivery }]`),
  `driverSwitches` (`{ read, write }`) and `startedOn`; commands
  `/networks`, `/network <name> on|off` and `/use <name>`; `format.js` has
  `networkSuffix(label)`, `contactRow(c, { network })` and `helpText(caps,
  note, { networks })`.

How it behaves:

- **Labels, not symbols.** The renderer draws every network badge (contact
  row, conversation head, route mark, Networks screen) as its text label,
  never the brand's `networkMarks` SVG: the symbols take room in a narrow
  contact list. The marks are still parsed and checked, and the label still
  comes from an SVG mark's `<title>`, so a brand changes nothing. In the
  contact list the labels sit on a second, smaller line under the name
  (`.contact-sub`, with the not-verified and state tags), so the name has
  the row's full width.
- **Labels only with more than one driver.** The renderer labels when the
  overview has `transports` (a host with more than one driver), the terminal
  when the brand has more than one driver. A one-driver build has none of
  this: no label, no network choice, no Networks button, and the two
  channels refuse with "This app has one network."
- **Where.** The contact row and the conversation head, the group row, group
  head and invitation view (by the group's network), each line of the
  terminal's `/requests`, and the switches screen. A contact on a network that
  is switched off keeps its label: the label comes from the brand, not from
  `transports`.
- **A brand's SVG is parsed in Node and drawn through `createElementNS`.**
  `networkMarkView` takes a strict subset: one `svg` root; the elements
  `svg`, `g`, `path`, `circle`, `ellipse`, `rect`, `line`, `polyline`,
  `polygon`, and one `title` directly under the root; the attributes in
  `MARK_ATTRIBUTES`, with values of letters, digits, spaces and `.,#%()+-`
  and no `url(`; `xmlns` (the SVG namespace only) and `role` are dropped; an
  optional XML prologue. No text outside the title, no entities, comments,
  doctype, scripts, styles, links or event handlers; at most 512 elements, 8
  deep, 64 KB. Anything else throws in `checkBrand`, so a bad mark stops the
  app at launch. The brand module carries the parsed tree as JSON data,
  never markup. The renderer's `markNode` checks every element and attribute
  again against the same lists and builds the mark with `createElementNS`
  and `setAttribute`: no HTML is parsed and nothing is written as HTML. A
  mark with `fill="currentColor"`, a `title` and `path`s under a `g` with a
  `transform` passes as it is.
- **Label text** is the text mark, else the SVG's `title`, else the driver
  id, through `safeLine`, 1 to 40 characters. The renderer puts it in a text
  node and in the badge's `title` and `aria-label`; the terminal prints
  `[label]`, through `safeLine` again.
- **Network choice.** The add, invite and link forms show a select only when
  two or more running networks have the form's capability (`addById` or
  `invite`), with the first in build order chosen (the host's default, "Two
  drivers") and one line per choice saying what it does. The renderer keeps
  the choice in `state.networkChoice` for the session, not in a kept input,
  so a re-render keeps it. The renderer's sidebar opens each form from one
  network's button and fixes it to that network, so that form shows no
  select. In the terminal `/use <name>` (id or label) sets the network for
  `/add`, `/invite` and `/connect`; a chosen network without the command's
  capability refuses in the engine's words instead of falling back to
  another network. Accept and decline keep the request's own network.
- **A contact by ID stays under "+ Add contact".** A Tox ID is permanent and
  global, so it is not offered under "+ Invite a contact", whose words ("It
  works once...") describe a one-time link; each opener maps to one
  capability (`addById` to `chat:add`, `invite` to
  `chat:invite`/`chat:connect`). This is the sidebar of a one-driver build;
  with more networks there is one button per network, as follows.
- **Adding a contact is the same on every network.** With more than one
  driver (the overview has `transports`) the sidebar has one button per
  network with `addById` or `invite`, in brand order: "+ Add <label>
  Contact" (`addNetworkContactWords`, the label from the brand) followed by
  the network's badge (`networkBadge`). It opens a dialog titled "Add
  <label> Contact" with the network's delivery line and its choices. A form
  it opens is fixed to that network: `openContactForm` takes the network, so
  the form shows no network select and `chosenNetwork` returns it. The
  choices follow the capabilities, not the network's name. On a network with
  `addById`, "My <label> ID" shows the own ID as a QR code and text with
  Copy and Share (`showMyId`; nothing is created, no name is asked, and the
  choice is left out while there is no own ID), and "Use Contact Code" opens
  the add-by-ID form. Otherwise "One-Time Code" opens the invitation form (a
  name, then "Make link", then the one-time link's QR code and text) and
  "Use Contact Code" opens the link form. A network with both capabilities
  therefore invites by its ID, because a one-time link would be a second way
  to do the same. A network with `address` and without `addById` also has
  "My <label> ID" for its long-term address, whose hint names the network's
  button and "One-Time Code" (`oneTimeLinkHintWords`).
- **One add-contact window and one call at a time.** Every add-contact
  opener runs through `oneContactFlow`, which ignores a press while a flow is
  open, on any network. The address window opens at once with a spinner and
  "Contacting the <label> relay…" (`contactingRelayWords`), then shows the
  address or the error in the same window; a form shows its wait on its
  submit button. The window can't be closed until the call answers or fails:
  Close, Cancel and the backdrop do nothing until then, so there is never a
  wait without an indicator, or a result that arrives after its window has
  gone. The call isn't cancelled instead because libsimplex can't take a
  request back, and an invitation could still be made. The app sets no limit
  of its own: libsimplex gives up on a relay that doesn't answer (22.5 s
  measured for an address, an invitation and a connect, direct and through a
  SOCKS proxy).
- **No add-contact call before Tor is up.** Until the bundled Tor has
  bootstrapped, libsimplex refuses a link at once with `BROKER NETWORK`. The
  buttons that reach a network (the add-contact openers, a contact form's
  submit, Accept on a request or a route offer) are disabled while
  `canReachNetwork()` is false: no network connected, and tor starting,
  stopped or failed, or nothing answering at the proxy. Both networks'
  openers follow it, because they share the route. Decline stays enabled.
  No text explains it: the status line already says "Connecting to Tor…"
  or "Not connected to Tor". The
  10 s overview poll enables them again, together with that line, or an
  `online` event does when a network connects first. A direct route has no
  bootstrap, so nothing is disabled there. A form reopened with a scan
  during startup (Android) keeps its code, and its submit waits.
- **Use Contact Code: Scan QR or Enter Manually.** Where the native scanner
  exists (`state.nativeScanner`, the Android shell), Use Contact Code opens
  a second dialog with "Scan QR", "Enter Manually" and Cancel
  (`useContactCode`). Both open the network's form first (the add-by-ID form
  or the link form, fixed to the network chosen by the button); Scan QR then
  calls `openScanner`, and the scan event fills that form's code field
  through `applyScan` (the 2048-character cap, focus, nothing more), so
  nothing connects until the user submits the form. Opening the form before
  the scanner is what ties the scan to the chosen network: only that
  network's form is open to receive it, and a scan that arrives after the
  form is closed finds no target and sets nothing. Without a scanner
  (desktop) Use Contact Code goes straight to the form: a dialog with one
  choice would be a tap that does nothing. A form opened from a network's
  button shows no "Scan a code" button, since Scan QR replaces it; a
  one-driver build keeps its openers and the form's "Scan a code". The forms
  keep their words: the add-by-ID form still says "Send request", because
  that network sends a request the other person accepts. The terminal has
  `/add`, `/invite` and `/connect` instead. While a switched-off network has
  `addById`, the sidebar shows one muted line in place of its button: "To
  add a contact by their <ownId>, switch <label> on in Networks. A change
  takes effect the next time you unlock." (`addByIdOffWords`, ending in
  `NEXT_UNLOCK_WORDS`, since a Networks change applies at the next unlock).
  The host's overview carries `switchedOff: [{ id, capabilities }]` (from
  `laneState`'s `switchedOff`, with `hostCapabilities`), in both the running
  and the no-network answer, only in a build with more than one driver. A
  one-driver build has no `switchedOff` and no line. The line names the
  network through its brand label only, so it names no network in
  `words.js`.
- **Words** (`words.js`), what each network does: "Direct connection:
  messages go between the two devices over the network's peer-to-peer
  routing, so both need to be online." and "Relays: messages are held on
  relay servers until the other device collects them, so the other person
  does not need to be online." They make no promise, use no secrecy language
  and name no situation; `test/desktop/network-marks.test.mjs` refuses the
  banned and promise words in them and in the status words. The sentence
  about the IP address (`DIRECT_ADDRESS_WORDS`) is only in a route offer
  ("Offering a direct route").
- **The switches screen's look.** One `.network-card` per network: a
  `switchRow` (the same helper and look as the gate's Tor row: "<label>: On"
  in green or "Off" in red in a fixed width, then the switch, 10px above and
  below), then `deliveryWords(delivery)`. `switchWords(d)` shows only while
  the saved choice and the running state differ ("Starts the next time you
  unlock.", "Stops the next time you unlock.", "On, but it is not
  running…"), because the On/Off word already says the steady state.
- **The switches screen exists only after unlock.** `drivers:read` and
  `drivers:write` answer `locked` before an unlock and after a lock, so the
  PIN screen shows no network and asks about none. The renderer's Networks
  button is in the top bar, which is drawn only after unlock (and has no
  such button in the Tor half, which connects to every network); the
  terminal's commands run only in an unlocked session. The brand module,
  which the PIN screen loads, does list the brand's networks: it is the
  product's own data, the same for every install, and not about this device;
  the renderer shows none of it before unlock.
- **The first-run choice.** Before any profile exists, nothing about the
  device exists either, so the create screen may list the networks.
  `app:state` carries `networks: [{ id, on, delivery }]` (`on` from the
  saved set, the brand default when no `drivers.json` exists) only while
  `hasProfiles` is false or the create permit is set ("New Identity"), and
  only in a build with more than one driver; the front end takes the labels
  from `BRAND.networks`, as the switches screen does. The unlock screen
  never shows it. The choice reaches the host as `profile:create`'s
  `switches` ("Driver switch", "When it is written"); Android's
  `dispatch.js` passes the JSON argument's `switches` beside the PIN pair,
  which comes only from the secret. The host's running set, capabilities,
  image limits and group introductions come from one `laneState(switches)`
  (a frozen object held as `lanes`), computed at construction and again from
  `savedSwitches` in every `begin`, so a first-run choice starts at once.
- **The create screen's network list.** The renderer's create gate draws the
  list only when `app:state.networks` has more than one entry, so the unlock
  gate, which `start()` picks when `hasProfiles` is true, never gets one. It
  is a "Networks" button, as in the unlocked top bar, with the footer
  `CHANGE_LATER_WORDS` beside it, and no switch of its own on the screen.
  The button opens the same sheet as the switches screen (one switch per
  network: label, `deliveryWords(delivery)`), pre-set from `on`; Save keeps
  the choice in the form and Cancel drops it. The footer is
  `CHANGE_LATER_WORDS` ("You can change this later in Networks."); the words
  are the shared `DELIVERY_WORDS`, so the list ranks nothing and promises
  nothing. `createProfile` sends `switches` with every network's switch;
  without a list it sends no `switches` and the host writes the saved set,
  which is the brand's defaults on a new device. The terminal asks before
  the PINs, only when no profile exists (a `--new-profile` beside an
  existing one asks nothing) and only in a build with more than one driver:
  the same heading, then for each network that is off in the read switches
  its label and delivery words and a `y/N` question (empty or anything but
  `y`/`yes` keeps it off), then the footer. The answers replace the read
  switches before the running set is computed, and `createProfile` writes
  them. The Tor / Direct choice is a row of its own above the list.
- **The Android create screen.** `PinActivity` draws the same list natively,
  between the PIN fields and the button: heading `networks_heading`, one
  switch row per entry of `app:state.networks` (pre-set from `on`) with
  `network_delivery_direct` or `network_delivery_relays` under it, and the
  footer `networks_change_later`. The four default strings are `words.js`'s
  words, word for word (`test/android/stage.test.mjs` compares them); a
  brand that overrides them in `brandResDir` keeps them in step with what
  its desktop screen says. The list is filled only for the create form and
  when the array has more than one entry, and is hidden while starting or
  working. Create sends `{"switches":{...}}` as the JSON argument; the PIN
  pair still travels only in the bound secret. `onResume` rebuilds the list
  from `app:state` each time, and the notices switch's permission dialog
  pauses and resumes the activity, so each switch records the user's tick in
  `networkChoice` (by network id, in memory only) and a rebuild applies it
  before the `on` default; the default applies only to a switch the user has
  not touched. Nothing is written before the profile exists. Kotlin has no
  brand module, so the labels come from Node: `runAndroidNode` hands
  `createDispatcher` a `networkLabels` map from `networkViews(brand)` (the
  same mark titles the renderer shows, already through `safeLine`), and the
  dispatcher adds `label` to each `app:state.networks` entry, the id when
  the brand gives none. The labels are set as view text, never as HTML. The
  Tor / Direct choice is its own selector ("Android shell").
- **`drivers:write`** takes a boolean for every driver of the build and
  nothing else (a missing, unknown or non-boolean entry is `invalid network
  switches`) and writes them all with `writeDriverSwitches`, so the file
  keeps its size. It is serialised with the host's other writes. The
  terminal's `/network` reads the file and writes it whole with one value
  changed. A write with every network off is allowed ("Driver switch"); the
  screen stays reachable after that unlock.
- **A change takes effect at the next unlock.** The engine cannot start or
  stop a lane while it runs, so a saved change waits for the next engine
  start, and that start is the next unlock, not the next process. The host
  keeps the saved set in memory (`savedSwitches`: read before the PIN at
  construction, then changed by `drivers:write` and a first-run choice) and
  `begin` computes `lanes = laneState(savedSwitches)` at every unlock and
  creation; the terminal reads `drivers.json` again after `/lock`, before it
  asks for the next PIN. The screen says "A change takes effect the next
  time you unlock." (`NEXT_UNLOCK_WORDS`) and shows each network's state
  with `switchWords`: "On.", "Starts the next time you unlock.", "On, but it
  is not running. Lock and unlock to try it again.", "Stops the next time
  you unlock.", "Off." The half is not a switch: it is chosen at each unlock
  (the front end's selector or the `--tor` flag), and the Tor half ignores
  the switches.
- **What an unlock starts** is the saved set, so a user who turns Tox on
  gets it after "Lock" and an unlock, with no restart. The set must not
  depend on which PIN was typed: every unlock runs the same `begin`, which
  takes the set from the in-memory `savedSwitches`, settled before the PIN
  was typed. An unlock must never write `savedSwitches` or `drivers.json`,
  and the session layer (identities minted, records opened, slot writes)
  must never look at the switches. The answers, lanes, capabilities, events
  and renames of an unlock must not depend on the PIN either. Tests:
  `test/desktop/host-switches.test.mjs` ("an unlock after a save starts the
  saved set and leaves drivers.json as it was, under either PIN") and
  `test/session/duress-parity.test.mjs` ("an unlock starts the saved network
  set, not the one the host started with"). A creation without a choice
  writes the saved set, not the started one, so a second profile's creation
  keeps a change saved since launch.
- **Untested: a native library started late.** A process that ran only
  SimpleX can start toxcore (or the reverse) for the first time at a later
  unlock. Whether libsimplex or toxcore starts cleanly in a process that has
  already run without it is not covered by any test here (the fake drivers
  have no native state); only a run on a device shows it. If it failed
  there, the fallback would be a "Restart now" button after a save (Electron
  `app.relaunch()`, an Android process restart).
- **A driver whose `create` refuses** (a missing native library) stops the
  app at launch; the screen does not list it as unavailable. Every unlock
  must write every driver's record, whichever PIN was typed, and a profile
  run without one of its drivers would leave that driver's record out of the
  session's slot write. A device without a network's library gets a build
  that leaves the driver out.
- **Android reads `drivers.json`** (`readDriverSwitches` in
  `android/node/run.js`), so the screen's writes take effect there too.
- **`delivery`** comes from `storeAndForward`, a capability, not a network
  name; the host still names no network.
- **Contact row badges.** The contact row draws its pills with
  `contactBadge(id, c)`, one per route; every other place uses
  `networkBadge(id)` (the conversation head, also one per route, group rows
  and the route mark). Three rules:
  1. The pill's text is the network's label, so the name reads without
     hovering.
  2. The pill has class `keyed`, drawn in `--accent` with an `--accent-dim`
     border, only when `handshake === 'complete'`. A pending handshake keeps
     the plain dim pill. Colour is never the only signal: `title` and
     `aria-label` say "<label>, keys exchanged" or "<label>, waiting for
     their key".
  3. `verifiedCheck(c)` follows the contact's name only when `verified ===
     true`, `handshake === 'complete'` and not `keyChangePending`: a waiting
     key change is a warning, not a check (the engine clears `verified` when
     the key changes). It is an SVG tree (`CHECK_MARK`) built by `markNode`,
     not a text glyph, so it follows `--accent` and needs no font;
     `role="img"`, `aria-label` "Safety number verified". "Verified" says
     what the user did and promises nothing.

  With one network (no `transports`) there is still no pill, but the check
  shows when verified: it is about the contact, not the network. `--accent`
  (#c9a14a) on `--surface-2` (#20262f, the active row) is about 6.3:1; the
  dim pill (`--text-dim`) about 5:1.

Tests: `test/desktop/network-marks.test.mjs` (the parser, `checkBrand`,
`markNode` against a forged tree, the words), `test/desktop/renderer-networks.test.mjs`
(the PIN screen shows no network; the create gate's list before the first
profile; marks on contacts and chats; the choice in the forms; the switches screen writing every network; a one-driver build
unchanged), `test/desktop/host-switches.test.mjs` (the channels: locked,
one-driver, strict input, the file's size, the first-run choice),
`test/android/dispatch.test.mjs` (the choice through the dispatcher) and `test/terminal/networks.test.mjs`
(labels, `/use`, `/networks`, `/network`, one network, and `runTerminal`
writing `drivers.json`), `test/terminal/switches.test.mjs` (the first-run
questions).

### Conditions of use of a network's servers

SimpleX's preset servers are run by SimpleX Chat Ltd and InFlux Technologies
Limited (Flux), under SimpleX's conditions of use
(https://github.com/simplex-chat/simplex-chat/blob/stable/PRIVACY.md).
The app shows a one-line notice with the address wherever a profile turns
SimpleX on. The privacy policy on phoenician.chat names the same operators
and links the same text; a change to one changes the other.

- `src/text/networkTerms.js`: `NETWORK_TERMS` (driver id → `{ operators,
  address }`; only `simplex`), `TERMS_LINK_WORDS`, `networkTermsText({ label,
  operators })` (the one shared sentence) and `networkTerms(id, label)` →
  `{ text, link, address }` or `null`. The data is keyed by driver id, like
  `ROUTE_POLICIES`, and not a brand field: every brand that runs the SimpleX
  driver uses the same preset servers, so a brand can't leave it out. The
  sentence names the network only through the brand's label.
- `networkViews(brand)` adds `terms` to a network that has them, so the
  renderer (`BRAND.networks`), the terminal and the Android dispatcher read
  one source; the renderer still reads no network name.
- Renderer: `termsNote(id)` (`data-note="network-terms"`, `data-id`) under
  the network's switch in both Networks dialogs (the create gate's and the
  unlocked one), shown while the switch is on and following it as it is
  turned on or off; on the create gate, one note per network the profile
  will start with (the picked ones, or every network of a one-network brand).
  The link is a button (`data-action="network-terms"`) that opens the About
  address dialog (`ABOUT_WORDS.openInBrowser`, the address as copyable text):
  the window loads no web pages, so the address is copied and opened in a
  browser.
- Android: the dispatcher adds `networkTerms` (`[{ id, text, link, address
  }]`) to a locked `app:state`. PinActivity's create form shows each one under
  the network switches while that network's switch is on (always with one
  network), the address as selectable text. The unlocked Networks screen is
  the renderer's.
- Terminal: at create, after the half lines, the notice and `Conditions of
  use: <address>` for each network the profile starts with; `/network
  <name> on` prints the same two lines after the switch line.

Tests:
`test/desktop/renderer-network-terms.test.mjs`,
`test/desktop/network-marks.test.mjs`, `test/android/dispatch.test.mjs`,
`test/terminal/networks.test.mjs`.

## New credentials and the unlock field

A credential is a PIN or a passphrase. This section says what a new one must
be, where that is checked, and how the unlock field takes either.

- **The key derivation.** Core's Argon2id change (core `REFINEMENTS.md` §31)
  made a profile store its parameters: one made or changed since then has
  `security.kdf`, and one without it is an older form (PBKDF2) that still
  opens. The session passes the whole `security` record to `scanProfiles`
  and `deriveUnlockVaultKey` and never calls `hashPin`.
  `test/fixtures/profile-pbkdf2/` is a profile of the older form with the
  PINs `1234` and `4321`, without its image cell file;
  `duress-parity.test.mjs` and `host.test.mjs` open copies of it with both
  PINs and check the writes and the stored `security` record.
- **The rule for a new credential.** A PIN of at least 6 digits
  (`MIN_NEW_PIN_LENGTH`, exported by `desktop/host.js` and declared again in
  `CredentialInput.kt`), or a passphrase of at least 8 characters (core's
  `MIN_PASSPHRASE_LENGTH`) that passes the strength rule below. The rule
  must be the same for every credential a user sets, the Wipe PIN included:
  length, kind and strength must not depend on which one it is.
  `NewCredential.problem` therefore takes no argument that says which
  credential it checks, and the create form, the PINs screen and the re-key
  all call it. The engine doesn't call core's `validateDuressPassphrase`,
  and must not start to. The rule applies where a credential is set: the
  create form (first run and after New Identity, both `PinActivity`) and
  `NormalPinActivity` and `DuressActivity`, per credential, so a profile's
  normal and duress credentials may be of different kinds. Core's
  `MIN_PIN_LENGTH` (4) is unchanged and no unlock checks a length, so an
  older profile's 4-digit PINs keep opening it. Nothing prompts for a
  change; `NormalPinActivity` and `DuressActivity` show one line
  (`new_credential_note`), and must show it for every profile.
- **Where it is checked.** On Android a credential reaches Node only after
  `HardwareKeys.bindPin`, as 64 hex characters, so the host cannot see its
  length or kind: `NewCredential.problem` in `CredentialInput.kt` checks the
  length and the confirmation on the typed bytes before binding. The host
  repeats the 6-character floor for `profile:create` and for the new
  normal and new duress credential of `profile:change-credentials` (refused
  before the current credential is looked at, so the refusal says nothing
  about it); on a device that check always passes and it is there for a
  caller that sends typed text, as the tests do. `profile:new-identity`
  takes the profile's existing credential and checks no length; the create
  that follows it is `profile:create`.
- **The strength rule on Android differs from the desktop's.** The desktop
  gates a new passphrase on core's zxcvbn score. Android does not: zxcvbn
  runs in Node, so the typed passphrase would have to reach Node before
  `HardwareKeys.bindPin` and be decoded to a JavaScript string, which cannot
  be wiped and stays in the heap of a process that outlives a lock. A scorer
  in a `worker_threads` worker that is ended after each call would avoid
  that, but no Node code in the engine uses a worker, and it has not been
  tried whether the embedded libnode (`android/scripts/build-node.sh`, the
  JNI bridge's own platform) starts one. So `NewCredential.problem` in
  `CredentialInput.kt` applies a rule on the typed bytes, never a `String`,
  and no credential reaches Node unbound: a new passphrase needs at least 5
  different characters, and either 12 characters or three of the four kinds
  (small letters, capital letters, digits, anything else). It is weaker than
  zxcvbn: it knows no dictionary, so "Password1" passes, and it lets through
  passphrases the desktop would refuse. The typed bytes live in the Kotlin
  process until zeroed after binding, as a PIN's do. If workers are
  confirmed on a device, the zxcvbn gate can replace this rule.
- **The unlock field.** Every credential field is one `EditText` that opens
  on the number pad (`TYPE_CLASS_NUMBER | TYPE_NUMBER_VARIATION_PASSWORD`)
  with a `KeyboardToggle` button beside it: "ABC" switches to the text
  keyboard (`TYPE_CLASS_TEXT | TYPE_TEXT_VARIATION_PASSWORD |
  TYPE_TEXT_FLAG_NO_SUGGESTIONS`), "123" back, clearing the field on the way
  back. Autofill, IME learning and the copy and paste menus stay off as
  before. On the create form and in `NormalPinActivity` and `DuressActivity`
  one toggle covers a credential's field and its confirmation, and its
  position when the form is submitted is that credential's kind.
- **The kind is not stored.** The unlock screen has to be the same for every
  install, profile and credential, and the toggle goes back to the number
  pad whenever the screen is left (`onPause`). Never store the kind or the
  length of a credential, remember a keyboard per profile, or let a field
  submit itself at a known length. Nothing about the kind may be written to
  the slot, `SharedPreferences` or saved instance state, and Node is never
  told it: the JSON beside the secret does not carry it (`requestJson()`).
- **Tests.** The host rules and the fixture profile are tested by behaviour
  (`test/desktop/host.test.mjs`, `test/session/duress-parity.test.mjs`). The
  Kotlin, the strength rule included, is checked by its source text only;
  how it behaves is a check on a device.
- **A fast derivation for the suite.** A create at core's default parameters
  makes three 64 MiB Argon2id derivations, and the suite makes hundreds of
  profiles. `openProfiles`, `createDesktopHost`, `runTerminal` and
  `runAndroidNode` take an optional `kdf` and hand it to core's
  `createProfile` and `changeCredentials` (core's own option for test
  suites, §31); left out, core's default and its floor apply, and no app
  passes it. There is no process-wide setter. The tests import those four
  functions from `test/fast-kdf.mjs`, which adds 8 KiB and one pass. One
  test in `duress-parity.test.mjs` passes no parameters and runs a create
  and an unlock with each PIN at the default. `openProfiles` turns rooms on
  by default on Linux without a hardware layer and on Android with a
  keystore, and off elsewhere, so a test that means the older slot format
  names it (`openSlotProfiles` from `test/fast-kdf.mjs`, `rooms: false` to
  the host, and `makeUser` in `test/engine/helpers.mjs` by default): a slot
  test then checks the same thing on both systems, and a create with a
  duress PIN stays possible there (`CREATE_WITH_DURESS` refuses it with
  rooms on). Room tests pass `rooms` themselves.

## First-run defaults on the create screen

On the Android create screen (no profile on the device) "Ask for the screen
lock at each unlock" and "Notify me of new messages" start switched on, and
the network choice uses the same switch rows as the Tor switch and the
desktop Networks modal (`switchRow`, `paintSwitchState`).

- **Once, and only with no profile.** `applyLoginDefaults` runs after the
  form is shown when `hasProfiles` is false and the install setting
  `login_defaults_applied` is unset, and sets it. An install that already
  has a profile is never changed, and a user who turns a switch off keeps
  that choice while the profile lasts.
- **Again after New Identity.** A New Identity that deleted the profile
  clears `login_defaults_applied` (`Settings.clearLoginDefaultsApplied`, in
  `NewIdentityActivity`'s deleted branch), so the next create screen with no
  profile on the device applies the defaults once more: a profile made after
  a New Identity starts with the screen lock asked for at each unlock, as a
  first profile does. The clear must not depend on which PIN confirmed the
  delete, and it must not be on an unlock path. While another profile is
  left on the device nothing is applied (`hadProfiles`), and a switch that
  is already on is left alone.
- **The notices setting is a first-run default**, because people expect it
  of a messenger and it was easy to miss. `applyLoginDefaults()` turns on
  "Notify me of new messages" on the first create screen, before the
  screen-lock default, and the listener asks for the notification permission
  as a tap would; a refusal turns it off and shows the refused note. A
  person can turn it off before creating the profile. It applies once per
  install (`loginDefaultsApplied`), like the screen lock, and only with no
  profile on the device. Keeping the app unlocked in the background is not a
  default and not a setting: with it, a new install would stay unlocked for
  hours while the phone is awake. Notices do not keep a session unlocked:
  the app locks as before and only the notice watchers run ("Notices while
  locked").
- **Tor comes before Networks on the PIN screen**: under Networks, the Tor
  switch would read as a third network beside SimpleX and Tox, while it is
  how the networks are reached. The desktop create screen has the same order
  (`createHalfChoice` first in `showOnboarding`).
- **Screen lock** follows the same path as turning the switch on with no
  profile: `HardwareKeys.renewAuthKey()` (not where `app:state` has
  `roomScreenLock`), then `profile:rekey` with `profiles: 0`, which writes
  the setting. If the phone cannot make the per-use key (no secure lock
  screen) the switch stays off with no error, so a phone without a screen
  lock can still create a profile.
- **What changes for people.** With the screen lock on, every unlock shows
  the system credential prompt ("Screen lock at each unlock"); a person who
  does not want that turns the switch off before creating the profile, or
  later from the re-key screen. The default is only for a create screen with
  no profile on the device; otherwise the setting starts off.

## Notices while locked

**The problem.** A locked app holds no key and is connected to nothing, so
it cannot say that a message is waiting. Some networks have a weaker
credential that can notice an arrival and can do nothing else (SimpleX's
notifier key). A driver for such a network can hand the host a *watcher*
that works with that credential alone.

**The driver contract.** A connection may have the optional method
`takeNoticeWatcher(onActivity)` → `{ start(), stop() }`. With the method
present it always returns an object, also when there is nothing to watch,
and after the first call it returns a watcher with nothing to watch until
the connection is opened again. `start()` and `stop()` are synchronous,
never throw, and work after the connection has stopped. A watcher holds no
key that can receive or open a message, writes nothing, and calls
`onActivity()` at most once. The engine passes it through as
`engine.takeNoticeWatchers(onActivity)`: one watcher per running lane whose
connection has the method.

**The host.** `createDesktopHost({ noticeWhileLocked })`, default `false`,
and the front end's choice, sent twice: `profile:unlock` (and
`profile:create`) with `notice: true`, and `session:lock` with
`{ notice: true }`.

- **At unlock** the choice becomes `notices` in the context of every
  `driver.open`, through `startEngine({ notices })`. A driver registers
  whatever its watcher needs only then, so a person who has not turned the
  setting on causes no extra traffic. It is a device-level setting; how it
  is read must not depend on which PIN was typed, and it must add no write.
- **At lock** the choice decides whether watchers are taken.

With the host option and the lock's choice both set, `lockNow`:

1. takes the watchers, before the engine stops (the driver still holds
   what it builds them from);
2. stops the engine;
3. stops tor, unless a watcher was taken in the Tor half;
4. locks the session;
5. starts the watchers.

- **One notice per lock.** The first `onActivity` from any watcher stops
  them all, stops a tor held for them, and sends `{ type: 'activity' }`
  (`NOTICE_EVENT`) to the front end. It is sent by the host, not through
  the engine's `EVENTS`, because there is no engine while locked. Later
  calls are ignored.
- **Every unlock ends the watch first.** `begin` calls `endWatch()` before
  anything else, and that must not depend on which PIN was typed. A tor that
  was held is stopped and then started again by the usual lines, so a
  session never inherits the watcher's circuits.
- **The host never looks at what a watcher watches.** It takes and starts
  every watcher, holds tor and answers by the lock's choice and the half
  alone. Keep it so: nothing here may read the watcher's contents or which
  PIN was typed (`host-notice.test.mjs`).
- **A lock while already locked** with `notice: true` changes nothing. A
  plain lock while locked ends the watch; `host.close()` does this.
- **tor runs while locked** only in the Tor half and only under a watcher
  ("Bundled tor"). It never runs in a Direct session, and an unlock always
  starts its own.
- Desktop and the terminal do not pass the option.

**What a watcher reveals** is for the driver's own design document to say.

**On Android.** The launcher passes `noticeWhileLocked: true`, and the
setting is one box on the PIN screen, "Notify me of new messages"
(`Settings.notices`, `Session.noticeWanted()`). It covers the notice an
unlocked session posts for a message while no chat is in front and the watch
after a lock.

- **One setting, not two.** Two boxes, one for a notice while unlocked and
  one for the watch after a lock, would do little alone: with the app
  locking 60 seconds after it is left, a notice only while unlocked rarely
  shows, and a watch that may not post a notice does nothing.
- **The preference is `notices`.** Where it is unset it reads as on only if
  the two old preferences, `background` and `notify`, were both on, so an
  install that had chosen both keeps the watch and no other install gains a
  service it did not choose. Nothing writes it but the box.
- **Ticking the box is the whole setup.** `Settings.notices` is true only
  while Android lets the app post notifications (`Notifier.allowed`), so
  the box, the `notice` field, the service and the notifier all follow the
  permission. Ticking asks for it where it is missing; a refusal unticks
  the box and shows `notify_denied`, so a ticked box never stands for a
  watch that cannot post its notice.

- **Unlock and create** send `notice: true` beside the half when the
  setting is on.
- **The service starts at an unlock** and runs through the unlocked session
  and across the lock. Its notification is the same in both states.
- **Android may refuse the start.** From Android 12 a foreground service
  cannot start about 5 seconds after the last activity is hidden, and an
  unlock that waits for tor can answer later than that. The refusal is
  caught, at `startForegroundService` and at `startForeground`, and
  `Session.noticeServiceRefused` starts the service when one of the app's
  activities is next resumed, if the session is still unlocked and the
  setting is on.
  - The flag lives in memory only. `lock()` and `onHostLocked()` clear it,
    so a lock and New Identity cancel the waiting start.
    It must not depend on which PIN was typed.
  - It never touches the idle timer. Without the service Android may freeze
    a process in the background (Android 14 after about 10 seconds once it
    is cached), and a frozen process runs the lock late, as in a session
    with the setting off.
  - A lock while the flag is set does not watch, though the setting is on: a
    watch without the service would stay connected with no notification and
    no Lock action to end it.
  - The code catches `IllegalStateException`, the parent of
    `ForegroundServiceStartNotAllowedException`, which Android 9 to 11 do
    not have. A start that returns no service counts as refused too.
- **Android 9 has no service types.** `startForeground` takes a type from
  API 29, so below it the service enters the foreground without one.
- **A stop waits for a start under way.** Android kills an app whose service
  stops between `startForegroundService` and `startForeground`. While
  `TransportService.starting` is set, `stop` leaves the service alone, and
  `onStartCommand` enters the foreground, then stops itself if nothing is
  unlocked or watching.
- **A lock** sets `Session.watching` from the setting, sends `session:lock`
  with or without `{ "notice": true }`, and stops the service unless it is
  watching.
- **The `activity` event** posts the fixed "New activity" notice, the one
  an unlocked session posts for a message, then ends the watch on the
  Kotlin side and stops the service. `Notifier` reads only the event's
  type.
- **Every unlock** clears the notice and the watching flag before the
  service is started or stopped for the new session. This must not depend on
  which PIN was typed.
- **The watch also ends** when the box is unticked on the PIN screen and
  when the service notification's Lock action is pressed while locked;
  both send a plain `session:lock`.
- **Nothing starts it after the phone restarts or the process is killed**
  until one unlock: there is no boot receiver and the service is not
  sticky.
- **No setting keeps a profile open in the background**: leaving the app
  locks it after the grace in every case ("The Android idle lock").
- **The hint is `notify_mode_hint`**, which a brand may override; the
  engine's own text names no network.
- The main manifest has six permissions and one exported component.
- **Only a device shows** whether a notice comes with the screen off after
  30 minutes, with and without the Tor switch, and whether the service keeps
  its network in Doze. The service notification after a lock must not depend
  on which PIN was typed; check that on a device too.

## The Android idle lock

One timer, `idleLock` in `Session`, re-armed by `touch()` with the delay
`lockDelayMs(inFront)` gives, a function without Android types:

| An activity is started | Delay |
|---|---|
| yes | `IDLE_LOCK_MS`, 10 minutes |
| no | `LEAVE_GRACE_MS`, 60 seconds |

There is no third case for a longer stay in the background, because the
notices service does not keep a profile open ("Notices while locked").

- **`touch()` runs** on every user interaction (each activity's
  `onUserInteraction`), when an activity starts, and when the last one
  stops. `started` is the count of started activities, kept in `Session`.
- **Leaving the app does not lock at once.** It re-arms the timer with the
  grace. The system image and save pickers are another app's activity, so
  a lock on leaving would lock the app each time a picture is attached or
  saved. Coming back within the grace re-arms the 10 minutes.
- **A rotation does not count as leaving**: the stopping activity's
  `isChangingConfigurations` is read. Between two of the app's own
  activities the count may touch zero for a moment; that only arms the
  grace, which the next start replaces.
- **Screen off locks at once** in every mode, also during the grace.
- **The chat screen does not keep the display on.** If it did, a phone left
  open would never reach screen-off, and only the idle bound would protect
  it.
- The timer is device-level. When and how it is armed must not depend on
  which PIN was typed.

## Screen lock at each unlock

An optional setting that puts the phone's own screen lock in front of every
PIN. Android 11 (API 30) and later only; on at the first profile's create
screen ("First-run defaults on the create screen"), off on an install that
already has a profile. The re-key described here is for profiles in the
older slot format; a room changes its binding without asking for a PIN ("The
screen-lock toggle in a room").

### The key and the prompt

- **What it is for.** `pin-binding` has no user-authentication
  requirement, so code running as the app on an unlocked phone can ask it
  for the HMAC of every candidate PIN. The second key, `pin-binding-auth`,
  allows one HMAC per authentication: `setUserAuthenticationRequired(true)`
  and `setUserAuthenticationParameters(0, AUTH_DEVICE_CREDENTIAL or
  AUTH_BIOMETRIC_STRONG)`, with `setUnlockedDeviceRequired(true)` and
  StrongBox first like every other key. With the setting on, every PIN is
  bound under it and every bind is behind the system prompt.
- **Why per use and not a time window.** A key with a validity window is
  authorised for every use once the user authenticates, and a window tied to
  the device credential is opened by every screen unlock. Ten thousand HMAC
  calls fit in any window, so a window leaves that attacker where the plain
  key does. Timeout 0 is the only form that limits the calls. Device
  credential with a `CryptoObject` exists from API 30 only, and below it a
  per-use key is biometric-only, so the setting is not offered there.
- **Which keys need authentication.** `pin-binding` and `decoy-unwrap` are
  made without user authentication, `pin-binding-auth` with it and without a
  validity window; `hardening.test.mjs` checks the aliases `prepare()` makes
  and the spec of each. An authentication-bound key is lost when the lock
  screen goes, which is why the others must not be bound to it.
- **When the keys are made.** `prepare(perUseAuth)` runs on every PIN submit
  before any bind. With the setting off it makes `pin-binding-auth` beside
  the other two from API 30. Which aliases exist must not depend on which
  PIN was typed, so don't make one later or on demand. A phone that can't
  make it (no secure lock screen) still unlocks: that failure is swallowed,
  and turning the setting on reports it. With the setting on, `prepare` and
  `authMac()` never make the key: a missing or invalidated one would be
  replaced by a key no profile is bound to, and every PIN would then read as
  wrong. `renewAuthKey()` replaces an invalidated key and runs only while
  the setting is off (when the switch is turned on on an install with no
  profile, and once when the re-key screen opens to turn the setting on),
  when nothing is bound to it.
- **One path for every PIN.** `ScreenLockAuth.bind(activity, pins,
  perUseAuth, onBound, onFailure)`, with its per-id forms `bindUnder` and
  `bindEach` for rooms, is the only caller of `HardwareKeys.bindPin`. Per
  PIN it takes `authMac()`, shows the platform `BiometricPrompt` with
  `setAllowedAuthenticators(BIOMETRIC_STRONG or DEVICE_CREDENTIAL)` and
  `CryptoObject(Mac)`, and binds with the Mac the prompt returns
  (`bindPin(pin, mac)`). It must run before Node sees anything, and nothing
  in it may branch on what was typed: not the prompt, its title or its three
  failures, `NOT_CONFIRMED` (cancelled, failed, locked out),
  `KEY_INVALIDATED` and `REFUSED`. No failure counts as a wrong PIN
  (`Attempts` is not touched), because none tests a PIN. The shell has no
  `androidx.biometric`; the platform class needs the `USE_BIOMETRIC`
  permission, a normal permission.
- **One prompt per bind.** One authentication authorises one `doFinal`. The
  create form compares the PIN and its confirmation in Kotlin
  (`NewCredential.problem`), binds once and sends the bound PIN in both
  fields. The PINs screen prompts once per field filled in, so the number of
  prompts follows what the user is changing and nothing else.
- **Invalidation.** Removing or resetting the screen lock invalidates the
  key; enrolling a fingerprint or face may (the default
  `setInvalidatedByBiometricEnrollment(true)` is kept). The key feeds the
  vault key, so every profile on the phone is then lost, whichever PIN is
  typed. The next unlock shows `screen_lock_key_invalidated`. The app can't
  tell which event it was, or whether the Keystore lost the key some other
  way, so the message names the causes as possible ones. The Android shell
  has no export and no restore (`allowBackup="false"`), so the message says
  there is no in-app restore on Android and that clearing the app's storage
  starts again, and the setting's text says the same before it is turned on.
- **Where the setting lives.** It is one setting for the install: the
  profile scan runs before the app knows whose PIN it has, so a per-profile
  factor would have to prompt for every PIN anyway. Node holds it in
  `pin-binding.json` (`{"v":1,"screenLock":…}`, constant size,
  `src/session/rekey.js`), read before unlock and never written by one;
  `app:state` carries `screenLockAtUnlock` and `profileCount` on Android.
  The file is made the first time the setting is switched, so its presence
  says only that this install's setting was touched once; it is per install
  and no credential changes it. `Settings.screenLockAtUnlock` in Kotlin is a
  copy the PIN screen refreshes from `app:state` on every resume, so a
  re-key that was rolled back after a crash is followed by the next start.

### Turning it on or off: the re-key

Every older-format profile is bound to one key or the other, so a switch
re-binds all of them.

- An install with no profile: a switch on the create form sends
  `profile:rekey` with no entries, which only records the setting.
- With profiles: the switch on the PINs screen (reached only while unlocked)
  opens `RekeyActivity`. Per profile it asks the normal PIN, an optional new
  PIN with its confirmation, and an optional duress PIN with its
  confirmation. The form, its text and the notice about the duress PIN must
  be the same for every profile. The current PIN is bound under the old key
  and the new key, the other two under the new key. The new duress PIN is
  not checked against an old one.
- **One rule for every new PIN.** A filled duress field and a new normal PIN
  both follow the rule for a new credential ("New credentials and the unlock
  field"), and a check on either must never depend on which of the two it
  is. A typed current PIN that is under that length
  (`NewCredential.longEnough`: an older PIN of 4 or 5 digits) must be
  replaced in the same step, so after a re-key every credential on the phone
  meets one rule. The check runs on what was typed, before anything is
  bound, so it says nothing about the profile. The confirmation catches a
  mistyped duress PIN before it replaces the old one. The host repeats the
  minimum on the new-bound fields as `profile:change-credentials` does; on a
  phone those are 64 hex characters, so there the Kotlin check is the one
  that acts. Kotlin has no unit tests here, so how the rule behaves on the
  screen is a check on a device.
- **The open session's PIN is always its profile's PIN.** The PIN that
  opened the session must be accepted as the current PIN of its profile,
  here and on the PINs screen, whichever PIN it is. For the PINs screen
  core's `changeCredentials` has that rule (core `REFINEMENTS.md` §19). For
  the re-key `openProfiles` remembers which profile its last `unlock` or
  `create` opened and how (`lastOpened`, in memory, never given to a front
  end), opens the profile the same way again, and makes that PIN the
  profile's normal one.
- **A refusal is one answer.** An entry that is not accepted is refused with
  `false` after the host's wrong-PIN delay, with the session still open and
  nothing written, and the refusal must not say why. Each refused request
  counts as one wrong PIN in `Attempts`.
- **Never on the locked screen.** The flow checks PINs without doing an
  unlock's work, so it must stay behind an unlock. The host enforces it too:
  `profile:rekey` with entries is refused while locked.
- **The channel.** `profile:rekey` exists on Android only. The secret is
  three length-framed fields per profile (old-bound normal, new-bound
  normal, new-bound duress or empty), the JSON `{ profiles, screenLock }`.
  The existing `profile:change-credentials` can't express it: it acts on the
  open profile only, and the switch must cover every profile or none.
- **Every profile file readable.** A switch must cover every profile, and
  core's `listSlots` and `listProfileIds` skip a slot file that can't be
  read or parsed, so a count taken from them could match with a profile
  missing. `rekey` therefore starts with `readableProfileIds`: it lists the
  names in `slots/` that have the slot id's shape and compares them with the
  slots that read. If the directory can't be listed or the two differ, it
  throws `PROFILES_UNREADABLE` before any PIN is scanned and before anything
  is written, so the answer depends on the files only, never on a PIN. The
  host turns it into one fixed sentence (`PROFILE_FILE_UNREADABLE` in
  `src/text/credentials.js`) that names no profile and no number, with no
  wrong-PIN delay and no attempt counted (an `ok: false` reply gives the
  attempt back in `RekeyActivity`). The PINs screen and the first-run
  screen's tap show the sentence; the automatic first-run step ignores a
  failed reply, as it ignores every failure, and stays silent. The name list
  is also the count the entries must match, so a file that turns unreadable
  after the check can't be matched and the answer is `false` with nothing
  changed. `beginRekey` gets the same list and throws a plain error, before
  writing the journal, if its own listing lacks one of them, so no profile
  is changed without a copy in the journal. That check comes after the scan
  and has no sentence of its own. Not covered: a slot file that is removed,
  profile creation's collision check (it still skips an unreadable file),
  and `app:state`'s `profileCount`, which counts the readable files.
- **All or nothing.** `openProfiles().rekey(entries, { screenLock,
  beforeWrite })` first scans every entry with core's `scanProfiles`, which
  writes nothing. It goes on only if the entries are as many as the profiles
  and each is accepted as the current PIN of a different profile. Two equal new credentials
  anywhere in the request are refused as a collision. Then the host locks
  its session (`beforeWrite`), each slot record is read again (the open
  session may have saved since the scan, and its save deleted the Keystore
  key of the record the scan read), and each profile is opened through the
  unlock path and changed with `session.changeCredentials({ currentPin,
  normalPin, duressPin })`, `duressPin` null for an empty field. A
  `security` record must have the same shape with and without a duress PIN,
  so an empty field writes a random verifier (core `createSecurityConfig`).
- **The key left behind is deleted.** After a committed re-key no profile is
  bound to the key the switch moved away from, but an earlier copy of a
  slot's `security` record (a disk image, a backup, the unlinked journal)
  still is, and code running as the app could try PINs against it through
  that key without limit. `RekeyActivity` calls
  `HardwareKeys.retireUnboundPinKey(turnOn)` once Node has answered that the
  re-key is committed and the preference is written: it deletes
  `pin-binding` when the setting was turned on and `pin-binding-auth` when
  it was turned off, and `prepare` makes a fresh key under the same alias
  for a later switch back. An error reply deletes nothing. A failure to
  delete is ignored: the profiles open either way.
- **The journal.** Before the first write, `rekey-journal.json` takes a copy
  of every slot record and the setting. A failed write restores them all and
  deletes the journal; so does `openProfiles` when it finds one at start,
  which covers a process killed half-way. Deleting the journal after the
  last write and the setting write is the commit, and `commitRekey` syncs
  the data directory after the unlink before it returns: the old Keystore
  keys are deleted next, and a power cut that brought the journal back after
  that would restore records whose keys are gone. The journal's own write is
  synced the same way before the first slot write. (On Windows a directory
  can't be synced and the call does nothing, as in core's `slots.js`.) The
  hardware envelope would defeat a restore, since each slot write deletes
  the previous Keystore key, so during a re-key the session gets a key store
  whose `commit` only records: the deletions run after the commit, and a
  rollback deletes the keys the re-key made instead. A crash leaves those
  new keys in the Keystore unused.
- After a successful switch the app is locked and shows the PIN screen; the
  next unlock uses the new binding.

### Tests of the re-key

- `test/session/rekey.test.mjs`: every profile moved with its history and
  identities; a wrong PIN, too few entries or a repeated profile change no
  slot file, Keystore alias or setting; the PIN that opened the session is
  accepted; the shape of a record with an empty duress field; a Keystore
  failure part-way and an unfinished journal are both undone.
- `test/session/rekey-unreadable.test.mjs`: a slot file with invalid
  contents, a read error, a directory that can't be listed and a read fault
  at the journal's listing are refused or undone with no slot file, Keystore
  alias or setting changed.
- `test/android/rekey.test.mjs`: the same over the dispatcher: framing,
  refusal while locked, the page can't call it, secrets wiped, one answer
  with no delay while a profile file can't be read.

The Kotlin is checked by `hardening.test.mjs` over the sources. The prompt
and `CryptoObject` behaviour can't be exercised off a phone, so they are
checks on a device.

## Updates (`src/updates/`)

In-app update checks for released users. `src/updates/` holds the pure
modules and the checker (`checker.js`: when to check, the route, the offer,
the download), `src/session/updateSettings.js` the settings file, and
`android/node/run.js`, `PinActivity.kt` and `UpdateActivity.kt` the Android
flags, the PIN screen's switch and the installer.

Interfaces:

- `minisign.js`: `parsePublicKey(text)` → `{ keyId, key }` from a `.pub`
  file (or its key line alone); `verifyMinisign(message, sigText,
  publicKey)` → `{ trustedComment }` or throws. `publicKey` is the parsed
  key or the `.pub` text.
- `socks.js`: `socksConnect({ proxy, host, port, timeoutMs, connect })` → a
  connected, paused `net.Socket`; `parseProxy(proxy)`; `tcpConnect(host,
  port)`, the default connector.
- `fetch.js`: `fetchCapped(url, { route, maxBytes, timeoutMs, connect, ca,
  signal })` → a `Buffer`, or `null` on any failure or once `signal`
  aborts. `route` is `{ mode: 'direct' }` or `{ mode: 'tor', proxy }`.
- `pointer.js`: `MAX_SMALL_BYTES`, `MAX_ARTIFACT_BYTES`, `ARTIFACT_NAME`,
  `isArtifactName`, `POINTER_CHANNELS`, `POINTER_FILE`, `pointerCommentOf`,
  `parsePointer(bytes, trustedComment, { app, channel })`,
  `newerThan(doc, installed, platform)`, `artifactSha256(sumsText,
  sumsTrusted, doc, name)`, `releaseBase(pointerUrl, doc)`.

### The pointer and its signature

- One `latest.json` per channel: `downloads/<app>/latest.json` (releases)
  and `downloads/rc/<app>/latest.json` (candidates). The document is `{ v:
  1, app, channel, tag, version, candidate, seq, published, linux: { name,
  size } | null, android: { name, size, versionCode } | null }`, written
  when a candidate or a release is published. Hashes are not in it: the
  client reads them from the release's own signed `SHA256SUMS`.
- The release key signs the pointer at release time, with the trusted
  comment `update <app> <channel> seq <seq> v<version>`. A release's
  `SHA256SUMS.minisig` carries `<app> <tag>`. The `update ` prefix means
  neither signature can stand in for the other: `parsePointer` requires
  the exact pointer comment with the document's own `seq` and `version`,
  and `artifactSha256` requires the sums comment to be exactly
  `${doc.app} ${doc.tag}`. That second check is the only link between a
  pointer and the release it names, so both directions are tested.
- There is no expiry and no dedicated pointer key. A frozen pointer looks
  like "no update"; the front end shows the pointer's `published` date so a
  user can notice. Rollback rests on "newer than installed" and, in the
  checker, on a `seq` that may not fall below the highest seen, a floor
  kept in `updates.json` across restarts (see "Seq floor" below).
- `parsePointer` takes exactly the fields above (an extra field needs a
  new `v`), a plain `x.y.z` version, `candidate` an integer 0 to 99, and a
  tag that matches: `v<version>` for a release, `v<version>-rc.<candidate>`
  for a candidate. A release pointer carries the candidate number of the
  rc it was released from, and its sums comment is `<app> v<version>`.
  Artifact names match `ARTIFACT_NAME`, may not start with `.` and may not
  contain `..`, because they become a URL path segment and a file name.
  Sizes are 1 byte to 500 MiB.
- `newerThan`: on Linux the pair (version by its numbers, candidate) must be
  greater than the installed `{ version, candidate }` (candidate 0 when
  absent), so rc.N+1 of the installed version is offered and a release of
  rc.3 is not newer than an installed rc.3. On Android it compares
  `versionCode`. A pointer without the platform's artifact is never newer.
- Only the prehashed `ED` minisign signature is accepted: BLAKE2b-512 of the
  message (core's `blake2b512`), Ed25519 over the hash, then the global
  signature over `signature || trustedComment`. The prehash is not
  `crypto.createHash('blake2b512')` because Electron's BoringSSL has no
  BLAKE2b-512, so the desktop host could verify nothing;
  `test/updates/no-native-pq.test.mjs` runs the verifier with
  `test/helpers/no-native-pq.mjs`, which removes native BLAKE2b and SLH-DSA
  as Electron does. The key ID is checked before any signature. A legacy
  `Ed` signature (over the raw message) is refused; no release is signed
  that way. Lines may end in LF or CRLF (minisign on Windows writes CRLF).
- **Both release signatures.** Every pointer and `SHA256SUMS` is published
  with a `.minisig` and a `.slhsig`: SLH-DSA-SHA2-128s over the file and
  its `.minisig` (core's `releaseSignature.js`). A file counts as signed
  only when `verifyMinisign` passes with the pinned minisign key and
  `verifyReleaseSignature` passes over the file and those same `.minisig`
  bytes with one key of `releaseKeys` (the text of the website's
  `release-slh-dsa.pub`, primary and backup, parsed with
  `parseReleaseKeys`). A missing, truncated, altered or unknown-key
  `.slhsig` takes the same path as a bad minisign: `signed()` gives
  `null`, so no offer and no new UI text; there is no fallback to minisign
  alone. A release published before the `.slhsig` files existed is never
  offered.

### Check order

1. `fetchCapped(pointerUrl)`, then `pointerUrl + '.minisig'` and
   `pointerUrl + '.slhsig'`, each capped at `MAX_SMALL_BYTES`.
2. `verifyMinisign` with the pinned release key and
   `verifyReleaseSignature` with `releaseKeys`, then `parsePointer` with
   the trusted comment, the brand's app and the channel.
3. `newerThan` against the installed build; stop if not newer.
4. `releaseBase(pointerUrl, doc)`; fetch `SHA256SUMS`,
   `SHA256SUMS.minisig` and `SHA256SUMS.slhsig` there (capped at
   `MAX_SMALL_BYTES`), verify both signatures with the same keys, and
   `artifactSha256(sums, trustedComment, doc, name)`.
5. Only on a user's tap: fetch the artifact capped at the pointer's
   `size`, and compare its SHA-256 with step 4's before it is used.

### The host's checks

- **Settings.** `updates.json` in the data directory holds `{ v: 1,
  updates: { asked, on, testBuilds }, highestSeq: { release, rc } }`
  (`readUpdateSettings`, `writeUpdateSettings`, `checkUpdateSettings`,
  `DEFAULT_UPDATE_SETTINGS` all false; `readSeqFloor`, `raiseSeqFloor`),
  written atomically like `tor.json`. The settings change only while
  locked: `updates:write` throws "Lock first." with a session. A damaged
  or oversized file reads as the defaults and floor 0; a damaged
  `highestSeq` channel reads as 0. Each write reads the file and keeps the
  other half, in one queue per data directory, so a settings write and a
  floor write never drop each other.
- **Seq floor.** The checker reads the floor once, when the host is made,
  before any unlock, and takes the higher of it and the run's value per
  channel. While a verified pointer's `seq` is above the last floor that
  landed on disk, `raiseSeqFloor` writes it; a failed write (a full disk)
  is ignored for the run, which keeps the floor in memory, and is tried
  again at the next check of a pointer at or above it, so a write that
  never lands cannot leave the older floor on disk for the next restart.
  A write in flight at lock runs to its atomic rename, so the file holds
  the old floor or the new one. A stored floor that is not a positive safe
  integer, or is more than `MAX_SEQ_AHEAD_SECONDS` (366 days) past the
  device clock (`seq` is unix seconds), reads as 0, and `raiseSeqFloor`
  refuses such a `seq`: a planted `2^53-1` would otherwise freeze updates
  with no sign. Duress: the write comes only from a check, a timer at
  least `FIRST_CHECK_MS` after `begin` or a tap on `updates:check`, never
  from `profile:unlock` or `begin`, which only read; the checker never
  sees the session, and the file is device-level, outside every profile,
  so the bytes written depend on the server's pointer alone and are the
  same whichever PIN opened the profile (test: `no unlock writes
  updates.json, and the floor write after a check is the same for either
  PIN`). Limit: a restored or deleted older `updates.json` lowers the
  floor to its value after the next restart (deleted: 0, a floor for the
  run only); it can never raise it, and a frozen pointer still looks like
  "no update".
- **`createDesktopHost({ updates })`.** `null` (the default, and every brand
  without `brand.updates`) gives no update channels and schedules nothing.
  Otherwise `checkUpdatesConfig` takes `{ release, rc, publicKey,
  releaseKeys, platform, appVersion?, candidate?, versionCode?, appImage?,
  random?, fetch?, later? }` and throws a `TypeError` on any other shape:
  the two pointer URLs are https and end in `/downloads/<app>/latest.json`
  and `/downloads/rc/<app>/latest.json` for one app, which is where the app
  name for `parsePointer` comes from; `releaseKeys` is required and must
  parse with core's `parseReleaseKeys` (one or two keys); Linux needs
  `appVersion` (x.y.z) and takes
  `candidate` (default 0); Android needs `versionCode`. `fetch` (default
  `fetchCapped`) and `later(fn, ms)` → cancel (default an unref'd
  `setTimeout`) exist for tests; no app passes them.
- **When.** `begin` ends with `checker.start()` once the engine has started,
  or at once when no network is switched on. The call must not depend on
  which PIN was typed. It reads the
  settings (a read, never a write) and, with `on`, schedules the first check
  after `FIRST_CHECK_MS + random() × FIRST_CHECK_SPREAD_MS` (1 to 15
  minutes), then every `CHECK_EVERY_MS + random() × CHECK_SPREAD_MS` (12 to
  14 hours). Every lock, a New Identity and the next `start` call `stop()`:
  a new generation, the timer cancelled and the `AbortController` of the
  run's fetches aborted, so a fetch in flight returns `null` and a result
  that arrives after the lock is dropped (no event). Nothing else is on
  disk: the timing, the offer, `newestSeen` and the ready download live in the host object, which lives as long as the
  process.
- **Route.** Taken at the start of each check and each download from the
  half in use: Direct gives `{ mode: 'direct' }`; the Tor half gives `{
  mode: 'tor', proxy: torNetwork.proxy }` only while the bundled tor is
  non-null and `status().running`, and otherwise the check is skipped (and
  the next one scheduled) without a single fetch. A one-half build with a
  `network` in tor mode uses that proxy. With no bundled tor in the Tor half
  there is no check even when an external proxy is configured, because
  nothing then proves that the proxy is tor.
- **Channels.** `on` alone reads the release pointer; `testBuilds` reads
  the release pointer, then the rc pointer, in that fixed order, and the
  newer of the two verified offers wins (`newerThan` between them).
- **One channel's check.** The pointer, its `.minisig` and its `.slhsig`,
  then (only when `newerThan` the installed build) `SHA256SUMS`, its
  `.minisig` and its `.slhsig` under `releaseBase`, each capped at
  `MAX_SMALL_BYTES`, with the steps of "Check order" above. A pointer
  whose `seq` is below the floor for that channel (the highest seen,
  stored or in this run) is dropped before it can move `newestSeen` or give an
  offer; an equal `seq` is the same pointer. `newestSeen` is the `version`
  of the verified pointer with the latest `published` in the run, a version
  string such as `0.5.2`. An offer replaces the current one only when it is
  newer, and only then is `{ type: 'update', version, published }` sent.
- **`updates:read`** (locked or unlocked) gives `{ settings, install, page,
  current, offer: { version, published } | null, newestSeen, ready: { path,
  sha256, size, versionCode } | null }`; `versionCode` is `null` on Linux.
  `install` (`installModeOf`) tells the renderer how an offer is taken:
  `'swap'` on Linux with an AppImage, `'link'` on Linux without one (the
  terminal tarball or a run from source), `'lock'` on Android. `page` is the
  origin of the release pointer: the site the notice points to. `current` is
  the installed version (`installedVersion`).
- **`updates:download`** (unlocked, with an offer) fetches the platform's
  artifact over the current route, capped at the pointer's `size`, hashes it
  in memory and compares size and SHA-256 with the signed sums before
  anything touches the disk. Only then does it empty `<dataDir>/update/`,
  write the file there atomically (mode 0600) under the artifact's name and
  set `ready`. One download at a time; a second tap joins the first. It is
  the only update write after an unlock, and it needs a tap. `ready`
  survives the lock (Android's PinActivity installs from it); the desktop's
  `updates:install` consumes it.
- **At start** the checker removes `<dataDir>/update/` whatever it holds, so
  a staged file never outlives its process and nothing depends on what an
  earlier run did; `updates:read` and downloads wait for that removal. A
  host built with `updates: null` does not touch the directory: it never
  writes one.

### The desktop's question, notice and swap

- **Brand.** `checkBrand` takes an optional `brand.updates`, exactly
  `{ release, rc, publicKey, releaseKeys }` (`checkBrandUpdates`, which runs the host's
  own `checkUpdatesConfig` over it), so a bad brand fails at launch, not at
  the first check. A brand without it gets no update channels.
- **Installed by apt.** A build whose packaged `package.json` has
  `phoenicianInstall: 'apt'` gets no update channels either, whatever its
  brand says: apt brings its new versions, and the app must not ask the
  site for them or replace a file apt owns. `packagedInstall` reads the
  field and gives `'apt'`, or `null` for any other value or a missing file;
  `desktopUpdatesOf` then gives the host `null`. The app makes no update
  request and shows no switch, notice, "Newest version seen" or "Check for
  updates" button.
- **Launcher** (`desktop/updates.js`). `desktopUpdatesOf(brand, {
  appVersion, candidate, appImage, install })` gives the host `{
  ...brand.updates, platform: 'linux', appVersion, candidate, appImage:
  process.env.APPIMAGE ?? null }`. `candidate` is `packagedCandidate` of the
  packaged `package.json`'s `phoenicianCandidate` (the app's AppImage config
  bakes it in): an integer or a string of digits from 0 to 99, and 0 for
  anything else or a missing file, so a build without the field compares as
  a release. It is read once at start, never at unlock.
- **`updates:install`** is the launcher's own channel, like `clipboard:qr`:
  it calls Electron (`app.relaunch`), so it is not in `host.channels` and
  Android's bridge does not have it. `handleUpdateInstall` answers only our
  own page, reads `ready` through `updates:read`, runs `swapAppImage` and,
  only on `{ replaced: true }`, awaits the launcher's `afterSwap` (the
  desktop entry's refresh; its failure is ignored) and then relaunches with
  `app.relaunch({ execPath: APPIMAGE })` and quits (the quit closes the
  host, which locks). `execPath` names the AppImage, because without it
  Electron would start the mounted copy of the old one again.
- **`swapAppImage({ appImage, file, sha256, downloadsDir })`**
  (`src/updates/appimage.js`). The running AppImage is never written in
  place. The verified download is copied to a new staging name in
  `dirname(appImage)`, made 0755, fsynced, hashed again and compared with
  the signed hash, and only then renamed over the AppImage: the name stays,
  and the running process keeps its open file. A failure before the rename
  removes the staging file and leaves the old AppImage as it was. When the
  directory can't be written (`EACCES`, `EPERM`, `EROFS`), the same steps
  write `<Downloads>/<artifact name>` instead and give `{ saved }`; the app
  is not restarted and the user replaces the file.
- **Renderer.** `start()` reads `updates:read` while locked (a read). The
  lock screen and the create screen show one switch, "Check for updates",
  off until turned on, with no hint (as on Android), among the screen's
  other choices. There is no first-launch question, because it would repeat
  the switch, and no test-builds switch, as on Android. A tap writes `{
  asked: true, on, testBuilds: false }` (locked, so `updates:write` allows
  it), so a device that had test builds on reads releases only from its next
  tap. Nothing on this screen may depend on a PIN, and only a tap writes.
  After unlock the renderer reads the view again (an offer found in an
  earlier session of this process is still in the host), and again on each
  `update` event. The notice draws the version and the pointer's `published`
  date as text nodes, then Download and Restart (`'swap'`) or the saved path
  (`{ saved }`). With `'link'` it names `page` as text, because the window
  opens no links; with `'lock'` (Android) it says to lock the app to
  install. About adds "Current version" (the view's `current`: the
  AppImage's x.y.z, or on Android the x.y.z read back from the versionCode,
  without the candidate number, which a release keeps from its candidate;
  without an update view, `app:state`'s `appVersion`, and only this line),
  then "Newest version seen" with `newestSeen`'s version or "not checked
  yet", then a "Check for updates" button.
- **Check now.** The button calls `updates:check` (unlocked only): the
  checker's `checkNow()` reads the release pointer once, over the session's
  route, whether or not the switch is on, because the tap is the user asking
  for that one request. It refuses while locked, with no route (the Tor half
  without tor), and when no pointer verified; a newer release becomes the
  offer and sends `update` as a scheduled check would. It changes no
  setting and leaves the schedule as it was.
- **No hint under the switch**, on the desktop and on Android. What a check
  reveals: the update host sees an https request for the pointer, from this
  device's address in a Direct session and from a tor exit in the Tor half.
- **The banner.** The offer is a full-width `.update-banner` above
  everything, on the lock screen (`gate()`) and inside the app (`render()`),
  not a span in the top bar. A Close button hides it for that version; the
  version is kept in `sessionStorage` so the reload at every lock keeps it
  closed, and a newer version shows again. When Check for updates finds a
  version, every open modal closes (`closeModals()`, which `modal()` tracks)
  so the banner can be read.
- **Progress and stalls.** The download sends `updateProgress { percent }`
  whenever the whole percent changes, and the banner shows it. A body that
  stops arriving for `ARTIFACT_IDLE_MS` (60 s) fails the download
  (`fetchCapped`'s `idleMs`), so a tor circuit that freezes mid-stream ends
  in an error and a new Download, not 30 minutes of spinner. On a working
  circuit an APK of 75 MB takes under a minute through tor.
- **The install permission comes first** (Android). Granting "install
  unknown apps" makes Android kill and restart the app, and every start
  removes `<dataDir>/update/`, so a permission granted at Install would lose
  the download. So on Android, Download first asks Kotlin
  (`updates:install-allowed`, false without `BuildConfig.UPDATES`); without
  the permission it offers to open the setting (`updates:allow-installs`)
  and downloads nothing. `UpdateActivity` keeps its own check for a
  permission withdrawn later.

### Desktop entry for AppImage runs (`desktop/desktopEntry.js`)

- **Why.** GNOME on Wayland ties a window to a `.desktop` file by the app ID
  (`desktopName`, or `StartupWMClass`) and takes the icon from it; a window
  icon is X11-only. An AppImage installs no `.desktop` file, so it is in no
  apps menu and shows a generic icon, on a fresh download as after an
  update.
- **When.** The launcher registers `desktop-entry:read` and
  `desktop-entry:set` only when `desktopEntryOffered`: Linux, `APPIMAGE`
  set to an absolute path, and the brand has `desktopId`, `windowIcon` and
  `productName` (the entry's `Name`).
  Otherwise the channels don't exist, the preload's call rejects, and the
  renderer shows nothing. Both are launcher channels like `updates:install`,
  outside `host.channels`, and answer only our own page.
- **Files.** `<dataHome>/applications/<id>.desktop` and
  `<dataHome>/icons/hicolor/512x512/apps/<id>.png`, where `dataHome` is
  `$XDG_DATA_HOME` when absolute, else `~/.local/share`. The icon is
  `brand.windowIcon`, read from the asar. Each file is written to a temp
  file beside it and renamed; a failure removes the temp file, and an entry
  that fails to write takes its new icon with it. The entry has
  `Exec="<AppImage>" %U` (quoted per the spec's Exec rules: `"`, `` ` ``, `$`
  and `\` get a backslash, `%` becomes `%%`, then the string escape doubles
  every `\`), `TryExec` (the path, with only the string escape),
  `Icon=<id>`, `StartupWMClass=<id>`, `Categories=Network;` and
  `X-AppImage-Version`. No `--no-sandbox`. A path with a control character
  is refused.
- **State.** `'present'` when our entry exists and its `TryExec` is this
  AppImage; else `'declined'` when `<userData>/desktop-entry-declined`
  exists; else `'absent'`. An entry for another copy reads as not present,
  so the question shows and Add overwrites it.
- **Question.** For `'absent'`, the unlock screen and the first-launch
  create screen show "Add Phoenician to your apps?" (Add / Not now) in the
  form, before any credential is typed. Not now writes the decline marker.
  Settings shows Remove from apps for `'present'`, and Add to apps
  otherwise. Remove deletes both files and also writes the decline marker, so the
  question doesn't come back; Add clears it.
- **Updates.** After `swapAppImage` replaced the file, `afterSwap` rewrites
  the entry (new `X-AppImage-Version`, icon) only when it is present and
  points at this AppImage. A file saved to Downloads (`{ saved }`) leaves the
  entry alone: it still points at the old path, which still runs.
- **No write on an unlock.** Every write must come from the two channels (a
  user's tap) or `afterSwap`; none may come from `profile:unlock`,
  `profile:create` or the host, which doesn't import the module (a test
  checks it). The read runs on the unlock screen before any credential is
  typed, and must stay there. The entry and the marker are device-level,
  like `updates.json`; they reveal that the app is installed, as the
  AppImage file itself does, and the question's note says where they live.

### Fetching: https only, our own SOCKS client

- `fetchCapped` speaks https only, sends no `User-Agent`, follows no
  redirect, accepts only status 200, and stops with `null` once the body
  passes `maxBytes` (a `Content-Length` over the cap stops it before the
  body). One deadline, `timeoutMs`, covers connect, TLS and the body.
- Node's `https`, `fetch` and `dns.lookup` ignore any session proxy, and
  resolving the update host's name outside tor would reveal the check in
  the clear. So the Tor route has its own SOCKS5 client: no
  authentication, CONNECT with ATYP 3, the host name sent to tor to
  resolve remotely, and the proxy given as an IP address and port
  (`parseProxy` refuses a name, so nothing is resolved). TLS then runs
  over that socket with `servername` and the system roots, and
  `https.request` runs over the TLS socket through `createConnection`,
  with no agent.
- `connect(host, port)` is the one TCP connector, used for the direct dial
  and for the dial to the proxy. Tests inject it, and the Tor test asserts
  it was called only with the proxy's address. `ca` is for tests only (a
  self-signed Ed25519 certificate built in `test/updates/helpers.mjs`); no
  caller passes it.

### Android: the question and the installer

The check and the download run in the Node host, as on Linux. Kotlin only
shows the switch and installs; it opens no connection, so no Kotlin file
names `http://`, `HttpsURLConnection`, `java.net` or a SOCKS port
(`test/android/hardening.test.mjs`).

- **Flags.** `NodeRuntime` starts Node with
  `--version-code=<BuildConfig.VERSION_CODE>` and
  `--updates=<BuildConfig.UPDATES>`. `parseAndroidFlags` takes both as
  optional: `--updates` is `true` or `false` (absent is `false`), a version
  code is a positive integer up to Android's 2100000000, and
  `--updates=true` without a version code fails the start.
  `androidUpdates(brand, flags)` gives the host `null` unless the flag is
  `true` and the brand has `updates`; otherwise `{ release, rc, publicKey,
  releaseKeys }` from the brand (nothing else, so a brand can't pass `fetch` or `later`),
  the flag's `versionCode` and `platform: 'android'`. So a brand without
  `updates`, and the f-droid.org build (`brandUpdates=false`), have no
  update channel at all.
- **The PIN screen.** With `BuildConfig.UPDATES`, every `onResume` reads
  `updates:read`. One switch, `update_checks`, sits below the device
  switches, off until turned on. There is no first-launch question and no
  test-builds switch; a tap writes `{ asked: true, on, testBuilds: false }`,
  so the Android build reads the release pointer only; the desktop renderer
  does the same. "Notify me of new messages" is a switch row like the
  others, with the one-line hint `notify_mode_hint`. Each tap sends
  `updates:write` (no secret) and reads again. These are the only update
  writes, they happen only on a tap and only while locked, and the unlock
  path (`submit`, `send`, `request`) must name no update code. The screen
  may depend only on the device-level settings and the host's `ready`, never
  on which PIN was used.
- **The Install button.** When `ready` is set (the user tapped Download in
  the renderer while unlocked, then locked), the PIN screen checks the
  staged file on a worker thread with `UpdateFile.verify` and, only if it
  passes, shows `update_ready` with the APK's own `versionName` (drawn as
  text) and an `update_install` button. Kotlin never names
  `updates:download`, so nothing downloads before an unlock or without the
  renderer's tap.
- **`StagedUpdate`** accepts `ready` only when its `sha256` is 64 lowercase
  hex characters, `size` and `versionCode` are positive, and the path's
  canonical parent is `<dataDir>/update` (`NodeRuntime.dataDir`) with an
  `.apk` name, so Node can't point Kotlin at another file.
- **`UpdateFile.verify`** returns the archive's `PackageInfo` only when the
  file's length equals `size`, `getPackageArchiveInfo(…,
  GET_SIGNING_CERTIFICATES)` reads it, its package is ours, its
  `longVersionCode` equals the offered `versionCode`, that code is above the
  installed `longVersionCode`, and the SHA-256 set of its
  `apkContentsSigners` equals the installed app's (non-empty). An equal set
  means that a new signing key needs a change here first.
- **`UpdateActivity`** (not exported, `singleTop`, `FLAG_SECURE`; declared
  only in `src/updates/AndroidManifest.xml`) finishes at once without
  `BuildConfig.UPDATES` or while unlocked. Without
  `canRequestPackageInstalls()` it opens `ACTION_MANAGE_UNKNOWN_APP_SOURCES`
  for the package, shows `update_allow_installs` and stops; the user taps
  Install again. Otherwise, on a worker thread: verify again, then a
  `PackageInstaller` session (`MODE_FULL_INSTALL`, `setAppPackageName`,
  `setSize`, and `USER_ACTION_REQUIRED` from API 31; never
  `USER_ACTION_NOT_REQUIRED`), copying the file into `base.apk` while
  hashing it. The session is committed only when the copied length and
  SHA-256 equal `ready`'s, which came from the release's signed
  `SHA256SUMS`, so a file swapped after the signer check never installs.
  The status comes back to the activity: `STATUS_PENDING_USER_ACTION`
  starts the system's confirmation, success finishes, anything else shows
  `update_failed` with the installer's message as text.
- **The staged file is not deleted by Kotlin.** It is Node's file; the host
  removes `<dataDir>/update/` at every start, and a successful install
  restarts the process. Keeping it after a failure lets the user tap Install
  again.

### Test fixtures (`test/fixtures/updates/`)

Made once with minisign 0.12 (Windows build) and two throwaway keys whose
secret halves were deleted; only `fixture.pub` and `other.pub` are kept.
`.gitattributes` keeps the files byte-exact (`-text`). From the fixture
directory, with the secret keys in a temp directory `$K`:

```sh
minisign -G -W -p fixture.pub -s $K/fixture.key
minisign -G -W -p other.pub -s $K/other.key
minisign -S -s $K/fixture.key -m latest.json -x latest.json.minisig -c "fixture pointer" -t "update phoenician-chat-app release seq 1764201600 v0.4.1"
minisign -S -s $K/fixture.key -m SHA256SUMS -x SHA256SUMS.minisig -c "phoenician-chat-app v0.4.1" -t "phoenician-chat-app v0.4.1"
minisign -S -l -s $K/fixture.key -m legacy.json -x legacy.json.minisig -c "fixture legacy" -t "update phoenician-chat-app release seq 1764201600 v0.4.1"
minisign -S -s $K/other.key -m latest.json -x other.minisig -c "other key" -t "update phoenician-chat-app release seq 1764201600 v0.4.1"
rm $K/fixture.key $K/other.key
```

`legacy.json` is a copy of `latest.json`. A changed fixture needs new
signatures from new throwaway keys.

The host tests' release files (`test/updates/release-server.mjs`) are signed
in the test: minisign with an Ed25519 key derived from a fixed seed
(`throwawayMinisignKey(seed)`), so the same release files give the same
`.minisig` bytes, and SLH-DSA with core's test-only key
(`lib/phoenician-core/test/fixtures/release-signature/test-only-slh-dsa.*`)
through core's vendored noble `slh_dsa_sha2_128s`. One SLH-DSA-128s
signature takes about 11 s in JavaScript, so `releaseSign` keeps each one
in `test/fixtures/updates/slhsig/<SHA-256 of the signed message>.slhsig`
and fails on a miss, naming the file. A test that changes a release
file's bytes is run once with `WRITE_RELEASE_SIGNATURE_FIXTURES=1`, which
signs (slowly) and writes the new fixture to commit; without it a run
never signs or writes there. A fixture no test asks for any more can be
deleted.

## The fake driver (`src/driver/fake.js`)

`createFakeDriverNetwork({ id, recordBytes, storeAndForward, maxTextBytes,
media, handshake, reactions, outboxRetryMs, invite, fileStream, notices,
flaws, prefix })` returns `{ driver, wire, acks, settle, setOnline }`.
`prefix` (default `fake`, lower-case letters) names its address scheme and
its contact fields, so two fakes in one build can read distinct fields as
the real drivers do; every `fake` below is that prefix. `driver` implements
the whole contract in memory in either delivery mode. Identities are 32
random bytes; addresses are `fake:<32 hex>`, invitations `fake-invite:<32
hex>`; its contact fields are `fakeRef` and `fakePending`, plus
`fakeAddress` on a contact added by `addById`, which
`shareableAddress(contact)` returns (like Tox's `toxAddress`, a contact
accepted from a request has none). Like Tox in `storeAndForward: false`
(refuses sends to an unreachable peer, reports peers going away, `reconcile`
re-adds friends); like SimpleX in `true` (holds sends for a stopped peer,
never reports one away, `reconcile` only deletes peers the vault lacks,
`fresh` wipes what the identity left). Events are delivered asynchronously
and in order; `settle()` resolves once nothing is scheduled.

`flaws` makes it break the contract on purpose, for the suite's own tests:
`deliverUnknownRef`, `ignoreMaxTextBytes`, `textBeforeReachable`.
`fatalStart`, `closeFailedStart`, `fatalStop` and `closeFailedStop` make a
start or a stop fail as "Two drivers" describes. `maxTextBytes` (default 1372)
is counted in UTF-8 bytes, as Tox counts it. `reactions` and `outboxRetryMs`
override those capabilities (engine tests use short retries); `invite:
false` (default `true`) declares no invitations and makes `createInvitation`
and `connect` throw, as the Tox driver does (`two-routes.test.mjs` builds
its Tox fake that way). The network object also gives engine tests a hostile
or lossy wire: `inject(from, to, text)` delivers a text as if `from` sent
it, with no receipt; `lose(who, 'messages' | 'receipts' | null)` drops the
texts to `who`, or the receipts `who` would send; `refuse(who, on)` makes
`who`'s `sendText` throw; `crash(who)` makes `who`'s connection emit
`error`; `setOnline(who, online)`; `injectFile(from, to, name, bytes)`
offers a file as if `from` sent it (`media: 'file'`). Every file offer is in
`wire` as `{ kind: 'file', from, to, file, name, size }`. A transfer sends
one chunk per turn. It copies toxcore: with `storeAndForward: false`, a pair
that stops being reachable loses its transfers in both directions with no
event, as `break_files` does, and file numbers are the lowest free number
between that sender and receiver, so a new transfer after a dead one reuses
its number. The two directions of a pair use disjoint numbers (odd from the
lower public id, even from the other), as Tox's sending and receiving file
numbers never meet, so one number names one transfer at either end;
`fileControl(ref, file, 'cancel')` on the sending side cancels its own offer
and tells the receiver `fileCancel`. An offer nobody answers stays pending
until its sender cancels it or the pair stops being reachable. With
`storeAndForward: true` a transfer whose peer is offline is cancelled with
`fileCancel` reason `gone` to the receiver, because that mode never reports
a peer away. `who` is a node's public id (`pubOf(address)` in the tests) or
a context. `acks` counts acknowledged texts.

Streamed files: `fileStream` (default: on with `media: 'file'`) declares `{
maxFileBytes: FAKE_MAX_STREAM_BYTES }` (16 GiB, the largest container), and
`fileSendStream` offers a file with its 32-byte id (`FILE_STREAM_ID_BYTES`)
that is read through its `read` one `FAKE_FILE_CHUNK_BYTES` piece at a time
from the resume `position`, past the 1 MiB `FAKE_MAX_FILE_BYTES` of
`fileSend`. A plain offer carries `id: null`. A second `resume` of one
transfer does nothing. For the engine's transfer tests the network also has
`injectStream(from, to, { id, bytes, size? })` (an offer with any id, and
any declared size), `pauseStreamAt(position)` (the next streamed transfer
stops silently at the first chunk from that position, as a stalled peer
would) and `alterStreamAt(position)` (the chunk that holds that byte arrives
with it flipped), `beforeStreamChunk(fn)` (called with the position before
each streamed chunk is read, so a test can move its clock while a transfer
runs), and records each streamed resume as `{ kind: 'resume', from, to,
file, position }` and each streamed chunk as `{ kind: 'chunk', from, to,
file, position, length }` in `wire`.

## The conformance suite (`test/conformance/driver-conformance.mjs`)

`runDriverConformance(makeDriverPair, { name })` registers one `node:test`
test per entry of `driverChecks`. `makeDriverPair()` resolves to `{ drivers:
[a, b], contexts: [ctxA, ctxB], link(connA, connB) → { aRef, bRef },
settle?(), close?() }`: two drivers of one network, an `open` context for
each, and the driver's own way to make two started connections peers. The
suite opens, starts, reconciles and stops connections itself. Driver repos
import it from
`lib/phoenician-chat-engine/test/conformance/driver-conformance.mjs`. Its
name has no `.test`, so it is not taken for a test file.

The checks: the driver describes itself (names and types of every
capability); identities are distinct, round trip, fit `recordBytes` and need
no connection; no peer event before `reconcile`; two peers link and are both
reachable; text arrives once with an `ack` and a `receipt` carrying the
send's `receiptId`; text to an unknown ref is refused; `maxTextBytes` ASCII
bytes pass and arrive byte-exact, and one more is refused; no text or
handshake from a ref before it is reachable; handshake payloads arrive
unchanged; a removed peer is refused; the delivery mode holds; file transfer
works for `'file'` and is refused for `'pieces'`; a driver with the optional
`fileStream` capability (`OPTIONAL_CAPABILITY_NAMES`) streams a file through
`read`, reports its 32-byte id on the offer, resumes at a position with only
the bytes from it, and refuses an id of another length, while a driver
without it refuses `fileSendStream` if it has the method; a streamed offer
nobody answers delivers no chunk and, once the receiver was unreachable, a
late `resume` of it delivers nothing either; and a connection that offers a
notice watcher hands it out once per start, and the watcher starts and stops
without a peer. `test/conformance/fake-driver.test.mjs` runs it against the
fake in both modes and shows each flaw fails its check.

## Deterministic tests

Tests wait on the engine, never on time, and compare whole messages, not
chunk counts. A loaded machine runs timers late and file writes in any
order, so a fixed sleep or a margin over a timer passes on an idle machine
and fails at random in a full parallel `npm test`.

- **Waits.** `settle(net, engines)` runs the fake network and each engine's
  `idle()` until the wire is quiet. Nothing else is waited for by time.
- **Real timers.** The debounced history save (`HISTORY_SAVE_DELAY_MS`) and
  the outbox retry (`outboxRetryMs`) are `setTimeout`s that `idle()` does
  not wait for. A test that needs one to fire, or to not have fired, holds
  `setTimeout` with `node:test`'s mock timers (`holdTimers(t)`) and fires
  them with `advance(t, ms, ...users)`, which ticks and then waits for each
  engine's `idle()`; `runSaves` ticks one save delay. The fake driver uses
  only `setImmediate`, which stays real. Hold the timers only after the
  users exist: core's unlock waits on a real `setTimeout`, so a held timer
  stalls `makeUser`'s unlock and every `restart`. A test that restarts under
  held timers calls `t.mock.timers.reset()` first; `stop()` still flushes
  the pending save. A wait by time (`HISTORY_SAVE_DELAY_MS + 100`) would
  count the exchange's own save as the copy's when the save runs more than
  100 ms late.
- **States a peer can advance.** A restarted engine sends to its live peers
  while it starts, and the peer's answer can be handled before the test's
  next call, so a state the answer changes is asserted before the restart
  (the handshake is `pending` on the old engine) and the restart's effect on
  the wire after `settle` (a handshake sent since the restart).
- **Writes behind the engine.** The session's sealed writes (history,
  identities, groups) and the store's contact writes go to the same slot
  file one at a time through the profile's gate ("Session", "One gate per
  profile"). A test that writes the store directly while an engine runs
  (`session.store.updateContact`) still holds the timers first, so the
  order of its write and a debounced save is the test's, not the clock's.
- **Slot holds.** `test/helpers/slotHolds.mjs` holds the real
  `node:fs/promises` calls core's slot code makes (rename, read, the
  directory sync's open, listing) and `subtle.encrypt`, until the test
  releases them; no product seam. To try an order the gate forbids, an
  overlap test gives the second operation up to 1 s (`UNORDERED_REACH_MS`)
  to reach its own hold: with the gate it waits and never gets there, so
  the test releases the first and goes on. **This is a declared departure
  from "never wait on time":** the bound only picks which order is tried,
  never pass or fail, and every such test asserts the final state, which
  must be right in both orders. On a very slow machine it can hide an
  overlap, never invent one. The test that runs every gated path behind a
  held call has a test timeout, which only turns a hang into a failure.
- **Work budgets.** `parser-fuzz.test.mjs` bounds the engine's work on
  hostile input with the test process's CPU time (`process.cpuUsage()`,
  `SETTLE_CPU_BUDGET_MS`), not wall time. Each test file runs in its own
  process, so the measure doesn't grow when other processes compete for the
  cores. With four suites in parallel a settle can take over 30 s of wall
  time while it uses under 3 s of CPU.
- **Padding.** Core pads a sealed message with a random tail of up to one
  step, so a message near a chunk limit is one chunk in some runs and two in
  others. Compare joined messages, never the number of chunks.
- **One delivery mode unless driver-dependent.** A scenario loop runs both
  fake networks only when its tests read or assert a capability on which
  they differ: `for (const [mode, makeNet] of modesFor(...names))`
  (`test/engine/helpers.mjs`), with `buildsFor` over the renderer `BUILDS`
  and `terminalBuildsFor` over the terminal builds. `DRIVER_DEPENDENT` lists
  the names: `presence`, `addById`, `invite`, `address`, `reactions`,
  `storeAndForward`, `maxTextBytes`, `media`, `handshake`,
  `groupIntroduction`, `reassemblyTimeoutMs` and `recordBytes`; an unknown
  name throws, and `test/engine/modes.test.mjs` checks that each one differs
  between the two `MODES` networks or the two `BUILDS`. With no name a loop
  runs `simplex-like`, the app's default network. A capability a test sets
  itself (`makeNet({ reactions: false })`, `outboxRetryMs`) is not a reason
  for both. Always run in every mode, with real files and no fs mocking:
  everything in `test/session/`, and the tests of an unlock, of hostile
  input and of slot and record writes, because those paths go through the
  driver. The key-change tests read `handshake` and keep both. In
  `groups.test.mjs` the tests that assert introductions, reachability or the
  member address keep both; the rest run one network over the same helpers
  (`crewOf`). `images.test.mjs` follows the same rule over its `media`
  combinations.

## New Identity

- **Top bar.** It has the red New Identity button (`danger`,
  `data-action="new-identity"`, `off-chat`) and the red Clear Messages
  (`data-action="clear-messages"`). About is in the Settings dialog
  (`data-action="about"`), not in the top bar or on the PIN screen. The
  `data-action` attributes let tests find a control by what it does, not by
  its words.
- **Flow.** A red confirm (`newIdentityWords`: what is deleted, and that
  deleted data may still be recoverable from the device's storage), then the
  PIN. Desktop: a PIN dialog in the page, `newIdentity({ pin })`, worded
  from the credential set ("Enter your passphrase" on desktop); a wrong
  entry shows the set's `incorrect` and asks again. Android (`credentials:
  'native'`): `openNewIdentity()` opens `NewIdentityActivity`, because
  `PinActivity` binds every PIN with the Keystore `pin-binding` key before
  Node sees it and a PIN typed in the page would never match. The activity
  binds the PIN, sends it only as the secret of `profile:new-identity` (a
  PIN channel in `dispatch.js`: refused without a secret, so the page cannot
  call it with a typed PIN), counts a wrong PIN in `Attempts`, and on
  success locks `Session` and opens `PinActivity`, which takes create mode
  from `app:state` (`create`, or no profile). `PinActivity` reads nothing
  from its launch intent: it is the exported launcher, so an intent extra
  there could be set by any caller. A create the host answers `false` to
  (the PIN is in use) counts in `Attempts` and shows `pin_in_use`; a create
  made while a profile was on the device does not clear `Attempts`.
- **Host channel `profile:new-identity`** (`{ pin }`, string or bytes):
  locked → `locked`; otherwise `session.destroy` with a stop that stops the
  engine. A wrong PIN answers `false` after `unlockFailureDelayMs`, as
  `profile:unlock` does. On success the session is gone and the reply is `{
  networks, halves, half }`: `networks` in a two-driver build, `halves` and
  `half` in a two-half build, `containerSizes` in a vault build. If the
  delete throws, the engine is stopped and the session locked before the
  error goes back. PIN bytes are zeroed on every path.
- **Always the create screen afterwards, with the same options as the first
  run.** The renderer shows onboarding and Android's `PinActivity` is forced
  into create mode even when other profiles are on the device: going back to
  the unlock screen would show that another profile exists. The network
  choice is shown there too, from the device's saved switches; it must not
  depend on whether other profiles are left. While the
  create permit is set `profile:create` takes `switches` and writes them to
  `drivers.json`, which are device-level and change for every profile on the
  device, as the Networks screen does. Without the permit `switches` is
  still refused once any profile exists. The next app start shows the unlock
  screen whenever any profile exists.
- **The create permit.** `profile:create` is refused while any profile
  exists, unless the host holds a one-shot, in-memory permit. Only a
  successful `profile:new-identity` sets it. It ends when a create has
  written its slot, when any PIN unlocks a profile, and with the process; it
  has no timeout, and a lock or a create that failed (a mismatched confirm,
  a collision) leaves it. While it is set `app:state` reports `create:
  true`, gives `networks` (two-driver builds) and `half` as it would on an
  empty device; the renderer's start and Android's PIN screen take create
  mode from that field. The refusal comes before any other check of the
  request and has no delay: it depends only on `hasProfiles`, which
  `app:state` gives to anyone. Without the permit the create form would be a
  test of whether a PIN is in use on the device, because core refuses a PIN
  that a profile already has (`PROFILE_COLLISION`), and no attempt would be
  counted.
- **A collision at create answers `false`** after `unlockFailureDelayMs`
  when profiles exist, as a wrong PIN does on `profile:unlock`, and nothing
  is written. The answer and the delay must not depend on which of a
  profile's PINs the new one matches. The renderer shows the credential
  set's `different` ("Choose a different passphrase." on desktop) and stays
  on the create form.
