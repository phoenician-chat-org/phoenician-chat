import { readImageHeader } from './image.js';
import { codeText } from './scan.js';

export const QR_READ_LIMITS = Object.freeze({
  maxInputBytes: 16 * 1024 * 1024,
  maxSide: 8192,
  maxPixels: 32_000_000,
  scanMaxSide: 2560,
  scanMaxPixels: 4_000_000,
  timeoutMs: 5000,
});

export const QR_HEADER_BYTES = 256 * 1024;

export function scanSize(width, height, limits = QR_READ_LIMITS) {
  const scale = Math.min(1, limits.scanMaxSide / Math.max(width, height), Math.sqrt(limits.scanMaxPixels / (width * height)));
  return { width: Math.max(1, Math.floor(width * scale)), height: Math.max(1, Math.floor(height * scale)) };
}

const isBlob = (value) => value !== null && typeof value === 'object' && typeof value.size === 'number' && typeof value.slice === 'function';

async function headerOf(blob) {
  try {
    return readImageHeader(new Uint8Array(await blob.slice(0, QR_HEADER_BYTES).arrayBuffer()));
  } catch {
    return null;
  }
}

export async function handleQrMessage(data, {
  jsQR, createImageBitmap, OffscreenCanvas, limits = QR_READ_LIMITS,
}) {
  const blob = data?.blob;
  if (typeof jsQR !== 'function') return { error: 'FORMAT' };
  if (!isBlob(blob) || blob.size > limits.maxInputBytes) return { error: isBlob(blob) ? 'TOO_LARGE' : 'FORMAT' };
  const header = await headerOf(blob);
  if (!header) return { error: 'FORMAT' };
  if (Math.max(header.width, header.height) > limits.maxSide || header.width * header.height > limits.maxPixels) return { error: 'TOO_LARGE' };
  let bitmap;
  try {
    bitmap = await createImageBitmap(blob, { imageOrientation: 'none' });
  } catch {
    return { error: 'FORMAT' };
  }
  let pixels;
  try {
    if (bitmap.width !== header.width || bitmap.height !== header.height) return { error: 'FORMAT' };
    const { width, height } = scanSize(header.width, header.height, limits);
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d', { willReadFrequently: true });
    context.drawImage(bitmap, 0, 0, width, height);
    pixels = context.getImageData(0, 0, width, height);
  } catch {
    return { error: 'FORMAT' };
  } finally {
    bitmap.close();
  }
  let found;
  try {
    found = jsQR(pixels.data, pixels.width, pixels.height, { inversionAttempts: 'dontInvert' });
  } catch {
    return { error: 'NOT_FOUND' };
  }
  const text = codeText(found?.data);
  return text === null ? { error: 'NOT_FOUND' } : { text };
}
