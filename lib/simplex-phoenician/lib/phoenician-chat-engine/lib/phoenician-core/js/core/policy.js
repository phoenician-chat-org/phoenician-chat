import { MIN_BACKUP_PASSPHRASE_LENGTH } from '../lib/crypto.js';

export function validateBackupPassphrase({ pass, confirm }) {
  if (pass.length < MIN_BACKUP_PASSPHRASE_LENGTH) {
    return { ok: false, code: 'TOO_SHORT', message: `Passphrase must be at least ${MIN_BACKUP_PASSPHRASE_LENGTH} characters.` };
  }
  if (pass !== confirm) {
    return { ok: false, code: 'MISMATCH', message: 'Passphrase does not match its confirmation.' };
  }
  return { ok: true };
}
