# Phoenician: the handshake, safety number v3 and seal v2

App version 1.0.0. Text of 2026-12-25.

This is the specification of the handshake in Phoenician, the safety number
two people compare after it, and the sealed records (seal v2) built on the
same algorithms. It describes the bytes and the rules the code implements. It
states every reason it relies on, so it can be read and checked alone.

**Names.** *Core* is the library that implements this document. The *host*
is the app's engine, which calls core, stores the contacts and talks to the
network. The format version on the wire is 6, and it appears in the byte 6
that starts a record and in the `"phoenician/v6…"` labels; both are bytes of
the protocol. "Format 5" is the format before it, used by the alpha
versions of the app.

**Files.** Three files are published together: this document, its test
vectors and the formal model. File paths below are paths in core's source,
so the published names differ. The source archive of a release after 1.0.0
holds core's `docs/`, `formal/` and `test/` beside the code under `js/`. Where
this document names a test or a file of notes that is not published, it says
where a check lives; no statement here depends on reading it.

**Scope.** This document and its vectors cover the handshake up to the two
roots and the confirmation key, the safety number v3, and seal v2's
recipient record, combiner and record. §5.1 states how a root becomes
message keys, so that a root can be followed to its use; the vectors do not
cover that step or the device card (§12.1). Out of scope: the layout of a
message, and how a purpose is matched against a command in seal v2.

Fixed test vectors for everything else below are in
`test/fixtures/v6-vectors.json` (§14). A second implementation written from
this document alone, `test/spec/v6-vectors-independent.test.mjs`, recomputes
every derived value in it (keys, hashes, secrets, tags, roots, records,
texts and numbers; not the error codes or notes, which it only checks
against the inputs). The formal model is `formal/v6.spthy`; §13 gives its
results.

Contents:

1. Conventions
2. Algorithms, and why these
3. Keys and identities
4. Records and texts
5. The key schedule
6. Hash, KDF and MAC domains
7. The reply tag and the confirmation tag
8. The state machine
9. Erasure at derivation
10. Key change
11. Safety number v3
12. Seal v2
13. What the formal model proves, and what it does not state
14. Test vectors
15. Open assumptions and limits
16. Sources

## 1. Conventions

- `‖` is byte concatenation. Every integer in a record is big-endian.
- A label is its ASCII bytes with no terminator and no length prefix
  (§6 shows why that is unambiguous here).
- `SHA-384(x)` is FIPS 180-4 SHA-384. `HKDF-SHA-384(ikm, info, L)` is RFC 5869
  with SHA-384, salt 48 zero bytes, output `L` bytes. RFC 5869 §2.2 makes an
  absent salt HashLen zeros, so this equals HKDF with no salt; it is spelled
  out because WebCrypto takes the salt as given. HKDF-Extract is HMAC with
  the salt as key, and HMAC (RFC 2104) zero-pads a key shorter than the
  block (128 bytes for SHA-384), so a salt of 32 or 48 zero bytes, or none,
  gives the same output. `HMAC-SHA-384` is RFC 2104 with SHA-384, full
  48-byte output.
