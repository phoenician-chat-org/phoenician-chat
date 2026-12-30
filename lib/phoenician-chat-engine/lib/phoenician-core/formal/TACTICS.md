# How the hard proofs of the v6 model were made to finish

This page covers the lemmas of [v6.spthy](v6.spthy) that Tamarin's own
heuristics did not finish, and the goal order (a *tactic*) or the pinned form
that finished them. It starts with two reuse helpers that stopped finishing
once the model allowed state rollback. No tactic changes a rule or a lemma
formula ("Why this is sound").

The words and configurations used here are defined in [README.md](README.md),
"Words used here" and "Running v6"; what the results mean is in
[REPORT.md](REPORT.md). The times and step counts in the sections before
"After the reveal fix" are from the runs that solved each problem, when the
record reveals were one term shorter. README's tables ("Results") hold those of
today's file, which are often higher.

## The problem

`-DSTEPBACK` lets a device return to a state it held earlier, with that
state's secrets (a rollback by one store write). Two helpers that every
all-traces lemma under that flag reuses then stopped finishing:

| Helper | Says | Without rollback | With rollback, before |
|---|---|---|---|
| `root_secrecy_compared_peer_seed_only` | a compared pair's roots stay secret unless the peer's seed, the own held secret or a pending root leaks | verified | not finished: 3600 s, 10.7 GB |
| `expected_tag_origin` | the confirmation tag a side expects is known only after the peer derived the same roots, or a seed or held secret leaks | verified | not finished: 3600 s, 11.1 GB |

Because both are `[reuse]`, every lemma after them was only "verified,
resting on an unproved helper". Longer runs and the built-in heuristics (`s`
and `I`) did not help.

## What we found

The cost was the **order of goals**, not the property and not the rollback
rules themselves.

- **A goal that closes the branch was left open.** For
  `root_secrecy_compared_peer_seed_only` the old tactic (`secrets_first`)
  solved `KU(kdf(…))` and `KU(~…)` goals first. A reuse lemma had already
  added the disjunction `RevealSeed(peer) ∥ RevealHeldSecret(own)`, which the
  lemma's negated conclusion refutes outright. That goal was open, and not
  chosen, in 410 of 1,299 tactic calls of the 3600 s run.
- **The goals solved instead have more sources under rollback.** Every
  solved knowledge goal reached a state premise, such as the `!Number` fact
  behind the safety number. Each rollback rule is a second source of those
  premises. At depth 5 the tree held 144 safety-number cases with rollback
  against 22 without. No goal naming the rollback action `StepBack` appeared
  in any of the 1,299 calls: the growth was all source cases.
- **`expected_tag_origin` showed the same pattern.** Its tactic
  (`tag_origin`) ranked every reveal goal and every key-derivation goal early,
  and never the safety-number equation. Under rollback the goals ranked first
  were reveals the lemma never mentions: `RevealEC` (420 calls), `RevealSeed`
  (353) and the `ecdh_secret` disjunction over `RevealEC` (715), plus reply
  tags (241).

How we measured it: a run with a tactic logs, for every step, the open goals
and the one the tactic ranked first. Counting the first-ranked goal by kind
over a killed run shows where the search goes. A `--bound=N` tree, compared
with and without the flag, shows which goals multiply.

## The fix: rank the closing goals first

Each helper gets its own tactic, declared under `#ifdef STEPBACK`:

```
tactic: root_holder
presort: s
prio:
  regex "Seeded\("
prio:
  regex "PendingSeed\("
prio:
  regex "=[[:space:]]*h\(<'safety/v3'"
prio:
  regex "RevealHeldSecret"
prio:
  regex "PendingRoot\("
prio:
  regex "KU\( *kdf\([^@]*v6/roots"
prio:
  regex "KU\( *~(mySs|k)[^a-zA-Z]"
deprio:
  regex "KU\( *kdf\([^@]*v6/reply"
deprio:
  regex "RevealEC"
deprio:
  regex "RevealSeed"
```

`tag_sender` had the same shape. It ranked `ExpectsTag(`, the safety-number
equation, `RevealHeldSecret`, `KU(mac(`, the confirmation key
`KU(kdf(…v6/kc…))` and the own secret first, and the same three last.
`tag_record` has replaced it since the reveal fix (below).

The lemma names its tactic, and the flag selects one of two copies with the
same formula:

```
#ifdef not KEMBROKEN & STEPBACK
lemma root_secrecy_compared_peer_seed_only [reuse, heuristic={root_holder}]:
  "…same formula as the copy without STEPBACK…"
#endif
```

