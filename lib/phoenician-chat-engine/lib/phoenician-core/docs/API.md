# The public API

`js/api/chat.js` and `js/api/seal.js` are the public API of this folder.
`chat.js` gives a program contacts: an exchange of keys, a safety number, and
messages sealed for one contact. `seal.js` seals one secret to one recipient
and opens it only for the command it was sealed for. Every other file,
including the helpers in `js/api/`, is internal and can change in any release.

Both files run in Node 22 or later and in a browser. They import only files in
this folder. Import them in place, by relative path: there is nothing to
install or build.

## The promise

1. This promise covers the functions, inputs, results and error codes of
   `js/api/chat.js` and `js/api/seal.js`, as this page describes them, from
   version 1.1.0.
2. We change or remove one of them only in a new major version.
3. Before a removal, the function is marked as deprecated on this page and in
   the release notes for at least 12 months.
4. We may add functions, result fields, statuses, warnings and error codes in
   any release.
5. Treat a status you do not know as `ignored`, and an error code you do not
   know as "the call did nothing".
6. Not covered: every other file, the text of error messages, the `reason`
   field, the length and form of ids and safety numbers, algorithms, sizes,
   timing and speed.
7. A contact record or an identity saved through these files loads in every
   later 1.x release.
8. A release refuses a record that is newer than itself and does not change
   it.
9. A sealed secret keeps opening in later releases, with no end date, as long
   as you keep the identity it was sealed for.
10. The algorithms and formats the library writes may change in a minor
    release, and the release notes say so.
11. Two programs on different versions may then be unable to exchange keys
    until both update; the call fails with `OLDER_VERSION` or `NEWER_VERSION`
    and changes nothing.
12. After an update a contact may need a new exchange of keys; `info()` then
    shows a state other than `complete`.
13. A security problem may make us break any line above at once; the release
    notes will say what changed and why.
14. Even then, and in a new major version, the data you stored stays
    openable, by the library or by a converter we publish.
15. Nobody outside the project has reviewed the handshake or this API yet; a
    review may bring changes under lines 10 to 13.

## Version numbers

This folder has its own version number, in `package.json`, from 1.1.0 on.

- **Major:** a function, result or code on this page changes in a way that
  breaks a caller.
- **Minor:** an addition or a deprecation.
- **Patch:** anything else that changes the folder. A change to the internal
  files is not a major version, even when a program that imports them breaks.

## Rules for both files

- Every call returns a promise, except `commandMatches`.
- Every failure is a `PhoenicianError`, which both files export, with a `code`
  field. The message text is not covered by the promise.
- No error and no result carries a contact record, a name or a key.

## `js/api/chat.js`: 2 functions and 12 methods

```js
import { createContact, loadContact, PhoenicianError } from './js/api/chat.js';
```

Every method runs in the contact's queue. Every method can also fail with
`CLOSED` and `INTERNAL`, and every method that saves with `SAVE_FAILED`. The
last column lists the other codes.

