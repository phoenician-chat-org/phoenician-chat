import { existsSync, readFileSync } from 'node:fs';

const NAMES_FILE = new URL('./private-names.json', import.meta.url);
const ONLY_IN_A_WORKING_CHECKOUT = ['.git', 'CLAUDE.md'].map((name) => new URL(`../../${name}`, import.meta.url));

export function loadPrivateNames() {
  if (existsSync(NAMES_FILE)) return JSON.parse(readFileSync(NAMES_FILE, 'utf8'));
  if (ONLY_IN_A_WORKING_CHECKOUT.every((file) => existsSync(file))) {
    throw new Error('test/helpers/private-names.json is missing from this checkout');
  }
  return null;
}
