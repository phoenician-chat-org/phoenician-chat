# What the v6 model says about the handshake

The model is [v6.spthy](v6.spthy). The handshake is specified in
[docs/v6-handshake.md](../docs/v6-handshake.md), and every `§` below is a
section of it. [README.md](README.md) defines the words and configurations
used here ("Words used here", "Running v6") and lists every result with its
time and memory ("Results"). This report says what those results mean: what
holds, what fails and why that was accepted, and what is still open. §13 gives
the same results in short.

Every guarantee about secrecy, agreement, K2 and I-3 holds only for a pair that
compared the safety number (§13).

## In short

- **Root secrecy holds against Shor.** With every EC key revealed, Alice's
  roots stay secret unless a KEM seed, a held KEM secret or a pending root
  leaks. This holds in every configuration with an unbroken KEM, state
  rollback included. With the KEM broken, the EC half alone keeps the roots
  secret while no EC key and no pending root is revealed.
- **K2 holds.** Records revealed after both sides seeded give no root: the
  roots and both encapsulated secrets stay secret. A seeded record holds the
  chain state, and K2 is stated on the root, not on the chain. Under state
  rollback this is proved only for a pair in which no side rolled back.
  The same lemma is falsified on format 5, so the model is not vacuous.
- **The confirmation tag works as designed.** A side that compared numbers
  and accepts a confirmation tag knows the peer derived the same roots over
  the same transcript, unless the peer's seed or its own held secret was
  revealed, or its own pending or seeded record was revealed before it
  accepted; also with a key change and with state rollback. That record
  holds the root or the chains made from it, so its reader is already past
  what the tag protects.
- **A forged reply tag makes a contact fail.** A side that accepted a reply
  tag seeds at once. Shor can forge that tag, and the first seeder then seeds
  roots Bob does not share. Nothing leaks: the contact fails and must rotate.
  The *confirm-first variant* (no side seeds before a confirmation tag
  matched) closes the gap and is modelled. Its agreement lemma is verified
  with every EC key revealed, unless a seed or a pending record is revealed or
  a side rolled back. It was not adopted (§13).
- **No unknown key share**, including two contacts on one device, every
  encapsulated secret revealed, and state rollback. **No KCI**, including
  state rollback.
- **A reflected secret gives nothing.** A side sent its own secret back
  seeds no root the attacker knows unless an EC key or a pending root is
  revealed, and never shares that root with the peer, with no reveal
  excused, unless a side rolled back. Both hold in every configuration
  with an unbroken KEM, state rollback included.
- **Rollback traces are found.** A rollback can leave the pair with
  different roots, the mismatch is then flagged (§7.3), and a rollback reopens
  the K2 window: each in a pinned form, in both forms of rollback.
- **Every exists-trace lemma is found** in every configuration it runs in,
  most of them as stated and the rest through a pinned form that keeps every
  conjunct of the original. The originals of the pinned forms, the key-change
  run among them, did not finish in the runs before the reveal fix and were
  not run again (see "What did not finish").

## The runs

Tamarin 1.12.0 and Maude 3.5.1 on Linux, one lemma per run, `+RTS -M8G`. In
order:

| Pass | Limit | Heuristic | Lemmas |
|---|---|---|---|
| First passes | 1200 s | `s` | every lemma in every configuration |
| Retry | 3600 s | `I`, tactics presort `I` | the 29 that did not finish |
| State rollback | 3600 s | `I`, the two helper tactics, `s` for exists-trace | every `-DSTEPBACK` and `-DSTEPBACK -DTOKENS` lemma on the file of that time |
| Tactic checks | 600 s, then 3600 s | per lemma | the unfinished lemmas of the other configurations |
| Rollback traces | 600 s | `state_first`, SEQDFS | the five `-DSTEPBACK` exists-trace lemmas that did not finish, in pinned `_path` forms |
| Reflected secrets | 600 s | `reflected_pair`, `root_reflected` | the two reflected-secret all-traces lemmas, every configuration they did not finish in |
| Open traces | 600 s | `I`, SEQDFS; pinned forms with `state_first` | every exists-trace lemma still not found, once unpinned, then pinned where a pin was possible |
| Last open traces | 600 s | `token_first`, `pin_first`, `fail_first`, `s`; SEQDFS | the seven token-form rows and the REJECTION forged tag, in pinned forms; `exec_key_change` with three more tactics |
| Reveal fix, first check | 1200 s and longer | as before, `tag_record` for the helper | every lemma on the changed file |
| Reveal fix, rerun | 1200 s, 3600 s for slow rows | as before, `forged_tag` for two KEMBROKEN lemmas | every lemma again, with the own-record excuse in I-3; 12 rows of the check kept |
| Final runs | 1200 s, 3600 s for four rows | per row (README, "Results") | the helper with ordered excuses and every lemma after it; the rows whose tactic or options changed |

