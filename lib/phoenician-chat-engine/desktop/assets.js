import path from 'node:path';

export const MIME = Object.freeze({
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
});

export const RENDERER_ASSETS = Object.freeze({
  '/index.html': 'desktop/renderer/index.html',
  '/app.js': 'desktop/renderer/app.js',
  '/app.css': 'desktop/renderer/app.css',
  '/busy.js': 'desktop/renderer/busy.js',
  '/credentials.js': 'src/text/credentials.js',
  '/expiry.js': 'src/text/expiry.js',
  '/image.js': 'desktop/renderer/image.js',
  '/marks.js': 'desktop/marks.js',
  '/qr.js': 'desktop/renderer/qr.js',
  '/qrDecode.js': 'desktop/renderer/qrDecode.js',
  '/qrExport.js': 'desktop/renderer/qrExport.js',
  '/qrRead.js': 'desktop/renderer/qrRead.js',
  '/qrWorker.js': 'desktop/renderer/qrWorker.js',
  '/scan.js': 'desktop/renderer/scan.js',
  '/share.js': 'desktop/renderer/share.js',
  '/stick.js': 'desktop/renderer/stick.js',
  '/store.js': 'desktop/renderer/store.js',
  '/touch.js': 'desktop/renderer/touch.js',
  '/viewer.js': 'desktop/renderer/viewer.js',
  '/words.js': 'desktop/renderer/words.js',
  '/phoenician/css/style.css': 'lib/phoenician-core/css/style.css',
  '/phoenician/fonts/NotoSansPhoenician.woff2': 'lib/phoenician-core/fonts/NotoSansPhoenician.woff2',
  '/phoenician/js/lib/dom.js': 'lib/phoenician-core/js/lib/dom.js',
  '/phoenician/js/lib/vendor/jsQR.js': 'lib/phoenician-core/js/lib/vendor/jsQR.js',
});

export const PDF_VIEWER_MIME = Object.freeze({ '.mjs': MIME['.js'] });

export const PDF_VIEWER_ASSETS = Object.freeze({
  '/pdf.js': 'desktop/renderer/pdf.js',
  '/vendor/pdfjs-4.2.67/pdf.mjs': 'desktop/renderer/vendor/pdfjs-4.2.67/pdf.mjs',
  '/vendor/pdfjs-4.2.67/pdf.worker.mjs': 'desktop/renderer/vendor/pdfjs-4.2.67/pdf.worker.mjs',
});

function prefixed(assets, enginePrefix) {
  return Object.freeze(Object.fromEntries(Object.entries(assets).map(([urlPath, rel]) => [urlPath, `${enginePrefix}${rel}`])));
}

export function rendererAssets(enginePrefix = '') {
  return prefixed(RENDERER_ASSETS, enginePrefix);
}

export function pdfViewerAssets(enginePrefix = '') {
  return prefixed(PDF_VIEWER_ASSETS, enginePrefix);
}

export function contentTypeOf(file) {
  const ext = path.extname(file);
  return MIME[ext] ?? PDF_VIEWER_MIME[ext] ?? 'application/octet-stream';
}

export function createAssetResolver({ origin, assets, root }) {
  const base = path.resolve(root);
  return function resolveBrandAsset(requestUrl) {
    let url;
    try {
      url = new URL(requestUrl);
    } catch {
      return null;
    }
    if (`${url.protocol}//${url.host}` !== origin) return null;
    const pathname = url.pathname === '/' ? '/index.html' : url.pathname;
    const relative = Object.hasOwn(assets, pathname) ? assets[pathname] : null;
    if (!relative) return null;
    const file = path.resolve(base, relative);
    return file.startsWith(base + path.sep) ? file : null;
  };
}
