// Working-time arithmetic in South African Standard Time (UTC+2, no daylight saving).
// A working day is a configured weekday that is not a listed public holiday,
// between the configured opening and closing minute.

export const SAST_OFFSET_MS = 2 * 3600 * 1000;
const DAY_MS = 24 * 3600 * 1000;

/** UTC epoch ms of 00:00 SAST on the day containing `ms`. */
export function sastMidnight(ms) {
  const local = ms + SAST_OFFSET_MS;
  return local - (((local % DAY_MS) + DAY_MS) % DAY_MS) - SAST_OFFSET_MS;
}

/** 'YYYY-MM-DD' in SAST for `ms`. */
export function sastDate(ms) {
  return new Date(ms + SAST_OFFSET_MS).toISOString().slice(0, 10);
}

/** UTC epoch ms of 00:00 SAST on a 'YYYY-MM-DD' date. */
export function sastDayStart(isoDate) {
  return Date.parse(`${isoDate}T00:00:00Z`) - SAST_OFFSET_MS;
}

/**
 * Working milliseconds between two instants.
 * cal = { open: minute of day, close: minute of day, days: Set of 0-6 (0 = Sunday), holidays: Set of 'YYYY-MM-DD' }
 */
export function workingMs(startMs, endMs, cal) {
  if (!(endMs > startMs)) return 0;
  let total = 0;
  for (let day = sastMidnight(startMs); day < endMs; day += DAY_MS) {
    const local = new Date(day + SAST_OFFSET_MS);
    if (!cal.days.has(local.getUTCDay())) continue;
    if (cal.holidays.has(local.toISOString().slice(0, 10))) continue;
    const from = Math.max(day + cal.open * 60000, startMs);
    const to = Math.min(day + cal.close * 60000, endMs);
    if (to > from) total += to - from;
  }
  return total;
}
