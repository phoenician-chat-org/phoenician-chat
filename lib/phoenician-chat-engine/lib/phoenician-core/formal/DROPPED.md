# Tried and dropped: lemmas, pins and tactics for the v6 model

What was tried for [v6.spthy](v6.spthy) and replaced, with the result and why
it was dropped, kept for reuse and for the record. Nothing here is part of the
model or of its results. [README.md](README.md) defines the words used here
("Words used here") and holds the results; [TACTICS.md](TACTICS.md) explains
the forms that replaced these. "Before the reveal fix" and "before" mean the
file as it stood before that change.

Names that exist only in this file:

| Name | Kind | Why it is not in the model |
|---|---|---|
| `reveal_state_first` | tactic | `state_first` finds the same trace |
| `s_probe` | tactic | Only a way to log goals |
| `tag_sender` | tactic | `tag_record` proves the same lemma in the same steps and serves every configuration |
| `own_record_first` | tactic | `keys_first` proved the same text |
| `one_encapsulation_without_step_back` | lemma | A helper that was not needed |
| `rollback_excuses_confirmation_classical` | lemma | The own-record excuse is the tighter claim |
| `unpinned_step_back_replays_revealed_expected_tag` | lemma | A counter-trace to a formula that was replaced |

Several lemmas of the model also stand here in an earlier form, under their
own names: some are false as they stood, the others were replaced for the
reason given.

## Five rollback traces