The rule behind both tactics: first pin the trace (the seeding or tag facts
in the lemma), then the safety-number equation that ties the two identities
together, then the disjunctions the negated conclusion refutes. Ask for
secrets only after that. Reveals the conclusion doesn't mention, and the
reply tags, go last.

## Results

| Lemma | Flags | Before | With its tactic |
|---|---|---|---|
| `root_secrecy_compared_peer_seed_only` | STEPBACK | not finished, 3600 s, 10.7 GB | 306 steps, 264 s, 1.0 GB |
| | STEPBACK, TOKENS | not finished, 3600 s, 11.6 GB | 174 steps, 65 s, 0.7 GB |
| `expected_tag_origin` | STEPBACK | not finished, 3600 s, 11.1 GB | 98 steps, 155 s, 0.6 GB |
| | STEPBACK, TOKENS | not finished, 3600 s, 9.0 GB | 80 steps, 36 s, 0.5 GB |
| | KEYCHANGE | not finished, 1200 s and 3600 s (heap) | 86 steps, 131 s, 0.3 GB |

The proof of `root_secrecy_compared_peer_seed_only` never solves a `!Number`
premise and opens no rollback case. With both helpers proved, every
all-traces lemma that rests on them verifies under rollback. That includes
root secrecy, agreement, K2, I-3 and unknown key share, mostly in under five
minutes.

## Five rollback traces: pin, `state_first`, SEQDFS

Five exists-trace lemmas under rollback did not finish in an hour, among
them `step_back_breaks_agreement`, the trace that shows agreement needs its
rollback excuse. A tactic log of one (`s_probe` in
[DROPPED.md](DROPPED.md)) showed the prover settling the identities and the
root early, then spending its calls on attacker knowledge of public values
and on where each reveal came from: three rules make each of `RevealSeed`
and `RevealEC`, so every public key splits the tree.

Three changes together found all five, each in under four minutes and
1 GB:

- **A pinned form** (`<lemma>_path`) beside the original names the steps
  the trace needs: a second encapsulation, the step back to offered, the EC
  key reveal.
- **`state_first`** settles the protocol states before anything else.
- **`--stop-on-trace=SEQDFS`** searches depth first and stops at the first
  trace. The default search works in rounds of growing depth and finishes
  each round's whole tree first; the reflected trace is 43 steps deep.

The pin alone, the pin with `state_first`, and SEQDFS without the pin did
not find the other four; `exec_step_back_to_offered_recovers` needs no
SEQDFS. The pin with SEQDFS but without `state_first` was tried only in
the token form, where it found nothing either. The
runs and the dropped `reveal_state_first` tactic are in
[DROPPED.md](DROPPED.md). With no flag, KEYCHANGE and CONFIRMFIRST the
reflected-secret sanity trace needs no pin: SEQDFS alone finds it (41 to
46 steps), unfound before in any of them; under REJECTION the pin finds it.
SEQDFS alone also found three token-form sanity traces. The eight rows
still open after that are the next section.

## Eight more traces: the token form and the rejection rules

