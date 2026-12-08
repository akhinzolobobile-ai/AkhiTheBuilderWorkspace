// Browser-only demo engine. It answers the screens' /api/ requests from fictional data kept in memory,
// so the app can be shared as a single web page with no server. It reuses the real app's calculation
// code (working hours, delayed rule, periods), which the build step places just before this file.
// Nothing here is real: every patient is made up, and everything resets when the page is reloaded.

const H = 3600000;
const MIN = 60000;

// ---------- navigation kept in memory (shared page links cannot carry #/paths) ----------
let currentRoute = '#/dashboard';
const routeStack = [];
let onRoute = null;
window.APP_NAV = {
  hash: () => currentRoute,
  set: (h) => { routeStack.push(currentRoute); currentRoute = h; if (onRoute) onRoute(); window.scrollTo(0, 0); },
  onChange: (fn) => { onRoute = fn; },
  back: () => { if (!routeStack.length) return false; currentRoute = routeStack.pop(); if (onRoute) onRoute(); return true; },
};
document.addEventListener('click', (e) => {
  const a = e.target.closest && e.target.closest('a[href^="#/"]');
  if (!a || e.defaultPrevented) return;
  e.preventDefault();
  window.APP_NAV.set(a.getAttribute('href'));
});

// ---------- fictional data ----------
let seed = 20261207;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
const between = (a, b) => a + rand() * (b - a);

const state = {
  users: [
    { id: 1, username: 'demo.staff', display_name: 'Lindiwe M. (demo)', role: 'staff', active: true },
    { id: 2, username: 'demo.manager', display_name: 'Thabo K. (demo)', role: 'manager', active: true },
    { id: 3, username: 'demo.admin', display_name: 'Demo Admin', role: 'admin', active: true },
  ],
  orders: [],
  events: [],
  audit: [],
  settings: { target: 240, open: 420, close: 960, days: [1, 2, 3, 4, 5] },
  holidays: SA_PUBLIC_HOLIDAYS.map(([day, name]) => ({ day, name })),
  session: null,
  csrf: 'demo-' + Math.random().toString(36).slice(2),
};

function calendar() {
  return {
    targetMs: state.settings.target == null ? null : state.settings.target * MIN,
    open: state.settings.open,
    close: state.settings.close,
    days: new Set(state.settings.days),
    holidays: new Set(state.holidays.map((h) => h.day)),
  };
}
const isWorkingDay = (dayStart, cal) => {
  const d = new Date(dayStart + SAST_OFFSET_MS);
  return cal.days.has(d.getUTCDay()) && !cal.holidays.has(d.toISOString().slice(0, 10));
};
function addWorkingMs(start, ms, cal) {
  let day = sastMidnight(start);
  let t = start;
  for (let guard = 0; guard < 400; guard++, day += 86400000) {
    if (!isWorkingDay(day, cal)) continue;
    const open = day + cal.open * MIN, close = day + cal.close * MIN;
    const from = Math.max(t, open);
    if (from < close) {
      if (from + ms <= close) return from + ms;
      ms -= close - from;
    }
    t = day + 86400000;
  }
  return t;
}
/** Start of the working day `n` working days before today (0 = today). */
function workingDayBack(n, cal) {
  let day = sastMidnight(Date.now());
  let count = 0;
  for (let guard = 0; guard < 60; guard++, day -= 86400000) {
    if (!isWorkingDay(day, cal)) continue;
    if (count === n) return day;
    count++;
  }
  return day;
}

