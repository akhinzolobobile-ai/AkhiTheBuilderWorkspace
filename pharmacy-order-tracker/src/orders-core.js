// The single definition of order statuses, allowed moves and "delayed".
// The dashboard card and the Delayed Orders list both call delayedOrders(), so their counts always agree.
import { workingMs, sastMidnight, sastDayStart, sastDate, SAST_OFFSET_MS } from './workhours.js';

export const STATUS_LABEL = {
  to_prepare: 'To prepare',
  preparing: 'Preparing',
  ready: 'Ready for collection',
  not_collected: 'Not collected',
  collected: 'Collected',
  cancelled: 'Cancelled',
};

// Mirrors the NO-Q flow. Anything not listed here is rejected by the server.
export const TRANSITIONS = {
  to_prepare: ['preparing', 'cancelled'],
  preparing: ['ready', 'cancelled'],
  ready: ['collected', 'not_collected', 'cancelled'],
  not_collected: ['collected', 'cancelled'],
  collected: [],
  cancelled: [],
};

export const ACTIVE = ['to_prepare', 'preparing', 'ready', 'not_collected'];

// "Not collected": on the shelf (Ready for collection or Not collected) for more than 14 days since the order was
// first marked ready. These orders should be cancelled or taken off the shelf.
export const SHELF_HOLD_DAYS = 14;
export const ON_SHELF = ['ready', 'not_collected'];
export const READY_AT_SQL = "(SELECT MIN(e.at) FROM order_events e WHERE e.order_id = o.id AND e.kind = 'status' AND e.to_status = 'ready')";
export const shelfCutoff = (now) => now - SHELF_HOLD_DAYS * 86400000;

export function shelfCounts(db, pharmacyId, now) {
  const r = db.prepare(`SELECT COUNT(*) AS onShelf, SUM(CASE WHEN ${READY_AT_SQL} < ? THEN 1 ELSE 0 END) AS overdue
    FROM orders o WHERE o.pharmacy_id = ? AND o.status IN ('ready', 'not_collected')`).get(shelfCutoff(now), pharmacyId);
  return { onShelf: r.onShelf, overdue: r.overdue ?? 0 };
}
export const DELAY_CANDIDATES = ['to_prepare', 'preparing']; // received, not yet ready, not cancelled

export function loadCalendar(db, pharmacyId) {
  const s = db.prepare('SELECT target_minutes, open_minute, close_minute, work_days FROM settings WHERE pharmacy_id = ?').get(pharmacyId);
  const holidays = db.prepare('SELECT day FROM holidays WHERE pharmacy_id = ?').all(pharmacyId).map((r) => r.day);
  return {
    targetMs: s?.target_minutes ? s.target_minutes * 60000 : null,
    open: s?.open_minute ?? 420,
    close: s?.close_minute ?? 960,
    days: new Set(String(s?.work_days ?? '1,2,3,4,5').split(',').filter(Boolean).map(Number)),
    holidays: new Set(holidays),
  };
}

/** Masked identifier for lists: initials plus the last 3 characters of the file number. */
export function maskedPatient(name, fileNumber) {
  const initials = String(name).trim().split(/\s+/).filter(Boolean).slice(0, 3).map((w) => w[0].toUpperCase() + '.').join('');
  const file = fileNumber ? '…' + String(fileNumber).replace(/\s/g, '').slice(-3) : 'no file no.';
  return `${initials} · ${file}`;
}

/** Turns a date filter into [fromMs, toMs) in SAST. Throws on invalid input. */
export function resolveRange(range, from, to, now) {
  const today = sastMidnight(now);
  const DAY = 86400000;
  switch (range ?? 'today') {
    case 'today': return { fromMs: today, toMs: today + DAY };
    case '7d': return { fromMs: today - 6 * DAY, toMs: today + DAY };
    case '30d': return { fromMs: today - 29 * DAY, toMs: today + DAY };
    case 'custom': {
      const iso = /^\d{4}-\d{2}-\d{2}$/;
      if (!iso.test(from ?? '') || !iso.test(to ?? '')) throw new RangeError('Choose a start and end date.');
      const a = sastDayStart(from);
      const b = sastDayStart(to) + DAY;
      if (Number.isNaN(a) || Number.isNaN(b) || sastDate(a) !== from || sastDate(b - DAY) !== to) throw new RangeError('That date does not exist.');
      if (a >= b) throw new RangeError('The start date must be on or before the end date.');
      if (b - a > 366 * DAY) throw new RangeError('Choose a range of one year or less.');
      return { fromMs: a, toMs: b };
    }
    default: throw new RangeError('Unknown date filter.');
  }
}

/**
 * All delayed orders for one pharmacy received in [fromMs, toMs), optionally matching a reference prefix.
 * Elapsed time is working time from the server-recorded received_at to `now`.
 */
export function delayedOrders(db, pharmacyId, { fromMs, toMs, refPrefix } = {}, now = Date.now()) {
  const cal = loadCalendar(db, pharmacyId);
  if (cal.targetMs == null) return { configured: false, targetMs: null, rows: [] };
  const where = ['pharmacy_id = ?', `status IN (${DELAY_CANDIDATES.map(() => '?').join(',')})`];
  const params = [pharmacyId, ...DELAY_CANDIDATES];
  if (fromMs != null) { where.push('received_at >= ?'); params.push(fromMs); }
  if (toMs != null) { where.push('received_at < ?'); params.push(toMs); }
  if (refPrefix) { where.push('reference LIKE ?'); params.push(refPrefix + '%'); } // refPrefix is validated to [A-Z0-9]
  const candidates = db.prepare(
    `SELECT id, reference, patient_name, file_number, received_at, status, delay_reason FROM orders WHERE ${where.join(' AND ')}`
  ).all(...params);
  const rows = [];
  for (const o of candidates) {
    const elapsedMs = workingMs(o.received_at, now, cal);
    if (elapsedMs > cal.targetMs) rows.push({ ...o, elapsedMs, overMs: elapsedMs - cal.targetMs });
  }
  return { configured: true, targetMs: cal.targetMs, rows };
}

