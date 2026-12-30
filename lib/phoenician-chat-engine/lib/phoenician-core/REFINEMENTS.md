# Phoenician: design notes

These notes are for someone who reads or reviews the code in this folder.
They say how each stored and sent format is built, why it is built that way,
and where it stops protecting. [README.md](README.md) is the place to start.
The handshake has a specification of its own,
[docs/v6-handshake.md](docs/v6-handshake.md), and the signature on releases
is in [docs/release-signature.md](docs/release-signature.md). Nobody outside
the project has reviewed the designs described here.

- **Numbers.** Code and documents cite these sections by number, so a number
  never changes. The numbers 2, 3, 4, 5, 7 and 10 are not used.
- **Today's formats.** The handshake is in §39. A message is built from the
  payload in §26, keys from §25 and §36, and the wire bytes and padding in
  §15; §22 is about sending it as text. §12, §15, §18 and §26 describe earlier
  formats. Each says at its start what still holds.
- **Words.** "Core" is this folder. The "engine" is the chat program that uses
  it, and a "driver" connects the engine to one network. A "paste app" is a
  program without a network: its user copies the text into another app. `|`
  and `‖` join byte strings. "v3" to "v6" are versions of the message format.

---

## 1. The Glyph Encoding Is Not a Security Layer

The Phoenician glyphs are a text encoding, chosen so ciphertext pastes
cleanly into any channel. They provide no secrecy and no concealment of
their own: anyone who knows the app can recognise them. The security
properties come from the cryptography (§15, §25, §39), per-contact keys and
the encrypted vault (§11). Don't describe the encoding as hiding the fact
that a message is encrypted, and don't describe who uses the app as a
security property.

---

## 6. The Abjad Is Not a Security Layer

Phoenician script is an abjad: it has no letters for vowels. That adds no
security here, because the glyphs stand for **encrypted bytes** and not for
the words of the message:

```
message (UTF-8 bytes)
  ↓  AES-256-GCM → bytes with no linguistic structure
  ↓  base 22     → Phoenician letters

Result: letters that stand for encrypted bytes, not for words.
```

A missing vowel would only matter in a cipher that replaces each letter of
the message with another one. This is not such a cipher. Vowels are kept: the
text that comes out is the text that went in.

Base 22 is the Phoenician encoding itself and not a step before it. The 22
letters are the digits. §15 describes the codec.

Don't describe the script as a security layer in user-facing text.

---

## 8. Why the Handshake Is Hybrid

**Record now, decrypt later.** Someone can store encrypted messages and their
handshake today and open them once a large quantum computer exists. This
matters for messages that must stay confidential for a decade or more.

| Part | Against a large quantum computer |
|---|---|
| ECDH | Broken by Shor's algorithm |
| AES-256-GCM | Grover's algorithm halves the effective key length: 256 bits to about 128 |
| The text encoding | Not cryptographic, so there is nothing to break |

So only the key agreement had to change. ML-KEM (FIPS 203) was added beside
ECDH and did not replace it: both secrets go into one derivation, so
recovering the derived secrets needs both. Signal's PQXDH, in use since
2023, combines the two in the same way.

**The library.** Web Crypto does not offer ML-KEM everywhere core runs, so it
comes from a vendored JavaScript library (`js/lib/vendor/NOTICE.md`). It is
not constant-time (§26).

**Signatures.** No message or handshake carries one, so ML-DSA (FIPS 204) and
SLH-DSA (FIPS 205) are not used there. The files of a release are signed with
SLH-DSA (`docs/release-signature.md`).

**The limits.** What the handshake gives against an attacker who already has
such a computer during the handshake, and under which conditions, is in
`docs/v6-handshake.md` §13. ML-KEM-768 with P-256 was the first version of
this (§18); ML-KEM-1024 with P-384 replaced it (§39).

---

## 9. Phoenician Output Spacing

`addNaturalSpacing` (`js/lib/phoenician.js`) cuts glyph text into groups of
two to four letters. The separator is a setting: 𐤟 (U+1091F, the default), a
space, or none.

The decoder keeps only the 22 letters, so the two sides don't need the same
setting. A message sent with 𐤟 decodes in an app that uses spaces, and the
reverse.

The choice only changes how the text looks, so it is stored outside the
encrypted vault.

### Why 𐤟 Is the Default

It survives copy and paste better than a space:

```
Space:
  Invisible, so a missing one is hard to see
  Mail programs may trim it at the start or end of a line,
    join two into one, or add more when they wrap a line

𐤟:
  Visible, so a missing one can be seen
  Handled as a character, not as white space
```

𐤟 needs a font with Phoenician letters, and shows as a box or blank without
one. The letters themselves need the same font, so this adds no new problem.

The font is a file in this repo (`fonts/NotoSansPhoenician.woff2`). Loading it
from a font service would tell that service, on every page load, that someone
opened the app and when.

### What It Is Worth

Nothing for security. Spacing is cosmetic. It doesn't hide from anyone who
knows the app, or from a cryptanalyst, that the text is encrypted, and to
someone who reads Phoenician the letters make no words.

### Approaches Considered

| Approach | Group lengths | Copy and paste | Verdict |
|---|---|---|---|
| Always 𐤟 | 2 to 4 | Robust | Default |
| Always a space | 2 to 4 | Fragile | Kept as a setting |
| Both, mixed at random | 2 to 4 | Fragile | No: inconsistent, no benefit |
| 𐤟 as a 23rd digit | About 22 | Robust | No: the groups are too long |
| No separator | None | Robust | Kept as a setting |

---

## 11. Encrypted Backups, Rebirth, and the Storage-Snapshot Residual Risk

### Encrypted Backups

A backup holds every contact with its private keys. It is a file the user
saves somewhere, so nothing the app deletes later reaches it. An exported
backup is therefore always encrypted, with AES-256-GCM. The key comes from a
passphrase the user chooses for the export, by PBKDF2-SHA256 with 100,000
iterations and a random salt (`encryptBackup`, `decryptBackup`). It has nothing
to do with the PIN. The file is:

```json
{ "phoenician": 1, "type": "encrypted-backup", "salt": "...", "iv": "...", "ciphertext": "..." }
```

- **The passphrase is the only protection.** Core asks for at least 8
  characters (`MIN_BACKUP_PASSPHRASE_LENGTH`) and does not measure its
  strength. Someone who has the file can guess it without the device.
- **A lost passphrase can't be recovered.** There is no second way to open the
  file.
- **A wrong passphrase and a damaged file give the same error**, because both
  fail the same authentication check.
- **Older files.** The first backups were plaintext: `{ "phoenician": 1, "type":
  "full-backup", "contacts": [...] }` or a bare array. An app can still pass
  their contacts to `importBackupContacts`.

### The Self-Destruct Tiers

From the smallest to the largest:

| Tier | What it does | Function |
|---|---|---|
| Rotate | Makes new keys for one contact | `regenerateContactIdentity` |
| Delete | Removes one contact | `deleteContact` |
| Nuclear | Removes all contacts, keeps the PINs | `nuclearWipe` |
| Rebirth | Makes new keys for every contact, keeps the contact list | `rebirth` |
| Factory reset | Removes the contacts and the security record | `factoryReset` |

The duress wipe (`panicWipe`) is in §13, and so is what no tier can promise
about old data on a disk ("Secure Deletion").

Rebirth gives every contact new keys and a new pseudonym, and forgets the
other person's keys, so each handshake has to be done again. The `id`, `name`
and `createdAt` of a contact stay. The current record then no longer has the
keys for earlier messages, so a snapshot of the storage taken later doesn't
have them either.

Rebirth keeps nothing of the peer. It calls `regenerateContactIdentity()` with
no contact, so each record's `regeneratedFrom` is the strict marker
`{ publicKey: null, kemKeyHash: null }`, and neither the stored record nor a
backup made after it holds any peer key. The strict marker takes a peer offer
only with or after a ciphertext to the new key (§39). If both sides rebirth the
same contact, neither can send that ciphertext first, so they can't pair again:
each refuses the other's offer with `STALE_OFFER`. The way out is that one side
removes the contact and adds it again.

### What Deleting Can't Undo

Every tier acts on this device only. It can't reach:

- the other person's copy of a message;
- a screenshot;
- what a mail server or another service on the way has kept: the sealed text,
  and who sent it to whom and when;
- a backup, or another copy of the device's storage, made earlier.

### Encryption of the Stored Contacts

The whole contact list (names, pseudonyms, public and private keys) is stored
as one record:

```json
{ "phoenician": 1, "type": "encrypted-contacts", "iv": "...", "ciphertext": "..." }
```

It is encrypted with AES-256-GCM under the vault key. That key comes from the
PIN or passphrase and `vaultSalt`, a random value stored in the security record
beside the credential's hashes. It is not the same random value as the `salt`
of those hashes. §31 has the derivation.

**The vault key is only ever in memory:**

- An unlock derives it from the credential that was typed and hands it to the
  store (`setVaultKey`) for the rest of the session.
- `getContacts()` and `saveContacts()` are the one place where the rest of the
  store opens and seals the contacts; everything else sees plain objects in
  memory. With no vault key set, `saveContacts()` writes the list unencrypted,
  so a program must set the key first.
- `getContacts()` **fails closed**: when the record is encrypted and the vault
  key is missing or wrong, it returns `[]` and doesn't throw.
- Locking the app clears the key (`clearVaultKey`).

**Record padding:** every record `store.js` seals is JSON, padded with
spaces to a multiple of a block size first, so its length shows only a size
bucket. The contacts block is in §28 and §29; the other records use 64 bytes.
`JSON.parse` ignores the spaces, so nothing strips them, and trimming would
also cut a name that ends in a space. A record that is missing, of another
type or sealed under another key reads as its default value, not as an error.

**Backend values:** a backend takes and returns structured values and does any
serialising itself, so the same store runs over `localStorage`, which needs
JSON, and `chrome.storage.local`, which doesn't. A key that was never written
reads as `undefined` on every backend, and so does a `localStorage` value that
isn't valid JSON: the store treats "absent" and "unreadable" alike. The memory
backend takes `supportsWipeByRemoval` (§13) as an option, so a test can run
either kind without files.

**Profiles from before the vault key** have no `vaultSalt` and plaintext
contacts. The upgrade at unlock makes a `vaultSalt`, derives a vault key,
seals the contacts under it (`migrateContactsToVault`) and saves the new
`vaultSalt` with them in one `backend.setMany` call. As two writes, an
interruption between them would leave the contacts under a key whose salt was
never saved. How far one call closes that depends on the backend: on a
filesystem profile it is one atomic write, but localStorage has no transaction,
so its keys are written in turn, contacts first. A failure between them, such
as a full quota, still leaves the contacts under a salt that was not saved.

**A PIN change makes a new vault key.** `store.js#changePins` reads the
contacts under the old key, derives a new one from a fresh `vaultSalt`, and
writes the contacts sealed under it and the new security record in a single
`backend.setMany` call. The store takes the new key only after that write
succeeds. On a filesystem profile an interruption leaves both the live session
and the stored state on the old PINs. On localStorage the limit above applies:
the contacts can be left under a key whose salt was not saved, and are then
lost. §19 has the change for programs that keep sealed fields of their own.

**What a storage snapshot shows.** The contacts record is ciphertext: without
the vault key it gives no names, pseudonyms or keys. The security record is
readable: the salts, the hashes of the credentials and the parameters of the
derivation. Whoever has it can guess a PIN offline against those hashes, and a
short PIN doesn't hold out long (§17, §31). Reading the vault key from the
memory of an unlocked app is outside what this design covers.

### Residual Risk: Storage Snapshots

Time Machine, a phone's app-data backup, browser sync and similar tools copy
the app's storage without the app knowing. The self-destruct tiers change the
current storage only and can't reach a copy made earlier. Such a copy is
encrypted, and it opens with the PIN or passphrase the profile had when the copy
was made. Leaving the app's storage out of device and cloud backups avoids the
copy.

---

## 12. Sender Authentication (ECDSA P-256) and Replay Protection

> **An earlier format.** Nothing in core reads or writes the signed messages
> described here (v2). §15 replaced them. The freshness window and the replay
> cache below are still used, with the changes §15 names.

### The Gap

The first format encrypted each message with RSA-OAEP to the contact's public
key. That gives confidentiality and says nothing about who sent the message:
anyone who held the public key could make a message that decrypted cleanly.
The same text could also be pasted twice, with nothing to show that the second
one was not new.

### The Signature (v2, No Longer Used)

Each contact got a second key pair, ECDSA P-256, used for signatures only.
Web Crypto binds a key to one algorithm and its usages, so the RSA key could
not sign.

The signature covered three things: the plaintext, a 4-byte Unix timestamp,
and the first 8 bytes of SHA-256 over the recipient's public key. The last one
was never sent; both sides computed it. It kept a message from being replayed
to another recipient of the same sender. The plaintext was signed and not the
ciphertext, because RSA-OAEP gives a different ciphertext every time.

```
version(1B, =0x02) | timestamp(4B uint32 BE) | signature(64B, P1363 r‖s) | ciphertext(256B)
```

This took 325 bytes, or 650 glyphs, against 512 for the unsigned format. It
was peer authentication: someone who had a contact's signing key could make
messages that verified as that contact's.

### Freshness

Each message carries the sender's clock in Unix seconds. `checkFreshness()`
compares it with the local clock:

- more than 60 seconds in the future: a warning to check the clock. The 60
  seconds allow for clocks that differ, and are not a security boundary;
- older than `DEFAULT_FRESHNESS_WINDOW_SECONDS` (7 days): a warning with the
  number of days. The window is wide because a message may sit in a draft or
  be opened late;
- otherwise no warning.

### Replay

Each contact has a `replayCache: [{ key, ts }]`, encrypted with the rest of
the contact record. `key` is the first 16 bytes of a hash as hex: of the
signature in v2, of the whole wire message today (§15). For each opened
message, `checkAndRecordReplay` drops entries older than the freshness window,
looks for this key, and records it if it is new. A hit is a warning that the
message was opened before.

Since the key chains (§25, §26), a wire opens for as long as the key of its
class is held, which for the `w` class is up to 8 days after its timestamp:
longer than the freshness window. So `decodeMessageWire` gives
`checkAndRecordReplay` one window whatever class opened the wire: the
largest `(graceSlots + aheadSlots + 2) * slotSeconds` over all classes,
and at least `DEFAULT_FRESHNESS_WINDOW_SECONDS`. That is 10 days, set by
the `w` class. An entry stays, counted from first receipt, until no key of
any class could still open its wire, so a message replayed on day 7.5 is
still `REPLAY` and on day 8.5 it no longer opens. The window can't follow
the opening class: each contact has one replay cache, and every check
prunes the whole cache with the window it is given, so a shorter window
from an `h` or `d` message would drop a `w` entry that still needs 10
days. The `TIMESTAMP_STALE` warning keeps the 7-day
`DEFAULT_FRESHNESS_WINDOW_SECONDS`.

The cache is left out of backups. A restored contact starts with an empty one.

### What This Does Not Protect Against

Both checks are advisory: the app still shows the text, because its aim is to
tell the reader and not to drop messages silently. They are local and per
contact. They don't show that messages arrived in order, or that none is
missing, and they can't stop an attacker who controls the clock or the storage
of a device.

---

## 13. Multi-Profile Unlock and Duress on a Filesystem

A program that runs on Node keeps its profiles in a directory. Each profile is
one JSON document, a "slot", in a file of its own, and several profiles can
share the directory. This section covers the slot files, the unlock over
several profiles, and what an unlock with the duress credential (§14) does.

### The Contacts Record on a Filesystem

A slot exists from the moment its profile is made, and so does its `contacts`
field: creation writes an encrypted, padded, empty list. The rule for every
unlock is that the field stays there, in the same encrypted form.

### One `panicWipe()`, Two Behaviors, Chosen by the Backend

An unlock with the duress credential empties the contacts with
`js/lib/store.js#panicWipe()`. How it does that depends on
`supportsWipeByRemoval`, which a backend declares:

- **Declared**, as in the `localStorage` backend and, by default, the memory
  backend: `panicWipe()` removes the contacts record.
- **Not declared**, as in the host backend (`js/lib/backends/host.js`):
  `panicWipe()` seals an empty list under the vault key of this unlock and
  writes it. The caller must have called `setVaultKey()` with that key first.

The flag is missing from the host backend on purpose, because of the rule above.
Don't add it.

### Same Work and Same Writes on Both Branches

This is a rule for anyone who changes how a slot is unlocked. The normal and the
duress branch must do the same reads, the same writes and the same cryptographic
work:

- Each branch reads and decrypts the contacts record once. `panicWipe()` throws
  the result away. The call looks unused and must stay.
- Each branch writes the slot once, on every unlock, whether or not anything
  changed. A change to stored contacts, such as an upgrade from an older format,
  goes into that one write (`migrateContactsToVault`). Don't add a second.
- That write holds the same fields at the same lengths.
- Work that depends on what the contacts hold runs after the unlock and not in
  it (§26).

`test/lib/store.test.mjs` and `test/node/profiles.test.mjs` count the writes and
the AES-GCM calls of both branches. Run them after any change here.

### The Multi-Profile Scan

Unlocking with more than one profile on disk means checking a credential
against every profile. `node/profiles.js#scanProfiles` does it in two phases:

1. **Credential phase:** one derivation against every profile's security
   record, all started together, and all finished before any result is looked
   at.
2. **Vault-key phase:** the winner's vault key. §31 says which derivations this
   takes for each form of the record. Their number may depend on the profiles
   on disk and must not depend on the outcome.

`withTimingFloor` then rounds the scan's duration up to the next 50 ms. It adds
to the equal work above and does not replace it (§31).

**Resolution order:** if any profile's *normal* credential matches, that one
wins and nothing is wiped, even if the same credential is also a *different*
profile's duress credential. Only when the sole match anywhere is a duress
credential does a wipe happen, and only to that one profile. Of several normal
matches, the lowest slot id wins. Short PINs do collide: with ten profiles that
have two random 4-digit PINs each, the chance that two PINs are equal is about
2%.

**Collision check at profile creation:** the `salt` of every profile is stored
in plaintext, because a credential couldn't be checked without it. So a new
profile's credential can be hashed with every other profile's salt and compared
with the stored hashes, without knowing any other profile's credential.
`node/profiles.js#createProfile` refuses a new credential, normal or duress, that
matches any existing profile's normal or duress hash. The error is the same for
each case (`PROFILE_COLLISION`). When no duress credential is set, only the
normal one is checked: nobody knows the secret behind the other hash (§14).

### Slot Files and the Session Lock

- **One document per profile.** A slot is a JSON file with `v`, `seq`,
  `security`, `meta` (`onboarded`, `separator`) and one field per sealed
  record.
- **One store per profile.** `createStore()` is a factory: each unlocked
  profile gets its own instance, and tests run several side by side.
- **Who calls it.** A Node front end is itself the trusted process, so it uses
  `node/slots.js` directly. Electron's sandboxed renderer is not, and reaches
  the slots through the main process.
- **How the store finds its slot.** `js/lib/storage.js` is the same file in the
  web app and in Electron's renderer. It picks its backend at run time:
  `window.phoenicianHost`, the bridge to the main process, exists only under
  Electron. `createHostBackend(host, { slotId })` takes that bridge or a direct
  equivalent. Without a `slotId` it uses the first slot, or creates one, so a
  program that can hold more than one profile must pass the slot its unlock
  chose. It creates that slot from `{}`, not from fields set to `null`, so a key
  never written reads as `undefined` (§11, "Backend values").
- **Every call reads the slot again.** The host backend keeps only which slot
  it uses. Another writer may have written since, also in the same process: a
  credential change writes the slot directly. A stale copy would give wrong
  answers, such as no contacts just after one was added. If the slot is gone
  and no slot was asked for by id, the backend moves to the first one left, or
  creates one.
- **Names are sealed.** A profile's name is sealed under its vault key. A copy
  of the data directory shows how many profiles there are, not what they are
  called, and `listProfileIds` can only return ids before an unlock.
- **Atomic writes.** A write goes to a new temporary file in the same
  directory, is synced, and is renamed over the slot; then the directory is
  synced, because a power cut can otherwise undo the rename. Windows can't
  sync a directory, so there the rename is atomic but a power cut may still
  lose it. The umask masks the mode given to `open`, so an explicit `chmod`
  sets 0600.
- **Stale writes are refused.** Each document carries a `seq` counter. A write
  whose `seq` is not the one on disk fails. This protects a caller that keeps
  the document it read, as a credential change does. The host backend reads
  the slot again just before it writes, so overlapping calls that read, change
  and save aren't caught: the last one wins. A program must run them one at a
  time for each profile; the session lock keeps other programs out.
- **An unreadable slot is skipped** when profiles are listed, so one damaged
  file doesn't keep the others from opening.
- **One session at a time.** Electron's single-instance lock doesn't cover a
  terminal client, so `openDataDir` takes a lock file for the whole session,
  and `close()` releases it, on an error path too. The file is created
  exclusively, because Node has no `flock()` and a native dependency was not
  wanted. A lock left by a crash is reclaimed: from the same host after 30
  seconds if its process is gone (a permission error means it runs under
  another user, so it counts as alive) or if the lock is older than this
  boot, since its process number may belong to another program by now; from
  another host after an hour, since that process can't be checked; and an
  unreadable lock file 30 seconds after it was last written. This is not reliable on a network
  filesystem, so a data directory there is not supported.

### Reading a Credential in a Terminal (`node/tty.js`)

- **Only from the terminal.** `readSecret` opens the controlling terminal
  (`/dev/tty`) and never falls back to standard input, which may carry a piped
  message. With no terminal, as in a script or a cron job, it throws. Windows
  has no exact equivalent; `CON` is used there as a best effort.
- **Echo goes off before the prompt is written.** The prompt is the cue to
  type. If it came first, whatever is typed or pasted at that moment would
  still be echoed to the screen. The prompt goes to standard error, so standard
  output stays clean for piped data.
- **Bytes, not a string.** A credential is read into a `Uint8Array`, because a
  string can't be zeroed after use. The derivation functions take either
  (`utf8Bytes`), since the graphical apps pass strings. Two arrays with the
  same bytes are never `===`, so a confirmation is compared with `bytesEqual`.
  It looks at every byte as a habit: both values were just typed by the same
  person, so there is no timing to hide.
- **`wipe` is partial.** It zeroes the array. The terminal driver's buffer, the
  scrollback and copies the JavaScript engine made are out of reach, so it
  shortens the time a credential can be recovered from memory and doesn't end
  it.
- **`confirmOnTty` shows what is typed.** It is for confirming a destructive
  command, not for a secret. It returns `null` with no terminal. The caller
  must decide what that means, and refuses where nothing else has confirmed
  the action.

### Secure Deletion: What This Can and Cannot Promise

A new version of a slot does not reliably overwrite the old one on the disk:

- **ext4** (`data=ordered`, the default): the new file may or may not land on
  the same physical blocks. A slot is replaced by renaming a new file over the
  old one, so fresh blocks are the normal case.
- **btrfs and ZFS:** copy-on-write by design. A write never touches the old
  blocks, and with snapshots enabled an old version of a slot can stay for as
  long as the snapshot does.
- **overlayfs** (containers, some immutable distributions): a write copies the
  file to the writable layer and leaves the old content in the layer below.
- **SSD and NVMe:** the drive puts every overwrite on a fresh physical page to
  spread the wear. An application can't ask it to erase one file; `fstrim` is
  best effort and guarantees nothing about recovery.

**No wipe is a guaranteed erasure on a filesystem.** This is true of every tier
in §11 and of the duress wipe. The app replaces or removes files. It can't make
the filesystem or the drive destroy what was there before, and it can't reach a
copy that was made earlier. The duress wipe keeps the normal credential and
`vaultSalt`, so **an older copy of a slot that survives still opens with the
normal credential it had then, and shows the contacts and keys it held.**
Changing `vaultSalt` as well was rejected, because the normal credential would
then no longer open the profile.

- `rebirth` replaces every contact's keys but keeps `vaultSalt` and the
  credential (`js/lib/store.js#rebirth`), so an older copy still opens and still
  holds the old keys.
- `factoryReset` removes the security record with its salt. That is the closest
  the app comes to erasing data by destroying a key. An old copy of the security
  record can survive in the same ways, and with it the old credential opens the
  old contacts.
- The people in the contact list keep their own keys in every case.

What the app can promise is smaller: once a vault key is set, the store writes
contacts only as AES-GCM ciphertext.

### What Full-Disk Encryption Does and Doesn't Cover Here

Full-disk encryption is worth recommending, with its limits:

- While the device is off, it protects what is on the drive, the old versions
  described above included. Someone who copies the drive then needs its
  passphrase or key.
- It does nothing while the system is running and the drive is unlocked.
- It does nothing against another process of the same user. A filesystem doesn't
  keep programs apart the way a browser keeps two sites apart.
- It does nothing about a copy that has already left the drive, in a cloud
  folder, a backup or a manual copy.

It adds to the encryption of the stored contacts (§11) and doesn't replace it.
Don't describe the app as unsafe without it.

---

## 14. The Duress Credential Is Optional

A profile can have a second credential, the duress credential. An unlock with it
empties the profile's contacts (§13) and opens the app. It is optional, because
a second credential has a cost: it has to be chosen, remembered and practised.

### When None Is Set

A new security record has the fields `salt`, `normalHash`, `duressHash`,
`vaultSalt` and `kdf` (§31).
`js/core/security.js#createSecurityConfig` fills `duressHash` in either case.
With no `duressPin` it draws 32 random bytes, hashes them into that field and
throws them away, so nobody has a credential that matches it.

