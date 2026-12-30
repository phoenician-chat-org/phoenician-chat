// A compromised renderer re-execing us with this set would get a plain Node.
if (process.env.ELECTRON_RUN_AS_NODE) {
  console.error('Refusing to start: ELECTRON_RUN_AS_NODE is set.');
  process.exit(1);
}

import { launchDesktop } from '../lib/phoenician-chat-engine/desktop/launch.js';
import { PHOENICIAN_BRAND } from '../src/brand.js';

launchDesktop(PHOENICIAN_BRAND);