const REF_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
function newRef() {
  for (;;) {
    let r = '';
    for (let i = 0; i < 6; i++) r += REF_CHARS[Math.floor(Math.random() * REF_CHARS.length)];
    if (!state.orders.some((o) => o.reference === r)) return r;
  }
}
const FIRST = ['Thabo', 'Lerato', 'Sipho', 'Ayanda', 'Nomvula', 'Pieter', 'Fatima', 'Kagiso', 'Zinhle', 'Johan', 'Precious', 'Mpho', 'Naledi', 'Bongani', 'Anele', 'Grace', 'Tshepo', 'Refilwe', 'Andile', 'Thandi'];
const LAST = ['Mokoena', 'Dlamini', 'Nkosi', 'Botha', 'Khumalo', 'Ndlovu', 'Naidoo', 'Molefe', 'Zulu', 'Mahlangu', 'Pillay', 'van der Merwe', 'Mthembu', 'Sithole', 'Mabaso'];
const patient = () => ({
  patient_name: `${pick(FIRST)} ${pick(LAST)}`,
  patient_dob: `${Math.floor(between(1940, 2004))}-${String(Math.floor(between(1, 13))).padStart(2, '0')}-${String(Math.floor(between(1, 29))).padStart(2, '0')}`,
  file_number: rand() < 0.85 ? String(Math.floor(between(100000, 499999))) : null,
  cellphone: '082 555 0100',
  service_area: pick(['Chronic', 'Chronic', 'Outpatient']),
});
function addOrder(fields, receivedAt, userId) {
  const o = { id: state.orders.length + 1, reference: newRef(), ...patient(), ...fields, received_at: receivedAt, received_by: userId, status: 'to_prepare', delay_reason: null, cancel_reason: null, collection_date: null };
  state.orders.push(o);
  state.events.push({ order_id: o.id, kind: 'created', from_status: null, to_status: 'to_prepare', at: receivedAt, user_id: userId, note: null });
  return o;
}
function moveOrder(o, to, at, userId, note = null) {
  state.events.push({ order_id: o.id, kind: 'status', from_status: o.status, to_status: to, at, user_id: userId, note });
  o.status = to;
  if (to === 'cancelled') o.cancel_reason = note;
}

function seedData() {
  const cal = calendar();
  const now = Date.now();
  const today = sastMidnight(now);
  const dow = new Date(today + SAST_OFFSET_MS).getUTCDay();
  const firstMonday = today - ((dow + 6) % 7) * 86400000 - 26 * 7 * 86400000;
  // About six months of completed orders that get faster over time
  for (let w = 0; w <= 26; w++) {
    const typical = 270 - w * 7.5;
    const perWeek = w === 26 ? 8 : Math.round(between(9, 16));
    for (let i = 0; i < perWeek; i++) {
      const day = firstMonday + w * 7 * 86400000 + (w === 26 ? 0 : Math.floor(rand() * 5) * 86400000);
      if (!isWorkingDay(day, cal)) continue;
      const received = day + cal.open * MIN + Math.floor(between(0, (w === 26 ? 150 : cal.close - cal.open - 45) * MIN));
      if (received > now - 2 * H) continue;
      const minutes = Math.max(8, Math.round(typical * (rand() < 0.12 ? between(1.6, 2.6) : between(0.35, 1.25))));
      const ready = addWorkingMs(received, minutes * MIN, cal);
      if (ready > now - 30 * MIN) continue;
      const staff = pick([1, 2]);
      const o = addOrder({}, received, staff);
      if (rand() < 0.04) { moveOrder(o, 'cancelled', received + H, staff, 'Patient asked to cancel'); continue; }
      moveOrder(o, 'preparing', addWorkingMs(received, Math.floor(minutes * 0.3) * MIN, cal), staff);
      moveOrder(o, 'ready', ready, staff);
      const collected = Math.min(ready + Math.floor(between(0.2, 3)) * 86400000 + 2 * H, now - 10 * MIN);
      moveOrder(o, 'collected', Math.max(collected, ready + MIN), staff);
    }
  }
  // Open orders right now, some of them delayed
  const open = [
    [4, 8 * H, 'preparing', 'Waiting for file from Records'],
    [3, 9 * H, 'to_prepare', null],
    [2, 10 * H, 'preparing', 'Script expired, waiting for doctor'],
    [1, 8.5 * H, 'to_prepare', null],
    [1, 13 * H, 'preparing', null],
    [0, 7.5 * H, 'to_prepare', null],
    [0, 8 * H, 'preparing', null],
  ];
  for (const [back, offset, status, reason] of open) {
    const received = Math.min(workingDayBack(back, cal) + offset, now - 20 * MIN);
    const o = addOrder({}, received, 1);
    if (status === 'preparing') moveOrder(o, 'preparing', Math.min(received + H, now - 10 * MIN), 1);
    if (reason) {
      o.delay_reason = reason;
      state.events.push({ order_id: o.id, kind: 'delay_reason', at: Math.min(received + 2 * H, now - 5 * MIN), user_id: 1, note: reason });
    }
  }
  // Two fresh orders and some on the shelf
  addOrder({}, now - 35 * MIN, 1);
  const dup = addOrder({}, Math.min(Math.max(today + cal.open * MIN, now - 3 * H), now - 60 * MIN), 1);
  moveOrder(dup, 'cancelled', Math.min(dup.received_at + 40 * MIN, now - 15 * MIN), 1, 'Duplicate order');
  for (const days of [16, 21]) {
    const received = sastMidnight(now) - days * 86400000 + 8 * H;
    const o = addOrder({}, received, 1);
    moveOrder(o, 'preparing', received + 30 * MIN, 1);
    moveOrder(o, 'ready', received + 2 * H, 1);
    if (days === 21) moveOrder(o, 'not_collected', received + 50 * H, 1);
  }
  for (const [back, status] of [[1, 'ready'], [0, 'ready'], [2, 'not_collected']]) {
    const received = Math.min(workingDayBack(back, cal) + 8 * H, now - 3 * H);
    const o = addOrder({}, received, 1);
    moveOrder(o, 'preparing', received + 30 * MIN, 1);
    moveOrder(o, 'ready', received + 90 * MIN, 1);
    if (status === 'not_collected') moveOrder(o, 'not_collected', received + 26 * H, 1);
  }
}