| # | Call | Input | Result | Codes |
|---|---|---|---|---|
| 1 | `createContact` | `{ save }` | a Contact, already saved once | `BAD_ARGUMENT` |
| 2 | `loadContact` | `record, { save }`. `record` is the object `save` received | a Contact. It saves only if a key was due or new keys had to be made. With the clock guard active it loads and saves nothing | `BAD_ARGUMENT`, `BAD_RECORD`, `NEWER_VERSION`, `OLDER_VERSION`, `OTHER_DEVICE` |
| 3 | `contact.info` | none | `{ id, state, verified, keyChange, needsNewKeys, handshakeOwed }`. `state` is `new`, `in-progress` or `complete`. `keyChange` is null or a change id. `needsNewKeys` is true after status `keys-keep-changing` until `replaceMyKeys`. `handshakeOwed` is true while the peer is not known to have finished | none |
| 4 | `contact.handshakeTexts` | `{ maxChars }`, optional | a list of texts to send now, the reply first. Without `maxChars` one text. With it, parts that each fit. It changes nothing | `BAD_ARGUMENT` |
| 5 | `contact.receiveHandshake` | one text or one part | `{ status, reply, keyChange }`, with `have` and `need` for status `need-parts`, and `reason` for status `ignored`. `reply: true` means: send `handshakeTexts()` now. `keyChange` is the change id for status `key-changed` | `BAD_ARGUMENT`, `NOT_PARSEABLE`, `OLDER_VERSION`, `NEWER_VERSION`, `PRIVATE_KEY`, `INVALID_KEY`, `OWN_KEY`, `CORRUPT_REPLY`, `CLOCK_BEHIND`, `CLOCK_JUMPED` |
| 6 | `contact.answerKeyChange` | change id, `'accept'` or `'reject'` | `{ reply }`. After `'accept'` the contact is not verified | `BAD_ARGUMENT`, `NO_KEY_CHANGE`, `KEY_CHANGE_REPLACED`, `CLOCK_JUMPED` |
| 7 | `contact.replaceMyKeys` | none | `{ reply }`. A new exchange of keys is needed. It also forgets rejected keys | `CLOCK_JUMPED` |
| 8 | `contact.safetyNumber` | none | `{ digits }` | `NOT_READY`, `KEY_CHANGE_PENDING` |
| 9 | `contact.markVerified` | the digits the user compared | true, or false if they differ | `BAD_ARGUMENT`, `NOT_READY`, `KEY_CHANGE_PENDING`, `CLOCK_JUMPED` |
| 10 | `contact.seal` | `text, { lifetime }`. `lifetime` is `'1h'`, `'1d'`, `'1w'` or null | `{ bytes, id, expiresAt }` | `BAD_ARGUMENT`, `TOO_LONG`, `NOT_READY`, `KEY_CHANGE_PENDING`, `CLOCK_BEHIND`, `CLOCK_JUMPED` |
| 11 | `contact.open` | bytes | `{ repeated: false, type: 'text', id, text, lifetime, expiresAt, sentAt, warnings }`, or `{ repeated: true, id }` with no text | `BAD_ARGUMENT`, `NOT_READY`, `UNREADABLE`, `EXPIRED`, `UNSUPPORTED`, `CLOCK_JUMPED` |
| 12 | `contact.dropOldKeys` | none | the time to call it again, in ms since 1970, at most one day ahead, or null | `CLOCK_JUMPED` |
| 13 | `contact.confirmClock` | none | none. It ends the clock guard | none |
| 14 | `contact.close` | none | resolves when running calls are done. Later calls fail with `CLOSED` | none |

Notes on single rows:

- Row 1: the API stores no name and never puts one in an error. The program
  keeps the contact's name.
- Row 5: `started-over` happens when this side has answered nothing yet, the
  text holds the peer's key and a reply that does not open, and it has not
  happened in the last 24 hours. Any other reply that does not open is
  `CORRUPT_REPLY`; after three in 24 hours replies are `ignored` with
  `too-many-bad-replies`. These counts live in the object and start again on
  load.
- Row 5: a handshake text above 16,384 characters is `NOT_PARSEABLE`.
- Row 11: `type` is always `text` for now. A message of any other kind is
  `UNSUPPORTED`. `expiresAt` is null when `lifetime` is null. `sentAt` and
  `expiresAt` are in ms since 1970.
- Row 11: `warnings` is a list of words: `sent-long-ago`, `sent-in-future`,
  `characters-replaced`.
- Row 12: the time is capped at one day ahead because a timer set far ahead
  fires at once.

## `js/api/seal.js`: 7 functions and 1 method

### Command-bound secrets

A command-bound secret is a secret, such as a token or a password, sealed to
one recipient for one command. The recipient is an identity made with
`createIdentity`, usually one per machine or environment; whoever seals needs
only its public `recipient` text. `openSeal` opens the secret only with that
identity and only when the command it is given matches the one the secret was
sealed for (`WRONG_COMMAND` otherwise), and not after its `expiresAt`. A
secret can also be sealed for a pattern of commands or for any command.

The binding is checked when the secret is opened: it decides which command
the secret is handed to, and it does not limit what that command does with
it. Whoever holds the identity's private record can open the secret by naming
the command.

The Phoenician app doesn't use this file. It is used by the project's internal
development tools and is also available for use in other programs as part of
the Public API.

```js
import {
  commandMatches, createIdentity, loadIdentity, openSeal, PhoenicianError, readRecipient, readSeal, sealFor,
} from './js/api/seal.js';
```

