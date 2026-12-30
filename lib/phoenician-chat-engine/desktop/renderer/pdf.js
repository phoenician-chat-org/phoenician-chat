export const PDFJS_VERSION = '4.2.67';
export const PDFJS_DIR = `vendor/pdfjs-${PDFJS_VERSION}`;
export const PDF_MAX_BYTES = 64 * 1024 * 1024;
export const PDF_MAX_PAGES = 500;
export const PDF_SCALE = 1.5;
export const PDF_MAX_IMAGE_PIXELS = 16_000_000;
export const PDF_REFUSED_WORDS = 'This PDF could not be opened.';

const ANNOTATIONS_OFF = 0;

export const PDF_DOCUMENT_OPTIONS = Object.freeze({
  isEvalSupported: false,
  enableXfa: false,
  disableFontFace: true,
  useSystemFonts: false,
  useWorkerFetch: false,
  disableRange: true,
  disableStream: true,
  disableAutoFetch: true,
  isOffscreenCanvasSupported: false,
  maxImageSize: PDF_MAX_IMAGE_PIXELS,
  verbosity: 0,
});

let vendored = null;

export function loadVendoredPdfjs() {
  vendored ??= import(`./${PDFJS_DIR}/pdf.mjs`).then((pdfjs) => {
    pdfjs.GlobalWorkerOptions.workerSrc = new URL(`./${PDFJS_DIR}/pdf.worker.mjs`, import.meta.url).href;
    return pdfjs;
  });
  return vendored;
}

function canvasFactoryFor(doc) {
  return {
    create(width, height) {
      const canvas = doc.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      return { canvas, context: canvas.getContext('2d') };
    },
    reset(pair, width, height) {
      pair.canvas.width = width;
      pair.canvas.height = height;
    },
    destroy(pair) {
      pair.canvas.width = 0;
      pair.canvas.height = 0;
      pair.canvas = null;
      pair.context = null;
    },
  };
}

function refusal(doc) {
  const view = doc.createElement('div');
  view.className = 'pdf-view';
  view.setAttribute('data-state', 'refused');
  const note = doc.createElement('p');
  note.className = 'muted';
  note.textContent = PDF_REFUSED_WORDS;
  view.appendChild(note);
  return view;
}

function copyOf(bytes) {
  if (bytes instanceof Uint8Array) return bytes.slice();
  if (bytes instanceof ArrayBuffer) return new Uint8Array(bytes.slice(0));
  return null;
}

async function renderPage(pdf, number, doc, factory, scale) {
  const page = await pdf.getPage(number);
  try {
    const viewport = page.getViewport({ scale });
    const pair = factory.create(Math.ceil(viewport.width), Math.ceil(viewport.height));
    pair.canvas.className = 'pdf-page';
    pair.canvas.setAttribute('data-page', String(number));
    await page.render({
      canvasContext: pair.context, viewport, intent: 'display', annotationMode: ANNOTATIONS_OFF,
    }).promise;
    return pair.canvas;
  } finally {
    page.cleanup();
  }
}

export async function pdfView(bytes, { doc = globalThis.document, loadPdfjs = loadVendoredPdfjs, scale = PDF_SCALE } = {}) {
  const data = copyOf(bytes);
  if (!data || data.length === 0 || data.length > PDF_MAX_BYTES) return refusal(doc);
  let task = null;
  try {
    const pdfjs = await loadPdfjs();
    const factory = canvasFactoryFor(doc);
    task = pdfjs.getDocument({
      ...PDF_DOCUMENT_OPTIONS, data, canvasFactory: factory, ownerDocument: doc,
    });
    const pdf = await task.promise;
    if (pdf.numPages < 1 || pdf.numPages > PDF_MAX_PAGES) return refusal(doc);
    const view = doc.createElement('div');
    view.className = 'pdf-view';
    view.setAttribute('data-state', 'shown');
    view.setAttribute('data-pages', String(pdf.numPages));
    for (let number = 1; number <= pdf.numPages; number++) view.appendChild(await renderPage(pdf, number, doc, factory, scale));
    return view;
  } catch {
    return refusal(doc);
  } finally {
    await task?.destroy().catch(() => {});
  }
}
