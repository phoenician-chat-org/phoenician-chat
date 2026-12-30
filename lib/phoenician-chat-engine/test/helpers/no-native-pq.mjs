import crypto from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';

const { createHash, createPublicKey, verify, KeyObject } = crypto;
const oneShotHash = crypto.hash;

function unsupportedDigest(algorithm) {
  if (String(algorithm).toLowerCase().startsWith('blake2b')) throw new Error('Digest method not supported');
}

function refuseSlhDsa(key) {
  if (key instanceof KeyObject && key.asymmetricKeyType?.startsWith('slh-dsa-')) {
    throw new TypeError('Unsupported key type');
  }
  return key;
}

function asKeyObject(key) {
  const inner = key?.key ?? key;
  return inner instanceof KeyObject ? inner : createPublicKey(key);
}

const { getHashes } = crypto;
crypto.getHashes = function () {
  return getHashes.call(this).filter((name) => !name.toLowerCase().startsWith('blake2b'));
};

crypto.createHash = function (algorithm, options) {
  unsupportedDigest(algorithm);
  return createHash.call(this, algorithm, options);
};

if (oneShotHash) {
  crypto.hash = function (algorithm, ...rest) {
    unsupportedDigest(algorithm);
    return oneShotHash.call(this, algorithm, ...rest);
  };
}

crypto.createPublicKey = function (key) {
  return refuseSlhDsa(createPublicKey.call(this, key));
};

crypto.verify = function (algorithm, data, key, signature, callback) {
  refuseSlhDsa(asKeyObject(key));
  return verify.call(this, algorithm, data, key, signature, callback);
};

syncBuiltinESMExports();
