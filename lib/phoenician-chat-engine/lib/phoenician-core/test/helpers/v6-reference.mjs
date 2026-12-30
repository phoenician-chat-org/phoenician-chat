import { createHash, createHmac, createPrivateKey, createPublicKey, diffieHellman, hkdfSync } from 'node:crypto';

const sha384 = (...parts) => new Uint8Array(createHash('sha384').update(Buffer.concat(parts)).digest());

function rawPoint(jwk) {
  return new Uint8Array(Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x, 'base64url'), Buffer.from(jwk.y, 'base64url')]));
}

function publicOf({ kty, crv, x, y }) {
  return { kty, crv, x, y };
}

export function referenceEcdhP384(privateJwk, publicJwk) {
  return new Uint8Array(diffieHellman({
    privateKey: createPrivateKey({ key: privateJwk, format: 'jwk' }),
    publicKey: createPublicKey({ key: publicOf(publicJwk), format: 'jwk' }),
  }));
}

export function referenceRootsV6({ myPrivateJwk, theirPublicJwk, myKemPublicKey, theirKemPublicKey, ciphertextToMe, secretToMe, ciphertextToThem, secretToThem, transcriptVersion = [6] }) {
  const myRaw = rawPoint(myPrivateJwk);
  const theirRaw = rawPoint(theirPublicJwk);
  const iAmLower = Buffer.compare(Buffer.from(myRaw), Buffer.from(theirRaw)) < 0;
  const me = { raw: myRaw, kemKeyHash: sha384(myKemPublicKey), ciphertextHash: sha384(ciphertextToMe), secret: secretToMe };
  const them = { raw: theirRaw, kemKeyHash: sha384(theirKemPublicKey), ciphertextHash: sha384(ciphertextToThem), secret: secretToThem };
  const [lower, higher] = iAmLower ? [me, them] : [them, me];
  const ecdh = referenceEcdhP384(myPrivateJwk, theirPublicJwk);
  const transcript = sha384(Buffer.from(transcriptVersion), lower.kemKeyHash, higher.kemKeyHash, lower.ciphertextHash, higher.ciphertextHash);
  const ikm = Buffer.concat([ecdh, lower.secret, higher.secret]);
  const info = Buffer.concat([Buffer.from('phoenician/v6'), lower.raw, higher.raw, transcript]);
  const okm = new Uint8Array(hkdfSync('sha384', ikm, Buffer.alloc(48), info, 96));
  const lowerRoot = okm.slice(0, 32);
  const higherRoot = okm.slice(32, 64);
  const confirmKey = okm.slice(64, 96);
  const confirmTag = (role) => new Uint8Array(createHmac('sha384', confirmKey)
    .update(Buffer.concat([Buffer.from('phoenician/v6/confirm'), Buffer.from([role]), lower.raw, higher.raw, transcript])).digest());
  const [myRole, theirRole] = iAmLower ? [1, 2] : [2, 1];
  return {
    iAmLower,
    ecdh,
    transcript,
    lowerRoot,
    higherRoot,
    confirmKey,
    myConfirmTag: confirmTag(myRole),
    theirConfirmTag: confirmTag(theirRole),
    send: iAmLower ? lowerRoot : higherRoot,
    receive: iAmLower ? higherRoot : lowerRoot,
    kemKeyHashes: { mine: me.kemKeyHash, theirs: them.kemKeyHash },
    ciphertextHashes: { toMe: me.ciphertextHash, toThem: them.ciphertextHash },
  };
}
