export const COARSE_POINTER = '(pointer: coarse)';

export function isTouchDevice(win) {
  if (typeof win?.matchMedia !== 'function') return false;
  try {
    return win.matchMedia(COARSE_POINTER)?.matches === true;
  } catch {
    return false;
  }
}

export function focusUnlessTouch(win, input) {
  if (!input || isTouchDevice(win)) return false;
  input.focus();
  return true;
}
