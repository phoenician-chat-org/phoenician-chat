import { BACKGROUND, GLYPHS, GOLD, MONOCHROME, TILE, androidColor, vectorOf } from './icons.mjs';

const CREAM = '#F3E7CF';
const EDGE = 0.8;
const GAP = 0.7;
const FIGURE_SCALE = 0.9;
const FIGURE_PIVOT = [54, 50];
const FIGURE_SHIFT_Y = 5.9;
const CHEST_PE = { height: 6.5, cx: 54, cy: 43.5 };
const RIM = { cx: 54, cy: 54, rx: 29.03, ry: 33.39, w: 2.2 };
const LAUNCHER_SCALE = 0.9;

const FIGURE_FILLS = [
  'M54 22 m-1.8 0 a1.8 1.8 0 1 0 3.6 0 a1.8 1.8 0 1 0 -3.6 0 Z',
  'M49.6 21.6 Q54 26.6 58.4 21.6 Q54 24.9 49.6 21.6 Z',
  'M36.6 30 m-1.8 0 a1.8 1.8 0 1 0 3.6 0 a1.8 1.8 0 1 0 -3.6 0 Z',
  'M71.4 30 m-1.8 0 a1.8 1.8 0 1 0 3.6 0 a1.8 1.8 0 1 0 -3.6 0 Z',
  'M54 30.5 m-3 0 a3 3.6 0 1 0 6 0 a3 3.6 0 1 0 -6 0 Z',
  'M52.6 33.5 H55.4 V37.5 H52.6 Z',
  'M51.5 37 Q54 36.2 56.5 37 Q58.2 37.6 57.9 40 L57.2 57 L58.6 73.6 L56.2 73.6 L55.6 60.5 Q54 56.5 52.4 60.5 L51.8 73.6 L49.4 73.6 L50.8 57 L50.1 40 Q49.8 37.6 51.5 37 Z',
  'M52 41 Q44 40.5 38 44 Q33 47 30.5 52.5 Q38 50 46 49 Q50 48.6 52 48 Z',
  'M56 41 Q64 40.5 70 44 Q75 47 77.5 52.5 Q70 50 62 49 Q58 48.6 56 48 Z',
  'M52.5 47 Q46 50 42.5 57 Q39.5 63 39 72.5 Q43.5 64.5 48.5 60.5 Q51.5 58.5 52.5 56 Z',
  'M55.5 47 Q62 50 65.5 57 Q68.5 63 69 72.5 Q64.5 64.5 59.5 60.5 Q56.5 58.5 55.5 56 Z',
  'M49.4 73.6 H51.8 Q52 75.6 51.8 75.6 H47.2 Q47 74 49.4 73.6 Z',
  'M56.2 73.6 H58.6 Q61 74 60.8 75.6 H56.2 Q56 75.6 56.2 73.6 Z',
];
const FIGURE_LINES = [
  ['M36.6 31 V45 M71.4 31 V45', 1.6],
  ['M52 40 Q46 37.5 42.5 37 Q39 34.5 36.6 33.5 M56 40 Q62 37.5 65.5 37 Q69 35.5 71.4 33.5', 1.9],
];
const FEATHER_CUTS = 'M44.5 43.3 L38.5 47 M44 46 L35 49.8 M63.5 43.3 L69.5 47 M64 46 L73 49.8 M48.5 53 L43.5 62.5 M48.5 57 L42 67.5 M59.5 53 L64.5 62.5 M59.5 57 L66 67.5';

const FULL_COLOURS = { edge: GOLD, gap: BACKGROUND, body: CREAM, detail: GOLD };
const MONOCHROME_COLOURS = { edge: null, gap: null, body: MONOCHROME, detail: null };

export const SCARAB_OUTER_RADIUS = Math.max(RIM.rx, RIM.ry) + RIM.w / 2 + EDGE + GAP;
export const SCARAB_LAUNCHER_RADIUS = SCARAB_OUTER_RADIUS * LAUNCHER_SCALE;

function formatNumber(n) {
  return String(Math.round(n * 1000) / 1000);
}

function ellipsePath({ cx, cy, rx, ry }) {
  return `M${cx - rx} ${cy}a${rx} ${ry} 0 1 0 ${2 * rx} 0a${rx} ${ry} 0 1 0 ${-2 * rx} 0Z`;
}

function inlay(fills, lines, colours, scale) {
  const layers = [
    [colours.edge, 2 * (EDGE + GAP) / scale],
    [colours.gap, 2 * GAP / scale],
    [colours.body, 0],
  ].filter(([colour]) => colour);
  return layers.flatMap(([colour, extra]) => [
    ...fills.map((d) => ({ d, fill: colour, stroke: colour, width: 1 + extra })),
    ...lines.map(([d, width]) => ({ d, stroke: colour, width: width + extra })),
  ]);
}

