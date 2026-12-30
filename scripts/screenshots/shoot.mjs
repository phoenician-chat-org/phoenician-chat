// Usage: npm run screenshots -- --out <dir> [--set store|site|both]
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { HANNO, buildFixture } from './fixture.mjs';
import { loadCreateScreenHtml } from './createscreen.mjs';
import { openRenderer, outputName, VIEWPORTS } from './page.mjs';
import { dropAlpha } from './png.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

export const SETS = Object.freeze({
  store: Object.freeze({ phoneScale: 3 }),
  site: Object.freeze({ phoneScale: 1.5 }),
});

const SETTLE_MS = 600;
const INVITATION_RE = /\b[a-z]+-invite:[0-9a-f]{32}\b/;

const pause = (page, ms = SETTLE_MS) => page.waitForTimeout(ms);

async function imagesLoaded(page) {
  await page.waitForFunction(() => [...document.images].every((img) => img.complete && img.naturalWidth > 0));
}

async function invitationLink(page) {
  const text = await page.locator('.modal').evaluate((modal) => [modal.innerText, ...[...modal.querySelectorAll('input, textarea')].map((f) => f.value)].join('\n'));
  const link = INVITATION_RE.exec(text)?.[0];
  if (!link) throw new Error('the invitation shows no link');
  return link;
}

async function openHeadMenuItem(page, action) {
  await page.locator('[data-action="chat-menu"]').click();
  await page.locator(`[data-action="${action}"]`).click();
}

export const STEPS = Object.freeze([
  { name: 'phone-1-create-profile', drawn: true },
  { name: 'phone-2-contacts', run: async () => {} },
  {
    name: 'phone-3-add-contact',
    run: async (page, story) => {
      await page.locator('[data-action="add-contact"]', { hasText: 'SimpleX' }).click();
      await pause(page);
      await page.locator('[data-action="invite"]').click();
      await page.locator('[data-action="name"]').fill(HANNO.name);
      await page.locator('[data-action="submit"]').click();
      await page.locator('.modal canvas, .modal svg, .modal img').first().waitFor();
      story.link = await invitationLink(page);
      await pause(page);
    },
    after: async (page) => {
      await page.locator('.modal [data-action="confirm"]').click();
      await pause(page);
    },
  },
  {
    name: 'phone-4-key-exchange',
    run: async (page, story, fixture) => {
      await fixture.hannoUsesLink(story.link);
      const contact = page.locator('[data-action="open-contact"]', { hasText: HANNO.name });
      if (await contact.isVisible()) await contact.click();
      await page.locator('.alert.banner', { hasText: 'exchanging keys' }).waitFor();
      await pause(page);
    },
  },
  {
    name: 'phone-5-safety-number',
    run: async (page, story, fixture) => {
      await fixture.finishKeyExchange();
      await page.locator('.alert.banner', { hasText: 'exchanging keys' }).waitFor({ state: 'detached' });
      await openHeadMenuItem(page, 'safety-number');
      await page.locator('.modal .safety-digits:not([data-note])').waitFor();
      await pause(page);
    },
    after: async (page) => {
      await page.locator('.modal [data-action="verify"]').click();
      await page.locator('.modal').waitFor({ state: 'detached' });
      await pause(page);
    },
  },
  {
    name: 'phone-6-chat',
    run: async (page, story, fixture) => {
      await fixture.exchangeMessages({
        sendOwn: async (text) => {
          await page.locator('[data-action="message"]').fill(text);
          await page.locator('[data-action="send"]').click();
          await page.locator('.messages', { hasText: text }).waitFor();
        },
      });
      await page.locator('[data-action="load-image"]').click();
      await page.locator('.conversation img').first().waitFor();
      await imagesLoaded(page);
      await pause(page);
    },
  },
  {
    name: 'phone-7-offer-direct',
    run: async (page) => {
      await openHeadMenuItem(page, 'offer-direct');
      await page.locator('.modal').waitFor();
      await pause(page);
    },
  },
]);

async function phoneLayoutHolds(page) {
  return page.evaluate(() => matchMedia('(pointer: coarse)').matches && matchMedia('(max-width: 700px)').matches);
}

async function shootDrawn(browser, html, deviceScaleFactor) {
  const context = await browser.newContext({ ...VIEWPORTS.phone, deviceScaleFactor, colorScheme: 'dark', reducedMotion: 'reduce' });
  try {
    const page = await context.newPage();
    await page.setContent(html);
    await pause(page);
    return await page.screenshot({ type: 'png' });
  } finally {
    await context.close();
  }
}

async function shootSet(browser, out, setName) {
  const set = SETS[setName];
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'phoenician-shot-own-'));
  const fixture = await buildFixture({ dataDir });
  const written = [];
  const save = async (name, png) => {
    const file = outputName(out, setName, name);
    await fs.writeFile(file, dropAlpha(png));
    written.push(file);
  };
  try {
    const createHtml = await loadCreateScreenHtml(fixture.createScreen);
    const story = {};
    const shown = await openRenderer(browser, fixture, { viewport: 'phone', deviceScaleFactor: set.phoneScale });
    try {
      await pause(shown.page);
      if (!(await phoneLayoutHolds(shown.page))) throw new Error('the page did not take the phone layout (pointer: coarse, max-width: 700px)');
      for (const step of STEPS) {
        if (step.drawn) {
          await save(step.name, await shootDrawn(browser, createHtml, set.phoneScale));
          continue;
        }
        await step.run(shown.page, story, fixture);
        if (shown.errors.length > 0) throw new Error(`${step.name}: ${shown.errors[0]}`);
        await save(step.name, await shown.page.screenshot({ type: 'png' }));
        await step.after?.(shown.page, story, fixture);
      }
    } finally {
      await shown.close();
    }
  } finally {
    await fixture.close();
    await fs.rm(dataDir, { recursive: true, force: true });
  }
  return written;
}

export function renderedFrom(root = ROOT) {
  const engine = path.join(root, 'lib/phoenician-chat-engine');
  const { version } = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
  if (!existsSync(path.join(engine, '.git'))) return { version };
  return { version, engineCommit: execFileSync('git', ['-C', engine, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() };
}

export async function shoot({ out, sets = ['store', 'site'], chromium }) {
  const browser = await chromium.launch();
  const written = [];
  try {
    for (const setName of sets) {
      await fs.mkdir(path.join(out, setName), { recursive: true });
      written.push(...await shootSet(browser, out, setName));
    }
  } finally {
    await browser.close();
  }
  await fs.writeFile(path.join(out, 'rendered.json'), `${JSON.stringify(renderedFrom(), null, 2)}\n`);
  return written;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { out: { type: 'string' }, set: { type: 'string', default: 'both' } } });
  if (!values.out || !['store', 'site', 'both'].includes(values.set)) {
    console.error('Usage: npm run screenshots -- --out <dir> [--set store|site|both]');
    process.exit(2);
  }
  const { chromium } = await import('playwright');
  const sets = values.set === 'both' ? ['store', 'site'] : [values.set];
  const written = await shoot({ out: path.resolve(values.out), sets, chromium });
  for (const file of written) console.log(file);
}
