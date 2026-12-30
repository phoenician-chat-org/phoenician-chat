import { generateExchangeKeyPair, exportJwk, sha256Bytes } from '../../js/lib/crypto.js';
import { generateKemSeed, kemPublicKey, encapsulate } from '../../js/lib/kem.js';
import { seedClassChains } from '../../js/lib/chain.js';
import { derivePseudonym } from '../../js/lib/phoenician.js';
import { toBase64 } from '../../js/lib/bytes.js';

const randomBase64 = (length) => toBase64(crypto.getRandomValues(new Uint8Array(length)));

export async function seededV5Contact(name, nowSeconds = Math.floor(Date.now() / 1000)) {
  const mine = await generateExchangeKeyPair();
  const myPublicKey = await exportJwk(mine.publicKey);
  const { kty, crv, x, y } = await exportJwk((await generateExchangeKeyPair()).publicKey);
  const seed = generateKemSeed();
  const theirKem = kemPublicKey(generateKemSeed());
  return {
    id: crypto.randomUUID(),
    name,
    pseudonym: await derivePseudonym(myPublicKey),
    myPublicKey,
    myPrivateKey: await exportJwk(mine.privateKey),
    myKemSeed: toBase64(seed),
    myKemKeyHash: toBase64(await sha256Bytes(kemPublicKey(seed))),
    theirPublicKey: { kty, crv, x, y },
    theirKemKeyHash: toBase64(await sha256Bytes(theirKem)),
    myKemCiphertext: toBase64(encapsulate(theirKem).ciphertext),
    myKemCheck: randomBase64(8),
    myKemSecret: null,
    theirKemSecret: null,
    theirKemCiphertextHash: randomBase64(32),
    fsSend: await seedClassChains(crypto.getRandomValues(new Uint8Array(32)), nowSeconds),
    fsReceive: await seedClassChains(crypto.getRandomValues(new Uint8Array(32)), nowSeconds),
    pendingSeed: null,
    lastClassIn: 'd',
    format: 5,
    verified: true,
    replayCache: [],
    createdAt: nowSeconds * 1000,
  };
}
