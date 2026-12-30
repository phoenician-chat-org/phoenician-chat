import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { contentTypeOf, createAssetResolver } from '../../lib/phoenician-chat-engine/desktop/assets.js';
import { BRAND_MODULE_PATH, brandModuleOf } from '../../lib/phoenician-chat-engine/desktop/rendererBrand.js';
import { CONTENT_SECURITY_POLICY } from '../../lib/phoenician-chat-engine/desktop/windowSession.js';
import {
  INVOKE_BINDING, EVENT_HOOK, bridgeInitScript, decodeBytes, encodeBytes,
} from './bridge.mjs';

export const PAGE_ORIGIN = 'https://phoenician.invalid';
export const PRELOAD_PATH = fileURLToPath(new URL('../../lib/phoenician-chat-engine/desktop/preload.cjs', import.meta.url));

export const VIEWPORTS = Object.freeze({
  phone: Object.freeze({
    viewport: { width: 360, height: 800 }, isMobile: true, hasTouch: true,
  }),
  desktop: Object.freeze({
    viewport: { width: 1280, height: 800 }, isMobile: false, hasTouch: false,
  }),
});

export async function openRenderer(browser, fixture, { viewport, deviceScaleFactor }) {
  const { brand, drivers, host } = fixture;
  const resolveAsset = createAssetResolver({ ...brand, origin: PAGE_ORIGIN });
  const brandModule = brandModuleOf(brand, drivers);
  const preloadSource = await fs.readFile(PRELOAD_PATH, 'utf8');
  const context = await browser.newContext({
    ...VIEWPORTS[viewport], deviceScaleFactor, colorScheme: 'dark', reducedMotion: 'reduce', serviceWorkers: 'block',
  });
  await context.route('**/*', async (route) => {
    const url = route.request().url();
    const headers = { 'Content-Security-Policy': CONTENT_SECURITY_POLICY };
    if (url === `${PAGE_ORIGIN}${BRAND_MODULE_PATH}`) {
      return route.fulfill({ status: 200, headers: { ...headers, 'Content-Type': contentTypeOf('x.js') }, body: brandModule });
    }
    const file = resolveAsset(url);
    if (!file) return route.fulfill({ status: 404, body: 'Not found' });
    return route.fulfill({ status: 200, headers: { ...headers, 'Content-Type': contentTypeOf(file) }, body: await fs.readFile(file) });
  });
  await context.exposeBinding(INVOKE_BINDING, async (_source, channel, arg) => {
    const handler = host.handlers[channel];
    if (!handler) return { ok: false, error: 'unknown channel' };
    return encodeBytes(await handler(decodeBytes(arg)));
  });
  await context.addInitScript(bridgeInitScript(brand.bridgeName, preloadSource));
  const page = await context.newPage();
  const stop = fixture.onEvent((event) => {
    page.evaluate(([hook, payload]) => window[hook]?.(payload), [EVENT_HOOK, encodeBytes(event)]).catch(() => {});
  });
  const errors = [];
  page.on('pageerror', (err) => errors.push(err));
  await page.goto(`${PAGE_ORIGIN}/index.html`);
  return {
    page,
    errors,
    async close() {
      stop();
      await context.close();
    },
  };
}

export const outputName = (dir, set, name) => path.join(dir, set, `${name}.png`);
