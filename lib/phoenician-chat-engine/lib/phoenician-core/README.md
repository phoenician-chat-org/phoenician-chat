# Phoenician Core

The shared core of [Phoenician](https://phoenician.chat/), a chat app that
runs over Tox and SimpleX. This folder holds the part of the app that makes
keys, encrypts messages and stores contacts. It has no screens and does not
connect to a network. Its package name is `phoenician-core`.

- **Handshake.** Each contact gets its own keys. Two people exchange an ECDH
  P-384 key and an ML-KEM-1024 key, and mix both results into the secrets
  they share. Someone who records the exchange now has to break both to get
  those secrets later.
- **Safety number.** Both sides then see the same 60 digits. Comparing them
  in person or on a call shows that nobody swapped the keys.
- **Messages.** Each message is padded and encrypted with AES-256-GCM under a
  key for the current time slot. When the app moves a contact's keys forward,
  it drops each key an hour, a day or a week after its slot ends, depending on
  the time limit of the message (a week if it has none).
- **Storage.** Contacts are encrypted under a key made from the PIN or
  passphrase with Argon2id. Files have encrypted formats of their own.

The app sends a message as base64 text. This folder can also write it in
Phoenician letters. Both are ways to write bytes down, and neither protects
anything.

## What to know before you rely on it

- **No outside audit.** Nobody outside the project has audited the code, the
  specification or the formal model.
- **Stable API from 1.1.0.** `js/api/chat.js` and `js/api/seal.js` are the
  public API. [docs/API.md](docs/API.md) lists every function, result and
  error code, and says what we promise. Every other file is internal and can
  change in any release. Nobody outside the project has reviewed the
  handshake or the API yet.
- **The code was written for the Phoenician app.** Core also has a public
  API defined for developers to use in other programs. Currently it covers
  the key exchange between two contacts, the safety number, key changes,
  sealed messages between contacts, and
  [command-bound secrets](docs/API.md#command-bound-secrets).
- **Compare the safety number.** Until two people do, an attacker who controls
  the connection can swap the keys unnoticed.
- **A copied contact record.** Someone who copies a contact's unlocked record
  can read later messages with that contact until the two make new keys. They
  can also read messages recorded in about the last week before the copy.
- **JavaScript.** ML-KEM runs in JavaScript, which can't promise that secret
  values never change how long a step takes.

The limits of the app as a whole are at <https://phoenician.chat/security/>.

## Try it

Node 22 or later. There is nothing to install or build. Save this as
`example.mjs` in the top folder and run `node example.mjs`:

```js
import { createContact } from './js/api/chat.js';

const stored = new Map();
const saveAs = (who) => async (record) => { stored.set(who, JSON.stringify(record)); };

const alice = await createContact({ save: saveAs('alice') });
const bob = await createContact({ save: saveAs('bob') });

let from = alice;
let to = bob;
for (;;) {
  let reply = false;
  for (const text of await from.handshakeTexts()) {
    ({ reply } = await to.receiveHandshake(text));
  }
  if (!reply) break;
  [from, to] = [to, from];
}

const shownToAlice = (await alice.safetyNumber()).digits;
const shownToBob = (await bob.safetyNumber()).digits;
console.log(shownToAlice === shownToBob);
await alice.markVerified(shownToBob);

const { bytes } = await alice.seal('hello', { lifetime: '1d' });
const message = await bob.open(bytes);
console.log(message.text);
```

It prints:

```text
true
hello
```

`save` receives the contact's private keys in plain form. Encrypt what you
store. Two people compare the number themselves before you call
`markVerified`.

## Where things are

| Path | What it does |
|---|---|
| `js/api/chat.js`, `js/api/seal.js` | The public API: contacts and their messages, sealed secrets. [docs/API.md](docs/API.md) describes it |
| `js/core/contact.js`, `js/core/safety.js` | A contact's keys, the handshake's states, the safety number |
| `js/core/message.js` | Encrypting and opening messages, time limits, repeated messages |
| `js/core/security.js` | The stored PIN or passphrase check |
| `js/core/group.js`, `media.js`, `reaction.js`, `route.js`, `mirror.js` | What travels inside messages: groups, images, reactions, an address on another network, the file lists two devices of one person compare |
| `js/lib/crypto.js`, `kem.js` | ECDH, HKDF and AES-GCM through Web Crypto; ML-KEM through a vendored library |
| `js/lib/keyExchange.js`, `parts.js`, `qr.js` | The handshake's records, splitting long text, QR codes |
| `js/lib/chain.js`, `deadline.js`, `ring.js`, `sealedRing.js`, `inbox.js` | Message keys per time slot, and the keys that protect them on the device until they are dropped |
| `js/lib/envelope.js`, `wire-text.js`, `phoenician.js` | Padding, base64 text, Phoenician letters |
| `js/lib/kdf.js`, `pin.js`, `strength.js` | Argon2id, and how hard a passphrase is to guess |
| `js/lib/store.js`, `backends/`, `vault.js`, `container.js`, `room.js` | Encrypted contacts, files and fixed-size containers |
| `js/lib/seal.js` | Encrypting one secret to one recipient |
| `js/lib/releaseSignature.js` | Checking a release's SLH-DSA signature |
| `js/lib/text.js` | Replacing control and hidden characters in text from other people |
| `node/` | Profile files, groups and terminal input for programs that run on Node |
| `css/`, `fonts/`, `icons/` | The app's style, the Phoenician font, the letter icons |
| `docs/`, `test/` | The specification, the tests |
| `formal/` | Tamarin models of the handshake and the messages, with their results. You don't need them to read or use the code. Start at [formal/README.md](formal/README.md) |

Code in `js/` runs in a browser and, except for the few files that need a
page, in Node. It imports only files in this folder. Third-party code is in `js/lib/vendor/`, with its versions and
licenses in [js/lib/vendor/NOTICE.md](js/lib/vendor/NOTICE.md). The P-256 and
ML-KEM-768 functions in `crypto.js` and `kem.js` belong to earlier formats;
the handshake no longer uses them.

## Tests

```sh
npm ci
npm test
```

`npm ci` installs jsdom, for the few tests that need a page, and zxcvbn. The
tests use Node's own test runner. They include NIST's vectors for ML-KEM, and
random and damaged input for most of the parsers that read data from other
people.

## Specification and formal model

- [docs/v6-handshake.md](docs/v6-handshake.md) specifies the handshake, the
  safety number and the sealed secrets, byte by byte, with test vectors in
  `test/fixtures/v6-vectors.json`. `test/spec/v6-vectors-independent.test.mjs`
  computes those vectors a second time from the document, with only Node's
  crypto and the vendored ML-KEM.
- [formal/v6.spthy](formal/v6.spthy) is a model of the handshake for the
  Tamarin prover. [formal/README.md](formal/README.md) says how to run it and
  lists every result; [formal/REPORT.md](formal/REPORT.md) says what they mean.
- [REFINEMENTS.md](REFINEMENTS.md) holds the design notes on formats and
  storage, with the reasons.

**What the model shows.** For two people who compared safety numbers, an
attacker who controls the connection and can break P-384 does not learn the
secrets the handshake makes. This needs ML-KEM to hold, and nobody to have
read either device before the handshake finished. If ML-KEM is broken
instead, P-384 alone still protects those secrets. While ML-KEM holds, reading
both contact records after both sides have finished does not give back the two
root secrets of the handshake, unless a record was restored from an older
copy. The records still hold message keys made from those secrets, and the
model does not cover those keys.

**Where it stops.**

- It covers the handshake only: not messages, storage, the app or the
  networks.
- It says nothing about two people who did not compare safety numbers.
- It treats the algorithms as perfect, and it checks the design, not this
  code. The tests and vectors tie the code to the specification.
- It checks key changes, restored older copies and ML-KEM's handling of a bad
  ciphertext each on their own, not together.
- It finds an attack we accept: someone who can break P-384 during the
  handshake can make it fail. The two sides can then hold different secrets,
  and the contact needs a new key. While ML-KEM holds, the attacker learns
  neither secret.
- It also finds that restoring an older copy of a contact during the handshake
  can leave the two sides with different secrets, with no key broken.
- 19 searches for example runs did not finish in their full form. A narrower
  form of each was found. None of them is one of the protections above.

Section 13 of the specification lists each result with its conditions.

## How the app uses it

The app imports these files in place, by relative path, at one fixed commit.
Its source archive holds this whole folder at
`lib/phoenician-chat-engine/lib/phoenician-core/`. The two network drivers in
the archive carry the same `js/`, `node/`, `css/` and `fonts/` again.

The app's source is at <https://github.com/phoenician-chat-org/phoenician-chat>
and this folder's at <https://github.com/phoenician-chat-org/phoenician>.

## One commit per release

The public repository has one commit and one signed tag for each app release
that changed this folder. The files come out of that release's signed source
archive. A release that did not change this folder adds no commit. You can't
yet rebuild the app's packages from the source and get the same bytes. The tag's version is the one in
`package.json`, and its message names the app release and carries that
release's `SHA256SUMS`: `git show -s v1.1.0`.

To compare the repository with the archive yourself, on Linux with
[minisign](https://jedisct1.github.io/minisign/) installed, set `core` to the
tag and `app` to the release its message names:

```sh
core=1.1.0
app=1.1.0
archive=phoenician-chat-app-$app-source
from=https://phoenician.chat/downloads/phoenician-chat-app/v$app

cd "$(mktemp -d)" &&
git clone --branch "v$core" https://github.com/phoenician-chat-org/phoenician.git mirror &&
curl -fO "$from/SHA256SUMS" -fO "$from/SHA256SUMS.minisig" -fO "$from/$archive.tar.gz" &&
minisign -Vm SHA256SUMS -P RWQmAzHuWbH2faw7PVuFtc5P7HpU4fSCQcYAFIn9BrLbtNay5rj7sCUR &&
sha256sum --ignore-missing -c SHA256SUMS &&
tar -xzf "$archive.tar.gz" &&
diff -r --exclude=.git mirror "$archive/lib/phoenician-chat-engine/lib/phoenician-core" &&
echo "The same files."
```

minisign prints a trusted comment, which must read
`phoenician-chat-app v` and the app's version. Any file whose content
differs is listed, and the last line is then missing. The key in the command
is the one at <https://phoenician.chat/release-key.pub>. The archive comes
from the same site, so compare the key with a copy you saved earlier or got
another way.

## Reporting and contributing

- Security problems: [SECURITY.md](SECURITY.md).
- Bugs: bug-reports@phoenician.chat. Reports are welcome.
- Code: we don't accept code contributions until there is a contributor
  license agreement, and there is none yet.

## License

GPL-3.0-or-later, with an additional trademark term under section 7(e): see
[COPYRIGHT](COPYRIGHT) and [LICENSE](LICENSE). Vendored code and the font
([fonts/OFL.txt](fonts/OFL.txt)) keep their own licenses.
