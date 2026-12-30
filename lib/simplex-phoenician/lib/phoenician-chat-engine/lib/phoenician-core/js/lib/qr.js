import { qrcode } from './vendor/qrcode.mjs';
import { el } from './dom.js';

export function renderQrSvg(text) {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ scalable: true, margin: 4 });
}

export function renderRecordQrSvg(qrText) {
  if (!/^[0-9A-Z $%*+\-./:]+$/.test(qrText)) throw new Error('a handshake QR record must be base45 text (keyExchange.js#encodeQrText)');
  const qr = qrcode(0, 'L');
  qr.addData(qrText, 'Alphanumeric');
  qr.make();
  return qr.createSvgTag({ scalable: true, margin: 4 });
}

let jsQrPromise = null;

export function loadJsQR() {
  if (window.jsQR) return Promise.resolve(window.jsQR);
  if (!jsQrPromise) {
    jsQrPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = new URL('./vendor/jsQR.js', import.meta.url).href;
      script.onload = () => resolve(window.jsQR);
      script.onerror = () => reject(new Error('Failed to load QR scanner.'));
      document.head.appendChild(script);
    });
  }
  return jsQrPromise;
}

export async function startQrScanner(container, onResult) {
  const jsQR = await loadJsQR();
  const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: 'environment' } });

  const video = el('video', { class: 'qr-video', autoplay: true, playsinline: true, muted: true });
  container.appendChild(video);
  video.srcObject = stream;
  await video.play();

  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  let running = true;

  function stop() {
    if (!running) return;
    running = false;
    stream.getTracks().forEach((track) => track.stop());
    video.remove();
  }

  function tick() {
    if (!running) return;
    if (video.readyState === video.HAVE_ENOUGH_DATA) {
      canvas.width = video.videoWidth;
      canvas.height = video.videoHeight;
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const code = jsQR(imageData.data, imageData.width, imageData.height);
      if (code && code.data) {
        stop();
        onResult(code.data);
        return;
      }
    }
    requestAnimationFrame(tick);
  }

  requestAnimationFrame(tick);
  return stop;
}

export async function decodeQrFromImageBytes(bytes) {
  const jsQR = await loadJsQR();
  const bitmap = await createImageBitmap(new Blob([bytes]));

  const canvas = document.createElement('canvas');
  canvas.width = bitmap.width;
  canvas.height = bitmap.height;
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0);

  const imageData = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const code = jsQR(imageData.data, imageData.width, imageData.height);
  if (!code || !code.data) throw new Error('No QR code found in that image.');
  return code.data;
}
