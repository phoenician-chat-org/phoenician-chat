// Usage: node icons/build.mjs [--chrome <path to chrome or msedge>]
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ANDROID_ADAPTIVE, ANDROID_BACKGROUND, APP_ICONS, SMALL_BOX, androidLayers, iconSvg, packIco } from './icons.mjs';
import { scarabAndroidLayers, scarabRoundSvg, scarabSvg } from './scarab.mjs';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const PNG_SIZES = [16, 32, 48, 128, 512];
const FAVICON_SIZES = [16, 32, 48];
const ANDROID_KEYS = ['t', 's'];
const SMALL_SIZE_LIMIT = 48;

function renderPngs(chrome) {
  const jobs = Object.keys(APP_ICONS).flatMap((key) => PNG_SIZES.map((size) => ({ key, size })));
  const svgs = Object.fromEntries(Object.keys(APP_ICONS).flatMap((key) => [
    [key, iconSvg(key)], [`${key}-small`, iconSvg(key, { box: SMALL_BOX })],
  ]));
  const page = `<!doctype html><meta charset="utf-8"><pre id="out"></pre><script>
const svgs = ${JSON.stringify(svgs)};
const jobs = ${JSON.stringify(jobs)};
(async () => {
  const out = {};
  for (const { key, size } of jobs) {
    const img = new Image();
    img.src = 'data:image/svg+xml;base64,' + btoa(svgs[size <= ${SMALL_SIZE_LIMIT} ? key + '-small' : key]);
    await img.decode();
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = size;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(img, 0, 0, size, size);
    out[key + '-' + size] = canvas.toDataURL('image/png').split(',')[1];
  }
  document.getElementById('out').textContent = JSON.stringify(out);
})();
</script>`;
  const dir = mkdtempSync(join(tmpdir(), 'phoenician-icons-'));
  try {
    const file = join(dir, 'render.html');
    writeFileSync(file, page);
    const dom = execFileSync(chrome, [
      '--headless=new', '--disable-gpu', '--virtual-time-budget=5000', '--dump-dom', pathToFileURL(file).href,
    ], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const json = dom.match(/<pre id="out">([^<]+)<\/pre>/);
    if (!json) throw new Error('Chrome did not render the icons');
    return Object.fromEntries(Object.entries(JSON.parse(json[1].replaceAll('&quot;', '"')))
      .map(([name, b64]) => [name, Buffer.from(b64, 'base64')]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

for (const key of Object.keys(APP_ICONS)) {
  writeFileSync(join(HERE, `${key}.svg`), iconSvg(key));
  writeFileSync(join(HERE, `${key}-small.svg`), iconSvg(key, { box: SMALL_BOX }));
}
writeFileSync(join(HERE, 'scarab.svg'), scarabSvg());
writeFileSync(join(HERE, 'scarab-round.svg'), scarabRoundSvg());
mkdirSync(join(HERE, 'android'), { recursive: true });
writeFileSync(join(HERE, 'android', 'ic_launcher.xml'), ANDROID_ADAPTIVE);
writeFileSync(join(HERE, 'android', 'ic_launcher_background.xml'), ANDROID_BACKGROUND);
for (const key of ANDROID_KEYS) {
  const layers = androidLayers(key);
  writeFileSync(join(HERE, 'android', `ic_launcher_foreground-${key}.xml`), layers.foreground);
  writeFileSync(join(HERE, 'android', `ic_launcher_monochrome-${key}.xml`), layers.monochrome);
}
const scarabLayers = scarabAndroidLayers();
writeFileSync(join(HERE, 'android', 'ic_launcher_foreground-scarab.xml'), scarabLayers.foreground);
writeFileSync(join(HERE, 'android', 'ic_launcher_monochrome-scarab.xml'), scarabLayers.monochrome);

const chromeAt = process.argv.indexOf('--chrome');
if (chromeAt !== -1) {
  const pngs = renderPngs(process.argv[chromeAt + 1]);
  mkdirSync(join(HERE, 'png'), { recursive: true });
  for (const [name, data] of Object.entries(pngs)) writeFileSync(join(HERE, 'png', `${name}.png`), data);
  writeFileSync(join(HERE, 'favicon-p.ico'), packIco(FAVICON_SIZES.map((size) => ({ size, data: pngs[`p-${size}`] }))));
}
