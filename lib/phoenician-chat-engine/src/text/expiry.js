const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

export function expiryText(expiresAt, now) {
  if (expiresAt === null || expiresAt === undefined) return '';
  const left = expiresAt - now;
  if (!(left > 0)) return 'expired';
  if (left < HOUR_MS) return `expires in ${Math.ceil(left / MINUTE_MS)} min`;
  if (left < 2 * DAY_MS) return `expires in ${Math.floor(left / HOUR_MS)} h`;
  return `expires in ${Math.floor(left / DAY_MS)} d`;
}