// ---------- the same rules as the real server ----------
function delayedRows({ fromMs, toMs, refPrefix } = {}, now = Date.now()) {
  const cal = calendar();
  if (cal.targetMs == null) return { configured: false, targetMs: null, rows: [] };
  const rows = [];
  for (const o of state.orders) {
    if (!DELAY_CANDIDATES.includes(o.status)) continue;
    if (fromMs != null && o.received_at < fromMs) continue;
    if (toMs != null && o.received_at >= toMs) continue;
    if (refPrefix && !o.reference.startsWith(refPrefix)) continue;
    const elapsedMs = workingMs(o.received_at, now, cal);
    if (elapsedMs > cal.targetMs) rows.push({ ...o, elapsedMs, overMs: elapsedMs - cal.targetMs });
  }
  return { configured: true, targetMs: cal.targetMs, rows };
}
function statsFor({ fromMs, toMs }) {
  const cal = calendar();
  const firstReady = new Map();
  for (const e of state.events) {
    if (e.kind === 'status' && e.to_status === 'ready' && (!firstReady.has(e.order_id) || e.at < firstReady.get(e.order_id))) firstReady.set(e.order_id, e.at);
  }
  const mins = [];
  for (const o of state.orders) {
    const at = firstReady.get(o.id);
    if (at == null || at < fromMs || at >= toMs) continue;
    mins.push(Math.floor(workingMs(o.received_at, at, cal) / MIN));
  }
  mins.sort((a, b) => a - b);
  const n = mins.length;
  const target = cal.targetMs == null ? null : cal.targetMs / MIN;
  return {
    count: n,
    averageMinutes: n ? Math.round(mins.reduce((s, m) => s + m, 0) / n) : null,
    medianMinutes: n ? Math.round(n % 2 ? mins[(n - 1) / 2] : (mins[n / 2 - 1] + mins[n / 2]) / 2) : null,
    targetMinutes: target,
    onTimePct: n && target != null ? Math.round((mins.filter((m) => m <= target).length / n) * 100) : null,
    buckets: PROCESSING_BUCKETS.map((b, i) => {
      const lo = i === 0 ? -Infinity : PROCESSING_BUCKETS[i - 1].max;
      return { label: b.label, count: mins.filter((m) => m > lo && m <= b.max).length };
    }),
  };
}
const minutes = (ms) => (ms == null ? null : Math.floor(ms / MIN));
const ON_SHELF_DEMO = ['ready', 'not_collected'];
/** When the order was first marked ready. */
const readyAt = (o) => {
  const t = state.events.filter((e) => e.order_id === o.id && e.kind === 'status' && e.to_status === 'ready').map((e) => e.at);
  return t.length ? Math.min(...t) : null;
};
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const userName = (id) => state.users.find((u) => u.id === id)?.display_name ?? '—';
const ROLES = { staff: 1, manager: 2, admin: 3 };

class DemoError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}
function audit(event, detail = null) {
  state.audit.push({ at: Date.now(), user_id: state.session?.id ?? null, event, detail });
}
function requireUser(minRole = 'staff') {
  if (!state.session) throw new DemoError(401, 'Please sign in.');
  if (ROLES[state.session.role] < ROLES[minRole]) throw new DemoError(403, 'You do not have permission to do that.');
  return state.session;
}
function page(q) {
  const p = Math.max(1, parseInt(q.get('page') || '1', 10) || 1);
  const size = Math.min(100, Math.max(1, parseInt(q.get('pageSize') || '25', 10) || 25));
  return { p, size };
}
function findOrder(ref) {
  const o = state.orders.find((x) => x.reference === String(ref).toUpperCase());
  if (!o) throw new DemoError(404, 'Order not found.');
  return o;
}

