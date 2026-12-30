const SVG_NS = 'http://www.w3.org/2000/svg';
export const QUIET_ZONE = 4;
const MAX_VERSION = 10;
const LEVEL_M_FORMAT_BITS = 0;
const FORMAT_MASK = 0x5412;
const FORMAT_GENERATOR = 0x537;
const VERSION_GENERATOR = 0x1f25;
const GF_REDUCTION = 0x11d;
const PAD_BYTES = [0xec, 0x11];

const LEVEL_M_BLOCKS = [
  null,
  { ec: 10, groups: [[1, 16]] },
  { ec: 16, groups: [[1, 28]] },
  { ec: 26, groups: [[1, 44]] },
  { ec: 18, groups: [[2, 32]] },
  { ec: 24, groups: [[2, 43]] },
  { ec: 16, groups: [[4, 27]] },
  { ec: 18, groups: [[4, 31]] },
  { ec: 22, groups: [[2, 38], [2, 39]] },
  { ec: 22, groups: [[3, 36], [2, 37]] },
  { ec: 26, groups: [[4, 43], [1, 44]] },
];

const ALIGNMENT_CENTRES = [
  null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50],
];

const MASKS = [
  (x, y) => (x + y) % 2 === 0,
  (x, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

const dataCodewords = (version) => LEVEL_M_BLOCKS[version].groups.reduce((sum, [count, size]) => sum + count * size, 0);
const countBits = (version) => (version < 10 ? 8 : 16);

function pickVersion(byteLength) {
  for (let version = 1; version <= MAX_VERSION; version++) {
    if (4 + countBits(version) + 8 * byteLength <= dataCodewords(version) * 8) return version;
  }
  return null;
}

function encodeData(bytes, version) {
  const bits = [];
  const push = (value, length) => { for (let i = length - 1; i >= 0; i--) bits.push((value >>> i) & 1); };
  push(0b0100, 4);
  push(bytes.length, countBits(version));
  for (const byte of bytes) push(byte, 8);
  const capacity = dataCodewords(version) * 8;
  push(0, Math.min(4, capacity - bits.length));
  push(0, (8 - (bits.length % 8)) % 8);
  const codewords = [];
  for (let i = 0; i < bits.length; i += 8) codewords.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0));
  for (let i = 0; codewords.length < capacity / 8; i++) codewords.push(PAD_BYTES[i % 2]);
  return codewords;
}

function gfMultiply(a, b) {
  let product = 0;
  for (let i = 7; i >= 0; i--) {
    product = (product << 1) ^ ((product >>> 7) * GF_REDUCTION);
    product ^= ((b >>> i) & 1) * a;
  }
  return product;
}

function rsDivisor(degree) {
  const divisor = new Array(degree).fill(0);
  divisor[degree - 1] = 1;
  let root = 1;
  for (let i = 0; i < degree; i++) {
    for (let j = 0; j < degree; j++) {
      divisor[j] = gfMultiply(divisor[j], root);
      if (j + 1 < degree) divisor[j] ^= divisor[j + 1];
    }
    root = gfMultiply(root, 0x02);
  }
  return divisor;
}

function rsRemainder(data, divisor) {
  const remainder = new Array(divisor.length).fill(0);
  for (const byte of data) {
    const factor = byte ^ remainder.shift();
    remainder.push(0);
    divisor.forEach((coefficient, i) => { remainder[i] ^= gfMultiply(coefficient, factor); });
  }
  return remainder;
}

function interleave(codewords, version) {
  const { ec, groups } = LEVEL_M_BLOCKS[version];
  const divisor = rsDivisor(ec);
  const blocks = [];
  let offset = 0;
  for (const [count, size] of groups) {
    for (let i = 0; i < count; i++) {
      const data = codewords.slice(offset, offset + size);
      offset += size;
      blocks.push({ data, ec: rsRemainder(data, divisor) });
    }
  }
  const out = [];
  const longest = Math.max(...blocks.map((block) => block.data.length));
  for (let i = 0; i < longest; i++) for (const block of blocks) if (i < block.data.length) out.push(block.data[i]);
  for (let i = 0; i < ec; i++) for (const block of blocks) out.push(block.ec[i]);
  return out;
}

