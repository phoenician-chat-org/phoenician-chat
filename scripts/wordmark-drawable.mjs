#!/usr/bin/env node
// Usage: node scripts/wordmark-drawable.mjs  (rewrites android/res/drawable/pin_wordmark.xml from the brand wordmark)
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { BRAND_WORDMARK_FILE } from '../src/brand.js';

export const PIN_WORDMARK_DRAWABLE = 'android/res/drawable/pin_wordmark.xml';
export const PIN_WORDMARK_HEIGHT_DP = 48;
export const PIN_WORDMARK_SIDE_INSET = 0.175;

const formatNumber = (n) => String(Number(n.toFixed(2)));

export function wordmarkDrawable(svg, source = BRAND_WORDMARK_FILE) {
  const viewBox = /viewBox="0 0 ([\d.]+) ([\d.]+)"/.exec(svg);
  if (!viewBox) throw new Error('wordmark has no 0 0 w h viewBox');
  const [width, height] = [Number(viewBox[1]), Number(viewBox[2])];
  const paths = [...svg.matchAll(/<path transform="translate\(([-\d.]+) ([-\d.]+)\)" d="([^"]+)"\s*\/>/g)];
  if (paths.length === 0) throw new Error('wordmark has no translated paths');
  const canvasWidth = width / (1 - 2 * PIN_WORDMARK_SIDE_INSET);
  const inset = formatNumber(canvasWidth * PIN_WORDMARK_SIDE_INSET);
  const groups = paths.map(([, x, y, d]) => `        <group android:translateX="${x}" android:translateY="${y}">
            <path android:fillColor="@color/accent" android:pathData="${d}" android:fillType="evenOdd" />
        </group>
`).join('');
  return `<?xml version="1.0" encoding="utf-8"?>
<!-- Generated from ${source} by scripts/wordmark-drawable.mjs. Don't edit. -->
<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="${formatNumber(canvasWidth * PIN_WORDMARK_HEIGHT_DP / height)}dp" android:height="${PIN_WORDMARK_HEIGHT_DP}dp"
    android:viewportWidth="${formatNumber(canvasWidth)}" android:viewportHeight="${height}">
    <group android:translateX="${inset}">
${groups}    </group>
</vector>
`;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL('../', import.meta.url));
  writeFileSync(`${root}${PIN_WORDMARK_DRAWABLE}`, wordmarkDrawable(readFileSync(`${root}${BRAND_WORDMARK_FILE}`, 'utf8')));
}