- `left(x, n)` is the first `n` bytes of `x`.
- A P-384 point is uncompressed: `0x04 ‖ X ‖ Y`, 97 bytes, X and Y 48 bytes
  each (SEC 1 §2.3.3). The P-384 ECDH secret is the 48-byte X coordinate of
  the shared point (SP 800-56A's Z), never truncated.
- "Lower" and "higher" order the two parties of a contact by their P-384
  points compared bytewise as unsigned bytes. The two points are never equal
  (an own key offered back is refused, §8).
- Byte comparisons of tags and key ids use `equalBytes` (`js/lib/bytes.js`),
  which compares every byte without an early exit.

## 2. Algorithms, and why these

| Use | Algorithm |
|---|---|
| Key encapsulation | ML-KEM-1024 (FIPS 203), seed-only private keys |
| Classical key agreement | ECDH on P-384 (SP 800-56A, static-static in the handshake, ephemeral-static in seal) |
| Hash | SHA-384 for every hash in the handshake, safety number v3, seal v2 and the HKDFs of sealed files. What stays SHA-256 is listed in §6 |
| KDF | HKDF-SHA-384 in the handshake; a one-step SHA-384 KDF in seal v2 (§12.4) |
| MAC | HMAC-SHA-384 for the confirmation tag |
| AEAD | AES-256-GCM, as in format 5 (messages, chains and seal bodies are unchanged) |

**Why ML-KEM-1024 and not NIST's default ML-KEM-768.** FIPS 203 §8 (p. 40)
recommends ML-KEM-768 "as the default parameter set, as it provides a large
security margin at a reasonable performance cost", and allows other sets
where "even higher security is required"; NIST IR 8547 §4.1.2 names the same
default. The same section of FIPS 203 says that "when initially establishing
cryptographic protections for data, the strongest possible parameter set
should be used". The handshake takes the category-5 set for three reasons:

1. The first requirement is that messages stay secret for ten years or
   more, and that recorded traffic decrypted later by a quantum computer
   outranks gaps in authentication. Category 5 gives the widest margin
   against lattice cryptanalysis over that horizon; the category-3 pairings
   that are the deployed default (ML-KEM-768 with X25519 or P-256) do not.
2. The government and review case: CNSA 2.0 names ML-KEM-1024 as its only
   key establishment algorithm, and ANSSI prefers the highest NIST level.
   No choice of curve makes the app CNSA 2.0 conformant (the app as a whole
   is neither built nor assessed to it), but the KEM level is the part the
   format can meet.
3. The size and timing cost was measured and accepted: an offer is 2,506
   characters as a `PH4:` text and fits both networks the app uses (Tox and
   SimpleX), with the offer and
   the ciphertext sent as two texts where a transport limits a text to 4,096
   characters (§4). The rule for the curve was P-384 unless the app cannot
   give a good experience with it; it can.

**Why P-384 beside it.** P-384 with ML-KEM-1024 is the pairing in
RFC 10024 (`SecP384r1MLKEM1024`), LAMPS composite ML-KEM
(`id-MLKEM1024-ECDH-P384-SHA3-256`), the CFRG concrete hybrid KEMs, HPKE-PQ
(KEM 0x0051) and MLS suite 0x0014; it is the CNSA 1.0 curve (RFC 9151 §5.1).
No standard pairs ML-KEM-1024 with P-256. The classical half is kept so that
the key exchange does not rest on the lattice assumption alone. P-384 adds
nothing against a quantum attacker.

**What is standard and what is ours.** The algorithms, their pairing, the
ECDH-first concatenation and the KDF primitives are standard. Two
constructions are ours: the two-way handshake, and seal v2's combiner, which
is LAMPS's with one substitution (§12). No standard defines a two-way hybrid
exchange for ML-KEM. Two NIST texts have the same shape as the handshake:

- SP 800-56B r2 §8.3.2 (KAS2), where each side sends the other a secret
  under the other's key and both secrets enter the derivation. NIST defines
  it for RSA only.
- SP 800-227 §5.2.5 (p. 41-43), an example in which each side encapsulates
  to the other's static KEM key. It differs from the handshake in four ways:
  it adds a third secret from an ephemeral KEM key, where the handshake uses
  per-contact keys erased at derivation (§9); it has no ECDH half; it
  authenticates the static keys by certificates, where the handshake relies
  on the compared safety number (§11); and it has no key confirmation step
  ("but one could be added"), where the handshake has one (§7).

This document must not be quoted as saying the handshake "uses the TLS 1.3
key schedule", "is LAMPS composite KEM", is "checked against LAMPS vectors",
is "a standardised hybrid protocol", "CNSA 2.0 compliant" or
"KAS2-approved".

**Seed-only ML-KEM keys.** An ML-KEM-1024 private key is stored only as
its 64-byte seed `d ‖ z` (FIPS 203 §6.1 `ML-KEM.KeyGen_internal(d, z)`); the
expanded decapsulation key is rebuilt from the seed for each decapsulation
and never stored. A stored seed cannot hold an inconsistent decapsulation
key, so the FIPS 203 §7.3 key check on a received decapsulation key does not
arise.

**No key reuse across algorithms.** Every contact identity is one P-384 key
pair and one ML-KEM-1024 seed, each used only for its own algorithm, and only
with the one peer of that contact (§3). A seal identity is a separate P-384
pair and seed. The confirmation key `Kc` is used for HMAC only and is erased
with the derivation (§9). No key is fed to two different primitives.

## 3. Keys and identities

A contact holds one own identity:

- a P-384 key pair (`myPublicKey`, `myPrivateKey`, JWK);
- an ML-KEM-1024 seed (`myKemSeed`, 64 bytes) and the public key it gives
  (`myKemPublicKey`, 1,568 bytes), which is stored because the seed is erased
  at derivation (§9);
- `kemKeyHash = SHA-384(kemPublicKey)`, 48 bytes;
- `kemKeyId = left(kemKeyHash, 8)`, the `to` field of a ciphertext record.

Identities are per contact: a new contact, an accepted key change (§10) and
a regenerated identity each mint a fresh pair and seed. An identity takes
part in at most one completed exchange.

**Checks on a received key.**

- *ML-KEM-1024 public key:* exactly 1,568 bytes, and every 12-bit
  coefficient decoded from the first 1,536 bytes is below q = 3329 (the FIPS
  203 §7.2 modulus check; the last 32 bytes are the seed ρ and are not
  checked). Failure: `INVALID_KEM_KEY`.
- *P-384 point:* 97 bytes, first byte 0x04, and on the curve. A point whose
  first byte is not 0x04, or which the importer refuses as off the curve, is
  `INVALID_EC_KEY` (the record's length is checked first, so a wrong length
  is `NOT_PARSEABLE`). Covered by the Wycheproof P-384 ECDH vectors
  (`test/lib/crypto-v6.test.mjs`), the off-curve test in
  `test/core/contact.test.mjs` and the vector `invalid.offCurvePoint`.
- *Own key:* an offer whose point or KEM key equals the contact's own is
  `OWN_KEY`.

## 4. Records and texts

Every handshake record starts `version ‖ type ‖ flags`. `version` is 6.

| Type | Record | Layout | Bytes |
|---|---|---|---|
| 0x01 | Offer | `6 ‖ 0x01 ‖ flags ‖ point(97) ‖ kemPublicKey(1568)` | 1,668 |
| 0x02 | Ciphertext | `6 ‖ 0x02 ‖ flags ‖ to(8) ‖ tag(48) ‖ kemCiphertext(1568)` | 1,627 |
| 0x03 | Seal recipient (§12) | `6 ‖ 0x03 ‖ 0x00 ‖ point(97) ‖ kemPublicKey(1568)` | 1,668 |

- Offer flags: bit 0x01 *reply wanted*. A side sets it while it has not
  received a ciphertext from the peer. Any other bit set: not parseable. The
  flag tells the receiver that the sender still needs its ciphertext: a host
  answers such an offer with its own offer and ciphertext. Core reads the
  flag only in the regenerated-side rule (§10.2).
- Ciphertext flags: bit 0x02 *confirmation*: the tag is a confirmation tag
  (§7.2); clear, it is a reply tag (§7.1). Any other bit set: not parseable.
- `to = kemKeyId` of the recipient's KEM key.
- Type 0x03 is seal's and is refused by the handshake parser as
  `NOT_PARSEABLE`; the seal parser refuses types 0x01 and 0x02 the same way,
  so a recipient record and an offer, otherwise the same length, cannot be
  taken for each other.
- Version handling of a record: a version byte above 6 is `NEWER_VERSION`;
  4 or 5 is `OLDER_VERSION`; any other version, a wrong length or an unknown
  type is `NOT_PARSEABLE`. An app that speaks version 6 speaks no other.

**Texts.** A record travels as `PH4:` followed by its base45 (RFC 9285)
encoding. The `PH4:` prefix names the container and did not change with
versions 5 and 6; the record's first byte carries the version. A `PH<n>:` prefix with n
above 4 is `NEWER_VERSION`, and with n below 4 `NOT_PARSEABLE`. An offer is
2,506 characters, a ciphertext 2,445.

**JSON form.** For transports that carry text:

- offer, optionally with a ciphertext:
  `{"phoenician":6,"type":"public-key","key":{"kty":"EC","crv":"P-384","x":…,"y":…},"kem":…,"ct":…,"to":…,"tag":…,"confirm":true,"reply":true}`,
  where `ct`, `to` and `tag` are present together or not at all, `confirm`
  only on a confirmation tag and `reply` only when a reply is wanted;
- a ciphertext alone: `{"phoenician":6,"type":"ciphertext","ct":…,"to":…,"tag":…,"confirm":true}`.

Byte fields are base64url without padding. A JSON text is checked in this
order:

1. A field named `d` or `dk`, or any name containing `seed`, `secret` or
   `private` (case ignored), at the top level or in `key`: `PRIVATE_KEY`.
2. `"kty":"RSA"` at the top level or in `key` (a key from before version 4):
   `OLDER_VERSION`.
3. No `phoenician` field: a bare EC JWK (`"kty":"EC"` at the top level) is
   `OLDER_VERSION`, anything else `NOT_PARSEABLE`. A `phoenician` that is
   not a number is `NOT_PARSEABLE`; above 6 `NEWER_VERSION`; any number below
   6 `OLDER_VERSION` (records give that only for 4 and 5).
4. Then the fields. In `key`, a wrong `kty` or `crv`, or an `x` or `y` that
   is missing, misencoded or of the wrong length, is `INVALID_EC_KEY`, as is
   a point off the curve; a bad KEM key is `INVALID_KEM_KEY`. Any other field
   that is missing, misencoded or of the wrong type or length, or a partial
   ciphertext, is `NOT_PARSEABLE`, with two exceptions: a `reply` that is not
   `true` means that no reply is wanted, and in an offer without a ciphertext
   `confirm` is ignored.

A transport with a 4,096-character limit sends the offer and the ciphertext
as two texts (2,324 and 2,227 to 2,242 characters).

## 5. The key schedule

Let A and B be the two sides, `lower`/`higher` their order (§1). For each
direction, the sender encapsulates to the receiver's ML-KEM-1024 key:
`(ct_X, ss_X) = ML-KEM.Encaps(ek_X)` is the ciphertext *to* party X and its
32-byte shared secret.

```
ecdh        = P-384 ECDH(own private key, peer point)                 48 bytes
transcript  = SHA-384(0x06 ‖ kemKeyHash_lower ‖ kemKeyHash_higher
                       ‖ SHA-384(ct_lower) ‖ SHA-384(ct_higher))      input 193 bytes
ikm         = ecdh ‖ ss_lower ‖ ss_higher                             112 bytes
info        = "phoenician/v6" ‖ point_lower ‖ point_higher ‖ transcript   255 bytes
okm         = HKDF-SHA-384(ikm, info, 96)
root_lower  = okm[0..32)     the lower side's sending root
root_higher = okm[32..64)    the higher side's sending root
Kc          = okm[64..96)    the confirmation key
```

The lower side sends with `root_lower` and receives with `root_higher`; the
higher side the reverse. §5.1 states how a root becomes message keys. The
leading byte 6 of the transcript is the handshake version: a handshake of
another version cannot give the same transcript from the same keys. The
first 64 bytes of `okm` do not depend on the output length.

The IKM follows SP 800-56C r2's hybrid form `Z ‖ T` with the ECDH secret
first, as RFC 10024 orders it; `T` carries two KEM secrets, ordered by EC
key. The info binds both EC keys, both KEM key hashes and both ciphertext
hashes. SP 800-227 §4.6.3 (p. 31) warns that a combiner over the secrets
alone may not keep IND-CCA security and gives one that also takes the
ciphertexts, which does if its hash is modelled as a random oracle; the
ciphertext hashes in the info are there in the spirit of that combiner.

### 5.1 From a root to the message keys

This step is the one of format 5, with its labels, and SHA-256 throughout.
`H(ikm, label) = HKDF-SHA-256(ikm, label, 32)` with a salt of 32 zero bytes.
Each directional root gives three class roots, one per lifetime class:

```
root_c = H(root, "phoenician/v5/class/" ‖ c)        c = "h", "d" or "w"
```

| Class | Slot | Kept after the slot ends | Period |
|---|---|---|---|
| `h` | 10 minutes | 1 hour (6 slots) | one day (144 slots) |
| `d` | 1 hour | 1 day (24 slots) | one day (24 slots) |
| `w` | 1 day | 1 week (7 slots) | none |

Slots are counted in UTC, `floor(seconds / slot length)`, and every class
starts at 2026-11-18 00:00 UTC, the origin. Class `w` is one chain:

```
chainKey(origin)  = H(root_w, "phoenician/v5/chain")
chainKey(i + 1)   = H(chainKey(i), "phoenician/v5/next")
messageKey(i)     = H(chainKey(i), "phoenician/v5/msg")
```

Classes `h` and `d` have a daily period chain above the slot chain:

```
periodKey(origin day)   = H(root_c, "phoenician/v5/chain")
periodKey(n + 1)        = H(periodKey(n), "phoenician/v5/next")
chainKey(first slot of day n) = H(periodKey(n), "phoenician/v5/period")
```

and within a day `chainKey` and `messageKey` step as in `w`. A message key
is deleted when its slot has ended and the time in the table has passed.
HKDF does not run backwards, so a chain key gives no earlier message key.

A contact starts its sending chains at the slot of its own derivation and
keeps no sending key of an earlier slot. The peer may have derived before it
and sealed messages at once. So the receiving chains also keep the keys of
the slots before the derivation whose time in the table has not passed (6,
24 and 7 slots, none before the origin). They are deleted by the same rule,
and no older key can be computed from the record. Someone who reads the
record while they are held can open what the peer sealed in those slots.
A device that protects the message keys it holds under keys of its own (next
paragraph) keeps the same receiving keys, each under the device key of its
own slot.

**The pending seed.** A device may seal the message keys it holds under
keys of its own, one per slot, which it deletes at the slot's deadline. If
such a device key cannot be read at the moment of the derivation ("not
now", for example a locked key store), the chains cannot be started yet.
The contact then keeps the two roots and the time of the derivation as its
*pending seed*. It can neither send nor open a message in that state. When
the device keys can be read, the chains are started from the stored time and
give the same keys as they would have at once, and the pending seed is
erased. At its first check after 7 days the host gives up: it erases the
pending seed and makes a new identity (§10.2). A device that is off or
locked keeps the roots until that check. *Seeded* below means that the chains have
been started.

## 6. Hash, KDF and MAC domains

Every use of SHA-384 in this format, with its input layout:

| Use | Function | Input | Input bytes | Output kept |
|---|---|---|---|---|
| KEM key hash | SHA-384 | ML-KEM-1024 public key | 1,568 | 48 (`kemKeyId`: first 8) |
| Ciphertext hash | SHA-384 | ML-KEM-1024 ciphertext | 1,568 | 48 |
| Transcript | SHA-384 | `0x06 ‖` two key hashes `‖` two ciphertext hashes | 193 | 48 |
| Roots and `Kc` | HKDF-SHA-384 | info `"phoenician/v6" ‖ …` | 255 (info) | 96 |
| Reply tag | HKDF-SHA-384 | info `"phoenician/v6/reply" ‖ …` | 357 (info) | 48 |
| Confirmation tag | HMAC-SHA-384 under `Kc` | `"phoenician/v6/confirm" ‖ role ‖ …` | 264 | 48 |
| Safety number v3 | SHA-384 | `"phoenician/safety/v3" ‖ first ‖ second` | 310 | 24 |
| Seal v2 key | SHA-384 | `… ‖ "phoenician/seal/v2 MLKEM1024-P384-SHA384"` | 314 | 32 |
| Seal recipient fingerprint | SHA-384 | point `‖` KEM key | 1,665 | 16 |
| Device card fingerprint | SHA-384 | point `‖` KEM key `‖` label `‖` purpose JSON | 1,665 + | 16 |

**Labels are raw, and still unambiguous.** A common rule is that every
label be terminated or length-prefixed. The code keeps raw labels and meets
the rule's purpose by argument: the encodings are injective for these
reasons.

- Every label is printable ASCII (0x20 to 0x7E), and in every input that
  starts with a label the next byte is 0x04 (a point's first byte) or a role
  byte 0x01 or 0x02, which cannot occur in a label. So the label ends at the
  first non-printable byte, and `"phoenician/v6"` (followed by 0x04) cannot
  be read as a prefix of `"phoenician/v6/reply"` (followed by `/`).
- Every field after a label has a fixed length, so the rest of each input
  splits one way only.
- Seal v2's label follows a 274-byte fixed-length prefix
  (32 + 48 + 97 + 97), as in LAMPS.
- The device card fingerprint has no domain label and two variable-length
  fields: the 1,665-byte fixed prefix, then the label (an environment
  variable name, `[A-Z_][A-Z0-9_]*`), then the purpose as a JSON array,
  which starts with `[`. A label cannot contain `[`, so the first `[` after
  the prefix splits the input one way only.
- Inputs without a label (the key, ciphertext and transcript hashes) are
  told apart by length (1,568 against 193 bytes) and by the transcript's
  leading 0x06; the key and ciphertext hashes share a length but hash
  different kinds of object of one length, and both are used only as
  fixed-position fields of larger inputs.
- HKDF and HMAC uses are separated from the plain hashes by construction,
  and from each other by key: the HKDFs take secret IKM, the HMAC takes
  `Kc`.

**The rule for a later label:** a label is followed by a byte outside 0x20
to 0x7E, or sits at a fixed offset of a fixed-length input, or is followed by
a field that starts with a byte the label's alphabet cannot contain.

**What stays SHA-256.** SHA-384 covers the handshake, safety number v3,
seal v2 and the HKDFs of sealed files. These stay SHA-256:

- the message chains: HKDF-SHA-256 in `js/lib/chain.js` over 32-byte roots
  (§5.1);
- the keys a device seals its held message keys with (`js/lib/chain.js`),
  and the older ring, a set of random keys per slot, with the masks it makes
  for held message keys and for the keys of expiring files
  (`js/lib/ring.js`, `vault.js#maskKey`) and the seal over that ring
  (`js/lib/sealedRing.js`), all HKDF-SHA-256;
- the keys of the fixed-size container and its rooms
  (`js/lib/container.js`, `js/lib/room.js`): HKDF-SHA-256, HMAC-SHA-256 and
  SHA-256;
- the PIN or passphrase that unlocks a profile (`js/lib/kdf.js`):
  PBKDF2-SHA-256, followed in newer records by Argon2id and HKDF-SHA-256;
- the pseudonym (`derivePseudonym`, `js/lib/phoenician.js`, SHA-256);
- backups' PBKDF2-SHA-256 (`js/lib/crypto.js`);
- non-key hashes of other features (reaction targets, mirror lists, message
  and part ids, the release key's fingerprint);
- the legacy forms kept for old inputs: safety number v2 (§11), seal v1
  (§12.5) and the sealed files that alpha version 0.9.0 wrote (slot kinds 1
  and 2, body kind 2), which stay readable with no end date.

The sealed file format (`PHV1`, `js/lib/vault.js`) derives with SHA-384 the
vault slot's wrap key, the recipient body key, the chunked body key and the
mask that a device's deadline key makes for an expiring file (not the older
ring's mask above), under slot and body kinds of their own. This document
covers that format only as far as seal v2 fills its recipient slot.

## 7. The reply tag and the confirmation tag

The side that encapsulates before it can derive cannot know the roots yet.
It sends a *reply tag*. A side that has derived sends its ciphertext again
with a *confirmation tag*. A ciphertext record carries exactly one of them,
named by its flag.

The property the confirmation tag gives is *key confirmation*: a side that
accepted the peer's confirmation knows that the peer derived the same roots
over the same transcript. §13 calls this property I-3.

### 7.1 Reply tag

```
replyTag = HKDF-SHA-384(ecdh ‖ ss_sent,
                        "phoenician/v6/reply" ‖ point_sender ‖ point_receiver
                        ‖ kemKeyHash_sender ‖ kemKeyHash_receiver ‖ SHA-384(ct_sent),
                        48)
```

`ss_sent` and `ct_sent` are the secret and ciphertext the sender
encapsulated to the receiver; the sender comes first, as in the model. The
reply tag is not key confirmation: it proves knowledge of the static ECDH
secret and of the encapsulated secret, so an attacker without an EC private
key cannot forge it. An attacker who holds the sender's EC private key (a
quantum attacker) can; the result is a failed contact, not disclosure (§13,
"The forged reply tag"; vector `forgeries.shorReply`).

Every secrecy, agreement, erasure and key confirmation guarantee in this
document holds only for a pair that compared the safety number: each lemma
behind them is conditioned on the model's `Compared` event (§13).

### 7.2 Confirmation tag

```
confirmTag(role) = HMAC-SHA-384(Kc, "phoenician/v6/confirm" ‖ role
                                    ‖ point_lower ‖ point_higher ‖ transcript)
role = 0x01 for the lower side's tag, 0x02 for the higher side's
```

Each side computes its own tag and the tag it expects from the peer
(`expectedConfirmTag`), keeps both, and erases `Kc` before the derivation
returns. `Kc` is never in a contact record.

### 7.3 Who checks what

From the model's rules (`formal/v6.spthy`; the wording follows the rules on
each path):

- **Offered, a reply arrives** (`Apply_reply_when_offered_as_lower/higher`):
  decapsulate, check the reply tag, then derive. A mismatch is
  `CORRUPT_REPLY`; the record is unchanged and nothing is derived, so the
  next addressed ciphertext decapsulates again.
- **Offered, a confirmation arrives**
  (`Apply_confirmation_when_offered_as_lower/higher`): decapsulate, derive,
  and keep the result only if the tag equals the peer's expected
  confirmation tag. A mismatch is `CORRUPT_REPLY`, nothing is seeded and the
  record is unchanged.
- **A ciphertext before the offer** (`Apply_ciphertext_when_new`, then
  `Apply_offer_when_awaiting_offer_as_lower/higher`): decapsulate and hold
  the secret and the reply tag unchecked; when the offer arrives, check the
  held tag before encapsulating. A mismatch is `CORRUPT_REPLY`; the contact
  keeps its seed and the held ciphertext and stays stuck until a new
  identity: it holds a received ciphertext, so it decapsulates no other. On
  this path the seed *is* used before the tag is checked: "the seed is used
  only when the tag matches" is true of seeding on both paths and of
  derivation on the offered path, not of decapsulation here.
  **This is a one-record denial of service.** Anyone who can deliver a
  ciphertext to a new contact before the peer's offer, addressed to the
  contact's key id (which its published offer gives away), puts the contact
  in this state; the peer's real offer then fails its tag check. No secret
  is affected. The exit is a new identity (§10.2), and the host makes it: it
  replaces the identity, sends the new key and shows the user one notice, at
  most once per contact in 24 hours. A further failure in that time counts
  toward the host's limit on corrupt replies (below). Without the bound,
  every injected ciphertext would make another new key.
- **A confirmation to a contact that holds nothing of the peer**: no rule in
  the model; `CORRUPT_REPLY` without a decapsulation.
- **A derived side** compares any confirmation it receives with the tag it
  expects and reports `confirmed` or `mismatch`
  (`Check_confirmation_when_seeded`, `Flag_confirmation_mismatch`); it
  changes nothing either way and ignores replies. What a mismatch shows is
  the engine's decision.

Every check comes after the decapsulation. A refused ciphertext leaves the
record unchanged, so refused ones repeat: core sets no bound on them; the
bound is the host's. The host allows three corrupt replies per contact in 24
hours. After that it drops further ciphertexts for the contact, the real
peer's included, until the window passes. It keeps that count, and the time of the last identity it replaced by
itself, in memory for one app run, so a restart resets both. A ciphertext
made for another key decapsulates to ML-KEM's implicit-rejection secret and
fails the tag check like any forgery (`implicit_rejection_is_caught`).

### 7.4 The tag against SP 800-227 §4.4.1

SP 800-227 §4.4.1 (p. 21) gives the key-confirmation input as
`MAC_Data = KC_Step_Label ‖ ID_P ‖ ID_R ‖ Eph_P ‖ Eph_R ‖ Extra_P ‖ Extra_R`.
The decapsulator's ephemeral data is its encapsulation key if that key is
ephemeral; otherwise it "shall be a nonce" at least as long as the targeted
security strength. §4.4 (p. 20) says key confirmation "can be accomplished
in a variety of other ways" and "makes no statement as to the adequacy of
other methods".

**The handshake does not follow §4.4.1's format.** It uses one of the other
methods, on whose adequacy NIST makes no statement, so the tag is argued
here. Field by field:

| SP 800-227 `MAC_Data` | Confirmation input here |
|---|---|
| `KC_Step_Label` (names the step and direction) | `"phoenician/v6/confirm" ‖ role`: one label for the protocol and the step; the role byte names whose tag it is, so a tag cannot be reflected |
| `ID_P`, `ID_R` (the parties) | `point_lower ‖ point_higher`: the parties are their per-contact EC keys, in byte order rather than provider/recipient order; the role byte restores the direction |
| `Eph_P`, `Eph_R` (the ephemeral values, for a KEM the ciphertext) | both ciphertexts, through `SHA-384(ct_lower)` and `SHA-384(ct_higher)` in the transcript; both sides are encapsulators and decapsulators at once |
| `Extra_P`, `Extra_R` (optional context) | both KEM key hashes and the version byte 6, in the transcript |
| Nonce (shall, for a non-ephemeral decapsulation key) | none |
| MAC key: derived with the shared secret, used only for confirmation and destroyed | `Kc` is the last 32 bytes of the root HKDF, used for the two tags only, zeroed before the derivation returns |

**Freshness without a nonce.** NIST's nonce makes the MAC input of each key
establishment unique when one decapsulation key serves many of them, so a
tag from an earlier run cannot be replayed into a later one. The handshake
gets that uniqueness elsewhere:

1. **Each verifier's own fresh encapsulation is in the tag.** Both sides
   encapsulate. A side's own ciphertext comes from a fresh 32-byte ML-KEM
   message that side just chose; its hash enters the transcript and its
   shared secret enters the IKM from which `Kc` is derived. So every
   confirmation tag a side checks binds a value that side chose in this
   exchange, which is the job NIST's nonce does: a tag from another
   exchange, even between the same identities, is under another `Kc` over
   another transcript. The exception is rollback: a side restored from an
   older copy holds the ciphertext it chose then, and an old tag can match
   again (§13, the rollback configurations; §9).
2. **Replays are bounded by the state rules.** A replayed confirmation to a
   derived side changes nothing; one to an offered side must decapsulate
   under that side's seed and match a tag under a `Kc` derived from that
   side's own fresh ciphertext; one addressed to an older identity is
   `STALE_REPLY` by its `to` field.
3. **At most one accepted decapsulation per identity.** A contact
   identity's KEM seed decapsulates while the contact holds no received
   ciphertext, and the derivation erases the seed (§9). A refused ciphertext
   (`CORRUPT_REPLY`, a refused confirmation) leaves the record unchanged and
   the next one decapsulates again, bounded only by the host (§7.3). What
   the model states is `no_decapsulation_after_derivation`: no
   decapsulation after the derivation unless the side stepped back. A key
   change mints a new identity (§10). Our reading is that the key is
   ephemeral in effect, since it serves one accepted key establishment. By
   NIST's terms it is static: it is published ahead of time, the offered
   state has no time limit (§9), and backups carry it (§9). This item
   supports item 1; it does not place the handshake in NIST's no-nonce case.
4. **The model checks replay**, including replay after a one-commit state
   rollback: `confirmation_implies_peer_derived` holds with no flag,
   KEYCHANGE, CONFIRMFIRST, REJECTION and both forms of state rollback, with
   the excuses listed in §13 (which also names the configurations).

The nonce form would cost a field in every record. The tag was kept as
designed for the reasons above.

## 8. The state machine

A contact is in one of four states (`handshakeState`, `js/core/contact.js`):

| State | Holds | Left by |
|---|---|---|
| new | own identity only | taking an offer (→ offered) or a ciphertext to its key (→ awaiting offer) |
| awaiting offer | the decapsulated secret, the ciphertext hash and the unchecked reply tag | the peer's offer: check the held tag, encapsulate, derive |
| offered | the peer's keys, own ciphertext, own secret and own reply tag; or, once derived, the roots held as the pending seed (§5.1) | a reply or confirmation to its key: §7.3; a derived contact leaves it when the pending seed is seeded |
| complete | the peer's keys and both chains seeded (`fsSend` and `fsReceive`) | a key change (§10) |

`handshakeState` is `complete` only when the chains are seeded: a derived
contact whose roots wait as the pending seed (§5.1) reports `offered`,
though it has derived and erased.

The rules, in the order `applyHandshakePayload` applies them to one payload
(an offer and a ciphertext may arrive together):

1. **Offer.** Refuse the own key (`OWN_KEY`) and an off-curve point
   (`INVALID_EC_KEY`). If the contact already holds a peer key and the
   offer's EC point or KEM key differs from it, it is a key change (§10);
   the same offer again is a no-op. If it holds no peer key, the
   regenerated-side rule (§10.2) may refuse it as `STALE_OFFER`; otherwise
   take the key, encapsulate to it and compute the own reply tag. If an
   unchecked reply tag is held (awaiting offer), check it first: a mismatch
   is `CORRUPT_REPLY`.
2. **Ciphertext.** A `to` that is not the own key id is `STALE_REPLY` when
   no offer came with it, and ignored when one did. A derived contact
   compares a confirmation (§7.3). A contact that has not received a
   ciphertext decapsulates; a confirmation to a contact holding no peer key
   is `CORRUPT_REPLY` without a decapsulation. A contact that has received
   one and not derived (awaiting offer) ignores a second ciphertext to its
   key, whatever it carries.
3. **Derive** when the contact holds the peer key and both secrets and has
   not derived: the key schedule of §5, then the checks of §7.3, then the
   derivation patch (§9).

Every refusal leaves the record unchanged. A side answers with its offer
(reply wanted while it has received no ciphertext) and, once it has
encapsulated, its ciphertext with the reply tag, or after deriving the
confirmation tag. Three orders complete, each covered by a vector flow and
an exists-trace lemma: three transfers (`exec_three_transfers`), crossed
offers (`exec_crossed_offers`) and the ciphertext before the offer
(`exec_ciphertext_before_offer`); a lost last transfer is
`exec_lost_last_transfer` (§9).

## 9. Erasure at derivation

The property of this section is that a contact's record, read after the
exchange, gives neither the roots nor the secrets that made them. The lemma
names call it `k2`, and the text below calls it K2.

**The erase point.** The patch that derives the roots sets `myKemSeed`,
`myPrivateKey`, `myKemSecret`, `theirKemSecret`, `myReplyTag` and
`theirReplyTag` to null, in the same patch as the seeding, or as the pending
seed when the chains cannot be started yet (§5.1). `Kc` and the ECDH secret
are zeroed inside the derivation. The derivation, not the seeding, is the
erase point the model proves K2 for. A derived contact keeps its public
keys, its own ciphertext and confirmation tag (to send again) and the tag it
expects. It never decapsulates again, unless it is restored from an older
copy.

**What K2 gives.** Records read after both sides seeded give no root
(`k2_forward_secrecy`) and no encapsulated secret (`k2_encapsulated_secrets`);
`k2_forward_secrecy` is falsified on the model of format 5
(`formal/v5.spthy`), so it is not vacuous. K2 is stated on the root: a
seeded record holds the chain state, and the model does not show that the
chain state itself stays secret.

**K2 holds only once both sides are seeded.** Both K2 lemmas require both
sides seeded. In `exec_lost_last_transfer` A seeds and B never derives; B's
offered record still holds its seed, EC private key and held secret, which
with a recording give A's roots. No lemma states K2 for one side alone, and
none is contradicted. There is **no limit on the offered state**: an offer,
its seed and its held secret stay until the peer's ciphertext arrives. The
pending seed's 7 days do not cover it; that limit erases a derived root.
What closes the window in practice is the host. A side sends its last
transfer again each time the contact becomes reachable, until it knows that
the peer has derived: a confirmation from the peer that matches, or the
first message from the peer that opens. A side that derives on a
confirmation sends its own confirmation back once. So a lost last transfer
is repeated, and the peer derives and erases.

**Further limits of K2.**

- K2 holds only for contacts **never restored** from an older copy: both K2
  lemmas excuse a side that stepped back, and `k2_window_step_back` (found
  in its pinned form) shows the window a rollback reopens.
- The model has **no step back from seeded to the pending seed**; no claim is
  made after one. In the code no path reverts a committed seeding; a lost
  uncommitted seeding re-seeds to identical chains.
- **Before seeding**, a pending root is readable from its record
  (`k2_window_pending_seed`).
- **Backups are outside K2.** `exportEncryptedBackup` (`js/lib/store.js`)
  writes each contact without its record of messages already seen, and with
  its chains no longer sealed or masked by the device's keys. Held message
  keys the device can no longer open are left out. It keeps the rest: a
  contact that has not derived exports its KEM seed, EC private key
  and any held secret, and one held as a pending seed exports its roots
  (`pendingSeed`). A backup taken before both sides
  derived, with a recording, gives the roots. The backup passphrase protects
  it; K2 does not.
- Dropping a field is not secure deletion from flash or old copies.

## 10. Key change

### 10.1 The accept mints a new own identity, and the prompt shows no number

An offer whose EC point or KEM key differs from the one a contact holds is
a key change; the same offer again changes nothing. Without the user's
accept, `applyHandshakePayload` returns an empty patch and a `keyChange`.
Accepting mints a new own identity in the same patch, whether the contact
had erased or not, and encapsulates to the new key: every identity is used
with one peer key (`Accept_key_change` in the model). Keeping the own keys
on an unerased contact let two attacker-driven prompts leave a compared pair
on different roots with no key revealed.

So the own half of the safety number changes too, and no number computed
at the prompt is the number compared afterwards. **The prompt shows no
number.** After the accept and the new exchange, the app shows the new
60-digit number (§11), computed with both new keys, as the one to compare,
and the contact stays unverified until it is compared. Core returns
`keyChange: { theirPublicKey }` with no number. The vectors give only the
number compared after the accept (`keyChange.derivation.safetyNumber`).

### 10.2 The side that made a new key waits for a ciphertext

`regenerateContactIdentity(contact)` marks the new identity with
`regeneratedFrom: { publicKey, kemKeyHash }`, the peer keys it replaced
(each null when it held none or a key of an older format; called without a contact, both
null: the *strict* marker). While the mark is set, the contact takes a peer
offer only:

- with a ciphertext addressed to its own KEM key, in the same payload or
  before it (awaiting offer); or
- as a bare offer that wants a reply, when the marker holds a replaced key
  and the offer's EC and KEM keys both differ from it (the reply-wanted
  exception, which keeps "both sides made a new key" and "the peer removed
  and re-added the contact" working: without it two sides that both made a
  new key would each wait for the other's ciphertext forever).

Any other offer is `STALE_OFFER` and nothing changes: the replaced key, an
offer with a ciphertext to another of our keys, one that wants no reply, or
any bare offer to a strict marker. Its text gives an exit for the case where
the advice cannot work (two strict markers): "That key is from before you
made your new key. Send them your new key and add the one they send back. If
that keeps failing, remove the contact and add it again." The mark clears in
the patch that takes an offer or a ciphertext. An accepted key change,
`mintContactIdentity` and the upgrade of a contact from an older format
leave it null. When the store wipes a contact and makes it anew, which must
keep no history of the peer, it passes no contact: a strict marker. Vector:
`keyChange.staleOffer`.

The model has no such rule. The rule only removes transitions, so every
all-traces lemma of the model also holds for the model restricted by the
rule; the key-change sanity run `exec_key_change` (§13, "Carried rows"; witness
`exec_key_change_path`) is a run the rule lets through.

### 10.3 The loops the rule leaves open, and the engine rules that end them

None of these touches a secret; each is liveness and trust. A marker is the
`regeneratedFrom` mark of §10.2, and it is strict when both its keys are
null.

- **An old first offer.** An older first offer of the peer, made before a
  key the marker holds, is taken by the reply-wanted exception; the prompts
  then alternate without end.
- **An old offer after completion.** With no marker, an old offer that
  arrives after the new exchange completed is a key-change prompt, and one
  accept starts the loop.
- **Two strict markers.** They refuse each other's bare offers forever; the
  exit is the one `STALE_OFFER` names (remove the contact and add it again).
- **A third key.** A third key's bare offer in the window (a wrong contact's
  or an attacker's) is taken; the peer's real offer then starts the loop.
- **A wrong first key.** A fresh pair that takes a wrong key first loops
  too.

Core's tests hold the first, the fourth, and the two strict markers with
their exit as current behaviour. Two strict markers keep the exit above. The
host ends the other four with two rules:

- **Replaced-key history** (for the two old offers): the host keeps the
  newest eight entries of two kinds: peer keys a contact has replaced, across
  accepts and regenerations, and keys offered in a key change the user
  refused. An entry is the first 8 bytes of a SHA-256 hash of the EC point
  and of the KEM key's hash. An offer that matches either half of an entry is
  refused as `STALE_OFFER`. The one exception is a replaced key offered to a
  contact that awaits an offer after a ciphertext to its current key (the
  lost-reply case): it goes to core, whose held reply tag then decides. A
  replayed replaced key cannot pass that tag without the key's private EC
  key. A refused key is refused in that state too: this side never took it,
  so no lost reply can be owed under it, and its holder could make a valid
  tag. A key that eight newer entries have pushed out falls to the rules of
  §10.1 and §10.2.
- **The bounded rule** (for the third key and the wrong first key): after
  one accepted key change, a second key change before any completed exchange
  is not prompted. The app says once that the contact's key changed again
  before the last change finished, and asks the user to make a new key and
  to have the contact accept it by voice or in person. Every accept mints a
  new own key, so without a bound each accept hands the peer another key
  change.

## 11. Safety number v3

```
party      = point(97) ‖ kemKeyHash(48)              for each side
first, second = the two parties sorted bytewise
fingerprint = left(SHA-384("phoenician/safety/v3" ‖ first ‖ second), 24)
```

- **Digits:** 60 digits as 12 groups of five, group i the decimal of bytes
  `2i` and `2i+1` read big-endian (00000 to 65535), joined by spaces. The 12
  groups carry exactly 192 bits.
- **Glyphs:** the 24 bytes as one big-endian integer written as 44 base-22
  digits (44 is the least k with 22^k ≥ 2^192) in the alphabet U+10900 to
  U+10915, most significant first, no random offset; groups of three
  separated by spaces, the last group two.
- A collision on the number costs about 2^96 classical work (2^64 for a
  quantum collision search). The model treats the number untruncated
  (`compared_binds_both_identities`).
- v2 (40 digits, SHA-256) stays in core for apps still on format 5; an app
  on this format has no contacts of format 5.

## 12. Seal v2

### 12.1 Identity and recipient record

A seal identity version 2 is `{ version: 2, publicKey, privateKey, kemSeed }`:
a P-384 pair and an ML-KEM-1024 seed. Its recipient text is `PH4:` and the
base45 of the type-0x03 record of §4 (record version pinned in seal as 6, so
a later handshake version does not strand recipients). Its fingerprint is
`hex(left(SHA-384(point ‖ kemPublicKey), 16))`.

A *device card* names a device a file can be sealed for, together with one
command:

```
card = "PHD1:" ‖ base64(offerLen(2) ‖ recipient record ‖ labelLen(1) ‖ label
                        ‖ purposeLen(2) ‖ purpose JSON)
```

It is at most 2,600 characters. The purpose holds the token `{<label>}`
exactly once and no wildcard. A card's fingerprint adds the label and the
purpose JSON to the hash (§6).

The record's point gets §3's checks when it is parsed, not when it is first
used: the parser is synchronous, so it checks `y² = x³ − 3x + b (mod p)`
with x and y below p itself (`isP384PointV6` in `js/lib/crypto.js`), and
refuses a point off the curve as `INVALID_EC_KEY`; a device card carrying
one is `BAD_CARD`. A wrong first byte stays `NOT_PARSEABLE` in seal, as
before this check. `sealSecret` also refuses, as `INVALID_EC_KEY`, any
offer whose point WebCrypto will not import. The handshake keeps its own
check, the WebCrypto import when an offer is applied (§8).

### 12.2 Record

```
header = 0x02 ‖ kind(1) ‖ scope(1) ‖ notAfter(4) ‖ labelLen(1) ‖ purposeLen(2)
         ‖ label ‖ purpose ‖ ephemeralPoint(97) ‖ recipientKemKeyId(8) ‖ kemCiphertext(1568)
record = header ‖ nonce(12) ‖ AES-256-GCM(K, nonce, secret, aad = header)
text   = "PHS1:" ‖ base64(record)
```

`base64` here is the standard alphabet with `=` padding (RFC 4648 §4); a
text whose body does not re-encode to itself is refused. `kind` 1
(environment), 2 (file), 3 (file key); `scope` 1 (recipient) or 2 (purpose:
the purpose is the JSON of the command's tokens); `notAfter` Unix seconds or
0. The whole header is the AEAD's associated data.

The 8-byte `recipientKemKeyId` is an address: it picks the identity to open
with, and does not by itself bind the recipient's ML-KEM key (8 bytes do not
resist a second preimage). What binds the key is ML-KEM itself, which hashes
the encapsulation key into the shared secret (FIPS 203 `ML-KEM.Encaps`:
`(K, r) = G(m ‖ H(ek))`), together with the ciphertext in the AAD. The
combiner has no field for the ML-KEM key (LAMPS has none).

### 12.3 The combiner

```
mlkemSS = ML-KEM-1024 shared secret (32)
tradSS  = P-384 ECDH(ephemeral, recipient) X coordinate (48)
tradCT  = ephemeral point (97)
tradPK  = recipient point (97)
K = left(SHA-384(mlkemSS ‖ tradSS ‖ tradCT ‖ tradPK
                 ‖ "phoenician/seal/v2 MLKEM1024-P384-SHA384"), 32)
```

Every input has a fixed length, and the function checks it.

### 12.4 Why one hash call is a proper KDF here

Trail of Bits flagged SHA-256 over DH and KEM secrets as a KDF in SimpleX's
XRCP (TOB-SIMPLX-4, informational: it "is not designed to meet all of the
requirements of a proper KDF") and recommended HKDF with a transcript hash.
Seal v2's single hash call differs from that case, and has these grounds:

1. **It is LAMPS's construction with one substitution.**
   draft-ietf-lamps-pq-composite-kem-24 §3.4, "KEM Combiner Function":
   `ss = SHA3-256(mlkemSS ‖ tradSS ‖ tradCT ‖ tradPK ‖ Label)`, no counter, no
   length prefix, label `MLKEM1024-P384` for `id-MLKEM1024-ECDH-P384-SHA3-256`;
   every input fixed-length (§3.3, §9.2). Seal v2 changes the hash (SHA-384
   truncated to 256 bits, because the CNSA 2.0 FAQ v2.2 rules out SHA-3 as a
   KDF) and the label (its own, so a seal key cannot be mistaken for a
   LAMPS key). Unlike XRCP's, it also binds the EC ciphertext, the EC public
   key and a label. The input order was checked against the draft's text on
   2026-12-20. The precise citation: "the C2PRICombiner
   input order of draft-irtf-cfrg-hybrid-kems, as instantiated by LAMPS for
   MLKEM1024-P384, with SHA-384 truncated to 256 bits as the KDF". §9.2.4
   says the construction SHOULD NOT be applied to other combinations without
   analysis; the hash substitution rests on the premise of item 5, which is
   stated and not proved.
2. **It is SP 800-56C r2's one-step KDF**, §4.1, Option 1 (`H(x)` an
   approved hash), with `Z = mlkemSS ‖ tradSS` and FixedInfo `tradCT ‖ tradPK
   ‖ label`; LAMPS -24 §10.1 says its combiner can be certified as that KDF.
3. **SP 800-227 §4.6.2** (p. 28-30) approves a combiner built from an SP
   800-56C derivation over several shared secrets if at least one comes from
   SP 800-56A, SP 800-56B or an approved KEM, and lets it take ciphertexts
   and encapsulation keys as context through FixedInfo. It asks that the
   encoding of the inputs be chosen and fixed appropriately; here every
   input has a fixed length.
4. **The counterless form.** SP 800-56C's one-step KDF puts a 4-byte counter
   before `Z`. FIPS 140-3 Implementation Guidance D.P permits leaving it out
   when one hash call gives the whole output: `K = leftmost L bits of H(Z ‖
   FixedInfo)` with L at most the hash length. Here L = 256 ≤ 384. The
   counter is left out to match LAMPS byte for byte apart from hash and
   label.
5. **Open assumption.** LAMPS's and the CFRG C2PRI combiner's security
   argument treats the KDF as a random oracle and relies on ML-KEM's
   ciphertext second-preimage resistance (C2PRI), which is why the ML-KEM
   ciphertext can stay out of the KDF. For seal v2 the premise is that
   SHA-384 truncated to 256 bits is indifferentiable from a random oracle.
   SHA-384 is itself a truncated Merkle-Damgård hash, and chop-MD
   constructions have indifferentiability proofs with an ideal compression
   function (Coron, Dodis, Malinaud and Puniya, CRYPTO 2005). We have not
   checked what their bound gives for 128 chopped bits. This document states
   the premise and does not prove it; no formal model of seal v2 exists.

### 12.5 Opening, and v1

`openSecret` checks the key id against the identity's, then expiry and
scope, then decapsulates, derives K and opens the AEAD; any failure after the
public checks is `CORRUPT`. A version-1 record opens only with a version-1
identity through the v1 code (P-256, ML-KEM-768, HKDF-SHA-256 with
`phoenician/seal/v1`), with no end date; `sealSecret` refuses a v1 recipient
(`OLDER_VERSION`), so nothing is sealed under v1 again. No published vectors
exist for the SHA-384 form; the fixture's `seal` section is ours.

## 13. What the formal model proves, and what it does not state

The model is `formal/v6.spthy` (Tamarin 1.12.0). Its configurations: no flag;
KEYCHANGE, with accepted key changes; CONFIRMFIRST, a variant that seeds
only on a matching confirmation ("The forged reply tag" below); KEMBROKEN,
where every encapsulated secret is revealed; REJECTION, with ML-KEM's
implicit rejection; and state rollback (`-DSTEPBACK`, snapshot and token
forms). "Shor" means every EC private key may be revealed at any time. "K2"
is the erasure property of §9 and "I-3" the key confirmation property of §7.
"Every configuration" means these seven, the two forms of rollback counted
apart.

A *rollback* or *step back* is a contact restored to its state one store
write earlier, as from an older copy. The snapshot and the token form are two
ways of writing the same rollback in the model. An exists-trace lemma asks
whether a run exists; its *pinned form*, with a name in `_path`, fixes the
steps of that run so that the tool finds it sooner.

**Every secrecy, agreement, K2 and I-3 guarantee below holds only for a pair
that compared the safety number:** each such lemma has the model's
`Compared` event as a premise. A pair that never compared has none of them
against an active attacker.

| Property, with the lemma's excuses | Lemma | Verified in |
|---|---|---|
| Root secrecy against Shor, unless a seed of either side or a pending root is revealed | `root_secrecy_compared` | no flag, KEYCHANGE, CONFIRMFIRST, REJECTION, rollback |
| The tight form and KCI: only the peer's seed, the own held secret or a pending root breaks it | `root_secrecy_compared_peer_seed_only`; `kci_actor_keys_revealed_still_agrees` (exists-trace) | same; the trace in every configuration that ran it |
| The classical half: no EC key and no pending root revealed, every seed revealed | `root_secrecy_compared_classical` | every configuration, KEMBROKEN included |
| The EC half alone with the KEM broken | `root_secrecy_compared_kem_broken` | KEMBROKEN |
| Agreement after comparison, unless an EC key was revealed or a side rolled back | `agreement_compared` | every configuration |
| K2 after both seeded (on the root), unless a side rolled back | `k2_forward_secrecy`, `k2_encapsulated_secrets` | no flag, KEYCHANGE, CONFIRMFIRST, REJECTION, rollback; falsified on the model of format 5 |
| No decapsulation after the derivation, unless the side stepped back | `no_decapsulation_after_derivation` | every configuration |
| I-3: an accepted confirmation means the peer derived the same roots over the same transcript | `confirmation_implies_peer_derived`, `late_confirmation_implies_peer_derived`, helper `expected_tag_origin` | no flag, KEYCHANGE, CONFIRMFIRST, REJECTION, rollback |
| I-3, EC half: holds with no EC key revealed even with every seed revealed | `confirmation_implies_peer_derived_classical` | every configuration, KEMBROKEN included |
| The reply tag implies the peer encapsulated, unless the EC key of either side was revealed or the accepting side stepped back | `reply_tag_implies_peer_encapsulated` | every configuration |
| A substituted reply never gives a root the attacker knows | `substituted_reply_root_secret`; `substituted_reply_is_accepted` (exists-trace) | no flag, KEYCHANGE, CONFIRMFIRST, REJECTION, rollback |
| No unknown-key-share, two contacts on one device included | `no_unknown_key_share` | every configuration, KEMBROKEN included |
| A reflected secret gives no root the attacker knows, unless the EC key of either side or a pending root of either side is revealed (so not against Shor); a reflected secret is never shared or agreed on, unless a side stepped back | `reflected_secret_root_secret`, `reflected_secret_never_shared`, `reflected_secret_never_agrees` | no flag, KEYCHANGE, CONFIRMFIRST, REJECTION, rollback |
| Implicit rejection is caught: a side that decapsulated a ciphertext made for another key never derives from it, unless its seed was revealed or it stepped back | `implicit_rejection_is_caught` | REJECTION |
| KEM binding: none needed beyond IND-CCA | `kem_gives_no_binding` (exists-trace) | every configuration |
| The safety number binds both identities | `compared_binds_both_identities` (helper, `[reuse]`) | every configuration |
| Honest runs complete: three transfers, and the ciphertext before the offer | `exec_three_transfers`, `exec_ciphertext_before_offer` | no flag, KEYCHANGE, KEMBROKEN, REJECTION, rollback (snapshot; carried in the token form) |
| An honest run with crossed offers completes | `exec_crossed_offers` | every configuration (carried in the token form) |
| The last transfer can be lost | `exec_lost_last_transfer` | every configuration but CONFIRMFIRST |
| Seeding can be refused until the limit | `exec_refused_seeding_until_limit` | every configuration |
| The honest run with a confirmation before any seeding | `exec_three_transfers_and_confirmation` | CONFIRMFIRST |
| A key change is reachable | `exec_key_change_path` (witness of `exec_key_change`) | KEYCHANGE |

**The forged reply tag.** `forged_reply_tag_breaks_agreement` is found:
under Shor, an attacker forges the peer's reply tag, and Alice seeds roots
Bob does not share. Nothing leaks (the secrecy lemmas above); the contact
fails and must rotate. The revision that prevents it (seed only on a
matching confirmation, CONFIRMFIRST) is verified
(`agreement_compared_against_every_ec_key`) and was not adopted: it costs a
transfer and a longer K2 window and prevents nothing that leaks. Vector:
`forgeries.shorReply`.

**Expected failures under KEMBROKEN.** Six lemmas whose protection comes from
the KEM are falsified there: `root_secrecy_compared`,
`k2_encapsulated_secrets`, `k2_forward_secrecy`,
`late_confirmation_implies_peer_derived`, `substituted_reply_root_secret`
and `confirmation_implies_peer_derived`. With the KEM broken, Shor wins; that
is the hybrid's design.

**The record exception in I-3.** Both the pending and the seeded record
hold the tag the side expects, so I-3 holds "unless the peer's seed or the
side's own held secret was revealed, or its own pending or seeded record was
revealed before it accepted". The reader of a pending record already holds
the root. The reader of a seeded record holds the chains made from it, not
the root.

**Carried rows.** 19 exists-trace rows did not finish in an earlier run of
the model and were left out of the final runs; each has a verified witness
that keeps every conjunct of the original, so a trace it finds is a trace of the original.
They are carried, not proved anew:
`exec_key_change` (KEYCHANGE); `exec_step_back_to_offered_recovers`
(snapshot); `step_back_breaks_agreement` (snapshot, token);
`k2_window_step_back` (snapshot, token);
`exec_reflected_secret_with_peer_seed_revealed` (snapshot, token,
REJECTION); `exec_step_back_mismatch_is_flagged` (snapshot, token);
`exec_three_transfers`, `exec_crossed_offers`,
`exec_ciphertext_before_offer` (token); `forged_reply_tag_breaks_agreement`
(token, REJECTION); and `step_back_breaks_agreement_path`,
`exec_reflected_secret_with_peer_seed_revealed_path`,
`exec_step_back_mismatch_is_flagged_path` (token, superseded by their
`_token_path` forms). An unfound sanity trace cannot make a verified
all-traces lemma unsound.

**What the model does not state.**

1. **I-3's excuses are untimed.** `RevealSeed` of the peer and
   `RevealHeldSecret` of the side are excused with no time order in
   `expected_tag_origin` and the I-3 lemmas; only the own-record excuses are
   ordered. The residual is a reveal between the accept and the comparison;
   a hand argument finds no attack there, no run confirms it.
2. **Root secrecy holds "unless a pending record of either side was read"**:
   `RevealPendingSeed` is not tied to a particular root in the lemmas.
3. **K2 holds only for contacts never restored** from an older copy (§9).
4. **K2 holds only once both sides are seeded** (§9).
5. **No claim after a step back from seeded to the pending seed**; the model
   has no such rule (§9).
6. **The tag rule, on both paths**, as §7.3 words it.
7. **The rejection path logs no decapsulation**, so
   `reply_tag_implies_peer_encapsulated` says nothing about
   `Apply_ciphertext_for_another_key_when_new`; `implicit_rejection_is_caught`
   covers it, on the abstraction that only the seed holder computes the
   rejection value (in code, ML-KEM's implicit rejection).
8. **What the model abstracts:** encodings, lengths and the `to` field;
   hash strength (one abstract hash and KDF); the 2^96 collision cost of the
   safety number; the host's corrupt-reply limit; the regenerated-side rule
   (§10.2). A rollback is one commit per identity.

## 14. Test vectors

`test/fixtures/v6-vectors.json`, all byte values in lowercase hex.

**Fixed seeds.** Each identity, encapsulation and nonce is drawn from a
name, with prefix `phoenician/v6-vectors/`:

- P-384 scalar: `(SHA-384(prefix ‖ name ‖ "/ec") mod (n − 1)) + 1`, 48 bytes;
- ML-KEM-1024 seed: `SHA-512(prefix ‖ name ‖ "/kem")`, 64 bytes;
- ML-KEM encapsulation message m: `SHA-256(prefix ‖ name ‖ "/m")`, with the
  name `sender->receiver` (FIPS 203 `ML-KEM.Encaps_internal(ek, m)`);
- AES-GCM nonce: first 12 bytes of `SHA-256(prefix ‖ name ‖ "/nonce")`.

**Sections.**

- `identities`: alice, bob, aliceNext, bobNext, recipient, ephemeral: scalar,
  point, seed, KEM public key, key hash, key id.
- `handshake`: the encapsulations both ways (m, ciphertext, its hash, shared
  secret, reply tag); the derivation (ECDH, transcript input and hash, IKM,
  info, OKM, both roots, `Kc`, the confirmation input and both tags, each
  side's send and receive roots, own and expected tag, safety number); every
  record (offer with and without the reply flag, reply and confirmation
  ciphertext, each side); two `PH4:` texts and two JSON forms; and three
  flows (sequential, crossed, ciphertext first), each a list of rounds of
  `[sender, records…]` sent at once. Alice is the lower side.
- `forgeries`: a reply tag and a confirmation tag with their last bit
  changed (`CORRUPT_REPLY`), and `shorReply`: a ciphertext to Alice with a
  reply tag computed with Bob's EC private key, Alice's resulting roots and
  confirmation, which Bob refuses.
- `keyChange`: bobNext's offer to Alice's derived contact; the aliceNext and
  bobNext handshake as above, with bobNext the lower side, and the number
  they compare; and Alice's first offer, which bobNext (marker on Alice's
  key) refuses as `STALE_OFFER`. The prompt carries no number (§10.1), so the
  fixture has none for it.
- `invalid`: an offer whose KEM key has a coefficient of 3329 in its last
  encoded triple (`INVALID_KEM_KEY`, the 1,536-byte check); an offer with
  a point off the curve (`INVALID_EC_KEY`); a type-0x03 record given to the
  handshake and a type-0x01 record given to seal (`NOT_PARSEABLE` each).
- `seal`: recipient text and fingerprint, ephemeral encapsulation, both
  secrets, combiner input and key, header fields, nonce, secret, header,
  record and `PHS1:` text.

The vectors fail if the P-384 secret is truncated to 256 bits: the
48-byte `ecdh` value is given and enters the IKM, the reply tags and seal's
combiner, and the independent check shows a truncated secret gives other
roots and tags.

**Checks.**

- `test/spec/v6-vectors-independent.test.mjs` is the second implementation.
  It imports only `node:crypto` (SHA-2, HKDF, HMAC, P-384 ECDH and point
  import, AES-256-GCM) and `js/lib/vendor/mlkem.js` (the vendored ML-KEM-1024
  bundle) as primitives, never core's derivation code, and recomputes from
  this document: the seeds; the points, KEM keys, hashes and ids; both
  encapsulations and decapsulations; the reply tags; the transcript, HKDF,
  roots, `Kc` and confirmation tags; every record and its size; the `PH4:`
  base45 texts and the JSON forms; the flows' addressing; the safety numbers
  in digits and glyphs; the truncated-ECDH negative; the forged tags and the
  Shor reply; the key change's handshake and compared number; the 1,536-byte
  KEM key check, the curve check and the 0x01/0x03 types; and seal v2's
  recipient record, fingerprint, combiner, header, AES-256-GCM body and
  `PHS1:` text.
- `test/core/v6-vectors.test.mjs` checks that core reproduces the fixture:
  the generator `test/helpers/v6-vectors.mjs`, built on core's functions,
  regenerates it byte for byte; `applyHandshakePayload` driven with the
  fixture identities and encapsulation messages sends the fixture's records
  in all three flows, derives the fixture's roots and tags, erases what §9
  says, and confirms; it refuses each forgery with the record unchanged,
  takes the Shor reply and refuses its confirmation; the key-change prompt
  changes nothing, the accept mints a new own key, the key-change handshake
  gives the fixture's number, and the stale offer is refused; and
  `openSecret` opens the seal record.

Regenerate with `node test/helpers/v6-vectors.mjs > test/fixtures/v6-vectors.json`;
a change to the output is a format change.

## 15. Open assumptions and limits

- **RO premise for truncated SHA-384** in seal v2 (§12.4 item 5): assumed,
  not proved here. The chop-MD bound for 128 chopped bits is not checked.
- **The confirmation tag is not SP 800-227 §4.4.1's format** (§7.4). NIST
  makes no statement on other methods; the argument is ours.
- **The host's rules are outside the model:** the repeat of the last
  transfer (§9), the limits on corrupt replies (§7.3), the replaced-key
  history and the bounded rule (§10.3).
- **I-3's untimed excuses** and **K2 for one side alone** (§13 items 1 and
  4) are stated, not closed.
- **No outside review.** The handshake, the model and this document have not
  been reviewed by anyone outside the project.

## 16. Sources

In core's source: `js/lib/crypto.js` (`*V6`), `js/lib/kem.js`,
`js/lib/keyExchange.js`, `js/lib/chain.js`, `js/core/contact.js`,
`js/core/safety.js`, `js/lib/seal.js`, `js/lib/store.js`; and the formal
model, `formal/v6.spthy`.

Outside: FIPS 203; FIPS 180-4; RFC 2104; RFC 4648; RFC 5869; RFC 9285;
RFC 10024; RFC 9151; NIST SP 800-56A r3, SP 800-56B r2, SP 800-56C r2, SP
800-227; NIST IR 8547; FIPS 140-3 Implementation Guidance;
draft-ietf-lamps-pq-composite-kem-24; draft-irtf-cfrg-hybrid-kems; CNSA 2.0
FAQ v2.2; Trail of Bits' SimpleX review (TOB-SIMPLX-4); Coron, Dodis,
Malinaud and Puniya, "Merkle-Damgård Revisited", CRYPTO 2005.