| # | Call | Input | Result | Codes |
|---|---|---|---|---|
| 15 | `createIdentity` | none | an Identity, with the text to give to people who seal for it as `identity.recipient` | none |
| 16 | `loadIdentity` | a saved identity, in core's form or the compact form of the command-line tool, with an earlier identity inside it | an Identity | `BAD_RECORD`, `NEWER_VERSION` |
| 17 | `identity.secretRecord` | none | the record to store. It holds private keys | none |
| 18 | `readRecipient` | `text, { expectedFingerprint }`, the option optional | a Recipient: `{ text, fingerprint, outdated }`, opaque otherwise. `outdated` is true for a version 1 recipient, which `sealFor` refuses with `OLDER_VERSION` | `BAD_ARGUMENT`, `NOT_PARSEABLE`, `INVALID_KEY`, `NEWER_VERSION`, `WRONG_FINGERPRINT` |
| 19 | `sealFor` | `recipient, bytes, { label, kind, expiresAt }` and exactly one of `command` (a list of words, matched exactly), `commandPattern` (wildcards) or `anyCommand: true`. `recipient` is a Recipient from `readRecipient` | a sealed text | `BAD_ARGUMENT`, `BAD_LABEL`, `BAD_COMMAND`, `EMPTY_SECRET`, `TOO_LARGE`, `OLDER_VERSION`, `INVALID_KEY` |
| 20 | `openSeal` | `identity, text, { command }` | `{ secret, label, kind, command, expiresAt }` | `BAD_ARGUMENT`, `NOT_PARSEABLE`, `NEWER_VERSION`, `TOO_LARGE`, `WRONG_RECIPIENT`, `EXPIRED`, `WRONG_COMMAND`, `CORRUPT` |
| 21 | `readSeal` | text | `{ label, kind, command, expiresAt, recipientId }`. Nothing is opened and nothing is checked | `NOT_PARSEABLE`, `NEWER_VERSION`, `TOO_LARGE`, `CORRUPT` |
| 22 | `commandMatches` | pattern, command | true or false, at once | none |

Every call of this file but `commandMatches` can also fail with `INTERNAL`.

Notes on single rows:

- Row 19: `command` is escaped inside `sealFor`, so a `*` in it is a plain
  character.
- Rows 20 to 22: `command` in a result is the list of words as stored, in the
  form `commandPattern` takes, or null for a secret any command may open.
  `commandMatches(result.command, words)` therefore works on it. `openSeal`
  takes the plain words the program is about to run.
- Row 19: `expiresAt` is in ms. A time in the past is `BAD_ARGUMENT`. Leaving
  out all three command options is `BAD_ARGUMENT`.
- Rows 19 to 21: `kind` is a word. `sealFor` takes `value` (the default) and
  `file`; `openSeal` and `readSeal` can also return `file-key`.
- Row 18: `expectedFingerprint` is optional: a program that shows the
  fingerprint first has none to pass.
- Rows 20 and 21: a text longer than the longest one `sealFor` can write is
  `TOO_LARGE`.
- Row 21: no result has a version field.

`EXPIRED` and `WRONG_COMMAND` from `openSeal` come from a header that is not
yet checked, so they say nothing certain about the sealer.

## What every status, code and warning means

"Show" says whether the program may show the user a text of its own for it.
All of them are safe to show to the local user. None may cause an automatic
answer to the peer (see the rules below).

Statuses of `receiveHandshake`:

| Status | When | Show | What the program should do |
|---|---|---|---|
| `need-parts` | one part of a split text arrived | optional, with `have` and `need` | wait for the other parts |
| `unchanged` | the text told nothing new | no | nothing |
| `applied` | the text was taken in; the exchange is not complete | no | send if `reply` is true |
| `complete` | this side has finished the exchange | yes | send if `reply` is true. Open messages that were held |
| `mismatch` | the peer's confirmation does not fit the keys held | yes, as a warning | do not block sending: the text can be forged. Ask the people to compare the number |
| `key-changed` | the peer offered a key other than the one held | yes: ask the user | call `answerKeyChange` with the user's answer. Sending is refused until then |
| `keys-keep-changing` | a second change arrived after one was accepted and before completion | yes | call `replaceMyKeys`, then exchange again |
| `started-over` | a forged or damaged first reply made this side make new keys | optional | send `handshakeTexts()` again |
| `ignored` | the text was dropped. `reason` is for logs only: `old-key`, `rejected-key`, `old-reply`, `too-many-bad-replies` | no | nothing. An unknown status is treated like this one |

