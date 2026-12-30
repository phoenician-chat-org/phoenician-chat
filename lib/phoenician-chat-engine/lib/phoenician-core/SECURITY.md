# Reporting a security problem

Please write to **security@phoenician.chat** rather than creating a public
issue or post.

This covers the code in this folder, the handshake specification
([docs/v6-handshake.md](docs/v6-handshake.md)) and the formal model
([formal/v6.spthy](formal/v6.spthy)). Problems in the Phoenician app go to
the same address.

## What to send

- What an attacker can do, and what they need to have first: the network, a
  copy of the files, the unlocked device, a contact's keys.
- The version. For this code it is the tag or the `version` in
  `package.json`; for the app it is the app's version and whether it runs on
  Android or Linux.
- The steps or a short script that shows it, against test contacts. Please
  don't send real messages, keys, PINs or profile files, yours or anyone
  else's.
- The file and function, or the section of the specification, if you know it.
- If you want to be named when the fix is published, the name to use.

A report without a working example is still welcome. So is a doubt about the
design: a step in the specification that doesn't follow, or a lemma that says
less than the text claims.

## What we already know

The limits of the handshake are in sections 13 and 15 of
[docs/v6-handshake.md](docs/v6-handshake.md), and those of the app at
<https://phoenician.chat/security/>. A way around one of them, or a limit
that is missing there, is worth a report.

Nobody outside the project has audited this code, the specification or the
model.

## Fixes

This code changes only with a release of the Phoenician app, so a fix here
arrives with the app release that carries it.
