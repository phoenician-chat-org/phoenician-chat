import { toBase64, fromBase64 } from '../../lib/phoenician-core/js/lib/bytes.js';

export const ENVELOPE_PLAIN_FIELDS = Object.freeze(['v', 'seq', 'security', 'meta', 'envelope']);
export const ENVELOPE_BLOB_BYTES = 84;
export const ENVELOPE_FIELD_UNREADABLE = 'ENVELOPE_FIELD_UNREADABLE';
export const KEY_STORE_NO_ANSWER = 'KEY_STORE_NO_ANSWER';

const DATA_KEY_BYTES = 32;
const IV_BYTES = 12;

export const keyStoreNoAnswer = () => Object.assign(new Error('the hardware key store did not answer'), { code: KEY_STORE_NO_ANSWER });

export function unwrapDataKey(keyStore, blob) {
  const answer = keyStore.unwrap(blob);
  if (!(answer instanceof Uint8Array)) throw keyStoreNoAnswer();
  if (answer.length === 0) return null;
  if (answer.length !== DATA_KEY_BYTES) throw keyStoreNoAnswer();
  return answer;
}

const aesKey = (bytes, usage) => crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, [usage]);

export function isEnveloped(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value);
  return keys.length === 3 && value.env === 1 && typeof value.iv === 'string' && typeof value.ciphertext === 'string';
}

function blobTextOf(doc) {
  const text = doc?.envelope?.blob;
  if (typeof text !== 'string') return null;
  try {
    return fromBase64(text).length === ENVELOPE_BLOB_BYTES ? text : null;
  } catch {
    return null;
  }
}

async function sealField(dataKey, value) {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const ciphertext = new Uint8Array(await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv }, await aesKey(dataKey, 'encrypt'), new TextEncoder().encode(JSON.stringify(value)),
  ));
  return { env: 1, iv: toBase64(iv), ciphertext: toBase64(ciphertext) };
}

async function openField(dataKey, field) {
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-GCM', iv: fromBase64(field.iv) }, await aesKey(dataKey, 'decrypt'), fromBase64(field.ciphertext),
  );
  return JSON.parse(new TextDecoder().decode(plain));
}

const plainEnvelope = Object.freeze({
  open: async (doc) => doc,
  seal: async (doc) => ({ doc, commit() {} }),
  skipUnreadableDuring: (task) => task(),
  discard() {},
  forget() {},
});

export function createEnvelope(hardware) {
  if (!hardware) return plainEnvelope;

  let opened = false;
  let lastBlobText = null;
  let lastKey = null;

  const remember = (blobText, dataKey) => {
    if (lastKey && lastKey !== dataKey) lastKey.fill(0);
    opened = true;
    lastBlobText = blobText;
    lastKey = dataKey;
  };

  let skippingUnreadable = false;

  async function skipUnreadableDuring(task) {
    skippingUnreadable = true;
    try {
      return await task();
    } finally {
      skippingUnreadable = false;
    }
  }

  async function open(doc) {
    const blobText = blobTextOf(doc);
    if (!opened || blobText !== lastBlobText) {
      if (blobText === null) {
        hardware.unwrap(new Uint8Array(ENVELOPE_BLOB_BYTES));
        remember(null, null);
      } else {
        remember(blobText, unwrapDataKey(hardware, fromBase64(blobText)));
      }
    }
    const result = {};
    for (const [field, value] of Object.entries(doc)) {
      if (ENVELOPE_PLAIN_FIELDS.includes(field) || !isEnveloped(value)) {
        result[field] = value;
        continue;
      }
      if (!lastKey) continue;
      try {
        result[field] = await openField(lastKey, value);
      } catch {
        if (skippingUnreadable) continue;
        throw Object.assign(new Error(`envelope: the slot field ${field} does not open under its key`), { code: ENVELOPE_FIELD_UNREADABLE, field });
      }
    }
    return result;
  }

  async function seal(doc) {
    const dataKey = crypto.getRandomValues(new Uint8Array(DATA_KEY_BYTES));
    const sealed = {};
    for (const [field, value] of Object.entries(doc)) {
      if (field === 'envelope' || value === undefined) continue;
      sealed[field] = ENVELOPE_PLAIN_FIELDS.includes(field) ? value : await sealField(dataKey, value);
    }
    const blob = hardware.wrap(Uint8Array.from(dataKey));
    if (!(blob instanceof Uint8Array) || blob.length !== ENVELOPE_BLOB_BYTES) {
      dataKey.fill(0);
      throw new Error('hardware key store refused');
    }
    const blobText = toBase64(blob);
    sealed.envelope = { blob: blobText };
    const previous = opened && lastBlobText !== null ? fromBase64(lastBlobText) : null;
    return {
      doc: sealed,
      commit() {
        hardware.commit(blob, previous);
        remember(blobText, dataKey);
      },
    };
  }

  function forget() {
    if (lastKey) lastKey.fill(0);
    lastKey = null;
    lastBlobText = null;
    opened = false;
  }

  function discard() {
    if (opened && lastBlobText !== null) hardware.commit(new Uint8Array(ENVELOPE_BLOB_BYTES), fromBase64(lastBlobText));
    forget();
  }

  return {
    open, seal, skipUnreadableDuring, discard, forget,
  };
}
