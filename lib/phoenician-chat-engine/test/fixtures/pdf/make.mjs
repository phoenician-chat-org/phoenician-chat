// Usage: node test/fixtures/pdf/make.mjs (rewrites plain.pdf and script.pdf beside it)
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

export const SCRIPT_MARKER = 'phoenicianPdfScriptRan';
export const SCRIPT_FONT_MATRIX = Object.freeze([1, 0, 0, 1, 0, `0); globalThis.${SCRIPT_MARKER} = true; (0`]);
export const PLAIN_PAGES = 2;

const EEXEC_KEY = 55665;
const CHARSTRING_KEY = 4330;
const FIXED_SEED = [0x50, 0x48, 0x4e, 0x58];

function encrypt(plain, key) {
  let r = key;
  const out = Buffer.alloc(plain.length);
  for (let i = 0; i < plain.length; i++) {
    const c = plain[i] ^ (r >> 8);
    out[i] = c;
    r = ((c + r) * 52845 + 22719) & 0xffff;
  }
  return out;
}

function charNumber(v) {
  if (v >= -107 && v <= 107) return [v + 139];
  if (v >= 108 && v <= 1131) return [((v - 108) >> 8) + 247, (v - 108) & 0xff];
  if (v >= -1131 && v <= -108) return [((-v - 108) >> 8) + 251, (-v - 108) & 0xff];
  throw new RangeError(`charstring number ${v}`);
}

const HSBW = 13;
const RMOVETO = 21;
const RLINETO = 5;
const CLOSEPATH = 9;
const ENDCHAR = 14;

function charstring(program) {
  const bytes = program.flatMap((item) => (Array.isArray(item) ? item.flatMap(charNumber) : [item]));
  return encrypt(Buffer.from([...FIXED_SEED, ...bytes]), CHARSTRING_KEY);
}

function type1Program() {
  const notdef = charstring([[0, 500], HSBW, ENDCHAR]);
  const box = charstring([
    [0, 500], HSBW, [50, 0], RMOVETO, [400, 0], RLINETO, [0, 700], RLINETO, [-400, 0], RLINETO, CLOSEPATH, ENDCHAR,
  ]);
  const clear = Buffer.from([
    '%!PS-AdobeFont-1.0: PhoenicianTest 001.000',
    '11 dict begin',
    '/FontInfo 1 dict dup begin /FullName (PhoenicianTest) readonly def end readonly def',
    '/FontName /PhoenicianTest def',
    '/Encoding 256 array 0 1 255 {1 index exch /.notdef put} for dup 65 /A put readonly def',
    '/PaintType 0 def',
    '/FontType 1 def',
    '/FontMatrix [0.001 0 0 0.001 0 0] readonly def',
    '/FontBBox {0 0 500 700} readonly def',
    'currentdict end',
    'currentfile eexec',
    '',
  ].join('\n'), 'latin1');
  const priv = Buffer.concat([
    Buffer.from([
      'dup /Private 8 dict dup begin',
      '/RD {string currentfile exch readstring pop} executeonly def',
      '/ND {noaccess def} executeonly def',
      '/NP {noaccess put} executeonly def',
      '/BlueValues [] def',
      '/MinFeature {16 16} def',
      '/lenIV 4 def',
      '/password 5839 def',
      '2 index /CharStrings 2 dict dup begin',
      `/.notdef ${notdef.length} RD `,
    ].join('\n'), 'latin1'),
    notdef,
    Buffer.from(` ND\n/A ${box.length} RD `, 'latin1'),
    box,
    Buffer.from([
      ' ND',
      'end',
      'end',
      'readonly put',
      'noaccess put',
      'dup /FontName get exch definefont pop',
      'mark currentfile closefile',
      '',
    ].join('\n'), 'latin1'),
  ]);
  const secret = encrypt(Buffer.concat([Buffer.from(FIXED_SEED), priv]), EEXEC_KEY);
  const trailer = Buffer.from(`${'0'.repeat(64)}\n`.repeat(8) + 'cleartomark\n', 'latin1');
  return { data: Buffer.concat([clear, secret, trailer]), lengths: [clear.length, secret.length, trailer.length] };
}

function pdfString(text) {
  return `(${text.replace(/[\\()]/g, (c) => `\\${c}`)})`;
}

function stream(dict, data) {
  const body = Buffer.isBuffer(data) ? data : Buffer.from(data, 'latin1');
  return Buffer.concat([Buffer.from(`<< ${dict} /Length ${body.length} >>\nstream\n`, 'latin1'), body, Buffer.from('\nendstream', 'latin1')]);
}

function pdf(objects) {
  const parts = [Buffer.from('%PDF-1.4\n%\xe2\xe3\xcf\xd3\n', 'latin1')];
  let offset = parts[0].length;
  const offsets = [];
  objects.forEach((body, i) => {
    const chunk = Buffer.concat([
      Buffer.from(`${i + 1} 0 obj\n`, 'latin1'),
      Buffer.isBuffer(body) ? body : Buffer.from(body, 'latin1'),
      Buffer.from('\nendobj\n', 'latin1'),
    ]);
    offsets.push(offset);
    parts.push(chunk);
    offset += chunk.length;
  });
  const xref = [
    'xref',
    `0 ${objects.length + 1}`,
    '0000000000 65535 f ',
    ...offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n `),
    'trailer',
    `<< /Size ${objects.length + 1} /Root 1 0 R >>`,
    'startxref',
    String(offset),
    '%%EOF',
    '',
  ].join('\n');
  parts.push(Buffer.from(xref, 'latin1'));
  return Buffer.concat(parts);
}

function plainPdf() {
  return pdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R] /Count 2 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R /Resources << >> >>',
    stream('', '0.2 0.4 0.8 rg 40 40 220 320 re f'),
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 6 0 R /Resources << >> >>',
    stream('', '0.8 0.4 0.2 rg 60 60 180 280 re f'),
  ]);
}

function scriptPdf() {
  const font = type1Program();
  const matrix = SCRIPT_FONT_MATRIX.map((v) => (typeof v === 'string' ? pdfString(v) : String(v))).join(' ');
  return pdf([
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 400] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    stream('', 'BT /F1 48 Tf 40 300 Td (AAA) Tj ET'),
    `<< /Type /Font /Subtype /Type1 /BaseFont /PhoenicianTest /FirstChar 65 /LastChar 65 /Widths [500] /FontDescriptor 6 0 R /FontMatrix [${matrix}] >>`,
    '<< /Type /FontDescriptor /FontName /PhoenicianTest /Flags 4 /FontBBox [0 0 500 700] /ItalicAngle 0 /Ascent 700 /Descent 0 /CapHeight 700 /StemV 80 /FontFile 7 0 R >>',
    stream(`/Length1 ${font.lengths[0]} /Length2 ${font.lengths[1]} /Length3 ${font.lengths[2]}`, font.data),
  ]);
}

export function pdfFixtures() {
  return { 'plain.pdf': plainPdf(), 'script.pdf': scriptPdf() };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) {
  for (const [name, bytes] of Object.entries(pdfFixtures())) fs.writeFileSync(new URL(name, import.meta.url), bytes);
}
