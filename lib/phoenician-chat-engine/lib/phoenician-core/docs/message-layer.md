# Phoenician: the message layer

Text of 2026-12-26.

This is the written argument for the layer after the handshake: how a
message is sealed and opened under the chain keys, what each AES-256-GCM
call in core rests on, and where the argument is ours rather than a
standard's. It sits beside `docs/v6-handshake.md`, which ends at the two
directional roots (its §5.1 gives the chain derivation this document
starts from).

**Line numbers.** Every `file:line` below is in core's source at commit
`560d7d3`. Lines marked *E* are in `phoenician-chat-engine` at commit
`0c30b83`. A standards claim names its section; a source that was not read
is marked *not checked*, and no number is given from it.

**Scope.** Message sealing and opening, the chain keys, the sealed held
keys, container blocks and vault chunks. The other AES-GCM sites in core
are listed in §2 with what they rest on, but argued elsewhere: the room
record is outside this doc (see T75), and seal v2 is in
`docs/v6-handshake.md` §12. The message payload layout is in
`js/lib/envelope.js` and REFINEMENTS.md §26.

**The model.** `formal/messages.spthy` is the symbolic model of this
layer; §10 says what it covers and how it joins the handshake model. Its
prover results are in `formal/messages-results.json`. This document states
no result.

Contents:

1. What the layer is
2. AES-256-GCM per call site
3. Random nonces under a slot key: seals per slot
4. Zero and counter nonces under single-use keys
5. HKDF as the key schedule
6. Binding without associated data, and trial opening
7. Key commitment
8. The sender sets the timestamp
9. The replay window
10. The formal model and its join to the handshake
11. Stated limits
12. Sources

## 1. What the layer is

- Each contact holds two 32-byte roots, one per direction, split from one
  HKDF-SHA-384 output (`js/lib/crypto.js:233-241`). The send chains are
  seeded from one and the receive chains from the other
  (`js/core/contact.js:207-231`).
- Each root gives three class roots, `h`, `d` and `w`, and each class a
  chain (`seedClassChains`, `js/lib/chain.js:192-201`;
  `seedSealedClassChains`, `:472-487`). A slot's message key is
  `HKDF(chainKey, "phoenician/v5/msg")` (`collectHeld`, `:110-117`;
  `fillRows`, `:399-411`): one key per contact, direction, class and slot,
  not one per message.
- Slots are 600 s (`h`), 3,600 s (`d`) and 86,400 s (`w`), and a slot key is
  deleted at `(slot + 1 + graceSlots) * slotSeconds`
  (`js/lib/chain.js:9-13, 69-71`).
- A message is the payload (frame type, timestamp, lifetime, text,
  padding; `js/lib/envelope.js`) sealed with `sealMessage` under the
  sending chain's key for the current slot (`sealUnderChains`,
  `js/core/message.js:108-117`; `sendKey`, `:84-89`). The wire is
  `nonce(12) ‖ ciphertext ‖ tag(16)` (`js/lib/crypto.js:19-21, 289-293`).
- The receiver tries its held receive keys in a fixed order until one
  opens (§6), then checks the frame type and that the lifetime belongs to
  the class whose key opened it (`checkOpened`, `js/core/message.js:146-151`).
- There is no re-key: a frame type other than 0 is refused
  (`js/core/message.js:148`; `js/lib/envelope.js:21`; test
  `test/core/message.test.mjs:623`).

## 2. AES-256-GCM per call site

