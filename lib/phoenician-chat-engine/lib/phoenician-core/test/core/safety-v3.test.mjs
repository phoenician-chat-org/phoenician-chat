import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {
  safetyNumberV3, safetyNumber, SAFETY_NUMBER_LABEL_V3, SAFETY_NUMBER_BYTES_V3, SAFETY_NUMBER_DIGITS_V3, SAFETY_NUMBER_GLYPHS_V3,
} from '../../js/core/safety.js';
import {
  generateExchangeKeyPairV6, generateExchangeKeyPair, exportJwk, deriveRootsV6, sha384Bytes, sha256Bytes,
} from '../../js/lib/crypto.js';
import { generateKemSeed, kem1024PublicKey, kem1024Encapsulate, kem1024Decapsulate } from '../../js/lib/kem.js';
import { decodeGlyphs, countPhoenicianGlyphs, glyphCountForBytes } from '../../js/lib/phoenician.js';
import { fromHex } from '../../js/lib/bytes.js';

const vector = JSON.parse(readFileSync(new URL('../fixtures/v6-handshake-vector.json', import.meta.url)));
const publicOf = ({ kty, crv, x, y }) => ({ kty, crv, x, y });
const fixedParty = (side) => ({ publicKey: publicOf(side.privateJwk), kemKeyHash: fromHex(side.kemPublicKeySha384) });

function referenceSafetyNumberV3(mine, theirs) {
  const pairBytes = ({ publicKey, kemKeyHash }) => Buffer.concat([
    Buffer.from([4]), Buffer.from(publicKey.x, 'base64url'), Buffer.from(publicKey.y, 'base64url'), Buffer.from(kemKeyHash),
  ]);
  const pairs = [pairBytes(mine), pairBytes(theirs)].sort(Buffer.compare);
  const fingerprint = createHash('sha384').update(Buffer.concat([Buffer.from('phoenician/safety/v3'), ...pairs])).digest().subarray(0, 24);
  const digits = Array.from({ length: 12 }, (_, i) => String(fingerprint.readUInt16BE(2 * i)).padStart(5, '0')).join(' ');
  let value = BigInt(`0x${fingerprint.toString('hex')}`);
  const letters = [];
  for (let i = 0; i < 44; i += 1) {
    letters.unshift(String.fromCodePoint(0x10900 + Number(value % 22n)));
    value /= 22n;
  }
  const glyphGroups = [];
  for (let i = 0; i < letters.length; i += 3) glyphGroups.push(letters.slice(i, i + 3).join(''));
  return { fingerprint, digits, glyphs: glyphGroups.join(' ') };
}

async function v6Identity() {
  const pair = await generateExchangeKeyPairV6();
  const kemSeed = generateKemSeed();
  const kemPk = kem1024PublicKey(kemSeed);
  return {
    privateJwk: await exportJwk(pair.privateKey),
    publicJwk: await exportJwk(pair.publicKey),
    kemSeed,
    kemPk,
    kemKeyHash: await sha384Bytes(kemPk),
  };
}

async function sideOfHandshake(me, them, toMe, toThem) {
  return deriveRootsV6({
    myPrivateKey: me.privateJwk,
    myPublicKey: me.publicJwk,
    theirPublicKey: them.publicJwk,
    myKem: {
      kemKeyHash: me.kemKeyHash,
      receivedCiphertextHash: await sha384Bytes(toMe.ciphertext),
      receivedSecret: kem1024Decapsulate(toMe.ciphertext, me.kemSeed),
    },
    theirKem: {
      kemKeyHash: them.kemKeyHash,
      receivedCiphertextHash: await sha384Bytes(toThem.ciphertext),
      receivedSecret: toThem.sharedSecret,
    },
  });
}

const safetyParty = (identity) => ({ publicKey: identity.publicJwk, kemKeyHash: identity.kemKeyHash });

test('v3: the label is phoenician/safety/v3, and 60 digits and 44 glyphs carry the same 192 bits', () => {
  assert.equal(SAFETY_NUMBER_LABEL_V3, 'phoenician/safety/v3');
  assert.equal(SAFETY_NUMBER_BYTES_V3 * 8, 192);
  assert.equal(SAFETY_NUMBER_DIGITS_V3, 60);
  assert.equal(SAFETY_NUMBER_GLYPHS_V3, 44);
  assert.equal(glyphCountForBytes(SAFETY_NUMBER_BYTES_V3), SAFETY_NUMBER_GLYPHS_V3);
  assert.equal(65536 ** (SAFETY_NUMBER_DIGITS_V3 / 5), 2 ** 192);
});

