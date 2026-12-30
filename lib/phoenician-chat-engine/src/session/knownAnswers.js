import { createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto';
import { nodeRoomCrypto, nativeArgon2 } from './roomCrypto.js';

const hex = (text) => Buffer.from(text, 'hex');
const ascii = (text) => Buffer.from(text, 'latin1');
const filled = (length, byte) => Buffer.alloc(length, byte);
const counting = (from, to) => Buffer.from(Array.from({ length: to - from + 1 }, (_, i) => from + i));

const GCM_TC15_KEY = 'feffe9928665731c6d6a8f9467308308feffe9928665731c6d6a8f9467308308';
const GCM_TC15_IV = 'cafebabefacedbaddecaf888';
const GCM_TC15_PLAIN = 'd9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b391aafd255';
const GCM_TC15_CIPHER = '522dc1f099567d07f47f37a32a84427d643a8cdcbfe5c0c97598a2bd2555d1aa8cb08e48590dbb3da7b08b1056828838c5f61e6393ba7a0abcc9f662898015ad';
const RFC4231_LONG_KEY = filled(131, 0xaa);

export const KNOWN_ANSWERS = Object.freeze({
  aesGcm: [
    {
      source: 'McGrew-Viega GCM test case 13',
      key: filled(32, 0), iv: filled(12, 0), aad: null, plain: Buffer.alloc(0),
      sealed: hex('530f8afbc74536b9a963b4f1c4cb738b'),
    },
    {
      source: 'McGrew-Viega GCM test case 14',
      key: filled(32, 0), iv: filled(12, 0), aad: null, plain: filled(16, 0),
      sealed: hex('cea7403d4d606b6e074ec5d3baf39d18d0d1c8a799996bf0265b98b5d48ab919'),
    },
    {
      source: 'McGrew-Viega GCM test case 15',
      key: hex(GCM_TC15_KEY), iv: hex(GCM_TC15_IV), aad: null, plain: hex(GCM_TC15_PLAIN),
      sealed: hex(`${GCM_TC15_CIPHER}b094dac5d93471bdec1a502270e3cc6c`),
    },
    {
      source: 'McGrew-Viega GCM test case 16',
      key: hex(GCM_TC15_KEY), iv: hex(GCM_TC15_IV),
      aad: hex('feedfacedeadbeeffeedfacedeadbeefabaddad2'),
      plain: hex(GCM_TC15_PLAIN).subarray(0, 60),
      sealed: Buffer.concat([hex(GCM_TC15_CIPHER).subarray(0, 60), hex('76fc6ece0f4e1768cddf8853bb2d551b')]),
    },
    {
      source: 'Wycheproof aes_gcm_test.json tcId 115',
      key: hex('afd579aa1accc682aca54e142aa69df09802f020b24a42c41db58f6997edc678'),
      iv: hex('9f79d1da957491069d774496'),
      aad: null,
      plain: hex('bafc6e865c48bd34b7f9329e35cfb286cd4dc31f8316171218bf0471dffd35a330a181697ca5178688dd87efe527924f90d1c78ba40de70952ff44c26efe2159e59358f3931573df9373a73b91ba9592e12140cc009feedd2595e5b6f066b5ef6de99d4c31552cecb0614f1dce990e46e7694382f3cf3ccfcd1ea62e563e5f0dc36cb5a84e0c0b3f1f8f3fa9100f487195ff2e3169ad08136aa8ad566548c9836aa00dbac74716c26e838c1486a0084d3dfd692585e2e5ae7c75caf0e7af60219f96116ae963b4a5899cb30a120daaca7833776692c25ad7c185e6a2d70ce03ff156cd25d76153539d6855773e21142f9ba0313562875f105a2b770a15b533fbf5110dafb69329982ab44ed1b9f321d7b79ae15a19d9f3bd4c504c24b23b812d514c19ae2a347cc18c12ce915a0bad7cc89a8720d4ba5ee0964fe05e4cc59a13f92c670b8655071e216f19ad05f4bbcca6dc7feeb188d6269c58065c98fcbbac183a9abb3811d80cb476544bd74b26991f3df987f0ed0ea6238659ac09a2250fecc0723ffc51647b74bdf454f26e11112c8bbd797f09a3be8251c6b5b319ed9537278cc1abedb32aa10840984b96e8636b289335846ae4fbd4a00f6600d98ebe25885c68d7043ce0dc5229d7e9bd51bea9b8fe0552f40688429c482629ced623f6074858147e73da3ff4ad2ae45c1a1c8a6c5b3b2c3d568a756608179f63b580fd'),
      sealed: hex('cd48a6952868f7f7c8941652f6418b374db9afd4be179a948d336ba0d80438af895a21f268364fb1c5c6472f67bd4cb7e464068fe44377fb7cf4985b8428a068f5a1809498228fa8d8053650687afb9ebf3b19b43c38e56845e9350198ae0511efba7ea8bf8159a08f72e4227ec50da5b29dbb18fbf13cd22e13978efb04b02ba1a4b2b1ae171b612929d6772d958af38d3dfb2c11684a907d90b786b46ae494ed1c9da486cc7b54bd9cf2d34be34dd13013bd72e06fdad17ef143d5b857804de4a56409a35a4128fd752440fec02b9304cecce1bc6760d6fb0397bd1609ff303c9a0ea3bc5cc11482f083b6471f2e01d3d99ee23c35c37a62135d9cec9c69e053528448d813afda07fbd406ec74e0df2d1822bbf625392a2d91cc39d85c6de8ba43e5b7cf0ec2e4a0e18837f04b284d6ce6277bb91da9c0c3385bf0570181deeed3ce234e868b2c407a2a7d8d516b83cd86b844c23aaf3bece94a1f843007ccd8bc2859e0d64ba1614c2721bbb66a3a40e3f555a2b37e07fb15b116f69156a4260f1eb19d8140bc2ad3f9fd666ae35814e2fd1cfe178951f5e10cb85495e465773b4248bef9e7781e4a3fb6caf2f44180de42f4bff3772f3e87d8129db770c5e8a953e5a342c885ea1cd45a978792128ce420e63245ff0a1bb0730a7a506771e2a93874e3f1ee9ba9fc0af96a0d34d222d29aebd791416f399052adb295c3c43c32b276fd0c1da7a823a5af074aecacb5'),
    },
  ],
  aesCtr: [
    {
      source: 'NIST SP 800-38A F.5.5',
      key: hex('603deb1015ca71be2b73aef0857d77811f352c073b6108d72d9810a30914dff4'),
      counter: hex('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff'),
      plain: hex('6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e5130c81c46a35ce411e5fbc1191a0a52eff69f2445df4f9b17ad2b417be66c3710'),
      cipher: hex('601ec313775789a5b7a7f504bbf3d228f443e3ca4d62b59aca84e990cacaf5c52b0930daa23de94ce87017ba2d84988ddfc9c58db67aada613c2dd08457941a6'),
    },
  ],
  sha256: [
    { source: 'FIPS 180-2 B.1', message: ascii('abc'), digest: hex('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad') },
    { source: 'FIPS 180-2 B.2', message: ascii('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq'), digest: hex('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1') },
    { source: 'FIPS 180-2 B.3', message: filled(1_000_000, 0x61), digest: hex('cdc76e5c9914fb9281a1c7e284d73e67f1809a48a497200e046d39ccc7112cd0') },
  ],
  hmacSha256: [
    { source: 'RFC 4231 4.2', key: filled(20, 0x0b), data: ascii('Hi There'), mac: hex('b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7') },
    { source: 'RFC 4231 4.3', key: ascii('Jefe'), data: ascii('what do ya want for nothing?'), mac: hex('5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843') },
    { source: 'RFC 4231 4.4', key: filled(20, 0xaa), data: filled(50, 0xdd), mac: hex('773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe') },
    { source: 'RFC 4231 4.5', key: counting(0x01, 0x19), data: filled(50, 0xcd), mac: hex('82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b') },
    { source: 'RFC 4231 4.7', key: RFC4231_LONG_KEY, data: ascii('Test Using Larger Than Block-Size Key - Hash Key First'), mac: hex('60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54') },
    {
      source: 'RFC 4231 4.8',
      key: RFC4231_LONG_KEY,
      data: ascii('This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm.'),
      mac: hex('9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2'),
    },
  ],
  hkdfSha256: [
    {
      source: 'RFC 5869 A.1',
      ikm: filled(22, 0x0b), salt: counting(0x00, 0x0c), info: counting(0xf0, 0xf9),
      okm: hex('3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865'),
    },
    {
      source: 'RFC 5869 A.2',
      ikm: counting(0x00, 0x4f), salt: counting(0x60, 0xaf), info: counting(0xb0, 0xff),
      okm: hex('b11e398dc80327a1c8e7f78c596a49344f012eda2d4efad8a050cc4c19afa97c59045a99cac7827271cb41c65e590e09da3275600c2f09b8367793a9aca3db71cc30c58179ec3e87c14c01d5c1f3434f1d87'),
    },
    {
      source: 'RFC 5869 A.3',
      ikm: filled(22, 0x0b), salt: null, info: Buffer.alloc(0),
      okm: hex('8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8'),
    },
  ],
  argon2id: [
    {
      source: 'RFC 9106 5.3',
      message: filled(32, 0x01), nonce: filled(16, 0x02), secret: filled(8, 0x03), associatedData: filled(12, 0x04),
      memory: 32, passes: 3, parallelism: 4,
      tag: hex('0d640df58d78766c08c037a34a8b53c9d01ef0452d75b65eb52520e96b01e659'),
    },
  ],
});

const same = (actual, expected) => actual != null && Buffer.compare(Buffer.from(actual.buffer, actual.byteOffset, actual.byteLength), expected) === 0;

const withAad = (aad) => (aad ? { additionalData: aad } : {});

function gcmSealWithAad({ key, iv, aad, plain }) {
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad);
  return Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
}