Every site uses WebCrypto AES-GCM with a 256-bit key, a 12-byte IV and the
default 16-byte tag. That is `AEAD_AES_256_GCM` of RFC 5116 §5.2 (key 32
bytes, nonce 12 bytes, tag 16 bytes), and the IV length SP 800-38D
§5.2.1.1 recommends ("it is recommended that implementations restrict
support to the length of 96 bits"). The condition every site must meet is
RFC 5116 §3.1 (a distinct nonce for each invocation under a fixed key) and
SP 800-38D §8: "The probability that the authenticated encryption function
ever will be invoked with the same IV and the same key on two (or more)
distinct sets of input data shall be no greater than 2^-32." For random
IVs SP 800-38D §8.3 adds: "The total number of invocations of the
authenticated encryption function shall not exceed 2^32 ... with the given
key."

| Site | Key | IV | Associated data | What it rests on | Argued in |
|---|---|---|---|---|---|
| `sealMessage` / `openMessage`, `js/lib/crypto.js:289-293, 295-309` | slot key per contact, direction, class and slot | random 12 bytes | none | RFC 5116 §3.1; SP 800-38D §8, §8.3. Test: `test/lib/crypto.test.mjs:224` | §3, §6, §7 |
| `sealBytes` / `openBytes`, `js/lib/crypto.js:311-319, 321-335` | the caller's: a media key (`js/core/media.js:43-45, 196, 205`), a mirror list key drawn per list (`js/core/mirror.js:205-206, 226`), the history key (`js/lib/crypto.js:349-366`), a vault wrap key (`js/lib/vault.js:178, 249, 593`), a seal v2 key (`js/lib/seal.js:326, 345`) | random 12 bytes | the caller's label or header | RFC 5116 §3.1; SP 800-38D §8, §8.3 | this table |
| `encryptText` / `decryptText`, `js/lib/crypto.js:395-406` (backups `:411-425`; at-rest vault `:427-443`, keys from `js/lib/kdf.js:89-106`) | PBKDF2, HKDF or the unlock stretch over a human secret | random 12 bytes | none | RFC 5116 §3.1; SP 800-38D §8, §8.3. The key's strength is the secret's | device storage, not here |
| `sealHeld` / `openHeld`, `js/lib/chain.js:288-311` | `HKDF(deadline key, held label ‖ chain nonce ‖ slot)` | zero | state byte ‖ class | SP 800-38D §8 under single use; SP 800-38F §3.1 for sealing a key | §4.1 |
| sealed ring cells, `js/lib/sealedRing.js:45-52, 91-94, 143` | `HKDF(deadline key, cell label ‖ ring id ‖ class ‖ slot)` | random 12 bytes | version ‖ ring id ‖ class ‖ slot | RFC 5116 §3.1; SP 800-38D §8; SP 800-38F §3.1 | device storage, not here |
| `sealBlock` / `openBlock`, `js/lib/container.js:46-72` | `HKDF(root, block label ‖ salt ‖ index)`, fresh 16-byte salt per seal | zero | none | SP 800-38D §8 under single use; RFC 5869 §3.2 | §4.2 |
| vault chunks, `js/lib/vault.js:487, 542` | `HKDF-SHA-384(file key, chunked label ‖ file id ‖ chunk size)` (`:421-432`) | 7 zero bytes ‖ chunk index (4) ‖ final flag (1) (`:51-53, 434-439`) | none | STREAM (Theorem 2); RFC 5116 §3.1 | §4.3 |
| room helpers `aesSeal` / `aesOpen`, `js/lib/room.js:125-135, 190-198`, used by `sealUnder` / `openUnder` (`:523-531`) and the head body | not covered here | not covered here | not covered here | not argued here | the room record is outside this doc; see T75 |

The SP 800-38F §3.1 line, for the two sites that seal keys: "there is no
requirement to protect cryptographic keys with a distinct cryptographic
method. Previously approved authenticated-encryption modes ... are approved
for the protection of cryptographic keys, in addition to general data."

SP 800-38D §8.2 names two IV constructions, deterministic (§8.2.1) and
RBG-based (§8.2.2). A zero IV under a key that seals one input is §8.2.1's
deterministic construction: "the entire fixed field may consist of
arbitrary bits when there is only one context to identify", and the one
invocation field is used for one input. So is the vault chunk IV (§4.3):
a zero fixed field under a key per file, and the chunk index and final
flag as the invocation field, distinct for each chunk. §8.2.1 states:
"Compliance with these two requirements implies compliance with the
uniqueness requirement on IVs in Sec. 8." Whether a validated module
(SP 800-38D §9.1) performs these seals is open.

## 3. Random nonces under a slot key: seals per slot

A slot key seals every message one sender sends in one class during one
slot. Two facts bound how many that is:

- Each direction has its own root, so a send-chain key is held by one
  sender (`js/lib/crypto.js:239`; `js/core/contact.js:209-210, 221-222`).
  The receiver holds the same key but only opens with it.
- The sender seals under the key of its chain's stored slot
  (`messageKeyFor(chain, chain.epoch)`, `js/core/message.js:84-89`). The
  stored slot moves forward and never back (`advanceChain`,
  `js/lib/chain.js:168-169`; `advanceSealedChain`, `:436`), so a clock set
  back keeps the device on one
  slot key for longer than one slot of real time.

With random 96-bit IVs, q seals under one key repeat an IV with
probability below q^2 / 2^97; at the §8.3 limit q = 2^32 that is below
2^-33, inside §8's 2^-32 (arithmetic ours). 2^32 seals in one `w` slot is
about 49,710 messages a second for a day; in one `h` slot, about 7.2
million a second for ten minutes.

**Assumption (seals per slot).** Fewer than 2^32 messages are sealed under
one slot key. Nothing in code enforces it: `sealUnderChains`
(`js/core/message.js:108-117`) keeps no count. A person typing cannot reach
it; a caller that loops on `encodeMessageWire` could. The project chose
to state the assumption and not to add a cap. A copy of a
profile used to send from two devices at once draws random IVs on both,
so the same total applies across them.

The same §8.3 limit applies to the history key, which seals every kept
history entry with a random IV (`js/lib/crypto.js:349-354`). Its count is
not bounded here either.

## 4. Zero and counter nonces under single-use keys

A fixed IV is safe under SP 800-38D §8 when each key encrypts one input.
RFC 5116 §3.1 (a distinct nonce for each invocation) is claimed for
container blocks (§4.2), whose key is derived from a fresh salt on every
seal, and for vault chunks (§4.3), whose IVs differ within a key; not for
held keys (§4.1), which may seal the same input twice under one IV. §8's
wording is "two (or more) distinct sets of input data": sealing the same input twice under one key and IV gives the same
bytes and reveals nothing new. The argument for each site is that a
derived key never seals two different inputs.

### 4.1 Held message keys

When chains are sealed, each held message key is stored sealed under a key
derived from a *deadline key*, a device key for one class and slot that the
host deletes at the slot's deadline (`askDeadlineKey`,
`js/lib/deadline.js:24-37`; the host's key names carry generation, class
and slot, `deadlineAlias`, `:49-54`). The seal is:

```
key   = HKDF-SHA-256(deadlineKey, "phoenician/v5/held" ‖ chainNonce(16) ‖ slot(8))
entry = state(1) ‖ AES-256-GCM(key, IV = 0^96, AAD = state ‖ class, messageKey)
```

(`heldSealKey`, `heldAad`, `sealHeld`, `js/lib/chain.js:288-301`.) One
deadline key seals the rows of every chain of its class and slot; the chain
nonce tells the chains apart. Every path that seals a row:

1. **Seeding** draws a fresh 16-byte chain nonce (`seedSealedChain`,
   `js/lib/chain.js:422`) and fills rows with `fillRows` (`:399-411`),
   which seals each slot once as the cursor steps forward one slot at a
   time.
2. **Advancing** keeps the nonce, copies rows below the stored cursor as
   bytes, and calls `fillRows` only from `max(cursor, start)`
   (`advanceSealedChain`, `:439, 444-449`). A slot below the cursor is never
   sealed again under that nonce.
3. **Legacy conversion** draws a new nonce (`convertLegacyChain`, `:541`)
   and seals kept slots below `from` (`:543-548`) and `fillRows` slots from
   `from` (`:549`): disjoint sets.
4. **Rebinding** to another key set keeps the nonce and slot and re-seals
   the message key it opened, with the row's own state byte, under the new
   deadline key (`rebindSealedChain`, `:569-570`). If the new deadline key
   is the old one, the input is identical and so are the bytes.

A slot's message key is a function of the chain and the slot, and a row's
state byte never changes under one nonce, so a (deadline key, chain nonce,
slot) never seals two different (message key, state) pairs. Two chains
share a nonce only if two random 16-byte values collide. Test:
`test/lib/chain.test.mjs:701` (seed, advance, rebind there and back, and
conversion of masked and plain legacy chains); the info layout is checked
in `test/lib/hkdf-info.test.mjs:88`.