Seven exists-trace lemmas were found in the snapshot form of rollback but
not in the token form, and one, the forged reply tag, not under
`-DREJECTION`. Each was then found by a pinned form, in 86 to 167 s and at
most 1.7 GB (on today's file 170 to 231 s and at most 3.6 GB). Goal logs (`s_probe`) of the failed runs
showed where each search went.

- **The token form leaves an identity's rule instances unmerged.** In the
  snapshot form a rule instance that needs `New`, `Offered` or
  `AwaitingOffer` consumes that linear state, so a second instance for the
  same identity is refuted as soon as its premise is solved. In the token
  form the states are persistent facts; only the linear `Use` token ties an
  instance to the one before it. Heuristic `s` ranks the `Use(~e, ~e)`
  premises of extra instances last: in 1,478 calls of `exec_three_transfers`
  it picked none of them, and up to six sat open per call. A wrong rule
  choice was refuted only at the bottom of its subtree, 121 calls for each
  safety-number case. The trace itself is a few steps deeper (31 against 22).
- **A pin that names which rule makes each step.** `Encapsulated` comes from
  the offer received when new and from the offer received while awaiting
  it; only the second also logs `Derived`. A conjunct such as
  `not (Ex m o u. Derived(eB, m, o, u) @ eb)` refutes the wrong rule the
  moment its node is made, without waiting for the token. With the tactic
  below, the three honest runs and the reflected-secret trace were found in
  86 to 154 s. With `s` alone, or with the earlier pin that only bound the
  KEM keys, they were not.
- **The step-back rows needed the trace spelled out.** The snapshot trace
  is: Alice offers when new, derives Bob's root, steps back to new, takes a
  ciphertext when new, and derives her own root on the offer while awaiting
  it. A first pin that said the second encapsulation does not derive
  excluded exactly that trace. With it corrected, the search still spent
  every call inside one impossible case for Alice's pending seed: `s` ranks
  `PendingSeed` before the action goal that refutes it. `pin_first` ranks
  the action goals first and `PendingSeed` last; with conjuncts that tie
  every `Derived` and `Encapsulated` of both identities to the named steps
  the trace was found in 86 s (`step_back_breaks_agreement_token_path`) and
  87 s (the flagged mismatch).
- **The forged reply tag fails on attacker knowledge.** Here the cost was
  not the token: 192 of 381 picks were attacker knowledge, most of it of a
  seed or a held secret, each a branch that must fail. A `[reuse]` helper `seed_secret`
  (the attacker knows a KEM seed only after its reveal, 7 steps) closes
  those branches at once, and `fail_first` ranks them first. With a pin of
  both encapsulations and both accepted replies the token-form trace is
  found in 45 steps; without the helper it was not, in 600 s.
- **Under `-DREJECTION` the forged trace only needed the rejection rules
  out of the way.** Four of its rules are more sources of `PendingSeed`. The
  pinned form adds `not (Ex e #j. Rejected(e) @ j)`, which closes each of
  them at once; with heuristic `s` and SEQDFS the 26-step trace of the
  run without the flag is found (167 s; 522 s in the first run). The
  trace uses no rejection rule, which is all the sanity lemma asks.

The three tactics are under `#ifdef STEPBACK & TOKENS`. `token_first`
binds the state first, so the token has one live source:

```
tactic: token_first
presort: s
prio:
  regex "!(New|Offered|AwaitingOffer)\("
prio:
  regex "Use\("
prio:
  regex "StepBack"
deprio:
  regex "Number\("
deprio:
  regex "KU\("
```

`pin_first` adds the action goals (`Encapsulated`, `Decapsulated`,
`Derived`, `AcceptedReply`, `AcceptedConfirmation`, `SentConfirmation`,
`Flagged`) after those three and puts `PendingSeed` last. `fail_first`
ranks knowledge of `~seed`, `~k` and `~mySs` first, then the seed, record
and held-secret reveals, then the states and `Use`.

`exec_key_change` is still found only through `exec_key_change_path`. Its
runs made 74 to 103 tactic calls in 600 s, nearly every one a source of
`PendingSeed` over four identities: the cost is each step's solving, not
the goal order, and no tactic tried (`state_first`, `KeyChanged` and
`Created` first) changed it.

## The two reflected-secret lemmas: `reflected_pair`, `root_reflected`

Two all-traces lemmas about reflected secrets did not finish under `keys_first`:
`reflected_secret_never_agrees` in no configuration, and
`reflected_secret_root_secret` under rollback. Both were goal order again.

- **`reflected_secret_never_agrees` is term equality.** Every rule that
  seeds puts the side's own fresh secret into the root. A side that seeded
  on its own reflected secret has that secret in both slots, so a peer with
  the same root would hold the same fresh value: the same identity. No
  attacker knowledge is involved, yet `keys_first` solves knowledge goals
  first. `reflected_pair` ranks `Seeded`, `PendingSeed`, the states and the
  `Use` tokens first, and `!Number` and knowledge last. In the token form
  the states are persistent and only the `Use` tokens order an identity's
  steps. Without them ranked, a log of 439 calls picked `!Number` 184
  times and `Use` never, and did not finish in 600 s.
- **`reflected_secret_root_secret` has the conclusion of
  `root_secrecy_compared_classical`** and more premises. Under rollback its
  search picked the knowledge of the reply tags (95 of 246 knowledge
  picks) before the root's. `root_reflected` ranks the `RevealEC`
  disjunction (it closes at once), the other reveals, `PendingSeed`, the
  root and the ECDH value first. The reply tags, the public EC keys and
  the extra `Encapsulated`/`Decapsulated` premises go last. A first
  version that ranked `KU('g'^…)` early chased the public keys: match the
  ECDH value `'g'^(…)` only.

| Lemma | Flags | Before | With its tactic |
|---|---|---|---|
| `reflected_secret_never_agrees` | none, KEYCHANGE, CONFIRMFIRST, REJECTION, STEPBACK | not finished, 3600 s | 176 to 432 steps, 40 to 90 s, at most 1.3 GB |
| | STEPBACK, TOKENS | not finished, 3600 s | 720 steps, 130 s, 1.8 GB |
| `reflected_secret_root_secret` | STEPBACK | not finished, 3600 s, 11.4 GB | 1057 steps, 140 s, 2.2 GB |
| | STEPBACK, TOKENS | heap after 3052 s | 721 steps, 100 s, 1.7 GB |

Since the reveal fix `reflected_secret_root_secret` names
`root_reflected` in every configuration it runs in (below). Neither lemma
needed a helper or a move. The tactics tried
on the way are in [DROPPED.md](DROPPED.md).

## After the reveal fix: `tag_record`, `keys_not_chain`, `root_reflected`

The reveal fix made the pending and seeded record reveals output the expected
peer tag, and gave the helper and the I-3 lemmas the excuse that the side's own
record was read before (REPORT.md, "Key confirmation"). That gave the
attacker's knowledge of a tag new sources, and three goal orders had to change.
The figures here are of today's file (README, "Results"); "before" is the file
before the fix.

- **`tag_record`, the helper's one tactic.** `tag_sender` with two more
  ranks before the safety-number equation: the record facts
  (`PendingTag(`, `Expected(`) and the three reveals the helper excuses
  (`RevealPendingSeed`, `RevealSeededRecord`, `RevealHeldSecret`). A tag
  that came from a record reveal then closes on the excuse at once. With
  `tag_origin` the changed helper did not finish with no flag or
  `-DCONFIRMFIRST` (2349 s and 2247 s, about 10 GB; before: 3676 steps,
  783 s). With `tag_record` it takes 72 to 314 steps in every configuration
  that has it, at most 180 s and 3.6 GB. Under `-DKEYCHANGE` and
  `-DSTEPBACK` it proves the helper in the same steps as `tag_sender` (114
  and 314), so one tactic now serves every copy.
- **`keys_not_chain` under `-DKEYCHANGE`.** `keys_first` with `!EcKey(`
  last. `Accept_key_change` takes `!EcKey` as a premise and makes a new
  `!EcKey`, so each solved `!EcKey` goal opens a case that is one more key
  change and never closes a branch. A log of the classical half picked
  `!EcKey` 407 times and `splitEqs` 352 times in 1,607 calls; each
  `KU(mac(…))` goal cost about 14 picks. With `!EcKey` last a 115 s run
  made 273 calls, none of them `!EcKey`, and each `KU(mac(…))` goal took 4.
  `agreement_compared`: 484 steps, 120 s, 1.1 GB (with `keys_first` it did
  not finish at 3600 s, 12.0 GB; before, 592 steps). The classical half: 246
  steps, 80 s (with `keys_first` the heap ran out at 3384 s). It sits
  under `#ifdef KEYCHANGE & not STEPBACK & not KEMBROKEN`; the other
  configurations keep `keys_first`.
- **`root_reflected` for `reflected_secret_root_secret` everywhere.**
  With `keys_first` the lemma grew 8 to 18 times on the changed file: no
  flag 3259 steps, 601 s, 6.5 GB; `-DREJECTION` 5229 steps, 1242 s, 8.3 GB;
  `-DKEYCHANGE` did not finish at 3600 s. With `root_reflected`: 203, 245,
  339 and 845 steps, at most 140 s and 1.7 GB. The cause of the growth was
  not traced (the two new helper disjuncts account for 510 of the 3259
  steps).

```
tactic: tag_record
presort: s
prio:
  regex "ExpectsTag\("
prio:
  regex "(PendingTag|Expected)\("
prio:
  regex "Reveal(PendingSeed|SeededRecord|HeldSecret)"
prio:
  regex "=[[:space:]]*h\(<'safety/v3'"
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
  regex "RevealSeed\("

tactic: keys_not_chain
presort: I
prio:
  regex "Reveal"
prio:
  regex "KU\( *kdf\("
deprio:
  regex "!EcKey\("
```

What was tried and dropped on the way: [DROPPED.md](DROPPED.md), "What was
tried for the reveal fix".

## Why this is sound

A tactic only ranks the open goals. It cannot add or remove a trace, and a
proof that finishes is valid in any goal order. The rules, the restrictions
and every lemma formula are unchanged by a tactic. When `root_holder` and the
rollback helper's tactic were added, the file preprocessed for any other flag
set stayed identical line for line, so no other result moved.

A pinned `_path` lemma adds a formula but changes none: it keeps every
conjunct of its original, so a trace it finds is a trace of the original.
The search method only decides how the trace is looked for.

## Pitfalls

- Don't pass `--heuristic` on the command line for a lemma that names its
  own. We did not confirm which one wins, and every such run here passed none.
- The `#ifdef` preprocessor does not nest. Write each variant as a flat block
  with `&` conditions.
- Don't copy a tactic to another lemma. `root_holder` and `tag_sender` did
  **not** finish `agreement_compared_against_every_ec_key` (CONFIRMFIRST)
  or `confirmation_implies_peer_derived` (KEMBROKEN): each ran out of an
  8 GB heap after about 45 minutes. Each
  finished only with a tactic built from its own goal log: `confirmed_pair`
  and `forged_tag` (README, "Running v6").
- A lemma placed before the `[reuse]` helper it needs never sees it.
  `agreement_compared_against_every_ec_key` needed both its own tactic and
  a place after `expected_tag_origin`; either one alone did not finish.
- A tactic that hunts for a trace has to rank the attack's own goals first.
  Under KEMBROKEN the file's `tag_origin` chased where the peer's ciphertext
  came from, through ever more identities, and ran out of memory before it
  reached a 32-step attack.
- A long exists-trace lemma with free identities may not finish under any
  letter heuristic. `exec_key_change` did not, with `I`, `C` or `S`, nor its
  pinned forms with `s`. Its
  pinned form `exec_key_change_path` (identities, one key change, each
  handshake's steps in one order) finished in 42 steps only with
  `state_first`, which ranks the state facts first. A pinned form proves
  the original only if it keeps every conjunct of it; keep the original
  beside it, unfinished, rather than replace it.
- A tactic that finds a trace can sit on the edge of a search round.
  Tamarin looks for a trace in rounds of growing depth (4, 8, 16, 32, 64).
  `forged_tag` finds the KEMBROKEN `confirmation_implies_peer_derived`
  trace at exactly 32 steps, the last depth the 32 round accepts. A model
  change that makes the attack one step longer moves it to the 64 round,
  and the run most likely ends as "did not finish" again, not as a wrong
  result. Read a new "did not finish" there as this, before suspecting
  the lemma, and try `--stop-on-trace=SEQDFS`, which has no rounds.
- SEQDFS is not always faster. The KEMBROKEN
  `confirmation_implies_peer_derived` trace (32 steps) is found plainly in
  60 s, and was not found with SEQDFS in 1200 s (6.5 GB). Run a falsified
  row both ways before calling it lost.
- A trace one step longer leaves its search round. Since the reveal fix the
  pending reveal outputs a pair, so `k2_window_pending_seed` grew from 16 to 17
  steps and fell into the 32 round: no flag 390 s, `-DREJECTION` 1111 s.
  With SEQDFS it takes 110 to 410 s in the five configurations that run it
  so.
- Since the reveal fix the honest `exec_*` rows need `--heuristic=s` with no
  flag, `-DCONFIRMFIRST`, `-DKEMBROKEN` and `-DREJECTION`: with no flag
  `exec_three_transfers` took 1141 s and 6.4 GB in the file's order, and
  81 s and 0.7 GB with `s`. These lemmas name no tactic, so the rule
  against a command-line heuristic does not apply. The cause is not
  traced: giving either reveal rule back its text from before the fix
  did not help, and the `!PendingTag` facts on the derive rules are what is
  left.
- The memory floor under rollback has a known cause. The seeded reveal
  takes `!SeededChains` and `!Expected` as two premises that do not share
  a root, so under rollback it pairs any chain with any expected tag: 36
  source cases per tag goal under `-DSTEPBACK` and 38 in the token form,
  against 2 to 4 elsewhere. A 6-step row went from 0.4 to 1.9 GB. A reveal
  with `!Expected` alone, output `<chain(root), peerTag>`, gives the
  attacker the same terms; on a probe it cut that row to 0.6 GB and the
  helper from 314 to 166 steps. It is a rule change, so it was left for a
  later change of the model ([DROPPED.md](DROPPED.md), "The one-premise seeded
  reveal").

## What to review closely

- **The two helpers.** Everything under rollback rests on them, and their
  proofs are short only because of the goal order.
- **The rollback rules** (`Step_back_*`) and the two encodings in the
  README, "State rollback".
- **The pins.** Each `_path` and `_token_path` lemma must keep every
  conjunct of its original; the rule-selecting conjuncts
  (`not (Ex m o u. Derived(..) @ e)`) and the `All .. ==> #r = ..` lines
  only narrow which traces count.
- **`seed_secret`**, the helper the token form's forged-tag search
  reuses. A reused lemma only prunes an exists-trace search, so the trace
  found is a trace of the model whether or not the helper holds; a false
  helper could only hide a trace.
- **The pins' conjunct check.** The script that compared each pin with its
  original matched lines as substrings and never compared a `_token_path` with
  the `_path` it supersedes. A hand check of all 14 pins agrees with it.
- **The lemmas that still don't finish**, listed in REPORT.md, "What did not
  finish".