The results in README come from the last three passes, which ran on
today's rules. Rows from the earlier passes are superseded, except the 19
carried rows below.

| Configuration | Verified | Falsified | Carried |
|---|---|---|---|
| No flag | 34 | 0 | 0 |
| KEYCHANGE | 35 | 0 | 1 |
| CONFIRMFIRST | 31 | 0 | 0 |
| KEMBROKEN | 21 | 6, as expected | 0 |
| REJECTION | 36 | 0 | 2 |
| State rollback, snapshot form | 38 | 0 | 5 |
| State rollback, token form | 40 | 0 | 11 |

Every lemma in a configuration counts once, the pinned forms and helpers
included. A "verified" exists-trace lemma is a found trace, which is what it
asks for. "Carried" rows did not finish before the reveal fix and were not run
again; each has a verified witness ("What did not finish"). Outside
`-DKEMBROKEN`, every all-traces lemma is verified in every configuration it
runs in.

## The model against the specification, term by term

| Specification | Model | Same? |
|---|---|---|
| §5: the input key material `ecdh ‖ ss_lower ‖ ss_higher` | `<ecdh, lowerReceived, higherReceived>` | yes |
| §5: info is the label, both EC keys, the transcript hash | `<lowerEc, higherEc, transcript>` with the label in the KDF | yes |
| §5: the transcript starts with the handshake version | `h(<'v6', lowerKh, higherKh, lowerCtHash, higherCtHash>)` | yes |
| §1, §6: HKDF-SHA-384, SHA-384 | one abstract hash and KDF | symbolically the same; hash strength is outside the model |
| §5: 96 bytes out, two roots and `Kc` | `kdf(…, 'v6/roots')` and `kdf(…, 'v6/kc')` | yes: two labels stand for two parts of one output |
| §7.2: confirmation tag, HMAC under `Kc` over the label, the role, both EC keys and the transcript | `mac(kc, <'v6/confirm', role, info>)` | yes |
| §7.1: reply tag, HKDF of `ecdh ‖ ss_sent` over the label, both EC keys, both KEM key hashes and the ciphertext hash, sender first | `kdf(<ecdh, k>, <'v6/reply', senderEc, receiverEc, senderKh, receiverKh, h(ct)>)` | yes |
| §4: a flag bit says which tag the record carries | `<'ciphertext', 'reply' or 'confirm', tag, ct>` | yes |
| §8: an own key offered back is refused; the own KEM public key is stored for it (§3) | `Neq` on both keys, against the KEM key the seed gives; no rule checks it once the seed is erased | yes |
| §9: the derivation erases the seed, the EC private key, both KEM secrets and `Kc`; the root may wait as the pending seed (§5.1) | erased at derivation; the root always waits as `PendingSeed` first | yes |
| §10.1: a new own identity on every accepted key change | `Accept_key_change` mints one | yes |
| §11: safety number v3, first 24 bytes | untruncated `h(<'safety/v3', first, second>)` | the 2^96 collision cost stays outside the model. It is a classical figure: a quantum collision search costs about 2^64 for 192 bits |
| §7.3: at most three corrupt replies in 24 hours | not modelled; a failed check is a rule that does not fire | abstracted |
| §8, §9: what the record holds in each state | `Reveal_ec` at any time, `Reveal_seed` while the seed is held, four `Reveal_record_*` rules | yes, per state |
| §13: a rollback restores the state one store write earlier | `Step_back_*` rules: back to any of the three handshake states the identity held (new, offered, awaiting offer), once per identity; a step back from seeded to the pending seed is not modelled | wider in which earlier state is reached; narrower in one rollback per identity and no return to the pending seed |

The labels are shortened in the model (`'v6/confirm'` for
`phoenician/v6/confirm`). Encodings, lengths and the `to` field are abstracted
(README, "What is abstracted, and why it matters").

## What holds

