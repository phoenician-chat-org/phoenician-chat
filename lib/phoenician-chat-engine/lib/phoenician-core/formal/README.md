# Formal models of the contact handshake and the message layer

Symbolic models of Phoenician's handshake, and of the message layer after
it, for the [Tamarin prover](https://tamarin-prover.com). The handshake itself is
specified in [docs/v6-handshake.md](../docs/v6-handshake.md), called *the
specification* below. In this folder every `§` is a section of that document.

To see what is proved without reading a model, start at
<https://phoenician.chat/security/model/>. To check the proofs, read on. The
code these models describe is in the same commit.

| File | What it holds |
|---|---|
| [v6.spthy](v6.spthy) | The model of the handshake the app uses (format 6). |
| [v5.spthy](v5.spthy) | The model of the format before it, used by the alpha versions. It is the base `v6.spthy` extends. |
| [REPORT.md](REPORT.md) | What the results mean: what holds, what fails and why, what is open. |
| [TACTICS.md](TACTICS.md) | How the hard proofs were made to finish. |
| [DROPPED.md](DROPPED.md) | Lemmas, pins and tactics that were tried and replaced, and why. |
| [messages.spthy](messages.spthy) | The model of the message layer after the handshake: the class chains, held message keys, their deletion, sealing and opening, and a copy of an unlocked record. It starts from two fresh directional roots ("`messages.spthy`" below). |
| `claims.json`, `results.json`, `messages-results.json` | The claims on the site that link to lemmas, and the results they rest on ("Linked claims" below). |

The models are not part of `npm test`; run them by hand on Linux. Nobody
outside the project has reviewed them (§15).

## Words used here

| Word | Meaning |
|---|---|
| Alice and Bob, A and B | The two sides of one contact. In a lemma, `eA` and `eB` are their identities. |
| identity | One own key pair and one ML-KEM seed, made for one contact (§3). |
| root | The secret the handshake makes. The model has one term for the two roots of §5. |
| derive | Compute the root, and erase the secrets that made it (§9). |
| seed (verb), seeded | Start the message chains from the root (§5.1). Until then the root waits as the *pending seed*, also called the pending root. |
| seed (noun) | The 64-byte ML-KEM private key seed (§2). "Seed reveal" always means this one. |
| held secret | The KEM secret a side encapsulated itself, while its record still holds it. |
| compared | The two people compared their safety numbers (§11) and they were equal. |
| Shor | An attacker who can read every EC private key at any time, as a quantum computer could. |
| K2 | Erasure: a record read after the exchange gives neither the roots nor the secrets that made them (§9). |
| I-3 | Key confirmation: a side that accepted the peer's confirmation tag knows the peer derived the same roots over the same transcript (§7). |
| KCI | Key compromise impersonation: an attacker who holds Alice's own keys poses to her as Bob. |
| unknown key share | Two sides hold one root but disagree about who shares it. |
| reflected secret | A side's own encapsulated secret, sent back to it as if it were the peer's. |
| rollback, step back | A contact restored to its state one store write earlier, as from an older copy (§13). |
| pinned form | A lemma named `…_path` or `…_token_path`. It adds steps to an exists-trace lemma so the search ends sooner, and keeps or implies every conjunct of the original, so a trace it finds is a trace of the original. |
| witness | The verified pinned form that stands in for an original whose own search did not finish. |
| SEQDFS | Tamarin's option `--stop-on-trace=SEQDFS`: plain depth-first search that stops at the first trace. |
| reveal fix | The last change to the rules and lemma formulas. The pending and seeded records hold the tag the side expects from the peer; their reveal rules left it out until then. |

An *all-traces* lemma says something about every run; "verified" means proved.
An *exists-trace* lemma asks whether a run exists; "verified" means found. A
*reuse* lemma is a helper that every lemma after it may assume.

## Running

Versions the results below were produced with:

- tamarin-prover 1.12.0 (`tamarin-prover-1.12.0-linux64-ubuntu.tar.gz` from its
  GitHub release, SHA-256
  `201be06f469e47cff554df6ca93db8366fc2c69d70c61fcbd1370a1074b469c6`)
- Maude 3.5.1 (`Maude-3.5.1-linux-x86_64.zip` from the maude-lang GitHub
  release, SHA-256
  `72ed1ca87e3b3d0dfc6ee1436baf154bf04c45ff97d521bec040c5e8dfc8f92c`)

Unpack both and put both folders on the `PATH`; neither needs root. GraphViz
was not installed, so `tamarin-prover test` warns about `dot`; only the
interactive graph view needs it. Run the commands from the folder above this
one:

```sh
tamarin-prover --derivcheck-timeout=120 --prove formal/v5.spthy
```

The whole of `v5.spthy` takes about 230 seconds on 8 cores and stays under
12 GB. The derivation check needs more than its default 5 seconds (about 30);
with the default the run prints a well-formedness warning that is only that
timeout. One lemma: `--prove=<name>`. `v6.spthy` runs one lemma at a time
("Running v6" below).

## `v5.spthy`

The app no longer runs format 5's handshake. Some of its functions are still in
this source, others are not. The names in the code columns are those of that
code.

### Terms

| Model | Code of format 5 |
|---|---|
| `'g'^~ecSk`, `theirEc^~ecSk` (Tamarin's Diffie-Hellman theory) | P-256 key pair and ECDH |
| `kempk(seed)`, `kemenc(k, pk)`, `kemdec(ct, seed)` with `kemdec(kemenc(k, kempk(seed)), seed) = k` | ML-KEM-768 from a seed |
| `h(x)` | SHA-256: KEM key hash, ciphertext hash, transcript, safety number |
| `kdf(ikm, info)` | HKDF-SHA-256 with the zero salt |
| `kdf(k, <'v5/kem-check', h(ct)>)` | `kemCiphertextCheck`, the 8-byte check a ciphertext carried |
| `okm = kdf(<ecdh, lowerReceived, higherReceived>, <'v5', lowerEc, higherEc, h(<lowerKh, higherKh, lowerCtHash, higherCtHash>)>)` | `deriveDirectionBytes` |
| `h(<'safety/v2', first, second>)`, a party being `<ec, kemKeyHash>` | `safetyNumber`, version 2 |
| `chain(okm)` | What the seeded record keeps of the roots: `seedClassChains` |

### Rules

| Rule | Code of format 5 |
|---|---|
| `Create_contact` | `newIdentity`; the offer it sends is `myOffer` and `encodeOfferRecord` |
| `Apply_offer_when_new`, `Apply_offer_when_awaiting_offer` | `applyHandshakePayload`, offer branch: own-key check, encapsulate once; the ciphertext record it sends is `myCiphertext` |
| `Apply_ciphertext_when_new`, `Apply_ciphertext_when_offered` | `applyHandshakePayload`, ciphertext branch: one decapsulation per key, then the check |
| `Seed_as_lower`, `Seed_as_higher` | `derivationPatch`, `seedingPatch`, `messageKeyMaterial`, `deriveDirectionBytes` |
| `Show_number_as_lower`, `Show_number_as_higher` | `contactSafetyNumber`, `safetyNumber` |
| `Compare_numbers` | Two people reading their numbers to each other. No code |
| `Reveal_ec`, `Reveal_seed`, `Reveal_record` | The attacker |

The contact's state is one fact per value of `handshakeState`: `New`,
`Offered`, `AwaitingOffer`, and `PendingSeed` for the moment both secrets are
held. `!Identity` holds the EC private key and the KEM seed, which format 5
never erased. `!SeededRecord` is what the record still held after seeding,
which erased only the two KEM secrets: the EC private key, the seed and the
chains.

### What is modelled

- **One identity per contact**, any number of contacts, any number of runs in
  parallel.
- **The offer and the ciphertext record** as separate network messages. A JSON
  payload that carries both is the offer rule followed by the ciphertext rule.
- **The own-key check** as `Neq` on the EC key and on the KEM key.
- **The key-change prompt.** A contact that holds an offer has no rule that
  applies a different one, which is what happens when the user does not accept
  the change.
- **Encapsulate once, decapsulate once.** Each state fact is consumed by the
  rule that uses it.
- **The 8-byte check** as the full HKDF value. A ciphertext is accepted only
  when it decapsulates under the contact's own seed and its check matches.
- **The byte order of the two EC keys.** Each side picks "lower" or "higher"
  and logs `Less`; the restriction `byte_order_is_antisymmetric` makes every
  choice in a trace agree. The safety number sorts parties by EC key first, so
  it uses the same order.
- **The safety-number comparison** as an authentic step outside the network:
  `Compared(idA, idB, n)` is logged only when two different contacts show the
  same number `n`. The number is the untruncated hash.
- **The attacker.** Dolev-Yao on the network: it reads, drops, changes and
  sends every message. `Reveal_ec` gives any EC private key at any time (it
  stands for Shor). `Reveal_seed` gives any KEM seed at any time.
  `Reveal_record` gives a contact's whole record once it has seeded.

### What is abstracted, and why it matters

- **An accepted key change is not modelled.** It turns the state machine into
  a loop (seeded back to new), and with that loop the proofs did not finish.
  In format 5 an accepted change kept the own identity and decapsulated again
  under the same seed; no lemma here covers that, so nothing is proved about
  format 5 after an accepted key change. `v6.spthy` models the form the app has
  now, a new own identity (§10.1).
- **The KEM is an abstract public-key encryption of a fresh secret.** There is
  no key recovery from a ciphertext and no decapsulation without the seed. The
  model gives the KEM no binding property: someone who knows a secret can
  encapsulate that same secret to another key. Real ML-KEM does not allow
  that, so the attacker here is the stronger one. Implicit rejection is the
  rule not firing.
- **The roots are one term.** `okm` stands for both 32-byte roots; the split
  into send and receive follows the same order and is not modelled. The seeded
  record holds `chain(okm)`, a one-way image, for every later chain state.
  `Reveal_record` therefore outputs `chain(okm)` and never `okm`: a record
  reveal by itself does not give the roots. In format 5 the attacker reaches
  `okm` through the seed in the record. Once the seed is erased, a K2 lemma
  stated on `okm` alone holds trivially, so `v6.spthy`
  also states K2 on the two encapsulated secrets.
- **The revealed record carries only its secret fields.** The peer's key, its
  KEM key hash, the own ciphertext and the received ciphertext hash are left
  out of `Reveal_record`'s output because the attacker already has each from
  the network. With them in, the proofs did not finish.
- **`Reveal_record` exists only for a seeded contact.** Records in earlier
  states are not revealed.
- **The `to` field (8-byte KEM key id) is left out.** In the model a
  ciphertext for another key never passes the check, so the stale-reply test
  adds nothing, and the attacker can compute the field from the offer.
- **The reply-wanted flag, the record header and the three encodings** (binary,
  `PH4:` text, JSON) are not modelled; parsing is assumed correct.
- **Truncation.** The 128-bit safety number, the 8-byte check and the 8-byte
  key id are modelled untruncated. Their collision costs stay an argument
  outside the model.
- **Point validation.** Any term is accepted as a peer EC key; the code
  accepted only a point on the curve.
- **A persistent `!Peer` fact** feeds the number. Without key changes it never
  goes stale.

### Lemmas

Results of the command above (tamarin-prover 1.12.0, Maude 3.5.1):

| Lemma | Kind | Result | Says |
|---|---|---|---|
| `exec_three_transfers` | exists-trace | verified (30 steps) | An honest run completes as three transfers: B encapsulates, A encapsulates and decapsulates and seeds, B decapsulates and seeds; same roots, numbers compared, no reveal |
| `exec_crossed_offers` | exists-trace | verified (30 steps) | Both encapsulate before either decapsulates, both decapsulate before either seeds |
| `exec_ciphertext_before_offer` | exists-trace | verified (30 steps) | A receives the ciphertext record before the offer and still completes |
| `exec_lost_last_transfer` | exists-trace | verified (22 steps) | A seeds and B never receives the last transfer |
| `encapsulated_secret` | all-traces, reuse | verified (20 steps) | Helper: a secret encapsulated to an honest KEM key is known only after that contact's seed or record is revealed |
| `root_secrecy_compared` | all-traces | verified (394 steps) | Root secrecy. If A compared with B and seeded, the attacker knows A's roots only after revealing the seed or the record of A or B. Every EC key may be revealed |
| `root_secrecy_compared_peer_seed_only` | all-traces | verified (582 steps) | Root secrecy, tighter: the attacker knows A's roots only after revealing B's seed or B's record. A's own seed does not help |
| `root_secrecy_compared_classical` | all-traces | verified (1726 steps) | The classical half: with no EC key and no record revealed, A's roots stay secret even when every KEM seed is revealed |
| `root_held_only_by_compared_peer` | all-traces | verified (156 steps) | The part of agreement that format 5 has. If A compared with B and seeded roots, any contact that seeded the same roots is A or B, on the same number |
| `agreement_compared_without_substitution` | all-traces | verified (250 steps) | Agreement for an unmodified exchange. If A compared with B, both seeded, and each decapsulated the secret the other encapsulated, the roots are equal |
| `substituted_reply_breaks_agreement` | exists-trace | verified (28 steps) | Agreement in full **does not hold on format 5**. A compared pair both seed, with different roots, after the attacker replaces one reply with an encapsulation of its own; no key is revealed |
| `k2_forward_secrecy` | all-traces | **falsified, as expected** (trace of 30 steps) | K2. Roots do not stay secret when both records are revealed after both sides seeded. The trace: both records give the seeds, the seeds open the two ciphertexts seen on the network, one EC key gives the ECDH secret |

`k2_forward_secrecy` failing is the check that the model is not vacuous: the
attacker does reach the roots when the code leaves the seed in the record.
Format 6 erases the seed when it derives (§9), and the lemma of the same name
is verified in `v6.spthy`.

**Agreement.** The full property reads "if A compared with B and seeded roots
r, B seeded r or nothing". Format 5 does not have it. The model reproduces the
gap as `substituted_reply_breaks_agreement`, and states what format 5 does give
as the two lemmas above it. Neither side's roots become known in that trace
(`root_secrecy_compared`). The property as an all-traces lemma,

```
lemma agreement_compared:
  "All idA idB n okmA okmB #c #s #t.
      Compared(idA, idB, n) @ c & Seeded(idA, n, okmA) @ s & Seeded(idB, n, okmB) @ t
    ==> okmA = okmB"
```

is left out of the file: Tamarin's search for its counterexample did not end
within 21 minutes and 12 GB with the default heuristic, nor within 7 minutes
with `--heuristic=C`, `I`, `i` or `--stop-on-trace=BFS`. The exists-trace
lemma is that counterexample with the search pinned to two contacts. In
`v6.spthy` a lemma of that name is verified, with the exceptions its row
gives.

**Reveals in `root_secrecy_compared`.** Format 5 keeps the seed for good, so
here no seed or record of the pair may be revealed at all. `v6.spthy` narrows
this.

## `v6.spthy`

It models the handshake of §4 to §11: the key schedule, the two tags, the
state machine, the erasure at derivation, the key change and the safety
number. The tables name the code that each term and rule stands for;
[docs/protocol-map.md](../docs/protocol-map.md) leads the other way, from each
rule of the specification to its code, test and lemma. "Where the code and the
model differ" lists what the model leaves out or adds.

### Running v6

One lemma at a time, with the flags of the configuration it belongs to:

```sh
tamarin-prover --derivcheck-timeout=120 --prove=<lemma> [-D<FLAG> ...] formal/v6.spthy +RTS -M8G -RTS
```

| Flags | What the file then models |
|---|---|
| none | The handshake as specified: a side that accepted a reply tag seeds at once (§13, "The forged reply tag"). No key change, no rollback |
| `-DSTEPBACK` | The same, plus rollback by one store write. A rollback restores a state from a snapshot |
| `-DSTEPBACK -DTOKENS` | The same traces as `-DSTEPBACK`, with the states written another way (see "State rollback"). Not combined with `-DKEYCHANGE` or `-DREJECTION` |
| `-DKEYCHANGE` | The same as none, plus the accepted key change with a new own identity (§10.1) |
| `-DCONFIRMFIRST` | The *confirm-first variant*, which was not adopted: no side seeds before a confirmation tag matched (§13) |
| `-DKEMBROKEN` | The attacker also gets every encapsulated secret. Only `root_secrecy_compared_kem_broken` and the helpers before it are meant for this run; the lemmas that rest on the KEM are left out of it or do not hold |
| `-DREJECTION` | The same as none, plus the four rules that take a ciphertext made for another KEM key (a reply or a confirmation, as the lower or the higher side), each with the labels of its ordinary twin, and the rule that takes one before the offer: ML-KEM's implicit rejection gives `kemreject(seed, ct)`, a value only the seed holder can compute (§7.3) |

Only these seven configurations are supported. Other flag combinations are
not: the `#ifdef` blocks are written for these seven, and under some others a
lemma's copy is missing (`-DCONFIRMFIRST` with `-DKEYCHANGE` or `-DSTEPBACK`
has no `expected_tag_origin`). No run combines a key change, a rollback and
implicit rejection. In the text KEYCHANGE means the configuration
`-DKEYCHANGE`, and so on. `-DSTEPBACK` alone is the *snapshot form* of
rollback and `-DSTEPBACK -DTOKENS` the *token form*.

Reuse lemmas are assumed by every lemma after them, so a result counts only
when every reuse lemma before it is verified under the same flags.

The file sets `heuristic: I`. Neither `I` nor Tamarin's default, `s`, is
better throughout. Since the reveal fix the honest runs
(`exec_three_transfers`, `exec_crossed_offers`, `exec_ciphertext_before_offer`)
need `--heuristic=s` with no flag, `-DCONFIRMFIRST`, `-DKEMBROKEN` and
`-DREJECTION`; they name no tactic. The "Running" column of each results table
gives the options every row ran with.

Lemmas with a tactic of their own:

- `expected_tag_origin` uses `tag_record` in every configuration that has
  it. `root_secrecy_compared_peer_seed_only` uses `root_holder` under
  `-DSTEPBACK` (see "State rollback") and `secrets_first` elsewhere.
- `confirmation_implies_peer_derived` and
  `late_confirmation_implies_peer_derived` use `tag_origin`, and `forged_tag`
  under `-DKEMBROKEN`.
- `agreement_compared` and `confirmation_implies_peer_derived_classical` use
  `keys_not_chain` under `-DKEYCHANGE` and `keys_first` elsewhere; the
  classical half uses `forged_tag` under `-DKEMBROKEN`.
- `reflected_secret_root_secret` uses `root_reflected`, and
  `reflected_secret_never_agrees` and `reflected_secret_never_shared` use
  `reflected_pair`, in every configuration but `-DKEMBROKEN`.

Run these, and the lemmas after them, without `--heuristic`. Why each needed
its own: [TACTICS.md](TACTICS.md).

The `_path` lemmas name `state_first` and need plain depth-first trace
search, without `--heuristic`; so do the rows marked SEQDFS, and the token
form's pins with `token_first`, `pin_first` and `fail_first`. The
`-DREJECTION` `forged_reply_tag_breaks_agreement_path` names no tactic and
runs with `--heuristic=s` added:

```sh
tamarin-prover --derivcheck-timeout=120 --stop-on-trace=SEQDFS --prove=<lemma> [-D<FLAG> ...] formal/v6.spthy +RTS -M8G -RTS
```

### Terms of v6

The terms of `v5.spthy` stand, with these changes. The code column names
functions, and the file that declares them:

| Model | Code | Specification |
|---|---|---|
| `'g'^~ecSk`, `theirEc^~ecSk` (Tamarin's Diffie-Hellman theory) | P-384 key pair and ECDH: `generateExchangeKeyPairV6`, `deriveEcdhSecretV6` in `js/lib/crypto.js` | §1, §3 |
| `kempk(seed)`, `kemenc(k, pk)`, `kemdec(ct, seed)` with `kemdec(kemenc(k, kempk(seed)), seed) = k` | ML-KEM-1024 from a seed: `kem1024PublicKey`, `kem1024Encapsulate`, `kem1024Decapsulate` in `js/lib/kem.js` | §2, §3 |
| `kemreject(seed, ct)` (only with `-DREJECTION`) | ML-KEM's implicit rejection inside `kem1024Decapsulate` in `js/lib/kem.js` | §7.3 |
| `h(x)` | SHA-384, `sha384Bytes` in `js/lib/crypto.js`: KEM key hash, ciphertext hash, transcript, safety number | §6 |
| `kdf(ikm, info)` | HKDF-SHA-384 with a 48-byte zero salt: `hkdfSha384` in `js/lib/crypto.js` | §1, §6 |
| `kdf(ikm, <'v6/roots', info>)` and `kdf(ikm, <'v6/kc', info>)`, with `ikm = <ecdh, lowerReceived, higherReceived>` and `info = <lowerEc, higherEc, transcript>` | `deriveV6` in `js/lib/crypto.js`: one 96-byte output under the label `phoenician/v6`, split into the two roots (one term, as in `v5.spthy`) and the confirmation key `Kc`. Two labels stand for two parts of one output: knowing one part gives nothing about the other | §5 |
| `transcript = h(<'v6', lowerKh, higherKh, lowerCtHash, higherCtHash>)` | `deriveV6` in `js/lib/crypto.js`, the version byte 6 first; `lowerCtHash` is the hash of the ciphertext the lower side received | §5 |
| `mac(kc, <'v6/confirm', role, info>)`, `role` being `'lower'` or `'higher'` | `confirmationTagV6`, `deriveHandshakeV6` in `js/lib/crypto.js`: HMAC-SHA-384 under `Kc` over the label, the role byte, both EC keys and the transcript | §7.2 |
| `kdf(<ecdh, k>, <'v6/reply', senderEc, receiverEc, senderKh, receiverKh, h(ct)>)` | `deriveReplyTagV6` in `js/lib/crypto.js` | §7.1 |
| `<'offer', ec, kem>` | `encodeOfferRecord` in `js/lib/keyExchange.js`, built by `myOffer` in `js/core/contact.js`. The model leaves out the reply-wanted flag | §4 |
| `<'ciphertext', 'reply', tag, ct>`, `<'ciphertext', 'confirm', tag, ct>` | `encodeCiphertextRecord` in `js/lib/keyExchange.js`, with its flag bit and 48-byte tag, built by `myCiphertext` in `js/core/contact.js`. The model leaves out the 8-byte `to` field | §4 |
| `h(<'safety/v3', first, second>)` | `safetyNumberV3` in `js/core/safety.js`, a party being the raw EC key and the KEM key hash, sorted by those bytes; the code shows the first 24 bytes, the model the whole hash | §11 |
| `chain(root)` | What the record keeps of the roots: `seedClassChains`, `seedReceiveChains`, `seedSealedClassChains`, `seedSealedReceiveChains` in `js/lib/chain.js`; the last two when the device seals its message keys under keys of its own | §5.1 |
| `~e` | One own identity of one contact (an EC key and a KEM seed): `newIdentity` in `js/core/contact.js`. A contact that accepts a key change gets a new `~e` | §3, §10.1 |

**What is the same symbolically.** The curve (P-384) and the KEM parameter
set (ML-KEM-1024) change sizes and costs only; the model has one
Diffie-Hellman group and one abstract KEM, so no lemma depends on either.
The 192-bit number is the same truncated hash as format 5's 128-bit one,
modelled untruncated; its collision cost (§11) stays an argument outside the
model.

### Rules of v6

| Rule | Code and specification |
|---|---|
| `Create_contact` | `newIdentity`, `createContactRecord`, `myOffer` in `js/core/contact.js`; the last makes the offer it sends. The own KEM public key is stored (§3), so the own-key check never reads the seed |
| `Apply_offer_when_new` | The offer branch of `applyHandshakePayload` in `js/core/contact.js`: own-key check, then `encapsulationPatch` in the same file encapsulates once and makes the **reply tag**, because this side cannot know the roots yet (§7.1, §8) |
| `Apply_ciphertext_when_new` | The ciphertext branch of `applyHandshakePayload` in `js/core/contact.js`: it decapsulates while no ciphertext hash is stored, and a refused record stores nothing, so an offered side can decapsulate again; `decapsulationPatch` in the same file keeps the secret, the ciphertext hash and the unchecked tag; a confirmation is refused (§7.3) |
| `Apply_reply_when_offered_as_lower`, `Apply_reply_when_offered_as_higher` | `decapsulationPatch` in `js/core/contact.js` checks the reply tag; `deriveHandshakeV6` in `js/lib/crypto.js` derives and erases `Kc`; `derivationPatch` in `js/core/contact.js` **erases the seed, the EC private key and both KEM secrets** and stores the own and the expected confirmation tag; `myCiphertext` in `js/core/contact.js` then sends the own confirmation tag (§7.3, §9) |
| `Apply_confirmation_when_offered_as_lower`, `Apply_confirmation_when_offered_as_higher` | `applyHandshakePayload` in `js/core/contact.js`: no reply-tag check on a confirmation; derive, compare the confirmation tag, and go on **only on a match**; then erase as above (§7.3) |
| `Apply_offer_when_awaiting_offer_as_lower`, `Apply_offer_when_awaiting_offer_as_higher` | `encapsulationPatch` in `js/core/contact.js` checks the kept reply tag, then encapsulates; then derive and erase (§7.3) |
| `Seed_chains` | `seedingPatch`, `seedPendingContact` in `js/core/contact.js`: the first seeds at derivation, or keeps the roots as the pending seed while the device keys can't be read; the second seeds them later; the roots are zeroed (§5.1, §9). A side that accepted a reply tag seeds without waiting |
| `Seed_chains_after_own_check`, `Seed_chains_on_confirmation` (only with `-DCONFIRMFIRST`, in place of `Seed_chains`) | The confirm-first variant: a side that accepted a reply tag keeps the root pending and seeds only when the peer's confirmation tag matches. Not in the code (§13) |
| `Pending_seed_limit_fires` | The overdue branch of `seedPendingContact` in `js/core/contact.js`, with `pendingSeedOverdue` in `js/lib/chain.js`: the root is dropped, nothing is seeded (the 7-day limit of §5.1). The code also mints a new own identity there, which the model has as a separate `Create_contact` |
| `Check_confirmation_when_seeded` (not with `-DCONFIRMFIRST`), `Flag_confirmation_mismatch` (only with `-DSTEPBACK`) | `applyHandshakePayload` in `js/core/contact.js`: a side that derived compares the peer's confirmation tag with the one it stored and reports `confirmed` or `mismatch` (§7.3) |
| `Accept_key_change` (only with `-DKEYCHANGE`) | `applyHandshakePayload` in `js/core/contact.js`: an offer for another key, accepted, mints a new own identity and then encapsulates to the new offer (§10.1) |
| `Step_back_to_new`, `Step_back_to_offered`, `Step_back_to_awaiting_offer` (only with `-DSTEPBACK`) | Rollback: the contact is again in a state it held earlier, with that state's secrets (§9, §13). In the code, when the newest copy in the store fails to open, `currentByPred` in `js/lib/room.js` opens the one before it |
| `Show_number_as_lower`, `Show_number_as_higher` | `contactSafetyNumber` in `js/core/contact.js`, `safetyNumberV3` in `js/core/safety.js` (§11) |
| `Compare_numbers` | Two people reading their numbers to each other. No code |
| `Apply_reply_for_another_key_when_offered_as_lower`, `Apply_reply_for_another_key_when_offered_as_higher`, `Apply_confirmation_for_another_key_when_offered_as_lower`, `Apply_confirmation_for_another_key_when_offered_as_higher`, `Apply_ciphertext_for_another_key_when_new` (only with `-DREJECTION`) | The same code paths as their twins, with `kem1024Decapsulate` in `js/lib/kem.js` returning the implicit-rejection secret (§7.3) |
| `Reveal_ec` | Any EC private key at any time: Shor |
| `Reveal_seed` | A KEM seed, while the device holds it |
| `Reveal_record_when_new_or_awaiting_offer`, `Reveal_record_when_offered`, `Reveal_record_when_pending_seed`, `Reveal_record_when_seeded` | The contact record as the device holds it in that state (§8, §9); the fields are in the table below |
| `Reveal_encapsulated_secret` (only with `-DKEMBROKEN`) | Every encapsulated secret at any time: the KEM is broken, and the EC half carries the roots alone |

The contact's state is `handshakeState` in `js/core/contact.js` (§8) and, once
derived, whether `pendingSeed` is set. What each record holds, and so what its
reveal gives:

| State | Secrets held | Fields | Reveal gives |
|---|---|---|---|
| new, awaiting offer | EC private key, seed (and in awaiting offer the peer's secret, which the seed opens from the network) | `myPrivateKey`, `myKemSeed`; `theirKemSecret` | `<ecSk, seed>` |
| offered | EC private key, seed, the own encapsulated secret in clear | as above, and `myKemSecret` | `<ecSk, seed, k>` |
| pending seed | the root and the expected peer tag | `pendingSeed`, `expectedConfirmTag` | `<root, peerTag>` |
| seeded | chain state, and outside `-DCONFIRMFIRST` the expected peer tag for the late check | `fsSend`, `fsReceive`, `expectedConfirmTag` | `<chain(root), peerTag>`; `chain(root)` under `-DCONFIRMFIRST` |

### Where the code and the model differ

Each difference gives the model's attacker more than the code does, leaves out
a code check that refuses, or is an acceptance the model reaches by another
order of rules; none was fixed in the model, so the results stand.

- **A confirmation in the pending seed state.** The code compares a
  confirmation tag as soon as the side has derived, also while the roots wait
  as the pending seed. The model compares only after `Seed_chains`
  (`!Expected`). This is an acceptance, not an extra refusal. `Seed_chains`
  needs only `PendingSeed`, so a model run can seed just before
  `Check_confirmation_when_seeded`, and the pending state's reveal facts are
  persistent, so the seeding takes no reveal away. The code's check writes and
  sends nothing. Only `late_confirmation_implies_peer_derived` reads the
  acceptance, and it is a safety property of the run up to it.
- **Seeding at once.** When the device keys can be read, or the device does not
  seal its message keys, the code seeds in the same step as the derivation. The
  model always passes through `PendingSeed`, which allows more reveals.
- **The key change from any state.** `Accept_key_change` fires for any
  identity, also one in `new` or `awaiting offer`; the code changes keys only
  when it holds the peer's key.
- **Checks the model leaves out.** The `to` field (`STALE_REPLY`, §8), the
  reply-wanted flag and the marker of a replaced peer (`STALE_OFFER`, §10.2),
  EC and KEM key validation (§3). Each refuses a record the model accepts.
- **A new identity after the limit.** See `Pending_seed_limit_fires` above.

### The states and rules, as a chart

One identity's states (boxes) and the rules between them (arrows). Marks:
**[FLAG]** exists only with `-DFLAG`; dotted arrows are those rules.
Unmarked rules exist in every configuration, except that `-DCONFIRMFIRST`
replaces `Seed_chains` and drops `Check_confirmation_when_seeded`. The
attacker's rules and the comparison of numbers stand apart: they read the
persistent facts the states leave.

```mermaid
flowchart TD
  fr(["Fr: identity e, EC private key, KEM seed"]) -->|"Create_contact: sends the offer"| new["New<br/>EC private key, seed"]
  new -->|"Apply_offer_when_new<br/>encapsulates k, sends a reply-tagged ciphertext"| off["Offered<br/>EC private key, seed, own secret k"]
  new -->|"Apply_ciphertext_when_new<br/>a reply-tagged ciphertext first: decapsulates, keeps the tag"| awa["AwaitingOffer<br/>EC private key, seed, the peer's secret, its tag"]
  off -->|"Apply_reply_when_offered_as_lower / _as_higher<br/>decapsulates, checks the reply tag, derives"| pend["PendingSeed<br/>the root and the expected tag; seed, EC private key,<br/>both KEM secrets and Kc erased (K2)"]
  off -->|"Apply_confirmation_when_offered_as_lower / _as_higher<br/>decapsulates, derives, goes on only if the confirmation tag matches"| pend
  awa -->|"Apply_offer_when_awaiting_offer_as_lower / _as_higher<br/>checks the kept tag, encapsulates, derives"| pend
  pend -->|"Seed_chains: at once, also after a reply tag"| seeded["SeededRecord<br/>chain(root)"]
  pend -->|"Pending_seed_limit_fires: the 7-day limit"| gone["nothing: root erased"]
  seeded -->|"Check_confirmation_when_seeded<br/>the peer's tag equals the expected one"| ok["PeerConfirmed"]
  pend -.->|"[CONFIRMFIRST] Seed_chains_after_own_check: derived on a confirmation tag<br/>Seed_chains_on_confirmation: derived on a reply tag, seeds when the peer's tag matches"| seeded
  seeded -.->|"[STEPBACK] Flag_confirmation_mismatch<br/>a confirmation tag that is not the expected one"| flag["Flagged"]
  sb(["[STEPBACK] a step back, once per identity, any time after the state was held;<br/>the later state is not removed"]) -.->|"Step_back_to_offered: seed and own secret again"| off
  sb -.->|"Step_back_to_awaiting_offer"| awa
  sb -.->|"Step_back_to_new"| new
  new -.->|"[REJECTION] Apply_ciphertext_for_another_key_when_new<br/>secret = kemreject(seed, ct)"| awa
  off -.->|"[REJECTION] Apply_reply_for_another_key_when_offered_as_lower / _as_higher<br/>Apply_confirmation_for_another_key_when_offered_as_lower / _as_higher"| pend
  kc(["[KEYCHANGE] Accept_key_change: an identity e that exists<br/>and a new offer; mints identity e2"]) -.->|"e2 encapsulates and sends its offer and a reply-tagged ciphertext"| off

  subgraph enc["Two encodings of the states under [STEPBACK]"]
    snap["snapshot form, -DSTEPBACK:<br/>New, Offered, AwaitingOffer linear;<br/>a step back reads !OfferedSnapshot, !AwaitingOfferSnapshot<br/>or !EcKey with !SeedOf and makes the state again"]
    tok["token form, -DSTEPBACK -DTOKENS:<br/>!New, !Offered, !AwaitingOffer persistent;<br/>a rule that leaves a state consumes Use(e, instance),<br/>a step back makes one more token"]
  end

  subgraph att["Attacker"]
    rec["Reveal_ec: any EC private key, any time (Shor)<br/>Reveal_seed: while held, or after a step back<br/>Reveal_record_when_*: what the state holds<br/>(EC key and seed; plus k when offered; the root and the expected tag when pending;<br/>chain(root) and, outside -DCONFIRMFIRST, the expected tag when seeded)"]
    kb["[KEMBROKEN] Reveal_encapsulated_secret: every k"]
  end

  num["Show_number_as_lower / _as_higher: the v3 number from !Peer,<br/>which the rule that applies the offer makes (or Accept_key_change)<br/>Compare_numbers: two identities with one number log Compared"]
```

### How erasure is modelled (K2)

- **The device.** Each state is a linear fact that carries the secrets of that
  state (under `-DTOKENS` a persistent fact and a linear token; see "State
  rollback"). A rule that decapsulates or derives consumes it. The derive rules
  produce `PendingSeed`, which carries no seed, EC private key or KEM secret,
  so no later rule of that identity can decapsulate or derive. Lemma
  `no_decapsulation_after_derivation` states it for decapsulation.
- **The attacker.** The reveal rules read persistent copies (`!SeedOf`,
  `!HeldSecret`, `!PendingRoot`), and three restrictions cut each reveal to the
  time the device holds the value: a seed is not revealed after `SeedErased`,
  an own secret not after `SecretErased`, a pending root not after
  `PendingRootErased`. A rollback excuses the first two: the seed after any
  rollback of that identity, the own secret after a rollback to offered.
  No rule rolls back to a pending seed, so the pending root has no excuse.
- **Why not reveal rules on the linear facts.** That was the first form: a
  reveal rule that consumes the state fact and puts it back. It is a loop in
  the backward search, and with it the helper lemma on encapsulated secrets
  (`own_secret`) did not finish in 10 minutes and 9 GB.
- **A pending root that is derived twice.** After a rollback to offered the
  same root can be derived again. The restriction forbids its reveal after the
  first erase. That loses nothing: the attacker could reveal the same value
  before the first erase.
- **The seeded record** can be revealed at any time, also after a key change.
  It gives `chain(root)`, from which nothing is derived, and outside
  `-DCONFIRMFIRST` the expected peer tag.

### The accepted key change

In format 5 an accepted key change kept the own identity, which makes the
state machine a loop, and `v5.spthy` leaves it out. Format 6 mints a new own
identity (§10.1), so nothing of the old record is used again, and the loop is
gone without a bound on the number of changes:

- `Accept_key_change` creates identity `~e2` for a contact that has an
  identity `~e`, encapsulates to the offered key and logs
  `KeyChanged(~e, ~e2)`. Any number of changes per contact.
- Every lemma is stated per identity, so each holds for the identity before
  and the one after a change. A number compared before the change says
  nothing about the identity after it: its number is a different term.
- **The old identity is not removed.** Its state fact stays, so the old record
  can still act and be revealed. That gives the attacker more than the design
  does, and no lemma needs the removal.
- **The model mints on every accepted change**, also for a contact that has
  not erased yet, as §10.1 says.
- A peer's new identity, whatever made the peer replace it, is
  `Create_contact`: a seeded record holds nothing a new identity reuses.

### State rollback

- A rollback puts the device in a state it held earlier and logs
  `StepBack(~e)`, at most once per identity. §13 defines it as the state one
  store write earlier; the model lets the rollback reach any handshake state
  the identity held, which only adds traces. It has no rollback from seeded to
  the pending seed (§9).
- `Step_back_to_new` is the case where one payload carried the offer and the
  ciphertext, so one write went from new to derived.
- **Two encodings.** `-DSTEPBACK` keeps the states linear and restores them
  from persistent snapshots (`!OfferedSnapshot`, `!AwaitingOfferSnapshot`).
  `-DSTEPBACK -DTOKENS` writes them as below. Both give the same traces, so a
  lemma proved under either holds for the model; each result names the one
  that proved it.
- **How the states are written under `-DTOKENS`.** The three handshake
  states are persistent facts (`!New`, `!Offered`, `!AwaitingOffer`), and
  each rule that leaves a state consumes a linear token `Use(~e, instance)`
  that the rule entering it made. A rollback rule reads the persistent state
  and makes one more token, so the device can leave that state again with the
  secrets it held there. The instance is the identity for new, the own
  encapsulated secret for offered, and a fresh `~a` drawn on entering awaiting
  offer.
- **Why two.** In the snapshot form each rollback rule is a second source of
  every state premise, and the backward search follows both for every premise
  of every proof; when the token form was written, some exists-trace lemmas
  (`kem_gives_no_binding`) had not finished there in an hour. The token form
  gives each state premise one source, and `kem_gives_no_binding` verifies in
  about 5 minutes. But a rollback rule is then a second source of the token,
  and other lemmas (`exec_three_transfers`) finish only in the snapshot form.
- **Same traces.** A token is made exactly when the snapshot form makes the
  linear state, from the same rule with the same values, and each consumer
  reads the state and its token together. Every trace of one form is a trace
  of the other with the same action facts, apart from `StepBackTo`, which the
  rollback rules add and no restriction reads. Only the token form's two
  step-back pins read it, to name the step back to new; their originals
  don't. This is an argument, not a result of the tool. Without `-DTOKENS` the
  file is the snapshot form unchanged. The rules of `-DKEYCHANGE` and
  `-DREJECTION` use the linear states, so neither flag works together with
  `-DTOKENS`.
- **The state the device rolled back from is not removed**, and the restore
  is not tied to a derivation before it. The model therefore also allows a
  device to continue from both states. As with the key change this only adds
  traces. Lemmas whose conclusion excuses `StepBack` are coarser for it; the
  exists-trace lemmas pin the order (derive, then rollback) so their traces
  are ones a real device can produce.
- With the removal modelled (a rollback rule that consumes `PendingSeed`),
  the helper lemma did not finish in 4 minutes. Each restored state then
  carries the history of every derive rule.
- **The two helpers' tactics.** With the file's first tactics,
  `root_secrecy_compared_peer_seed_only` and `expected_tag_origin` did not
  finish under `-DSTEPBACK` in an hour. `root_holder` and `tag_record` rank the
  goals that close a branch first, and with them both verify under the file's
  restriction of one rollback per identity (`one_step_back_per_identity`), with
  no bound on the number of identities. A tactic only orders the goals: the
  rules, restrictions and lemma formulas are the same, so every lemma after
  them reuses the same statements. `root_secrecy_compared_peer_seed_only` is
  written twice (`#ifdef ... & not STEPBACK` and `& STEPBACK`) because the
  preprocessor does not nest blocks; `expected_tag_origin` has one tactic
  everywhere. The diagnosis and the tactics in full: [TACTICS.md](TACTICS.md).
- **What still does not finish.** Lemmas under `-DSTEPBACK` that are listed
  as not finished in the tables. No bounded version is claimed.

### Points of the specification the model depends on

- **Order of the keys in the reply tag.** The sender comes first (§7.1), which
  also gives the tag a direction.
- **The tag of a ciphertext that arrives before the offer.** The reply tag
  needs the ECDH secret, which needs the offer. The model keeps the tag and
  checks it when the offer arrives (§7.3). A confirmation-tagged ciphertext is
  not accepted in `new`.
- **When `Kc` is erased.** At derivation, with the own and the expected
  confirmation tag stored (§7.2). The own tag is public once sent; the expected
  tag is the peer's, which the peer sends only if it derived the same root, so
  the record reveal gives it.
- **Who sends a confirmation tag.** Every derive rule outputs one. Whether or
  not the host sends each of them (§9), the model gives it to the attacker.

### What v6 abstracts

The list under `v5.spthy` stands (KEM without binding, roots as one term, `to`
field, encodings, truncation, point validation) with these changes:

- **Reveals are per state**, see above. A revealed record still carries only
  fields the attacker does not already have.
- **The host's rules** are not modelled: the limit of three corrupt replies in
  24 hours (§7.3), the repeat of the last transfer (§9), the replaced-key
  history and the bounded rule (§10.3). A failed check is a rule that does not
  fire.
- **A seeded side that sees a tag mismatch** reports it. Outside `-DSTEPBACK`
  the model has the matching case only (`PeerConfirmed`).
- **The prompt.** Whether a key change or a new identity is the user's
  decision or automatic is the same nondeterministic step in the model.

### What each lemma says

The text is the same in every configuration that has the lemma, unless the row
says otherwise. "A pending root" is the pending root of either side. Under
`-DKEMBROKEN` six lemmas are falsified, as expected; the results table there
marks them.

| Lemma | Kind | Says |
|---|---|---|
| `exec_three_transfers` | exists-trace | An honest run completes as three transfers: B encapsulates with a reply tag, A checks it, seeds and sends its confirmation, B checks it and seeds; numbers compared, no reveal |
| `exec_crossed_offers` | exists-trace | Both offers cross; both accept a reply tag, both seed, and each sees the other's confirmation match |
| `exec_ciphertext_before_offer` | exists-trace | A receives the reply-tagged ciphertext before the offer and still completes |
| `exec_three_transfers_and_confirmation` | exists-trace | Confirm-first variant: the first seeder waits for the peer's confirmation and still completes in three transfers plus that tag |
| `exec_lost_last_transfer` | exists-trace | A seeds and B never receives the last transfer |
| `exec_refused_seeding_until_limit` | exists-trace | A accepts a reply tag, its seeding is refused until the limit of §5.1 erases the pending root; B seeded |
| `exec_step_back_to_offered_recovers` | exists-trace | A derives, B seeds, A rolls back to offered and completes again on the confirmation, seeding the same roots after it accepted it |
| `exec_step_back_to_offered_recovers_path` | exists-trace | Pinned form: adds that B accepts the confirmation between A's reply and B's seeding |
| `exec_key_change` | exists-trace | A compared pair seeds, B makes a new identity, A accepts the key change with a new own identity, the new pair seeds and compares |
| `exec_key_change_path` | exists-trace | Pinned form: four identities, one key change, and each handshake's encapsulations, accepted reply and accepted confirmation, all in one order |
| `no_decapsulation_after_derivation` | all-traces | K2 as state: once an identity derived, it never decapsulates again unless it rolled back |
| `compared_binds_both_identities` | all-traces, reuse | Helper: a compared number is the v3 number of the two identities that compared |
| `own_secret` | all-traces, reuse | Helper: a secret encapsulated to an honest KEM key is known only after that identity's seed or the encapsulator's held secret is revealed |
| `ecdh_secret` | all-traces, reuse | Helper: an ECDH secret with an honest key is known only after one of the two EC keys is revealed |
| `ec_key_names_one_identity` | all-traces, reuse | Helper: an EC public key belongs to one identity |
| `seed_revealed_before_seeding` | all-traces, reuse | Helper: a seed reveal of an identity comes before it seeds, unless it rolled back |
| `pending_root_revealed_before_seeding` | all-traces, reuse | Helper: a pending root is revealed only before its seeding, unless the identity rolled back |
| `root_secrecy_compared_peer_seed_only` | all-traces, reuse | Root secrecy, tight form, and KCI: if A compared with B and seeded, then even with every EC key and A's own seed revealed A's roots stay secret unless B's seed, A's held secret or a pending root is revealed |
| `root_secrecy_compared` | all-traces | Root secrecy: every EC key may be revealed; A's roots stay secret unless a seed of A or B or a pending root is revealed |
| `root_secrecy_compared_classical` | all-traces | The classical half: with no EC key of either side and no pending root revealed, A's roots stay secret even when every seed is revealed |
| `root_secrecy_compared_kem_broken` | all-traces | With `-DKEMBROKEN`: every encapsulated secret leaks, and the EC half alone keeps the roots secret while no EC key of either side and no pending root is revealed |
| `agreement_compared` | all-traces | Agreement: if A and B compared and both seeded, the roots are equal unless an EC key of either was revealed or a side rolled back. Format 5 has no such lemma |
| `agreement_compared_against_every_ec_key` | all-traces | Confirm-first variant: agreement holds even with every EC key revealed, unless a seed or a pending root is revealed or a side rolled back |
| `forged_reply_tag_breaks_agreement` | exists-trace | The known gap of seeding at once: with EC keys revealed (Shor) a forged reply tag makes the first seeder seed on roots the peer does not share, with no seed or record revealed and no rollback. Nothing leaks (`root_secrecy_compared`) |
| `forged_reply_tag_breaks_agreement_path` | exists-trace | Pinned form. Under `-DREJECTION` it adds that no ciphertext was rejected. In the token form it adds that A's EC key is revealed before A accepts the reply, and that both encapsulate on an offer received when new and both accept a reply |
| `step_back_breaks_agreement` | exists-trace | A rollback lets A seed a second, different root after deriving the first; the compared pair disagrees |
| `step_back_breaks_agreement_path` | exists-trace | Pinned form: adds that A encapsulates twice, once before deriving and once after the step back |
| `step_back_breaks_agreement_token_path` | exists-trace | Pinned form, token form: as `step_back_breaks_agreement_path`, with the step back to new, the second encapsulation on the awaiting-offer step, and B encapsulating on an offer received when new and seeding on a confirmation |
| `k2_forward_secrecy` | all-traces | K2: a root that a compared pair both seeded stays secret, also when both records are revealed afterwards, unless a side's seed or pending root was revealed before that side seeded, or a side rolled back. Falsified on format 5 |
| `k2_encapsulated_secrets` | all-traces | K2 for the encapsulated secrets themselves: after a compared pair both seeded, the secret A encapsulated stays secret unless B's seed was revealed before B seeded, A's held secret before A seeded, or a side rolled back |
| `k2_window_pending_seed` | exists-trace | The window K2 leaves: a pending root is readable from its record before seeding |
| `k2_window_step_back` | exists-trace | The window a rollback leaves: the restored offered state holds a secret that gives the root |
| `k2_window_step_back_path` | exists-trace | Pinned form: adds the step back to offered, A's EC key revealed with its record, and B's secret decapsulated when A derived |
| `expected_tag_origin` | all-traces, reuse | Helper: the confirmation tag a compared side expects is known only after the peer derived the same roots, or if the peer's seed or the side's held secret is revealed, or after the side's own pending or seeded record was read. Under `-DCONFIRMFIRST` the seeded record holds no expected tag, and the helper there has no excuse for it |
| `confirmation_implies_peer_derived` | all-traces | I-3: a compared side that accepted a confirmation tag knows the peer derived the same roots over the same transcript, unless the peer's seed or the side's own held secret was revealed, or the side's own pending or seeded record before it accepted. Under `-DKEMBROKEN` it fails: the attacker forges the tag the peer never sent |
| `late_confirmation_implies_peer_derived` | all-traces | I-3 for the first seeder: a matching late confirmation means the peer derived the same roots, with the exceptions of `confirmation_implies_peer_derived`. Under `-DCONFIRMFIRST` it is about the side that seeds on the peer's confirmation. Under `-DKEMBROKEN` it fails |
| `confirmation_implies_peer_derived_classical` | all-traces | The EC half of I-3: with no EC key of either side revealed, a compared side that accepted a confirmation tag knows the peer derived the same roots, even with every seed revealed, unless its own pending or seeded record was read before it accepted. It holds with the KEM broken |
| `reply_tag_implies_peer_encapsulated` | all-traces | The reply tag (§7.1): a compared side that accepted a reply tag decapsulated a secret the peer encapsulated, unless an EC key of either was revealed or the side rolled back |
| `reflected_secret_never_shared` | all-traces | Reflected secrets, tight form: a root over two secrets the side encapsulated itself is never seeded by both sides of a compared pair; nothing excused |
| `reflected_secret_root_secret` | all-traces | A's own secret sent back to it gives no root the attacker knows, unless an EC key of either side or a pending root is revealed |
| `reflected_secret_never_agrees` | all-traces | A side that seeded on its own reflected secret never shares that root with the peer it compared with, unless a side rolled back |
| `exec_reflected_secret_with_peer_seed_revealed` | exists-trace | Sanity: with B's seed revealed, the attacker reflects A's secret back to A and A seeds |
| `exec_reflected_secret_with_peer_seed_revealed_path` | exists-trace | Pinned form: adds that B's EC key is revealed and both reveals come before A decapsulates |
| `exec_reflected_secret_with_peer_seed_revealed_token_path` | exists-trace | Pinned form, token form: as `exec_reflected_secret_with_peer_seed_revealed_path`, with A encapsulating on an offer received when new and deriving when it decapsulates |
| `substituted_reply_is_accepted` | exists-trace | With EC keys revealed, A accepts and seeds on a ciphertext whose secret the attacker chose |
| `substituted_reply_root_secret` | all-traces | A substituted reply never yields a root the attacker knows, unless the peer's seed, the side's held secret or a pending root is revealed. Under `-DKEMBROKEN` it fails |
| `kem_gives_no_binding` | exists-trace | The model's KEM binds nothing: two identities decapsulate one secret. The results hold for a KEM weaker than ML-KEM, which binds its secret even when keys leak (LEAK binding) |
| `no_unknown_key_share` | all-traces | No unknown key share: two distinct identities that seed one root hold one number, naming exactly those two; no reveal excused (two contacts on one device included) |
| `kci_actor_keys_revealed_still_agrees` | exists-trace | Sanity for KCI: A's EC key is revealed, and A's seed before A seeds, and A and B still seed the same roots |
| `exec_step_back_mismatch_is_flagged` | exists-trace | The pair seeds different roots after a rollback, and A flags the peer's real confirmation tag for the peer's root |
| `exec_step_back_mismatch_is_flagged_path` | exists-trace | Pinned form: adds that A derives B's root, steps back, encapsulates again and seeds before the flag |
| `exec_step_back_mismatch_is_flagged_token_path` | exists-trace | Pinned form, token form: as `exec_step_back_mismatch_is_flagged_path`, with the same steps as `step_back_breaks_agreement_token_path` |
| `implicit_rejection_is_caught` | all-traces | A ciphertext made for another key decapsulates to a value only the seed holder can compute, and no side derives from it unless its seed was revealed or it rolled back |
| `exec_rejection_after_seed_reveal` | exists-trace | Sanity: with the seed revealed the attacker can pass the tag on a rejected ciphertext |
| `exec_three_transfers_path` | exists-trace | Pinned form, token form: adds that B and A encapsulate on an offer received when new and A does not encapsulate when it accepts the reply |
| `exec_crossed_offers_path` | exists-trace | Pinned form, token form: adds that both encapsulate on an offer received when new and neither encapsulates when it accepts the reply |
| `exec_ciphertext_before_offer_path` | exists-trace | Pinned form, token form: adds that B encapsulates when new, and that A takes the ciphertext when new and derives when the offer arrives |
| `seed_secret` | all-traces, reuse | Helper, token form: the attacker knows an identity's KEM seed only after a seed reveal of that identity |

`agreement_compared_against_every_ec_key` sits at the end of the file, after
`expected_tag_origin`, so that it can reuse that helper; it is not a reuse
lemma, so its place changes no other proof. The token form's pins sit after
every other lemma, so `seed_secret` reaches only the forged-tag pin just after
it. `exec_reflected_secret_with_peer_seed_revealed` needs no pin with no flag,
`-DKEYCHANGE` or `-DCONFIRMFIRST`: SEQDFS alone finds it. Why each pin has what
it has: [TACTICS.md](TACTICS.md); what was tried before:
[DROPPED.md](DROPPED.md).

### Results

One lemma per run, with `--derivcheck-timeout=120`, `+RTS -M8G` (two
threads) and a 1200-second limit unless "Running" says otherwise. Every row
that is not carried ran on a file with today's rules and restrictions:

- **The final runs** cover the helper `expected_tag_origin` and every lemma
  after it (under `-DKEMBROKEN`, which has no helper, the three I-3 lemmas),
  and every row whose tactic or options changed last. `results.json` has their
  date.
- **The rerun before them** covers the lemmas before the helper. The later
  edits change only the helper, the lemmas after it and tactics; the file
  preprocessed for these rows is the same.
- **12 rows** are kept from the first check of the reveal fix.

A **carried** row is an exists-trace lemma that did not finish in the runs
before the reveal fix and was not run again; its times are those of the
earlier runs. Each names the verified lemma that witnesses it: a pinned form
that keeps or implies every conjunct of the original, or, for three `_path` rows of the
token form, the `_token_path` that superseded it. [REPORT.md](REPORT.md),
"What did not finish", lists them.

"Running" gives what a row ran with beyond the defaults: the tactic the
lemma names in the file, `--heuristic=s`, SEQDFS, and the limit when the row
took longer than 1200 s. "—" is the file's heuristic `I`. Under `-DKEMBROKEN`
the falsified lemmas are the ones that rest on the KEM.

A verified all-traces lemma counts only if every reuse lemma before it is
verified under the same flags; in every table they are.

#### No flag

| Lemma | Result | Time, memory | Running |
|---|---|---|---|
| `exec_three_transfers` | verified (22 steps) | 81s, 0.7 GB | `--heuristic=s` |
| `exec_crossed_offers` | verified (26 steps) | 110s, 0.9 GB | `--heuristic=s` |
| `exec_ciphertext_before_offer` | verified (22 steps) | 80s, 0.7 GB | `--heuristic=s` |
| `exec_lost_last_transfer` | verified (12 steps) | 60s, 0.6 GB | — |
| `exec_refused_seeding_until_limit` | verified (18 steps) | 231s, 1.6 GB | — |
| `no_decapsulation_after_derivation` | verified (74 steps) | 40s, 0.4 GB | — |
| `compared_binds_both_identities` | verified (18 steps) | 40s, 0.3 GB | — |
| `own_secret` | verified (190 steps) | 60s, 0.5 GB | — |
| `ecdh_secret` | verified (128 steps) | 50s, 0.5 GB | — |
| `ec_key_names_one_identity` | verified (14 steps) | 40s, 0.3 GB | — |
| `seed_revealed_before_seeding` | verified (23 steps) | 40s, 0.3 GB | — |
| `pending_root_revealed_before_seeding` | verified (20 steps) | 50s, 0.4 GB | — |
| `root_secrecy_compared_peer_seed_only` | verified (445 steps) | 171s, 1.6 GB | `secrets_first` |
| `root_secrecy_compared` | verified (6 steps) | 40s, 0.3 GB | `keys_first` |
| `root_secrecy_compared_classical` | verified (141 steps) | 50s, 0.5 GB | `keys_first` |
| `agreement_compared` | verified (174 steps) | 60s, 0.5 GB | `keys_first` |
| `forged_reply_tag_breaks_agreement` | verified (26 steps) | 2634s, 9.6 GB | limit 3105 s |
| `k2_forward_secrecy` | verified (9 steps) | 40s, 0.3 GB | `keys_first` |
| `k2_encapsulated_secrets` | verified (20 steps) | 41s, 0.3 GB | `keys_first` |
| `k2_window_pending_seed` | verified (17 steps) | 110s, 0.9 GB | SEQDFS |
| `expected_tag_origin` | verified (82 steps) | 50s, 0.4 GB | `tag_record` |
| `confirmation_implies_peer_derived` | verified (14 steps) | 40s, 0.3 GB | `tag_origin` |
| `late_confirmation_implies_peer_derived` | verified (38 steps) | 40s, 0.3 GB | `tag_origin` |
| `confirmation_implies_peer_derived_classical` | verified (98 steps) | 40s, 0.4 GB | `keys_first` |
| `reply_tag_implies_peer_encapsulated` | verified (572 steps) | 90s, 1.1 GB | `keys_first` |
| `reflected_secret_never_shared` | verified (82 steps) | 50s, 0.5 GB | `reflected_pair` |
| `substituted_reply_is_accepted` | verified (25 steps) | 210s, 2.4 GB | — |
| `substituted_reply_root_secret` | verified (6 steps) | 40s, 0.3 GB | `keys_first` |
| `kem_gives_no_binding` | verified (10 steps) | 191s, 1.4 GB | — |
| `no_unknown_key_share` | verified (64 steps) | 40s, 0.5 GB | — |
| `kci_actor_keys_revealed_still_agrees` | verified (24 steps) | 250s, 3.0 GB | — |
| `reflected_secret_root_secret` | verified (203 steps) | 60s, 0.6 GB | `root_reflected` |
| `reflected_secret_never_agrees` | verified (422 steps) | 100s, 0.8 GB | `reflected_pair` |
| `exec_reflected_secret_with_peer_seed_revealed` | verified (41 steps) | 210s, 1.3 GB | `--heuristic=I`, SEQDFS |

#### `-DSTEPBACK`

| Lemma | Result | Time, memory | Running |
|---|---|---|---|
| `exec_three_transfers` | verified (22 steps) | 130s, 2.9 GB | `--heuristic=s`, SEQDFS |
| `exec_crossed_offers` | verified (26 steps) | 190s, 3.5 GB | `--heuristic=s`, SEQDFS |
| `exec_ciphertext_before_offer` | verified (22 steps) | 121s, 2.8 GB | `--heuristic=s`, SEQDFS |
| `exec_lost_last_transfer` | verified (12 steps) | 140s, 2.9 GB | — |
| `exec_refused_seeding_until_limit` | verified (18 steps) | 641s, 6.6 GB | — |
| `exec_step_back_to_offered_recovers` | **did not finish (timeout 3600 s)** before the reveal fix; carried (witness its `_path`) | 3602s, 12.3 GB | the earlier runs |
| `exec_step_back_to_offered_recovers_path` | verified (22 steps) | 130s, 2.3 GB | `state_first`, SEQDFS |
| `no_decapsulation_after_derivation` | verified (180 steps) | 90s, 1.9 GB | — |
| `compared_binds_both_identities` | verified (92 steps) | 100s, 2.0 GB | — |
| `own_secret` | verified (609 steps) | 370s, 3.1 GB | — |
| `ecdh_secret` | verified (399 steps) | 210s, 2.7 GB | — |
| `ec_key_names_one_identity` | verified (26 steps) | 90s, 1.7 GB | — |
| `seed_revealed_before_seeding` | verified (59 steps) | 90s, 1.8 GB | — |
| `pending_root_revealed_before_seeding` | verified (122 steps) | 110s, 2.4 GB | — |
| `root_secrecy_compared_peer_seed_only` | verified (482 steps) | 170s, 3.5 GB | `root_holder` |
| `root_secrecy_compared` | verified (6 steps) | 90s, 1.9 GB | `keys_first` |
| `root_secrecy_compared_classical` | verified (5021 steps) | 1812s, 9.1 GB | `keys_first`, limit 3600 s |
| `agreement_compared` | verified (386 steps) | 210s, 2.8 GB | `keys_first` |
| `forged_reply_tag_breaks_agreement` | verified (26 steps) | 1412s, 8.8 GB | `--heuristic=s`, limit 2682 s |
| `step_back_breaks_agreement` | **did not finish (heap 8 GB exhausted)** before the reveal fix; carried (witness its `_path`) | 3248s, 13.5 GB | the earlier runs |
| `step_back_breaks_agreement_path` | verified (24 steps) | 190s, 2.3 GB | `state_first`, SEQDFS |
| `k2_forward_secrecy` | verified (9 steps) | 90s, 1.6 GB | `keys_first` |
| `k2_encapsulated_secrets` | verified (20 steps) | 90s, 1.7 GB | `keys_first` |
| `k2_window_pending_seed` | verified (17 steps) | 290s, 3.7 GB | SEQDFS |
| `k2_window_step_back` | **did not finish (timeout 3600 s)** before the reveal fix; carried (witness its `_path`) | 3602s, 12.4 GB | the earlier runs |
| `k2_window_step_back_path` | verified (54 steps) | 151s, 2.5 GB | `state_first`, SEQDFS |
| `expected_tag_origin` | verified (314 steps) | 120s, 2.9 GB | `tag_record` |
| `confirmation_implies_peer_derived` | verified (14 steps) | 90s, 1.6 GB | `tag_origin` |
| `late_confirmation_implies_peer_derived` | verified (110 steps) | 100s, 1.9 GB | `tag_origin` |
| `confirmation_implies_peer_derived_classical` | verified (2076 steps) | 1372s, 6.3 GB | `keys_first`, limit 3600 s |
| `reply_tag_implies_peer_encapsulated` | verified (3520 steps) | 551s, 6.5 GB | `keys_first` |
| `reflected_secret_never_shared` | verified (794 steps) | 220s, 3.5 GB | `reflected_pair` |
| `substituted_reply_is_accepted` | verified (25 steps) | 160s, 3.5 GB | `--heuristic=s` |
| `substituted_reply_root_secret` | verified (6 steps) | 90s, 1.7 GB | `keys_first` |
| `kem_gives_no_binding` | verified (10 steps) | 130s, 2.4 GB | `--heuristic=s`, SEQDFS |
| `no_unknown_key_share` | verified (432 steps) | 140s, 3.4 GB | — |
| `kci_actor_keys_revealed_still_agrees` | verified (25 steps) | 411s, 6.0 GB | `--heuristic=s` |
| `reflected_secret_root_secret` | verified (1999 steps) | 381s, 6.0 GB | `root_reflected` |
| `reflected_secret_never_agrees` | verified (950 steps) | 191s, 4.5 GB | `reflected_pair` |
| `exec_reflected_secret_with_peer_seed_revealed` | **did not finish (timeout 3600 s)** before the reveal fix; carried (witness its `_path`) | 3601s, 11.8 GB | the earlier runs |
| `exec_reflected_secret_with_peer_seed_revealed_path` | verified (43 steps) | 121s, 2.3 GB | `state_first`, SEQDFS |
| `exec_step_back_mismatch_is_flagged` | **did not finish (timeout 3600 s)** before the reveal fix; carried (witness its `_path`) | 3601s, 12.3 GB | the earlier runs |
| `exec_step_back_mismatch_is_flagged_path` | verified (29 steps) | 250s, 2.5 GB | `state_first`, SEQDFS |

#### `-DSTEPBACK -DTOKENS`

| Lemma | Result | Time, memory | Running |
|---|---|---|---|
| `exec_three_transfers` | **did not finish (timeout 3600 s; then timeout 600 s with SEQDFS)** before the reveal fix; carried (witness its `_path`) | 3602s + 611s, 12.3 GB | the earlier runs |
| `exec_crossed_offers` | **did not finish (heap 8 GB exhausted; then timeout 600 s with SEQDFS)** before the reveal fix; carried (witness its `_path`) | 3058s + 601s, 11.6 GB | the earlier runs |
| `exec_ciphertext_before_offer` | **did not finish (heap 8 GB exhausted; then timeout 600 s with SEQDFS)** before the reveal fix; carried (witness its `_path`) | 2799s + 601s, 12.0 GB | the earlier runs |
| `exec_lost_last_transfer` | verified (17 steps) | 261s, 4.2 GB | `--heuristic=s` |
| `exec_refused_seeding_until_limit` | verified (25 steps) | 290s, 4.4 GB | SEQDFS |
| `exec_step_back_to_offered_recovers` | verified (26 steps) | 3203s, 21.9 GB | 16 GB heap, 4 threads, limit 3600 s |
| `exec_step_back_to_offered_recovers_path` | verified (30 steps) | 310s, 4.1 GB | `state_first`, SEQDFS |
| `no_decapsulation_after_derivation` | verified (302 steps) | 160s, 2.9 GB | — |
| `compared_binds_both_identities` | verified (44 steps) | 140s, 2.3 GB | — |
| `own_secret` | verified (338 steps) | 210s, 3.4 GB | — |
| `ecdh_secret` | verified (276 steps) | 190s, 3.2 GB | — |
| `ec_key_names_one_identity` | verified (14 steps) | 150s, 2.4 GB | — |
| `seed_revealed_before_seeding` | verified (41 steps) | 141s, 2.4 GB | — |
| `pending_root_revealed_before_seeding` | verified (250 steps) | 160s, 3.2 GB | — |
| `root_secrecy_compared_peer_seed_only` | verified (302 steps) | 180s, 3.7 GB | `root_holder` |
| `root_secrecy_compared` | verified (6 steps) | 141s, 2.2 GB | `keys_first` |
| `root_secrecy_compared_classical` | verified (2423 steps) | 680s, 6.8 GB | `keys_first` |
| `agreement_compared` | verified (1496 steps) | 441s, 6.2 GB | `keys_first` |
| `forged_reply_tag_breaks_agreement` | **did not finish (timeout 3600 s; then timeout 600 s with SEQDFS)** before the reveal fix; carried (witness its `_path`) | 3606s + 602s, 9.9 GB | the earlier runs |
| `step_back_breaks_agreement` | **did not finish (heap 8 GB exhausted; then timeout 600 s with SEQDFS)** before the reveal fix; carried (witness `step_back_breaks_agreement_token_path`) | 2528s + 601s, 11.6 GB | the earlier runs |
| `step_back_breaks_agreement_path` | **did not finish (timeout 600 s)** before the reveal fix; carried (superseded by `step_back_breaks_agreement_token_path`) | 600s, 3.5 GB | the earlier runs |
| `k2_forward_secrecy` | verified (9 steps) | 141s, 2.4 GB | `keys_first` |
| `k2_encapsulated_secrets` | verified (20 steps) | 140s, 2.3 GB | `keys_first` |
| `k2_window_pending_seed` | verified (22 steps) | 410s, 5.3 GB | SEQDFS |
| `k2_window_step_back` | **did not finish (timeout 3600 s; then timeout 600 s with SEQDFS)** before the reveal fix; carried (witness its `_path`) | 3604s + 610s, 9.9 GB | the earlier runs |
| `k2_window_step_back_path` | verified (62 steps) | 561s, 5.3 GB | `state_first`, SEQDFS |
| `expected_tag_origin` | verified (298 steps) | 180s, 3.6 GB | `tag_record` |
| `confirmation_implies_peer_derived` | verified (14 steps) | 140s, 2.3 GB | `tag_origin` |
| `late_confirmation_implies_peer_derived` | verified (74 steps) | 141s, 2.7 GB | `tag_origin` |
| `confirmation_implies_peer_derived_classical` | verified (2416 steps) | 1642s, 6.5 GB | `keys_first`, limit 3600 s |
| `reply_tag_implies_peer_encapsulated` | verified (5104 steps) | 1212s, 8.2 GB | `keys_first`, limit 3600 s |
| `reflected_secret_never_shared` | verified (1142 steps) | 341s, 4.4 GB | `reflected_pair` |
| `substituted_reply_is_accepted` | verified (29 steps) | 210s, 3.5 GB | SEQDFS |
| `substituted_reply_root_secret` | verified (6 steps) | 140s, 2.4 GB | `keys_first` |
| `kem_gives_no_binding` | verified (12 steps) | 331s, 3.6 GB | — |
| `no_unknown_key_share` | verified (228 steps) | 170s, 3.4 GB | — |
| `kci_actor_keys_revealed_still_agrees` | verified (30 steps) | 231s, 3.3 GB | `--heuristic=s`, SEQDFS |
| `reflected_secret_root_secret` | verified (1491 steps) | 320s, 6.3 GB | `root_reflected` |
| `reflected_secret_never_agrees` | verified (1734 steps) | 430s, 6.2 GB | `reflected_pair` |
| `exec_reflected_secret_with_peer_seed_revealed` | **did not finish (timeout 3600 s; then timeout 600 s with SEQDFS)** before the reveal fix; carried (witness `exec_reflected_secret_with_peer_seed_revealed_token_path`) | 3601s + 601s, 11.9 GB | the earlier runs |
| `exec_reflected_secret_with_peer_seed_revealed_path` | **did not finish (timeout 600 s)** before the reveal fix; carried (superseded by `exec_reflected_secret_with_peer_seed_revealed_token_path`) | 601s, 6.5 GB | the earlier runs |
| `exec_step_back_mismatch_is_flagged` | **did not finish (timeout 3600 s; then timeout 600 s with SEQDFS)** before the reveal fix; carried (witness `exec_step_back_mismatch_is_flagged_token_path`) | 3604s + 600s, 9.3 GB | the earlier runs |
| `exec_step_back_mismatch_is_flagged_path` | **did not finish (timeout 600 s)** before the reveal fix; carried (superseded by `exec_step_back_mismatch_is_flagged_token_path`) | 601s, 3.7 GB | the earlier runs |
| `exec_three_transfers_path` | verified (31 steps) | 171s, 3.1 GB | `token_first`, SEQDFS |
| `exec_crossed_offers_path` | verified (39 steps) | 210s, 3.6 GB | `token_first`, SEQDFS |
| `exec_ciphertext_before_offer_path` | verified (33 steps) | 190s, 3.1 GB | `token_first`, SEQDFS |
| `exec_reflected_secret_with_peer_seed_revealed_token_path` | verified (50 steps) | 190s, 3.2 GB | `token_first`, SEQDFS |
| `step_back_breaks_agreement_token_path` | verified (34 steps) | 170s, 2.8 GB | `pin_first`, SEQDFS |
| `exec_step_back_mismatch_is_flagged_token_path` | verified (38 steps) | 180s, 2.9 GB | `pin_first`, SEQDFS |
| `seed_secret` | verified (7 steps) | 140s, 2.2 GB | — |
| `forged_reply_tag_breaks_agreement_path` | verified (45 steps) | 210s, 3.4 GB | `fail_first`, SEQDFS |

#### `-DKEYCHANGE`

| Lemma | Result | Time, memory | Running |
|---|---|---|---|
| `exec_three_transfers` | verified (23 steps) | 440s, 2.6 GB | SEQDFS |
| `exec_crossed_offers` | verified (27 steps) | 630s, 3.1 GB | SEQDFS |
| `exec_ciphertext_before_offer` | verified (23 steps) | 91s, 0.7 GB | SEQDFS |
| `exec_lost_last_transfer` | verified (12 steps) | 80s, 0.8 GB | — |
| `exec_refused_seeding_until_limit` | verified (18 steps) | 591s, 4.0 GB | — |
| `exec_key_change` | **did not finish (timeout 1200 s; then timeout 3600 s with heuristic I; then timeout 600 s with SEQDFS)** before the reveal fix; carried (witness `exec_key_change_path`) | 1201s + 3602s + 601s, 12.1 GB | the earlier runs |
| `exec_key_change_path` | verified (42 steps) | 291s, 2.6 GB | `state_first` |
| `no_decapsulation_after_derivation` | verified (98 steps) | 50s, 0.5 GB | — |
| `compared_binds_both_identities` | verified (32 steps) | 50s, 0.4 GB | — |
| `own_secret` | verified (718 steps) | 130s, 1.0 GB | — |
| `ecdh_secret` | verified (2729 steps) | 671s, 2.6 GB | — |
| `ec_key_names_one_identity` | verified (30 steps) | 50s, 0.4 GB | — |
| `seed_revealed_before_seeding` | verified (35 steps) | 50s, 0.4 GB | — |
| `pending_root_revealed_before_seeding` | verified (32 steps) | 60s, 0.6 GB | — |
| `root_secrecy_compared_peer_seed_only` | verified (1067 steps) | 560s, 3.3 GB | `secrets_first` |
| `root_secrecy_compared` | verified (6 steps) | 50s, 0.4 GB | `keys_first` |
| `root_secrecy_compared_classical` | verified (333 steps) | 91s, 0.9 GB | `keys_first` |
| `agreement_compared` | verified (484 steps) | 120s, 1.1 GB | `keys_not_chain` |
| `forged_reply_tag_breaks_agreement` | verified (31 steps) | 391s, 3.5 GB | `--heuristic=s`, SEQDFS |
| `k2_forward_secrecy` | verified (9 steps) | 50s, 0.4 GB | `keys_first` |
| `k2_encapsulated_secrets` | verified (26 steps) | 50s, 0.4 GB | `keys_first` |
| `k2_window_pending_seed` | verified (23 steps) | 461s, 3.6 GB | — |
| `expected_tag_origin` | verified (114 steps) | 50s, 0.5 GB | `tag_record` |
| `confirmation_implies_peer_derived` | verified (14 steps) | 50s, 0.4 GB | `tag_origin` |
| `late_confirmation_implies_peer_derived` | verified (62 steps) | 41s, 0.5 GB | `tag_origin` |
| `confirmation_implies_peer_derived_classical` | verified (246 steps) | 80s, 0.6 GB | `keys_not_chain` |
| `reply_tag_implies_peer_encapsulated` | verified (2558 steps) | 360s, 3.2 GB | `keys_first` |
| `reflected_secret_never_shared` | verified (204 steps) | 90s, 0.7 GB | `reflected_pair` |
| `substituted_reply_is_accepted` | verified (31 steps) | 631s, 5.3 GB | — |
| `substituted_reply_root_secret` | verified (6 steps) | 40s, 0.4 GB | `keys_first` |
| `kem_gives_no_binding` | verified (10 steps) | 70s, 0.6 GB | `--heuristic=s`, SEQDFS |
| `no_unknown_key_share` | verified (144 steps) | 60s, 0.8 GB | — |
| `kci_actor_keys_revealed_still_agrees` | verified (30 steps) | 300s, 2.6 GB | — |
| `reflected_secret_root_secret` | verified (845 steps) | 130s, 1.7 GB | `root_reflected` |
| `reflected_secret_never_agrees` | verified (1088 steps) | 220s, 1.6 GB | `reflected_pair` |
| `exec_reflected_secret_with_peer_seed_revealed` | verified (46 steps) | 70s, 0.5 GB | SEQDFS |

#### `-DCONFIRMFIRST`

| Lemma | Result | Time, memory | Running |
|---|---|---|---|
| `exec_crossed_offers` | verified (28 steps) | 50s, 0.5 GB | `--heuristic=s` |
| `exec_refused_seeding_until_limit` | verified (19 steps) | 150s, 1.5 GB | — |
| `no_decapsulation_after_derivation` | verified (74 steps) | 30s, 0.3 GB | — |
| `compared_binds_both_identities` | verified (18 steps) | 30s, 0.3 GB | — |
| `own_secret` | verified (190 steps) | 51s, 0.4 GB | — |
| `ecdh_secret` | verified (128 steps) | 50s, 0.4 GB | — |
| `ec_key_names_one_identity` | verified (14 steps) | 30s, 0.2 GB | — |
| `seed_revealed_before_seeding` | verified (43 steps) | 30s, 0.3 GB | — |
| `pending_root_revealed_before_seeding` | verified (34 steps) | 40s, 0.3 GB | — |
| `root_secrecy_compared_peer_seed_only` | verified (481 steps) | 160s, 1.6 GB | `secrets_first` |
| `root_secrecy_compared` | verified (6 steps) | 30s, 0.2 GB | `keys_first` |
| `root_secrecy_compared_classical` | verified (189 steps) | 50s, 0.4 GB | `keys_first` |
| `agreement_compared` | verified (350 steps) | 60s, 0.8 GB | `keys_first` |
| `exec_three_transfers_and_confirmation` | verified (22 steps) | 90s, 1.1 GB | — |
| `k2_forward_secrecy` | verified (37 steps) | 30s, 0.2 GB | `keys_first` |
| `k2_encapsulated_secrets` | verified (80 steps) | 40s, 0.3 GB | `keys_first` |
| `k2_window_pending_seed` | verified (18 steps) | 230s, 2.7 GB | — |
| `expected_tag_origin` | verified (72 steps) | 30s, 0.3 GB | `tag_record` |
| `confirmation_implies_peer_derived` | verified (12 steps) | 30s, 0.2 GB | `tag_origin` |
| `late_confirmation_implies_peer_derived` | verified (22 steps) | 30s, 0.3 GB | `tag_origin` |
| `confirmation_implies_peer_derived_classical` | verified (96 steps) | 30s, 0.3 GB | `keys_first` |
| `reply_tag_implies_peer_encapsulated` | verified (572 steps) | 80s, 1.0 GB | `keys_first` |
| `reflected_secret_never_shared` | verified (140 steps) | 50s, 0.4 GB | `reflected_pair` |
| `substituted_reply_root_secret` | verified (6 steps) | 20s, 0.2 GB | `keys_first` |
| `kem_gives_no_binding` | verified (10 steps) | 160s, 1.3 GB | — |
| `no_unknown_key_share` | verified (88 steps) | 30s, 0.4 GB | — |
| `kci_actor_keys_revealed_still_agrees` | verified (27 steps) | 190s, 2.3 GB | — |
| `reflected_secret_root_secret` | verified (245 steps) | 50s, 0.6 GB | `root_reflected` |
| `reflected_secret_never_agrees` | verified (684 steps) | 130s, 1.0 GB | `reflected_pair` |
| `exec_reflected_secret_with_peer_seed_revealed` | verified (42 steps) | 151s, 1.2 GB | SEQDFS |
| `agreement_compared_against_every_ec_key` | verified (162 steps) | 40s, 0.6 GB | `confirmed_pair` |

#### `-DKEMBROKEN`

| Lemma | Result | Time, memory | Running |
|---|---|---|---|
| `exec_three_transfers` | verified (22 steps) | 80s, 0.7 GB | `--heuristic=s` |
| `exec_crossed_offers` | verified (26 steps) | 110s, 0.9 GB | `--heuristic=s` |
| `exec_ciphertext_before_offer` | verified (22 steps) | 90s, 0.7 GB | `--heuristic=s` |
| `exec_lost_last_transfer` | verified (12 steps) | 60s, 0.6 GB | — |
| `exec_refused_seeding_until_limit` | verified (18 steps) | 260s, 2.1 GB | — |
| `no_decapsulation_after_derivation` | verified (74 steps) | 40s, 0.4 GB | — |
| `compared_binds_both_identities` | verified (18 steps) | 40s, 0.3 GB | — |
| `ecdh_secret` | verified (128 steps) | 51s, 0.5 GB | — |
| `ec_key_names_one_identity` | verified (14 steps) | 40s, 0.3 GB | — |
| `seed_revealed_before_seeding` | verified (23 steps) | 40s, 0.4 GB | — |
| `pending_root_revealed_before_seeding` | verified (20 steps) | 40s, 0.4 GB | — |
| `root_secrecy_compared` | **falsified - found trace (31 steps)** | 731s, 5.6 GB | `keys_first` |
| `root_secrecy_compared_classical` | verified (110 steps) | 50s, 0.5 GB | `keys_first` |
| `agreement_compared` | verified (154 steps) | 60s, 0.5 GB | `keys_first` |
| `forged_reply_tag_breaks_agreement` | verified (32 steps) | 962s, 6.6 GB | — |
| `k2_forward_secrecy` | **falsified - found trace (32 steps)** | 1262s, 6.8 GB | `keys_first`, limit 2613 s |
| `k2_encapsulated_secrets` | **falsified - found trace (17 steps)** | 1011s, 6.5 GB | `keys_first` |
| `k2_window_pending_seed` | verified (17 steps) | 150s, 1.4 GB | SEQDFS |
| `confirmation_implies_peer_derived` | **falsified - found trace (32 steps)** | 60s, 0.8 GB | `forged_tag` |
| `late_confirmation_implies_peer_derived` | **falsified - found trace (32 steps)** | 70s, 0.6 GB | `forged_tag`, SEQDFS |
| `confirmation_implies_peer_derived_classical` | verified (56 steps) | 40s, 0.3 GB | `forged_tag` |
| `reply_tag_implies_peer_encapsulated` | verified (572 steps) | 100s, 1.0 GB | `keys_first` |
| `substituted_reply_is_accepted` | verified (16 steps) | 100s, 0.8 GB | — |
| `substituted_reply_root_secret` | **falsified - found trace (33 steps)** | 120s, 1.2 GB | `forged_tag`, SEQDFS |
| `kem_gives_no_binding` | verified (12 steps) | 250s, 2.1 GB | — |
| `no_unknown_key_share` | verified (64 steps) | 50s, 0.5 GB | — |
| `root_secrecy_compared_kem_broken` | verified (110 steps) | 50s, 0.5 GB | `keys_first` |

#### `-DREJECTION`

| Lemma | Result | Time, memory | Running |
|---|---|---|---|
| `exec_three_transfers` | verified (22 steps) | 140s, 0.9 GB | `--heuristic=s` |
| `exec_crossed_offers` | verified (26 steps) | 170s, 1.2 GB | `--heuristic=s` |
| `exec_ciphertext_before_offer` | verified (22 steps) | 140s, 1.0 GB | `--heuristic=s` |
| `exec_lost_last_transfer` | verified (12 steps) | 140s, 1.1 GB | — |
| `exec_refused_seeding_until_limit` | verified (18 steps) | 551s, 2.8 GB | — |
| `no_decapsulation_after_derivation` | verified (220 steps) | 100s, 0.7 GB | — |
| `compared_binds_both_identities` | verified (32 steps) | 90s, 0.6 GB | — |
| `own_secret` | verified (522 steps) | 150s, 1.2 GB | — |
| `ecdh_secret` | verified (286 steps) | 121s, 1.0 GB | — |
| `ec_key_names_one_identity` | verified (24 steps) | 80s, 0.6 GB | — |
| `seed_revealed_before_seeding` | verified (41 steps) | 91s, 0.6 GB | — |
| `pending_root_revealed_before_seeding` | verified (38 steps) | 100s, 0.7 GB | — |
| `root_secrecy_compared_peer_seed_only` | verified (896 steps) | 481s, 3.2 GB | `secrets_first` |
| `root_secrecy_compared` | verified (6 steps) | 90s, 0.6 GB | `keys_first` |
| `root_secrecy_compared_classical` | verified (207 steps) | 100s, 0.8 GB | `keys_first` |
| `agreement_compared` | verified (356 steps) | 140s, 1.1 GB | `keys_first` |
| `forged_reply_tag_breaks_agreement` | **did not finish (timeout 1200 s; then timeout 3600 s with heuristic I; then timeout 600 s with SEQDFS)** before the reveal fix; carried (witness its `_path`) | 1201s + 3601s + 611s, 12.6 GB | the earlier runs |
| `k2_forward_secrecy` | verified (9 steps) | 100s, 0.6 GB | `keys_first` |
| `k2_encapsulated_secrets` | verified (20 steps) | 160s, 0.6 GB | `keys_first` |
| `k2_window_pending_seed` | verified (17 steps) | 310s, 2.0 GB | SEQDFS |
| `expected_tag_origin` | verified (130 steps) | 90s, 0.7 GB | `tag_record` |
| `confirmation_implies_peer_derived` | verified (26 steps) | 80s, 0.6 GB | `tag_origin` |
| `late_confirmation_implies_peer_derived` | verified (74 steps) | 90s, 0.6 GB | `tag_origin` |
| `confirmation_implies_peer_derived_classical` | verified (224 steps) | 100s, 0.8 GB | `keys_first` |
| `reply_tag_implies_peer_encapsulated` | verified (1304 steps) | 220s, 2.3 GB | `keys_first` |
| `reflected_secret_never_shared` | verified (94 steps) | 110s, 0.8 GB | `reflected_pair` |
| `substituted_reply_is_accepted` | verified (25 steps) | 831s, 5.4 GB | — |
| `substituted_reply_root_secret` | verified (6 steps) | 90s, 0.6 GB | `keys_first` |
| `kem_gives_no_binding` | verified (10 steps) | 451s, 2.3 GB | — |
| `no_unknown_key_share` | verified (88 steps) | 90s, 0.8 GB | — |
| `kci_actor_keys_revealed_still_agrees` | verified (24 steps) | 431s, 3.6 GB | — |
| `reflected_secret_root_secret` | verified (339 steps) | 140s, 1.1 GB | `root_reflected` |
| `reflected_secret_never_agrees` | verified (434 steps) | 150s, 1.1 GB | `reflected_pair` |
| `exec_reflected_secret_with_peer_seed_revealed` | **did not finish (timeout 1200 s; then timeout 3600 s with heuristic I; then timeout 600 s with SEQDFS)** before the reveal fix; carried (witness its `_path`) | 1200s + 3601s + 601s, 11.8 GB | the earlier runs |
| `implicit_rejection_is_caught` | verified (157 steps) | 100s, 0.7 GB | — |
| `exec_rejection_after_seed_reveal` | verified (26 steps) | 510s, 6.1 GB | — |
| `exec_reflected_secret_with_peer_seed_revealed_path` | verified (43 steps) | 100s, 0.7 GB | `state_first`, SEQDFS |
| `forged_reply_tag_breaks_agreement_path` | verified (26 steps) | 231s, 2.4 GB | `--heuristic=s`, SEQDFS |

## What to review first

1. **The ordered excuses.** The helper `expected_tag_origin` and the three I-3
   lemmas, and the helper's own copy under `-DCONFIRMFIRST`, which has one
   excuse fewer. The counter-trace that needs the excuse is in
   [DROPPED.md](DROPPED.md), "I-3 without the own-record excuse".
2. **The reveal rules.** What each record gives ("Rules of v6").
3. **The pins and the carried rows.** Whether each witness keeps every
   conjunct of its original.
4. **The two encodings of rollback**, and the argument that they have the same
   traces ("State rollback").
5. **The tactics.** They order goals only; the KEMBROKEN traces sit at a
   search round's edge ([TACTICS.md](TACTICS.md), "Pitfalls").

What is not proved is in [REPORT.md](REPORT.md), "Open points", and in §13,
"What the model does not state".

## `messages.spthy`

The message layer after the handshake: each directional root gives three
class chains, a chain gives one message key per slot, a key is held from
before its slot until it is deleted, and a message is sealed under the
sending chain's key and opened under the receiving chain's. It is a separate
theory, not a part of `v6.spthy`: extending `v6.spthy` would re-prove every
v6 lemma in up to seven configurations. It starts where the handshake model
ends: two records that share two fresh roots (§5.1). "The join to the
handshake lemmas" below is the written argument that ties the two models; it
is not machine-checked. [docs/message-layer.md](../docs/message-layer.md) is
the written argument for the layer itself, and says what rests outside the
model.

### Running messages

One lemma at a time, with the versions under "Running":

```sh
tamarin-prover --derivcheck-timeout=120 --prove=<lemma> formal/messages.spthy +RTS -M8G -RTS
```

The file has no flags and no file-wide heuristic. The first four lemmas are
reuse helpers, two of them proved by induction; every lemma after them
assumes them, so a result counts only when the four are verified.
`message_key_known_only_after_copy` and `message_origin` use the tactic
`cursor_last`, which puts `Cursor`, `!CursorKey` and `ChainKey` goals last;
its regex matches `RevealedCursor(` too, so those goals go last as well.
Without it both ran past 30 minutes: the default order solves the `Cursor`
premise of a `Step` first, which has another `Step` as a source, and so
unrolls the chain back from the key without end. With the tactic the chain
is never unrolled: `message_key_names_its_chain_key` gives the `ChainKey`
fact a message key comes from, and the two chain-key helpers close the
branch from it. The other six lemmas hide that helper (the attribute
`hide_lemma=message_key_names_its_chain_key`): with it and no tactic they
ran past 200 seconds, and the tactic made `no_signature_either_holder` no
faster; hidden, they keep the proofs they had before. The well-formedness
check alone (no `--prove`) takes about 5 seconds.

### Terms of messages

The code column names functions, and the file that declares them:

| Model | Code |
|---|---|
| `~rootAB`, `~rootBA` | The two 32-byte directional roots, `roots.send` and `roots.receive`, split from the output of `deriveV6` in `js/lib/crypto.js` (§5). A record seeds `fsSend` from one and `fsReceive` from the other: `seedingPatch` in `js/core/contact.js` |
| `h(x)` | HKDF-SHA-256 with the 32-byte zero salt and a label as `info`: `hkdf` in `js/lib/chain.js`. One hash with the label in the input: HKDF is a one-way function per label |
| `h(<'class', cls, root>)` | A class root, `HKDF(root, "phoenician/v5/class/<cls>")`: `seedClassChains` in `js/lib/chain.js` (the labels are `CHAIN_HKDF_LABELS` there) |
| `h(<'chain', classRoot>)` | The chain root, `HKDF(classRoot, "phoenician/v5/chain")`: `cursorAtSeed` in `js/lib/chain.js` |
| `h(<'next', ck>)` | The next chain key: `stepCursor` in `js/lib/chain.js` |
| `h(<'msg', ck>)` | A slot's message key: `collectHeld` in `js/lib/chain.js`. One key per slot and class, not one per message |
| `'h'`, `'d'`, `'w'` | The three classes: `CHAIN_SPECS` and `CLASSES` in `js/lib/chain.js` |
| `senc(<~n, ~m>, mk)` | `sealMessage` in `js/lib/crypto.js`: AES-256-GCM under the slot key with a random 12-byte nonce. `~n` stands for the nonce, `~m` for the padded payload. Symmetric encryption is perfect: a wrong key never opens |

### Rules of messages

| Rule | Code |
|---|---|
| `Pair_contacts` | Two contact records, one on each device, that hold the same two roots after a v6 handshake: the end of `v6.spthy` (its `Seed_chains`). `!Record(c, peer, dir, root)` names which root a record uses in which direction; no rule outputs it |
| `Seed_chains` | `seedClassChains` in `js/lib/chain.js`, once per record and direction, from `seedingPatch` in `js/core/contact.js`. Under sealed chains `seedSealedClassChains` in `js/lib/chain.js`, with the same labels |
| `Step` | `stepCursor` and `collectHeld` in `js/lib/chain.js`, called from `seedChain`, `advanceChain` and `advanceClassChains` there (sealed: `advanceSealedChain`). One step keeps the slot's message key as held and moves the cursor on; the state keeps the cursor `leadSlots` ahead of the current slot (`cursorOf`), so keys exist before their slot starts |
| `Delete` | `advanceChain` in `js/lib/chain.js` drops held keys older than `epoch - graceSlots`; the time is `keyDeletionTime` there. Sealed chains: `expireSealedChain` in `js/lib/chain.js`, and the deadline keys behind them, `deadlinePassed` and `deadlineKeysToDelete` in `js/lib/deadline.js` |
| `Send` | `encodeMessageWire` and `sealUnderChains` in `js/core/message.js`: the sending chain's key for the current slot (`sendKey` of `keyChooser` there), then `sealMessage` in `js/lib/crypto.js` |
| `Open` | `decodeMessageWire` in `js/core/message.js`: `openInOrder` there tries each `{class, slot}` of `trialOrder` in `js/lib/chain.js` with `openMessage` in `js/lib/crypto.js`; then `checkOpened` in `js/core/message.js`. The model opens under any held receive key; the first key that opens is the only one that can |
| `Reveal_cursor` | A copy of an unlocked record gives the stored chain key: `chainState` in `js/lib/chain.js` (`chainKey`, and `periodKey` in classes `h` and `d`) |
| `Reveal_held` | The same copy gives each held message key still in the record: the `held` table of `chainState` in `js/lib/chain.js`, read with `messageKeyFor` there |

Restrictions: a cursor is revealed only while it is the record's current one
(`cursor_is_revealed_only_while_current`), a held key only until its
deletion (`held_key_is_revealed_only_while_held`), and `Send` and `Open` use
a key only until its deletion (`held_key_is_used_only_while_held`). The reads
are of persistent copies (`!CursorKey`, `!HeldKey`) cut to the time the record
holds the value, as `v6.spthy` does it ("How erasure is modelled (K2)"): a
reveal rule that consumes and puts back a linear fact loops in the backward
search. `Held` is linear, and `Delete` consumes it.

The model has no clock. The chain position is the slot, the attacker
schedules every `Step` and `Delete`, and time is the order of events.

### What messages abstracts

- **One copy, read in parts.** `RevealState(c)` is a copy of record `c`
  unlocked. The model reads it one value at a time, each at a time of the
  attacker's choosing, while the record holds that value. One whole copy at
  one moment is one such trace, so the all-traces lemmas cover it; the two
  exists-trace lemmas use one read.
- **The period chain.** Classes `h` and `d` have a second level: at a period
  boundary the chain key is `HKDF(periodKey, ".../period")` and the period key
  steps with `.../next` (`stepCursor` and `cursorAtSeed` in
  `js/lib/chain.js`). The model has one chain key per class. That is exact
  for these lemmas: the stored cursor is the pair (chain key, period key),
  both of its next values are computed from the pair alone, and nothing
  computes an earlier pair from a later one. So a copy gives every later key
  and no earlier one in both shapes, which is what the one-level chain gives.
  The labels differ (`CHAIN_HKDF_LABELS`), so no key of one shape is a key of
  the other.
- **Skipped slots.** `cursorAtSeed` and `jumpCursor` in `js/lib/chain.js`
  step through the slots before the seed or a gap without keeping their keys.
  The model has those as steps whose keys are deleted before any copy, which
  the attacker may schedule.
- **Deletion order.** The code deletes the oldest keys first, on schedule. The
  model lets the attacker delete any held key at any time, or never.
- **Not modelled.** Padding and lengths; timestamps, clock tolerance and the
  expiry check; the numeric schedule (slot lengths, `graceSlots`,
  `aheadSlots`, `leadSlots`; tests give it, `test/lib/chain.test.mjs`); the
  trial cap and trial order (`MAX_TRIAL_DECRYPTS` in `js/lib/chain.js`) and
  trial over contacts (`decodeFromContacts` in `js/core/message.js`); the
  class check of `checkOpened` (`LIFETIME_MISMATCH`) and its frame check;
  the replay flag (`finishDecode` in `js/core/message.js`, a test);
  opening one's own sent message (`openSentMessageWire` there), which
  reads the send chain and adds nothing to what a copy gives; sealed held
  keys and deadline keys (device storage); ring masks (`maskHeld` in
  `js/lib/chain.js`; the duress boundary); kept-history re-sealing;
  legacy `pastKeys` state and its conversion (`convertPastKeys` in
  `js/lib/chain.js`); media; the wire encodings.
- **What a perfect cipher hides.** A wire never opens under a key that did not
  seal it, so the model cannot see key commitment (a contact can craft one
  wire that reads differently under two of their own keys), the forgery bound
  multiplied by trial opening, or the number of seals per slot key. Those are
  arguments outside the model.
- **Bookkeeping facts.** `!Record` and `ToSeed` carry the root so that a rule
  can name which pair a record belongs to. No rule outputs them; the device
  does not keep the root after seeding (`derivationPatch` and
  `seedPendingContact` in `js/core/contact.js` zero it, §9).

### The join to the handshake lemmas

The message theory takes two fresh roots that only the two records hold. The
v6 lemmas say when that holds:

- `root_secrecy_compared`: for two identities that compared numbers, A's
  roots stay secret even with every EC key revealed, unless a seed of A or B
  or a pending root was revealed.
- `root_secrecy_compared_peer_seed_only`: the tight form, also with A's own
  seed revealed: A's roots stay secret unless B's seed, A's held secret or a
  pending root leaks.

The argument, in four parts:

1. **Two fresh names for one term.** `v6.spthy` has the roots as one term,
   `kdf(ikm, <'v6/roots', info>)` ("Terms of v6"). In the code it is the
   first 64 bytes of one HKDF-SHA-384 output, split into the two roots
   (`deriveV6` in `js/lib/crypto.js`). The code keeps or erases the two
   together: the pending seed stores both (`pendingSeedOf` in
   `js/core/contact.js`) and both are zeroed together (`derivationPatch`,
   `seedPendingContact`). So "the attacker does not know `root`" stands for
   "the attacker knows neither root", and two halves of one HKDF output are
   independent: two fresh names.
2. **No label is shared.** Nothing else is derived from a root. The
   confirmation key `Kc` is the third part of the same output (`deriveV6`),
   not a value derived from a root, and the reply tag uses the ECDH and KEM
   secrets (`deriveReplyTagV6` in `js/lib/crypto.js`). The chains use
   HKDF-SHA-256 with their own labels (`CHAIN_HKDF_LABELS` in
   `js/lib/chain.js`); the handshake uses HKDF-SHA-384 under
   `phoenician/v6`. So the message theory need not output the tag or `Kc`.
3. **The seeded record.** `v6.spthy`'s seeded record holds `chain(root)` and
   its reveal gives that term, from which nothing is derived there
   (`Reveal_record_when_seeded`). Here `chain(root)` is opened up into the
   cursors and held keys, and `RevealState` is that same reveal. The v6
   lemma `k2_forward_secrecy` says the reveal never gives the roots, which is
   why no rule here outputs a root.
4. **Who holds the roots.** `Pair_contacts` makes exactly two records per
   root pair. In `v6.spthy`, `agreement_compared` gives that two compared
   sides seed the same roots, and `no_unknown_key_share` that two identities
   that seed one root name exactly those two. A side that seeds on roots the
   peer does not hold (`forged_reply_tag_breaks_agreement`, a forged reply
   tag with EC keys revealed) leaks nothing by the root lemmas; its messages
   do not open, which this theory does not need to show.

So: for two compared records whose handshake met the conditions of
`root_secrecy_compared` (or of `root_secrecy_compared_peer_seed_only`), the
message lemmas below hold. When those conditions fail, the attacker may have
the roots, and these lemmas say nothing.

### Lemmas of messages

One lemma per run, with the command under "Running messages" and the
versions under "Running"; `messages-results.json` has the date. The times
are wall-clock seconds; memory was not recorded. `messages-results.json`
holds the same rows. Limit 3600 s per lemma.
`chain_key_known_only_after_cursor_copy` took 1785 s with other prover runs
loading the machine; alone, on an earlier version of the file with the same
rules, it took 761 s wall-clock (749 s prover time) with the same 15810
steps. An 1800 s run under load did not finish.

| Lemma | Kind | Result | Time, memory | Running | Says |
|---|---|---|---|---|---|
| `chain_key_names_one_root` | all-traces, reuse, induction | verified (140 steps) | 12s | — | Helper: a chain key belongs to one root |
| `chain_key_known_only_after_cursor_copy` | all-traces, reuse, induction | verified (15810 steps) | 1785s | limit 3600 s | Helper: a chain key is known only after a copy read a cursor of the same root at or before it, while that record had not stepped past it |
| `message_key_names_its_chain_key` | all-traces, reuse | verified (15 steps) | 3s | — | Helper: a derived message key comes from a chain key of the same root, named before it |
| `message_key_known_only_after_copy` | all-traces, reuse | verified (15 steps) | 5s | `cursor_last` | Helper: a message key is known only after a copy read it or a cursor before it, at a time before that record deleted it |
| `exec_message_opens` | exists-trace | verified (9 steps) | 4s | — | Sanity: a message is sent and opened with no copy |
| `message_key_separation` | all-traces | verified (20 steps) | 5s | — | Key separation: a message is read only after a copy of the sender's or the receiver's record; another contact's records do not help |
| `message_secrecy_after_deletion` | all-traces | verified (20 steps) | 4s | — | Secrecy after deletion: a message is read only after a copy of the sender's or the receiver's record taken before that record deleted the key |
| `exec_copy_after_deletion` | exists-trace | verified (12 steps) | 4s | — | Sanity: both records delete a message's key and a copy is taken after, so `message_secrecy_after_deletion` is not vacuous |
| `no_healing_after_state_copy` | exists-trace | verified (13 steps) | 7s | — | No healing, a limit: one copy of the receiver reads a message sent after the copy, under a key derived after it. That every later key follows is the same derivation repeated |
| `message_origin` | all-traces | verified (20 steps) | 4s | `cursor_last` | Origin: a message that opens was sent by the contact, or someone copied the sender's or the receiver's record before. Not injective: one wire may open twice |
| `no_signature_either_holder` | exists-trace | verified (15 steps) | 13s | — | No signature, a limit: with a copy of the receiver's record alone, a message opens as the contact's that the contact never sent. Not a deniability proof |

## Linked claims

Four claims on the site link to lemmas of `v6.spthy`, each with a page
of its own under `/security/model/`.

Five more link to lemmas of `messages.spthy`. Each carries
`"results": "formal/messages-results.json"`; a claim without `results`
uses `results.json`. Two of them are limits, backed by exists-trace lemmas:

| Claim | Lemma | Kind |
|---|---|---|
| `message-key-separation` | `message_key_separation` | all-traces |
| `message-secrecy-after-deletion` | `message_secrecy_after_deletion` | all-traces |
| `no-healing-after-state-copy` | `no_healing_after_state_copy` | exists-trace, a limit |
| `message-origin` | `message_origin` | all-traces |
| `no-signature-either-holder` | `no_signature_either_holder` | exists-trace, a limit |

| File | What it holds |
|---|---|
| `claims.json` | Per claim: its id (the page's path), the marked sentence exactly as on the site, a plain explanation, the attacker, the gaps, and each lemma with its formula, copied word for word, and the configurations it is cited in. |
| `results.json` | The SHA-256 of `v6.spthy`, the tool versions, the date, and a `verified` row for every linked lemma in every cited configuration, taken from the tables above. |
| `messages-results.json` | The same shape for `messages.spthy`: its SHA-256, the tool versions, the date, and a `verified` row (`flags` empty) for every lemma of the file, the reuse helpers and sanity lemmas included, since a linked lemma counts only when the helpers before it are verified. |

`test/formal/claims.test.mjs` fails when a linked lemma or its formula is
no longer in the model its results file names, when a cited configuration
has no verified row in the claim's results file, when a lemma of
`messages.spthy` has no verified row, or when `v6.spthy` or
`messages.spthy` changes. After a model edit, rerun every row of its
results file and update its hash and date in the same change, with the
versions under "Running" and the command under "Running v6" or "Running
messages". `STEPBACK TOKENS` means `-DSTEPBACK -DTOKENS`. A row of
`results.json` counts only when it finishes within 1200 seconds, or the
limit its table row gives; a row of `messages-results.json`, within 3600
seconds. `.gitattributes` keeps
`formal/*.spthy` at LF line endings, so the hash is the same on every
checkout.
