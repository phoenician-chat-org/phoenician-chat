import { MIN_PIN_LENGTH } from '../js/lib/pin.js';

export async function promptNewCredentials({ readSecret, wipe, bytesEqual, printError }) {
  for (;;) {
    const normal = await readSecret('New PIN: ');
    if (normal.length < MIN_PIN_LENGTH) {
      wipe(normal);
      printError(`PIN must be at least ${MIN_PIN_LENGTH} characters.`);
      continue;
    }
    const normalConfirm = await readSecret('Confirm PIN: ');
    const normalMatches = bytesEqual(normal, normalConfirm);
    wipe(normalConfirm);
    if (!normalMatches) {
      wipe(normal);
      printError('PINs do not match.');
      continue;
    }

    return { normalPin: normal, duressPin: null };
  }
}