Each claim lists its lemma and the configurations where it is verified.
"State rollback" means `-DSTEPBACK`, in the snapshot form or the token form
(README, "State rollback", which argues that both have the same traces).

### Root secrecy

- `root_secrecy_compared`: with every EC key revealed, Alice's roots stay
  secret unless a seed of Alice or Bob or a pending root is revealed. Verified
  with no flag, KEYCHANGE, CONFIRMFIRST, REJECTION and state rollback (both
  forms).
- `root_secrecy_compared_peer_seed_only` is the tight form, and it is also
  the KCI result. Alice's own seed may be revealed too: only Bob's seed,
  Alice's held secret or a pending root breaks it. Verified with no flag,
  KEYCHANGE, CONFIRMFIRST, REJECTION and state rollback (482 steps, 170 s on
  the snapshot form; 302 steps, 180 s on the token form).
- `root_secrecy_compared_classical`: with no EC key and no pending root
  revealed, the roots stay secret even when every seed is revealed. Verified
  with no flag, KEYCHANGE, CONFIRMFIRST, KEMBROKEN, REJECTION and state
  rollback (5,021 steps, 1,812 s, 9.1 GB on the snapshot form; 680 s on the
  token form).
- `root_secrecy_compared_kem_broken` (KEMBROKEN): with every encapsulated
  secret given away, the EC half alone keeps the roots secret while no EC key
  or pending root is revealed. Verified, 110 steps, 50 s.

Of the two seeds only the peer's matters, so a device whose own seed leaks
keeps its roots, as long as its held secret and the pending roots do not leak.

### Erasure (K2, §9)

- `k2_forward_secrecy`: both records revealed after both seeded give no root.
  Verified with no flag, KEYCHANGE, CONFIRMFIRST, REJECTION and state
  rollback. It excuses a seed or a pending root revealed before its side
  seeded, and a side that rolled back. It is falsified on format 5, where the
  seed stays after seeding. It is stated on the root: a seeded record holds
  `chain(root)` and, outside CONFIRMFIRST, the expected peer tag, so it gives
  no root, but the model does not show that the chain state itself stays
  secret.
- `k2_encapsulated_secrets`: the encapsulated secrets themselves stay secret.
  Verified with no flag, KEYCHANGE, CONFIRMFIRST, REJECTION and state
  rollback. It excuses the peer's seed or the own held secret revealed before
  its side seeded, and a side that rolled back.
- `no_decapsulation_after_derivation`: once an identity derived, it never
  decapsulates again unless it rolled back. Verified in every configuration
  (180 steps on the snapshot form, 302 on the token form).
- `k2_window_pending_seed` shows the window K2 leaves: before seeding, a
  pending root is readable from its record.

### Key confirmation (I-3, §7)

- `confirmation_implies_peer_derived`: a side that compared numbers and
  accepted a confirmation tag knows the peer derived the same roots over the
  same transcript, unless the peer's seed or its own held secret was
  revealed, or its own pending or seeded record was revealed before it
  accepted. Verified with no flag, KEYCHANGE, CONFIRMFIRST, REJECTION and
  state rollback (12 to 26 steps). Falsified under KEMBROKEN, as expected
  there (below).
- **The record exception is needed.** Both records hold the tag the side
  expects from the peer, so a reader of either can send that tag. Under
  state rollback: the side accepts the peer's reply, the attacker reads its
  pending record, the side steps back and accepts the replayed tag, and the
  peer never derived (23 steps on the full model). Without rollback the late
  confirmation is open to the same read (13 steps). The reader of a pending
  record already holds the root, so nothing new is disclosed. A record read
  after the side accepted is not excused.
- `confirmation_implies_peer_derived_classical`, the EC half: with no EC key
  revealed the same holds even when every seed is revealed, with the same
  record exception. Verified in every configuration, KEMBROKEN included.
- `late_confirmation_implies_peer_derived`: a side that seeded on a reply tag
  may see the peer's confirmation later. A matching one tells it the peer
  derived the same roots, with the same exceptions. Verified with no flag,
  KEYCHANGE, REJECTION and state rollback. Under CONFIRMFIRST it says the same
  of a side that seeds on the peer's confirmation, and is verified.

Outside KEMBROKEN all rest on the helper `expected_tag_origin`, which has its
own goal order (`tag_record`; README, "Running v6"). Under CONFIRMFIRST the
seeded record holds no expected tag, and the helper there excuses the pending
record only.