function bchRemainder(value, dataBits, generator, generatorDegree) {
  let remainder = value << generatorDegree;
  for (let bit = dataBits + generatorDegree - 1; bit >= generatorDegree; bit--) {
    if ((remainder >>> bit) & 1) remainder ^= generator << (bit - generatorDegree);
  }
  return remainder;
}

function createGrid(size) {
  return {
    size,
    dark: Array.from({ length: size }, () => new Array(size).fill(false)),
    reserved: Array.from({ length: size }, () => new Array(size).fill(false)),
  };
}

function setFunction(grid, x, y, dark) {
  grid.dark[y][x] = dark;
  grid.reserved[y][x] = true;
}

function drawFinder(grid, cx, cy) {
  for (let dy = -4; dy <= 4; dy++) {
    for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx;
      const y = cy + dy;
      if (x < 0 || y < 0 || x >= grid.size || y >= grid.size) continue;
      const ring = Math.max(Math.abs(dx), Math.abs(dy));
      setFunction(grid, x, y, ring !== 2 && ring !== 4);
    }
  }
}

function drawAlignment(grid, cx, cy) {
  for (let dy = -2; dy <= 2; dy++) {
    for (let dx = -2; dx <= 2; dx++) setFunction(grid, cx + dx, cy + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1);
  }
}

function drawFormat(grid, mask) {
  const data = (LEVEL_M_FORMAT_BITS << 3) | mask;
  const bits = ((data << 10) | bchRemainder(data, 5, FORMAT_GENERATOR, 10)) ^ FORMAT_MASK;
  const bit = (i) => ((bits >>> i) & 1) === 1;
  const last = grid.size - 1;
  for (let i = 0; i <= 5; i++) setFunction(grid, 8, i, bit(i));
  setFunction(grid, 8, 7, bit(6));
  setFunction(grid, 8, 8, bit(7));
  setFunction(grid, 7, 8, bit(8));
  for (let i = 9; i < 15; i++) setFunction(grid, 14 - i, 8, bit(i));
  for (let i = 0; i < 8; i++) setFunction(grid, last - i, 8, bit(i));
  for (let i = 8; i < 15; i++) setFunction(grid, 8, grid.size - 15 + i, bit(i));
  setFunction(grid, 8, grid.size - 8, true);
}

function drawVersion(grid, version) {
  if (version < 7) return;
  const bits = (version << 12) | bchRemainder(version, 6, VERSION_GENERATOR, 12);
  for (let i = 0; i < 18; i++) {
    const dark = ((bits >>> i) & 1) === 1;
    const a = grid.size - 11 + (i % 3);
    const b = Math.floor(i / 3);
    setFunction(grid, a, b, dark);
    setFunction(grid, b, a, dark);
  }
}

function drawFunctionPatterns(grid, version) {
  const size = grid.size;
  for (let i = 0; i < size; i++) {
    setFunction(grid, 6, i, i % 2 === 0);
    setFunction(grid, i, 6, i % 2 === 0);
  }
  drawFinder(grid, 3, 3);
  drawFinder(grid, size - 4, 3);
  drawFinder(grid, 3, size - 4);
  const centres = ALIGNMENT_CENTRES[version];
  const lastCentre = centres.length - 1;
  centres.forEach((cx, i) => centres.forEach((cy, j) => {
    const onFinder = (i === 0 && j === 0) || (i === 0 && j === lastCentre) || (i === lastCentre && j === 0);
    if (!onFinder) drawAlignment(grid, cx, cy);
  }));
  drawFormat(grid, 0);
  drawVersion(grid, version);
}

function placeCodewords(grid, codewords) {
  const size = grid.size;
  let bitIndex = 0;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    const upward = ((right + 1) & 2) === 0;
    for (let step = 0; step < size; step++) {
      const y = upward ? size - 1 - step : step;
      for (let j = 0; j < 2; j++) {
        const x = right - j;
        if (grid.reserved[y][x]) continue;
        if (bitIndex < codewords.length * 8) grid.dark[y][x] = ((codewords[bitIndex >>> 3] >>> (7 - (bitIndex & 7))) & 1) === 1;
        bitIndex++;
      }
    }
  }
}