- **Don't add a field that says whether one is set.** `decideUnlock` and
  `scanProfiles` need none: they compare hashes with whatever is stored.
- **A settings screen** has to know, so that it can offer to add, change or
  remove one. `saveDuressState` keeps that in a sealed record of its own
  (`encrypted-duress-meta`), like the profile name. No unlock decision may read
  it.

### Changing Only the Normal Credential

A user can change the normal credential and keep the duress credential that was
set (`duressPin` left `undefined`, §16). Only its hash is stored, so the new
normal credential can't be compared with it as text. If the two were equal,
every later unlock would wipe the profile, because `decideUnlock` looks at
`duressHash` first. `rotateSecurityConfig` therefore compares the two hashes and
refuses equal ones with `DURESS_COLLISION`.

### Rules for a New Duress Passphrase

`js/lib/strength.js#validateDuressPassphrase` checks the length, the
confirmation, and that it differs from the normal passphrase. There is no score
gate. A person has to be able to type it from memory under stress, and a rule
that pushes towards a complicated passphrase works against that. The normal
passphrase has a score gate (`validatePassphraseCredential`, §17), because its
key is the one that seals the user's contacts.

---

## 15. Message Format v3: Symmetric, Variable-Length, Padded

> **An earlier format.** The handshake and the derivation of keys below are
> replaced: today's are in §39, §25 and §36. The payload got a frame type and
> a lifetime in §26. The wire bytes, the padding, the glyph codec, the length
> limit and the reasons for a symmetric key still hold.

v3 replaced §12's RSA-OAEP ciphertext, ECDSA signature, cleartext envelope and
recipient fingerprint. It kept §12's freshness window and replay cache.

### What Changed

- **Keys (v3 only).** Each contact had one ECDH P-256 keypair instead of an
  RSA-OAEP plus an ECDSA keypair. Pasting a private key, your own key or a
  payload of an older version was refused, as it is today.
- **Per message.** In v3, `ECDH(mine, theirs)` → HKDF-SHA256 (zero salt, info
  `"phoenician/v3"` + both raw public keys in byte order) gave two AES-256-GCM
  keys, one per direction. Wire bytes are `nonce(12) | ciphertext | tag(16)`;
  the plaintext payload was `timestamp(4) | message | 0x80 | zero padding`.
  Nothing on the wire is cleartext: no version byte, no visible timestamp, no
  signature.
- **Padding.** A deterministic Padmé-style bucket plus a uniform random tail
  of up to one step (`js/lib/envelope.js#paddedLength`). The tail is drawn
  independently of the content, so repeats reveal only the bucket. Exact
  bounds as implemented: at most 63 bytes of padding for content below 993
  bytes, up to 94 bytes for 993-1,023 (the bucket there is already 1,024,
  whose step is 64), and at most 12.5% from 1,024 up.
- **Padding in detail.** `step(x) = max(32, 2^(E - S))`, with
  `E = floor(log2 x)` and `S = floor(log2 E) + 1` (Padmé, Nikitin et al.,
  PoPETs 2019, with a 32-byte floor). The bucket is the content length
  rounded up to a multiple of its step, at least 32. The length ranges of
  neighbouring buckets meet without overlap, so every length from 32 up is
  possible and belongs to one bucket. `randomBelow` draws the tail by
  rejection sampling: a plain remainder favours small values when the range
  doesn't divide 2^32. Only zeros follow the `0x80` marker (ISO/IEC 7816-4),
  so the receiver finds it by scanning back from the end. `parsePayload` only
  sees bytes that passed authentication, so a malformed payload means a
  faulty sender; it still throws and never guesses.
- **Glyph codec.** The whole wire message is one base-22 number (about 1.794
  glyphs per byte) with a random offset that evens out the leading glyph; byte
  length is recovered from glyph count with exact BigInt arithmetic, and
  impossible glyph counts are rejected. In v3 "ok" took 108 to 164 glyphs,
  where v2 took 650.
- **Glyph codec in detail.** `n` bytes are read as one big-endian integer
  below 256^n and written as exactly `k` base-22 digits, the smallest `k` with
  22^k ≥ 256^n. Taking `k` from `n` and not from the value keeps leading zero
  bytes. 22^k / 256^n is between 1 and 22, so the first digit alone would lean
  towards the early letters. The encoder adds a random multiple of 256^n that
  stays below 22^k, and the decoder reduces modulo 256^n. Each `n` gives its
  own `k`, and `n` is found again as the largest with 256^n ≤ 22^k. That is
  computed exactly: a floating-point logarithm would get a boundary wrong
  sooner or later. The digits are handled 11 at a time because 22^11 is below
  2^53, so a group is exact in a Number and the BigInt work is one division or
  multiplication per group. The cost still grows with the square of the
  length, so `message.js` counts the glyphs of a paste and refuses one that is
  too long before decoding it.
- **Limit.** `MAX_MESSAGE_BYTES = 4096`, a protocol sanity bound. RSA's
  limit of 190 bytes is gone. What fits a given platform is for the app to
  say.
- **Authentication.** A valid tag proves the message came from the other
  party, and the direction keys stop a message being reflected back to its
  sender. Unlike §12's signatures, this is deniable: neither party can prove
  authorship to a third party. A failed tag is an error, not a warning.
  `TIMESTAMP_STALE`, `TIMESTAMP_FUTURE` and `REPLAY` stay warnings. The replay
  cache key is a hash of the whole wire message. The random nonce makes
  every sent message different, so the same key twice means the same message
  was pasted twice.

### Migration

Messages of the formats before v3 can't be decoded. A contact from before v3
got a fresh identity with the handshake pending. Today's upgrade is in §39.

### Known Gaps

- **Both directions first.** Both sides must have each other's keys before
  either can send.
- **A stolen vault allows forging messages *to* its owner** (key-compromise
  impersonation), because the two sides share symmetric keys.
- **No forward secrecy in v3.** Its keys lived as long as the contact. The key
  chains of §25 came with v5.
- **Truncation is reported generically.** Without a fixed length there is no
  "found N of M glyphs" hint; an incomplete paste fails like an altered one.

---

## 16. Duress Is Not Part of Onboarding (Optional Everywhere)

Making a profile takes only the normal credential. Core's own prompt,
`node/onboard.js#promptNewCredentials`, asks for nothing else and returns
`duressPin: null`, so the new record gets the random `duressHash` of §14.

A duress credential can be added later, as a change of credentials (`changePins`,
or `changeCredentials` in §19). In both, `duressPin` has three kinds of value: a
credential sets one, `null` removes it, and `undefined` keeps what is there. A
screen that means "keep" must pass `undefined`, not `null`.

---

## 17. Passphrases, Records Resealed at Unlock, Auto-Lock, Safety Numbers and Peer Text

### Passphrase, not PIN, on the web and in the extension

The vault key is derived from the unlock credential and a salt stored next
to it, in `localStorage` or `chrome.storage.local`. A copy of the browser
profile is therefore an offline attack on that credential. A 4-digit PIN is
10,000 guesses, which takes seconds with PBKDF2, and Argon2id doesn't make it
strong either (§31).

- **The rule for a passphrase:** at least `MIN_PASSPHRASE_LENGTH` (8) characters
  and a zxcvbn score of at least `MIN_PASSPHRASE_SCORE` (3)
  (`validatePassphraseCredential`).
- **It applies when a credential is set.** Unlocking only compares hashes, so an
  older, shorter credential still unlocks.
- **A PIN is still possible.** The terminal prompt in `node/onboard.js` asks for
  at least 4 characters and measures no strength. Which rule a program uses is
  its own choice.
- **Where the rules live.** The unlock passphrase's rules are in
  `js/lib/strength.js`, not next to the backup passphrase's in
  `js/core/policy.js`: scoring loads zxcvbn through the DOM, and `js/core/` is
  also imported where there is none. zxcvbn and the QR scanner (`js/lib/qr.js`)
  are large, so they load on first use. Their address is resolved against the
  module (`import.meta.url`), not the page, so it doesn't depend on where the
  page is.
- **Why a score of 3.** The attacker to plan for has a copy of the stored data
  and guesses offline (§13). 3 is the lowest zxcvbn score that means some
  protection against offline guessing of a slow hash; 1 and 2 are about
  guessing online.
- **A score of 4 is not a promise.** It only means 10^10 guesses or more, and a
  fast offline attacker gets through many such passphrases in well under a
  lifetime. `scorePassphrase` therefore also returns `fastCrackTimeDisplay`,
  zxcvbn's estimate at 10^10 guesses a second, so a meter can mark the ones
  that hold out longer. No check depends on it.

### Resealing profile records on every unlock

Beside the contacts, a profile has small sealed records: its name, the duress
state (§14), and the history key (§26) or, on a browser backend, the auto-lock
setting. An unlock seals them again under the key it derived. The app passes
`resealProfile` to `migrateContactsToVault` and `panicWipe` alike, and
`profileRecordEntries` makes the records.

- **On a filesystem profile** they are always written, in the one write of the
  unlock (§13).
- **On a backend with `supportsWipeByRemoval`** a record that exists is
  rewritten. An unlock never adds one of these records and never removes one.
  Keep this rule in `profileRecordEntries`.

### One vault key for the whole session

A session keeps the vault key its unlock derived until the app locks. A program
must not clear the key earlier, on either branch: without a key, `saveContacts`
writes the contacts as plaintext (§11).

### Auto-lock on the web

For a web app the store holds one setting: lock after 1, 5 (the default), 15 or
30 minutes without input (`AUTO_LOCK_MINUTES_OPTIONS`). There is deliberately no
"never". The app does the locking. Browsers slow the timers of a background tab
down, so the app should also check the time when the tab becomes visible again
or comes back from the browser's cache. The setting is a padded vault record: a
snapshot shows that one was saved, and not which. A filesystem profile has no
such record, and `saveAutoLockMinutes` refuses there.

### Safety numbers and guarded key replacement

Keys travel over the same channel as messages, so swapping a key is all a
man-in-the-middle needs.

- **The safety number** is computed from both sides' keys. Both sides see the
  same number, and people compare it by voice or in person. §38 has today's
  number, §18 the one before it.
- **`verified`** is a boolean on the contact. Making, rotating, rebirthing or
  upgrading a contact clears it, and so does accepting another key. A backup
  import keeps it only as a strict `true` on a contact that has the other
  person's key, because a backup file can come from anywhere.
- **Replacing a key waits for the user.** `applyHandshakePayload` stores nothing
  for a changed key until the user accepts it, and accepting clears `verified`
  and the replay cache in the same patch (§18, §39).

### Peer text is made safe to display

A decrypted message can contain control characters (dangerous in a terminal) or
bidi overrides such as U+202E, which make text read differently from what it is.
The functions of `message.js` that open a message pass the plaintext through
`js/lib/text.js#safeText`: those characters become U+FFFD, and a received
message then carries a `HIDDEN_CHARACTERS` warning. Tabs, newlines and ordinary
right-to-left letters are untouched. A program must display and copy only the
sanitised text. Contact names from backup files go through `safeLine`, which
also turns tabs and newlines into spaces.

Invisible and line-breaking characters are covered too:

- U+2028 and U+2029 (line and paragraph separators) become newlines in
  `safeText`, so `safeLine` turns them into spaces. Some renderers and
  terminals break lines on them, which let peer text start what looked like
  a new line, for example a fake app notice.
- U+200B (zero-width space), U+2060 (word joiner) and U+FEFF (zero-width
  no-break space / BOM) become U+FFFD. They can make two different names
  look identical or split a word invisibly.
- The other invisible format characters with the same effect also become
  U+FFFD: U+180E (Mongolian vowel separator),
  U+2061-U+2064 (invisible function application, times, separator, plus),
  U+206A-U+206F (deprecated format characters), U+FFF9-U+FFFB (interlinear
  annotation controls) and U+E0001 (language tag). The tag characters
  U+E0020-U+E007F are kept: subdivision flags such as England's need them.
- **Not covered:** the rest of Unicode's category Cf, U+034F and the Hangul
  fillers pass through unchanged. Some of them are invisible too.
- **ZWJ (U+200D) and ZWNJ (U+200C) are kept.** Emoji sequences (family,
  flags with modifiers, skin tones) and scripts such as Persian, Hindi and
  other Indic scripts need them, and replacing them would corrupt ordinary
  text. Allowing them only between letters was considered and rejected as
  more code for little gain: on their own they don't change how a line
  breaks and don't reverse text.

### Reading back one's own sealed messages

Each direction has its own keys, so a message sent back to its sender is refused.
A program that keeps a conversation in its sealed form still has to show what it
sent. `message.js#openSentMessage({ contact, text })` opens the sender's own
message with the keys of the sending direction, for as long as they are held
(§26), and passes the plaintext through `safeText`.

- Received text only ever goes through the decoding functions and the receiving
  keys. `openSentMessage` refuses a message from the contact, so it can't be
  used to accept one.
- There is no freshness or replay check: it is the user's own message, read
  back locally, possibly long after it was sent.
- Rotating or rebirthing the contact, accepting a new key and any wipe remove the
  keys from the current record, which then can't open the messages. That is not
  a guaranteed erasure (§13).

## 18. Message Format v4: Hybrid ECDH P-256 + ML-KEM-768 Handshake

> **An earlier format.** §39 is today's handshake. v5 (§26) first kept this
> handshake and changed what happens to its secrets; v6 then replaced it. The
> P-256 and ML-KEM-768 functions stay for what still opens older data (§23).

v4 added ML-KEM-768 to v3's ECDH, for the reason in §8.

### What v4 Protected, and What It Did Not

v4 protected the **confidentiality** of messages against an attacker who
records the handshake and the messages now and gets a large quantum
computer later. Sender authentication was still classical (ECDH P-256): an
attacker who already had a quantum computer *during* the handshake, and was
active on the channel then, could still impersonate either side. This is the
same scope as Signal's PQXDH.

### What Changed

- **Messages are unchanged on the wire.** `nonce | ciphertext | tag`,
  padding and the glyph codec are as in §15, so a message produces the same
  glyph count as in v3.
- **Derivation.** HKDF-SHA256 with a zero salt, 64 bytes out, 32 for each
  direction. `IKM = ECDH | ss_toLower | ss_toHigher`, `info =
  "phoenician/v4" | lower | higher | transcript`. `lower` and `higher` are the
  two raw ECDH keys in byte order, and `ss_toLower` is the secret sealed to the
  lower side. `transcript` is SHA-256 over the hashes of both KEM keys, then
  the hashes of both KEM ciphertexts, the lower side's first each time. v5
  changed only the label. `crypto.js#deriveMessageKeys` still computes it.
- **ML-KEM-768** comes from `@noble/post-quantum` 0.7.1, bundled into
  `js/lib/vendor/mlkem.js` (see `vendor/NOTICE.md`), behind `js/lib/kem.js`.
  `kem.js` adds length checks and the FIPS 203 §7.2 encapsulation-key
  modulus check. Tests run NIST ACVP vectors (keyGen, encapsulation,
  decapsulation including implicit rejection, and the key check). The
  package's README says that it has not been independently audited; its authors
  audited version 0.6.1 themselves in April 2026. The hybrid keeps ECDH's
  protection if the ML-KEM code is broken.
- **Records.** An offer was 1,252 bytes and a ciphertext record 1,107, in
  binary, as `PH4:` + base45 text for QR codes, or as JSON. Each refusal is a
  `HandshakeError` with a `code`, so a program can word it for its own users.
- **States.** `handshakeState` is `new | offered | awaiting-offer | complete`,
  and `isHandshakeComplete` is the "can send" check.
- **Safety number v2** hashes each side's raw ECDH key with SHA-256 of its KEM
  key (`phoenician/safety/v2`, `safetyNumber`). It is longer than v1's: the
  first 16 bytes of the digest (128 bits), shown as 40 digits in groups of
  five and as 29 glyphs in groups of three. Both forms render the same value.
  v1 showed 30 digits (about 100 bits) from 15 bytes and 18 glyphs (80 bits)
  from 10 other bytes, so someone who compared only the glyphs got 80 bits.
  That made a collision attack worth about 2^40 key generations, where an
  attacker in the middle grinds keys until the two sides' numbers match. At
  128 bits a collision costs about 2^64 generations of an ECDH key and an
  ML-KEM key. The Tox or SimpleX transport keys are deliberately not hashed
  in, so the number is the same on every network. §38 describes today's
  number.
- **Migration.** A v3 contact got a fresh v4 identity with the handshake
  pending, inside the one write an unlock makes (§13, §17). Today's upgrade is
  in §39.

### What `applyHandshakePayload` Does

These rules came with v4 and still hold, with the changes in §39:

- An offer that differs from the one held is a key change. Without
  `acceptKeyChange` nothing is stored: the patch is empty and `keyChange`
  names the new key. The app keeps the payload and applies it again with
  `acceptKeyChange: true` once the user accepts. The accepted patch clears
  the handshake state, `verified` and `replayCache`, then applies the offer.
- Applying the same offer again changes nothing.
- **A stale reply inside a merged payload is ignored, not refused.** After the
  other side makes a new key, a routine re-share still carries a reply sealed
  to its old KEM key. Refusing the whole payload would also throw away its
  offer, which the other side needs in order to continue. A ciphertext record
  on its own with the wrong `to` is refused (`STALE_REPLY`).
- **An upgrade keeps the contact's other fields.** Programs keep fields of
  their own on a contact, such as its address on a network. Dropping them
  would cut the contact off from that network.
- `shareHandshakePayload(contact)` gives the JSON share, and
  `shareHandshakeRecords(contact)` gives `{ offer, ciphertext }` as binary
  records.

### Known Gaps of v4

- **A substituted reply stuck.** An attacker on the channel could replace
  Bob's reply to Alice with the attacker's own encapsulation to Alice's KEM
  key, with a valid check. Nothing became readable, because the attacker
  lacked the ECDH secret, but Alice then ignored Bob's genuine reply. Messages
  failed in both directions until one side made a new key. Comparing safety
  numbers did not catch this, because it only shows that both sides hold the
  right offers. v6 checks each reply with a tag; what that leaves open is in
  §39 and in `docs/v6-handshake.md` §7.1.
- **Speed.** Measured for ML-KEM-768 on a desktop with Node 22: 0.6 ms per key
  generation, 0.8 ms per encapsulation, 1.4 ms per decapsulation. On a Pixel
  10a in a browser without JIT compilation: 17, 19 and 41 ms, and 235 ms for a
  handshake of three transfers. Regenerating the own public key from its seed
  for every message took most of a message's 19 ms there, so its hash is
  stored as `myKemKeyHash`, which is public.

---

## 19. Changing Credentials With App Records in the Same Write

`store.changePins` rotates the vault key and writes `contacts` and `security`
together. A Node program that keeps sealed fields of its own in the slot, such
as a network driver's state or a history, can't use it: those fields would stay
sealed under the old key and fail to open on the next unlock. The host backend
only maps core's own keys, so the fields can't join `changePins`' `setMany`
either.

`node/profiles.js#changeCredentials` does the change in one `writeSlot`:

- **The current PIN is the one that opened this session.** `currentPin` has to
  match one of the slot's two verifiers, and the vault key it derives has to open
  the session's own records (`store.opensUnder`). Any other PIN, the profile's
  other one included, returns `{ outcome: 'reject' }` and writes nothing.
  Matching a verifier is not enough on its own: in a normal session the duress
  PIN typed as current would then become the profile's normal PIN.
- **In a session the duress PIN opened**, that PIN is the session's normal
  credential from here on: the new record's normal verifier is the new
  normal PIN, or the session PIN when none is given, and a duress PIN that
  is "kept" (`duressPin` undefined) becomes none, because the kept one is
  the PIN now used as normal. The profile's earlier normal PIN stops
  opening it.
- New credentials are checked against every other profile
  (`checkCredentialCollisions`, `PROFILE_COLLISION`), and the rotation itself
  lives in `js/core/security.js#rotateSecurityConfig`, which `changePins`
  uses too. The values of `duressPin` are in §16, and the check of a new
  normal credential against a kept duress one is in §14.
- The app passes `sealExtras(newVaultKey)`, which returns the app's slot
  fields sealed under the new key and an optional `commit`. The slot is
  written as `{ ...doc, ...fields, security }` plus
  `store.resealedRecords(newVaultKey, { hasDuress })` (contacts, profile
  name, duress state, history key). Only after the write does the store take the
  new key and `commit` run. A throwing `commit` is ignored: on Android it deletes
  old Keystore keys, and a leftover one is unused and removed by the next commit.
- Every outcome, the throws included, runs under the same timing floor as
  `scanProfiles`.
- The duress state after a change is `true` for a new duress PIN, `false` for
  a removal and the current state when kept.
- The one read and the one write of the slot go through `slotIo`
  (`{ readSlot(id), writeSlot(id, doc) }`, both awaited; by default the
  slot file itself), so a host may wrap the slot document on its way to and
  from storage, as the engine does on Android to seal every record under a
  Keystore key. The hook receives the slot id and the document only, and must
  never receive the credential or the unlock decision. The collision check still
  reads the other slots directly: it reads their `security` records only.

This isn't on the unlock path, so it adds no write there.

## 20. Handshake Parts and Glyph Chunks for Size-Capped Transports

A handshake record (1,668 or 1,627 bytes, 2,506 or 2,445 characters as
`PH4:` text, §39) doesn't fit one Bluesky DM (1,000 graphemes) or Mastodon
status (500). `js/lib/parts.js` splits it into numbered parts and joins
them again, for any transport with a size limit.

- **Format.** `PH4P:<id>.<i>.<n>:<body>`. `id` is the first 6 hex
  characters of SHA-256 of the binary record, `1 ≤ i ≤ n ≤ 9`, and the
  bodies are consecutive slices of the record's base45 text. Base45 is
  used rather than glyphs because it costs 1.5 characters per byte against
  about 2.4 for glyphs with separators. A record that fits is sent as its
  ordinary `PH4:` text, so a receiver without parts support still reads it.
- **Trimming.** Platforms trim message text. Base45 includes the space
  character, so no part body ends in a space: the cut moves back past
  spaces. A record's base45 never ends in a space. The joiner trims each
  part it receives.
- **Joining.** The joiner keeps at most `maxSets` sets (16), one per `id`
  and part count `n`, each for `timeoutMs` (10 minutes) after its newest
  part, evicting the oldest. A stray part of the same record split another
  way therefore starts its own set and doesn't block the real parts. Of
  two bodies for the same index the newer is kept. A full set is decoded
  and its SHA-256 must match `id`, or it is refused (`dropped`, reported
  once per set). A refused set is kept, not deleted: deleting it halfway
  through a resend would lose
  the real parts just received. So a forged part delays a handshake only
  until the real parts are sent again. The joined text goes to
  `applyHandshakePayload` like any pasted `PH4:` text, so key-change
  confirmation (§17) is unchanged. The id is an integrity check against
  mixed sets, not authentication: the handshake's own checks and the
  safety number still do that.
- **What a hostile sender can still do.** Someone who can write to the
  channel can keep a handshake from completing by sending a forged part
  between the real ones each time, or by starting `maxSets` newer sets
  between two real parts, which evicts the real set. One `id` can take up
  to 9 sets, one per part count, so it can't fill the default 16 alone. A
  new `id` costs a sender nothing, so this limits accidents, not attacks.
  Give each peer its own joiner, so that one peer can't evict another's
  sets.
- **Glyph chunks.** A sealed message longer than the limit is cut where the
  limit falls: the U+1091F separator marks "continues" at the start and "more
  follows" at the end, so the joined pieces are still a valid paste.
  `MAX_MESSAGE_GLYPHS` (also used by `message.js`) bounds the buffer.
- **Limit unit.** `maxChars` counts graphemes. A glyph, a separator and a
  base45 character are one grapheme each. A v6 offer needs about 300 graphemes
  a part to stay within 9 parts.


## 21. Sealed Still Images (`js/core/media.js`)

Core holds the format and the checks; the engine owns transfer, memory caps
and display.

- **Sealed blob (native transports).** `sealMedia(keyBytes, { mime, bytes })`
  → `nonce(12) | ciphertext | tag(16)`, AES-256-GCM under the image's own
  key (below) with a fresh nonce. Plaintext: `type(1) | length(4,
  BE) | bytes | 0x80 | zeros`, type 1 JPEG, 2 PNG, padded with the same
  Padmé `paddedLength` as messages. The additional authenticated data is the
  ASCII string `phoenician/media/1`. Messages are sealed with no AAD, so the
  AAD is the domain separator: a blob never opens as a message and a message
  never opens as a blob, even under the same key. `sealMessage` takes a
  UTF-8 payload capped at 4,096 bytes, so `crypto.js` gained
  `sealBytes`/`openBytes(key, bytes, aad)`. `openMedia` refuses a wire longer
  than the largest padded blob before decrypting, and checks the type, the
  length, the marker and that the padding is all zeros.
- **One key per image.** Before v5 a blob was sealed under the contact's send
  key, which lived as long as the contact. There is no such key now: messages
  use chain keys that change by time slot (§25, §26), and a blob fetched in a
  later slot than its announce could not name the slot it was sealed in. So
  each image gets `generateMediaKey()`, 32 random bytes, used for that one
  blob and carried in its announce frame as `k`. The announce is a sealed
  message, so the key is protected by the conversation's chain key and is
  unreadable from the wire once that message key is deleted; a blob recorded
  in transit then cannot be opened either. `sealMedia` and `openMedia` take
  the 32 raw bytes and import them (`KEY_INVALID` for anything else, a
  `CryptoKey` included); a wrong key is `SEALED_INVALID`. An app that stores a
  received announce stores the image key with it: how long it keeps that is
  the app's history rule, not core's. Announces on the text-piece transports
  carry `k` too, unused, so the frame has one shape.
