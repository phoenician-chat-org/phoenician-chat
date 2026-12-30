import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const ENGINE_ANDROID = new URL('../../lib/phoenician-chat-engine/android/app/src/main/', import.meta.url);
export const ENGINE_STRINGS_PATH = fileURLToPath(new URL('res/values/strings.xml', ENGINE_ANDROID));
export const BRAND_STRINGS_PATH = fileURLToPath(new URL('../../android/res/values/strings.xml', import.meta.url));
export const THEME_PATH = fileURLToPath(new URL('../../lib/phoenician-chat-engine/lib/phoenician-core/css/style.css', import.meta.url));
export const CREDENTIAL_INPUT_PATH = fileURLToPath(new URL('kotlin/chat/phoenician/engine/CredentialInput.kt', ENGINE_ANDROID));
export const MARK_PATH = fileURLToPath(new URL('../../art/mark-phoenician-b2.svg', import.meta.url));

export const CREATE_STRINGS = Object.freeze([
  'create_title', 'create_hint', 'pin', 'confirm_pin', 'keyboard_letters', 'halves_hint', 'half_tor', 'half_tor_state', 'half_on', 'half_off',
  'tor_builtin_hint', 'half_tor_hint', 'tor_advanced', 'networks_heading', 'network_delivery_direct', 'network_delivery_relays',
  'networks_change_later', 'create_button', 'notify_mode', 'notify_mode_hint',
]);
export const CREATE_COLORS = Object.freeze(['bg', 'surface', 'border', 'accent', 'text', 'text-dim', 'danger', 'success']);

