const UNSAFE = /[\u0000-\u0008\u000B-\u001F\u007F-\u009F\u061C\u180E\u200B\u200E\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\uFFF9-\uFFFB\u{E0001}]/gu;
const LINE_SEPARATORS = /[\u2028\u2029]/g;

export function safeText(text) {
  return String(text ?? '').replace(LINE_SEPARATORS, '\n').replace(UNSAFE, '\uFFFD');
}

export function safeLine(text) {
  return safeText(text).replace(/[\t\n]/g, ' ');
}