- **Frames.** An announce, fetch or text piece is an ordinary sealed text
  message whose plaintext is `m1` immediately followed by compact JSON. `m1{`
  is the trigger, so ordinary text that starts with "m1" stays text. Exactly
  these keys, no others: announce `{ t: "a", id, mime, bytes, w, h, k }`, fetch
  `{ t: "g", id }`, piece `{ t: "p", id, i, n, data }`, and the two
  permission frames of §34, export `{ t: "x", id }` and request
  `{ t: "q", id }`. `id` is 16 random
  bytes as unpadded base64url (22 characters, canonical last character),
  `data` and `k` canonical padded base64 (`k` exactly 32 bytes; the
  decoded frame holds both as bytes). `t` is one of those strings exactly:
  any other value, the name of an object member such as `constructor` and
  an array among them, is refused. `mediaFrameKind(text)` returns `announce`,
  `fetch`, `piece`, `export`, `request` or `null` (plain text); any other `m1{` text throws
  `MediaError` (`FRAME_INVALID`), which the engine reports as a warning and
  never shows. The frame text is bounded by `MAX_MESSAGE_BYTES` before
  `JSON.parse`.
- **Text pieces (Bluesky, SimpleX).** `splitIntoPieces(bytes, maxBytes,
  pieceBytes)` cuts pieces of `pieceBytes`, which is per network:
  `MEDIA_TEXT_PIECE_BYTES_FOR` (`bluesky` 2,048, `simplex` 3,000);
  `MEDIA_TEXT_PIECE_BYTES` (2,048) is the default for any other. Every
  piece but the last is full and `0 ≤ i < n`. The frame does not know the
  network, so its decoder checks a piece holds 1 to 3,000 bytes and a
  non-final piece one of the known sizes; the collector, which knows the
  network, enforces the exact size. The frame allows up to
  `MEDIA_TEXT_MAX_PIECES` (32) pieces; each transport caps the image with
  `MEDIA_TEXT_MAX_BYTES` (`bluesky` 8,192, `simplex` 65,536, which is 22
  pieces of 3,000). Pieces are ordinary sealed messages, so nothing is
  stored.
- **Why 3,000 on SimpleX.** A SimpleX text holds 12,000 bytes, so a piece's
  sealed message fits whole either way; the piece size is bounded by the
  message instead. A full 3,000-byte piece frame with two-digit `i` and `n` is
  4,065 bytes: within `MAX_MESSAGE_BYTES` (4,096; 3,021 bytes of data is the
  largest that fits) and in the 4,096-byte padding bucket (3,015 is the
  largest that stays there), so every full piece seals to the same size, as
  2,048-byte pieces do. A 64 KB image takes 22 messages instead of 32. Bluesky
  keeps 2,048.