const unescapeAndroid = (text) => text.replace(/\\(["'\\])/g, '$1').replace(/\\n/g, '\n');

export function readResources(xml, tag) {
  const found = {};
  for (const [, name, body] of xml.matchAll(new RegExp(`<${tag} name="([a-z_]+)"[^>]*>([^<]*)</${tag}>`, 'g'))) {
    found[name] = tag === 'string' ? unescapeAndroid(body) : body;
  }
  return found;
}

export function readCredentialLengths(kotlin) {
  const constant = (name) => {
    const match = new RegExp(`const val ${name} = (\\d+)`).exec(kotlin);
    if (!match) throw new Error(`CredentialInput.kt has no ${name}`);
    return Number(match[1]);
  };
  return { pin: constant('MIN_NEW_PIN_LENGTH'), passphrase: constant('MIN_PASSPHRASE_LENGTH') };
}

export function readThemeColours(css) {
  const root = /:root\s*\{([^}]*)\}/.exec(css)?.[1] ?? '';
  return Object.fromEntries([...root.matchAll(/--([a-z-]+):\s*(#[0-9a-fA-F]{6})\s*;/g)].map(([, name, value]) => [name, value.toLowerCase()]));
}

const escapeHtml = (text) => String(text).replace(/[&<>"]/g, (c) => ({
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;',
})[c]);

const androidFormat = (template, ...args) => template.replace(/%(\d+)\$[sd]/g, (_, n) => String(args[Number(n) - 1]));

const DELIVERY_STRINGS = Object.freeze({ direct: 'network_delivery_direct', relays: 'network_delivery_relays' });

export function createScreenHtml({ strings, colors, mark, lengths, state, tor }) {
  for (const name of CREATE_STRINGS) if (typeof strings[name] !== 'string') throw new Error(`strings.xml has no ${name}`);
  for (const name of CREATE_COLORS) if (typeof colors[name] !== 'string') throw new Error(`style.css has no --${name}`);
  const c = colors;
  const s = (name) => escapeHtml(strings[name]);
  const switchRow = (label, on) => `<div class="switch-row"><span>${escapeHtml(androidFormat(strings.half_tor_state, label))}</span>`
    + `<span class="state ${on ? 'on' : 'off'}">${s(on ? 'half_on' : 'half_off')}</span><span class="switch ${on ? 'on' : 'off'}"></span></div>`;
  const small = (text) => `<div class="small">${escapeHtml(text)}</div>`;

  const halves = Array.isArray(state.halves) && state.halves.length >= 2;
  const torOn = state.half === 'tor';
  const halvesBlock = halves ? [
    small(strings.halves_hint),
    switchRow(strings.half_tor, torOn),
    small(strings[torOn && tor.active ? 'tor_builtin_hint' : 'half_tor_hint']),
    torOn && tor.available ? `<div class="button">${s('tor_advanced')}</div>` : '',
  ].join('\n  ') : '';

  const networks = Array.isArray(state.networks) && state.networks.length >= 2 ? state.networks : [];
  const networksBlock = networks.length > 0 ? [
    `<div>${s('networks_heading')}</div>`,
    ...networks.flatMap((n) => [switchRow(n.label ?? n.id, n.on === true), DELIVERY_STRINGS[n.delivery] ? small(strings[DELIVERY_STRINGS[n.delivery]]) : '']),
    small(strings.networks_change_later),
  ].join('\n  ') : '';

  const shownNetworks = new Set(networks.filter((n) => n.on === true).map((n) => n.id));
  const terms = (Array.isArray(state.networkTerms) ? state.networkTerms : [])
    .filter((t) => networks.length === 0 || shownNetworks.has(t.id))
    .map((t) => `<div>${small(t.text)}${small(`${t.link}: ${t.address}`)}</div>`)
    .join('\n  ');

  const markSvg = mark.replace(/<title>[^<]*<\/title>/, '').replace('<svg ', '<svg class="mark" aria-hidden="true" ');
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  * { box-sizing: border-box; }
  html, body { margin: 0; background: ${c.bg}; color: ${c.text}; font: 14px/1.4 Roboto, "Segoe UI", system-ui, sans-serif; }
  .column { display: flex; flex-direction: column; padding: 48px 24px 24px; }
  .column > * { margin-top: 8px; }
  .mark { display: block; height: 48px; margin: 0 auto 16px; color: ${c.accent}; }
  .title { font-size: 24px; text-align: center; }
  .hint { color: ${c['text-dim']}; text-align: center; }
  .field-row { display: flex; align-items: center; gap: 4px; }
  .field { flex: 1; padding: 10px 4px 8px; border-bottom: 2px solid ${c['text-dim']}; color: ${c['text-dim']}; font-size: 18px; }
  .field.focused { border-bottom-color: ${c.accent}; }
  .button { padding: 10px 16px; border-radius: 4px; background: ${c.surface}; border: 1px solid ${c.border}; color: ${c.text}; font-weight: 500; letter-spacing: 0.04em; text-align: center; text-transform: uppercase; }
  .switch-row { display: flex; align-items: center; padding: 10px 0; }
  .switch-row .state { font-weight: 700; padding: 0 12px 0 6px; }
  .state.on { color: ${c.success}; }
  .state.off { color: ${c.danger}; }
  .switch { width: 36px; height: 14px; border-radius: 7px; position: relative; }
  .switch.on { background: ${c.accent}80; }
  .switch.off { background: ${c['text-dim']}80; }
  .switch::after { content: ""; position: absolute; top: -3px; width: 20px; height: 20px; border-radius: 50%; }
  .switch.on::after { right: -2px; background: ${c.accent}; }
  .switch.off::after { left: -2px; background: ${c['text-dim']}; }
  .small { font-size: 12px; color: ${c['text-dim']}; }
</style></head>
<body><div class="column">
  ${markSvg}
  <div class="title">${s('create_title')}</div>
  <div class="hint">${escapeHtml(androidFormat(strings.create_hint, lengths.pin, lengths.passphrase))}</div>
  <div class="field-row"><div class="field focused">${s('pin')}</div><div class="button">${s('keyboard_letters')}</div></div>
  <div class="field">${s('confirm_pin')}</div>
  ${halvesBlock}
  ${networksBlock}
  ${terms}
  <div class="button">${s('create_button')}</div>
  ${switchRow(strings.notify_mode, false)}
  ${small(strings.notify_mode_hint)}
</div></body></html>`;
}

export async function loadCreateScreenHtml({ state, tor }) {
  const [engineStrings, brandStrings, themeCss, kotlin, mark] = await Promise.all(
    [ENGINE_STRINGS_PATH, BRAND_STRINGS_PATH, THEME_PATH, CREDENTIAL_INPUT_PATH, MARK_PATH].map((file) => fs.readFile(file, 'utf8')),
  );
  return createScreenHtml({
    strings: { ...readResources(engineStrings, 'string'), ...readResources(brandStrings, 'string') },
    colors: readThemeColours(themeCss),
    mark,
    lengths: readCredentialLengths(kotlin),
    state,
    tor,
  });
}
