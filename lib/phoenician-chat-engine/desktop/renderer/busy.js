const busyKeys = new Set();
const drawnBusy = new Map();

export function isBusy(key) {
  return key !== undefined && busyKeys.has(key);
}

function markBusy(button, label) {
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.classList.add('btn--busy');
  if (label) button.textContent = label;
}

export function showBusy(button, key, { label } = {}) {
  if (button && isBusy(key)) {
    markBusy(button, label);
    drawnBusy.get(key)?.add(button);
  }
  return button;
}

function release(button, label, text) {
  button.disabled = false;
  button.removeAttribute('aria-busy');
  button.classList.remove('btn--busy');
  if (label) button.textContent = text;
}

export async function whileBusy(button, fn, { label, key } = {}) {
  if (button?.disabled || isBusy(key)) return undefined;
  const text = button?.textContent;
  if (key !== undefined) {
    busyKeys.add(key);
    drawnBusy.set(key, new Set());
  }
  if (button) markBusy(button, label);
  try {
    return await fn();
  } finally {
    if (key !== undefined) {
      busyKeys.delete(key);
      for (const drawn of drawnBusy.get(key) ?? []) release(drawn, label, text);
      drawnBusy.delete(key);
    }
    if (button) release(button, label, text);
  }
}