What was tried for five exists-trace lemmas under `-DSTEPBACK` before the
form in `v6.spthy` found them ([TACTICS.md](TACTICS.md), "Five rollback
traces"). Runs of 600 s each unless marked, 8 GB heap.

The lemmas: `step_back_breaks_agreement`, `exec_step_back_mismatch_is_flagged`,
`k2_window_step_back`, `exec_step_back_to_offered_recovers` and
`exec_reflected_secret_with_peer_seed_revealed`.

### What did not find the traces

| Form | Search | Tactic | Result |
|---|---|---|---|
| original | default (`DFS`) | heuristic `s` | none finished: 3600 s, 11.8 to 13.5 GB (heap for `step_back_breaks_agreement`) |
| original | default | heuristic `s`, token form | four did not finish in 3600 s; `exec_step_back_to_offered_recovers` found (27 steps, 2003 s) |
| `_path` | default | heuristic `s` | none finished, 5.8 to 7.7 GB |
| `_path` | default | `state_first` | `exec_step_back_to_offered_recovers_path` found (25 steps, 180 s); the other four did not finish |
| `_path` | default | `reveal_state_first` (below) | reflected lemma, no flag and STEPBACK: did not finish |
| `_path` | default, `--bound=40` | heuristic `s` | `step_back_breaks_agreement_path`: heap after 1513 s |
| original | `SEQDFS` | file heuristic `I` | all five under STEPBACK did not finish, 2.1 to 3.9 GB; the reflected lemma **with no flag** found (41 steps, 268 s) |

What found them: the `_path` form, `state_first` and `--stop-on-trace=SEQDFS`
together (README, "Results"). The combinations in the table were not enough
for four of the five; the pin with `SEQDFS` but without `state_first`, and
`state_first` with `SEQDFS` but without the pin, were not tried.

## `reveal_state_first`

Built from the `s_probe` log (below) of a failed run under heuristic `s`: states first, then
the step-back disjunctions that close a branch, then the reveals and where
they came from, attacker knowledge last. With `SEQDFS` it found the reflected
trace in the same 43 steps and 46 s as `state_first`, so it added nothing and
was dropped. It may help a lemma whose reveal sources split the search.

```
tactic: reveal_state_first
presort: I
prio:
  regex "(New|Offered|AwaitingOffer)\("
prio:
  regex "StepBack"
prio:
  regex "Reveal(EC|Seed|HeldSecret|Record)\("
prio:
  regex "!(EcKey|SeedOf|HeldSecret)\("
prio:
  regex "(PendingSeed|Encapsulated|Decapsulated|Derived)\("
deprio:
  regex "KU\("
```

## `s_probe`: logging the `s` order

A tactic is the only way to get Tamarin to print every call's open goals
and its pick. `s_probe` keeps heuristic `s`'s order and only turns that log
on. The prio matches no goal.

```
tactic: s_probe
presort: s
prio:
  regex "NeverMatchesAnyGoal"
```

Counting the picks of a killed run (3,823 calls of the reflected `_path`
lemma, no flag, 600 s): 1,489 attacker-knowledge goals, 867 sources of
`!EcKey` and `!SeedOf` (each reveal has three source rules), 506
disjunctions, 392 state facts, 12 `PendingSeed`.

## The two reflected-secret lemmas

Tried for `reflected_secret_never_agrees` and, under rollback,
`reflected_secret_root_secret` before `reflected_pair` and
`root_reflected` (TACTICS.md, "The two reflected-secret lemmas"). 8 GB heap.

| Tactic | Lemma, flags | Result | Why dropped |
|---|---|---|---|
| `reflected_pair` without the `Use` and `Number` lines, presort `s` | `reflected_secret_never_agrees`, no flag | verified (208 steps), 121 s | presort `I` was a little shorter |
| the same, presort `I` | `reflected_secret_never_agrees`, no flag, KEYCHANGE, CONFIRMFIRST, REJECTION, STEPBACK | verified, 176 to 432 steps, at most 171 s | token form: did not finish in 600 s (4.8 GB); one tactic for all six is simpler |
| `keys_first` with `Encapsulated`/`Decapsulated` last | `reflected_secret_root_secret`, STEPBACK, TOKENS | verified (2197 steps), 501 s, 6.2 GB | `root_reflected` takes 90 s and 1.7 GB |
| the same | `reflected_secret_root_secret`, STEPBACK | stopped at 900 s, 6 GB, still growing | the same |
| `root_reflected` with `KU( *'g'\^` ranked early | `reflected_secret_root_secret`, STEPBACK | stopped at 240 s | 304 of 332 knowledge picks were public EC keys |

The file's other tactics, as controls (300 s): `secrets_first` did not
finish `reflected_secret_never_agrees` with no flag (2.7 GB). `root_holder`
proves it under STEPBACK (1174 steps, 180 s, 3.1 GB, against 416 steps and
60 s with `reflected_pair`). Neither `root_holder` (4.3 GB) nor `secrets_first` (5.0 GB)
finished `reflected_secret_root_secret` under STEPBACK.

## Pins that found nothing

Pinned forms tried for exists-trace lemmas that SEQDFS alone
did not find, each with `state_first` and `--stop-on-trace=SEQDFS`, 600 s,
8 GB heap. None found a trace, so none is in `v6.spthy`; the one that did,
the reflected trace under `-DREJECTION`, is. Each keeps or implies every conjunct of
its original.

| Lemma | Flags | Pin added | Result |
|---|---|---|---|
| `forged_reply_tag_breaks_agreement_path` | REJECTION | `RevealEC(eA) @ q & AcceptedReply(eA, n, rootA, tA) @ ra & #q < #ra & #ra < #s` | did not finish, 2.6 GB |
| the same | STEPBACK, TOKENS | the same | did not finish, 4.7 GB |
| `exec_three_transfers_path` | STEPBACK, TOKENS | `Created(eA, ecA, kemA) @ ia & Created(eB, ecB, kemB) @ ib` | did not finish, 6.3 GB |
| `exec_crossed_offers_path` | STEPBACK, TOKENS | the same | did not finish, 6.5 GB |
| `exec_ciphertext_before_offer_path` | STEPBACK, TOKENS | the same | did not finish, 5.3 GB |

The three honest runs already fix the order of every step and forbid every
reveal, so binding each KEM key to its identity was the only pin left. All
five traces are found in the snapshot form (`-DSTEPBACK`, heuristic `s`)
and, for the forged reply tag, with no flag, KEYCHANGE and KEMBROKEN. The
lemmas as run (the forged-tag pin was the same under REJECTION):

```
lemma forged_reply_tag_breaks_agreement_path [heuristic={state_first}]:
  exists-trace
  "Ex eA eB n rootA rootB tA #c #s #t #q #ra.
      Compared(eA, eB, n) @ c & Seeded(eA, n, rootA) @ s & Seeded(eB, n, rootB) @ t
    & not (rootA = rootB)
    & RevealEC(eA) @ q & AcceptedReply(eA, n, rootA, tA) @ ra
    & #q < #ra & #ra < #s
    & (All e ec kem #i. Created(e, ec, kem) @ i ==> e = eA | e = eB)
    & not (Ex e #r. RevealSeed(e) @ r)
    & not (Ex e #r. RevealRecord(e) @ r)
    & not (Ex e #r. StepBack(e) @ r)"

lemma exec_three_transfers_path [heuristic={state_first}]:
  exists-trace
  "Ex eA eB n root t kA kB kemA kemB ecA ecB #ia #ib #ea #eb #ra #sa #cb #sb #c.
      Encapsulated(eB, kB, kemA) @ eb & Encapsulated(eA, kA, kemB) @ ea
    & AcceptedReply(eA, n, root, t) @ ra & Seeded(eA, n, root) @ sa
    & AcceptedConfirmation(eB, n, root, t) @ cb & Seeded(eB, n, root) @ sb
    & Compared(eA, eB, n) @ c
    & #eb < #ea & #ea < #ra & #ra < #sa & #sa < #cb & #cb < #sb
    & Created(eA, ecA, kemA) @ ia & Created(eB, ecB, kemB) @ ib
    & (All e ec kem #i. Created(e, ec, kem) @ i ==> e = eA | e = eB)
    & not (Ex e #r. RevealEC(e) @ r)
    & not (Ex e #r. RevealSeed(e) @ r)
    & not (Ex e #r. RevealRecord(e) @ r)
    & not (Ex e #r. StepBack(e) @ r)"

lemma exec_crossed_offers_path [heuristic={state_first}]:
  exists-trace
  "Ex eA eB n root t kA kB kemA kemB ecA ecB #ia #ib #ea #eb #ra #rb #sa #sb #pa #pb #c.
      Encapsulated(eA, kA, kemB) @ ea & Encapsulated(eB, kB, kemA) @ eb
    & AcceptedReply(eA, n, root, t) @ ra & AcceptedReply(eB, n, root, t) @ rb
    & Seeded(eA, n, root) @ sa & Seeded(eB, n, root) @ sb
    & PeerConfirmed(eA, n, root, t) @ pa & PeerConfirmed(eB, n, root, t) @ pb
    & Compared(eA, eB, n) @ c
    & #ea < #eb & #eb < #ra & #ra < #rb & #rb < #sa & #sa < #sb
    & Created(eA, ecA, kemA) @ ia & Created(eB, ecB, kemB) @ ib
    & (All e ec kem #i. Created(e, ec, kem) @ i ==> e = eA | e = eB)
    & not (Ex e #r. RevealEC(e) @ r)
    & not (Ex e #r. RevealSeed(e) @ r)
    & not (Ex e #r. RevealRecord(e) @ r)
    & not (Ex e #r. StepBack(e) @ r)"

lemma exec_ciphertext_before_offer_path [heuristic={state_first}]:
  exists-trace
  "Ex eA eB n root t kA kB kemA kemB ecA ecB #ia #ib #ea #eb #da #sa #cb #sb #c.
      Encapsulated(eB, kB, kemA) @ eb & Decapsulated(eA, kB) @ da
    & Encapsulated(eA, kA, kemB) @ ea & Seeded(eA, n, root) @ sa
    & AcceptedConfirmation(eB, n, root, t) @ cb & Seeded(eB, n, root) @ sb
    & Compared(eA, eB, n) @ c
    & #eb < #da & #da < #ea & #ea < #sa & #sa < #cb & #cb < #sb
    & Created(eA, ecA, kemA) @ ia & Created(eB, ecB, kemB) @ ib
    & (All e ec kem #i. Created(e, ec, kem) @ i ==> e = eA | e = eB)
    & not (Ex e #r. RevealEC(e) @ r)
    & not (Ex e #r. RevealSeed(e) @ r)
    & not (Ex e #r. RevealRecord(e) @ r)
    & not (Ex e #r. StepBack(e) @ r)"
```

## The eight open traces

Tried before the pins in `v6.spthy` found seven token-form rows and the
REJECTION forged tag (TACTICS.md, "Eight more traces"). Every run 600 s,
SEQDFS unless marked, 8 GB heap; DNF is "did not finish".

| Lemma, flags | Form | Tactic | Result |
|---|---|---|---|
| `exec_three_transfers`, `exec_crossed_offers`, `exec_ciphertext_before_offer`, token form | original | `s` order | DNF, 1.8 to 5.6 GB |
| `step_back_breaks_agreement_path`, `exec_step_back_mismatch_is_flagged_path`, reflected `_path`, token form | the snapshot pins | `I` order (no `state_first`) | DNF, 2.1 to 3.1 GB |
| `forged_reply_tag_breaks_agreement`, token form | original | `s` order | DNF, 3.7 GB |
| `exec_three_transfers`, token form | original | `Use\(` first, presort `s` | stopped at about 250 s for `token_first`; not ranked |
| `step_back_breaks_agreement`, `exec_step_back_mismatch_is_flagged`, token form | `_path` + `StepBackTo(eA, eA) @ b`, no `Derived` at the first and the second encapsulation | `token_first` | DNF, 1.8 and 2.1 GB: the second encapsulation is the awaiting-offer step, which derives, so the pin excluded the trace |
| the same | that pin with `Derived(eA, n, rootA, t2) @ e2` | `token_first` | DNF, 1.1 GB each |
| the same | also Bob's encapsulation and confirmation, and no encapsulation when Alice derives | `token_first` | DNF, 0.8 GB; `step_back_breaks_agreement` also stopped at 14 min of a 3600 s run, the mismatch at 8 min |
| `step_back_breaks_agreement`, token form | the previous pin | `pin_first` | verified (45 steps), 342 s, 1.4 GB: dropped for the pin in the file (131 s) |
| the same, both rows | the pin in the file plus Alice's decapsulations at d, at a replayed reply after the step back, and Bob's at his confirmation | `pin_first` | verified (39 and 43 steps), 111 and 171 s: more conjuncts for no gain |
| `step_back_breaks_agreement`, token form | existing `_path` | `token_first` | DNF |
| `forged_reply_tag_breaks_agreement`, token form | the pin under "Pins that found nothing", after `seed_secret` | `fail_first` | DNF, 2.2 GB |
| the same | the pin in the file, without `seed_secret` | `fail_first` | DNF, 1.1 GB: the helper is needed |
| `exec_key_change`, KEYCHANGE | original | `state_first`; `KeyChanged`/`Created` then states first, presort `s` and `I` | DNF, 1.1 to 1.5 GB; 74 to 103 tactic calls in 600 s |

Three `[reuse]` helpers were proposed for the honest token rows: an identity
encapsulates, decapsulates or derives at most once unless it stepped back.
The first, `one_encapsulation_without_step_back`, verified (120 steps,
111 s, `token_first`). None was needed once the rule-selecting pins found
the traces, so none is in the file:

```
lemma one_encapsulation_without_step_back [reuse, heuristic={token_first}]:
  "All e k1 kem1 k2 kem2 #i #j.
      Encapsulated(e, k1, kem1) @ i & Encapsulated(e, k2, kem2) @ j
    ==> #i = #j | (Ex #b. StepBack(e) @ b)"
```

Under `-DREJECTION` the fuller forged-tag pins with `fail_first` were
queued but not run: the pin with no rejection was found first (522 s).

## Formulas the reveal fix replaced

A review found that the record reveals left out the expected peer tag that the
pending and seeded records hold. With the tag in the reveals, these formulas
are false, so they now excuse a reveal of the side's own record. As they stood
before:

```
lemma expected_tag_origin [reuse, heuristic={tag_origin}]:
  "All eA eB n root t tag #c #x #j.
      Compared(eA, eB, n) @ c & ExpectsTag(eA, n, root, t, tag) @ x & KU(tag) @ j
    ==> (Ex #d. Derived(eB, n, root, t) @ d & #d < #j)
      | (Ex #r. RevealSeed(eB) @ r)
      | (Ex #r. RevealHeldSecret(eA) @ r)"

lemma late_confirmation_implies_peer_derived [heuristic={tag_origin}]:
  "All eA eB n root t #c #a.
      Compared(eA, eB, n) @ c & PeerConfirmed(eA, n, root, t) @ a
    ==> (Ex #d. Derived(eB, n, root, t) @ d & #d < #a)
      | (Ex #r. RevealSeed(eB) @ r)
      | (Ex #r. RevealHeldSecret(eA) @ r)"

lemma agreement_compared_against_every_ec_key [heuristic={confirmed_pair}]:
  "All eA eB n rootA rootB #c #s #t.
      Compared(eA, eB, n) @ c & Seeded(eA, n, rootA) @ s & Seeded(eB, n, rootB) @ t
    ==> rootA = rootB
      | (Ex #r. RevealSeed(eA) @ r)
      | (Ex #r. RevealSeed(eB) @ r)
      | (Ex #r. StepBack(eA) @ r)
      | (Ex #r. StepBack(eB) @ r)"
```

The same helper stood three times (`tag_origin`, and `tag_sender` with
KEYCHANGE and with rollback). The counter-traces: with no flag the attacker
reads Alice's pending record and sends Bob's confirmation tag, and Bob
never derived (13 steps); under `-DCONFIRMFIRST` both pending records give
the tags and both sides seed different roots (33 to 38 steps). The
alternative of storing a hash of the expected tag, which would keep these
formulas, was not taken: a reader of the pending record already holds the
root, and a reader of the seeded record holds the chains made from it.

`exec_step_back_to_offered_recovers` and its `_path` pin did not order A's
seeding after its accepted confirmation, so they also matched a trace in
which A seeds from the pending seed it rolled back from. Both
gain `& #ca < #sa`.

## What was tried for the reveal fix

What was tried for the I-3 family, the helper and the slow rows before the
forms in `v6.spthy`, with the reason each was dropped. Runs 1200 s and 8 GB
heap unless marked. A "pruned copy" has rules removed, so a trace found
there is a trace of the full model. A "probe" keeps every rule and only
the lemmas the row needs.

### I-3 without the own-record excuse

`confirmation_implies_peer_derived` as before the reveal fix, and its
classical half as first added:

```
lemma confirmation_implies_peer_derived [heuristic={tag_origin}]:
  "All eA eB n root t #c #a.
      Compared(eA, eB, n) @ c & AcceptedConfirmation(eA, n, root, t) @ a
    ==> (Ex #d. Derived(eB, n, root, t) @ d & #d < #a)
      | (Ex #r. RevealSeed(eB) @ r)
      | (Ex #r. RevealHeldSecret(eA) @ r)"

lemma confirmation_implies_peer_derived_classical [heuristic={keys_first}]:
  "All eA eB n root t #c #a.
      Compared(eA, eB, n) @ c & AcceptedConfirmation(eA, n, root, t) @ a
    ==> (Ex #d. Derived(eB, n, root, t) @ d & #d < #a)
      | (Ex #r. RevealEC(eA) @ r)
      | (Ex #r. RevealEC(eB) @ r)"
```

- **False under rollback.** A accepts Bob's reply, the attacker reads A's
  pending record (now with the expected tag), A steps back to offered and
  accepts the replayed tag; Bob never derived. Found in 16 steps
  (`-DSTEPBACK`) and 21 steps (token form) on a pruned copy, for both
  lemmas (the classical half 22 in the token form), and in 23 steps on the
  full model as the witness `unpinned_step_back_replays_revealed_expected_tag`
  (1191 s, 6.5 GB).
- **Unfinished elsewhere.** I-3 did not finish at 1200 s with no flag,
  `-DKEYCHANGE`, `-DCONFIRMFIRST` and `-DREJECTION` (7.8 to 8.7 GB); before
  the reveal fix it was proved there in 56 to 106 steps.
- **The classical half proved without the excuse** in five configurations:
  no flag 254 steps, `-DCONFIRMFIRST` 250, `-DREJECTION` 596, `-DKEMBROKEN`
  56, and `-DKEYCHANGE` 702 with `keys_not_chain`.
- **Dropped:** both lemmas got the own-record excuse in every configuration,
  so the formula is the same everywhere. The excuse was then ordered (below).

### The unordered own-record excuse

The helper with five disjuncts, and I-3, the late confirmation and the
classical half with the two own-record excuses at any time:

```
lemma expected_tag_origin [reuse, heuristic={tag_record}]:
  "All eA eB n root t tag #c #x #j.
      Compared(eA, eB, n) @ c & ExpectsTag(eA, n, root, t, tag) @ x & KU(tag) @ j
    ==> (Ex #d. Derived(eB, n, root, t) @ d & #d < #j)
      | (Ex #r. RevealSeed(eB) @ r)
      | (Ex #r. RevealHeldSecret(eA) @ r)
      | (Ex #r. RevealPendingSeed(eA) @ r)
      | (Ex #r. RevealSeededRecord(eA) @ r)"

lemma confirmation_implies_peer_derived [heuristic={tag_origin}]:
  "All eA eB n root t #c #a.
      Compared(eA, eB, n) @ c & AcceptedConfirmation(eA, n, root, t) @ a
    ==> (Ex #d. Derived(eB, n, root, t) @ d & #d < #a)
      | (Ex #r. RevealSeed(eB) @ r)
      | (Ex #r. RevealHeldSecret(eA) @ r)
      | (Ex #r. RevealPendingSeed(eA) @ r)
      | (Ex #r. RevealSeededRecord(eA) @ r)"

lemma confirmation_implies_peer_derived_classical [heuristic={keys_first}]:
  "All eA eB n root t #c #a.
      Compared(eA, eB, n) @ c & AcceptedConfirmation(eA, n, root, t) @ a
    ==> (Ex #d. Derived(eB, n, root, t) @ d & #d < #a)
      | (Ex #r. RevealEC(eA) @ r)
      | (Ex #r. RevealEC(eB) @ r)
      | (Ex #r. RevealPendingSeed(eA) @ r)
      | (Ex #r. RevealSeededRecord(eA) @ r)"
```

`late_confirmation_implies_peer_derived` had the same two excuses as I-3.
The helper stood in four copies: `tag_record` with no flag, `-DCONFIRMFIRST`
and `-DREJECTION`, `tag_sender` under `-DKEYCHANGE` and `-DSTEPBACK`.

- **Results.** The helper: 82, 114, 314, 298, 130 and 72 steps (no flag,
  KEYCHANGE, STEPBACK, token form, REJECTION, CONFIRMFIRST). I-3: 14 steps
  in five configurations, 26 under `-DREJECTION`, falsified under
  `-DKEMBROKEN` (32 steps). The classical half: no flag 98, KEYCHANGE 246,
  STEPBACK 2076, token form 2416, CONFIRMFIRST 98, KEMBROKEN 56, REJECTION
  224 steps. The ordered texts prove in the same steps, except under
  `-DCONFIRMFIRST` (I-3 12, the classical half 96).
- **What it cost.** The lemmas were silent on every trace in which A's
  record was read, also after A accepted. Under `-DCONFIRMFIRST` the
  seeded record holds no expected tag, so its excuse covered nothing, and
  `agreement_compared_against_every_ec_key` no longer finished (1200 s,
  8.8 GB; 168 steps before the reveal fix).
- **Dropped:** the excuses are now ordered: the record was read before the tag
  became known (`#r < #j`) or before A accepted (`#r < #a`), and the helper
  under `-DCONFIRMFIRST` has no `RevealSeededRecord(eA)`; the agreement lemma
  then verifies in 162 steps.

### `tag_sender`

The helper's tactic under `-DKEYCHANGE` and `-DSTEPBACK` until `tag_record`
replaced it:

```
tactic: tag_sender
presort: s
prio:
  regex "ExpectsTag\("
prio:
  regex "=[[:space:]]*h\(<'safety/v3'"
prio:
  regex "RevealHeldSecret"
prio:
  regex "KU\( *mac\("
prio:
  regex "KU\( *kdf\([^@]*v6/kc"
prio:
  regex "KU\( *~(mySs|k)[^a-zA-Z]"
deprio:
  regex "KU\( *kdf\([^@]*v6/reply"
deprio:
  regex "RevealEC"
deprio:
  regex "RevealSeed"
```

`tag_record` proves the helper in the same steps there (114 and 314), so
one tactic serves every copy and `tag_sender` is gone.

### `keys_first` where a tactic of its own replaced it

| Lemma, flags | With `keys_first` | Replaced by |
|---|---|---|
| `confirmation_implies_peer_derived_classical`, KEYCHANGE | heap after 3384 s (11.3 GB); an 80 s probe did not finish either | `keys_not_chain`: 702 steps without the own-record excuse, 246 now |
| `agreement_compared`, KEYCHANGE | did not finish at 1200 s (7.0 GB) and 3600 s (12.0 GB); before the fix 592 steps | `keys_not_chain`: 484 steps, 120 s |
| `reflected_secret_root_secret`, no flag | 3259 steps, 601 s, 6.5 GB (before the fix 231 steps) | `root_reflected`: 203 steps, 60 s |
| the same, CONFIRMFIRST | 2597 steps, 380 s, 4.3 GB (before 341) | 245 steps, 50 s |
| the same, REJECTION | 5229 steps, 1242 s, 8.3 GB (before 284) | 339 steps, 140 s |
| the same, KEYCHANGE | did not finish at 1200 s and 3600 s (12.5 GB; before 591) | 845 steps, 130 s |

`keys_first` still serves every other lemma that names it. Why the
replacements work: [TACTICS.md](TACTICS.md), "After the reveal fix".

### `reflected_secret_root_secret` above the helper

Under `-DKEYCHANGE`, the lemma moved above `expected_tag_origin` so it
would not see the helper, with `keys_first`: did not finish in 600 s
(6.2 GB, probe). The helper was not the cause; `root_reflected` in place
proved it (845 steps), so the lemma stays where it was.

### Diagnosis candidates not taken

Written for the rollback counter-trace before the own-record excuse, on the
pruned copy and under `#ifdef STEPBACK & not KEMBROKEN`:

```
lemma rollback_excuses_confirmation_classical [heuristic={keys_first}]:
  "All eA eB n root t #c #a.
      Compared(eA, eB, n) @ c & AcceptedConfirmation(eA, n, root, t) @ a
    ==> (Ex #d. Derived(eB, n, root, t) @ d & #d < #a)
      | (Ex #r. RevealEC(eA) @ r)
      | (Ex #r. RevealEC(eB) @ r)
      | (Ex #b. StepBack(eA) @ b)"

tactic: own_record_first
presort: s
prio:
  regex "(RevealPendingSeed|RevealSeededRecord)"
prio:
  regex "RevealEC"
prio:
  regex "=[[:space:]]*h\(<'safety/v3'"
prio:
  regex "KU\( *mac\("
prio:
  regex "KU\( *kdf\([^@]*v6/kc"
prio:
  regex "KU\( *'g'\^\("
deprio:
  regex "KU\( *kdf\([^@]*v6/reply"
deprio:
  regex "KU\( *'g'\^~"
deprio:
  regex "RevealSeed\("
```

- `rollback_excuses_confirmation_classical` excuses any rollback of A, as
  `reply_tag_implies_peer_encapsulated` does. Pruned copy: verified, 30
  steps. Not run on the full model. Dropped for the own-record excuse, the
  tighter claim: the counter-trace needs A's record, not just a rollback.
- `own_record_first` on the classical half with the own-record excuse.
  Pruned copy: verified, 27 steps; full model: did not finish in 115 s (25
  tactic calls). Dropped: `keys_first` proved the same text (2076 steps
  under `-DSTEPBACK`).

### The one-premise seeded reveal

Outside `-DCONFIRMFIRST` the seeded reveal takes two premises that need not
share a root:

```
rule Reveal_record_when_seeded:
  [ !SeededChains(~e, chains), !Expected(~e, number, root, transcript, peerTag) ]
  --[ RevealRecord(~e), RevealSeededRecord(~e) ]->
  [ Out(<chains, peerTag>) ]
```

The alternative reads `!Expected` alone:

```
rule Reveal_record_when_seeded:
  [ !Expected(~e, number, root, transcript, peerTag) ]
  --[ RevealRecord(~e), RevealSeededRecord(~e) ]->
  [ Out(<chain(root), peerTag>) ]
```

The attacker learns the same terms: `Seed_chains` makes both facts for one
root in one step, and a pair can be taken apart and rebuilt. Under rollback
the two-premise rule pairs any chain with any expected tag (36 source cases
per tag goal, 38 in the token form), which is the memory floor of every
rollback row. Probe under `-DSTEPBACK`, 600 s:
`root_secrecy_compared` 6 steps, 40 s, 0.6 GB (1.9 GB with the rule in the
file); `expected_tag_origin` 166 steps, 50 s, 1.0 GB (314 steps, 2.9 GB).

Not taken so far: it is a rule change, so every row of the six
configurations that have the rule would have to rerun (about 220 rows, 7 h or
more), for a gain shown on two rows. It touches the lemmas that excuse or
forbid a seeded-record reveal: I-3 for the late confirmation, K2 and the K2
window traces. It is a candidate for the next change of the model.