### A substituted reply

- `substituted_reply_is_accepted` (exists-trace): with EC keys revealed, Alice
  accepts and seeds on a ciphertext whose secret the attacker chose.
- `substituted_reply_root_secret`: that never gives a root the attacker knows,
  unless Bob's seed or a held or pending secret leaks. Verified with no flag,
  KEYCHANGE, CONFIRMFIRST, REJECTION and state rollback.

A substituted reply still sticks, but it only fails the contact and discloses
nothing.

### The honest runs

Three transfers, crossed offers, the ciphertext before the offer, the lost
last transfer and a seeding refused until the limit of §5.1 all complete
(exists-trace, verified with no flag, KEYCHANGE, KEMBROKEN and REJECTION;
CONFIRMFIRST runs crossed offers, the refused seeding and its own
`exec_three_transfers_and_confirmation`). Since the reveal fix
the first three need heuristic `s` there (KEYCHANGE: SEQDFS). State
rollback: all five are found in the snapshot form, the first three with
heuristic `s` and SEQDFS. The token form finds the lost last transfer and,
with SEQDFS, the refused seeding; three transfers, crossed offers and the
ciphertext before the offer are found there in pinned forms that name which
rule makes each encapsulation (31 to 39 steps, at most 210 s).

### KEM binding

`kem_gives_no_binding`: in the model two identities can decapsulate one
secret. The results above therefore hold for a KEM weaker than ML-KEM. That
supports §13's "none needed beyond IND-CCA": both key hashes and both
ciphertext hashes go into the derivation (§5).

### KCI, unknown key share, reflected secrets, rollback, rejection

- **KCI:** `root_secrecy_compared_peer_seed_only` (above) and
  `kci_actor_keys_revealed_still_agrees` (exists-trace, verified in every
  configuration that ran it): with Alice's EC key revealed, and her seed
  revealed before she seeds, Alice and Bob still seed the same roots.
- **Unknown key share:** `no_unknown_key_share`. If two distinct
  identities seed one root, they hold one safety number that names exactly
  those two. It excuses no reveal. The two identities may be two contacts on
  one device: identities are per contact, and nothing in the lemma ties them
  to devices. It is verified under KEMBROKEN too, where the attacker holds
  every encapsulated secret. Verified with no flag, KEYCHANGE, CONFIRMFIRST,
  KEMBROKEN, REJECTION and state rollback (both forms).
- **Reflected secrets:** `reflected_secret_root_secret`: Alice's own
  secret sent back to her gives no root the attacker knows unless an EC key
  or a pending root is revealed. `reflected_secret_never_agrees`: a side
  that seeded on its own reflected secret never shares that root with the
  peer, with no reveal excused, unless a side rolled back.
  `reflected_secret_never_shared` is the tight form, for a root over two
  secrets the side encapsulated itself, and excuses nothing. All verified with
  no flag, KEYCHANGE, CONFIRMFIRST, REJECTION and state rollback (both
  forms), with tactics of their own
  ([TACTICS.md](TACTICS.md), "The two reflected-secret lemmas"). Their
  sanity trace,
  `exec_reflected_secret_with_peer_seed_revealed`, is found with no flag,
  KEYCHANGE and CONFIRMFIRST (41 to 46 steps, SEQDFS), and in its pinned
  form under REJECTION and the snapshot form of rollback (43 steps): with
  Bob's seed and EC key revealed, the attacker sends Alice her own secret
  and Alice seeds. In the token form a pinned form found it (50 steps).
- **The flagged step back (§7.3):** `exec_step_back_mismatch_is_flagged`,
  found in its pinned form on the snapshot form (29 steps): Alice derives
  Bob's root, rolls back to before she applied his offer, encapsulates
  again, seeds a different root, and flags Bob's real confirmation tag for
  his root. In the token form a pinned form that spells out the steps
  found it (38 steps).
- **Implicit rejection (§7.3):** `implicit_rejection_is_caught`. A ciphertext
  made for another key decapsulates to a value only the seed holder can
  compute, and no side derives from it unless its seed was revealed or it
  rolled back.
  Verified, REJECTION, 157 steps, 100 s. Its sanity trace,
  `exec_rejection_after_seed_reveal`, is found (26 steps): with the seed
  revealed, a side derives after a rejected ciphertext.