SP 800-38D §8.1 asks that "no outside entity can induce the repetition of
a previous set of inputs" to a deterministic key derivation. Two paths
re-derive a held-seal key already used: rebinding (step 4,
`js/lib/chain.js:570`) and advancing again from a restored older record,
which re-seals slots from its stored cursor under the same nonce
(`:439-449`). Both are safe only because they seal the same input again:
§8 counts reuse on "distinct sets of input data", and a (deadline key,
chain nonce, slot) maps to one (message key, state) pair. The test at
`test/lib/chain.test.mjs:701` checks that no (key, nonce, slot) seals two
different inputs across seed, advance, rebind and conversion; it does not
restore an older record.

### 4.2 Container blocks

```
key   = HKDF-SHA-256(root, "phoenician/container/block/1" ‖ salt(16) ‖ index(8))
block = salt ‖ AES-256-GCM(key, IV = 0^96, payload padded to the block)
```

(`blockKey`, `sealBlock`, `js/lib/container.js:46-62`.) `sealBlock` draws a
new salt on every call (`:56`), and every seal goes through it:
`rewriteBlock` re-seals through `sealBlock` (`:74-80`), and `BLOCK_NONCE`
is used only at `:60` and `:68`. A key repeats only if a salt repeats for
one index under one root: over Q seals in one container, with probability
below Q^2 / 2^129 (arithmetic ours; it also assumes HKDF is a PRF, §5).
Tests: `test/lib/container.test.mjs:106` (two seals at one index take
different salts and share no keystream); `test/lib/hkdf-info.test.mjs:107`.

### 4.3 Vault chunks

A chunked vault body is STREAM (Hoang, Reyhanitabar, Rogaway and Vizár,
Theorem 2) with an empty nonce prefix and a key per file: chunk i is sealed
under the IV `0^56 ‖ i(32) ‖ final(8)`, the last chunk with the final flag
set (`chunkNonce`, `js/lib/vault.js:434-439`; `createChunkSealer`,
`:477-522`; the opener, `:525-550`). The chunk key is
`HKDF-SHA-384(fileKey, "phoenician/vault/chunked/1" ‖ fileId ‖ chunkSize)`
(`chunkKey`, `:421-432`). Within one body every (index, final) pair is used
once and a body has at most 2^24 chunks (`VAULT_CHUNKS_MAX`, `:46`), so IVs
under one key are distinct. Theorem 2's condition, that no (key, nonce
prefix) seals two streams, becomes: one chunk key seals one body.

**Limit.** `createChunkSealer` takes the file key and file id from its
caller (`js/lib/vault.js:477-481`) and keeps no record of pairs it has
used: it does not refuse a reused file key and file id. Single use rests on
callers taking both from `newChunkedFile()` (`:404-409`), which draws them
fresh. Both engine callers do, each just before the sealer: E
`src/engine/mirrorSource.js:12-16` and E `src/session/container.js:312-315`.
A caller that passed one pair twice would seal two bodies under the same
key and IVs, which RFC 5116 §5.1.1 describes as undermining confidentiality
of both and all authenticity under that key. Tests:
`test/lib/vault.test.mjs:489` (fresh pairs) and `:510` (no chunk keystream
repeats within a body, across files, or under one file key with another
file id).

## 5. HKDF as the key schedule

Every chain step, message key, held-seal key and block key is HKDF-SHA-256
with a 32-byte zero salt and a label as `info` (`js/lib/chain.js:35-38`;
`js/lib/crypto.js:62-69`); the vault's chunk keys use HKDF-SHA-384
(`js/lib/vault.js:63, 70`; the opener also takes older bodies under
HKDF-SHA-256). The input keys are uniform secrets (roots, chain keys,
deadline keys, container roots, file keys), not Diffie-Hellman
values. RFC 5869 §3.3 allows skipping extract for such a key; running it
with a zero salt (§2.2 sets an absent salt to zeros) is the same function
the RFC defines, which "is defined to operate with and without random
salt" (§3.1). The one requirement §3.2 sets on `info` is that it be
independent of the input key: every `info` here is a fixed label plus
fixed-length public fields.

