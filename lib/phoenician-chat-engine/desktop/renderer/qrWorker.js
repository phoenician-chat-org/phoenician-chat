import { handleQrMessage } from './qrDecode.js';
import './phoenician/js/lib/vendor/jsQR.js';

self.onmessage = async (event) => {
  self.postMessage(await handleQrMessage(event.data, { jsQR: self.jsQR, createImageBitmap: (...args) => self.createImageBitmap(...args), OffscreenCanvas: self.OffscreenCanvas }));
};
