# How the code fits together

This is a map for someone new to the code. It names the layers, says where to
start in the five main files, and follows six flows from one function to
the next. It says what the code does. The reasons are in
[DESIGN.md](DESIGN.md).

Every name is given with its file, so you can search for it. A name that
starts with `#` is a private method of a class. A name in quotes, such as
`'chat:send'`, is a channel of the host.

## The layers

From the bottom up:

| Layer | Where | What it does | What it doesn't do |
|---|---|---|---|
| Core | `lib/phoenician-core/` | Keys, handshake, message encryption, padding, encrypted storage, the encoding of what travels inside a message | No network, no screens |
| Drivers | One folder per network, in the app's source | Connect to one network and carry texts, handshakes and files | Never see a message's plaintext or its keys |
| Engine | This folder | Profiles, contacts, sending and receiving, files, and the front ends | Never imports a driver |
| App | The app's source | The brand: name, drivers, settings, texts, packaging | No chat logic |

An app passes its brand to an entry point, and the entry point calls
`brandDrivers` in `desktop/brand.js` to make the drivers. From there the
driver objects go to the session and the engine as arguments. That is why the
tests can use `createFakeDriverNetwork` in `src/driver/fake.js`, an in-memory
network, in place of Tox or SimpleX. The methods and events a driver must have
are listed as `DRIVER_METHODS`, `CONNECTION_METHODS` and `DRIVER_EVENTS` in
`test/conformance/driver-conformance.mjs`.

Inside this folder a call passes through these parts:

```text
desktop/renderer/app.js                      terminal/controller.js
   |  desktop/preload.cjs (Electron)            |
   |  android/web/bridge.js (Android)           |
   v                                            |
desktop/host.js                                 |
   |                                            |
   +--------> src/engine/engine.js <------------+
                 |                |
                 v                v
     src/session/session.js    a driver's connection
```

Electron and Android share the renderer and the host. The terminal client has
no host: `runTerminal` in `terminal/run.js` opens the session and the engine
itself.

## Words used below

- **Session**: an unlocked profile. It holds the decrypted contacts, history
  and network identities, and saves them.
- **Room and slot**: the two formats of a profile on disk. A room is the
  current one, used on Linux and Android. A slot is the older one. It is still
  used on other systems and for a profile with a file store.
- **Lane**: one running driver inside the engine, with its connection and its
  waiting pieces.
- **Ref**: a driver's own name for a contact. The engine stores it and gives
  it back, and doesn't read it.
- **Half**: a profile has separate network identities for direct connections
  and for Tor. An unlock uses one of the two halves.
- **Vault**: up to 32 images a person chose to keep in their profile.
- **File store**: a fixed-size encrypted file beside the profile, for larger
  files. The code calls it the container. Only an app whose brand sets
  `vaultMode` has one.

## The five main files

Each table names functions in the file of its heading.

### `src/engine/engine.js`

The engine: one object per unlocked session. It knows the contacts, talks to
the drivers, encrypts and decrypts through core, and tells the front end what
happened through events. All of its work goes through one queue, so two
operations never change a contact at the same time.

| Start from | What it does |
|---|---|
| `buildEngine`, `startBuiltEngine` | Check the options and make the engine, then start it |
| `startEngine` | Both in one call |
| `start`, `#startLane` | Load the history and groups, then open one connection per driver and listen to its events |
| `#run`, `#handle` | The queue: `#run` for a call from the front end, `#handle` for an event |
| `#view` | What a front end gets to see of a contact |
| `send`, `#queueText`, `#drain` | Sending |
| `#onText`, `#receiveDecoded` | Receiving, and sorting a decrypted text by its kind |
| `#onHandshake`, `#sendKey` | The handshake |
| `#sendLane` | Which network carries the next message to a contact who has two |
| `#startGroups` | Connects the group layer from core |
| `stop`, `#shutDown` | Save, close every connection, clear the memory |

Helpers that need little of the engine's state are beside it:
`createMediaSession` and `createImageInbox` in `src/engine/media.js` for
images, `createStoreTransfers` in `src/engine/transfer.js` for streamed files,
and `createMirror` in `src/engine/mirror.js` and `createDeviceFiles` in
`src/engine/deviceFiles.js` for a person's own devices.

### `src/session/session.js`

Profiles on disk. It finds the profile a PIN opens, decrypts it, and returns
the session that the engine reads and saves through. It stores the history,
but doesn't send, receive or decrypt messages.