function rim(colours) {
  const d = ellipsePath(RIM);
  return [
    [colours.edge, RIM.w + 2 * (EDGE + GAP)],
    [colours.gap, RIM.w + 2 * GAP],
    [colours.body, RIM.w],
  ].filter(([colour]) => colour).map(([colour, width]) => ({ d, stroke: colour, width }));
}

function chestPe(colour) {
  const { width, height, d } = GLYPHS.pe;
  const scale = CHEST_PE.height / height;
  const translate = [CHEST_PE.cx - width * scale / 2, CHEST_PE.cy - CHEST_PE.height / 2];
  return { group: { translate, scale }, children: [{ d, fill: colour, stroke: colour, width: 0.9 / scale }] };
}

function scene(colours) {
  const figure = [
    ...inlay(FIGURE_FILLS, FIGURE_LINES, colours, FIGURE_SCALE),
    ...(colours.detail ? [{ d: FEATHER_CUTS, stroke: colours.detail, width: 0.9 / FIGURE_SCALE }] : []),
  ];
  return [
    ...rim(colours),
    { group: { translate: [0, FIGURE_SHIFT_Y] }, children: [
      { group: { pivot: FIGURE_PIVOT, scale: FIGURE_SCALE }, children: figure },
      ...(colours.detail ? [chestPe(colours.detail)] : []),
    ] },
  ];
}

function svgTransform({ translate = [0, 0], pivot = [0, 0], scale = 1 }) {
  return `translate(${formatNumber(translate[0] + pivot[0])} ${formatNumber(translate[1] + pivot[1])}) scale(${scale}) translate(${-pivot[0]} ${-pivot[1]})`;
}

function svgNode(node) {
  if (node.children) return `<g transform="${svgTransform(node.group)}">\n${node.children.map(svgNode).join('')}</g>\n`;
  const stroke = node.stroke
    ? ` stroke="${node.stroke}" stroke-width="${formatNumber(node.width)}" stroke-linecap="round" stroke-linejoin="round"`
    : '';
  return `<path d="${node.d}" fill="${node.fill ?? 'none'}"${stroke}/>\n`;
}

function svgOf(tile) {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${TILE} ${TILE}" width="${TILE}" height="${TILE}">\n${tile}\n`
    + `${scene(FULL_COLOURS).map(svgNode).join('')}</svg>\n`;
}

export function scarabSvg() {
  return svgOf(`<rect width="${TILE}" height="${TILE}" fill="${BACKGROUND}"/>`);
}

export function scarabRoundSvg() {
  return svgOf(`<circle cx="${TILE / 2}" cy="${TILE / 2}" r="${TILE / 2}" fill="${BACKGROUND}"/>`);
}

function androidNode(node, indent = '') {
  const inner = `${indent}    `;
  if (node.children) {
    const { translate = [0, 0], pivot = [0, 0], scale = 1 } = node.group;
    const attrs = [
      translate[0] && `android:translateX="${formatNumber(translate[0])}"`,
      translate[1] && `android:translateY="${formatNumber(translate[1])}"`,
      pivot[0] && `android:pivotX="${pivot[0]}"`,
      pivot[1] && `android:pivotY="${pivot[1]}"`,
      scale !== 1 && `android:scaleX="${scale}" android:scaleY="${scale}"`,
    ].filter(Boolean).join(' ');
    return `<group ${attrs}>\n${node.children.map((child) => `${inner}${androidNode(child, inner)}\n`).join('')}${indent}</group>`;
  }
  const fill = node.fill ? ` android:fillColor="${androidColor(node.fill)}"` : '';
  const stroke = node.stroke
    ? ` android:strokeColor="${androidColor(node.stroke)}" android:strokeWidth="${formatNumber(node.width)}" android:strokeLineCap="round" android:strokeLineJoin="round"`
    : '';
  return `<path${fill}${stroke} android:pathData="${node.d}" />`;
}

function launcherLayer(what, colours) {
  const launcher = { group: { pivot: [TILE / 2, TILE / 2], scale: LAUNCHER_SCALE }, children: scene(colours) };
  return vectorOf(what, [androidNode(launcher, '    ')]);
}

export function scarabAndroidLayers() {
  return {
    foreground: launcherLayer('foreground, scarab logo', FULL_COLOURS),
    monochrome: launcherLayer('monochrome, scarab logo silhouette', MONOCHROME_COLOURS),
  };
}