export function sortDelayed(rows, sort) {
  const by = {
    oldest: (a, b) => a.received_at - b.received_at || a.id - b.id,
    newest: (a, b) => b.received_at - a.received_at || b.id - a.id,
    overdue: (a, b) => b.overMs - a.overMs || a.id - b.id,
  }[sort];
  if (!by) throw new RangeError('Unknown sort order.');
  return rows.sort(by);
}

// Processing time groups for the dashboard chart (upper bound in whole minutes, inclusive).
export const PROCESSING_BUCKETS = [
  { label: '0–15 minutes', max: 15 },
  { label: '16–30 minutes', max: 30 },
  { label: '31–60 minutes', max: 60 },
  { label: '61–120 minutes', max: 120 },
  { label: 'Over 120 minutes', max: Infinity },
];

/**
 * Processing time = working time from the server-recorded received time to the server time the order
 * was moved to Ready for collection. Counts orders that reached Ready in [fromMs, toMs).
 * Average, median and the time groups all use this same set of orders.
 */
export function processingStats(db, pharmacyId, { fromMs, toMs }) {
  const cal = loadCalendar(db, pharmacyId);
  const rows = db.prepare(`
    SELECT o.id, o.received_at, MIN(e.at) AS ready_at
    FROM order_events e JOIN orders o ON o.id = e.order_id
    WHERE o.pharmacy_id = ? AND e.kind = 'status' AND e.to_status = 'ready'
    GROUP BY o.id
    HAVING MIN(e.at) >= ? AND MIN(e.at) < ?`).all(pharmacyId, fromMs, toMs);
  const mins = rows.map((r) => Math.floor(workingMs(r.received_at, r.ready_at, cal) / 60000)).sort((a, b) => a - b);
  const n = mins.length;
  const buckets = PROCESSING_BUCKETS.map((b, i) => {
    const min = i === 0 ? -Infinity : PROCESSING_BUCKETS[i - 1].max;
    return { label: b.label, count: mins.filter((m) => m > min && m <= b.max).length };
  });
  const target = cal.targetMs == null ? null : cal.targetMs / 60000;
  return {
    count: n,
    averageMinutes: n ? Math.round(mins.reduce((s, m) => s + m, 0) / n) : null,
    medianMinutes: n ? Math.round(n % 2 ? mins[(n - 1) / 2] : (mins[n / 2 - 1] + mins[n / 2]) / 2) : null,
    targetMinutes: target,
    // Share of completed orders that reached Ready within the (current) processing target.
    onTimePct: n && target != null ? Math.round((mins.filter((m) => m <= target).length / n) * 100) : null,
    buckets,
  };
}

// ---------- reporting periods (South African time) ----------
const DAY = 86400000;
const fmtDay = (ms, opts) => new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', ...opts }).format(ms + SAST_OFFSET_MS);

/**
 * A calendar week (Monday to Sunday) or month, `offset` periods before the current one.
 * Returns [fromMs, toMs) plus labels. The current period runs to date.
 */
export function periodRange(kind, offset, now) {
  if (kind === 'week') {
    const today = sastMidnight(now);
    const dow = new Date(today + SAST_OFFSET_MS).getUTCDay(); // 0 = Sunday
    const fromMs = today - ((dow + 6) % 7) * DAY - offset * 7 * DAY;
    const toMs = fromMs + 7 * DAY;
    const last = toMs - DAY;
    const sameMonth = fmtDay(fromMs, { month: 'short', year: 'numeric' }) === fmtDay(last, { month: 'short', year: 'numeric' });
    const label = sameMonth
      ? `${fmtDay(fromMs, { day: 'numeric' })}–${fmtDay(last, { day: 'numeric', month: 'short', year: 'numeric' })}`
      : `${fmtDay(fromMs, { day: 'numeric', month: 'short' })} – ${fmtDay(last, { day: 'numeric', month: 'short', year: 'numeric' })}`;
    return { kind, offset, fromMs, toMs, label, short: fmtDay(fromMs, { day: 'numeric', month: 'short' }) };
  }
  if (kind === 'month') {
    const d = new Date(now + SAST_OFFSET_MS);
    const total = d.getUTCFullYear() * 12 + d.getUTCMonth() - offset;
    const y = Math.floor(total / 12), m = total % 12;
    const fromMs = Date.UTC(y, m, 1) - SAST_OFFSET_MS;
    const toMs = Date.UTC(y, m + 1, 1) - SAST_OFFSET_MS;
    return { kind, offset, fromMs, toMs, label: fmtDay(fromMs, { month: 'long', year: 'numeric' }), short: fmtDay(fromMs, { month: 'short', year: '2-digit' }) };
  }
  throw new RangeError('Choose week or month.');
}

/** Delay facts for one order (used on the order details screen). */
export function delayFacts(db, order, now = Date.now()) {
  const cal = loadCalendar(db, order.pharmacy_id);
  const open = DELAY_CANDIDATES.includes(order.status);
  const elapsedMs = open ? workingMs(order.received_at, now, cal) : null;
  const delayed = open && cal.targetMs != null && elapsedMs > cal.targetMs;
  return { targetMs: cal.targetMs, elapsedMs, overMs: delayed ? elapsedMs - cal.targetMs : 0, delayed };
}