| Start from | What it does |
|---|---|
| `openProfiles` | Opens the data folder and returns the functions that list, open, make and change profiles |
| `unlock` | Opens a profile with a PIN |
| `openDecided`, `openWithContainer` | Open a slot, with its file store if it has one |
| `makeSession` | The session of a slot: identities, history, groups, images, Vault, `lock` |
| `create` | Makes a new profile |
| `writeExtras` | Encrypts everything beside the contacts and writes the slot |
| `fitHistory` | Drops the oldest entries when the history no longer fits its fixed size |

The room format is in files of its own. `createRoomProfiles` in
`src/session/roomProfiles.js` is their front door, `createRoomUnlock` in
`src/session/roomUnlock.js` opens and saves a room, `createRoomStore` in
`src/session/roomStore.js` reads and writes its files, and `makeRoomSession` in
`src/session/roomSession.js` returns a session of the same shape as
`makeSession`. The file store is in `src/session/container.js`; start
from `openContainer` in `src/session/container.js`.

### `desktop/host.js`

What stands between the screens and the engine, on Electron and on Android. It
holds the session and the engine while the app is unlocked. It checks every
argument that comes from the screens, and cleans the text that goes to them.

| Start from | What it does |
|---|---|
| `createDesktopHost` | Makes the host. Everything else is inside it. |
| `handlers` | One function per channel. This is the list of all the screens can ask for. |
| `forward` | One function per engine event: what the screens are told |
| `begin`, `beginSession` | During an unlock: keep the session and start Tor if it was chosen |
| `startAfterTheAnswer`, `startDueEngine` | After the unlock is answered: start the engine |
| `buildSessionEngine` | Calls `buildEngine` with the session, the drivers and the settings |
| `lockNow` | Stops the engine and locks the session |
| `reopenTorHalf` | Restarts Tor and the engine while the profile stays unlocked |
| `wrapped` | Turns a result or an error into the reply the screens get |

`launchDesktop` in `desktop/launch.js` makes the Electron window and connects
these channels to it. `runAndroidNode` in `android/node/run.js` does the same
for Android, through `createDispatcher` in `android/node/dispatch.js`.

### `desktop/renderer/app.js`

The screens, for Electron and Android. Plain JavaScript without a framework.
One `state` object holds what is shown, and `render` draws the page again from
it. The page can only call the host's channels; it has no access to Node.

| Start from | What it does |
|---|---|
| `start` | The first call: shows the unlock screen, the first-run screen or the chats |
| `state` | Everything the page knows |
| `call` | Calls a host channel and throws if the reply is an error |
| `refresh`, `render` | Read the overview from the host, and draw the page |
| `onEvent` | What happens when the host reports something |
| `showUnlock`, `enter` | The unlock screen, and the step after it |
| `sidebar`, `conversation` | The two halves of the chat screen |
| `sendFrom` | What the Send button does |
| `showVault`, `vaultHome` | The Vault, and the whole page of an app with a file store |

Elements are made with `el` in `lib/phoenician-core/js/lib/dom.js`, which adds
strings as text and not as HTML.

### `terminal/controller.js`

The commands of the terminal client. It turns a typed line into a call on the
engine, and an engine event into a printed line. It takes the function that
prints as an argument, so the tests run it without a terminal.

| Start from | What it does |
|---|---|
| `createController` | Makes the controller. Everything else is inside it. |
| `handleLine` | One typed line: a command, or a message to the open conversation |
| `commands` | One function per command, such as `/chat` or `/safety` |
| `listeners` | One function per engine event |
| `send` | Sends a message and prints it |

`runTerminal` in `terminal/run.js` reads the options, asks for the passphrase
with `unlockByPin` in `terminal/run.js`, makes the engine, and hands the input
to `chat` in `terminal/run.js`, which makes the controller, shows the prompt and
starts the engine.

## Flow: handshake

Two people become contacts and agree on keys.

1. One person gives out an address or a one-time link, and the other uses it.
   `addFriend` in `src/engine/engine.js` takes an address. `createInvitation`
   in `src/engine/engine.js` makes a link, and `addContact` in
   `src/engine/engine.js` uses one.
2. An address leads to a request on the other side. `#onRequest` in
   `src/engine/engine.js` reports it, and `acceptRequest` in
   `src/engine/engine.js` accepts it.
3. In each case `#newContact` in `src/engine/engine.js` makes the contact, and
   `createContactRecord` in `lib/phoenician-core/js/core/contact.js` makes a
   key pair for this contact alone.
4. The driver reports that the two are connected. `#onReachable` in
   `src/engine/engine.js` then sends our public keys with `#sendKey` in
   `src/engine/engine.js`.