test('v3 fixed vector over the v6 handshake fixture\'s P-384 keys and ML-KEM-1024 key hashes', async () => {
  const expected = {
    digits: '20931 15914 14935 07805 13166 09893 36364 06521 51799 65449 05669 48070',
    glyphs: '𐤀𐤈𐤇 𐤂𐤏𐤒 𐤄𐤄𐤇 𐤉𐤌𐤇 𐤑𐤍𐤏 𐤄𐤃𐤅 𐤊𐤋𐤌 𐤇𐤓𐤕 𐤕𐤄𐤐 𐤉𐤉𐤑 𐤀𐤌𐤐 𐤍𐤁𐤉 𐤔𐤒𐤍 𐤔𐤊𐤕 𐤑𐤌',
  };
  const alice = fixedParty(vector.alice);
  const bob = fixedParty(vector.bob);
  const { digits, glyphs } = referenceSafetyNumberV3(alice, bob);
  assert.deepEqual({ digits, glyphs }, expected, 'the reference reproduces the pinned vector');
  assert.deepEqual(await safetyNumberV3(alice, bob), expected);
  assert.deepEqual(await safetyNumberV3(bob, alice), expected);
});

test('v3: each five-digit group is one big-endian two-byte value, and the glyphs decode to the same 24 bytes', async () => {
  const alice = fixedParty(vector.alice);
  const bob = fixedParty(vector.bob);
  const { fingerprint } = referenceSafetyNumberV3(alice, bob);
  const number = await safetyNumberV3(alice, bob);
  const groups = number.digits.split(' ');
  assert.equal(groups.length, 12);
  groups.forEach((group, i) => assert.equal(Number(group), fingerprint.readUInt16BE(2 * i)));
  assert.deepEqual(Buffer.from(decodeGlyphs(number.glyphs.replace(/ /g, ''))), fingerprint);
});

test('v3: both sides of a v6 key agreement see the same number', async () => {
  const alice = await v6Identity();
  const bob = await v6Identity();
  const toAlice = kem1024Encapsulate(alice.kemPk);
  const toBob = kem1024Encapsulate(bob.kemPk);
  const aliceSide = await sideOfHandshake(alice, bob, toAlice, toBob);
  const bobSide = await sideOfHandshake(bob, alice, toBob, toAlice);
  assert.deepEqual(aliceSide.roots.send, bobSide.roots.receive);
  assert.deepEqual(aliceSide.roots.receive, bobSide.roots.send);

  const seenByAlice = await safetyNumberV3(safetyParty(alice), safetyParty(bob));
  const seenByBob = await safetyNumberV3(safetyParty(bob), safetyParty(alice));
  assert.deepEqual(seenByAlice, seenByBob);
  const { digits, glyphs } = referenceSafetyNumberV3(safetyParty(alice), safetyParty(bob));
  assert.deepEqual(seenByAlice, { digits, glyphs });
});

test('v3: a different KEM key or a different P-384 key gives a different number, in the expected format', async () => {
  const alice = await v6Identity();
  const bob = await v6Identity();
  const other = await v6Identity();
  const number = await safetyNumberV3(safetyParty(alice), safetyParty(bob));
  const otherKem = await safetyNumberV3(safetyParty(alice), { ...safetyParty(bob), kemKeyHash: other.kemKeyHash });
  const otherEc = await safetyNumberV3(safetyParty(alice), { ...safetyParty(bob), publicKey: other.publicJwk });
  assert.notEqual(number.digits, otherKem.digits);
  assert.notEqual(number.glyphs, otherKem.glyphs);
  assert.notEqual(number.digits, otherEc.digits);
  assert.match(number.digits, /^\d{5}( \d{5}){11}$/);
  assert.equal(number.digits.length, 71);
  assert.equal(countPhoenicianGlyphs(number.glyphs), SAFETY_NUMBER_GLYPHS_V3);
  assert.equal(number.glyphs.split(' ').length, 15);
});

test('v3 refuses v5 inputs: a P-256 key or a SHA-256 KEM key hash', async () => {
  const alice = await v6Identity();
  const bob = safetyParty(await v6Identity());
  const p256 = await exportJwk((await generateExchangeKeyPair()).publicKey);
  await assert.rejects(safetyNumberV3(safetyParty(alice), { ...bob, publicKey: p256 }), /P-384/);
  await assert.rejects(safetyNumberV3(safetyParty(alice), { ...bob, kemKeyHash: await sha256Bytes(alice.kemPk) }), /48-byte/);
});

test('v2 is unchanged beside v3', async () => {
  const fill = (length, value) => new Uint8Array(length).fill(value);
  const v5Party = (value) => ({
    publicKey: { kty: 'EC', crv: 'P-256', x: Buffer.from(fill(32, value)).toString('base64url'), y: Buffer.from(fill(32, value + 1)).toString('base64url') },
    kemKeyHash: fill(32, value + 2),
  });
  assert.equal((await safetyNumber(v5Party(1), v5Party(16))).digits, '02708 11455 93462 14685 45740 29307 52202 63993');
});
