import { codeText } from './scan.js';
import { QR_READ_LIMITS, scanSize } from './qrDecode.js';

export { QR_READ_LIMITS, scanSize };

const READ_ERRORS = Object.freeze(['FORMAT', 'TOO_LARGE', 'NOT_FOUND', 'TIMEOUT']);

function replyOf(data) {
  if (typeof data?.text === 'string') {
    const text = codeText(data.text);
    return text === null ? { error: 'NOT_FOUND' } : { text };
  }
  return { error: READ_ERRORS.includes(data?.error) ? data.error : 'FORMAT' };
}

export function readQrImage(blob, { makeWorker, limits = QR_READ_LIMITS }) {
  if (!blob || typeof blob.size !== 'number') return Promise.resolve({ error: 'FORMAT' });
  if (blob.size > limits.maxInputBytes) return Promise.resolve({ error: 'TOO_LARGE' });
  return new Promise((resolve) => {
    let worker = null;
    let timer = null;
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      worker?.terminate();
      resolve(result);
    };
    try {
      worker = makeWorker();
      timer = setTimeout(() => finish({ error: 'TIMEOUT' }), limits.timeoutMs);
      worker.onmessage = (event) => finish(replyOf(event.data));
      worker.onerror = () => finish({ error: 'FORMAT' });
      worker.onmessageerror = () => finish({ error: 'FORMAT' });
      worker.postMessage({ blob });
    } catch {
      finish({ error: 'FORMAT' });
    }
  });
}