5. The other side's keys arrive in `#onHandshake` in `src/engine/engine.js`.
   `applyHandshakePayload` in `lib/phoenician-core/js/core/contact.js` checks
   them and returns the fields to store. If the other side still needs an
   answer, `#sendKey` in `src/engine/engine.js` sends one.
6. When both sides have what they need, the engine emits `handshake` and
   sends what was waiting.
7. The two people compare the digits from `safetyNumber` in
   `src/engine/engine.js`. If they match, `verify` in `src/engine/engine.js`
   marks the contact as verified.

If a contact who already has keys sends a new one, nothing is replaced.
`#keyChangeArrived` in `src/engine/engine.js` stores the new key as waiting,
and no message can be sent to that contact until the person decides, with
`acceptKeyChange` in `src/engine/engine.js` or `rejectKeyChange` in
`src/engine/engine.js`. An accepted key starts as not verified.

The handshake itself is specified in
[v6-handshake.md](../lib/phoenician-core/docs/v6-handshake.md).

## Flow: send

1. The text comes from `sendFrom` in `desktop/renderer/app.js` through the
   channel `'chat:send'` in `desktop/host.js`, or from `handleLine` in
   `terminal/controller.js`. Both end in `send` in `src/engine/engine.js`.
2. `#queueText` in `src/engine/engine.js` refuses if a new key is waiting for
   a decision. Otherwise `#seal` in `src/engine/engine.js` encrypts the text
   with `encodeMessageWire` in `lib/phoenician-core/js/core/message.js`. That
   also fails until the handshake is complete.
3. A copy goes into the history with `#record` in `src/engine/engine.js`,
   unless history is turned off for this contact. The encrypted message
   goes into the outbox, a queue per contact. The outbox is only in memory.
4. `#drain` in `src/engine/engine.js` empties the outbox when the handshake is
   complete and the contact can be reached. `#sendLane` in
   `src/engine/engine.js` picks the network. The message leaves as base64,
   cut by `splitTextRun` in `lib/phoenician-core/js/lib/parts.js` if it is
   longer than one text of that network.
5. The driver reports a receipt. `#onReceipt` in `src/engine/engine.js` marks
   the message as delivered. On a network that doesn't hold messages for a
   contact who is away, `#requeueUnconfirmed` in `src/engine/engine.js` puts
   the ones without a receipt back in the outbox after a lost connection.

## Flow: receive

1. A text from the driver arrives in `#onTextThenAck` in
   `src/engine/engine.js`. When the engine is done with it, it tells the
   driver, which can then drop its own copy.
2. `#onText` in `src/engine/engine.js` puts cut messages together again, with
   `createTextJoiner` in `lib/phoenician-core/js/lib/parts.js`. It drops a
   repeat that came over another network, or over one that doesn't hold
   messages. Any other repeat of a plain message is shown with a warning.
3. `decodeMessageWire` in `lib/phoenician-core/js/core/message.js` decrypts
   it. A text that doesn't open becomes a warning and is never shown as a
   message.
4. `#receiveDecoded` in `src/engine/engine.js` looks at what was inside:
   another network's address, a frame from an own device, a group frame, an
   image frame, a reaction, or a plain message. The first five each go to a
   method of their own.
5. A plain message is kept with `#record` in `src/engine/engine.js` and
   emitted as `message`, cleaned by `safeText` in
   `lib/phoenician-core/js/lib/text.js`.
6. `forward` in `desktop/host.js` passes the event on, and `onEvent` in
   `desktop/renderer/app.js` shows it. In the terminal, `listeners` in
   `terminal/controller.js` prints it.

A message's key can be out of reach for a moment, because the device guards
the keys of expiring messages. `#keepForLater` in `src/engine/engine.js` then
keeps the encrypted message, and `#retryInbox` in `src/engine/engine.js` tries
again.

## Flow: unlock

1. The PIN or passphrase comes from `showUnlock` in `desktop/renderer/app.js`
   or `unlockByPin` in `terminal/run.js`. On Android it is typed into a native
   screen, `PinActivity` in
   `android/app/src/main/kotlin/chat/phoenician/engine/PinActivity.kt`, and
   goes to Node without passing through the web page.
2. The channel `'profile:unlock'` in `desktop/host.js` turns it into bytes and
   calls `unlock` in `src/session/session.js`. The bytes are overwritten
   afterwards, and a wrong PIN is answered after a fixed delay. The terminal
   calls `unlock` itself, without that delay.