## What fails, and what was done about it

### Seeding at once: a forged reply tag (§13)

`forged_reply_tag_breaks_agreement` (exists-trace, found with no flag,
KEYCHANGE, KEMBROKEN and the snapshot form of state rollback; in pinned
forms under REJECTION and in the token form): a compared
pair both seed and hold different roots, with no seed or record revealed and
no rollback. By `agreement_compared` an EC key must have been revealed; in
the trace found, the attacker forges Bob's reply tag, and Alice accepts it
and seeds roots Bob does not share.
§7.1 and §13 state this gap. The secrecy lemmas above show nothing leaks:
Alice holds roots that no one else has. Her handshake secrets are already
erased, so the contact fails and must rotate.

`agreement_compared` therefore holds only in the form "unless an EC key was
revealed". It is verified with no flag, KEYCHANGE, CONFIRMFIRST, KEMBROKEN,
REJECTION and state rollback (where it also excuses a rollback).

**The confirm-first variant (`-DCONFIRMFIRST`).** A side that accepted a reply
tag keeps its root pending and seeds only when the peer's confirmation tag
matches. `exec_three_transfers_and_confirmation` shows the handshake still
completes, in three transfers plus that tag. Every other CONFIRMFIRST lemma is
verified, `k2_encapsulated_secrets` and `expected_tag_origin` included. The
lemma that shows what the variant buys,
`agreement_compared_against_every_ec_key` (agreement with every EC key
revealed, unless a seed or a pending record is revealed or a side rolled
back), is verified: 162 steps, 40 s. The pending-record exception is needed:
a pending record holds the tag the side expects, and with both read the
attacker sends each side the tag it expects, so both seed different roots
(33 to 38 steps in the runs that found it). It needs its own goal order and a
place after `expected_tag_origin` (README, "What each lemma says"); in its old
place it did not finish at 1200 s or 3600 s.

**What the variant changes, and what it doesn't.** Derivation erases the
handshake secrets in both forms (§9). So under a forged reply tag, Alice's
contact fails either way. The variant changes when she learns it, and whether
she ever seeds the wrong roots:

| | Seeding at once, as specified | Confirm-first |
|---|---|---|
| Alice seeds roots Bob does not share | yes, under Shor | no, when both seed, no seed or pending record is revealed and no side rolls back |
| Alice learns of the failure | at Bob's first message, or at his late confirmation tag when one is sent (§9) | at the handshake: Bob's confirmation never matches |
| Transfers before both can seed | three | three plus Bob's confirmation tag |
| K2 window (pending root readable) | until Alice seeds, at once | until Bob's tag arrives or the limit of §5.1 fires |
| Disclosure | none | none |

**Seeding at once was kept (§13).** The variant prevents nothing that a Shor
attacker could exploit, since nothing leaks either way. It costs a transfer
and a longer K2 window. If a failure should be seen at the handshake, not at
the first message, the variant is the change, and its lemma is verified.

### Key change (§10.1)

The model mints a new own identity on every accepted key change, as the
specification says. With that rule each identity is used once, and every lemma
that finished is stated, and holds, per identity before and after a change. An
earlier draft of the handshake let a contact that had not erased its keys yet
keep them. The model does not cover that: a kept identity makes the state
machine a loop, as in format 5.

`exec_key_change`, the sanity run for a key change, **did not finish** at
1200 s or 3600 s, nor with heuristics `C` and `S`. Its pinned form
`exec_key_change_path` is verified (42 steps, 291 s): a compared pair seeds,
B makes a new identity, A accepts the key change, and the new pair runs a
whole handshake, seeds and compares, with no reveal and no rollback. Any such
trace is also one of `exec_key_change`. So a key change is reachable in the
model, the KEYCHANGE results are not vacuous over it, and no lemma that
finished is falsified with the key-change rule added.

The cost of minting every time is that the own half of the safety number
changes too, so both people compare again. The peer's half changes in any key
change.

### State rollback (§9, §13)

The rollback lemmas did not finish in an hour at first. Two causes, both in
how the model was written, not in a property:

1. **The rollback rules.** The first form restored a state from a persistent
   snapshot, which made each rollback rule a second source of every state
   premise. The backward search followed both sources in every proof. The
   token form (`-DSTEPBACK -DTOKENS`) gives each state premise one source; the
   snapshot form stays under `-DSTEPBACK`. Both forms have the same traces,
   so a lemma proved in either holds for the model.
