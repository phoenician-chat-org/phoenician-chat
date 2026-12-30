import { qrModules, qrPixels } from './renderer/qr.js';
import { codeText } from './renderer/scan.js';

export const QR_CLIPBOARD_CHANNEL = 'clipboard:qr';

export function qrClipboardBitmap(text) {
  const code = codeText(text);
  const modules = code === null ? null : qrModules(code);
  if (!modules) return null;
  const { width, height, rgba } = qrPixels(modules);
  const bgra = new Uint8Array(rgba.length);
  for (let i = 0; i < rgba.length; i += 4) {
    bgra[i] = rgba[i + 2];
    bgra[i + 1] = rgba[i + 1];
    bgra[i + 2] = rgba[i];
    bgra[i + 3] = rgba[i + 3];
  }
  return { width, height, bgra };
}

export async function handleQrClipboard(senderUrl, arg, {
  origin, clipboard, nativeImage, ClipboardItem,
}) {
  if (typeof senderUrl !== 'string' || !senderUrl.startsWith(`${origin}/`)) return { ok: false, error: 'forbidden' };
  const bitmap = qrClipboardBitmap(arg?.text);
  if (!bitmap) return { ok: true, value: false };
  const { width, height, bgra } = bitmap;
  const png = nativeImage.createFromBitmap(Buffer.from(bgra), { width, height }).toPNG();
  try {
    await clipboard.write([new ClipboardItem({ 'image/png': new Blob([png], { type: 'image/png' }) })]);
  } catch {
    return { ok: true, value: false };
  }
  return { ok: true, value: true };
}
