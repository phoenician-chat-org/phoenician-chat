import { qrPixels } from './qr.js';

export const QR_FILE_NAME = 'contact-qr.png';

export function qrPngBlob(doc, modules) {
  const { width, height, rgba } = qrPixels(modules);
  const canvas = doc.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d');
  const image = context.createImageData(width, height);
  image.data.set(rgba);
  context.putImageData(image, 0, 0);
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('the QR image could not be encoded'))), 'image/png');
  });
}