2. **The goal order of two helpers.** `root_secrecy_compared_peer_seed_only`
   and `expected_tag_origin` still did not finish in either form. Their
   tactics solved knowledge and reveal goals before the disjunction that the
   negated conclusion refutes. Every solved goal reached state premises with
   a second source per rollback rule, so the cases multiplied. A tactic per
   helper that ranks the closing goals first (`root_holder`, and
   `tag_sender`, now `tag_record`) proves both; on today's file in at most
   482 steps and 3.7 GB. A tactic only orders goals: rules, restrictions and
   lemma formulas are unchanged. The diagnosis and the tactics:
   [TACTICS.md](TACTICS.md).

The number of identities is not bounded; each identity rolls back at most
once (`one_step_back_per_identity`). With both fixes, every all-traces lemma under
state rollback is verified; the reflected-secret lemmas need tactics
of their own there (`reflected_pair`, `root_reflected`, at most 430 s).

What the results say about the design: a device that steps back one store
write and holds the earlier state's secrets again does not break root secrecy,
unknown key share or KCI, nor I-3 with its record exception. K2 after both seeded is proved only for sides that
did not roll back: both K2 lemmas excuse a rollback, and
`k2_window_step_back`, the trace of the window a rollback reopens, is found
in its pinned form (54 steps): after the step back to offered, the revealed
record gives the attacker the root. Agreement holds unless an EC key was
revealed or a side rolled back, and the model shows the rollback excuse is
needed: `step_back_breaks_agreement` is found in its pinned form (24 steps),
a rollback that leaves the pair with different roots, and
`exec_step_back_mismatch_is_flagged` shows the mismatch being flagged.
`exec_step_back_to_offered_recovers` is found in both forms. These pinned
traces need plain depth-first trace search (README, "Running v6";
TACTICS.md, "Five rollback traces").

## What did not finish

They count as unproved, not as failed. No row of the final runs is left
without a result. 19 exists-trace rows did not finish in the runs before the
reveal fix and were not run again; they are carried as open, with a witness.
Each witness is verified on today's file and keeps or implies every conjunct of the
original, so a trace it finds is a trace of the original.

| Lemma | Configurations | Witness |
|---|---|---|
| `exec_key_change` | KEYCHANGE | `exec_key_change_path`, 42 steps |
| `exec_step_back_to_offered_recovers` | snapshot form | `_path`, 22 steps |
| `step_back_breaks_agreement` | snapshot form; token form | `_path`, 24 steps; `_token_path`, 34 steps |
| `k2_window_step_back` | snapshot form; token form | `_path`, 54 and 62 steps |
| `exec_reflected_secret_with_peer_seed_revealed` | snapshot form; token form; REJECTION | `_path`, 43 steps; `_token_path`, 50 steps; `_path`, 43 steps |
| `exec_step_back_mismatch_is_flagged` | snapshot form; token form | `_path`, 29 steps; `_token_path`, 38 steps |
| `exec_three_transfers`, `exec_crossed_offers`, `exec_ciphertext_before_offer` | token form | `_path`, 31, 39 and 33 steps |
| `forged_reply_tag_breaks_agreement` | token form; REJECTION | `_path`, 45 and 26 steps |
| `step_back_breaks_agreement_path`, `exec_reflected_secret_with_peer_seed_revealed_path`, `exec_step_back_mismatch_is_flagged_path` | token form | superseded by the `_token_path` of each |

`exec_key_change` makes few, slow steps (74 to 103 tactic calls in 600 s
before the reveal fix), nearly all sources of a pending seed over four
identities, so a goal order does not help ([TACTICS.md](TACTICS.md), "Eight more traces").

One more is found only outside the usual 8 GB heap: the token form's
`exec_step_back_to_offered_recovers`, as stated (26 steps, 3203 s, 21.9 GB
with a 16 GB heap). Its `_path` is the routine evidence (30 steps, 310 s).

## Expected failures under `-DKEMBROKEN`

