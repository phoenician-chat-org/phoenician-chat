export function canCopy(nav) {
  return typeof nav?.clipboard?.writeText === 'function';
}

export function canShare(nav) {
  return typeof nav?.share === 'function';
}

async function copyWith(copy, text) {
  try {
    return (await copy(text))?.value === true;
  } catch {
    return false;
  }
}

export async function copyText(api, nav, text) {
  if (typeof api?.copyText === 'function') return copyWith(api.copyText, text);
  if (!canCopy(nav)) return false;
  try {
    await nav.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}

export async function copyMessageText(api, nav, text) {
  if (typeof api?.copyMessage === 'function') return copyWith(api.copyMessage, text);
  return copyText(api, nav, text);
}

export async function shareText(nav, { title, text }) {
  if (!canShare(nav)) return false;
  try {
    await nav.share({ title, text });
    return true;
  } catch {
    return false;
  }
}
