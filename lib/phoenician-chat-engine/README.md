# Phoenician Chat Engine

The shared chat engine of [Phoenician](https://phoenician.chat/), a chat app
that runs over Tox and SimpleX. This folder holds the part of the app between
the cryptography and the networks: profiles and unlock, contacts, messages,
images, groups, and the desktop, terminal and Android front ends. Its package
name is `phoenician-chat-engine`.

It is a library. It has no app of its own to start, and it can't reach a chat
network by itself. An app gives it two things:

- **Drivers**, one per network. A driver connects to the network and carries
  texts, handshakes and files. The Tox and SimpleX drivers are separate
  folders in the app's source.
- **A brand**: an object with the app's name, its drivers, its settings and
  its texts.

The cryptography comes from [Phoenician Core](lib/phoenician-core/README.md),
which this folder pins at `lib/phoenician-core/`.

New to the code? Start with [docs/STACK.md](docs/STACK.md): the layers, the
five main files, and the path of a message, an unlock or a file through
them. [docs/DESIGN.md](docs/DESIGN.md) holds the full design and the reasons.

## What to know before you rely on it

- **No outside audit.** Nobody outside the project has audited this code.
- **The engine has no stable API.** Its files, exports and formats could
  change in any release. The stable API is core's: the entry files under
  `lib/phoenician-core/js/api/`, with the promise in core's README.
- **Made for the Phoenician app.** Other uses are not yet supported.

The limits of the app as a whole are at <https://phoenician.chat/security/>.

## Try it

Node 22 or later. There is nothing to install or build. This example runs two
people in one process over the fake driver, an in-memory network the tests
use. Save it as `example.mjs` in the top folder and run `node example.mjs`. It
takes several seconds, because each profile's key is made slowly on purpose:

```js
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openProfiles } from './src/session/session.js';
import { startEngine } from './src/engine/engine.js';
import { createFakeDriverNetwork } from './src/driver/fake.js';

const { driver } = createFakeDriverNetwork();

async function startUser(passphrase) {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'engine-example-'));
  const profiles = await openProfiles(dataDir, { drivers: [driver] });
  const session = await profiles.create({ normalPin: new TextEncoder().encode(passphrase), name: 'Me' });
  const engine = await startEngine({ session, drivers: [driver] });
  return {
    engine,
    async stop() {
      await engine.stop();
      await session.lock();
      await profiles.close();
      await rm(dataDir, { recursive: true });
    },
  };
}

const next = (engine, name) => new Promise((resolve) => { engine.once(name, resolve); });

const alice = await startUser('a passphrase for Alice');
const bob = await startUser('a passphrase for Bob');

const requested = next(bob.engine, 'request');
const handshakes = [next(alice.engine, 'handshake'), next(bob.engine, 'handshake')];
const bobAtAlice = await alice.engine.addFriend(await bob.engine.myAddress(), 'Bob');
await requested;
await bob.engine.acceptRequest(bob.engine.pendingRequests()[0].requester, 'Alice');
await Promise.all(handshakes);

const arrived = next(bob.engine, 'message');
await alice.engine.send(bobAtAlice.id, 'Hello, Bob.');
console.log('Bob reads:', (await arrived).text);

await alice.stop();
await bob.stop();
```

It prints:

```text
Bob reads: Hello, Bob.
```

Between two real people one step is missing here: until they compare safety
numbers, an attacker who controls the connection can swap the keys unnoticed.

## How an app uses it

The app imports these files in place, by relative path, at one fixed commit.
Its source archive holds this whole folder at `lib/phoenician-chat-engine/`.
Each front end has one entry point, and the app calls it with its brand:

| Entry point | Front end |
|---|---|
| `launchDesktop` in `desktop/launch.js` | The Electron app |
| `runTerminal` in `terminal/run.js` | The terminal client |
| `runAndroidNode` in `android/node/run.js` | The Node process inside the Android app |

`checkBrand` in `desktop/brand.js` lists what a brand must have. The app's
source is at <https://github.com/phoenician-chat-org/phoenician-chat>; its
`src/brand.js` is a complete brand.

## Where things are

| Path | What it holds |
|---|---|
| `src/session/` | Profiles on disk, unlock, and the open session |
| `src/engine/` | Contacts, handshake, messages, images, files, groups |
| `src/driver/` | The fake driver |
| `src/tor/`, `src/updates/` | Running the Tor program an app ships; checking for updates |
| `src/policy/`, `src/text/`, `src/flags/` | Settings a brand can fix or offer, shared wording, command-line values |
| `desktop/` | The Electron app; `desktop/host.js` also serves Android |
| `desktop/renderer/` | The screens, shared by the Electron and Android apps |
| `terminal/` | The terminal client |
| `android/` | The Android shell: Kotlin, the bridge to Node, build scripts |
| `test/` | The tests, and the conformance suite for drivers |

## Tests

```sh
npm test
```

There is nothing to install: the tests use Node's own test runner. They run
over the fake driver, so they need no network and no native library. The whole
suite can take more than 20 minutes. To run one file, use
`node --test test/engine/handshake.test.mjs`.

`runDriverConformance` in `test/conformance/driver-conformance.mjs` checks that a
driver keeps to the contract. Each real driver runs it in its own tests.

## Reporting and contributing

- Security problems: security@phoenician.chat. Please don't create a public
  issue. Say what an attacker can do and what they need first, and give the
  app's version. Don't send real messages, keys, PINs or profile files.
- Bugs: bug-reports@phoenician.chat. Reports are welcome.
- Code: we don't accept code contributions until there is a contributor
  license agreement, and there is none yet.

## License

GPL-3.0-or-later, with an additional trademark term under section 7(e): see
[COPYRIGHT](COPYRIGHT) and [LICENSE](LICENSE). An app that adds a driver under
another license is passed on under that license's terms as a whole: the Tox
driver is GPL-3.0-only and the SimpleX driver AGPL-3.0-only. pdf.js, in
`desktop/renderer/vendor/`, is under the Apache License 2.0; see
[THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md).
