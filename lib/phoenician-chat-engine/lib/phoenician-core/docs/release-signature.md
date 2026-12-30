# The signature on a release

Every release of the app has a file `SHA256SUMS` with the hash of each
download, and the app reads a small file, `latest.json`, to learn that there is
an update. Both are signed twice: once with
[minisign](https://jedisct1.github.io/minisign/) (Ed25519), and once with
SLH-DSA, a signature scheme that a quantum computer is not known to break. A
reader must check both, so a weakness in one scheme is not enough to forge a
release.

`js/lib/releaseSignature.js` holds the format of the second signature. Core
reads, writes and verifies the format. It never signs.

## Format

- **Algorithm.** SLH-DSA-SHA2-128s (FIPS 205), pure and deterministic, with the
  context string `phoenician release signature v1`.
- **What is signed.** The signed message is, in this order:

  1. the context string and a line feed;
  2. the length of the file in decimal and a line feed;
  3. the bytes of the file;
  4. the length of its `.minisig` file in decimal and a line feed;
  5. the bytes of the `.minisig` file.

  So one signature belongs to one file and to one minisign signature of it.
- **The signature file** is stored beside the file as `<file>.slhsig`. It is
  ASCII, with two lines that each end in a line feed: `slh-dsa-sha2-128s <key
  id>`, then the 7,856 signature bytes in base64.
- **A key file** holds one or two different keys, one on each line:
  `slh-dsa-sha2-128s <key id> <the 32-byte public key in base64>`. Each line ends
  in a line feed.
- **A key id** is the first 8 bytes of SHA-256 over the ASCII text
  `slh-dsa-sha2-128s` followed by the public key, in lower-case hex. It only
  selects the key a signature is checked against.

Base64 must be canonical: the bytes must encode to the same text again.

## Verifying

`verifyReleaseSignature({ file, minisig, signature, keys })` takes the three
files as bytes and `keys` as `parseReleaseKeys` returns them. The answer is
`true` or `false`. A wrong length, an unknown key id, a key whose id does not
match and any other error are all `false`. It does not check the minisign
signature: that is a step of its own.

## The test fixture

`test/fixtures/release-signature/` was signed by the OpenSSL command line with
a throwaway key made for it, which signs nothing else. These are the commands,
run in that directory with OpenSSL 3.5.5:

```sh
CONTEXT='phoenician release signature v1'
ALG=slh-dsa-sha2-128s
F=SHA256SUMS
WORK=$(mktemp -d)

openssl genpkey -algorithm SLH-DSA-SHA2-128s -out test-only-slh-dsa.key
openssl pkey -in test-only-slh-dsa.key -pubout -outform DER | tail -c 32 > "$WORK/pub"
ID=$({ printf %s "$ALG"; cat "$WORK/pub"; } | sha256sum | cut -c1-16)
echo "$ALG $ID $(base64 -w0 "$WORK/pub")" > test-only-slh-dsa.pub

printf '%s  %s\n' "$(printf 'test-only release file\n' | sha256sum | cut -c1-64)" test-only.AppImage > $F
{
  echo 'untrusted comment: test-only fixture, not a minisign signature'
  head -c 74 /dev/urandom | base64 -w0; echo
  echo 'trusted comment: test-only v0.0.0'
  head -c 64 /dev/urandom | base64 -w0; echo
} > $F.minisig

{ echo "$CONTEXT"; stat -c %s $F; cat $F; stat -c %s $F.minisig; cat $F.minisig; } > "$WORK/M"

sign() {
  openssl pkeyutl -sign -rawin -inkey test-only-slh-dsa.key -in "$WORK/M" -out "$WORK/sig" -pkeyopt deterministic:1 "${@:2}"
  { echo "$ALG $ID"; base64 -w0 "$WORK/sig"; echo; } > "$1"
}
sign $F.slhsig -pkeyopt "context-string:$CONTEXT"
sign $F.other-context.slhsig -pkeyopt 'context-string:phoenician release signature v2'
sign $F.no-context.slhsig
```

`$F.minisig` is random bytes in the shape of a `.minisig`; no test verifies it.
`test/lib/releaseSignature.test.mjs` checks that `formatReleaseSignature`
writes the same two lines as `$F.slhsig`. `.gitattributes` keeps the fixture's
bytes as they were committed on a checkout that converts line endings.