Error codes:

| Code | Raised by | When | Show | What the program should do |
|---|---|---|---|---|
| `BAD_ARGUMENT` | any | a wrong input type or value from the program itself | no | fix the program |
| `BAD_RECORD` | `loadContact`, `loadIdentity` | the saved record is not one, or is damaged | yes | restore a correct copy, or make a new contact |
| `NEWER_VERSION` | load, handshake, seal | the data was written by a newer release. Nothing was changed | yes: "update this program" | update |
| `OLDER_VERSION` | load, handshake, `sealFor` | the data or the recipient is of a version this release no longer takes | yes: "the other side must update" | ask for a new key text or recipient text |
| `OTHER_DEVICE` | `loadContact` | the record is locked to the device that wrote it | yes | move the contact through a backup instead |
| `CLOSED` | any method | `close` was called | no | load the contact again |
| `SAVE_FAILED` | any saving call | the program's `save` rejected. No result was given out | yes | fix storage, then repeat the call |
| `INTERNAL` | any | an error nobody expected | yes, as a fault | report it. The call did nothing |
| `NOT_PARSEABLE` | handshake, seal | the text is not a key text, a sealed text or a recipient text, or is too long | yes | ask for the text again |
| `INVALID_KEY` | handshake, `readRecipient`, `sealFor` | a key in the text is not a valid key | yes | ask for the text again |
| `PRIVATE_KEY` | `receiveHandshake` | the text holds a private key | yes: "this is a private key, do not share it" | drop the text; ask for the public key text |
| `OWN_KEY` | `receiveHandshake` | the text holds this contact's own key | yes: "this is your own key" | nothing |
| `CORRUPT_REPLY` | `receiveHandshake` | the peer's reply does not open or its check fails | yes | wait for a correct reply. If it stays, `replaceMyKeys` |
| `CLOCK_BEHIND` | `seal`, `receiveHandshake` | the clock is behind the time the keys have reached | yes: "check the date and time" | wait, or correct the clock |
| `CLOCK_JUMPED` | rows 5 to 7 and 9 to 12 | the newest receive key is more than 30 days old. No key is dropped and nothing is saved | yes: ask whether the date is right | call `confirmClock()` when the user says the clock is right |
| `NO_KEY_CHANGE` | `answerKeyChange` | no change waits | no | read `info()` again |
| `KEY_CHANGE_REPLACED` | `answerKeyChange` | a newer key replaced the one the user saw | yes: ask again | ask with the new change id |
| `NOT_READY` | number, verify, `seal`, `open` | the exchange is not complete | yes | finish the exchange. Keep a message that failed in `open` and try it after `complete` |
| `KEY_CHANGE_PENDING` | number, verify, `seal` | a key change waits for the user | yes | ask the user |
| `TOO_LONG` | `seal` | the text is over the limit | yes | split the text |
| `UNREADABLE` | `open` | no key opened the bytes | yes | nothing. Never answer the peer because of it |
| `EXPIRED` | `open`, `openSeal` | the message is real and its time limit has passed, or the secret's time limit has passed | yes | nothing |
| `UNSUPPORTED` | `open` | the message is real and of a kind from a newer sender | yes: "update this program" | update |
| `WRONG_FINGERPRINT` | `readRecipient` | the recipient differs from `expectedFingerprint` | yes | do not seal |
| `BAD_LABEL`, `BAD_COMMAND`, `EMPTY_SECRET` | `sealFor` | the label, command or secret cannot be sealed | yes | fix the input |
| `TOO_LARGE` | `sealFor`, `openSeal`, `readSeal` | the secret or the text is over the limit | yes | use a smaller secret |
| `WRONG_RECIPIENT` | `openSeal` | the secret was sealed for another identity | yes | use the right identity |
| `WRONG_COMMAND` | `openSeal` | the command is not the one the secret was sealed for | yes | run the command it was sealed for |
| `CORRUPT` | `openSeal`, `readSeal` | the sealed text is damaged or was changed | yes | ask for it again |

Warnings of `open`:

| Warning | When | Show | What the program should do |
|---|---|---|---|
| `sent-long-ago` | the sender's time is far behind the clock | yes | show the message with the note |
| `sent-in-future` | the sender's time is ahead of the clock | yes | the same |
| `characters-replaced` | hidden characters were replaced in the text before it was returned | yes | the same |

