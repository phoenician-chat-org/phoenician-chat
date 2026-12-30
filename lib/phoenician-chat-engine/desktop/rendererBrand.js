import fs from 'node:fs';
import path from 'node:path';
import { brandMarkTree, networkViews } from './networkMarks.js';
import { largestImageMaxBytes } from '../src/engine/media.js';

export const BRAND_MODULE_PATH = '/brand.js';

export const DEFAULT_WORDS = Object.freeze({
  connected: 'Connected',
  ownId: 'ID',
  idPlaceholder: 'Their ID',
  requests: 'Contact requests',
});

const MAX_WORD_CHARS = 80;
const MAX_NOTICE_CHARS = 4096;
const MAX_LICENSE_CHARS = 200_000;
const ABOUT_ADDRESS_RE = /^https:\/\/[\x21-\x7e]{1,200}$/;
const REPORT_ADDRESS_RE = /^[a-z0-9.-]{1,64}@[a-z0-9.-]{1,100}$/;

const ABOUT_LINKS = Object.freeze({
  license: (value) => value === true,
  address: (value) => ABOUT_ADDRESS_RE.test(value),
  report: (value) => REPORT_ADDRESS_RE.test(value),
});

function words(given) {
  const chosen = { ...DEFAULT_WORDS };
  for (const name of Object.keys(DEFAULT_WORDS)) {
    const value = given?.[name];
    if (value === undefined) continue;
    if (typeof value !== 'string' || value.length < 1 || value.length > MAX_WORD_CHARS) throw new TypeError(`brand.words.${name} is a short string`);
    chosen[name] = value;
  }
  return chosen;
}

function noticeLines(brand) {
  const notice = brand.legalNotice ?? brand.productName ?? 'Phoenician';
  if (typeof notice !== 'string' || notice.length > MAX_NOTICE_CHARS) throw new TypeError('brand.legalNotice is a string');
  return notice.split('\n').filter((line) => line.length > 0);
}

function aboutPart(part) {
  if (typeof part === 'string') return { text: part };
  const { text, ...link } = part ?? {};
  const [kind, ...others] = Object.keys(link);
  const linked = others.length === 0 && Object.hasOwn(ABOUT_LINKS, kind ?? '') && ABOUT_LINKS[kind](link[kind]);
  if (typeof text !== 'string' || text === '' || !linked) {
    throw new TypeError('a brand.about part is a string, { text, license: true }, { text, address } or { text, report }');
  }
  return { text, [kind]: link[kind] };
}

function aboutLines(brand) {
  if (brand.about === undefined) return noticeLines(brand).map((line) => [{ text: line }]);
  if (!Array.isArray(brand.about) || brand.about.length === 0) throw new TypeError('brand.about is a list of lines');
  return brand.about.map((line) => [].concat(line).map(aboutPart));
}

export function readBrandLicense(brand) {
  if (brand.licenseFile === undefined) return null;
  return fs.readFileSync(path.join(brand.root, brand.licenseFile), 'utf8');
}

function licenseText(license) {
  if (license === null) return null;
  if (typeof license !== 'string' || license === '' || license.length > MAX_LICENSE_CHARS) throw new TypeError('the license is a text');
  return license;
}

export function rendererBrand(brand, { imageMaxBytes = null, license = null } = {}) {
  for (const name of ['productName', 'glyphs']) {
    if (brand[name] !== undefined && typeof brand[name] !== 'string') throw new TypeError(`brand.${name} is a string`);
  }
  return {
    bridgeName: brand.bridgeName,
    productName: brand.productName ?? 'Phoenician',
    glyphs: brand.glyphs ?? '',
    wordmark: brand.wordmark === undefined ? null : brandMarkTree('wordmark', brand.wordmark),
    carrier: brand.carrier,
    legalNotice: noticeLines(brand),
    about: aboutLines(brand),
    license: licenseText(license),
    words: words(brand.words),
    networks: networkViews(brand),
    imageMaxBytes: Number.isSafeInteger(imageMaxBytes) && imageMaxBytes > 0 ? imageMaxBytes : null,
  };
}

export function brandModuleOf(brand, drivers) {
  return brandModuleSource(rendererBrand(brand, { imageMaxBytes: largestImageMaxBytes(drivers), license: readBrandLicense(brand) }));
}

export function brandModuleSource(view) {
  return `export default Object.freeze(JSON.parse(${JSON.stringify(JSON.stringify(view))}));\n`;
}