// ---------- routes (same shapes as the real API) ----------
function handle(method, path, q, body) {
  const now = Date.now();
  if (method === 'POST' && path === '/api/login') {
    const u = state.users.find((x) => x.username.toLowerCase() === String(body.username || '').trim().toLowerCase() && x.active);
    if (!u || !body.password) {
      audit('login_failed', 'demo');
      throw new DemoError(401, 'Sign-in failed. In the demo, use demo.staff, demo.manager or demo.admin with any password.');
    }
    state.session = u;
    audit('login_success');
    return { mfa: 'ok' };
  }
  if (method === 'POST' && path === '/api/logout') { if (state.session) audit('logout'); state.session = null; return { ok: true }; }
  if (method === 'GET' && path === '/api/session') {
    const u = requireUser();
    return { user: { name: u.display_name, username: u.username, role: u.role, twoStep: true }, csrf: state.csrf, mfa: 'ok', idleMinutes: 15 };
  }
  if (path === '/api/password' || path.startsWith('/api/mfa')) {
    requireUser();
    throw new DemoError(400, 'Passwords and two-step sign-in are not used in the demo.');
  }

  if (method === 'GET' && path === '/api/dashboard') {
    requireUser();
    const count = (s) => state.orders.filter((o) => o.status === s).length;
    const today = sastMidnight(now);
    const collectedToday = state.events.filter((e) => e.kind === 'status' && e.to_status === 'collected' && e.at >= today && e.at < today + 86400000).length;
    const dToday = delayedRows(resolveRange('today', null, null, now), now);
    const d30 = delayedRows(resolveRange('30d', null, null, now), now);
    const all = delayedRows({}, now).rows;
    const shelf = state.orders.filter((o) => ON_SHELF_DEMO.includes(o.status));
    const overdue = shelf.filter((o) => (readyAt(o) ?? Infinity) < now - 14 * 86400000).length;
    const inStatus = (s) => all.filter((o) => o.status === s).length;
    return {
      breakdown: [
        { key: 'to_prepare', label: 'To prepare (on time)', count: count('to_prepare') - inStatus('to_prepare') },
        { key: 'delayed', label: 'Delayed', count: all.length },
        { key: 'preparing', label: 'Preparing (on time)', count: count('preparing') - inStatus('preparing') },
        { key: 'ready', label: 'Ready for collection (14 days or less)', count: shelf.length - overdue },
        { key: 'not_collected', label: 'Not collected (over 14 days)', count: overdue },
      ],
      processingToday: statsFor(resolveRange('today', null, null, now)),
      toPrepare: count('to_prepare'),
      preparing: count('preparing'),
      onShelf: shelf.length, shelfOverdue: overdue, shelfHoldDays: 14,
      collectedToday,
      cancelled: (() => {
        const week = periodRange('week', 0, now);
        const n = (from, to) => state.events.filter((e) => e.kind === 'status' && e.to_status === 'cancelled' && e.at >= from && e.at < to).length;
        return { today: n(today, today + 86400000), thisWeek: n(week.fromMs, week.toMs) };
      })(),
      delayed: { configured: dToday.configured, today: dToday.rows.length, last30: d30.rows.length, targetMinutes: minutes(dToday.targetMs) },
    };
  }

  if (method === 'GET' && path === '/api/analytics') {
    requireUser();
    const kind = q.get('period') === 'month' ? 'month' : 'week';
    const max = kind === 'week' ? 104 : 36;
    const offset = Math.min(max, Math.max(0, parseInt(q.get('offset') || '0', 10) || 0));
    const len = kind === 'week' ? 8 : 6;
    const cur = periodRange(kind, offset, now);
    const prev = periodRange(kind, offset + 1, now);
    const trend = [];
    for (let i = offset + len - 1; i >= offset; i--) {
      const p = periodRange(kind, i, now);
      const s = statsFor(p);
      trend.push({ offset: i, label: p.label, short: p.short, averageMinutes: s.averageMinutes, medianMinutes: s.medianMinutes, onTimePct: s.onTimePct, count: s.count });
    }
    return {
      period: kind, offset, isCurrent: offset === 0, maxOffset: max, label: cur.label,
      from: sastDate(cur.fromMs), to: sastDate(cur.toMs - 1),
      current: statsFor(cur), previous: { label: prev.label, ...statsFor(prev) }, trend,
    };
  }

  if (method === 'GET' && path === '/api/delayed') {
    requireUser();
    const ref = (q.get('q') || '').toUpperCase();
    if (ref && !/^[A-Z0-9]{1,6}$/.test(ref)) throw new DemoError(400, 'Order references use only letters and numbers.');
    const rangeName = q.get('range') || 'today';
    const range = resolveRange(rangeName, q.get('from'), q.get('to'), now);
    const result = delayedRows({ ...range, refPrefix: ref || null }, now);
    const sort = q.get('sort') || 'oldest';
    const rows = sortDelayed(result.rows, sort);
    const { p, size } = page(q);
    return {
      configured: result.configured, targetMinutes: minutes(result.targetMs),
      range: { name: rangeName, from: sastDate(range.fromMs), to: sastDate(range.toMs - 1) }, sort,
      total: rows.length, page: p, pageSize: size, pages: Math.max(1, Math.ceil(rows.length / size)),
      rows: rows.slice((p - 1) * size, p * size).map((o) => ({
        reference: o.reference, patient: maskedPatient(o.patient_name, o.file_number), receivedAt: o.received_at,
        status: STATUS_LABEL[o.status], elapsedMinutes: minutes(o.elapsedMs), overMinutes: minutes(o.overMs), delayReason: o.delay_reason,
      })),
    };
  }

  if (method === 'GET' && path === '/api/orders') {
    requireUser();
    const status = q.get('status');
    const uncollected = status === 'uncollected';
    const cutoff = now - 14 * 86400000;
    const ref = (q.get('q') || '').toUpperCase();
    const from = q.get('from'), to = q.get('to');
    const lastEvent = (o, s) => state.events.filter((e) => e.order_id === o.id && (!s || (e.kind === 'status' && e.to_status === s))).sort((a, b) => b.at - a.at)[0];
    const cancelledAt = (o) => lastEvent(o, 'cancelled')?.at ?? 0;
    let fromMs = null, toMs = null;
    if (from || to) {
      if (status !== 'cancelled') throw new DemoError(400, 'Date filters are only for cancelled orders.');
      if (!from || !to) throw new DemoError(400, 'Choose a start and end date.');
      if (from > to) throw new DemoError(400, 'The start date must be on or before the end date.');
      fromMs = sastDayStart(from); toMs = sastDayStart(to) + 86400000;
      if (toMs - fromMs > 366 * 86400000) throw new DemoError(400, 'Choose a range of one year or less.');
    }
    const cal = calendar();
    const list = state.orders
      .filter((o) => (uncollected ? ON_SHELF_DEMO.includes(o.status) && (readyAt(o) ?? Infinity) < cutoff
        : status ? o.status === status : ACTIVE.includes(o.status)) && (!ref || o.reference.startsWith(ref)))
      .filter((o) => fromMs == null || (cancelledAt(o) >= fromMs && cancelledAt(o) < toMs))
      .sort((a, b) => (status === 'cancelled' ? cancelledAt(b) - cancelledAt(a) : uncollected ? readyAt(a) - readyAt(b) : a.received_at - b.received_at));
    const { p, size } = page(q);
    return {
      total: list.length, page: p, pageSize: size, pages: Math.max(1, Math.ceil(list.length / size)),
      rows: list.slice((p - 1) * size, p * size).map((o) => {
        const c = o.status === 'cancelled' ? lastEvent(o, 'cancelled') : null;
        return {
          reference: o.reference, patient: maskedPatient(o.patient_name, o.file_number), receivedAt: o.received_at,
          status: o.status, statusLabel: STATUS_LABEL[o.status], collectionDate: o.collection_date,
          serviceArea: o.service_area, delayReason: o.delay_reason,
          readyAt: ON_SHELF_DEMO.includes(o.status) ? readyAt(o) : null,
          daysOnShelf: ON_SHELF_DEMO.includes(o.status) && readyAt(o) ? Math.floor((now - readyAt(o)) / 86400000) : null,
          elapsedMinutes: ['to_prepare', 'preparing'].includes(o.status) ? minutes(workingMs(o.received_at, now, cal)) : null,
          cancelledAt: c ? c.at : null, cancelledBy: c ? userName(c.user_id) : null, cancelReason: o.cancel_reason,
        };
      }),
    };
  }

  if (method === 'POST' && path === '/api/orders') {
    const u = requireUser();
    const name = String(body.patientName || '').trim();
    if (name.length < 2 || !/^[\p{L}\p{M}' .-]+$/u.test(name)) throw new DemoError(400, 'Name and surname is not valid.');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(body.patientDob || '')) throw new DemoError(400, 'Date of birth is required.');
    const o = addOrder({ patient_name: name, patient_dob: body.patientDob, file_number: body.fileNumber || null, cellphone: body.cellphone || null,
      service_area: body.serviceArea || null, collection_date: body.collectionDate || null }, now, u.id);
    audit('order_created', o.reference);
    return { _status: 201, reference: o.reference };
  }

  let m = path.match(/^\/api\/orders\/([^/]+)$/);
  if (m && method === 'GET') {
    requireUser();
    const o = findOrder(decodeURIComponent(m[1]));
    audit('order_viewed', o.reference);
    const cal = calendar();
    const openOrder = DELAY_CANDIDATES.includes(o.status);
    const elapsed = openOrder ? workingMs(o.received_at, now, cal) : null;
    const delayed = openOrder && cal.targetMs != null && elapsed > cal.targetMs;
    return {
      reference: o.reference,
      patient: { name: o.patient_name, dob: o.patient_dob, fileNumber: o.file_number, cellphone: o.cellphone },
      serviceArea: o.service_area, collectionDate: o.collection_date, receivedAt: o.received_at,
      status: o.status, statusLabel: STATUS_LABEL[o.status], delayReason: o.delay_reason, cancelReason: o.cancel_reason,
      targetMinutes: minutes(cal.targetMs), elapsedMinutes: minutes(elapsed), overMinutes: delayed ? minutes(elapsed - cal.targetMs) : 0, delayed,
      nextStatuses: TRANSITIONS[o.status].map((s) => ({ status: s, label: STATUS_LABEL[s] })),
      history: state.events.filter((e) => e.order_id === o.id).sort((a, b) => a.at - b.at).map((e) => ({
        at: e.at, by: userName(e.user_id), note: e.note,
        action: e.kind === 'created' ? 'Order recorded (To prepare)'
          : e.kind === 'delay_reason' ? (e.note ? 'Reason for delay recorded' : 'Reason for delay cleared')
          : `${STATUS_LABEL[e.from_status]} → ${STATUS_LABEL[e.to_status]}`,
      })),
    };
  }
  m = path.match(/^\/api\/orders\/([^/]+)\/status$/);
  if (m && method === 'POST') {
    const u = requireUser();
    const o = findOrder(decodeURIComponent(m[1]));
    if (!TRANSITIONS[body.from]?.includes(body.to)) throw new DemoError(400, 'That status change is not allowed.');
    if (o.status !== body.from) throw new DemoError(409, 'Someone else has already changed this order. Reload to see its status.');
    if (body.to === 'cancelled' && String(body.reason || '').trim().length < 3) throw new DemoError(400, 'Give a reason for cancelling.');
    moveOrder(o, body.to, now, u.id, body.to === 'cancelled' ? String(body.reason).trim() : null);
    audit('order_status_changed', `${o.reference} ${body.from}->${body.to}`);
    return { ok: true, status: body.to };
  }
  m = path.match(/^\/api\/orders\/([^/]+)\/delay-reason$/);
  if (m && method === 'POST') {
    const u = requireUser();
    const o = findOrder(decodeURIComponent(m[1]));
    o.delay_reason = String(body.reason || '').trim().slice(0, 300) || null;
    state.events.push({ order_id: o.id, kind: 'delay_reason', at: now, user_id: u.id, note: o.delay_reason });
    audit('delay_reason_updated', o.reference);
    return { ok: true };
  }

  if (method === 'GET' && path === '/api/settings') {
    const u = requireUser();
    return {
      targetMinutes: state.settings.target, open: hhmm(state.settings.open), close: hhmm(state.settings.close),
      workDays: state.settings.days, holidays: [...state.holidays].sort((a, b) => a.day.localeCompare(b.day)), canEdit: ROLES[u.role] >= 2,
    };
  }
  if (method === 'POST' && path === '/api/settings') {
    requireUser('manager');
    const toMin = (s) => { const x = /^(\d{2}):(\d{2})$/.exec(s || ''); return x ? +x[1] * 60 + +x[2] : null; };
    const open = toMin(body.open), close = toMin(body.close);
    if (!(body.targetMinutes >= 30)) throw new DemoError(400, 'Set a processing target of at least half an hour.');
    if (open == null || close == null || open >= close) throw new DemoError(400, 'Opening time must be before closing time.');
    if (!Array.isArray(body.workDays) || !body.workDays.length) throw new DemoError(400, 'Choose at least one working day.');
    Object.assign(state.settings, { target: body.targetMinutes, open, close, days: [...new Set(body.workDays)] });
    if (Array.isArray(body.holidays)) state.holidays = body.holidays.filter((h) => h.day); // built-in list stays when not sent
    audit('settings_changed', `target ${body.targetMinutes} min; hours ${body.open}-${body.close}`);
    return { ok: true };
  }

  if (method === 'GET' && path === '/api/users') {
    const me = requireUser('admin');
    return { rows: state.users.map((u) => ({ id: u.id, username: u.username, name: u.display_name, role: u.role, active: u.active, twoStep: u.role !== 'staff', locked: false, isYou: u.id === me.id })) };
  }
  if (method === 'POST' && path === '/api/users') {
    requireUser('admin');
    if (!/^[A-Za-z0-9._-]{3,40}$/.test(body.username || '')) throw new DemoError(400, 'Username is not valid.');
    if (state.users.some((u) => u.username.toLowerCase() === body.username.toLowerCase())) throw new DemoError(409, 'That username is taken.');
    const id = Math.max(...state.users.map((u) => u.id)) + 1;
    state.users.push({ id, username: body.username, display_name: body.name || body.username, role: body.role || 'staff', active: true });
    audit('user_created', `user ${id} role ${body.role}`);
    return { _status: 201, id };
  }
  m = path.match(/^\/api\/users\/(\d+)$/);
  if (m && method === 'POST') {
    const me = requireUser('admin');
    const u = state.users.find((x) => x.id === +m[1]);
    if (!u) throw new DemoError(404, 'User not found.');
    if (u.id === me.id && (body.role != null || body.active != null)) throw new DemoError(403, 'You cannot change your own role or status here.');
    if (body.role) { audit('role_changed', `user ${u.id} ${u.role}->${body.role}`); u.role = body.role; }
    if (body.active != null) { u.active = body.active; audit(body.active ? 'user_activated' : 'user_deactivated', `user ${u.id}`); }
    return { ok: true };
  }

  if (method === 'GET' && path === '/api/audit') {
    const me = requireUser('manager');
    const { p, size } = page(q);
    const rows = [...state.audit].reverse();
    return {
      total: rows.length, page: p, pageSize: size, pages: Math.max(1, Math.ceil(rows.length / size)),
      rows: rows.slice((p - 1) * size, p * size).map((r) => ({ at: r.at, user: userName(r.user_id), event: r.event, detail: r.detail, ip: me.role === 'admin' ? 'demo' : undefined })),
    };
  }
  throw new DemoError(404, 'Not found.');
}

// Answer the screens' /api/ requests here instead of a server.
const realFetch = window.fetch.bind(window);
window.fetch = async (input, init = {}) => {
  const url = new URL(typeof input === 'string' ? input : input.url, location.href);
  if (!url.pathname.startsWith('/api/')) return realFetch(input, init);
  const method = (init.method || 'GET').toUpperCase();
  let body = {};
  try { body = init.body ? JSON.parse(init.body) : {}; } catch { body = {}; }
  let status = 200, payload;
  try {
    payload = handle(method, url.pathname, url.searchParams, body);
    if (payload && payload._status) { status = payload._status; delete payload._status; }
  } catch (err) {
    status = err.status || (err instanceof RangeError ? 400 : 500);
    payload = { error: err.message || 'Something went wrong.' };
  }
  await new Promise((r) => setTimeout(r, 60)); // feel like a real network call
  return new Response(JSON.stringify(payload), { status, headers: { 'Content-Type': 'application/json' } });
};

// One-click sign-in buttons in the demo banner
window.demoSignIn = async (username) => {
  await window.fetch('/api/login', { method: 'POST', body: JSON.stringify({ username, password: 'demo' }) });
  await loadSession(); // from the app's screens
  go('#/dashboard');
};

seedData();
