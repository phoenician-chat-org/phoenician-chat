# Reporting a security problem

Please write to **security@phoenician.chat** if you find a security issue rather than creating a public
issue or post.

This document covers the whole Phoenician app on Linux and Android: the code in this
folder, the chat engine, the core, both network drivers, the packages, the
release files and their signatures, and the update check. It also covers the
handshake specification and the formal model in the core.

### Bundled libraries 

If the problem is in a bundled library from outside of Phoenician, please report it to that project and also let us know so that we can move to a fixed version. 

* [TokTok/c-toxcore](https://github.com/TokTok/c-toxcore)
* [simplex-chat/simplex-chat](https://github.com/simplex-chat/simplex-chat)
* [torproject/tor](https://gitlab.torproject.org/tpo/core/tor/)

## What to send

- What an attacker can do, and what they would need to have first.
- The app's version, and whether it runs on Android or Linux. For source code,
  the tag or the `version` in `package.json`.
- Which network it concerns, Tox or SimpleX, and whether Tor was on.
- The steps or a short script that shows it, against test contacts. Please
  don't send anyone's real messages, keys, PINs or profile files.
- The file and function with an error, or the section of the specification, if you know it.
- If you want to be named when the fix is published, tell us the name to use.

A report or suggestion on part of the design without a working example is still welcome.

## What we already know

The app's limits are at <https://phoenician.chat/security/>. 

The handshake's limits are in sections 13 and 15 of
[its specification](lib/phoenician-chat-engine/lib/phoenician-core/docs/v6-handshake.md).

A limit that is missing there or a way around a known limit is worth a report.

## Fixes

A fix arrives with a new release of the app.
