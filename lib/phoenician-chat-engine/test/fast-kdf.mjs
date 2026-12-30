import { DEFAULT_KDF } from '../lib/phoenician-core/js/lib/kdf.js';
import * as session from '../src/session/session.js';
import * as desktopHost from '../desktop/host.js';
import * as terminal from '../terminal/run.js';
import * as androidNode from '../android/node/run.js';

export const FAST_KDF = Object.freeze({ ...DEFAULT_KDF, m: 8, t: 1 });

export const openProfiles = (dataDir, options) => session.openProfiles(dataDir, { kdf: FAST_KDF, ...options });
export const openSlotProfiles = (dataDir, options) => openProfiles(dataDir, { rooms: false, ...options });

export function createDesktopHost({ waitForStart = true, ...options }) {
  const host = desktopHost.createDesktopHost({ kdf: FAST_KDF, ...options });
  if (!waitForStart) return host;
  for (const channel of ['profile:unlock', 'profile:create']) {
    const answerFirst = host.handlers[channel];
    host.handlers[channel] = async (arg) => {
      const answer = await answerFirst(arg);
      await host.idle();
      return answer;
    };
  }
  return host;
}

export const runTerminal = (options) => terminal.runTerminal({ kdf: FAST_KDF, ...options });
export const runAndroidNode = (brand, options) => androidNode.runAndroidNode(brand, { kdf: FAST_KDF, ...options });
