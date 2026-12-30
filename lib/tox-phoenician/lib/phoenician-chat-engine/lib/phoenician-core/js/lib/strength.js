let zxcvbnPromise = null;

export function loadZxcvbn() {
  if (window.zxcvbn) return Promise.resolve(window.zxcvbn);
  if (!zxcvbnPromise) {
    zxcvbnPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('./vendor/zxcvbn.js', import.meta.url).href;
      script.onload = () => resolve(window.zxcvbn);
      script.onerror = () => reject(new Error('Failed to load the passphrase strength checker.'));
      document.head.appendChild(script);
    });
  }
  return zxcvbnPromise;
}

export async function scorePassphrase(passphrase) {
  const zxcvbn = await loadZxcvbn();
  const result = zxcvbn(passphrase);
  return {
    score: result.score,
    warning: result.feedback.warning,
    suggestions: result.feedback.suggestions,
    crackTimeDisplay: result.crack_times_display.offline_slow_hashing_1e4_per_second,
    fastCrackTimeDisplay: result.crack_times_display.offline_fast_hashing_1e10_per_second,
  };
}

export const MIN_PASSPHRASE_LENGTH = 8;

export const MIN_PASSPHRASE_SCORE = 3;

export async function validatePassphraseCredential({ pass, confirm, differsFrom, scoreFn = scorePassphrase }) {
  if (pass.length < MIN_PASSPHRASE_LENGTH) {
    return { ok: false, code: 'TOO_SHORT', message: `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.` };
  }
  if (pass !== confirm) {
    return { ok: false, code: 'MISMATCH', message: 'Passphrases do not match.' };
  }
  if (differsFrom !== undefined && pass === differsFrom) {
    return { ok: false, code: 'SAME_AS_OTHER', message: 'Duress passphrase must be different from your normal passphrase.' };
  }
  const { score, warning } = await scoreFn(pass);
  if (score < MIN_PASSPHRASE_SCORE) {
    return { ok: false, code: 'TOO_WEAK', message: warning || 'This passphrase is too easy to guess. Try making it longer or less predictable.' };
  }
  return { ok: true };
}

export function validateDuressPassphrase({ pass, confirm, differsFrom }) {
  if (pass.length < MIN_PASSPHRASE_LENGTH) {
    return { ok: false, code: 'TOO_SHORT', message: `Passphrase must be at least ${MIN_PASSPHRASE_LENGTH} characters.` };
  }
  if (pass !== confirm) {
    return { ok: false, code: 'MISMATCH', message: 'Passphrases do not match.' };
  }
  if (differsFrom !== undefined && pass === differsFrom) {
    return { ok: false, code: 'SAME_AS_OTHER', message: 'Duress passphrase must be different from your normal passphrase.' };
  }
  return { ok: true };
}
