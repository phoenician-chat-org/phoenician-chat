export const TEXT_CLIPBOARD_CHANNEL = 'clipboard:text';
export const MAX_COPY_CHARS = 8192;

export async function handleTextClipboard(senderUrl, text, { origin, clipboard, unlocked }) {
  if (typeof senderUrl !== 'string' || !senderUrl.startsWith(`${origin}/`)) return { ok: false, error: 'forbidden' };
  if (!unlocked) return { ok: false, error: 'locked' };
  if (typeof text !== 'string' || text === '' || text.length > MAX_COPY_CHARS) return { ok: true, value: false };
  try {
    await clipboard.writeText(text);
  } catch {
    return { ok: true, value: false };
  }
  return { ok: true, value: true };
}