function applyMask(grid, mask) {
  const inverts = MASKS[mask];
  for (let y = 0; y < grid.size; y++) {
    for (let x = 0; x < grid.size; x++) if (!grid.reserved[y][x] && inverts(x, y)) grid.dark[y][x] = !grid.dark[y][x];
  }
}

const FINDER_LIKE = [true, false, true, true, true, false, true];

function lineScore(line) {
  let score = 0;
  let run = 1;
  for (let i = 1; i <= line.length; i++) {
    if (i < line.length && line[i] === line[i - 1]) {
      run++;
      continue;
    }
    if (run >= 5) score += 3 + (run - 5);
    run = 1;
  }
  const allLight = (from, to) => {
    for (let i = from; i < to; i++) if (i >= 0 && i < line.length && line[i]) return false;
    return true;
  };
  for (let i = 0; i + 7 <= line.length; i++) {
    if (FINDER_LIKE.every((dark, k) => line[i + k] === dark) && (allLight(i - 4, i) || allLight(i + 7, i + 11))) score += 40;
  }
  return score;
}

function penalty(grid) {
  const { size, dark } = grid;
  let score = 0;
  for (let y = 0; y < size; y++) score += lineScore(dark[y]);
  for (let x = 0; x < size; x++) score += lineScore(dark.map((row) => row[x]));
  let darkCount = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      if (dark[y][x]) darkCount++;
      if (x + 1 < size && y + 1 < size) {
        const colour = dark[y][x];
        if (dark[y][x + 1] === colour && dark[y + 1][x] === colour && dark[y + 1][x + 1] === colour) score += 3;
      }
    }
  }
  const total = size * size;
  score += 10 * Math.floor(Math.abs(darkCount * 20 - total * 10) / total);
  return score;
}

function buildMasked(codewords, version, mask) {
  const grid = createGrid(version * 4 + 17);
  drawFunctionPatterns(grid, version);
  placeCodewords(grid, codewords);
  applyMask(grid, mask);
  drawFormat(grid, mask);
  return grid;
}

export function qrModules(text, { mask } = {}) {
  const bytes = new TextEncoder().encode(String(text));
  const version = pickVersion(bytes.length);
  if (version === null) return null;
  const codewords = interleave(encodeData(bytes, version), version);
  let best = null;
  for (const candidate of mask === undefined ? MASKS.keys() : [mask]) {
    const grid = buildMasked(codewords, version, candidate);
    const score = mask === undefined ? penalty(grid) : 0;
    if (!best || score < best.score) best = { grid, score };
  }
  const { size, dark } = best.grid;
  const modules = [];
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (dark[y][x]) modules.push([x, y]);
  return { size, dark: modules };
}

export function qrSvg(doc, modules) {
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.classList.add('qr');
  const span = modules.size + 2 * QUIET_ZONE;
  svg.setAttribute('viewBox', `${-QUIET_ZONE} ${-QUIET_ZONE} ${span} ${span}`);
  const rows = new Map();
  for (const [x, y] of modules.dark) {
    if (!rows.has(y)) rows.set(y, []);
    rows.get(y).push(x);
  }
  for (const [y, xs] of rows) {
    xs.sort((a, b) => a - b);
    for (let start = 0; start < xs.length;) {
      let end = start;
      while (end + 1 < xs.length && xs[end + 1] === xs[end] + 1) end++;
      const rect = doc.createElementNS(SVG_NS, 'rect');
      rect.setAttribute('x', String(xs[start]));
      rect.setAttribute('y', String(y));
      rect.setAttribute('width', String(end - start + 1));
      rect.setAttribute('height', '1');
      svg.append(rect);
      start = end + 1;
    }
  }
  return svg;
}

export function qrPixels(modules, { scale = 8 } = {}) {
  const width = (modules.size + 2 * QUIET_ZONE) * scale;
  const height = width;
  const rgba = new Uint8ClampedArray(width * height * 4).fill(255);
  for (const [x, y] of modules.dark) {
    const left = (x + QUIET_ZONE) * scale;
    const top = (y + QUIET_ZONE) * scale;
    for (let row = top; row < top + scale; row++) {
      for (let column = left; column < left + scale; column++) {
        const at = (row * width + column) * 4;
        rgba[at] = 0;
        rgba[at + 1] = 0;
        rgba[at + 2] = 0;
      }
    }
  }
  return { width, height, rgba };
}
