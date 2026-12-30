export const MAX_SCAN_LENGTH = 2600;

const PRINTABLE_ASCII = /^[\x21-\x7e]+$/;

export function codeText(text) {
  if (typeof text !== 'string' || text.length > MAX_SCAN_LENGTH || !PRINTABLE_ASCII.test(text)) return null;
  return text;
}

export function applyScan(event, input) {
  const text = codeText(event?.text);
  if (text === null || !input) return false;
  input.value = text;
  input.focus();
  return true;
}
