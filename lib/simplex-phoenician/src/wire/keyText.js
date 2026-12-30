export const KEY_TEXT_TYPE = 'public-key';
export const MAX_KEY_TEXT_BYTES = 4096;

export function isKeyText(text) {
  if (typeof text !== 'string' || text.length > MAX_KEY_TEXT_BYTES || text[0] !== '{') return false;
  try {
    const data = JSON.parse(text);
    return !!data && typeof data === 'object' && data.type === KEY_TEXT_TYPE;
  } catch {
    return false;
  }
}
