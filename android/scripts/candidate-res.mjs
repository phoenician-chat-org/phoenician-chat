// Usage: node android/scripts/candidate-res.mjs <res dir> <out dir> <label>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const CANDIDATE_LABELLED = Object.freeze(['app_name', 'notification_title']);

const escapeXml = (text) => text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/'/g, "\\'").replace(/"/g, '\\"');

export function labelledStrings(xml, label) {
  let out = xml;
  for (const name of CANDIDATE_LABELLED) {
    const line = new RegExp(`(<string name="${name}">)[^<]*(</string>)`);
    if (!line.test(out)) throw new Error(`values/strings.xml has no ${name}`);
    out = out.replace(line, (_, open, close) => `${open}${escapeXml(label)}${close}`);
  }
  return out;
}

export function candidateRes(resDir, outDir, label) {
  if (typeof label !== 'string' || label.trim() === '') throw new TypeError('the candidate label is empty');
  fs.rmSync(outDir, { recursive: true, force: true });
  fs.cpSync(resDir, outDir, { recursive: true });
  const strings = path.join(outDir, 'values', 'strings.xml');
  fs.writeFileSync(strings, labelledStrings(fs.readFileSync(strings, 'utf8'), label));
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const [resDir, outDir, label] = process.argv.slice(2);
  if (!resDir || !outDir || !label) {
    console.error('usage: candidate-res.mjs <res dir> <out dir> <label>');
    process.exit(2);
  }
  candidateRes(resDir, outDir, label);
}
