import { stretchSecret } from '../../js/lib/kdf.js';

export function countingStretch() {
  const counts = { pbkdf2: 0, argon2id: 0 };
  const stretch = (secret, salt, kdf = null) => {
    counts[kdf == null ? 'pbkdf2' : 'argon2id'] += 1;
    return stretchSecret(secret, salt, kdf);
  };
  return { counts, stretch };
}