The property assumed, not shown here, is that HKDF keyed by a uniform
secret behaves as a PRF over `info`, so distinct `info` values under one
key give independent keys. That needs the `info` values under each input key to be distinct:
`test/lib/hkdf-info.test.mjs:72` checks, per input key, that no label is a
prefix of another and every field after the label has a fixed length.
Krawczyk's analysis of HKDF (CRYPTO 2010) is not checked, so no numeric
HKDF bound is given.

## 6. Binding without associated data, and trial opening

`sealMessage` passes no associated data (`js/lib/crypto.js:289-293`). What
binds a message to its context is the key: contact and direction
(`js/lib/crypto.js:233-241`), class (`js/lib/chain.js:192-201`), slot
(`:73-79, 110-117`). Under honest keys, binding by distinct independent
keys does what associated data would: a ciphertext that opens under K was
made by a holder of K (RFC 5116 §2.1 for associated data; AEAD integrity
for the rest; the argument is ours). After the open, the lifetime in the
payload must belong to the class of the key that opened it
(`js/core/message.js:149`; test `test/core/message.test.mjs:604`).

**Trial opening.** A message carries no key identifier. The receiver tries
its held keys for that contact in `trialOrder` (`js/lib/chain.js:254-264`):
the class it last received first, then the others, and within a class from
`aheadSlots` ahead of the current slot down to `graceSlots` behind it. Per
class that is `aheadSlots + graceSlots + 1` keys: 9 (`h`), 26 (`d`) and 9
(`w`), 44 in all, `MAX_TRIAL_DECRYPTS` (`js/lib/chain.js:15`). Messages
kept for later are tried in `arrivalTrialOrder` (`js/lib/inbox.js:40-49`,
called at `:72`), which lists the same 44. `openInOrder` stops at the
first key that opens (`js/core/message.js:119-138`). Tests:
`test/lib/chain.test.mjs:212, 403, 424`.

A forger without keys therefore gets up to 44 verification attempts per
wire and contact, and `decodeFromContacts` (`js/core/message.js:309-338`)
tries every contact in turn. By a union bound, the chance a forged wire
opens is at most 44 × (number of contacts tried) × the single-key forgery
bound for one attempt (argument ours). The single-key figure for GCM comes
from McGrew and Viega's proof and its repair by Iwata, Ohashi and
Minematsu; neither paper was read, so no number is given here. The multi-
user bounds of Bellare and Tackmann and of Hoang, Tessaro and
Thiruvengadam are likewise not checked.

## 7. Key commitment