3. `unlockBoth` in `src/session/roomProfiles.js` tries the PIN on the profiles
   of both formats: `scanProfiles` in `lib/phoenician-core/node/profiles.js`
   for slots, and `attempt` in `src/session/roomUnlock.js` for rooms. The key
   is made from the PIN with Argon2id, which is slow on purpose.
4. For a room, `commit` in `src/session/roomUnlock.js` decrypts the state,
   drops the keys that have expired, and writes the room again under new keys.
   `makeRoomSession` in `src/session/roomSession.js` returns the session.
5. Where rooms are in use, a slot without a file store is moved into a room,
   by `migrate` in `src/session/roomProfiles.js`. Any other slot is decrypted
   and written again by `openDecided` in `src/session/session.js`.
6. `begin` in `desktop/host.js` starts Tor if it was chosen, and the unlock is
   answered. `startAfterTheAnswer` in `desktop/host.js` then starts the engine:
   `start` in `src/engine/engine.js` loads the history and connects each
   network. The page reads its contacts when the host reports that the
   engine is up.
7. Locking goes the other way. `lockNow` in `desktop/host.js` stops the
   engine, which saves first, and then calls the session's `lock` in
   `src/session/session.js` or `lock` in `src/session/roomSession.js`. Both
   clear the decrypted data.

A change made while unlocked is saved by the session. A slot is written at
each change. A room collects the changes of a few seconds and writes them
together, in `commitInQueue` in `src/session/roomSession.js`.

## Flow: files

**An image in a chat.**

1. `sendImage` in `src/engine/engine.js` first sends an announcement, a normal
   encrypted message with the image's type, size and key.
2. On a network with file transfer, the image is encrypted under that key. The
   receiver asks for it with `fetchImage` in `src/engine/engine.js`, and
   `serve` in `src/engine/media.js` sends it. On a network without,
   `imageFrames` in `src/engine/media.js` cuts the image into pieces, and each
   piece travels inside a normal encrypted message.
3. `fileDone` in `src/engine/media.js` or `onPiece` in `src/engine/media.js`
   checks the whole image against its announcement.
4. `#keepInCell` in `src/engine/engine.js` stores it encrypted in one of the
   profile's image places, if the contact's messages are kept.

**The Vault.** `keepInVault` in `src/engine/engine.js` copies a kept image
into the Vault, and refuses one that expires. An image from a contact can
leave the profile as a plain file only after its sender allowed it with
`allowExport` in `src/engine/engine.js`.

**The file store.** `addToStore` in `src/engine/engine.js` checks the type of
a file and writes it, encrypted, with `openStore` in
`src/session/container.js`. `storeFile` in `src/engine/engine.js` reads a part
of one. `takeSealedFile` in `src/engine/engine.js` takes in a file that was
encrypted elsewhere. It waits apart from the others until the person accepts
it with `acceptQuarantined` in `src/engine/engine.js`.

## Flow: own devices

A person can mark a contact as another device of their own, and send it files
from the Vault.

1. On each device, `markOwnDevice` in `src/engine/engine.js` marks the other.
   It needs the digits of the safety number that was shown, and compares them
   again. Frames from a contact without this mark are ignored.
2. `sendVaultFileToDevice` in `src/engine/engine.js` encrypts the file with
   `sealSourceFile` in `src/engine/mirrorSource.js` and sends its description
   and key in an encrypted message.
3. The other device decides whether it can take the file, and answers. With a
   file store, `sourceAdd` in `src/engine/mirror.js` does this. Without one,
   `createDeviceFiles` in `src/engine/deviceFiles.js` does.
4. `#vaultSendAnswered` in `src/engine/engine.js` then sends the file: as a
   stream to a device with a file store, as an image to any other.
5. The file waits on the other device until the person accepts it there, with
   `acceptQuarantined` in `src/engine/engine.js` or `acceptDeviceFile` in
   `src/engine/engine.js`.

Two devices that both have a file store can also compare their lists and send
each other what is missing. `startExchange` in `src/engine/engine.js` opens
such an exchange, and `createMirror` in `src/engine/mirror.js` runs it: each
side sends its list, `apply` in `src/engine/mirror.js` works out the
difference, and `sendNext` in `src/engine/mirror.js` sends the files. No front
end in this folder calls it yet.

## Where to read more

| Question | Section of [DESIGN.md](DESIGN.md) |
|---|---|
| How a profile is stored, locked and changed | "Session" |
| How the file store is laid out | "Container" |
| How a slot becomes a room | "Migration of an old profile" |
| Why the engine does what it does | "Engine" |
| The terminal client's rules | "Terminal" |

The [README of Phoenician Core](../lib/phoenician-core/README.md) has a table
of core's files.