function gcmOpenWithAad({ key, iv, aad, sealed }) {
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 });
    decipher.setAAD(aad);
    decipher.setAuthTag(sealed.subarray(sealed.length - 16));
    return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]);
  } catch {
    return null;
  }
}

function tampered(sealed) {
  const out = Buffer.from(sealed);
  out[out.length - 1] ^= 1;
  return out;
}

async function webGcm(subtle, op, { key, iv, aad }, input) {
  const cryptoKey = await subtle.importKey('raw', key, 'AES-GCM', false, [op]);
  try {
    return new Uint8Array(await subtle[op]({ name: 'AES-GCM', iv, ...withAad(aad) }, cryptoKey, input));
  } catch {
    return null;
  }
}

async function gcmChecks(vector, subtle) {
  const seal = vector.aad ? gcmSealWithAad(vector) : nodeRoomCrypto.aesGcmSeal(vector.key, vector.plain, vector.iv);
  const open = (sealed) => (vector.aad ? gcmOpenWithAad({ ...vector, sealed }) : nodeRoomCrypto.aesGcmOpen(vector.key, sealed, vector.iv));
  return [
    ['seal', same(seal, vector.sealed)],
    ['open', same(open(vector.sealed), vector.plain)],
    ['tag', open(tampered(vector.sealed)) === null],
    ['WebCrypto seal', same(await webGcm(subtle, 'encrypt', vector, vector.plain), vector.sealed)],
    ['WebCrypto open', same(await webGcm(subtle, 'decrypt', vector, vector.sealed), vector.plain)],
    ['WebCrypto tag', (await webGcm(subtle, 'decrypt', vector, tampered(vector.sealed))) === null],
  ];
}