AES-GCM does not commit to its key: Albertini et al. ("Generally, AE
schemes do not guarantee key commitment") build one AES-GCM ciphertext that
opens to two plaintexts under two keys. Len, Grubbs and Ristenpart show
that this turns into key recovery through partitioning oracles when keys
are low-entropy, and that requiring high-entropy secrets "makes the attack
infeasible".

- **Against outsiders** it does not matter here: message keys are 256-bit
  HKDF outputs (`js/lib/chain.js:35-38`), so there is no small key set to
  partition.
- **Against the contact** it does. The sender holds every key of its send
  chain for the slots in its window. A dishonest contact can try to craft
  one wire that opens as text A under one slot key and text B under
  another. Which one a receiver sees depends on the trial order (§6) and on
  which keys it has already deleted, so two devices, or one device at two
  times, could read the same wire differently. Whether such a pair can also
  meet the payload format and the class check (`js/core/message.js:146-151`)
  was not checked; the limit is stated without counting on them.

**Limit.** A wire is not claimed to have one reading under all keys. No
feature relies on that today: there are no group chats, no abuse reports,
and no quoting of a wire message to a third party. A feature that needs
"this ciphertext means one thing" needs a key-committing seal first, which
is a format change.

## 8. The sender sets the timestamp

The payload timestamp is written by the sender (`buildPayload`,
`js/core/message.js:174`) and is not checked against the slot of the key
that opened the message: `openInOrder` returns the slot
(`js/core/message.js:134`), but `finishDecode` does not take it
(`:219`), and the expiry is `timestamp + lifetime`
(`checkExpiry`, `js/lib/envelope.js:40-43`). The receiver flags a
timestamp more than 60 s ahead (`TIMESTAMP_FUTURE`) or older than 7 days
(`TIMESTAMP_STALE`) (`js/lib/envelope.js:47-62`; `js/core/message.js:225-230`).

**Limit.** Within a class, the sender alone chooses the displayed
"expires at": `expiresAt` is the sender's `timestamp + lifetime`
(`js/lib/envelope.js:41`) and does not bound opening, and a timestamp in
the future only draws the `TIMESTAMP_FUTURE` warning. The hard bound on
opening is key deletion: a wire opens only while the receiver holds the
slot key, until `keyDeletionTime` (`js/lib/chain.js:69-71`; tests `test/core/message.test.mjs:424, 568`).
A check of timestamp against slot would need no format change, but the
sender holds the key either way, so it would not bind a dishonest sender.
## 9. The replay window

A replay is flagged, not refused: a wire seen before opens with a
`REPLAY` warning (`js/core/message.js:232-235`; REFINEMENTS.md §12,
"Replay Protection"). The cache key is a hash of the whole wire
(`messageCacheKey`, `js/lib/envelope.js:67-69`), kept per contact with the
time of first receipt and pruned by the window it is given
(`checkAndRecordReplay`, `js/lib/store.js:289-299`).

The window is one value for every class:

```
REPLAY_WINDOW_SECONDS = max(DEFAULT_FRESHNESS_WINDOW_SECONDS,
                            max over classes of (graceSlots + aheadSlots + 2) × slotSeconds)
```

(`js/core/message.js:214-217`.) The values are 7 days, then 6,000 s (`h`),
97,200 s (`d`) and 864,000 s (`w`), so the window is 10 days. An entry
stays, counted from first receipt, until no key of any class could still
open its wire; after that the wire no longer opens, so it can no longer be
replayed. The window cannot follow the opening class, because each contact
has one cache and each check prunes all of it with the window it is given
(REFINEMENTS.md §12). The STALE warning keeps the 7-day window. Tests:
`test/core/message.test.mjs:443` (a no-lifetime message replayed on day
7.5 is `REPLAY`; on day 8.5 its key is gone and it is refused), `:456`,
`:466`, and `:212` (keyed on the exact wire).

The cache lives in the contact record (`js/lib/store.js:289-299`), so it is
as old as the record it is read from.

**Limits.** The check runs only when the caller passes a `replay`
callback (`js/core/message.js:232`); without one there is no replay check.
A contact record restored from an older copy forgets the replays recorded
after that copy was made.

## 10. The formal model and its join to the handshake

`formal/messages.spthy` is a separate Tamarin theory, not part of
`formal/v6.spthy`. Its section in `formal/README.md` gives the terms, the
rules with their code map, what is abstracted and the join.

**What it models.** Two contact records that share two fresh directional
roots (`Pair_contacts`); three class chains per root with `h` as HKDF
(`Seed_chains`); a step that derives the next chain key and holds the
slot's message key (`Step`); deletion of a held key at a time the attacker
chooses (`Delete`); sealing with a fresh nonce and opening under a held key
(`Send`, `Open`), with perfect symmetric encryption; and an attacker who
reads, changes and sends every message and may read a copy of an unlocked
record, value by value, while the record holds that value
(`Reveal_cursor`, `Reveal_held`).

**Lemmas.**

| Lemma | Kind | Says |
|---|---|---|
| `message_key_separation` | all traces | A message is read only after a copy of the sender's or the receiver's record; other contacts' records do not help |
| `message_secrecy_after_deletion` | all traces | A message is read only after a copy of the sender's or the receiver's record taken before that record deleted the key |
| `no_healing_after_state_copy` | exists trace | One copy of the receiver reads a message under a key derived after the copy: the keys do not heal |
| `message_origin` | all traces | A message that opens was sent by the contact, or someone copied the sender's or the receiver's record before. Not injective: one wire may open twice |
| `no_signature_either_holder` | exists trace | With a copy of the receiver's record alone, a message opens as the contact's that the contact never sent. Not a deniability proof |

Three `[reuse]` helpers (`chain_key_names_one_root`,
`chain_key_known_only_after_cursor_copy`,
`message_key_known_only_after_copy`) and the sanity lemma
`exec_message_opens` support them. Results, with time and memory, are in
`formal/messages-results.json`.

**What the model cannot see.** A perfect cipher never opens under a key
that did not seal, so the model does not show key commitment (§7), the
forgery bound times the trial count (§6), or the seals per slot key (§3).
It also leaves out timestamps and expiry (§8), the numeric schedule, the
replay flag (§9), sealed held keys and deadline keys (§4.1), ring masks,
media and the wire encodings. Those rest on the arguments and tests above.

**The join.** The message theory assumes two fresh roots that only the two
records hold. The v6 lemmas `root_secrecy_compared` and
`root_secrecy_compared_peer_seed_only` say when that holds after a
compared handshake. `formal/README.md` ("The join to the handshake
lemmas") argues in four parts that the assumption matches: the two roots
are two halves of one HKDF output, kept and erased together
(`js/lib/crypto.js:233-239`; `js/core/contact.js:214-216`); nothing else
is derived from a root with a label a chain uses (the confirmation key is
the third part of the same output, `js/lib/crypto.js:237`, and the reply
tag uses the ECDH and KEM secrets, `:269-287`); the v6 seeded record's
`chain(root)` is what this theory opens into cursors and held keys; and
`agreement_compared` and `no_unknown_key_share` give the two records per
root pair. The join is a written argument, not machine-checked. When the
handshake lemmas' conditions fail, these lemmas say nothing.

## 11. Stated limits

- **Seals per slot key** (§3): fewer than 2^32 per key is assumed, not
  enforced.
- **Vault chunk keys** (§4.3): `createChunkSealer` does not refuse a reused
  file key and file id; single use rests on callers calling
  `newChunkedFile()`.
- **Key commitment** (§7): a contact may craft a wire that reads
  differently under two of their own keys.
- **The sender sets the timestamp** (§8): the displayed expiry is the
  sender's and a future timestamp only warns; key deletion, not
  `expiresAt`, bounds opening.
- **Replays are flagged, not refused** (§9), are not checked at all
  without a replay callback, and are forgotten when an older contact
  record is restored.
- **Numeric bounds** (§5, §6): no GCM forgery, multi-user or HKDF figure is
  given; the papers behind them were not read.
- **Validated module** (§2): the zero and chunk IVs follow SP 800-38D
  §8.2.1's deterministic construction; whether a validated module (§9.1)
  performs the seals is open.
- **The join** (§10) is written, not machine-checked.
- **No outside review.** This document and `formal/messages.spthy` have not
  been reviewed by anyone outside the project.

## 12. Sources

In core's source: `js/lib/crypto.js`, `js/lib/chain.js`,
`js/lib/deadline.js`, `js/lib/container.js`, `js/lib/vault.js`,
`js/lib/inbox.js`, `js/lib/envelope.js`, `js/lib/store.js`,
`js/core/message.js`, `js/core/contact.js`, `formal/messages.spthy` and
`formal/README.md`. In the engine: `src/engine/mirrorSource.js`,
`src/session/container.js`.

Read: NIST SP 800-38D (§5.2.1.1, §7.1, §8, §8.1, §8.2, §8.3); NIST SP
800-38F (§3.1); RFC 5116 (§2.1, §3.1, §5.1.1, §5.2); RFC 5869 (§2.2,
§3.1-§3.3); Hoang, Reyhanitabar, Rogaway and Vizár, "Online
Authenticated-Encryption and its Nonce-Reuse Misuse-Resistance" (STREAM,
Theorem 2); Albertini, Duong, Gueron, Kölbl, Luykx and Schmieg, "How to
Abuse and Fix Authenticated Encryption Without Key Commitment", USENIX
Security 2022; Len, Grubbs and Ristenpart, "Partitioning Oracle Attacks",
USENIX Security 2021.

Not checked: McGrew and Viega (the GCM proof); Iwata, Ohashi and Minematsu
(ePrint 2012/438); Bellare and Tackmann (ePrint 2016/564); Hoang, Tessaro
and Thiruvengadam (ePrint 2018/993); Krawczyk (ePrint 2010/264).