## The rules that go with it

1. **Saving order.** A handshake call saves, then returns. `seal` drops due
   keys, saves, then seals and returns. `open` drops due keys and saves,
   opens, records the message as seen, saves, then returns. So the first
   `open` in a time slot can save twice. A failed save gives `SAVE_FAILED` and
   no output.
2. **What `save` gets.** `save(record, extra)`. `record` is a copy of the
   whole contact record: a JSON-safe object that holds private keys in plain
   form. `extra.message` is the opened message, only from `open`, so a program
   can store record and message in one step. `save` must resolve only when the
   data is on disk. `save` must not wait for another call on the same contact:
   that waits for ever. The error from `save` is not attached to
   `SAVE_FAILED`.
3. **One object per contact.** One live Contact per saved record, in one
   process. Two objects, tabs or processes overwrite each other, and nothing
   detects it. A Contact cannot be cloned or sent to another page:
   `structuredClone(contact)` gives `{}`.
4. **One pair of devices.** A Contact is one pair of devices. A second device
   or a group is a new object. `verified` and `safetyNumber` cover this pair
   only.
5. **Opaque values.** `id`, the change id, the message `id`, `fingerprint`,
   `recipientId` and `digits` are texts with no promised length or alphabet.
   Compare them, store them, show `digits`; do not parse them.
6. **Unknown codes and statuses.** New statuses, fields, warnings and codes
   may appear in any release. An unknown status means `ignored`. An unknown
   code means the call did nothing. `reason` is for logs and is not covered.
7. **No automatic answer.** No code or status may cause an automatic message
   to the peer. A different answer for `EXPIRED` than for `UNREADABLE` would
   tell someone who replays recorded bytes that they were real.
8. **A waiting key change** ends only by the user's answer or by a newer key.
   An old handshake text does not clear it.
9. **The clock guard.** If a complete contact's newest receive slot is more
   than 30 days old, every method that would drop a key or save (rows 5 to 7
   and 9 to 12) fails with `CLOCK_JUMPED` until `confirmClock()`. Loading,
   `info`, `handshakeTexts` and `safetyNumber` still work.
10. **Text only.** `seal` and `open` carry text. Files, text over the limit,
    binary handshake records and "which contact is this message from" are not
    covered.

## What stays your program's duty

- Protect the saved contact record. Core gives your program each contact as a
  record to store, through the `save` function you pass in. The record holds
  the contact's private keys in plain form: core doesn't encrypt it. Anyone
  who reads a copy can open the messages that contact sends you and seal
  messages to them in your name, until the keys change. Encrypt the record
  before it is stored, with a key that isn't kept beside it, such as one from
  the operating system's key store or one derived from a passphrase, and keep
  it out of logs, crash reports and backups that aren't encrypted the same
  way.
- If several contacts share one file, serialize the writes.
- Keep one live object per contact, and never load an old copy. A restored
  copy is not detected.
- Send the handshake when `reply` or `handshakeOwed` says so, with a growing
  delay.
- Keep messages that fail with `NOT_READY` and open them after `complete`.
- Send messages again and acknowledge them. Bytes kept too long stop opening:
  seal the text again.
- Call `dropOldKeys` at the time it returns, and delete shown messages at
  `expiresAt`. The API cannot delete while the program is off.
- Put the key-change question to a person, and have a person compare the
  number. `markVerified((await contact.safetyNumber()).digits)` always
  succeeds, and nothing can prevent it.
- Open every held message before accepting a key change or calling
  `replaceMyKeys`. Undelivered messages under the old keys become unreadable.
- The first key of a new contact is taken without a question. Only the
  compared number protects it.
- Keep the system clock right. Under 30 days ahead, a wrong clock still costs
  keys.
- A program with no user must decide in advance what it does when a key
  change stops sending.
- Seal: check the recipient's fingerprint. An opened secret proves nothing
  about who sealed it, and a sealed text opens any number of times.
  `readSeal` shows unchecked fields.
- Delete every copy of a deleted contact. Call `close` first.

Costs your program will see: a timer that follows `dropOldKeys` saves each
contact every 10 minutes, about 144 saves of a 16,640-character record in one
idle day. Every save rewrites the repeat list: 5,000 messages in a week make
the record about 308 KB instead of 13 KB. The first call after an idle day does
about 1,032 key derivations.