That run gives the attacker every encapsulated secret. Any lemma whose
protection comes from the KEM is then expected to fail. Six are falsified:
`root_secrecy_compared` (31 steps), `k2_encapsulated_secrets` (17 steps),
`k2_forward_secrecy` (32 steps, 1262 s), and with the goal order
`forged_tag` `late_confirmation_implies_peer_derived` (32 steps, 70 s),
`substituted_reply_root_secret` (33 steps, 120 s) and
`confirmation_implies_peer_derived` (32 steps, 60 s). Its trace reveals
both EC keys, Alice's encapsulated secret and Alice's record before the
pending seed (her seed), and the attacker forges the confirmation tag Bob
never sent. The lemma excuses no EC key reveal. Its EC half,
`confirmation_implies_peer_derived_classical`, is verified there (56
steps): with no EC key revealed, I-3 holds with the KEM broken. The `k2_forward_secrecy`
trace reveals both EC keys and both encapsulated secrets, and the attacker
computes the roots. That is the hybrid's design: with the KEM broken, Shor wins.
`root_secrecy_compared_kem_broken` is the property this run is for, and it is
verified.

## Doc corrections

The model was written beside the design. These results corrected the design's
text or settled a point in it, and the specification states each as the model
has it:

1. **The erase point is the derivation, not the seeding** (§9). The seed, the
   EC private key, both KEM secrets and `Kc` are erased when the root is
   derived, and the root waits as the pending seed. That is what the model
   proves K2 for.
2. **Root secrecy in its tight form** (§13). Only the peer's seed (with Alice's
   held secret and a pending root) matters, not every seed. That is KCI.
3. **Agreement needs "unless an EC key was revealed"** (§13). The forged-reply
   trace shows the form without it is false.
4. **Nothing is asked of the KEM beyond IND-CCA** (§13). Supported as first
   written.
5. **A new own identity on every accepted key change** (§10.1). See "Key
   change".
6. **The first seeder need not wait for a confirmation** (§13). I-3 holds for
   the side that checks a confirmation before it seeds and for the late check,
   with the record exception of item 9. The gap of seeding at once is shown and
   does not disclose anything. The model does not show that a further transfer
   is needed.
7. **What a rollback leaves** (§9, §13). It keeps root secrecy, unknown key
   share, KCI and I-3 with its record exception; K2 is proved only for sides
   that did not roll back, and agreement holds with "or a side rolled back".
   The model shows the excuse is needed and the flag fires: both traces are
   found in their pinned form. A rollback from seeded to the pending seed is
   the one the model does not cover.
8. **What each state's record holds** (§8, §9). The reveal rules give what the
   device holds in each state (README, "Rules of v6").
9. **I-3 needs "unless the side's own pending or seeded record was revealed
   before it accepted"** (§13, "The record exception in I-3"). Both records
   hold the tag the side expects from the peer; under a rollback the claim
   without it is false ("Key confirmation" above). In the confirm-first variant
   the seeded record holds no expected tag, so only the pending record matters
   there.

## Open points

§13, "What the model does not state", lists the limits of the model. A
reviewer should know that these points are not closed:

- **Untimed excuses** (§13 item 1). `RevealSeed(eB)` and
  `RevealHeldSecret(eA)` in the helper and the I-3 lemmas have no time order,
  so those lemmas also excuse a reveal after the side accepted. With every
  excuse timed before acceptance, I-3 (by `tag_origin` and by `keys_first`) and
  the late lemma did not finish in 1200 s on the final model with no flag (6.9
  to 8.1 GB).
- **K2 for one side alone** (§9, §13 item 4). Both K2 lemmas need both sides
  seeded. K2 protects a side only once its peer has derived too: until then
  the peer's record still holds secrets that give the root.
- **No rollback from seeded to the pending seed** (§9, §13 item 5). The model
  has no such rule, and nothing is claimed after one.
- **The rejection path logs no decapsulation** (§13 item 7).
  `Apply_ciphertext_for_another_key_when_new` logs no `Decapsulated`, so
  `reply_tag_implies_peer_encapsulated` says nothing of that path;
  `implicit_rejection_is_caught` covers it.
- **Carried rows** (§13, "Carried rows"). The 19 of "What did not finish".
- **A simpler seeded reveal.** A rule change that would lower the memory floor
  of every rollback row was tried on two rows and not taken
  ([DROPPED.md](DROPPED.md), "The one-premise seeded reveal").
- **Two costs were not traced:** why the honest runs slowed in the file's
  heuristic after the reveal fix, and why `reflected_secret_root_secret` grew
  with `keys_first` ([TACTICS.md](TACTICS.md)).
- **No outside review** (§15).
