export const IDLE_LOCK_USAGE = '--idle-lock takes minutes (0 = never).';

export function parseIdleLockMinutes(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!/^\d+(\.\d+)?$/.test(text)) throw new Error(IDLE_LOCK_USAGE);
  return Number(text);
}
