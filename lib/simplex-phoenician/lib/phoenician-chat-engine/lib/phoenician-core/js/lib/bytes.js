export function utf8Bytes(value) {
  return typeof value === 'string' ? new TextEncoder().encode(value) : value;
}

export function utf8Text(bytes) {
  return new TextDecoder().decode(bytes);
}

export function toHex(bytes) {
  return Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, '0')).join('');
}

export function fromHex(hex) {
  return new Uint8Array((hex.match(/.{2}/g) ?? []).map((b) => parseInt(b, 16)));
}

const BASE64_CHUNK_BYTES = 0x8000;

export function toBase64(bytes) {
  let binary = '';
  if (bytes instanceof Uint8Array) {
    for (let i = 0; i < bytes.length; i += BASE64_CHUNK_BYTES) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + BASE64_CHUNK_BYTES));
    }
  } else {
    for (const b of bytes) binary += String.fromCharCode(b);
  }
  return btoa(binary);
}

export function fromBase64(base64) {
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) out[i] = binary.charCodeAt(i);
  return out;
}

export function concatBytes(...arrays) {
  const out = new Uint8Array(arrays.reduce((sum, a) => sum + a.length, 0));
  let offset = 0;
  for (const a of arrays) {
    out.set(a, offset);
    offset += a.length;
  }
  return out;
}

export function toBase64Url(bytes) {
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function fromBase64Url(text) {
  if (typeof text !== 'string' || !/^[A-Za-z0-9_-]*$/.test(text) || text.length % 4 === 1) {
    throw new Error('not a base64url string');
  }
  return fromBase64(text.replace(/-/g, '+').replace(/_/g, '/').padEnd(Math.ceil(text.length / 4) * 4, '='));
}

const BASE45_ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ $%*+-./:';

export function toBase45(bytes) {
  let out = '';
  for (let i = 0; i + 1 < bytes.length; i += 2) {
    let n = bytes[i] * 256 + bytes[i + 1];
    for (let j = 0; j < 3; j += 1) {
      out += BASE45_ALPHABET[n % 45];
      n = Math.floor(n / 45);
    }
  }
  if (bytes.length % 2 === 1) {
    const n = bytes[bytes.length - 1];
    out += BASE45_ALPHABET[n % 45] + BASE45_ALPHABET[Math.floor(n / 45)];
  }
  return out;
}

export function fromBase45(text) {
  if (typeof text !== 'string' || text.length % 3 === 1) throw new Error('not a base45 string');
  const digits = Array.from(text, (c) => {
    const value = BASE45_ALPHABET.indexOf(c);
    if (value < 0) throw new Error('not a base45 string');
    return value;
  });
  const out = [];
  for (let i = 0; i < digits.length; i += 3) {
    if (i + 2 < digits.length) {
      const n = digits[i] + digits[i + 1] * 45 + digits[i + 2] * 2025;
      if (n > 0xffff) throw new Error('not a base45 string');
      out.push(n >> 8, n & 0xff);
    } else {
      const n = digits[i] + digits[i + 1] * 45;
      if (n > 0xff) throw new Error('not a base45 string');
      out.push(n);
    }
  }
  return new Uint8Array(out);
}

export function equalBytes(a, b) {
  if (a.length !== b.length) return false;
  let difference = 0;
  for (let i = 0; i < a.length; i += 1) difference |= a[i] ^ b[i];
  return difference === 0;
}
