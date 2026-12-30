import path from 'node:path';
import { swapAppImage } from '../src/updates/appimage.js';

export const UPDATE_INSTALL_CHANNEL = 'updates:install';
const CANDIDATE = /^(0|[1-9][0-9]?)$/;

export function packagedCandidate(packageJson) {
  const value = packageJson?.phoenicianCandidate;
  if (Number.isSafeInteger(value) && value >= 0 && value <= 99) return value;
  return typeof value === 'string' && CANDIDATE.test(value) ? Number(value) : 0;
}

export function packagedInstall(packageJson) {
  return packageJson?.phoenicianInstall === 'apt' ? 'apt' : null;
}

const APP_VERSION = /^\d+\.\d+\.\d+$/;

export async function readAppPackage(appPath, readFile) {
  for (const dir of [appPath, path.dirname(appPath)]) {
    try {
      return JSON.parse(await readFile(path.join(dir, 'package.json'), 'utf8'));
    } catch {}
  }
  return null;
}

export function appVersionOf(packageJson, fallback) {
  const value = packageJson?.version;
  return typeof value === 'string' && APP_VERSION.test(value) ? value : fallback;
}

export function desktopUpdatesOf(brand, {
  appVersion, candidate = 0, appImage = null, install = null,
}) {
  if (brand.updates === undefined || install === 'apt') return null;
  const {
    release, rc, publicKey, releaseKeys,
  } = brand.updates;
  return {
    release, rc, publicKey, releaseKeys, platform: 'linux', appVersion, candidate, appImage: typeof appImage === 'string' && appImage !== '' ? appImage : null,
  };
}

export async function handleUpdateInstall(senderUrl, {
  origin, host, appImage, downloadsDir, relaunch, swap = swapAppImage, afterSwap = null,
}) {
  if (typeof senderUrl !== 'string' || !senderUrl.startsWith(`${origin}/`)) return { ok: false, error: 'forbidden' };
  const read = host.channels.includes('updates:read') ? await host.handlers['updates:read']() : null;
  const ready = read?.ok ? read.value.ready : null;
  if (!ready || !appImage) return { ok: false, error: 'No update is ready to install.' };
  let outcome;
  try {
    outcome = await swap({
      appImage, file: ready.path, sha256: ready.sha256, downloadsDir,
    });
  } catch {
    return { ok: false, error: 'The update could not be installed. The app was not changed.' };
  }
  if (outcome.replaced) {
    if (afterSwap) await afterSwap().catch(() => {});
    setTimeout(relaunch, 0);
  }
  return { ok: true, value: outcome };
}
