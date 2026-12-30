# Phoenician Private Messenger

A chat app for Linux and Android. It sends messages to paired contacts on two networks, Tox and
SimpleX, and works over Tor. Both people need a Phoenician app. There is no
account and no phone number. The website is <https://phoenician.chat/>.

The source has four parts: the app itself, the chat engine, a driver for each
network, and the cryptography.

- **Keys.** Each contact gets its own keys. Two people exchange an ECDH P-384
  key and an ML-KEM-1024 key, and mix both results into the secrets they
  share. Someone who records the exchange now has to break both to get those
  secrets later.
- **Messages.** The app encrypts each message with AES-256-GCM before it hands
  it to the network. Tox and SimpleX then add their own encryption.
- **Expiring messages.** A message with a time limit is encrypted under a key
  that both apps delete, while they run, within a day after it expires.
- **On the device.** The profile is encrypted under a key made from the PIN or
  passphrase with Argon2id.
- **Tor.** The packages carry the Tor Project's tor. In the desktop and Android
  apps the Tor setting is on unless you turn it off. The terminal program
  connects directly unless you start it with `--tor`.

## What to know before you rely on it

- **No outside audit.** Nobody outside the project has audited the code, the
  specification or the formal model.
- **Compare the safety number.** Until two people do, an attacker who controls
  the connection can swap the keys unnoticed.
- **Read the limits.** What the app does not protect against is at
  <https://phoenician.chat/security/>.

## Directory structure

The **app** is a small layer over the engine which sets the name, the look, the
default settings, and the two networks, and it holds the packaging.

The **engine**
does the work: profiles, contacts, sending and receiving messages, and the screens. It
talks to a chat network only through a **driver**, and it makes keys and encrypts
messages through the **core**.

| Part | Path | What it does | License |
|---|---|---|---|
| App | `src/`, `terminal/`, `desktop/`, `android/`, `scripts/`, `packaging/` | The brand, the entry points, the built-in Tor's files, the packages | AGPL-3.0-only |
| Engine | `lib/phoenician-chat-engine/` | Sessions, contacts, sending, the desktop, terminal and Android programs | GPL-3.0-or-later |
| Core | `lib/phoenician-chat-engine/lib/phoenician-core/` | Handshake, message encryption, encrypted storage | GPL-3.0-or-later |
| Tox driver | `lib/tox-phoenician/` | Connects the engine to Tox, through a native addon | GPL-3.0-only |
| c-toxcore | `lib/tox-phoenician/lib/c-toxcore/` | The Tox network library, by the TokTok project | GPL-3.0-or-later |
| SimpleX driver | `lib/simplex-phoenician/` | Connects the engine to SimpleX, through a native addon | AGPL-3.0-only |
| libsimplex | not in this tree | SimpleX Chat's library, downloaded by the build at a fixed version | AGPL-3.0 |
| tor | not in this tree | The Tor Project's bundle, downloaded by the build at a fixed version | GPL-3.0 as built |

Each driver folder also holds its own copy of the core, because the driver's
files import it from there. A test checks that the three copies are the same.

## Where to start reading

| To learn about | Read |
|---|---|
| The path of a message, from the screen to the network | [lib/phoenician-chat-engine/docs/STACK.md](lib/phoenician-chat-engine/docs/STACK.md) |
| This folder: the brand, the packages, the built-in Tor | [docs/DESIGN.md](docs/DESIGN.md) |
| The engine and what it asks of a driver | [lib/phoenician-chat-engine/docs/DESIGN.md](lib/phoenician-chat-engine/docs/DESIGN.md) |
| The Tox driver | [lib/tox-phoenician/docs/DESIGN.md](lib/tox-phoenician/docs/DESIGN.md) |
| The SimpleX driver | [lib/simplex-phoenician/docs/DESIGN.md](lib/simplex-phoenician/docs/DESIGN.md) |
| The handshake and the safety number, byte by byte | [lib/phoenician-chat-engine/lib/phoenician-core/docs/v6-handshake.md](lib/phoenician-chat-engine/lib/phoenician-core/docs/v6-handshake.md) |
| The formal model of the handshake, its results and where it stops | [lib/phoenician-chat-engine/lib/phoenician-core/formal/README.md](lib/phoenician-chat-engine/lib/phoenician-core/formal/README.md) |

In the code, `src/brand.js` is the place to begin. It holds
the brand this app gives the engine; `android/` adds the Android build's
settings. `terminal/main.js`, `desktop/main.js` and `android/main.js`
start the three programs with it.

## Build, test and run

You need Node.js 22 or later. [BUILDING.md](BUILDING.md) lists the other tools
and every build step for Linux and Android.

```sh
npm ci
npm test
```

Without the native addons, the tests that need them are skipped. After the
native build in BUILDING.md, on Linux:

```sh
npm start -- --tor   # the terminal program, over Tor
npm run desktop      # the desktop app
```

`--tor` needs the bundled tor, which `scripts/fetch-tor.sh` downloads, or a Tor
that already listens on 127.0.0.1:9050.

The Linux packages are for 64-bit x86 computers. The Android app needs a 64-bit
ARM phone with Android 9 or later.

## Check the source against a release

The public repository has one commit and one signed tag for each release. The
files come out of that release's signed source archive: the archive's top
folder holds what the repository holds. The tag's message names the release and
carries its `SHA256SUMS`: `git show -s v1.1.0`.

To compare the two yourself, on Linux with
[minisign](https://jedisct1.github.io/minisign/) installed, set `version` to
the release:

```sh
version=1.1.0
archive=phoenician-chat-app-$version-source
from=https://phoenician.chat/downloads/phoenician-chat-app/v$version

cd "$(mktemp -d)" &&
git clone --branch "v$version" https://github.com/phoenician-chat-org/phoenician-chat.git mirror &&
curl -fO "$from/SHA256SUMS" -fO "$from/SHA256SUMS.minisig" -fO "$from/$archive.tar.gz" &&
minisign -Vm SHA256SUMS -P RWQmAzHuWbH2faw7PVuFtc5P7HpU4fSCQcYAFIn9BrLbtNay5rj7sCUR &&
sha256sum --ignore-missing -c SHA256SUMS &&
tar -xzf "$archive.tar.gz" &&
diff -r --exclude=.git mirror "$archive" &&
echo "The same files."
```

minisign prints a trusted comment, which must read `phoenician-chat-app v` and
the version. Any file whose content differs is listed, and the last line is
then missing. The key in the command is the one at
<https://phoenician.chat/release-key.pub>. The archive comes from the same
site, so compare the key with a copy you saved earlier or got another way.

This shows that the repository and the archive are the same. It does not show
that the packages were built from them: you can't yet build the packages from
the source and get the same bytes.

## Reporting and contributing

- Security problems: [SECURITY.md](SECURITY.md).
- Bugs: bug-reports@phoenician.chat. Reports are welcome.
- Code: there is no contributor license agreement at this time, so we can't accept outside code contributions.

## License

The app as a whole is AGPL-3.0-only, with an additional trademark term under
section 7(e): see [COPYRIGHT](COPYRIGHT) and [LICENSE](LICENSE). The engine,
the core and the drivers keep the licenses in the table above, each with its
own `LICENSE` and `COPYRIGHT` in its folder. Everything else the packages
carry is in [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