- **Piece collector.** `createPieceCollector({ now, timeoutMs, maxPending,
  maxBytes, pieceBytes })` (`maxBytes` required, `pieceBytes` the network's
  piece size, default 2,048; any other size than a known one is
  `NOT_CONFIGURED`) is the receiving side for text
  transports, keyed by peer: `announce(peer, frame)` → `{ accepted, dropped }`
  (a fifth pending announcement drops that peer's oldest), `add(peer, piece)`
  → `{ status, received, total }` with status `partial`, `complete`,
  `unknown`, `duplicate` or `invalid`, `take(peer, id)`, `drop(peer)`,
  `expire()` → the dropped `{ peer, id }` pairs (the timeout counts from the
  last piece, default 10 minutes, checked on every call) and `clear()`. A
  piece must match the announced `n` (counted at `pieceBytes`), a non-final
  piece must hold exactly `pieceBytes` and the last at most that, so a
  collector refuses pieces cut for the other network; the joined bytes must match the
  announcement through `readImageHeader` or the set is dropped as `invalid`.
  Nothing is decoded before the user taps.
- **Limits.** `MEDIA_MAX_PIXELS` 2,000,000 and `MEDIA_MAX_SIDE` 1,600 for
  every app; `MEDIA_MAX_BYTES` per transport (`tox` and `simplex` 262,144,
  `bluesky` 8,192). Core refuses anything over the largest cap; the engine
  checks its own transport's cap.
- **Header check.** `readImageHeader(bytes, announced?)` → `{ mime, width,
  height }` without decoding pixels. JPEG: one SOF frame, at least one scan,
  and the file ends exactly at EOI. PNG: IHDR first, at least one IDAT, no
  `acTL`/`fcTL`/`fdAT` (APNG, `ANIMATED`), and the file ends exactly at
  IEND. Anything else (GIF, WebP, AVIF, SVG) is `FORMAT`; bytes after the
  end marker are `TRAILING_BYTES`; an over-cap size is `TOO_LARGE`; with an
  announcement, a different mime, width, height or byte count is
  `MISMATCH`. This keeps a lying or bomb-shaped image away from a decoder;
  the renderer still re-encodes everything it shows. PNG CRCs are not
  checked here: the decoder does that, and the re-encode drops the original.
- **Nothing stored.** Core writes nothing for media; images live in the
  engine's memory only, and an unlock writes nothing for them.

---

## 22. Text-Run Chunks for Compact Wire Text

`splitTextRun` and
`createTextJoiner` in `js/lib/parts.js` cut and rejoin compact wire text
(`js/lib/wire-text.js`) for a size-capped transport, as the glyph chunks
of §20 do for glyph text. They work for any codec: they need only its
`charBytes` and `charsForBytes`, and treat each code point as one symbol.

- **Marks.** `CHUNK_MARK` (ASCII `=`) at the start means "continues", at
  the end "more follows". Neither alphabet contains `=` (unpadded base64,
  the 15-bit CJK/Hangul set), so a mark is never part of a body. A text
  that fits the limit is sent bare, without marks. A trailing mark always
  means "more follows": a lone text ending in `=` is `partial` and times
  out; senders never produce one.
- **Limits.** A transport states `{ codec, unit, limit }` once. `unit:
  'bytes'` counts `codec.charBytes` per symbol (1 for base64, 3 for the
  15-bit alphabet in UTF-8); `'graphemes'` counts one. A mark costs one in
  both units, and the limit includes both marks, so each piece carries
  `floor((limit − 2) / cost)` symbols, cut only on symbol boundaries.
  Tox 1,372 bytes, SimpleX 12,000 bytes, Bluesky 1,000 graphemes, Mastodon
  500 graphemes.
- **Joining.** The marks carry no message id, so a joiner (one per sender)
  holds one run at a time, like `createGlyphJoiner`: a text without a leading
  mark starts a new run and drops any unfinished one (`dropped`), and a
  continuation with no run in progress is an `orphan`, so a stray leading `=`
  never joins pieces of different messages. A lost middle piece joins into a
  wrong text that fails to decode or open, which loses that message only. A
  run expires `timeoutMs` (10 minutes) after its newest piece.
- **Bounds on peer text.** The joined text is bounded by
  `codec.charsForBytes(MAX_WIRE_BYTES)` (the largest padded wire);
  longer is `oversize` and the run is dropped. A piece is checked for
  length before it is split into code points. Bodies with whitespace or an
  inner `=` are `invalid`. The joiner does not decode: the app passes the
  joined text to `codec.decode`, which enforces the canonical rule (one
  text per wire).
- **Warnings.** Text that is not codec text or is not canonical fails
  `codec.decode`, and the app warns "not a sealed message"
  (`UNSEALED_MESSAGE`): the decoder cannot tell foreign text, such as a plain
  "hello" from another client, from damaged base64. Canonical text that
  decodes but fails to open warns undecryptable (`UNDECRYPTABLE`, or the
  `MessageError` code). Neither is ever shown as a message.

- **The 15-bit codec ends with a stop bit.** 15 bits per symbol does not
  divide 8 bits per byte, so zero-padded text cannot tell some lengths
  apart: 2 and 3 bytes both fill 2 symbols, and 14 and 15 bytes both fill
  8. Padding that decodes two ways breaks the one-text-per-wire rule, and
  no padding of the same length can avoid it (for 15 bytes the 8 symbols
  have exactly 120 bits and 14 bytes need them too). `COMPACT15.encode`
  therefore appends a single 1 bit after the data, then zeros up to the
  end of the symbol, and `decode` finds that bit: it is either the top bit
  of the leftover bits after the last whole byte, with zeros below it, or
  the whole last byte `0x80`. Anything else is not canonical. The length is
  `ceil((8n + 1) / 15)` symbols for `n` wire bytes: one more symbol than
  `ceil(8n / 15)` when `n` is a multiple of 15, the same otherwise.
  Base64 needs none of this: its length formula is already one-to-one.

## 23. Sealed Secrets for Environments (`js/lib/seal.js`)

A sealed secret lets an agent carry a credential as text that only one
environment (a WSL build host, a sandbox, a cloud VM) can open, and only for
one command. The agent never holds plaintext; the opener inside the
environment injects the secret into one child process and prints nothing.

The first version (v1), described first, uses P-256 and ML-KEM-768. Every new
seal is v2, with P-384 and ML-KEM-1024: "Seal v2" below says what changed, and
`docs/v6-handshake.md` §12 specifies it. What is not named there is as in v1.

- **Identity.** An environment holds `{ version: 1, publicKey, privateKey,
  kemSeed }`: a P-256 key pair as JWKs and a 64-byte ML-KEM-768 seed, base64.
  No PIN, no profile, no duress: there is no unlock to protect. Its public
  side is published as an ordinary `PH4:` offer record (`replyWanted` false),
  so a recipient is pasted and parsed like a contact's key, and its
  fingerprint is 128 bits of SHA-256 over the raw EC point and the KEM
  public key.
- **Single-shot seal (HPKE shape).** The sealer makes an ephemeral P-256
  pair and one ML-KEM encapsulation to the recipient. `ikm = ECDH(ephemeral,
  recipient) ‖ KEM shared secret`; `info = "phoenician/seal/v1" ‖ recipient
  EC raw ‖ recipient key id ‖ ephemeral EC raw ‖ SHA-256(KEM ciphertext)`;
  HKDF-SHA256 with the zero salt gives one AES-256-GCM key
  (`crypto.js#deriveSealKey`). Both parties' key material and both
  transcripts are in `info`, as in the v4 derivation (§18), so a key is
  bound to this recipient and this encapsulation. Sender authentication is
  deliberately absent: knowing a public key confers no authority, and a
  forged blob can only make the target run its bound command with a wrong
  secret.
- **Header, and the header is the AAD.** Big-endian: `version(1) = 1 ‖
  kind(1) ‖ scope(1) ‖ notAfter(4, Unix seconds, 0 = never) ‖ labelLen(1) ‖
  label ‖ purposeLen(2) ‖ purpose ‖ ephemeral EC raw(65) ‖ recipient key
  id(8) ‖ KEM ciphertext(1088)`, then `sealBytes(key, secret, header)`. Every
  field the opener acts on is therefore authenticated by the body's tag, and
  nothing about the scope lives outside the cryptography (the rule
  sealed-secrets and KMS encryption context follow).
  - `kind`: 1 `env` (injected as an environment variable), 2 `file` (written
    to a 0600 temporary file whose path is injected). The sealer decides;
    the opener cannot turn a password into a file or a key file into an
    argument.
  - `label`: the environment variable name the secret is injected under,
    `^[A-Z_][A-Z0-9_]{0,63}$`. Binding the name stops an agent from renaming
    `TP_KEYSTORE_PASSWORD` into a variable some other program prints.
  - `scope`: 1 `recipient` (opens for any command in that environment,
    `purpose` empty), 2 `purpose` (default; `purpose` is a JSON array of
    command tokens). The opener checks the actual argv against the tokens:
    `"*"` matches any one argument that does not start with `-`, `"*-"`
    matches any one argument including an option, a token starting with
    `\` matches the rest literally (`"\*"` is a literal asterisk, `"\*-"` a
    literal `*-`), anything else must be equal, and the lengths must agree.
    A plain `*` refuses options because a slot meant for a path or a label
    would otherwise admit one that changes what the program does
    (`git push --receive-pack=<cmd>`; sudoers
    wildcards have the same problem); a pattern
    that needs options there says so with `*-`. The rule is applied when a
    blob is opened, so it covers blobs sealed before it. A pattern rather than an exact argv
    because release commands carry per-release paths and labels; it is in
    the header so an agent cannot loosen it.
- **Open order.** Parse (`CORRUPT` for any malformed header, `NEWER_VERSION`
  for a version above 1) → `TOO_LARGE` (body over 28 + 16384 bytes) →
  `WRONG_RECIPIENT` (the 8-byte id of this identity's KEM key differs) →
  `EXPIRED` (`floor(now / 1000) > notAfter`, `now` in milliseconds like the
  rest of core) → `SCOPE_MISMATCH` → decapsulate, ECDH, derive, open, any
  failure `CORRUPT`. The three refusals a wrong environment or a wrong
  command produce come before any decapsulation, so they cost nothing and
  leak nothing but the code and the label.
- **Text form.** `PHS1:` + standard base64, canonical: padding required, no
  whitespace, and the bytes must re-encode to the same text. `PHS<n>:` with
  n > 1 is `NEWER_VERSION`. About 1.6 KB for a short password; no padding
  (the size class of a secret is not worth hiding from an adversary who
  already has the blob), no glyphs (the channel is a terminal or a chat box),
  no parts (no target channel caps below 2 KB).
- **Not in v1.** One-time use needs a seen-id store in the opener; identity
  rotation with old keys kept; sender authentication for a cloud session
  where someone other than the user could paste a blob. Secrets over 16 KiB
  are refused (`TOO_LARGE`), empty ones too (`EMPTY_SECRET`).

### The file-key kind and the device card

`SEAL_KIND.fileKey` (3) carries one 32-byte file key (`FILE_KEY_BYTES`);
`sealSecret` refuses any other length with `BAD_FILE_KEY`. A **device card**
names a device a file can be sealed for: `PHD1:` + canonical base64 of
`offerLen(2) | PH4 offer record (version 4) | labelLen(1) | label |
purposeLen(2) | purpose JSON`, at most `MAX_DEVICE_CARD_CHARS` (2,600) so it
fits one QR code. `encodeDeviceCard({ offer, label, purpose })`,
`parseDeviceCard(text)` → `{ publicKey, kemPublicKey, label, purpose }`. The
card rules: the label matches `SEAL_LABEL_PATTERN`, and the pattern holds the
token `{<label>}` exactly once and no wildcard (`*`, `*-`): a card names one
whole command, so there is no slot to put anything else in. A card that breaks
a rule, is longer than the cap or is not canonical is `BAD_CARD`.
`deviceFingerprint(card)` is the first 16 bytes of SHA-256 over the EC raw
key, the KEM public key, the label and the pattern JSON, as 32 hex: it changes
when any of them changes, so the confirm that shows it covers the command as
well as the key.

### Seal v2: ML-KEM-1024, P-384 and a LAMPS-ordered combiner

- **Version byte 2.** `SEAL_VERSION` is 2 and every new record carries it;
  the `PHS1:` prefix names the container and does not change (a `PHS<n>:`
  above 1 is still `NEWER_VERSION`, a record byte above 2 too). The header
  keeps its layout with the v6 sizes: ephemeral P-384 point (97, `0x04 ‖ X ‖
  Y`), recipient key id (8: the first 8 bytes of SHA-384 over the
  ML-KEM-1024 public key, `kemKeyIdV6`), ML-KEM-1024 ciphertext (1,568).
  The header stays the AEAD's associated data.
- **The combiner** (`sealCombinerV2`), a one-step KDF with no counter:
  `K = leftmost 256 bits of SHA-384(mlkemSS ‖ tradSS ‖ tradCT ‖ tradPK ‖
  "phoenician/seal/v2 MLKEM1024-P384-SHA384")`, with `mlkemSS` the 32-byte
  ML-KEM-1024 shared secret, `tradSS` the 48-byte P-384 ECDH secret (the
  x-coordinate, SP 800-56A Z), `tradCT` the ephemeral point and `tradPK`
  the recipient's point, both 97-byte uncompressed. Every input has a fixed
  length, which the function checks. `K` is the AES-256-GCM key.
  - *Source.* draft-ietf-lamps-pq-composite-kem-24 (4 December 2026), §3.4
    "KEM Combiner Function": `ss = SHA3-256(mlkemSS || tradSS || tradCT ||
    tradPK || Label)`, no counter and no length prefix; the rule that every
    input is fixed-length (or length-encoded) is in §3.3 and §9.2. For
    MLKEM1024-P384
    (`id-MLKEM1024-ECDH-P384-SHA3-256`, OID 1.3.6.1.5.5.7.6.63) the label is
    the ASCII `MLKEM1024-P384`, and §4 encodes ECDH keys and ciphertexts as
    uncompressed points. Seal v2 keeps the draft's input order and changes two things only:
    SHA-384 truncated to 256 bits in place of SHA3-256 (the CNSA 2.0 FAQ
    rules SHA-3 out as a KDF), and its own label, so a seal key can't
    be mistaken for a LAMPS one.
  - *Why no counter.* The draft's §10.1 "Combiner Function" is the reason:
    the combiner is SP 800-56C Rev. 2's one-step KDF, Option 1, and the
    counter may be left out when the hash runs only once, as here.
  - *Other combinations.* §9.2.4 says the construction SHOULD NOT be
    applied to other combinations without security analysis. Seal v2 is such a
    combination, because its hash differs. The argument for it is in
    `docs/v6-handshake.md` §12.4, and what that argument assumes in §15 there.
  - *Not bound by the combiner.* The whole ML-KEM public key is not an
    input (LAMPS has no field for it); the 8-byte key id in the header binds
    it through the AAD, as in v1.
  - *Vectors.* No published vectors exist for the SHA-384 form. The tests
    pin a fixed vector computed with `node:crypto`'s SHA-384 from the
    formula above and open real v2 records with a reference opener built
    from `node:crypto` (ECDH on secp384r1, AES-256-GCM) and the vendored
    ML-KEM-1024, not from `seal.js`.
- **Identity version 2.** `createSealIdentity()` gives `{ version: 2,
  publicKey, privateKey, kemSeed }`: a P-384 pair and a 64-byte seed for
  ML-KEM-1024. Its recipient text is still `PH4:` + base45, of a record pinned
  in seal as `SEAL_RECIPIENT_RECORD_VERSION` 6: `6 | 0x03 | 0 | P-384
  point(97) | ML-KEM-1024 key(1,568)`, 1,668 bytes, defined in seal so a later
  handshake version does not strand recipients. The type byte is
  `RECORD_TYPE_SEAL_RECIPIENT` (0x03, `keyExchange.js`), not the v6 offer's
  0x01: with 0x01 the record would be byte for byte a v6 contact offer without
  the reply flag, and each parser would take the other's record. Each parser
  refuses the other's record as `NOT_PARSEABLE` (a contact's JSON offer stays
  `NEWER_VERSION` to the seal parser, which reads JSON only at record version
  4). v1 recipients and cards (record version 4) are unchanged. A recipient or
  card byte above 6 is `NEWER_VERSION`. The fingerprints of a v2 recipient and
  card are the first 16 bytes of SHA-384 over the same fields as v1; v1 ones
  keep SHA-256.
- **New containers get a v2 identity.** `js/lib/container.js`
  `newContainerRecord` calls `createSealIdentity()`, so every new container
  record holds a v2 (ML-KEM-1024 + P-384) identity; it still fits the
  1,024-byte record. An existing container keeps its v1 identity unchanged:
  `openContainerRecord` and `sealContainerRecord` pass the stored identity
  through as it is.
- **The upgrade is explicit.** An existing container would otherwise keep
  issuing v1 recipient texts and cards that `sealSecret` refuses, so
  `upgradeIdentity(record)` (`container.js`) mints a v2 identity and returns
  the record with it as `identity` and the v1 one as `priorIdentity`, kept
  only to open seals made to it; the caller writes the record. From then on
  the container issues v2 cards and recipient texts. `openSecret` takes one
  identity or a list and picks the one whose version matches the seal's, so
  callers pass `[identity, priorIdentity]`. The upgrade is a user action,
  never part of unlock. The caller writes the returned record, and must not
  issue a card or a recipient text from `priorIdentity`. `OLDER_VERSION` says
  that the recipient must upgrade their identity.
- **The compact identity form.** A v2 identity, and a v1 identity kept beside
  it, is stored as `{ version, publicKey, d, kemSeed }`: the public JWK once
  and the private scalar `d`, without the private JWK repeating `kty`, `crv`,
  `x` and `y`. `openContainerRecord` rebuilds the full JWKs, so the in-memory
  record is unchanged. Compact v2 is 366 bytes and compact v1 303; a 16 GiB
  record at its longest `head` holding both is 810 bytes, under the fixed
  1,024. A lone v1 identity is written back in the full form it was read in,
  so a record written before the update passes through unlock byte-identical.
  The record's size and layout do not change. The compact reader refuses a
  version other than 1 or 2, a curve or `kty` that does not match the version,
  and an `x`, `y` or `d` that is not base64url of the curve's length (32 bytes
  for P-256, 48 for P-384) as `BAD_RECORD`, so a damaged field fails at read,
  not at key import. `openSecret` refuses an identity of any other version as
  `NEWER_VERSION` rather than take it for v2.
- **The v1 opener, with no end date.** A version-1 record opens only with a
  version-1 identity, through the v1 code unchanged (P-256, ML-KEM-768,
  HKDF-SHA256 with `phoenician/seal/v1`). A version mismatch between identity
  and record is `WRONG_RECIPIENT`, before any decapsulation. v1 recipient
  texts and device cards still parse and fingerprint, but `sealSecret` refuses
  a v1 (P-256) offer with `OLDER_VERSION`, so nothing is ever sealed under v1
  again, silently or not; a v1 secret stays v1 until its owner re-seals it to
  a v2 recipient.
- **The device card cap stays 2,600 characters.** A v2 card's offer record is
  1,668 bytes, so the label and pattern share about 270 bytes before the cap
  (about 690 in v1). The cap is what fits one QR code and the room's `devices`
  record, so it does not rise; a longer command pattern needs a shorter label
  or a wrapper command.

## 24. A Group Record Carries Its Network (`js/core/group.js`)

At first a group had no network of its own: the engine derived it from
the first member, so a new, empty group had none and the app could not offer
a group on a chosen network.

- **The field.** A group record may hold `transport`, the driver id of the
  network the group lives on: lower-case letters and digits, 1 to
  `GROUP_TRANSPORT_MAX_CHARS` (16), checked by `isGroupTransport`. It is
  absent when not given, so records made before this change load unchanged
  and mean "no stored network" (the engine keeps its derivation for them).
- **Set locally, never by a peer.** `createGroup({ ..., transport })` sets it
  for a group this side makes. `groupFromInvite` never sets it and no frame
  kind carries it: a `transport` key in a peer's `invite` frame is ignored.
  The invited side sets it from the network the invitation arrived on.
- **Set once.** `node/groups.js#setGroupTransport(groupId, transport)` sets
  it on a stored group that has none and refuses a different value
  (`TRANSPORT_SET`); the same value again is a no-op, so the engine may call
  it on every invitation it receives or accepts. Moving a group to another
  network would split its members across routes, so it is not offered.
- **Record codec.** Neither the group layer nor the engine's sealed groups
  record (`encrypted-groups`, padded to exactly `GROUPS_RECORD_BYTES`)
  validates fields: load returns the stored array and `structuredClone`
  keeps every key, so nothing had to be allowed. The worst case (8 groups of
  8 members, longest transport) still fits `GROUPS_RECORD_BYTES`, and the
  record keeps its fixed size.

---

## 25. Key Chains and Lifetime Classes (`js/lib/chain.js`)

*These are the message keys of today's format: §26 says how a message uses
them. A device's masked keys come in two kinds. This section describes the
older one, the ring; §36 describes sealed chains, which need no ring.*

A chain replaces a long-lived message key with one key per time slot and
deletes each key a fixed time after its slot ends. A message's lifetime
picks one of three classes, so a short-lived message is sealed under a key
that is deleted soon after the message expires.

| Class | Slot | Grace slots | Ahead slots | Lead slots | Slots per period | Lifetime (`graceSlots * slotSeconds`) | Keys held |
|---|---|---|---|---|---|---|---|
| `h` | 600 s (10 minutes) | 6 | 2 | 72 (12 hours) | 144 (one day) | 3,600 s (1 hour) | 78 |
| `d` | 3,600 s (1 hour) | 24 | 1 | 6 (6 hours) | 24 (one day) | 86,400 s (1 day) | 30 |
| `w` | 86,400 s (1 day) | 7 | 1 | 2 (2 days) | none | 604,800 s (1 week) | 9 |

Without more, a locked device would delete no key: a chain only moves when the
app advances it after an unlock, so an expired key would stay on disk until
the next one. The lead and the ring, below, let a timer that runs before any
credential is typed make those keys unrecoverable.

- **Derivation.** HKDF-SHA256, a 32-zero-byte salt, 32 bytes out. From a
  32-byte directional root: `root_c = HKDF(root, "phoenician/v5/class/" +
  c)` for each class. A class root separates the classes: a key of one
  class says nothing about another's. The `w` class is one chain:
  `chainKey(origin) = HKDF(root_w, "phoenician/v5/chain")`, `chainKey(i + 1)
  = HKDF(chainKey(i), "phoenician/v5/next")`, `messageKey(i) =
  HKDF(chainKey(i), "phoenician/v5/msg")`.
- **Two levels for `h` and `d`.** These classes have a daily period chain
  above the slot chain: `periodKey(origin day) = HKDF(root_c,
  "phoenician/v5/chain")`, `periodKey(n + 1) = HKDF(periodKey(n),
  "phoenician/v5/next")`. The first slot of day `n` has `chainKey =
  HKDF(periodKey(n), "phoenician/v5/period")`; the slots after it in that
  day step with `"phoenician/v5/next"` and give message keys with
  `"phoenician/v5/msg"`, as in `w`. The slot chain does not run across
  midnight UTC: the next day's first chain key comes from the next period
  key. This is why seeding is cheap (below).
- **Slots.** `slotAt(seconds, spec) = floor(seconds / slotSeconds)`, UTC.
  Every class starts at the same instant, 2026-11-18 00:00 UTC
  (`FS_ORIGIN_EPOCH` days; the class's origin slot is that instant divided
  by its slot length), so two devices that seed at different times hold the
  same key for the same slot.
- **What a state holds.** `{ epoch, chainKey, periodKey?, first, held,
  nonce, ringId }`, JSON-safe. `epoch` is the clock slot the state was
  last advanced to. `chainKey` is the chain key of slot `epoch +
  leadSlots`, and an `h` or `d` state's `periodKey` is the period key of
  the day **after** the one that holds that slot. `held` is the base64 of
  the 32-byte message keys of slots `first` to `first + n - 1`,
  concatenated, each masked (below); `nonce` is 16 random bytes made when
  the chain is seeded and kept for its life; `ringId` is the id of the ring
  the keys are masked for, or `null` for raw keys. The held run is always
  contiguous: seeding fills `[epoch, epoch + leadSlots)`, advancing appends
  at the end and trims the front to `epoch - graceSlots`, so after an
  advance it is `[max(seed slot, epoch - graceSlots), epoch + leadSlots)`.
  A state never holds an earlier chain key, nor the period key of its
  chain key's day or an earlier one, so no slot below the chain key's can
  be recomputed from it: that day's first chain key needs that day's
  period key, and HKDF does not run backwards. A chain seeded at slot `s`
  holds no key below `s`. The two sides of a contact hold equal keys for
  equal slots but different nonces.
- **Where a contact's chains start.** The two sides finish a handshake at
  different times, and the first one may seal at once. The send chains are
  seeded at the slot of the side's own derivation (`seedClassChains`). Raw
  receive chains (`seedReceiveChains`, no ring) are seeded `graceSlots`
  before it, never below the origin, and advanced to it, so they hold
  `[epoch - graceSlots, epoch + leadSlots)` with the same `epoch`,
  `chainKey` and `periodKey` as a seed at the slot itself. The earlier keys
  are those whose `keyDeletionTime` is still ahead, and each is deleted at
  that time like any other key; no older one can be computed from the
  record. The only messages under them are those the peer sealed after its
  own derivation of the same roots. Whoever reads the record in the grace
  period after the derivation can open those, which is what a receiver
  that had finished in time would have held too. Sealed receive chains
  (§36, `seedSealedReceiveChains`) hold the same slots: their table
  already has a row for each slot of `[epoch - graceSlots, epoch)`, and
  the seed fills the rows of those slots, never below the origin, that
  are not past their deletion time, each under its own deadline key, in
  place of leaving them dead. Same layout and size, same `epoch`, cursor,
  `chainKey` and `periodKey` as the send side's seed. With a ring the
  receive chains still start at the slot of the derivation
  (`seedReceiveChains` returns `seedClassChains`), and a message the peer
  sealed in an earlier slot is unreadable there. The ring is the older
  form (§36), kept for profiles that have not moved to a room and for
  their conversion; `convertLegacyChain` seals only the keys a chain
  holds, so a converted chain is unchanged by this. Plan step 3 held the
  ring path to its earlier bytes, and grace keys in it would be new keys
  behind `maskHeld`, whose stand-in for a missing ring key is what §36
  replaced. So the ring path stays as it is.
- **The lead.** The chain key runs `leadSlots` ahead of the clock (12
  hours, 6 hours, 2 days), and the keys of the slots it passed are held,
  masked. So a key leaves the device's storage when its **ring key** is
  deleted, which a timer does without the credential, not when the chain
  is advanced, which needs an unlock. Each lead is above its class's
  `aheadSlots`, so every slot `trialOrder` lists is a held slot. The cost
  is the limit below: a device that stays locked longer than the lead
  keeps keys that its chain key can still derive.
- **The ring and the mask** (`js/lib/ring.js`). A ring is `{ v: 1, id,
  keys: { h, d, w } }`: `id` base64 of 16 random bytes, each class a map
  from decimal slot to base64 of 32 random bytes. One ring serves every
  chain on the device. A held key is stored as `key XOR mask`, `mask =
  HKDF-SHA256(ring key of (class, slot), salt 32 zero bytes, info =
  "phoenician/ring/1" | nonce(16) | slot as 8 bytes big-endian, 32 bytes)`
  (`ringMask`). A slot's key never changes and the nonce differs per
  chain, so a mask never covers two values; the contacts record's AEAD
  already authenticates the result. `messageKeyFor` unmasks only the one
  key it returns: keys stay masked in memory and nothing unmasks a whole
  contact, so the unlock passes contacts through unchanged.
  `tendRing(ring, now)` deletes a slot's ring key when `keyDeletionTime(slot)
  <= now` and adds a random key for every missing slot in `[slotAt(now) -
  graceSlots, slotAt(now) + leadSlots]`, never below the chains' origin;
  before the origin it returns the ring unchanged. That range is one slot
  wider than a chain holds (79, 31 and 10 keys), so a chain saved up to a
  minute after a tend, across a slot boundary, still finds its ring key.
  When the clock goes back a tend deletes nothing and only adds the
  missing slots of the earlier range that the mark below has not passed.
  If a ring has no key for a slot
  while a chain appends it (a ring not tended to the present), that slot
  is held as random bytes, which open nothing. `rebindClassChains(chains,
  fromRing, toRing)` re-masks for another ring, `null` meaning raw keys
  (for a backup): it keeps the longest contiguous run of held keys that
  `fromRing` unmasks.
- **The latest-time mark** (`seen`). Deleting by the clock it is given, a tend
  stopped deleting when the clock was set back, so whoever could set the clock
  could keep an expiring key. A ring may therefore carry `seen`, whole Unix
  seconds, and `tendRing(ring, nowSeconds, { elapsedSeconds = 0 })` runs at
  `effective = max(nowSeconds, (seen ?? 0) + elapsedSeconds)`: deletion uses
  `effective`, and the creation range stays the one of `nowSeconds` minus
  every slot whose `keyDeletionTime` is at or before `effective`, so a clock
  set back neither keeps a key nor makes one that the next tend would delete.
  The returned ring carries `seen: effective` only when keys changed
  (`changed` is judged on keys only), so the mark adds no ring write; `seen`
  is as fresh as the last key change, at most one `h` slot of running time
  old. It never goes down. `elapsedSeconds` is the caller's monotonic running
  time since it last loaded or wrote the ring: time while the app is not
  running is not counted, so a clock set back while the device is off still
  delays deletion by up to that downtime. The cost is a clock that was ahead
  and is corrected: keys for slots at or below the mark are not created until
  real time passes it, so messages of those slots can't be sent or opened
  until then. The mark is uncapped (a cap would bound the protection, not the
  rollback); the recovery is a manual reset of the ring. `RING_VERSION` stays
  1; `isRing` accepts an absent `seen` or a non-negative safe integer.
- **No ring.** `ring = null` everywhere means raw keys and `ringId: null`:
  core's own tests and apps without a ring. That state has the old
  property only: a key leaves storage at the first advance after its
  deletion time.
- **A lost ring.** A state whose `ringId` is not the given ring's `id` (a
  masked state given `null` counts) has lost its held keys:
  `messageKeyFor` returns `null` for it, and `advanceChain` drops them,
  takes the given ring's `id` and carries on from `chainKey`. The cost:
  nothing sealed before the chain key's slot opens, and the device cannot
  send in a class until the clock reaches that slot, up to `leadSlots`
  slots later (12 hours for `h`). A backup made after a ring loss carries
  only what still unmasks.
- **The old shape.** v5 states written before the lead, `{ epoch, chainKey,
  periodKey?, pastKeys: [{ epoch, key }] }` with the chain key at `epoch`,
  exist only in development profiles. `advanceChain` converts one on its first
  call: it keeps the contiguous run of past keys that ends at `epoch - 1`,
  walks from `chainKey` to fill `[epoch, epoch + leadSlots)`, makes a nonce
  and takes the given ring's `id`, then advances as usual. `messageKeyFor`
  does not read the old shape. There is no migration in the unlock.
- **Deletion.** The key for slot `i` is live while `keyDeletionTime(i) =
  (i + 1 + graceSlots) * slotSeconds` is after now (strict). A message
  with the class's lifetime sealed in the last second of slot `i` expires
  one second before that. The oldest held slot, `epoch - graceSlots`, is
  live for the whole slot `epoch`. With a ring, the key becomes
  unrecoverable from storage when a tend at or after that time deletes its
  ring key, whether or not the app was unlocked; it also leaves the state
  at the first advance after that time. **Limit:** the chain key's own
  slot, `epoch + leadSlots`, and the slots after it are derivable from
  `chainKey`; on a device that has not advanced its chains for longer than
  the lead, those slots' deletion times pass while they stay derivable
  (tested: seeded at `t0`, at `t0 + 14 h` the `h` slot at `t0 + 12 h` is
  past its deletion time and still derivable).
- **Ahead slots.** The next `aheadSlots` slots are held like the current
  one (they are inside the lead), for a sender whose clock runs ahead,
  across midnight too. The `h` class allows two because a receiver whose
  clock is 15 minutes behind the sender's, the case the design is tested
  against, can be two 10-minute slots behind.
- **Trial order.** A sealed message does not say which class or slot it was
  sealed in; the receiver tries keys. `trialOrder(chains, lastClass)` lists
  the class the contact used last, then the others in the order `d`, `h`,
  `w`; inside a class the slots from `epoch + aheadSlots` down to
  `max(first, epoch - graceSlots)`: the ahead slots from farthest to
  nearest, the current slot, then the held past slots newest first. The
  list is at most
  `MAX_TRIAL_DECRYPTS = 44` (9 + 26 + 9) AES-GCM tag checks, which bounds
  the work one unauthentic message can cost.
- **Cost of seeding and advancing.** Seeding walks one HKDF per day since
  the origin for each class, plus at most one day of slots for `h` (144)
  and `d` (24), plus two HKDFs per lead slot (and one mask each with a
  ring). Measured on the development machine (Node 22, Web Crypto) after
  the lead was added, `seedClassChains` for one root took 0.05 s four days
  after the origin, 0.2 s after one year and 0.9 s after five, the same
  with a ring (before the lead: 0.05 s, 0.2 s and 1.4 s; with one chain
  per class walked slot by slot it was 8.8 s after one year and 36 s after
  five). Advancing over a gap costs one HKDF per day passed and walks
  slots only inside days that hold a slot it will keep, and in the day it
  ends in; a device unlocked after a year advanced in 0.2 s, 0.3 s with a
  ring, and one slot's advance takes about 1 ms. A chain set is about
  4 KB of JSON (117 held keys), so a contact's two directions are about 8 KB.


### A clock ahead while unlocked strands the chains

The ring's mark (above) covers a clock set back. It does not cover a clock
that ran **ahead while the app was unlocked**: the app's periodic pass then
advances every contact's chains to the future time, trimming every slot
below `future - graceSlots`. Once the clock is corrected, the current slot
is below each chain's `first`: no held key exists for it, so the contact
can neither send (`KEYS_UNAVAILABLE`) nor read anything new until real
time catches up with `first`, up to the size of the jump. Core does not
move chains back (that would need the deleted keys). `chainsStranded(chains,
nowSeconds)` → true when for some class `slotAt(nowSeconds, spec) <
chains[cls].first` (the old shape's `first` is its `epoch`); fresh,
normally advanced and long-idle chains are not stranded, and neither is a
jump smaller than a class's grace. The recovery is a new handshake with
that contact (a new key, which the other side accepts as a key change);
the app notices the stranded state and offers it.

---

## 26. Message Format v5: Chain Keys, Erased Handshake Secrets, Identities Kept

> **An earlier format, in part.** §39 replaced this section's handshake: the
> version marks, seeding, what a contact keeps after it, and the upgrade are
> v5's and are written in the past tense. The payload, the lifetimes, opening,
> saving advanced chains, backups and the history key are today's. A message
> still reports the format `v5`.

v4 sealed every message of a contact under two keys that lived as long as
the contact, and kept the secrets that derive them in the contact record. v5
derived the same two 32-byte values once, used them as roots for the key
chains of §25, and erased the handshake secrets that would derive them again.

- **Version marks.** v5 had `HANDSHAKE_VERSION = 5` (the JSON field
  `phoenician` and the first byte of a binary record), HKDF labels
  `phoenician/v5` and `phoenician/v5/kem-check`, `MESSAGE_FORMAT = 'v5'`.
  Versions don't interoperate: an older key is refused with `OLDER_VERSION`
  and a newer one with `NEWER_VERSION` (a binary record below version 4 never
  existed and is `NOT_PARSEABLE`).
- **The text prefixes stay `PH4:` and `PH4P:`.** They name the record
  container, which did not change; the version is the record's first byte. A
  new prefix would have changed every app's scanner for no gain.
- **Sealed-secret recipients have a version of their own.** `seal.js`
  publishes an environment's keys as a record (§23), and recipients already
  handed out must keep parsing when the handshake changes.
  `encodeOfferRecord(offer, { version })` and
  `decodeHandshakePayload(input, { version })` take the version to write and to
  expect; `seal.js` pins 4 for v1 recipients.

Below, Alice holds the contact record and Bob is the contact; the
fields named are those of Alice's record for Bob.

- **Seeding.** When a patch from `applyHandshakePayload` gave Alice's record
  Bob's key and both KEM secrets, the same patch seeded the chains, as it does
  today: it derives the two directional roots, sets `fsSend` to
  `seedClassChains(root, nowSeconds)` and `fsReceive` to
  `seedReceiveChains(root, nowSeconds)` (both `{ h, d, w }`; under deadline
  keys `seedSealedClassChains` and `seedSealedReceiveChains`, §36) and sets
  `myKemSecret` and `theirKemSecret` to `null`; v6 erases more (§39). The
  roots are zeroed and never stored. There is no "seeded" flag: a contact is
  seeded when both chain sets are non-null. `applyHandshakePayload` takes
  `now` (ms) for this.
- **What stayed after seeding, and why.** Alice's own ciphertext and its check
  value: the side that completes first still has to send its reply, and may
  have to send it again. Both were sent in the clear, so keeping them adds
  nothing an observer does not have. The hash of Bob's ciphertext and both key
  hashes: the reply flag (`replyWanted` is "no reply held yet") and the
  safety number.
- **`handshakeState`.** `complete`: Bob's key held, and seeded. `offered`:
  Bob's key held, not seeded. `awaiting-offer`: the secret Bob encapsulated
  to Alice (`theirKemSecret`) held, and no key of Bob's. Otherwise `new`.
- **A seeded contact that receives the held key's offer again changes
  nothing.** The patch is empty for an offer alone, a merged payload or a
  ciphertext record, whatever ciphertext it carries, corrupt or not. The app
  answers with its own payload, which carries the stored ciphertext. This
  covers the ordinary case, a last transfer that was lost: Bob, still
  `offered`, completes from Alice's resent reply and seeds the same roots.
- **Once Alice holds Bob's ciphertext, Alice never decapsulates again.** Once
  Alice's record holds the hash of Bob's ciphertext
  (`theirKemCiphertextHash`), seeded or still waiting for Bob's offer, a
  further ciphertext record is not decapsulated and returns the empty patch,
  whether it repeats the held one, differs, or is corrupt. The seed is
  long-lived (v6 erases it at derivation, §39) and the vendored ML-KEM is not
  constant-time (its compress step divides secret-dependent values), so
  answering later records by decapsulating would give anyone who can deliver
  them unlimited timed chosen-ciphertext queries against it. An accepted key
  change clears the hash, so the new exchange decapsulates again. **Not yet
  bounded:** before a hash is held (`new`, `offered`), a corrupt addressed
  record still decapsulates, raises `CORRUPT_REPLY` and stores nothing, so
  core sets no limit on repeating it until the handshake completes; the engine
  does (§39). `seal.js#openSecret` still decapsulates every record it is
  given; that is its function, and records reach it only through a local
  command.
- **A side that lost its chains recovers only with a new key.** If one side no
  longer has its chains but still has its identity keys (a backup from before
  the handshake, a record edited by hand), it can run the exchange again and
  will reach `complete`, but it encapsulates a fresh secret that the seeded
  side ignores, so the two hold different roots and every message fails with
  `MESSAGE_UNREADABLE` in both directions. It must make a new key (rotate or
  rebirth); the seeded side then sees a key change and waits for the user. The
  alternative, letting a repeated offer re-seed a seeded contact, would let
  anyone who can replay or forge the unauthenticated key exchange reset a
  conversation's chains without a key change prompt, and would put back on the
  record the secrets seeding erased.
- **Upgrade, identities kept.** A v4 contact kept its identity keys, the other
  side's key, `verified` and every app field, and lost only the key-exchange
  state, so the safety number stayed the one the users had compared. v6 could
  not do the same, because its keys are of another type (§39).
- **What the kept keys could re-derive.** v5 kept the identity keys and the KEM
  seed. One device's record plus a recording of the exchange did not give the
  roots, because the secret that device had encapsulated can't be decapsulated
  with anything it keeps. Both devices' records plus the recording did. v6
  erases these keys at derivation (§39).
- **Payload.** `frameType(1) | timestamp(4, BE) | lifetime(4, BE, seconds) |
  message | 0x80 | zero padding`, all inside the AEAD: 5 bytes more than v4's.
  The bucket boundaries move down by 5 bytes of message (0 to 22 bytes share
  the 32-byte bucket, was 0 to 27); a message lands in the same bucket as
  under v4 or the next one, never further.
- **Lifetimes.** `lifetime` is `0` (`NO_LIFETIME`: the sender asks for no
  deletion) or one of `MESSAGE_LIFETIMES`: 3,600, 86,400 or 604,800 seconds.
  It picks the class whose key seals the message: 1 hour → `h`, 1 day → `d`,
  1 week and none → `w` (`lifetimeClass`). So a message's key is deleted
  from both devices at most one slot after the message's lifetime ends
  (`keyLifeEnd(timestampSeconds, lifetime)`, the deletion time of that
  slot's key), whatever either app does with the text. `encodeMessage`
  refuses any other lifetime with `RangeError`. The lifetime is the
  sender's request and a statement about keys; deleting the opened text on
  time is the receiving app's job, and nothing stops a receiver from
  copying it first.
- **Opening.** `encodeMessage` seals under the class key of the send
  chain's current slot. `decodeMessage` tries the keys the receive chains
  hold in `trialOrder`, starting with `lastClassIn` (the class this contact
  used last; an unknown value falls back to `d`), at most 44 tag checks.
  None opens it: `MessageError` `MESSAGE_UNREADABLE`; wrong contact,
  altered, or older than the keys held are one answer. The result carries
  `classIn`, `lifetime` and `expiresAt` (seconds, `null` for no lifetime);
  core never writes `lastClassIn`, the caller stores `classIn` next to the
  replay cache.
- **What the caller passes.** `replay` is `async (cacheKey, windowSeconds) =>
  isReplay`, and the caller must bind it to this contact's own cache. Without
  it a message is opened with no replay check, as for a trial decode.
  `decodeFromContacts` finds the sender of a text by trying each contact:
  the wrong contact's keys fail authentication, and a contact whose handshake
  isn't complete is refused before any decryption. It takes
  `replayFor(contact)`, which returns that contact's `replay`. When no contact
  opens the text, the error's `perContact` lists `{ name, message }` for each,
  so the app can word the failure for its own users.
- **Refusals after a valid tag, in this order, all before the replay check, so
  a refused message records nothing.** A frame type other than `0`:
  `UNSUPPORTED_FRAME`. Types 1 and 2 are reserved for a re-key in a later
  release, so that release's offer is a warning on this one, not text and not
  a crash; `buildPayload` refuses to build one (`RangeError`). A lifetime that
  is not the one of the class that opened the message, or no known lifetime at
  all: `LIFETIME_MISMATCH`. Without this rule a sender could seal a "1 hour"
  message under the week key, and the promise that its key is gone after about
  an hour would be false while the app showed it as kept. `timestamp +
  lifetime` earlier than now: `EXPIRED`. A 1-hour message can be `EXPIRED` for
  up to ten minutes before its key is deleted and `MESSAGE_UNREADABLE` after.
- **Sent messages.** `deriveSentMessageKey` is gone; `openSentMessage` opens
  a sent message under `fsSend` while its key is held, with the same frame
  and lifetime rules and no expiry refusal (the app expires its own
  history), and is `MESSAGE_UNREADABLE` after.
- **Encoding and decoding store nothing.** Each call advances the chains in
  memory to `now` and leaves the contact record alone.
- **Advanced chains are saved after unlock, not in it.** Advancing costs HKDF
  calls for every contact, in proportion to the time since the last save:
  about 60 ms per contact after one day and 146 ms after thirty, as measured.
  The work of an unlock must not depend on how many contacts there are or how
  old their chains are, so the unlock neither advances a chain nor reads a
  clock. `contact.js#advanceContactChains(contact, nowSeconds)` returns the
  contact with both directions advanced (the same object when nothing moved),
  and `store.advanceStoredChains(now, { ring })` advances every contact and
  saves once if any chain moved, never otherwise. The app calls it on its own
  schedule: the engine in its periodic pass, a paste app when it saves the
  replay cache. Until that first save after an unlock, a key past its window
  is still on disk, as it was for as long as the device stayed locked; with a
  ring (§25) it is on disk only masked, and its ring key is deleted on the
  ring's timer, before any credential, so it can no longer be unmasked. The
  unlock passes contacts through unchanged: nothing unmasks a whole contact,
  so a ringed profile's unlock does the same work as one without a ring, and
  its stored `held` strings are byte-equal before and after.
- **The ring reaches every chain use.** `advanceContactChains(contact,
  nowSeconds, ring)` and
  `applyHandshakePayload(contact, payload, { acceptKeyChange, now, ring })`
  pass it to the chains; the seven exported encode, decode and open
  functions of `message.js` take `ring` in their options. `ring` defaults
  to `null` everywhere (raw keys). Opening with another ring than the one
  the chains were masked for is `MESSAGE_UNREADABLE`, the same answer as
  any other message no held key opens.
- **`KEYS_UNAVAILABLE`.** Sending when the send chain holds no key for the
  current slot of the message's class (the ring was lost, so the chain
  dropped its held keys and walks again from `chainKey`, the key of slot
  `epoch + leadSlots`) throws `MessageError` `KEYS_UNAVAILABLE`. It sends
  again once that slot is reached, `leadSlots` after the loss. The error
  carries only the code; the time shown to the user is the engine's to
  compute (now plus `(leadSlots + 1) * slotSeconds` of the class).
- **Backups.** An exported backup holds the chain states of the moment it
  was made (the replay cache is left out, as before), rebound to no ring
  (`exportEncryptedBackup(passphrase, { ring })` unmasks with the device's
  ring and writes raw keys, `ringId: null`), so it imports on any device.
  Only what still unmasks is carried: a backup made after a ring loss holds
  the longest run of slots that opens, and the importer reads nothing
  sealed before it. Import (`importBackupContacts(contacts, { now, ring })`,
  `importEncryptedBackup(passphrase, envelope, { now, ring })`) advances them
  to the time of the import before storing, then masks them for the
  importing device's ring, so a backup restored after a
  key's deletion time does not bring that key back and cannot open the
  message it sealed; a restored contact still reads and sends new messages,
  because the chains walk forward to the slots the other side is in. A
  backup file and its passphrase together open every message sealed after
  the backup was made, until a key change: the backup is outside what key
  deletion covers, and its passphrase is what protects it.
- **History key.** A message's key is deleted on schedule, so an app that
  keeps a message longer than that ("keep until cleared", or no lifetime)
  cannot keep the sealed wire and reopen it; it re-seals the text under the
  profile's history key: `sealHistoryEntry(key, text)` → `{ v: 1, data }`,
  `data` the base64 of `nonce(12) | ciphertext | tag(16)`, AES-256-GCM with
  the additional data `phoenician/history/1`, so an entry is not a message or
  an image under the same key bytes. An entry sealed this way is protected by
  the vault only, for as long as the app keeps it; it is the stated exception
  to key deletion. Only entries kept past their key's life use it; one with a
  lifetime stays the wire and ends with its key.
- **Where the history key lives.** In its own vault record,
  `phoenician.historyKey` (`historyKey` in a slot document), 32 random bytes
  sealed under the vault key like the profile name. It is not in the security
  record, which is stored unencrypted. It is written at profile creation, and
  in the one write of every unlock (`profileRecordEntries`). A credential
  change carries the key over (`resealedRecords`). Backups do not contain it.
  In the web app (localStorage) there is none, because paste apps keep no
  history.
- **A clock before 2026-11-18** (the chains' origin) cannot seed: the
  handshake's last step throws `RangeError` and the contact stays
  `offered`. A device with a reset clock has to set it before it can finish
  a key exchange.
- **Clocks.** A sender whose clock is behind its own chain (the clock was
  set back) seals under the chain's slot, not an earlier one it no longer
  has. Two devices that seed in different slots, because one finished the
  handshake later or a clock is off, are covered by the ahead slots when
  the receiver seeded earlier. When the receiver seeded later, raw and
  sealed receive chains hold the grace period before their seed, so the
  messages the other side sealed meanwhile open until their keys' deletion
  time. With a ring the later side holds no key of an earlier slot, and
  a message sealed in one is lost. That gap is as long as the time between
  the two derivations, minutes or days when the later side was offline,
  not only the seconds around a slot boundary: a 1-hour message is lost
  once a ten-minute boundary has passed, a 1-day one after the full hour,
  a kept one or a 7-day one after midnight UTC.

---

## 27. Deleting a Profile (`node/profiles.js#deleteProfile`)

An app removes the open profile with this, so that the user can make a new one.
`deleteProfile(dataDir, { slotId, pin, beforeDelete })` → `{ outcome:
'deleted' | 'reject' }`.

- **Either PIN of that slot deletes it.** The normal and the duress PIN both
  match, with one `hashPin` and the same two comparisons, under the scan's
  timing floor. The PIN that opened a session must be enough to delete its
  profile, so an app asks for "your PIN" and never for the normal one.
- **Only that slot.** The PIN is checked against `slotId`'s own hashes,
  not by a scan: another profile's PIN, normal or duress, is a `reject`
  and deletes nothing. A slot that is gone is a `reject` too.
- **Order.** On a match `beforeDelete()` runs first, while the slot file
  still exists, so the app can stop its connections and delete what it
  keeps beside the slot (a driver's database, a hardware key). If it
  throws, the slot stays and the error propagates; the user can retry.
  The slot file goes last, with `slots.js#deleteSlot`.
- **Limits.** Deleting unlinks files; deleted data may still be
  recoverable from the device's storage. On a device whose slot is sealed
  under a hardware key the app deletes in `beforeDelete`, the remaining
  ciphertext no longer opens. The people in the contact list keep their own
  keys and are not told.

## 28. Padding the Contacts Record

One contact with its key chains (§25) is about 11 KB of JSON or more. The
contacts record is padded to a multiple of 64 KB (`VAULT_PAD_BLOCK_BYTES`)
before it is sealed, so a handful of contacts share one block and its length
says little about how many there are. Past one block the length shows a bucket.
A filesystem profile uses a larger unit, in §29.

## 29. A Fixed-Size Contacts Record on Filesystem Profiles

On a filesystem profile the contacts record is padded to a fixed size from
creation on, and a profile holds at most 64 contacts.

- **The unit.** On a backend without `supportsWipeByRemoval`,
  `encryptedContactsEnvelope` pads to a whole multiple of
  `CONTACTS_RECORD_BYTES` (17 × 64 KB = 1,114,112 bytes of plaintext) instead of
  64 KB. Every contacts seal must go through it: `saveContacts`,
  `migrateContactsToVault` (and so the first write of a new profile),
  `resealedRecords`, `changePins` and `panicWipe`. Every write uses a fresh IV.
  An older profile gets the new size at its next unlock.
- **The size.** The record was sized for 64 contacts of about 16 KB, plus 64 KB
  for replay caches, rounded up to whole 64 KB blocks. A contact measured
  10,771 bytes of JSON then (two 200-character names, chains at seeding). The
  keys of §39 are larger, and §35 allows more for each contact.
- **The cap.** `MAX_CONTACTS` = 64. On a filesystem backend `addContact`
  throws `ContactsFullError` (`code: 'CONTACTS_FULL'`) at the cap,
  `hasRoomForContact()` reports whether one more fits, and
  `importBackupContacts` stops at the cap and returns the count imported. An app
  asks `hasRoomForContact()` before it makes a transport connection for a new
  contact.
- **Overflow loses nothing.** Contacts that don't fit in one record are sealed in
  the next whole multiple of `CONTACTS_RECORD_BYTES`. A `replayCache` is pruned
  by time only, whatever its size, because dropping an entry early would let that
  message be replayed.
- **Browser backends** keep the 64 KB block and have no cap. A record of about
  1.5 MB of base64 would use a large share of a web app's storage quota.
- **Cost.** Each contacts save and each unlock seals about 1.1 MB with AES-GCM
  and writes about 1.5 MB of base64 into the slot file. AES-GCM itself takes
  about 3 ms. The base64 in `bytes.js` works in 32 KB chunks: 28 ms to encode
  and 9 ms to decode 1.1 MB on a development desktop, where one byte at a time
  took 224 and 330 ms. On that desktop, with seven contacts and before Argon2id
  (§31), an unlock took about 480 ms, and a contacts save (one per received
  message, for the replay cache) about 70 ms. The rest is reading, parsing and
  writing the slot file. Phones are slower.

## 30. Sealed Files (`js/lib/vault.js`)

A sealed file (`PHV1`) is an image that keeps its protection outside the
conversation: one profile opens it, and an expiring one only until its
message's deadline. The app keeps the format's open order; the engine decides
what may be sealed.

- **Layout**, big-endian: `"PHV1"(4) | slotKind(1) | bodyKind(1) | cls(1:
  0 none, 1 h, 2 d, 3 w) | slot(8) | expiresAt(4, Unix seconds, 0 none) |
  fileId(16) | maskNonce(16) | keySlotLen(2) | keySlot | body`. The 51
  bytes before `keySlotLen` are the key slot's AAD.
- **The file key.** `sealVaultFile` makes a fresh 32-byte file key, file id
  and mask nonce for every file, so two seals of one image share nothing.
  The body (`bodyKind` 1) is one `sealMedia` blob under the file key: its
  size is padded already, and its AAD stays `MEDIA_AAD`. It is bound to the
  header through its key, which only the key slot gives and which no other
  file uses; a body moved into another header opens nothing.
- **The key slot** (`slotKind` 1, the vault slot) is
  `sealBytes(wrapKey, slotKey, aad)`, 60 bytes, `wrapKey = HKDF-SHA256(
  historyKey, salt 32 zero bytes, info "phoenician/vault/1" | fileId)`.
  A new file has `slotKind` 4, the same slot with HKDF-SHA-384 ("PHV1 at
  SHA-384" below).
  For a non-expiring file (`cls` 0, `slot` and `expiresAt` 0) `slotKey` is
  the file key. For an expiring one it is `maskKey(ring, cls, slot,
  maskNonce, fileKey)`, the file key XOR `ringMask(...)` (§25), so the file
  stops opening when that ring key is deleted, on a locked device too.
  `maskKey` is its own inverse and `null` without the ring key, and
  `sealVaultFile` throws `EXPIRED` then.
- **Open order** (`openVaultFile`): parse (`CORRUPT`; `slotKind` or `bodyKind`
  0 is `CORRUPT`, any other unknown kind `NEWER_VERSION`; a non-expiring
  header with a slot or an expiry is `CORRUPT`; the key slot must be exactly
  60 bytes) → size (`TOO_LARGE` over `VAULT_FILE_MAX_BYTES` = 53 + 60 +
  `MEDIA_SEALED_MAX_BYTES`, before any key work) → `EXPIRED` when `expiresAt
  != 0` and `floor(now / 1000) > expiresAt` → unwrap the key slot
  (`WRONG_VAULT`: the history key is not the one that sealed it) → unmask
  (`EXPIRED` when the ring key is gone) → `openMedia` and `readImageHeader`
  (`CORRUPT`). The header expiry is a refusal by the opener; the ring key's
  deletion is what makes it stick. A chunked body (`bodyKind` 2) has its own
  limit and steps, below.
- **Other kinds.** `slotKind` 2 and 3 are key slots sealed to another
  device's identity as a `PHS1` record (§23), for non-expiring files only
  ("The recipient slot" below); `bodyKind` 2 is a chunked body for large images
  and documents ("The chunked body" below); `slotKind` 4 and `bodyKind` 3
  are the vault slot and the chunked body under SHA-384 ("PHV1 at SHA-384"
  below). A kind this version does not
  know is refused as `NEWER_VERSION`, so an older app says the file is
  newer, not broken; that is what a core from before each kind was built
  says of it.
- **Limits.** The deadline does not stop: a photograph of the screen; a
  modified app, a rooted device or a debugger; a copy of the device or data
  directory taken before the deadline (on Linux always, the ring is a plain
  file); the sender's own original; an older app on the other side.

### The recipient slot

`slotKind` 2 (`VAULT_SLOT_KIND.recipient`) seals a file for another
device. The key slot is a whole `PHS1` record (§23) of kind `fileKey`,
scope `purpose`, the card's label and pattern and `notAfter` 0, so it is
longer than the vault slot (at most the fixed seal header, the largest
label and pattern a card can hold, the EC point, the KEM key id and
ciphertext and the sealed key); `VAULT_DEVICE_FILE_MAX_BYTES` caps such a
file, `VAULT_FILE_MAX_BYTES` stays the profile file's. The header's `cls`
must be 0 and its slot and expiry 0: a file for a device is non-expiring
by rule, and a recipient file whose header says expiring is `CORRUPT`.
The `PHS1` record binds its own header, not the vault header, so the body
is sealed under `HKDF-SHA256(fileKey, zero salt, "phoenician/vault/recipient/1"
| the 51-byte vault header)` (HKDF-SHA-384 under `slotKind` 3, "PHV1 at
SHA-384" below) instead of the file key itself: a changed
header byte gives another body key and the body does not open.
`sealVaultFileFor({ card, mime, bytes })` (a card text or a parsed card);
`openVaultFileWith({ identity, file, argv, now })` → `{ mime, bytes, label
}`, refusing with the seal's own `WRONG_RECIPIENT`, `SCOPE_MISMATCH` and
`EXPIRED` codes, `WRONG_RECIPIENT` for a profile file too, and `CORRUPT`
otherwise; `openVaultFile` refuses a recipient file with `WRONG_VAULT`;
`readVaultHeader` adds the `label` and `purpose` for `slotKind` 2.

**Seal v2 in the recipient slot.** A new device file has `slotKind` 3
(`VAULT_SLOT_KIND.recipientV2`) and a seal v2 record (§23 "Seal v2") in its
key slot; `slotKind` 2 now means a key slot holding a seal v1 record, which
opens with a version-1 identity, with no end date, and is never written again.
The kind changed, rather than the seal's version byte alone, because a v1 core
maps every seal error but the recipient, scope and expiry ones to `CORRUPT`:
on slot kind 2 an older app would call a v2 file broken, on kind 3 it says
`NEWER_VERSION`. The seal version must match the kind (2 → v1, 3 → v2), or the
file is `CORRUPT` in `readVaultHeader` and the openers; the kind is in the
51-byte header that keys the body as well. The slot's size cap is per kind; a
v2 slot is 512 bytes longer (the P-384 point and the ML-KEM-1024 ciphertext),
and `VAULT_DEVICE_FILE_MAX_BYTES` grows by as much. A caller that tested
`slotKind === VAULT_SLOT_KIND.recipient` must accept `recipientV2` too.

**Its limits.** On the other device nothing deletes the key: there is no ring,
no deadline and no duress PIN there, and the file opens for as long as that
identity exists and the command matches. The sealing app says so before it
adds a device and before it seals for one.

### The chunked body

`bodyKind` 2 (`VAULT_BODY_KIND.chunked`) holds a file too large for one
`sealMedia` blob, and can be sealed and opened a chunk at a time. The
construction is the one age and Tink's AES-GCM-HKDF streaming use, with
AES-256-GCM because WebCrypto has it everywhere core runs.

- **Non-expiring only.** A header with `bodyKind` 2 and a `cls` other than
  0 is `CORRUPT`, under either slot kind, in every function that parses a
  header. Nothing masks a chunked file's key with a ring key, so an
  expiring one could not be made to stop opening.
- **Types.** `VAULT_MIME_TYPES`: `image/jpeg`, `image/png`,
  `application/pdf`. The sealer refuses any other type and the opener
  refuses a chunk 0 that names one (`CORRUPT`). The type is a label: core
  does not read the data, and the pixel limits of `readImageHeader` do
  not apply to a chunked image. What may be shown, and how, is the
  viewer's rule.
- **Plaintext stream**, big-endian: `mimeLen(1) | mime (ASCII) | size(8) |
  data | zero padding`. `size` is the length of `data`. The stream's whole
  length is the padded length of its unpadded length `1 + mimeLen + 8 +
  size`, by the padding rule of §15 without its random tail
  (`bucketLength` in `js/lib/envelope.js`: Padmé with a 32-byte floor on
  the step and on the length), carried on for lengths of 2^32 and over.
  `bucketLength` works below 2^32 only, so `vault.js` has its own copy of
  the rule; a test holds the two equal over that range.
  The padding is at most about 12% and is deterministic, so two files in
  one bucket give bodies of one length. The rule is idempotent (a padded
  length pads to itself).
- **Chunks.** The stream is cut into chunks of `VAULT_CHUNK_BYTES` =
  65,536 bytes; the last chunk holds the rest, 1 to 65,536 bytes. There is
  always at least one chunk, and never an empty one. Each chunk is sealed
  alone: `AES-256-GCM(bodyKey, nonce, chunk)` with no associated data,
  written as `ciphertext | tag(16)` with no nonce on disk. So a sealed
  chunk is 65,552 bytes and the last one that or shorter. At most
  `VAULT_CHUNKS_MAX` = 2^24 chunks (1 TiB of stream).
- **Nonce**, 12 bytes: `7 zero bytes | chunk index(4) | final(1)`, `final`
  1 for the last chunk and 0 for every other.
- **Body key.** `HKDF-SHA256(fileKey, salt 32 zero bytes, info
  "phoenician/vault/chunked/1" | fileId(16) | chunkBytes(4))`, 32 bytes,
  `chunkBytes` = 65,536. `bodyKind` 3 is the same body with HKDF-SHA-384
  and a 48-byte zero salt ("PHV1 at SHA-384" below).
- **What the body length fixes.** The body is everything after the key
  slot. From its length `B` alone: `chunks = ceil(B / 65,552)`, the last
  sealed chunk is `B - (chunks - 1) * 65,552` bytes and must be over 16,
  and the stream is `B - 16 * chunks` bytes and must be a padded length.
  `B` and the stream length determine each other. No caller says how many
  chunks there are or which is last: `createChunkSealer` works both out
  from `size`, `createChunkOpener` from `bodyBytes`, and a chunk whose
  length is not the one its index must have is refused before it is
  opened.
- **What is refused, and by what.** Every refusal is `CORRUPT` and gives
  no bytes of that chunk.
  - A body cut at a chunk boundary: the new last chunk was sealed with
    `final` 0 and is opened with `final` 1. Cut anywhere else, the length
    is one no body has or the last chunk fails.
  - Chunks swapped, repeated or dropped: the index is in the nonce.
  - A chunk of another file: another file key gives another body key; one
    file key under two file ids gives two body keys.
  - A body of another length than its file's: chunk 0 names `size`, and
    the opener refuses chunk 0 unless the padded length of `1 + mimeLen +
    8 + size` is the stream length the body length gave. A body sealed
    with a smaller `size` in the same bucket, or with padding that is not
    zero, can only come from a holder of the file key; the whole-file
    open refuses it all the same.
  - A changed byte: the tag.
- **What the body key binds, and why.** The file key, the file id and the
  chunk size, and nothing of the header beyond the file id: not the slot
  kind, the mask nonce or the key slot. The media body of a recipient file
  binds the whole 51-byte header (above), so moving such a file under
  another slot means sealing its body again. That is fine at 256 KB and
  wrong for a document: with this binding one body sits under a vault slot
  on one device and under a recipient slot on the way to another, and
  arriving is one key-slot write (`openChunkedHeaderWith`, then
  `chunkedVaultHeader`). The chunk size is bound so that a later format
  with another chunk size cannot be read as this one. What follows from
  binding less:
  - Under a vault slot the header is the key slot's associated data, so
    no header byte can change. Under a recipient slot the `PHS1` record
    binds only itself: a changed file id gives another body key and
    nothing opens; a changed `bodyKind`, slot kind, class, slot or expiry
    is refused at parse or opens nothing; **the 16 mask-nonce bytes are
    not authenticated** there and mean nothing for a non-expiring file.
  - Anyone who holds the file key can write a new header for the body.
    That is the purpose, and such a holder can read the file anyway.
  - **A file key seals one body, once.** Nonces are counters, so two
    different bodies under one file key and one file id would repeat
    nonces. `createChunkSealer` takes the key and id from its caller and
    cannot check this. A caller takes both from `newChunkedFile()` → `{
    fileKey, fileId }` (fresh random bytes) for every body it seals, never
    from anywhere else, and re-wraps (never re-seals) an existing body.
  - **A recipient header's file id is the sender's choice.** A store that
    takes in a file sealed for it must not use that id as its own without
    checking it against the ids it already holds.
- **One chunk at a time, chunk 0 first.** A reader can seek: `open(index,
  chunk)` opens any chunk from the body length and its index. An opener
  refuses every other chunk (`RangeError`, a caller's mistake and not a
  damaged file) until chunk 0 has opened in it. Chunk 0 is what ties the
  body length to the sealed size; without it a body cut at a chunk
  boundary would still give its middle chunks to a seeking reader, and
  only the new last chunk would fail. `open` gives the chunk's stream
  bytes as they are: chunk 0 starts with the type and size, and the last
  chunks hold the padding. `head()` → `{ mime, size, dataAt }`: the data
  is the `size` stream bytes from offset `dataAt` (`1 + mimeLen + 8`),
  and everything from `dataAt + size` on is padding. A reader of single
  chunks does not learn that the padding is zero, nor that the chunks it
  has not opened are intact; the whole-file open checks both.
- **In memory.** `openVaultFile` and `openVaultFileWith` open a whole
  chunked file of at most `VAULT_CHUNKED_MEMORY_MAX_BYTES` = 67,108,864
  bytes (64 MiB) and refuse a longer one as `TOO_LARGE` after the parse
  and before any key work, then the body length (`CORRUPT`), then the key
  slot as for a media body. They return `cls` `null` and `expiresAt` 0.
  The media limits (`VAULT_FILE_MAX_BYTES`, `VAULT_DEVICE_FILE_MAX_BYTES`)
  stay for `bodyKind` 1. A longer file is read with the header functions
  and `createChunkOpener`.
- **API.** `chunkedBodyBytes({ mime, size })` → the body length a file of that
  type and size seals to, the head included. `createChunkSealer({ fileKey,
  fileId, mime, size })` → `{ next(bytes), end() }`, both promises of sealed
  bytes to append: `next` takes data in pieces of any length and gives the
  whole chunks they complete (possibly none), `end` gives the rest with the
  padding and refuses unless exactly `size` bytes were given. `end` returns
  the padding in one piece, up to about 3% of a 1 GiB file.
  `createChunkOpener({ fileKey, fileId, bodyBytes })` → `{ open(index, chunk)`
  → promise of stream bytes, `head()` → `{ mime, size, dataAt }` once chunk 0
  has opened `}`. `chunkedVaultHeader({ historyKey, fileId, fileKey })` and
  `chunkedDeviceHeader({ card, fileId, fileKey })` → promise of the header
  bytes (the 53 bytes and the key slot) that go before a body.
  `openChunkedHeader({ historyKey, header })` → `{ fileId, fileKey }` and
  `openChunkedHeaderWith({ identity, header, argv, now })` → `{ fileId,
  fileKey, label }` take exactly those bytes, `53 + keySlotLen` of them,
  refuse a media header or one with anything after it (`CORRUPT`), and
  otherwise refuse as the whole-file opens do. There is no trailer form (a
  body whose length is not known when sealing starts).
- **Open review.** A cryptographer has not reviewed this body. The questions:
  the binding above against the two other readings (the label and the 51-byte
  header as the recipient media body does, or the header and the key slot
  too); AES-GCM with counter nonces under one key per file at up to 2^24
  chunks (our own figure, from the CFRG AEAD-limits draft, is an advantage
  near 2^-57 at 1 TiB; NIST SP 800-38D's own limits and the STREAM proof were
  not checked); the zero-salt HKDF; the deterministic padding; the
  unauthenticated mask nonce of a recipient chunked header; and the
  unauthenticated `bodyKind` byte of a recipient chunked header, which picks
  the chunk key's hash ("PHV1 at SHA-384" below). Flipping it between 2 and 3
  only makes every chunk fail (`CORRUPT`): the two hashes give different keys
  and the key slot does not bind the byte, but no reading of it opens a chunk
  under a key it was not sealed with.

### PHV1 at SHA-384

Every HKDF of a new PHV1 file is HKDF-SHA-384: the vault slot's `wrapKey`, the
recipient media body key, the chunked body key and the deadline-key mask of an
expiring file (`deadlineMaskKey`, §36), as in the v6 handshake. The labels,
the 32-byte outputs, the layout and every other step stay as above.

- **Salt.** 48 zero bytes, SHA-384's length, as the 32 zero bytes were
  SHA-256's. HMAC pads its key with zeros to the 128-byte block, so this
  is the same output as no salt (RFC 5869's default of HashLen zeros); the
  test holds the two equal. The salt is written out so that a reader of
  the code does not have to know that.
- **The marker is the kind byte.** A new profile file has `slotKind` 4
  (`VAULT_SLOT_KIND.vaultV2`); a new device file has `slotKind` 3, whose
  body key is now SHA-384; a new chunked body has `bodyKind` 3
  (`VAULT_BODY_KIND.chunkedV2`). `wrapKey` and the recipient body key
  follow the slot kind (1 and 2 SHA-256, 3 and 4 SHA-384), the chunk key
  follows the body kind (2 SHA-256, 3 SHA-384). The kinds change rather
  than the magic because a reader from before this section refuses an
  unknown magic as `CORRUPT` and an unknown kind as `NEWER_VERSION` (the
  rule of "The recipient slot" above), so an older app says a new file is
  newer, not broken.
- **What still opens.** Version 0.9.0 of the app writes `slotKind` 1 and 2
  with `bodyKind` 1 and 2, all SHA-256. Those open as before, with the same
  codes; `test/fixtures/phv1-sha256.json` holds a non-expiring and an expiring
  profile file, a chunked profile header and a seal v1 chunked device header
  with their body, made by that version. `slotKind` 3 under SHA-256 was never
  released and has no reader: such a file is `CORRUPT`. No sealer writes
  `slotKind` 1 or 2 again, and none seals a body of kind 2.
- **How long the SHA-256 reader stays.** It has no end date. Unlike a seal v1
  record, a profile file is kept at rest, and a non-expiring one has no end.
  Re-wrapping a chunked body's key slot under a new header retires only the
  readers of slot kinds 1 and 2; the body stays kind 2, so retiring the
  body-kind-2 reader needs every chunked body sealed again, and a media file
  under slot kind 1 a re-seal too. No such migration exists. One must not run
  as part of an unlock.
- **Combinations.** A SHA-256 slot kind with `bodyKind` 3 is `CORRUPT` in
  every function that parses a header: no core writes it. A SHA-384 slot kind
  with `bodyKind` 2 is an old chunked body moved under a new slot without
  sealing it again, as "The chunked body" allows, and only when the caller
  asks for it: `chunkedVaultHeader` and `chunkedDeviceHeader` require
  `bodyKind` (`RangeError` when it is missing or not a chunked kind), and
  `openChunkedHeader` and `openChunkedHeaderWith` return the header's
  `bodyKind` so a caller passes it on. There is no default: a default of 3
  would mark a re-wrapped kind 2 body as kind 3, a file that never opens.
- **Bodies kept without a header.** `createChunkSealer` seals `bodyKind` 3
  only. `createChunkOpener` requires `bodyKind` (`RangeError` when it is
  missing): a caller that stores bodies apart from their header (the engine's
  container entries, `{ k, id, n }`) stores the kind with each body and reads
  an entry without one as kind 2, which 0.9.0 wrote. A default of 3 would open
  such a body under the wrong key and answer `CORRUPT` for a healthy file.
- **The deadline-key mask uses it too.** `deadlineMaskKey`, and `remaskKey`
  through it, derive the mask with HKDF-SHA-384 and the 48-byte zero salt; it
  masks an expiring image's key in a profile file's key slot and in kept
  history. No release wrote it under SHA-256, so it has no SHA-256 reader, and
  nothing records which hash masked a key. A mask costs one `importKey` and
  one `deriveBits`, as before.
- **What stays SHA-256.** `maskKey` (the ring mask, §25, `ring.js`'s
  `ringMask`: its own label `phoenician/ring/1` over a ring key): the 0.9.0
  apps wrote expiring files and history under it, and it carries no kind byte.
  `sealedRing.js`'s cell keys (§36) are HKDF-SHA-256 over deadline keys and
  are not a PHV1 HKDF. A media body under a profile slot has no HKDF
  (`sealMedia` under the file key).
- **The same work for both hashes.** The hash is chosen from the file's kind
  byte, never from the unlock's outcome, and either hash is one HKDF call:
  opening or refusing a 0.9.0 file and a new one makes the same WebCrypto
  calls (a test counts `importKey`, `deriveBits` and `decrypt` and holds the
  numbers: to open a plain file 1, 3 and 2, an expiring one under the ring 2,
  4 and 2, a chunked one 2, 4 and 2; to refuse any of them with the wrong
  profile key 1, 2 and 1, old and new alike). This added no write and no call
  to an unlock.
- **Vectors.** `test/fixtures/phv1-sha384.json` was built by hand with
  node:crypto (HKDF-SHA-384 with the 48-byte zero salt, AES-256-GCM; the
  media bodies by `sealMedia` and the device key slot by `sealSecret`), not
  by `vault.js`: a profile media file, a chunked header and body, a
  device file with its file key, and a deadline-key mask with an expiring
  profile file under it. `test/lib/vault-sha384.test.mjs` opens them with
  `vault.js`, re-derives them with node:crypto, and opens new files with a
  node:crypto reference opener.

## 31. Argon2id and the `kdf` Field of the Security Record (`js/lib/kdf.js`)

New security records stretch the unlock credential with Argon2id. The first
records used PBKDF2-SHA256 with 100,000 iterations, twice: once with `salt` for
the stored hash and once with `vaultSalt` for the vault key. Both forms open.

- **The field.** `security.kdf = { alg: 'argon2id', v: 19, m, t, p }`, `m`
  in KiB. The default is 64 MiB, 3 passes, 1 lane (`DEFAULT_KDF`, RFC 9106's
  second recommended option with one lane). Each record stores its own
  parameters, so changing the default is one constant and existing records
  keep opening with theirs. `checkedKdf` refuses any other `alg` or `v` and
  parameters outside `KDF_LIMITS` (1 GiB, 16 passes, 16 lanes) with
  `KDF_UNSUPPORTED` before anything is allocated; an unreadable record is an
  error, not a wrong credential. The field is per record and written whole:
  both hashes are always in one form.
- **A record without `kdf` is the PBKDF2 form** and is read as it always was:
  the same hash, the same vault key, two PBKDF2 derivations. Unlocking never
  adds the field.
- **The `kdf` form.** `secret = Argon2id(PBKDF2(credential, salt), salt)`,
  32 bytes; the stored hash is `HKDF-SHA256(secret, zero salt,
  "phoenician/kdf/verifier")` and the vault key is `HKDF-SHA256(secret,
  vaultSalt, "phoenician/kdf/vault-key")` as a non-extractable AES-256-GCM
  key. One Argon2id call per credential gives both.
- **Why PBKDF2 stays underneath.** A change of the normal credential alone
  keeps the duress one, and core holds only its stored hash. Because the
  Argon2id input is the hash of the PBKDF2 form, `upgradeStoredHash` takes that
  stored hash to exactly the value the duress credential derives in the `kdf`
  form, without the credential, in the same write as the new normal hash. Every
  `kdf` record is built this way. The cost is one PBKDF2 (tens of milliseconds)
  per Argon2id call.
- **When a record moves to the `kdf` form.** At create, at a change that
  sets both credentials (new `salt`), and at a change that sets a new
  normal credential and keeps the duress one (same `salt`). A normal-only
  change of a `kdf` record keeps its `salt`, `duressHash` and parameters,
  since the kept hash cannot be re-derived under other parameters; a
  change of both credentials writes the current default.
- **A kept normal credential keeps the PBKDF2 form.** A change with the
  duress field left alone and the normal credential the same as before
  (`changeCredentials` passes the current one when no new one is given)
  leaves a record in the PBKDF2 form: same `salt`, same hashes, a new
  `vaultSalt`, no `kdf`. Upgrading it would make the old stored `normalHash`
  the Argon2id input of the new vault key: anyone holding a copy of the record
  from before the change could derive the new key with one Argon2id call and no
  credential. The PBKDF2 layer is safe only for an input no copy of the record
  ever held.
- **Equal work.** The number of derivations may depend on the profiles on disk
  and must never depend on the outcome:
  - `decideUnlock` derives the credential and the vault key before it looks at
    the outcome.
  - `scanProfiles` derives one credential per profile. While any profile is in
    the PBKDF2 form it then makes exactly one PBKDF2 vault derivation, the
    winner's if the winner is in that form and a discarded one otherwise. A
    `kdf` winner's vault key comes from the secret the scan already holds.
  - A profile whose `kdf` this version cannot read gets one PBKDF2
    derivation and never matches, so one unreadable record does not stop
    the others from opening. Opened by itself (`decideUnlock`,
    `changeCredentials`, `deleteProfile`) it is `KDF_UNSUPPORTED`.
  - `stretchSecret` is the one expensive call. `createSecurityConfig`,
    `rotateSecurityConfig`, `decideUnlock`, `deriveUnlockVaultKey` and
    `scanProfiles` take it as `stretch`, so the tests can count the calls. The
    50 ms timing floor of §13 is no replacement for these counts.
- **`hashPin(pin, salt, kdf)`** returns the stored hash for a record's
  form. A caller that leaves out `kdf` gets the hash of the PBKDF2 form, which
  matches no `kdf` record: an app passes `security.kdf` wherever it passes
  `security.salt`.
- **The implementation** is hash-wasm's Argon2id (`js/lib/vendor/argon2id.js`,
  MIT), an ES module with the WebAssembly embedded, used only through
  `kdf.js`. It is bundled from the package's ES build, not copied from its
  UMD file: a program's bundler may wrap a UMD file as CommonJS, and the global
  it would set then never appears. It needs WebAssembly: a page of a browser
  extension needs `'wasm-unsafe-eval'` in its content security policy for it.
  WebAssembly is compiled only on the first Argon2id call, so records in the
  PBKDF2 form open without it. No test bundles `kdf.js`. Node's `crypto.argon2`
  is not used, because Node 22 doesn't have it.
  hash-wasm takes no associated data, so RFC 9106's own test vector
  (§5.3, which has some) cannot run against it; `test/lib/kdf.test.mjs`
  checks the Argon2 reference implementation's version-19 Argon2id vectors
  instead.
- **`setKdfForNewRecords`** changes what new records store, for a platform
  that cannot afford the default. It refuses anything under `KDF_FLOOR`,
  19 MiB and 2 passes (OWASP's minimum), with `KDF_BELOW_FLOOR`. Smaller
  parameters are possible only through the explicit `kdf` option of
  `createSecurityConfig`, `rotateSecurityConfig`, `createProfile`,
  `changeCredentials` and `changePins`, which exists for test suites: one call
  at the floor takes over a hundred milliseconds and a suite makes hundreds, so
  core's tests pass small parameters through `test/helpers/fast-kdf.mjs` and
  `fast-profiles.mjs`. An app passes no `kdf` option. Reading accepts any
  parameters within `KDF_LIMITS`, since a record must open with what it stores.
- **Limits.** Stretching multiplies an offline search of a short PIN by a
  constant; it does not make a 4- or 6-digit PIN strong on its own. The `kdf`
  field shows that a record was created or changed on a version with Argon2id.
  An older app reads a `kdf` record as a wrong credential. The default was
  chosen without a measurement on slow phones, so an app has to measure it on
  its own devices.

## 32. The Fixed-Size Container (`js/lib/container.js`)

A container keeps a profile's files that don't expire in one file, of a size
chosen at creation. Core holds the format as pure functions over bytes. The
engine does every read and write, so each rule below that is about the disk is a
rule for the engine, stated here because the format depends on it.

### Layout

- **Sizes.** `CONTAINER_SIZES` = 1, 4 and 16 GiB. The file is written in
  full at creation, with random bytes, never sparse, and its size never
  changes.
- **Positions and blocks.** The file is `B / 65,536` positions of
  `CONTAINER_BLOCK_BYTES` (65,536). `CONTAINER_SPARE_BLOCKS` (256, `K`
  below) of them hold no block at any moment, so the container has `N =
  B / 65,536 - 256` blocks, numbered `0 .. N-1` (16,128 for 1 GiB). A
  block's number is its index; where it lies is its position. The two
  differ by the shift below.
- **A block** is `salt(16) | ciphertext(65,504) | tag(16)`. The key is
  `HKDF-SHA256(root, 32 zero bytes, "phoenician/container/block/1" |
  salt | index as 8 bytes big-endian)` and the cipher AES-256-GCM with a
  nonce of 12 zero bytes and no associated data. Every seal draws a new
  salt, so a key seals one block once and the fixed nonce is never used
  twice under one key (two seals of one index under one root collide only
  when a 16-byte random salt repeats). The index is bound through the key:
  a block opens under its own root and its own index and under nothing
  else, whatever position it is read from. The eight index bytes are
  `container(4) | block(4)`: a container number, then the block's number
  in that container. Version 1 has one container, number 0, and a block
  number is at most `0xFFFFFFFE`, so the upper four bytes are zero in
  every block sealed so far (see "The reserve" below). `sealBlock` pads a shorter
  payload with zero bytes to `CONTAINER_PAYLOAD_BYTES` (65,504);
  `openBlock` returns all 65,504 or `null`.
- **Which helpers.** `sealBytes`/`openBytes` put a 12-byte random nonce
  before the ciphertext, which leaves 65,508 bytes for the payload and no
  room for the block's salt. The block therefore uses `crypto.js`'s
  `deriveSealKey` (HKDF to a non-extractable AES-GCM key) and Web Crypto's
  AES-GCM directly. `createSealIdentity` makes the record's identity.
- **The record** is `{ v: 1, bytes, blocks, rewrite, root, head,
  identity }`: the container's size, `N`, the number of blocks an unlock
  rewrites (version 1 writes `N` and refuses any other value as
  `NEWER_VERSION`), the 32-byte root key, the index of the first index
  page (`null` while the index has never been saved) and the device's seal
  identity, plus `priorIdentity` after an upgrade (§23).
  `sealContainerRecord` gives JSON padded with spaces to
  exactly `CONTAINER_RECORD_BYTES` (1,024) whatever the record holds.
  `blocks` is not stored: it follows from `bytes`, and a stored `blocks`
  is ignored. Despite its name it does not encrypt: the engine seals the
  text under the slot's vault key as the slot field `container`, in the
  one unconditional unlock write. `newContainerRecord` is what both unlock
  branches call; the duress branch keeps its result (a fresh root, no
  index, a fresh identity) and the normal branch discards it.
- **The index** is one JSON document `{ v: 1, files,
  quarantine, transfers }`; a reader keeps top-level fields it does not
  know. It is cut into pages, each one block's payload: `next(4) |
  used(4) | bytes`, big-endian, at most 65,496 bytes of the document per
  page, zero after `used`. `next` is the index of the block holding the
  following page, `0xFFFFFFFF` on the last. Every page but the last is
  full. At most 1,024 pages (about 67 MB of JSON).
  `encodeIndex(index, at)` takes the block indices the pages will be
  written to (`at[i]` for page `i`; without `at` the pages are numbered
  `0, 1, 2, ...`, which tells the caller how many blocks to pick).
  `decodeIndex(payloads, at)` takes the opened pages in chain order and
  the block indices they were read from. While the last page given names a
  following one it throws `ContainerError` `INDEX_MORE` whose `next` is
  the block to read; that is how the engine follows the chain without
  parsing a page itself. With `at`, a page read from a block the page
  before it did not name is `BAD_INDEX`; without it the order is the
  caller's word, and a page dropped from the middle can still parse (the
  cut may fall inside a string). A page that did not open, a wrong length, a
  `used` of 0 or over the limit, a byte other than zero after `used`, a
  page after the last, a short page before the last, a `next` seen twice
  (a loop) and a document that is not the shape above are `BAD_INDEX`.
- **Saving the index:** the new pages go to free blocks, then the
  slot is saved with the new `head`, then the old pages are free. A block
  is free when neither the index's files nor its own chain name it.
- **The cursor** is 16 public bytes in its own file, `direction(1: 0 up,
  1 down) | next(8, big-endian) | zero(7)`. It names the pass in progress
  and how many of its steps are on stable storage. `next` is always a
  multiple of `CONTAINER_CURSOR_EVERY`; `encodeCursor` and
  `decodeCursor` refuse any other value as `BAD_CURSOR`. A container
  that has never been unlocked has the cursor `{ up, 0 }`.

### The rewrite at every unlock

Every unlock rewrites every block, on both branches, through one code
path. `rewriteBlock(root, index, block)` always does the same work: one
open attempt, 65,504 and 32 fresh random bytes, one seal of 65,504 bytes.
If the block opened, the result is its payload under a new salt. If it did
not (a "foreign" block: random bytes, a block of another root, a block of
another index), the result is the random bytes sealed under the 32 random bytes
as root, so it opens under no key that is kept. The normal branch gets its files
back under new salts. The duress branch holds only the fresh root of its fresh
record, so the blocks don't open and random bytes take their place.

### The shift and the crash scheme

At rest the container is in one of two states. **Low:** block `i` is at
position `i` and the spares are positions `N .. N+K-1`. **High:** block
`i` is at position `i + K` and the spares are positions `0 .. K-1`. A new
container is low. A pass moves every block by `K` positions towards the
spares, upward on one unlock and downward on the next, so the public
state is one bit and a step count, not a count of unlocks.

- **An upward pass** takes low to high. Step `s` (`0 .. N-1`) handles
  index `i = N-1-s`: read position `i`, rewrite, write position `i + K`.
- **A downward pass** takes high to low. Step `s` handles index `i = s`:
  read position `i + K`, rewrite, write position `i`.
- **Where everything is.** With `next = c` steps on stable storage,
  `blockPositions(blocks, cursor, index)` is `[written]` for a step below
  `c` and `[read]` otherwise: always one position, in an array.
  `sparePositions(blocks, cursor)` is the `K`
  positions that hold no block then: `N-c .. N-c+K-1` going up, `c ..
  c+K-1` going down. They are exactly the positions the next `K` steps
  write.
- **The rule.** The cursor is made durable every `CONTAINER_CURSOR_EVERY`
  steps (256) and that interval is never longer than the number of spares.
  So every write of an interval lands on a position that holds no block,
  and no position an interval reads is written before the cursor has
  moved past the interval.
- **Unsynced writes may land, tear or vanish.** At a stop, each write
  since the last sync is on disk, torn, or lost, in any combination; the
  scheme assumes nothing else about them. The tests model this as a
  write-back cache with a seeded choice per pending write.
- **The order the engine keeps, per interval.** (1) For each of its up
  to 256 steps: read the block at `blockPositions(blocks, cursor, index)`,
  call `rewriteBlock`, write the result at the written position
  (`blockPositions(blocks, { direction, next: blocks }, index)`). (2)
  `fdatasync` the container. (3) Write the cursor `{ direction, next:
  steps done }` to a temporary file, `fsync` it, rename it over the
  cursor file, `fsync` the directory. Only then the next interval. After
  the last interval the cursor written in step 3 is `{ the other
  direction, 0 }`. The writes of one interval need no order among
  themselves and no sync between them.
- **The closing writes.** After that last cursor is durable, both
  branches write 65,536 random bytes to each of `sparePositions(blocks,
  the new cursor)`, the positions the last interval read, and `fdatasync`.
  Without them those 256 positions would keep the previous copies of 256
  blocks. A stop before or during them needs no repair: the next pass writes
  those positions first.
- **After a stop** an unlock runs the pass from the cursor, by the same
  order. The interval that was in progress is done again from the
  positions it reads, which nothing has written; what its first attempt
  left in the spares is overwritten. Nothing depends on what any block
  holds: both branches must read and write the same positions in the same
  order. A second or third stop is no different from the first.
- **A further full pass after a stop.** When the cursor at open
  shows a pass in progress (`next` is not 0), both branches finish that
  pass and then run one more full pass, so that one whole pass has run
  since the stop. The condition is the public cursor, read before the branch.
  Only the unlock after a stop takes longer.
- **A block sealed during the session** is written at its one position.
  The next pass reads that position only, so an older copy elsewhere is
  never taken for it.
- **Cost.** Per pass, `N / 256` data syncs and as many cursor
  replacements (the last one is the flip), plus one data sync for the
  closing writes: 64 and 63 for 1 GiB, so about 64 of each per GiB, beside
  the container's size read and written.

### The reserve: what a later format may rely on

An older build can be run against a newer data directory, and no later change
reaches a build that has already shipped. So these rules say what a later format
may rely on. Version 1 has one container per profile.

**Not all of this is built.** The container number in the block key is. The
public format number, the refusal that goes with it and the removal of the
reserved names were not in the engine when this was written. Until they are, a
build that meets a container it doesn't know is not stopped by these rules, and
no format may count on it. Rules about the disk and the slot are rules for the
engine, as above.

- **The container number is in the block key.** The eight index bytes of
  the key are `container(4) | block(4)`, big-endian. Version 1 seals and
  opens container 0 only, so a later container needs no new label and container
  0 is never sealed again for it. One record, one root and one seal identity
  serve every container of a profile; a block moved from one container to
  another does not open. `sealBlock` and `openBlock` take a block number
  and have no container parameter yet.
- **File names.** `<slotId>` and `<slotId>.cursor` are container 0.
  `<slotId>.<k>` and `<slotId>.<k>.cursor`, `k` a decimal number from 1 to
  15 with no leading zero, are reserved for container `k`: the format's
  ceiling is 16 containers. A build removes every reserved name when it
  removes a profile's container, whether or not it can open them. That is
  all a version 1 build does with a reserved name: it does not read, open
  or rewrite one, and one that exists does not refuse an unlock ("A
  reserved name refuses nothing" below). A slot
  id is exactly 16 lowercase hexadecimal characters (`node/slots.js`
  makes it from 8 random bytes and refuses any other name), so it holds
  no dot: `<slotId>.<k>` can never be another profile's container 0, and
  a name belongs to the profile whose 16 characters it starts with. The
  reserved names depend on that; a change to the form of slot ids has to
  keep the dot out of them.
- **The public format number** is a plain number, `format`, beside `type` in the
  slot's `container` field, outside the sealed text. Version 1 is 1, and a field
  without `format` is format 1. The slot's own plain `v` is the same kind of
  number for the whole profile. A build that meets a `format`, a `type` or a `v`
  it does not know must refuse the unlock and write nothing: no slot field, no
  block, no cursor. Without this, a normal unlock by an older build would take a
  record it cannot read for a missing one, write a fresh record over it and
  rewrite every block under the fresh root.
- **A reserved name refuses nothing.** A name in the container directory is
  not part of the slot: whoever can write the data directory could add
  an empty file called `<slotId>.1`. If that refused the unlock, one empty file
  would stop every credential of the profile, and a wipe with it. So the names
  are reserved (no build uses them for anything but container `k`) and removed
  with the profile, and nothing more. What is given up: a build that predates a
  second container ignores that container's file, and would leave it unrewritten
  at every unlock. The public number is therefore the only thing that keeps an
  older build away from a profile with a second container, and a format that
  adds a container must raise it; a build must never make a reserved file under
  a `format` an older build accepts.
- **The refusal reads public data only.** It is decided from the slot's
  plain `v` and the container field's plain `type` and `format`, before the
  unlock branch and before any write, never from the sealed record or from a
  file name. The record's own `v` is therefore not what protects a later format.
  A record `openContainerRecord` refuses (`NEWER_VERSION`, `BAD_RECORD`) must be
  handled alike on both branches, as a damaged record is.
- **Any later record or index format raises the public number.** A new
  record version, a record field a version 1 reader must not ignore, a
  new index version, a new list in the index, a new meaning for an
  existing field, a second container: each raises it, so that a build which
  does not know it refuses before writing.
- **Block ownership never lives in a field an older reader ignores.** A
  reader keeps index fields it does not know and writes them back, but it
  counts a block as used only when `files`, `quarantine`, `transfers` or
  the index's own chain names it. Blocks named anywhere else are free to
  it and will be overwritten. So a format that names blocks from a new
  field, in the index or in the record, is a new format under the rule
  above, never an addition an older build may open.
- **Nothing else is reserved.** The block layout, the spares, the cursor
  and the index pages are per file and need no change for a second
  container: it is a second file in the same format.

### Limits

- **What a copy of the files shows.** The container's size, the direction and
  the step count are public, and a step count other than 0 says that the last
  unlock was cut short. The blocks don't show how many files there are, how big
  they are or how full the container is, if the file was written in full at
  creation. Copies taken at different times show more: files added or removed
  between two unlocks show as changed blocks, and a finished unlock changes every
  position.
- **256 positions (16 MiB) hold nothing**, and an unlock lasts as long as
  the rewrite and its syncs.
- **The host filesystem's journal and snapshots, and the drive's
  wear-levelling,** can keep older versions of a block. The scheme doesn't cover
  them (§13, "Secure Deletion").
- **Storage that tears or reorders beyond the sync points** (a drive that
  acknowledges a flush it has not done) is outside the scheme.
- **The cursor file is needed, and must be whole.** Without it, or with
  one `decodeCursor` refuses (a wrong length, an unknown direction, a
  `next` that is not a multiple of 256), nothing in core recovers the
  container. A `next` that is a multiple of 256 but not the true one is not
  detected at all. What an unlock does with a missing or refused cursor is the
  engine's decision. It must be the same on both branches and decided before any
  credential-dependent work.
- **AES-GCM under a one-time key** gives no protection if the random
  source repeats a salt for one root and index. A block's 16-byte tag is
  its only integrity; nothing binds a block to the pass it was written in,
  so an old copy of a block put back in place opens (rollback of single
  blocks, like the rollback of the whole directory).
- **The record is as safe as the slot.** A restored copy of the data
  directory restores the root key.
- **`rewrite` below `N`** has no scheme yet.

## 33. Mirror Frames (`js/core/mirror.js`)

A vault is a profile that keeps files. Two vaults of one owner compare what
they hold with `mr1` frames. The frames travel as sealed non-expiring messages
on the existing channel and are never kept in history. Core holds the frames,
the list object's bytes and its seal. When each frame is sent and what a vault
does with it is the engine's part, stated here because the format depends on
it.

### Frames

A frame is `mr1` followed by a JSON object, at most `MIRROR_FRAME_MAX_BYTES`
(= `MAX_MESSAGE_BYTES`, 4,096 bytes of UTF-8), one sealed message.
`MIRROR_KINDS` are four:

- **`hello`** `{ k, v, role }`: `v` an integer from 1 to 65,535, `role`
  `'vault'` or `'source'` (the phone). Core does not compare `v` with
  `MIRROR_VERSION` (1): the engine takes only its own version, and a vault
  that gets another ends the exchange and sends nothing. There is no
  negotiation.
- **`manifest`** `{ k, digest, list }`: `digest` the SHA-256 of the
  sender's list bytes, `list` `{ id, h, n, key }` naming the sealed list
  object that follows as a transfer of its own. The frame carries no
  entries and no count.
- **`add`** `{ k, id, h, n, mime, key, title?, o? }`: a file's id, the SHA-256
  of its sealed chunked body, that body's length, its type (one of
  `VAULT_MIME_TYPES`, §30), its file key, and a title of at most
  `MIRROR_TITLE_MAX_CHARS` (80) code points and at least one; a file without a
  title omits the field. Core only bounds the title; the engine cleans it with
  `safeLine` when stored and renders it with `safeText`. `o` is the export
  permission, see "The answer frame and the export permission" below.
- **`answer`** `{ k, id, code, kind }`: the receiver's one reply to a
  source's `add`, see the same part.

Encodings: `id` 32 lowercase hex characters (16 bytes), `h` and `digest` 64
lowercase hex characters, `key` canonical padded base64 of 32 bytes (44
characters). `n` is the byte length of what travels; an `add`'s `n` runs from
1 to `VAULT_CHUNKED_BODY_MAX_BYTES` (§30: the format's largest sealed chunked
body, not the in-memory limit, so a streamed file fits); a `list.n` is at
least the sealed length of an empty list (36) and at most
`MIRROR_LIST_MAX_BYTES`. The encoder writes the fields in a fixed order and
nothing else; the decoder returns the same shape.

Refused, with `MirrorFrameError` (`FRAME_INVALID`, `FRAME_TOO_LARGE`): any
other kind (`delete` and `ack` among them), any field a kind does not name (a
time, an expiry, a count), a wrong type, any other length, case or alphabet of
an id, hash or key, a type outside `VAULT_MIME_TYPES`, a longer title, an `o`
that is not the number 1, an `answer` code outside `MIRROR_ANSWER_CODES` or
kind outside `MIRROR_DEVICE_KINDS`, a frame over the limit (checked before
parsing). The largest `add` (80 escaped control characters, the largest safe
`n`, `o`) is well under the limit. No other frame parser (`g1`, `r1`, `ro1`,
`m1`) accepts an `mr1` frame, nor the reverse.

**No time and no expiry in any frame.** The frames go only between one
owner's devices and say what each holds; a time would tell the paired
device when each file was added or removed, which the exchange does not
need. They are sealed non-expiring because a mirror's state does not age:
a list that expired before it was read would only delay the exchange.

**No `ack` and no `delete`.** A `delete` would report the moment of each
removal live to the other device, and an `ack` would report when a frame was
processed, whether a file fitted, and keep a per-device map of what each peer
has seen. Instead each exchange sends one `manifest` each way that carries the
removed ids, so a removal applies at the next exchange and the peer learns
only that something changed between two exchanges. A frame of either kind is
an unknown kind. The `answer` below amends the `ack` half of this rule for a
source's send only; the exchange between two vaults still has no reply to any
frame.

### The answer frame and the export permission

These are for sending a file to one of the owner's own devices. Core holds the
shapes; when a frame is sent and what is done with it is the engine's rule,
stated here because the format depends on it.

**`answer`** `{ k, id, code, kind }`, exactly these keys. `id` is the id of
the `add` it answers, encoded as there. `code` is one of
`MIRROR_ANSWER_CODES`, `kind` one of `MIRROR_DEVICE_KINDS`:

| `code` | Sent when |
|---|---|
| `ok` | the `add` passed the receiver's static checks; the source then sends the body |
| `type` | the receiver takes no file of the `add`'s `mime` |
| `size` | the `add`'s `n` is over what the receiver takes on this network |
| `unsupported` | the profile has nowhere to put a file from an own device |

`kind` says what the answering device is: `vault` takes the sealed chunked
body as a stream, `messenger` takes the image on its network's image path.
It is not a `hello` role: `MIRROR_ROLES` is unchanged, and a `hello` naming
a device kind that is not a role is refused.

**A narrow `ack`.** The mirror has no `ack` because one would report when a
frame was processed and whether a file fitted. The `answer` is allowed because
every code is static: it follows from the `add`'s own fields and from what the
receiving build and profile can take, not from anything the owner did or from
how full the device is. So the frame names no text, count, free space, limit,
time, app version or device name, and there is no code for "no room" or
"busy": a receiver with no room answers `ok`, takes the body and drops it, and
says so on its own screen only. A code added later for a state that the
owner's actions change would bring back the reason there is no `ack`, so no
such code may be added.

Who may send it and when (engine rules):

- One per source `add`, sealed non-expiring, sent once, never kept in
  history.
- Only to a verified own device with no key change waiting, after that
  device's `hello` with role `source`, and only while no other arrival from
  it is open. An `add` in any other case gets no answer, which the source
  sees as a timeout, the same as from a locked, closed or older device.
- The source honours an answer only from the device it is sending to and
  only for the id of its open send. Any other is dropped with no warning,
  no event and no stored state.
- Nothing is sent when the owner later accepts or discards the file.
- A build from before this part refuses an `answer` and an `add` with `o`
  as `FRAME_INVALID`.

What the kind reveals: whoever holds a paired device learns which of the
owner's devices are vaults and which are messengers.

**`o` on an `add`.** The only value is the number 1; an `add` without the
permission omits the key, and `0`, `true`, `'1'` or any other value is
refused, so the permission has one encoding. It has §34's meaning: the copy
may leave the app on the receiving device as an ordinary file. A send to an
own device is itself an export, so a source sends only a file that has
the permission and says so with `o: 1`; a receiver records the permission
only from an `add` that carries it, and a copy never gains it any other
way. §34's limits hold here too: it decides what the stock app offers and
is not a cryptographic control. No other kind takes `o`.

**`n` keeps one meaning.** In every `add`, to either kind of device,
`n` is the length of the file's sealed chunked body (§30,
`chunkedBodyBytes({ mime, size })`), which the source seals before the
`add`. The answer does not change it and there is no second length field. A
`vault` receives that body. A `messenger` receives the image on the image
path instead and binds it to the `add` by id, type and the body length that
image would have, so it does not use `h` or `key`.

### The list object

The list bytes are `liveCount(4, BE) | removedCount(4, BE)`, then the live
entries sorted by id, each `id(16) | h(32)`, then the removed ids sorted,
each `id(16)`. Sorted is ascending by the id's bytes as unsigned values,
which is the order of the hex strings. `encodeManifestList({ live, removed
})` sorts what it is given, so `manifestDigest` (the SHA-256 of those bytes,
hex) does not depend on the order an engine holds its files in.
`decodeManifestList` refuses bytes whose length is not exactly what the
counts say, ids not in strictly ascending order (which refuses repeats), an
id in both parts, more than `MIRROR_REMOVED_MAX` (4,096) removed ids, and
bytes that could not be sealed within `MIRROR_LIST_MAX_BYTES`
(`LIST_INVALID`, `LIST_TOO_LARGE`).

`sealManifestList` seals the bytes in one piece with `crypto.js#sealBytes`
under a fresh 32-byte key, imported as an AES-256-GCM key by
`importMessageKey`, with the fixed aad
`phoenician/mirror/list/1` (private to the module: only core seals and
opens lists), and returns `{ bytes, list }`: `list.id` 16
fresh random bytes, `list.key` the key, `list.n` the sealed length,
`list.h` the SHA-256 of the sealed bytes. Two seals of one list share
nothing but the plaintext. `openManifestList({ bytes, list })` checks the
length limit, then `n`, then `h` (`LIST_MISMATCH`) before any decryption,
then opens (`LIST_UNREADABLE`) and decodes. The aad does not name
`list.id`: `h` binds the bytes to the frame that named them, and the key is
used once.

A sealed list is at most `MIRROR_LIST_MAX_BYTES` (16,777,216); a `manifest`
naming a larger one is refused, which ends the exchange. The receiver
cancels the transfer when the frame's `digest` equals its own list's,
otherwise takes the bytes into memory (never into container blocks, never
to disk, never listed as a file) and applies the list.

### What a vault does with a list (engine rules)

During an exchange: an id in the peer's removed part is recorded in its own
`removed`, and the file is removed if held; an id it holds live that is in
neither part of the peer's list is sent (an `add`, then the body); an id in
the peer's live part that it does not hold and has not removed is awaited; the
same id with another `h` is refused and nothing changes; an id in its own
`removed` is never taken, whoever names it. An `add` is taken only for an
awaited id with the same `h` and `n`. `removed` holds ids only, at most 4,096,
oldest dropped first, emptied when the last own device is unpaired. After
4,096 later removals, or after unpairing every device, an old list can bring a
removed file back; keeping ids for ever would close that and leave a permanent
record of removals. A source never sends or takes a list.

---

## 34. Export Permission Frames (`js/core/media.js`)

A received non-expiring file may leave the app as an ordinary file only when
its sender allowed that. Core holds the two frames; what an app does with them
is the engine's rule, stated here because the format depends on it.

### The frames

Two more `m1` kinds (§21), each an ordinary sealed text message:

- **`export`** `{ t: "x", id }`: the sender of the file named by `id`
  allows the receiver to export it. `encodeExport({ id })`,
  `decodeExport(text)`, `mediaFrameKind` answers `'export'`.
- **`request`** `{ t: "q", id }`: the receiver of the file named by `id`
  asks its sender to allow export. `encodeExportRequest({ id })`,
  `decodeExportRequest(text)`, `mediaFrameKind` answers `'request'`.

`id` is a media id as in §21 and is the only field. Exactly these keys: an
extra key, a missing or malformed id, or either tag with another kind's keys
is `MediaError` `FRAME_INVALID`, and each decoder refuses every other
kind's text. The encoders write `t` and `id` and drop anything else they
are given.

**A file id and nothing else.** Neither frame carries a type, a size, a
name, a time, a grantee or a reason. The permission is about a file, not
about an image, so the same frame serves a document when the messenger can
send one. A time would tell the peer when the choice was made beyond what
the message's arrival already does.

### What a receiver must check before honouring a frame

Core checks the shape only. A frame is a claim by whoever sealed it, so an
app honours it only when all of this holds, and otherwise drops it with no
warning, no event and no stored state:

- **`export`**: the app holds a file with that id that was *received from
  the contact the frame came from*, in a 1:1 conversation, and the message
  that carried the file was non-expiring. A frame from another contact, for
  a file this profile sent, for a group file, for an expiring file, or for
  an id the session does not hold changes nothing. A frame that arrives
  before its file is not remembered.
- **`request`**: the app holds a file with that id that *this profile sent
  to the contact the frame came from*, 1:1 and non-expiring. Anything else
  is dropped the same way.

The drop is silent, so that a warning does not say which files the app holds.
For the same reason, and because an answer would tell the peer what the person
is doing, an app sends nothing on its own in answer to either frame: no
decline, no receipt, no automatic repeat of a permission already given. Each
frame is sent only by an action the user confirms.

An expiring file never gains an exit from either frame. The lifetime that
decides this is the one the app recorded for the file when it was sent or
received, not anything a later frame says.

### A statement the stock app keeps

The permission decides what the stock app on the receiver's device offers.
It is not a cryptographic control: the receiver's app already holds the
plaintext it shows, and a screenshot, a photo of the screen, a modified app
or a version from before 0.3.0 can save a copy whatever the frame
says.

**No revoke.** There is no frame that withdraws a permission. It could
not reach a copy already saved, an offline receiver or an older app, and it
would need ordering state that survives replay. A permission can be given
later and given again; sending it twice is the same as sending it once.

### Why a frame of its own

- **Not a key or tag in the announce.** `parseFrame` refuses any other key
  set, so an older app would drop the whole image; and an announce is sent
  once, so the sender could not allow export later.
- **Not a bit in the envelope header or a new lifetime value.** The header
  has nothing spare, and an older app refuses the message.
- **Not in the sealed-file header (§30).** That header has no spare byte, an
  unknown slot kind is `NEWER_VERSION`, and keeping the permission out of it
  leaves room for a later key-slot design for named grantees.

With a separate frame every failure ends as not exportable: an older app
keeps the image and warns of one malformed image message (its
`mediaFrameKind` throws `FRAME_INVALID` for the unknown tag); a lost or
reordered frame, or a file stored before this section, has no permission.
An app cannot learn whether its peer understands the frames.

---

## 35. The Room Format (`js/lib/room.js`)

A profile's room is one directory of five fixed-size files: `head` (two
slots), `r0` and `r1` (two regions of the same layout), `stage` (two
slots of one room state each) and `cursor` (two cells). Core holds the
format as pure functions over bytes. It has no file access, no Keystore,
no clock and no random source: every random value comes from a draw the
caller passes in, and every device-key result (an HMAC, a wrapped key)
comes in as bytes or through a callback. The engine does every read,
write and sync, and keeps their order. A room directory is called its
"container" below; the container of §32 is another thing.

### Conventions

- `HKDF(x, label)` is HKDF-SHA-256 with a salt of 32 zero bytes, the
  label's UTF-8 bytes (and any bytes after it) as info, 32 bytes long
  unless a length is given. `|` is concatenation. Integers are big-endian.
- **Equal work, as a rule.** The functions that run on every unlock branch must
  do the same operations whatever the keys or content: the trial open, the
  commit's records and the room-state decode. Each takes an optional
  `{ count }` and reports every HKDF, HMAC, SHA-256, AES-GCM call and
  compare to it, so a test can compare branches.
- **Crypto backend.** Every room function also takes an optional
  `opts.crypto`, an object with the methods named in
  `ROOM_CRYPTO_METHODS`: `hmacSha256(key, data)`,
  `hkdfSha256(ikm, info, length)` (salt of 32 zero bytes),
  `sha256(data)`, `aesGcmSeal(key, plain, nonce)` and
  `aesGcmOpen(key, sealed, nonce)`, each returning bytes or a promise of
  them. AES-GCM output is the ciphertext then the 16-byte tag, and
  `aesGcmOpen` returns `null` on a failed tag, never throws. Without
  it core uses WebCrypto. The engine passes a node:crypto backend because
  WebCrypto's per-call cost dominates the unlock pass. A backend must give the
  same bytes as WebCrypto: the room files on disk and the `count`
  tallies may not change with it (`test/lib/room-crypto.test.mjs`).
  Results that are not a plain `Uint8Array` (a Node `Buffer`) are
  copied, so no pooled buffer is shared between draws.

### The head slot (4,096 bytes)

| Offset | Bytes | Field |
|---|---|---|
| 0 | 8 | `PHV1HEAD` |
| 8 | 1 | `version` (1) |
| 9 | 1 | `kdfTable`, the Argon2id parameter row (0) |
| 10 | 32 | `salt`, the container's PIN salt |
| 42 | 16 | `sid`, a random id of this slot's commit |
| 58 | 16 | `pred`, the `sid` of the slot this commit replaced |
| 74 | 1 | `stg`, the stage slot this commit staged into (0 or 1) |
| 75 | 16 | `fsid`, the `sid` of the last full commit |
| 91 | 84 | `env`, the envelope over the body's data key (random on Linux) |
| 175 | 1,104 | `body`: two 512-byte records and 64 bytes `X`, AES-256-GCM (16-byte tag) under the envelope's data key on Android; on Linux the same 1,088 bytes and 16 random bytes |
| 1,279 | 1 | `bindingId`, which device binding the PIN is derived under |
| 1,280 | 32 | the tear check `T_H` over bytes 0 to 1,279 |
| 1,312 | 2,784 | random fill |

- `T_H` is `SHA-256(0x01 | "v1 head" | covered)` on Linux (`linuxHeadTag`)
  and `HMAC_kh(0x01 | "v1 head" | covered)` on Android: `deviceHeadTag`
  wraps a raw `kh` HMAC call with that prefix, so the caller never builds
  the input itself.
- **Valid and current.** A slot is valid when its magic is present and its
  tag checks. `checkHeadSlot` computes the tag for every slot it is given,
  valid or not, and a tag callback that fails is passed on as an error: a
  failed device-key call makes no slot invalid. With one valid slot it is
  current; with two, the one whose `pred` is the other's `sid`
  (`currentHeadSlot`); with none, or two that don't name each other in one
  direction, there is no current slot and the container is unreadable.
- A commit writes the slot that isn't current, with `pred` set to the
  current `sid`, and stages into stage slot `1 − stg`
  (`currentStageSlot`).
- **The history alias.** A commit names its Keystore alias
  `history-<hex of HKDF(sid, "v1 alias")[0..8]>` from the current slot's
  `sid` (`historyAliasName`); a new container names it from its directory
  nonce by the same rule.

### The record (512 bytes)

`n (24) | e (456) | t (32)`, with `e = P xor HKDF-Expand(KEK, "v1 enc" |
n, 456)`, `t = HMAC-SHA-256(KC, "v1 tag" | n | e)` and `n = HKDF(D, label
| SHA-256(P))[0..24]`. A PIN's keys are `KEK = HKDF(A, "v1 kek")` and
`KC = HKDF(A, "v1 tag")`, `A` being the 32-byte Argon2id output.

The payload `P` (456 bytes): `M` 32, `Y` 32, `mode` 1 (0 a room, 1 fresh
at open), `keepOther` 1, `rho` 1 (the room's region), `slotP` 1, `vP` 32,
`sid` 16, `pred` 16, `S` 256, `Z` 64, fill 4. In a room that keeps a
second record, `S` is `KEK_d | KC_d | M_d | rho_d | 0x01 | fill`
(`duressS`, `duressKeysOf`).

- **The trial open** (`trialOpenRecords`) opens all four records of both
  slots, with the tag, the keystream and two compares each. A record
  matches only when its tag checks and its sealed `sid` and `pred` equal
  its slot's plain ones, and only the current slot's two records count.
  The match, the position and the payload are chosen with `ctSelect`.
- **The commit's records** (`commitRecords`) are the own record (`M`, `Y`,
  `vP`, `slotP` and `Z` from the draw, `mode` 0, the given region, `sid`
  and `pred`; `M`, `slotP` and `vP` can be given for a session commit) and
  the other record. Both candidates for the other record are always made:
  the second record re-sealed under the keys in `S` (keeping `M_d` and
  `rho_d`, `mode` 1, a new nonce), and a dead record, a payload of draw
  values under keys drawn for it. `keepOther` picks one. Without
  `keepOther` nothing kept opens the other record. The own position is
  kept, and placed with `ctSelect`.

### The draw

`D = HKDF(D0 | A | n0 | n1 | H_dev, "v1 draw")` (`drawSeed`): `D0` is 64
bytes from the operating system, `n0` and `n1` the nonces of the current
slot's two records (48 zero bytes at creation), `H_dev` is
`HMAC_kh(0x00 | "v1 draw" | D0)` on Android (`drawDeviceInput`) and empty
on Linux. Every value of a commit is `HKDF(D, label)` (`drawValue`) with
a label from `ROOM_DRAW_LABELS`. A value a commit needs more than once
(each cursor cell's `cid` and fill, each block salt, filler key and
scrub, the 64 cell keys) takes the label and its index, `"<label> <k>"`
(`drawIndexedValue`, `drawCellKeys`), so no two of them are equal. The
two candidates for the other record share the values they hold in
common; the dead record's own fields and keys use the `dead` labels. The
container salt can't come from the draw, which needs it: Android `HMAC_kh(0x04 | "v1 salt" | r | id)`
(`saltDeviceInput`), Linux `SHA-256("v1 salt" | r | machine-id | id |
clock ns as 8 bytes)` (`linuxSalt`), with `r` 32 bytes from the system.

### Blocks and keys

A block has the layout of a container block (§32), 64 KiB: `salt (16) | AES-256-GCM
ciphertext of 65,504 bytes | tag (16)`, nonce 12 zero bytes, one key per
salt. The keys:

- room state: `HKDF(room, "v1 block" | part | vP | index (4) | salt)`,
  `room = HKDF(M, "v1 room")`, `part` 0 or 1 for the two state slots,
  `index` the block's number in the region (`sealStateBlock`);
- stage: `HKDF(room, "v1 stage" | index (4) | salt)` (`sealStageBlock`);
- cell: `HKDF(k_cell, "v1 cell" | id (16) | index (4) | salt)`
  (`sealCellBlock`);
- filler (a block no kept key opens): `HKDF(key, "v1 filler" | salt)`
  under a key the caller discards (`sealFillerBlock`), with the same work
  as a cell block.

**The cell-key table** is 64 entries of 81 bytes, `id 16 | k_cell 32 |
k_cell′ 32 | state 1` (free, referenced, damaged). Which key opens a cell
block depends on the counting cursor cell (`cellKeyForBlock`,
`cellKeyForStep`): in `finish`, `k_cell′` for a block whose step is below
`next` and `k_cell` otherwise; in `d17`, `k_cell′`; with no pass owed,
`k_cell`. The step of a block is its place in the pass, not its index: an
upward pass handles index `N − 1 − s` at step `s`. At a full commit
`nextCellKeys` takes the 64 drawn keys as `k_cell′`, or keeps the staged
`k_cell′` when a pass is owed. `moveCellKeys` gives the table the region
keeps: `k_cell := k_cell′` and a fresh `k_cell′`.

### The cursor cell (4,096 bytes)

`cid 16 | pred 16 | direction 1 | next 8 | 7 zero bytes | owe 16 | phase
1 | check 32 | random fill`. `phase` is 0 `finish`, 1 `d17`, 2 `done`;
`direction` 0 up, 1 down. The check is `SHA-256` of the first 65 bytes on
Linux and `HMAC_kh(0x02 | "v1 cur" | 65 bytes)` on Android
(`deviceCursorCheck` wraps a raw `kh` HMAC call). A cell is invalid when
its check differs or its fields are out of range; a failed check call is
passed on. A `next` that is not a multiple of `ROOM_CURSOR_EVERY` below
the region's block count is refused (`BAD_INPUT`) where positions are
worked out, the same for every PIN.

- **The cell that counts** (`countingCell`) is the valid cell whose `owe`
  is the current head's `fsid`; of two, the one whose `pred` names the
  other; none means the container is unreadable.
- **A cursor write goes to the cell that doesn't count**, and its `pred`
  is the counting cell's `cid` (`cursorWriteTarget`), never the cell that
  is newer by `pred`.
- **A pass is owed** when the counting cell's phase isn't `done`
  (`passOwed`). The owe cell a full commit writes copies the counting
  cell's phase, direction and `next` with the new `owe`, or starts
  `finish` at 0 (`oweCellFields`).

### The regions and the pass

A region (`regionLayout`) is the two state slots (`ROOM_STATE_BLOCKS`
blocks each), then `ROOM_CELL_COUNT` cells of `ROOM_CELL_BLOCKS` blocks,
plus `ROOM_SPARE_BLOCKS` positions that hold no block. A cell is five
blocks (327,520 payload bytes) so that one cell holds the largest sealed
256 KiB image an engine keeps (278,555 bytes at the most padding), and an
image or file cell of the older format moves into a room cell whole. The shift scheme
is §32's, with one cursor for both regions: step `s` rewrites block `s`
of `r0` and then of `r1`, and the cursor is written every
`ROOM_CURSOR_EVERY` steps, never more than the spares (`passPositions`,
`blockPosition`, `sparePositions`). At rest, direction up means block `i`
is at position `i`, down at `i + K`.

`passPhases` gives the passes an unlock runs: with no pass owed one
`finish` pass from 0 whose last cursor write flips the direction and sets
`done`; with a pass owed, the owed pass from its `next` under its phase,
whose last write sets `d17`, then a full `d17` pass whose last write sets
`done`. `passCursorWrites` lists a pass's cursor writes.

### The room state

The room state `P` is 32 blocks, so 2,096,128 bytes of content
(`roomStateCapacity`). It is a fixed list of sections
(`ROOM_STATE_SECTIONS`), each `used (4) | bytes | zero padding` to its
size, then zero padding to the end. `decodeRoomState` must read every byte of
every section whatever the lengths say. It checks the padding, and returns
`ok` false for a length past its section or a non-zero pad byte. Its work may
depend on the state's size and not on its content.

### The record tables inside the state

Seven sections hold a fixed table of fixed-size records
(`ROOM_RECORD_TABLES`), so that the work of decoding the whole state depends on
its size and not on how many contacts, lines, files, groups, identities or
device cards a room holds:

| Section | Records | Record size | Table bytes |
|---|---|---|---|
| `contacts` | 64 (one contact each) | 21,503 | 1,376,192 |
| `history` | 255 | 1,024 | 261,120 |
| `vaultIndex` | 63 | 512 | 32,256 |
| `groups` | 8 | 8,190 | 65,520 |
| `identities` | 4 (one per half and network) | 16,382 | 65,528 |
| `devices` | 4 (one device card each) | 4,095 | 16,380 |
| `profile` | 1 | 4,092 | 4,092 |

A record is `used (2, big-endian) | bytes | zero padding` at offset
`index × size` in its table; an empty record has `used` 0. The table
fills its section's bytes from the start, and the section's own `used`
is the table's size, always. `decodeRecordTable` reads every byte of every
record, empty or not, and returns all `count` records (empty ones as zero
length); a `used` past the record or a non-zero pad byte makes `ok`
false. `decodeRoomContent` runs `decodeRoomState`, then decodes each
table from its fixed offset whatever the section's `used` says, and is
`ok` only when the state is, every table is and each table section's
`used` equals its table size. A record's bytes are the engine's
serialization of one item; core sees them as opaque. The counts
and sizes are against `|P|` = 32 blocks. The `contacts` section is
21 × 65,536 bytes, room for 64 contacts of up to 21,501 bytes each, the v6
worst case with a margin; the `devices` section is 16 KiB, a card of up to
2,600 characters per record; the `profile` section, the last, is 4 KiB, one
record for the profile's own fields, such as its name and its history key. The
sections leave 191,424 bytes of the state unassigned. The `cells` section holds the cell-key table above. The
others (`flags`, `containerRecord`, `deadlines`, `databaseSalts`) are bytes the
engine lays out.

### The scan across containers

`scanRooms({ containers, derive })` tries a PIN against every container
of the device, in id order, and must do the same work whatever matches:
for each one it calls `derive(container)` once for the 32-byte `A`
(the engine's Argon2id under the binding and salt that container's
current head names), runs `pinKeys`, and trial-opens its four records.
Containers come sorted by `id` (`BAD_ORDER` otherwise); each carries
`readable` (0 or 1), `current` and its two `slots`. An unreadable
container still gets a derivation and four trial opens, over dummy
slots the caller supplies with a dummy salt, and its match bit is
masked to 0. The winner is chosen in constant time over the results
already computed: the first match, unless a later match's record is not
fresh-at-open and the one held is. More than one match is only possible for
PINs that were set before the check below existed. It returns `{ matched, index,
position, payload, keys }`; only the winner's container commits.

`roomPinTaken({ containers, derive, oldSlots, deriveOld })` is the check for a
new PIN. It gives 1 when the candidate opens any record of any container, or
matches any hash of a profile in the older slot format (`oldSlots`). The
container part is `scanRooms`'s `matched`; each old slot gets one `deriveOld` and
a constant-time compare per hash, with no early exit. A container whose
binding key is permanently invalidated is left out by the caller.

A profile that has not been moved to a room yet is still read by
`node/profiles.js`.

## 36. Deadline Keys Without a Ring, and Sealed Held Keys (`js/lib/deadline.js`, `js/lib/chain.js`, `js/lib/inbox.js`)

A room (§35) uses these keys in place of the ring of §25. The ring and
`ringMask` stay for profiles in the older format and for reading old chains (the
conversion below).

**Why.** A ring that lacked a slot's key made `maskHeld` store random
bytes in place of the message key, with the cursor already past that
slot. A later ring that gained a key for the slot, under the same ring id,
then unmasked those bytes to a key that looked valid and was wrong. A
failed ring read could also become an empty ring that was saved. Both
lose text without a warning.

**Deadline keys.** One key per class and slot, kept by the device outside
every profile (an Android Keystore HMAC key named
`rk-<g>-<cls>-<slot>`, or a cell of a fixed file on Linux; that I/O is the
engine's). A request for one answers `key`, `not-now` (try again
later), `gone` (lost for good) or `expired`. `askDeadlineKey` turns a
throw or a malformed answer into `not-now`, never into `gone` or a
fresh key. A plain `ring-mark` (fixed size) keeps, per class, the
highest slot made, the highest time seen and the reset count `g`:

- A slot at or below "highest made" is never made again (`markMade`
  refuses), so no name ever gets a second key. The engine writes the mark
  before it makes the key.
- `tendDeadlineKeys` lists the slots to make, per class in order, up to
  now plus the lead, skipping slots already expired. It reads only the
  mark and the time, never a room. The keys that exist show when the app
  ran. With a tend every ten minutes that is 169 keys a day.
- The time used for expiry is the later of the wall clock and the
  highest time seen (plus running time), kept in the mark, so setting the
  clock back does not bring expired slots back.
- `startRingMark`: an unreadable or damaged mark is `not-now` for making
  (deleting goes on by the clock). An absent mark is rebuilt from the
  keys present (seen restarts at now). Only when the keys and the mark
  are both absent and a room exists is "highest made" set to now plus
  the lead (every current slot is then gone, and shown). Keys present
  but none readable, with a room, is `not-now`; the engine shows it.
- Reset adds 1 to `g`; `deadlineKeysToDelete` lists expired keys and
  every key of an older `g`. The exported key cache wipes a key when it
  is forgotten and every key at `clear` (alias deletion, reset, lock).

**Sealed held keys.** A chain's held keys are a fixed table, one entry
per slot of `[epoch - graceSlots, epoch + leadSlots)`, so its size does
not depend on what the chain holds. An entry is 49 bytes: a state byte,
then 48 bytes. `HELD_SEALED` is the message key under AES-GCM, key
HKDF(deadline key, `phoenician/v5/held` | nonce | slot), zero IV (each
derived key seals one value), the state byte and class as associated
data. `HELD_DEAD` is random bytes and is never opened. A wrong, missing
or replaced deadline key fails authentication and the result is `gone`:
a wrong message key is never returned.

- **Expiry first, always** (`expireSealedChain`): every entry whose
  slot is past its deletion time becomes dead, and the cursor moves past
  expired slots. It asks for no key and never refuses.
- **Before the screen, tombstones only** (`tombstoneSealedChain`): the
  same tombstones over the fixed table, with no cursor move, and a new
  state of the same shape every time. Its work does not depend on how
  long the chain has lain unused; `expireSealedChain`'s cursor move does
  (one step per lapsed slot). An unlock must run this one before the screen
  and leave the move to the first advance after it. Until then the
  committed state still holds the chain key of a slot already past.
- **Refuse, don't guess:** seed, advance, conversion and rebind ask for
  every key they need before they derive anything. Any `not-now` throws
  `RingNotReadyError` (`RING_NOT_READY`); an advance's error carries
  the expiry-only state in `state`, which the caller may save. `gone`
  and `expired` make that entry dead; the others still seal.
- There is no "ring changed, drop everything" branch; entries leave only
  by expiry or a dead key.
- **Receive seeds** (`seedSealedReceiveChains`): the receive side's seed
  also fills the rows of the grace slots before the seed slot (§25,
  "Where a contact's chains start"), so its table starts full where the
  send side's starts with `graceSlots` dead rows. The slots it asks for,
  and their order, follow from the time and the class alone, never from
  the answers or the profile: every seed asks the same deadline keys and
  derives the same chain keys, and an answer only decides whether a row is
  sealed or dead, as at any seed. A seed runs when a handshake completes
  or a pending seed is seeded, never in an unlock's pass before the
  screen, and it adds no write: the rows go into the same patch.
- **Pending seeds:** a handshake refused with `not-now` is seeded later
  from its handshake time (`seedSealedClassChains` and
  `seedSealedReceiveChains(root, atSeconds, keys, effectiveSeconds)`) to
  the same keys a seed at once would have made, with expired slots dead. `pendingSeedOverdue` applies the limit; its
  value comes from the engine.
- **Old chains** (`convertLegacyChain`): a chain whose ring id is not
  the old ring's, or a slot the old ring has no key for, gives dead
  entries. An unmasked candidate is sealed as `HELD_LEGACY`: it may be a
  placeholder that unmasks to a wrong key, which nothing can detect, so
  `sealedMessageKey` reports it `unverified` and `sealedSendKey`
  refuses it (`MESSAGE_KEY_UNVERIFIED`) until it ages out. Plain keys
  (no ring, or the older `pastKeys` shape) are real and seal as
  `HELD_SEALED`.

**The kept inbox** (`inbox.js`): a text no candidate key opens while a
contact has a pending seed or a key answered `not-now` is kept as
ciphertext with its arrival time, in a fixed space (`INBOX_BYTES`,
256 KiB by default) shared equally by contacts; a full share drops that
contact's own oldest entry, and drops are counted. A retry takes its
candidate slots from the arrival time and checks expiry against the real
time: a text whose slot has passed its deletion time is dropped as
expired and never returned.

**Sealed chains in messages, contacts and the store.** Every message,
contact and store call that takes `ring` also takes `keys`, the
deadline-key callback. Both given is a `TypeError`. A `keys` call on
masked chains, or a `ring` call on sealed ones, is refused with
`ChainFormatError` (`CHAIN_FORMAT`), and so is a contact whose classes
mix the two. There is no silent fallback from one form to the other.

- **Send:** a `not-now` for the slot's key throws `RingNotReadyError`, so
  the engine can wait and try again. Any other result is
  `KEYS_UNAVAILABLE`.
- **Receive:** if no candidate key opens the text and at least one
  candidate answered `not-now`, the result is `RingNotReadyError`, not
  `MESSAGE_UNREADABLE`, so the caller keeps the text. `decodeFromContacts`
  does the same when no contact opened it and one answered `not-now`. A
  message call's refusal carries no state (`state` is `null`): only the
  contact and store advances give one to save.
- **Pending seeds:** when a handshake completes but a key answers
  `not-now`, the contact keeps `pendingSeed` (`{ send, receive, at }`,
  the two directional roots and the handshake time) in place of chains.
  The private keys and secrets of the handshake are erased in that same
  save (§39). The roots stay until the seed.
  `seedPendingContact` seeds from `at`
  to the keys a seed at once would have made. An overdue seed
  (`pendingSeedOverdue`) gives a new identity and handshake, so the peer
  sees a key change. A pending contact can neither send nor open.
- **Kept texts:** `openKeptMessageWire` is `inboxRetry`'s `tryOpen` for
  one contact. A pending contact or a `not-now` keeps the text. A text
  no key opens is lost, and it counts as expired when one of its
  candidate slots has passed its deletion time (`openedTooLate`).
- **Store:** a contact advance refused `not-now` still expires both
  directions, and `advanceStoredChains` saves that expiry-only state
  (`error.state`), so expiry is never held back by a missing key. It
  saves only when that state differs from the stored one, so a key that
  stays `not-now` causes no repeated writes. A backup import seals plain
  chains with `keys`, and prepares only as many contacts as the profile
  has room for. An export unseals them to raw keys, keeping the longest
  run that still opens. A `not-now` refuses the export, so a backup is
  never silently shorter than the profile, and a sealed profile's export
  without `keys` is `CHAIN_FORMAT`. Legacy entries (converted from a
  ring) are exported on the receive side, where a wrong key only fails
  to open, and not on the send side. A restored profile therefore never
  sends under an unverified key; the source profile refuses those sends
  too.

**Expiring image keys under deadline keys.** An expiring image's key,
in an app's kept history or in a sealed file's key slot (§30), is
masked as with the ring: XOR with a 32-byte mask. With `keys` the mask
is HKDF-SHA-384 of the slot's deadline key, a 48-byte zero salt, info
`phoenician/v1/file-mask` | the 16-byte nonce | the slot as 8 bytes
big-endian (`vault.js#deadlineMaskKey`). No file or history format
changes; the file does not record which kind of key masked it, so a file
masked under one opens under nothing else. `sealVaultFile` and
`openVaultFile` take `keys` beside `ring`, both given a `TypeError`.
A `not-now` throws `RingNotReadyError` on either; `gone` and
`expired` are `EXPIRED`, as a missing ring key is.
The deadline key in a `keys` answer is lent: core reads it and never
wipes it, as the chain functions do, so a cached key stays usable; the
mask and the unmasked key are wiped.
`remaskKey(ring, keys, cls, slot, nonce, masked)` moves a ring-masked
key to the deadline key of the same slot and nonce, for the migration to
rooms; without the ring's key it answers `gone`. An expiring sealed file
held outside the app can't be moved: it stops opening once the old ring
is deleted, at most a week before its own expiry.

**The sealed old ring (`js/lib/sealedRing.js`).** When the old ring is
removed after the last old profile has moved, the carried chains of a
room still need its keys for their conversion after the screen. Before
`ring.json` is unlinked, its live keys are sealed into one public,
device-wide file of fixed size, each under the deadline key of its own
class and slot, so a key opens only until that slot's deadline, as it
would have in the ring.

- Layout: a header of `SEALED_RING_HEADER_BYTES` (25): the version
  (`SEALED_RING_VERSION`, 1), the ring id (16) and `seen` (8, big-endian);
  then `SEALED_RING_CELLS` (120) cells of `SEALED_RING_CELL_BYTES` (69):
  79 for `h`, 31 for `d`, 10 for `w` (`graceSlots + leadSlots + 1`, the
  ring's own window; `SEALED_RING_CELL_COUNTS`). A key of slot `s` sits in
  cell `offset(cls) + s mod count(cls)` (`sealedRingCellIndex`); two live
  slots of one class in one cell is a `RangeError`. A cell is the state
  (0 empty, 1 sealed), the slot (8, big-endian), a 12-byte IV and the
  AES-GCM output (32 + 16). Empty cells and the unused bytes are random.
  `SEALED_RING_BYTES` is 8305.
- Key: HKDF-SHA-256 over the deadline key, salt 32 zero bytes, info
  `phoenician/ring-seal/1` | ring id | class | slot (8, big-endian), to an
  AES-GCM-256 key. The additional data is the version | ring id | class |
  slot. The label is its own: `chain.js`'s held seal uses a fixed IV, so
  a key shared with it would reuse a key and IV. Every cell draws a fresh
  random IV at every seal.
- `sealRing(ring, keys, effectiveSeconds)` seals every ring key whose
  deadline has not passed. It asks every such slot first and throws
  `RingNotReadyError` on any "not now"; a slot whose deadline key is
  `gone` or `expired` stays empty. `openSealedRing(bytes, keys,
  effectiveSeconds)` gives a ring object (`{ v, id, seen, keys }`, usable
  by `ringMask`) with every live cell that opens, under the same "not
  now" rule; a cell that doesn't open is left out; `null` for a file
  `readSealedRing` refuses. `readSealedRing(bytes)` reads the public
  part, `{ id, seen, cells: [{ cls, slot, index }] }`, or `null` for a
  wrong size or version or a slot in the wrong cell. `sealedRingLive(bytes,
  effectiveSeconds)` says whether any cell's deadline is still ahead: the
  engine removes the file once it is not.

## 37. v6 Handshake Primitives (`js/lib/crypto.js` `*V6`, `js/lib/kem.js` `kem1024*`)

The v6 handshake (§39; specified in `docs/v6-handshake.md`) pairs P-384 ECDH
with ML-KEM-1024 and derives through HKDF-SHA-384. The functions of the
earlier handshakes are separate and unchanged.

**The salt.** HKDF-SHA-384 runs with a 48-byte zero salt. RFC 5869 §2.2
makes an absent salt a string of HashLen zeros, so this equals an empty
salt; it is spelled out because WebCrypto takes the salt as given.

**The transcript's version byte.** The transcript hash is SHA-384 over one
leading byte 6 (the v6 handshake version), then the lower and higher KEM
key hashes and the lower and higher ciphertext hashes. A handshake of
another version cannot give the same transcript, and so cannot give the
same roots or confirmation key, from the same keys.

**Who zeroes what.** `deriveRootsV6` zeroes the ECDH secret, its IKM and
its OKM. The `receivedSecret` arrays in `myKem` and `theirKem` belong to
the caller and are left for the caller to zero; the state machine (§39)
does so in the derivation patch.

---

## 38. Safety Number v3 (`js/core/safety.js#safetyNumberV3`)

The safety number a contact shows (`contactSafetyNumber`), specified in
`docs/v6-handshake.md` §11. The function for v2 (`safetyNumber`, §18) is still
in the module; the handshake no longer uses it.

**Inputs.** v2's, at v6 sizes: each side is its raw P-384 point (97 bytes,
`rawFromPublicJwkV6`) followed by SHA-384 of its ML-KEM-1024 public key
(48 bytes). The two are sorted bytewise, so both sides hash the same
string. A P-256 key or a 32-byte hash is refused rather than hashed.

**Hash and length.** SHA-384 over `phoenician/safety/v3 | first |
second`, first 24 bytes: 192 bits, so a collision on the number costs
about 2^96 work.

**Digits.** 60 digits as 12 groups of five, each group the decimal of two
bytes read big-endian (00000 to 65535). v2's method, one padded decimal,
would always start 00, since 2^192 has 58 digits. A group never exceeds
65535; that is the presentation, not a loss of strength: the 12 groups
carry exactly the 192 bits.

**Glyphs.** The same 24 bytes as 44 base-22 glyphs (`encodeGlyphs` with
no random offset), in groups of three as in v2, the last group two.

---

## 39. Message Format v6 (`js/lib/keyExchange.js`, `js/core/contact.js`)

This is today's handshake. Its specification, with fixed vectors checked by a
second implementation, is `docs/v6-handshake.md`; the formal model is
`formal/v6.spthy`, and `formal/REPORT.md` says what it shows. This section
says how core implements it and why. It replaced §18's handshake and §26's
point of erasure; the chains (§25), the message wire and §36's sealed chains
are unchanged. A v6 app speaks only v6: a v5 offer or ciphertext is
`OLDER_VERSION`, and a v5 peer reads ours as `NEWER_VERSION`.

**Keys and records.** Each contact has a P-384 key pair and an
ML-KEM-1024 seed (§37). `HANDSHAKE_VERSION` is 6 and the records keep the
`PH4:` container:

| Record | Layout | Bytes | `PH4:` text |
|---|---|---|---|
| Offer | `6, 0x01, flags` (bit 0x01 reply wanted), P-384 point (97), ML-KEM-1024 key (1,568) | 1,668 | 2,506 |
| Ciphertext | `6, 0x02, flags` (bit 0x02 confirmation), `to` (8), tag (48), ML-KEM-1024 ciphertext (1,568) | 1,627 | 2,445 |

`to` is the first 8 bytes of SHA-384 of the recipient's KEM key. The tag
replaces v5's 8-byte check, with all 48 bytes and no nonce. A caller that pins
record version 4 or 5 (only `seal.js`, for v1 recipients) still reads offers
at the v5 sizes; no pinned version reads a ciphertext. Type 0x03 is seal's v2
recipient record (§23), which the handshake refuses as `NOT_PARSEABLE`. The
JSON form is `{ phoenician: 6, type: 'public-key', key, kem, ct?, to?, tag?,
confirm?, reply? }`, and a ciphertext on its own is `{ phoenician: 6, type:
'ciphertext', ct, to, tag, confirm? }` (`shareHandshakeTexts`), so a transport
with a 4,096-character limit sends the offer (2,324 characters with the reply
flag, 2,311 without) and the ciphertext (2,227 with a reply tag, 2,242 with a
confirmation) as two texts instead of the merged one: 4,515 characters with
the reply flag (offer and reply tag), 4,517 with a confirmation (measured).
Both records are QR version 30 at level L, and `parts.js` needs about 300
graphemes a part to stay within nine parts (v5: 225).

**Two tags (I-3).** The side that encapsulates before it can derive sends a
*reply tag*: HKDF-SHA-384 with IKM `ecdh | ss` (the secret it
encapsulated), the 48-byte zero salt, info `phoenician/v6/reply | sender
EC point | receiver EC point | sender KEM key hash | receiver KEM key hash
| SHA-384(ciphertext)`, 48 bytes. The sender comes first, as in the model.
A side that has derived sends its ciphertext again with a *confirmation
tag*: HMAC-SHA-384 under the confirmation key `Kc` over
`phoenician/v6/confirm | role | lower EC point | higher EC point |
transcript`, the role byte 0x01 for the lower side and 0x02 for the higher
(§37 gives `Kc` and the transcript). `deriveHandshakeV6` returns both
sides' confirmation tags and zeroes `Kc` before it returns; `Kc` is never
in a contact record.

**Who checks what.** The model's three paths:

- *Offered, a reply arrives* (`Apply_reply_when_offered_*`): decapsulate,
  check the reply tag, then derive. A mismatch is `CORRUPT_REPLY` and the
  record is unchanged.
- *Offered, a confirmation arrives* (`Apply_confirmation_when_offered_*`):
  decapsulate, derive, and keep the result only if the tag is the peer's
  expected confirmation tag. A mismatch is `CORRUPT_REPLY`, and nothing is
  seeded.
- *A ciphertext before the offer* (`Apply_ciphertext_when_new`, then
  `Apply_offer_when_awaiting_offer_*`): decapsulate and hold the secret and
  the reply tag unchecked; when the offer arrives, check the held tag before
  encapsulating. A mismatch is `CORRUPT_REPLY`, and the contact keeps its
  seed and the held ciphertext: one decapsulation per key, as in v5, so a
  forged first ciphertext leaves the contact stuck until a new identity.
- A confirmation that reaches a contact holding nothing of the peer has no
  rule in the model and is `CORRUPT_REPLY` without a decapsulation.

Every check comes after the decapsulation, so the engine's limit of three
corrupt replies a day still bounds decapsulations. A contact that has derived
compares any confirmation it receives against the tag it expects and reports
it as `confirmation: 'confirmed'` or `'mismatch'` in `applyHandshakePayload`'s
result (`PEER_CONFIRMATION`; the model's `Check_confirmation_when_seeded` and
`Flag_confirmation_mismatch`); it changes nothing either way, and a reply it
receives is ignored. What a mismatch shows is the engine's decision.

**K2: erase at derivation.** The patch that derives the roots sets
`myKemSeed`, `myPrivateKey`, `myKemSecret`, `theirKemSecret`, `myReplyTag` and
`theirReplyTag` to `null`, in the same patch as the seeding, or as the pending
seed when sealed chains answer "not now" (§36). K2 is the model's name for
this property: it is proved for erasing at the derivation, not at the seeding.
A derived contact keeps its public keys, its own ciphertext and confirmation
tag (`myKemCiphertext`, `myConfirmTag`, to send again until the peer derives),
and the tag it expects (`expectedConfirmTag`, the model's `Expected`). It
never decapsulates again; it holds no seed to do it with. The own ML-KEM-1024
key is stored (`myKemPublicKey`) because the seed that made it is gone: the
offer, the own-key check and the safety number read it. K2 protects a side
only once the peer has derived too, and the offered state has no time limit;
the engine repeats its last transfer (`docs/v6-handshake.md` §9).

**Contact record.** `{ id, name, pseudonym, myPublicKey, myPrivateKey,
myKemSeed, myKemPublicKey, myKemKeyHash, needsIdentity, theirPublicKey,
theirKemKeyHash, myKemCiphertext, myReplyTag, myConfirmTag, myKemSecret,
theirKemSecret, theirKemCiphertextHash, theirReplyTag, expectedConfirmTag,
fsSend, fsReceive, pendingSeed, lastClassIn, regeneratedFrom, format: 6,
verified, replayCache, createdAt }`, hashes SHA-384. A seeded contact is about 13.4
KB as JSON, within one 21,503-byte contacts record of the room (§35), a key
change waiting included.

**Key change.** A different offer for a contact that holds one is a key
change, as since §17: an empty patch and `keyChange: { theirPublicKey }` until
the user accepts. Accepting mints a new own identity in the same patch,
whether the contact was erased or not, and encapsulates to the new key, so
every identity is used with one peer key (the model's `Accept_key_change`).
The own half of the safety number therefore changes too, so `keyChange`
carries only `theirPublicKey`: a number computed before the accept would use
the own key the accept replaces, and it is never the number the two users
compare. That number is the one after the accept (`contactSafetyNumber` on the
accepted contact). A rotated side that has already taken our previous offer
sees our new one as a key change of its own, which the next rule prevents.

**A side that made a new key waits for the peer's ciphertext.** Without a
rule, key changes loop. After B makes a new key, an old offer of A's that
reaches B first is taken; A sees B's new key as a key change, and its accept
mints; B, holding A's old key, sees a key change, and its accept mints; and so
on, one prompt per step on alternate sides with no end. A's old key is doomed
the moment B makes a new one, because A's accept mints. Only a key that A made
after it saw B's new key survives, and the proof of that is a ciphertext to
B's new key: the accept mints before it encapsulates.

So `regenerateContactIdentity(contact)` marks the new identity with
`regeneratedFrom: { publicKey, kemKeyHash }`, the peer's public keys it
replaced (`null` each when it held none, or a pre-v6 key; called without
a contact, both are `null`: the strict marker). While the mark is set,
the contact takes a peer offer only:

- with a ciphertext addressed to its own KEM key in the same payload (the
  offer is taken, then the reply tag binds it, all in one patch or none),
  or after one (the ciphertext alone gives awaiting-offer, whose held tag
  binds the offer, §39 "Who checks what"); or
- as a bare offer that wants a reply, when the marker holds a replaced key and
  the offer's EC and KEM keys are both other than it (the exception for a bare
  offer). This keeps "both sides make a new key" working, sent one way or
  crossed, and a peer that removed and re-added the contact; the literal rule
  deadlocks there, each side waiting for the other's ciphertext.

Any other offer is `STALE_OFFER` ("That key is from before you made your new
key. Send them your new key and add the one they send back. If that keeps
failing, remove the contact and add it again.") and nothing changes: the
replaced key, an offer carrying a ciphertext to another of our keys, one that
wants no reply, or any bare offer to a strict marker. The mark clears in the
patch that takes an offer or a ciphertext, so it is only ever set on a new
contact; an accepted key change, `mintContactIdentity` and the upgrade leave
it `null`, and every record carries the field from `createContactRecord` on,
so it adds no write to an unlock. `seedPendingContact` passes the contact when
an overdue seed regenerates; the store's rebirth passes none and keeps nothing
of the peer (§11). In the case the rule is for, an old offer of the side that
did not rotate reaching the rotated side first, the rotation costs one prompt
on the side that did not rotate and none on the rotated side.

**What the rule leaves open.** The exception tells a stale offer from a new
one only by the one key it replaced, so it takes a bare reply-wanted offer
from any other key:

- An older first offer of the peer, made before a key the marker holds
  (the peer's first bare offer, replayed after it changed key or accepted
  an earlier rotation of ours), is taken, and the prompts that follow
  alternate without end (case 1).
- A third key's bare offer in the window (a wrong contact's, or an
  attacker's) is taken; when the peer's real offer then arrives, the same loop
  starts (case 2).
- With no marker at all, an old offer that arrives after the new
  exchange has completed is a key change prompt, and one accept starts
  the loop (case 3); a fresh pair that takes a wrong key first loops too (case
  4). Neither needs this rule.
- Two strict markers (both sides rebirthed, or callers that passed no
  contact) refuse each other's bare offers forever (case 5). The exit is the
  one `STALE_OFFER` names: one side removes the contact and adds it
  again, and the new record takes the other's offer.

None of these touches a secret; each is liveness and trust. Core tests pin
cases 1 and 2 as current behaviour, and case 5 with its exit. Ending the loops
is the engine's part, not core's. It keeps every peer key the contact has
replaced, across accepts and regenerations, and refuses an offer of any of
them in every state, which closes cases 1 and 3. Its bounded rule ends cases 2
and 4: after one key-change accept that has not been answered, a second key
change before any completed exchange is not prompted, and the contact shows
"Keys keep changing. Make a new key together".

The rule only removes transitions: every exchange it lets through is one the
model has (`Apply_offer_when_new` with the reply in the same payload, or
`Apply_ciphertext_when_new` then `Apply_offer_when_awaiting_offer_*`). The
model's universal lemmas (secrecy, agreement, K2, the one decapsulation)
quantify over all traces, so they hold for any subset of them; the existence
lemmas (`exec_key_change` and its path) are runs in which the rotated side
receives the accepting side's offer with its reply, which the rule takes.

**The upgrade: an unlock drops the old keys, and new ones come later.**
`isLegacyContact` reads the format and the public fields, never the seed: a
contact is legacy when `format` is not 6, or when it has no P-384 key and
stored KEM key and is not marked `needsIdentity`. Testing the seed, as v5 did,
would read every derived v6 contact as legacy. `upgradeLegacyContact` drops
the identity, the handshake state, the chains, `verified`, v5's `myKemCheck`
and the pre-v3 signing keys, keeps every other field, and sets `needsIdentity:
true`. It generates no key: `migrateContactsToVault` runs it inside the one
write of an unlock (§13, §26), and an unlock's work must not depend on how
many contacts need an upgrade. The app mints the identities afterwards, with
`mintContactIdentity`. `importBackupContacts` is not an unlock, so it mints
there, and it takes a derived contact without `myPrivateKey` or `myKemSeed` as
it is. A test unlocks a v5 profile of 64 contacts and checks that it makes one
write and generates no key.

---

## 40. Reactions and Route Offers (`js/core/reaction.js`, `js/core/route.js`)

Both are ordinary sealed messages whose plaintext is a frame. They use the same
padding, keys and transport as any message, so the wire bytes have nothing that
marks them.

### Reactions

`r1{"t":<target>,"g":<gesture>}`, exactly those two keys. `t` is the base64url
of the first 16 bytes of SHA-256 over the target message's wire text, which
both sides keep in their history. `g` is one of `heart`, `laugh`, `surprise`,
`sad`, `thanks`, `thumbs-up`, or `null` to take the reaction back. Every
reaction, a retraction included, falls in the 64-byte padding bucket. Anything
else after `r1{` (an unknown gesture, a wrong target length, extra keys)
decodes to `null` and is dropped.

What a receiver does with one is the engine's part. It keeps at most one
reaction per sender and target: a later frame replaces it, `null` removes it,
and a retraction of nothing changes nothing. A frame whose target is not in
the history is never shown, and is dropped when the history is next loaded. A
reaction is not reported as a new message.

### Route Offers

`ro1{"t":<transport>,"a":<address>}`, exactly those two keys. It lets a contact
offer a second network route to the same contact. It travels inside the sealed
channel, so only a holder of the contact's keys can send or forge one. `t` is a
driver id, `tox` or `simplex` (`ROUTE_TRANSPORTS`). `a` is that driver's
address (a Tox address, or a SimpleX invitation or contact link). To core it is
opaque text: not empty, well-formed UTF-16, without control characters (U+0000
to U+001F, U+007F), at most 512 UTF-8 bytes.

A frame over `ROUTE_FRAME_MAX_BYTES` (the longest transport with every address
byte JSON-escaped, 1,049 bytes) is refused before parsing. Anything else after
`ro1{` (an unknown transport, a bad address, wrong or extra keys) decodes to
`null` and is dropped; `encodeRouteOffer` throws `RangeError('ROUTE_INVALID')`
for the same input. No other frame opening (`r1{`, `g1`, `m1{`, `mr1`) is a
prefix of `ro1{`, or the reverse.

Core applies nothing. By default the engine holds a received offer like a key
change: kept as pending, shown, and accepted by the user before the program
connects to it. The Phoenician app starts with that default. A setting can make
the engine accept SimpleX offers without asking. The answer to an offer the user
made is applied without a second question. Accepting a Tox offer can show the
contact the device's IP address.