function ctrChecks({ key, counter, plain, cipher }) {
  const encrypt = createCipheriv('aes-256-ctr', key, counter);
  return [['encrypt', same(Buffer.concat([encrypt.update(plain), encrypt.final()]), cipher)]];
}

function hkdfChecks({ ikm, salt, info, okm }) {
  const derived = salt === null
    ? nodeRoomCrypto.hkdfSha256(ikm, info, okm.length)
    : new Uint8Array(hkdfSync('sha256', ikm, salt, info, okm.length));
  return [['derive', same(derived, okm)]];
}

async function argon2Checks(vector, argon2) {
  if (typeof argon2 !== 'function') return [];
  const { tag, source, ...params } = vector;
  try {
    return [['derive', same(await argon2('argon2id', { ...params, tagLength: tag.length }), tag)]];
  } catch {
    return [['derive', false]];
  }
}

export async function failedKnownAnswers(vectors = KNOWN_ANSWERS, { argon2 = nativeArgon2, subtle = globalThis.crypto.subtle } = {}) {
  const checks = {
    aesGcm: (v) => gcmChecks(v, subtle),
    aesCtr: ctrChecks,
    sha256: ({ message, digest }) => [['digest', same(nodeRoomCrypto.sha256(message), digest)]],
    hmacSha256: ({ key, data, mac }) => [['mac', same(nodeRoomCrypto.hmacSha256(key, data), mac)]],
    hkdfSha256: hkdfChecks,
    argon2id: (v) => argon2Checks(v, argon2),
  };
  const failed = [];
  for (const [kind, list] of Object.entries(vectors)) {
    for (const vector of list) {
      for (const [check, passed] of await checks[kind](vector)) {
        if (!passed) failed.push(`${vector.source} ${check}`);
      }
    }
  }
  return failed;
}

export async function requireKnownAnswers(options) {
  const failed = await failedKnownAnswers(KNOWN_ANSWERS, options);
  if (failed.length > 0) {
    throw new Error(`This device's cryptography gave wrong answers in its self-test, so no profile is opened (${failed.join('; ')}).`);
  }
}
