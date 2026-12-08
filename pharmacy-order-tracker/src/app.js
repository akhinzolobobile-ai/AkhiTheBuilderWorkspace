// HTTP application: security middleware, sign-in, and the JSON API used by the screens in /public.
import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { transaction } from './db.js';
import {
  hashPassword, verifyPassword, burnPasswordCheck, randomToken, sha256, safeEqual,
  newReference, newTotpSecret, verifyTotp, RateLimiter, parseCookies,
} from './security.js';
import { validate, ValidationError, REF_PATTERN, isRealIsoDate } from './validate.js';
import {
  STATUS_LABEL, TRANSITIONS, ACTIVE, delayedOrders, sortDelayed, resolveRange, maskedPatient, delayFacts, processingStats, periodRange, loadCalendar,
  ON_SHELF, READY_AT_SQL, SHELF_HOLD_DAYS, shelfCutoff, shelfCounts,
} from './orders-core.js';
import { sastMidnight, sastDate, sastDayStart, workingMs } from './workhours.js';

const PUBLIC_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'public');
const COOKIE = 'pot_sid';
const IDLE_MS = 15 * 60 * 1000;
const ABSOLUTE_MS = 8 * 60 * 60 * 1000;
const PENDING_MS = 5 * 60 * 1000;
const LOCK_AFTER = 5;
const LOCK_MS = 15 * 60 * 1000;
const PAGE_MAX = 100;
const GENERIC_LOGIN_FAIL = 'Sign-in failed. Check your username and password, or try again later.';

const CSP = [
  "default-src 'self'", "script-src 'self'", "style-src 'self'", "img-src 'self' data:", "connect-src 'self'",
  "font-src 'self'", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
].join('; ');

const minutes = (ms) => (ms == null ? null : Math.floor(ms / 60000));
const hhmm = (m) => `${String(Math.floor(m / 60)).padStart(2, '0')}:${String(m % 60).padStart(2, '0')}`;
const toMinute = (s) => {
  const m = /^([01]\d|2[0-4]):([0-5]\d)$/.exec(s ?? '');
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

/**
 * options.now — server clock (injectable for tests only; requests can never set it)
 * options.secureCookies — set Secure cookies and HSTS (use behind HTTPS)
 * options.requireMfa — managers and admins must use two-step sign-in
 */
export function createApp({ db, now = Date.now, secureCookies = false, requireMfa = true } = {}) {
  const app = express();
  app.disable('x-powered-by');
  app.set('etag', false);
  const limiter = new RateLimiter(now);

  // ---------- helpers ----------
  const auditStmt = db.prepare('INSERT INTO audit_log (at, user_id, pharmacy_id, event, detail, ip) VALUES (?, ?, ?, ?, ?, ?)');
  function audit(req, event, detail = null, who = req.user) {
    auditStmt.run(now(), who?.id ?? null, who?.pharmacy_id ?? null, event, detail == null ? null : String(detail).slice(0, 300), req.ip ?? null);
  }

  function rate(req, res, key, max, windowMs, event = 'rate_limited') {
    const r = limiter.take(key, max, windowMs);
    if (r.ok) return true;
    if (r.first) audit(req, event, key.split(':')[0]);
    res.set('Retry-After', String(r.retryAfter));
    res.status(429).json({ error: 'Too many requests. Wait a few minutes and try again.' });
    return false;
  }

  function setSessionCookie(res, token, maxAgeMs) {
    const parts = [`${COOKIE}=${token}`, 'Path=/', 'HttpOnly', 'SameSite=Strict', `Max-Age=${Math.floor(maxAgeMs / 1000)}`];
    if (secureCookies) parts.push('Secure');
    res.append('Set-Cookie', parts.join('; '));
  }
  const clearSessionCookie = (res) => setSessionCookie(res, '', 0);

  /** New session (always a new token: protects against session fixation). Returns the token. */
  function startSession(res, userId, mfaState) {
    const token = randomToken(32);
    const t = now();
    const ttl = mfaState === 0 ? ABSOLUTE_MS : PENDING_MS;
    db.prepare('INSERT INTO sessions (id_hash, user_id, csrf_token, mfa_state, created_at, last_seen, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(sha256(token), userId, randomToken(24), mfaState, t, t, t + ttl);
    setSessionCookie(res, token, ttl);
    return token;
  }
  function endSession(req, res) {
    if (req.sess) db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(req.sess.id_hash);
    clearSessionCookie(res);
  }

  function loadSession(req) {
    const token = parseCookies(req.headers.cookie)[COOKIE];
    if (!token || token.length > 64) return null;
    const row = db.prepare(`
      SELECT s.id_hash, s.csrf_token, s.mfa_state, s.created_at, s.last_seen, s.expires_at,
             u.id, u.pharmacy_id, u.username, u.display_name, u.role, u.active, u.totp_enabled
      FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.id_hash = ?`).get(sha256(token));
    if (!row) return null;
    const t = now();
    if (row.expires_at <= t || row.last_seen + IDLE_MS <= t || !row.active) {
      db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(row.id_hash);
      return { expired: true };
    }
    if (t - row.last_seen > 15000) db.prepare('UPDATE sessions SET last_seen = ? WHERE id_hash = ?').run(t, row.id_hash);
    // A manager or admin session that never passed two-step (for example, one started while two-step was
    // switched off for testing) must complete two-step setup before it can do anything else.
    if (requireMfa && row.role !== 'staff' && !row.totp_enabled && row.mfa_state === 0) {
      db.prepare('UPDATE sessions SET mfa_state = 2 WHERE id_hash = ?').run(row.id_hash);
      row.mfa_state = 2;
    }
    return row;
  }

  const ROLES = { staff: 1, manager: 2, admin: 3 };
  /** Route guard: signed in (fully, unless allowMfa is given), role check, CSRF on POST. */
  function guard({ minRole = 'staff', allowMfa = [0] } = {}) {
    return (req, res, next) => {
      const s = req.sess;
      if (!s || s.expired) {
        if (req.method === 'POST' || req.path !== '/session') audit(req, 'unauthenticated_request', `${req.method} ${req.baseUrl}${req.path}`.slice(0, 80), null);
        return res.status(401).json({ error: s?.expired ? 'Your session ended. Please sign in again.' : 'Please sign in.' });
      }
      if (!allowMfa.includes(s.mfa_state)) return res.status(401).json({ error: 'Finish two-step sign-in first.', mfa: s.mfa_state });
      if (req.method === 'POST' && !safeEqual(req.get('x-csrf-token') ?? '', s.csrf_token)) {
        audit(req, 'csrf_rejected', `${req.baseUrl}${req.path}`.slice(0, 80));
        return res.status(403).json({ error: 'This page is out of date. Reload it and try again.' });
      }
      if (ROLES[s.role] < ROLES[minRole]) {
        audit(req, 'authorization_denied', `${req.method} ${req.baseUrl}${req.path}`.slice(0, 80));
        return res.status(403).json({ error: 'You do not have permission to do that.' });
      }
      next();
    };
  }

  function page(q) {
    const p = validate({ page: q.page, pageSize: q.pageSize }, {
      page: { type: 'int', min: 1, max: 100000 },
      pageSize: { type: 'int', min: 1, max: PAGE_MAX },
    });
    return { page: p.page ?? 1, pageSize: p.pageSize ?? 25 };
  }

  function findOrder(req, res, ref) {
    const reference = String(ref ?? '').toUpperCase();
    const order = REF_PATTERN.test(reference)
      ? db.prepare('SELECT * FROM orders WHERE reference = ? AND pharmacy_id = ?').get(reference, req.user.pharmacy_id)
      : undefined;
    if (order) return order;
    // Not found, or another pharmacy's order: same answer. Repeated misses look like enumeration.
    if (!rate(req, res, `notfound:${req.user.id}`, 15, 10 * 60 * 1000, 'enumeration_suspected')) return null;
    res.status(404).json({ error: 'Order not found.' });
    return null;
  }

  // ---------- global middleware ----------
  app.use((req, res, next) => {
    res.set({
      'Content-Security-Policy': CSP,
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      'Referrer-Policy': 'no-referrer',
      'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
      'Cross-Origin-Opener-Policy': 'same-origin',
      'Cross-Origin-Resource-Policy': 'same-origin',
    });
    if (secureCookies) res.set('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) {
      res.set('Allow', 'GET, HEAD, POST');
      return res.status(405).json({ error: 'Method not allowed.' });
    }
    next();
  });

  const api = express.Router();
  app.use('/api', (req, res, next) => {
    res.set({ 'Cache-Control': 'no-store', Pragma: 'no-cache' });
    if (!rate(req, res, `ip:${req.ip}`, 600, 5 * 60 * 1000)) return;
    if (req.method === 'POST') {
      // Reject cross-site POSTs before anything else (defence in depth on top of SameSite cookies and CSRF tokens).
      const origin = req.get('origin');
      const site = req.get('sec-fetch-site');
      if ((origin && origin !== `${req.protocol}://${req.get('host')}`) || (site && !['same-origin', 'none'].includes(site))) {
        audit(req, 'cross_site_request_rejected', req.path.slice(0, 80), null);
        return res.status(403).json({ error: 'Request rejected.' });
      }
      if (!req.is('application/json')) return res.status(415).json({ error: 'Send JSON.' });
    }
    const s = loadSession(req);
    req.sess = s;
    req.user = s && !s.expired ? s : null;
    if (req.user && !rate(req, res, `user:${req.user.id}`, 300, 5 * 60 * 1000)) return;
    next();
  }, express.json({ limit: '16kb', strict: true }), api);

  // ---------- sign in / out ----------
  api.post('/login', async (req, res) => {
    if (!rate(req, res, `login-ip:${req.ip}`, 20, 15 * 60 * 1000, 'login_rate_limited')) return;
    const body = validate(req.body, {
      username: { type: 'string', required: true, max: 40 },
      password: { type: 'string', required: true, max: 200 },
    });
    if (!rate(req, res, `login-user:${body.username.toLowerCase()}`, 10, 15 * 60 * 1000, 'login_rate_limited')) return;
    const user = db.prepare('SELECT * FROM users WHERE username = ?').get(body.username);
    if (!user || !user.active) {
      await burnPasswordCheck(body.password);
      audit(req, 'login_failed', 'unknown or inactive user', null);
      return res.status(401).json({ error: GENERIC_LOGIN_FAIL });
    }
    if (user.locked_until && user.locked_until > now()) {
      await burnPasswordCheck(body.password);
      audit(req, 'login_failed', 'account locked', user);
      return res.status(401).json({ error: GENERIC_LOGIN_FAIL });
    }
    if (!(await verifyPassword(body.password, user.password_hash))) {
      const fails = user.failed_logins + 1;
      if (fails >= LOCK_AFTER) {
        db.prepare('UPDATE users SET failed_logins = 0, locked_until = ? WHERE id = ?').run(now() + LOCK_MS, user.id);
        audit(req, 'account_locked', `${LOCK_AFTER} failed attempts`, user);
      } else {
        db.prepare('UPDATE users SET failed_logins = ? WHERE id = ?').run(fails, user.id);
      }
      audit(req, 'login_failed', 'wrong password', user);
      return res.status(401).json({ error: GENERIC_LOGIN_FAIL });
    }
    db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(user.id);
    if (req.sess && !req.sess.expired) db.prepare('DELETE FROM sessions WHERE id_hash = ?').run(req.sess.id_hash);
    const privileged = user.role !== 'staff';
    const mfaState = user.totp_enabled ? 1 : privileged && requireMfa ? 2 : 0;
    startSession(res, user.id, mfaState);
    audit(req, mfaState === 0 ? 'login_success' : 'login_password_ok', mfaState === 1 ? 'code required' : mfaState === 2 ? 'two-step setup required' : null, user);
    res.json({ mfa: ['ok', 'code', 'setup'][mfaState] });
  });

  api.post('/login/code', guard({ allowMfa: [1] }), (req, res) => {
    const lim = limiter.take(`mfa:${req.user.id}`, 5, 5 * 60 * 1000);
    if (!lim.ok) {
      // Too many wrong codes: throw away this half-signed-in session; the password must be entered again.
      if (lim.first) audit(req, 'mfa_rate_limited');
      endSession(req, res);
      return res.status(429).json({ error: 'Too many wrong codes. Sign in again in a few minutes.' });
    }
    const { code } = validate(req.body, { code: { type: 'string', required: true, max: 6, label: 'Code' } });
    const u = db.prepare('SELECT totp_secret, totp_last_step FROM users WHERE id = ?').get(req.user.id);
    const step = u.totp_secret ? verifyTotp(u.totp_secret, code, now(), u.totp_last_step) : null;
    if (step == null) {
      audit(req, 'mfa_failed');
      return res.status(401).json({ error: 'That code is not right. Use the newest code in your authenticator app.' });
    }
    db.prepare('UPDATE users SET totp_last_step = ? WHERE id = ?').run(step, req.user.id);
    endSession(req, res);
    startSession(res, req.user.id, 0);
    audit(req, 'login_success', 'with two-step code');
    res.json({ mfa: 'ok' });
  });

  api.post('/logout', (req, res) => {
    if (req.sess && !req.sess.expired) {
      if (!safeEqual(req.get('x-csrf-token') ?? '', req.sess.csrf_token)) return res.status(403).json({ error: 'Reload the page and try again.' });
      audit(req, 'logout');
    }
    endSession(req, res);
    res.json({ ok: true });
  });

  api.get('/session', guard({ allowMfa: [0, 1, 2] }), (req, res) => {
    const u = req.user;
    res.json({
      user: { name: u.display_name, username: u.username, role: u.role, twoStep: !!u.totp_enabled },
      csrf: u.csrf_token,
      mfa: ['ok', 'code', 'setup'][u.mfa_state],
      idleMinutes: IDLE_MS / 60000,
    });
  });

  // ---------- two-step setup ----------
  api.get('/mfa/setup', guard({ allowMfa: [0, 2] }), (req, res) => {
    const u = db.prepare('SELECT username, totp_secret, totp_enabled FROM users WHERE id = ?').get(req.user.id);
    if (u.totp_enabled) return res.status(409).json({ error: 'Two-step sign-in is already on.' });
    let secret = u.totp_secret;
    if (!secret) {
      secret = newTotpSecret();
      db.prepare('UPDATE users SET totp_secret = ? WHERE id = ?').run(secret, req.user.id);
    }
    const issuer = 'Pharmacy Order Tracker';
    res.json({ secret, uri: `otpauth://totp/${encodeURIComponent(issuer)}:${encodeURIComponent(u.username)}?secret=${secret}&issuer=${encodeURIComponent(issuer)}` });
  });

  api.post('/mfa/enable', guard({ allowMfa: [0, 2] }), (req, res) => {
    if (!rate(req, res, `mfa:${req.user.id}`, 5, 5 * 60 * 1000, 'mfa_rate_limited')) return;
    const { code } = validate(req.body, { code: { type: 'string', required: true, max: 6, label: 'Code' } });
    const u = db.prepare('SELECT totp_secret, totp_enabled FROM users WHERE id = ?').get(req.user.id);
    if (u.totp_enabled || !u.totp_secret) return res.status(409).json({ error: 'Start the setup again.' });
    const step = verifyTotp(u.totp_secret, code, now(), 0);
    if (step == null) return res.status(400).json({ error: 'That code is not right. Check the time on your phone and try the newest code.' });
    db.prepare('UPDATE users SET totp_enabled = 1, totp_last_step = ? WHERE id = ?').run(step, req.user.id);
    audit(req, 'mfa_enabled');
    if (req.user.mfa_state === 2) {
      endSession(req, res);
      startSession(res, req.user.id, 0);
      audit(req, 'login_success', 'after two-step setup');
    }
    res.json({ ok: true });
  });

  api.post('/password', guard(), async (req, res) => {
    if (!rate(req, res, `pw:${req.user.id}`, 5, 15 * 60 * 1000)) return;
    const body = validate(req.body, {
      current: { type: 'string', required: true, max: 200, label: 'Current password' },
      next: { type: 'string', required: true, min: 10, max: 200, label: 'New password' },
    });
    const u = db.prepare('SELECT password_hash FROM users WHERE id = ?').get(req.user.id);
    if (!(await verifyPassword(body.current, u.password_hash))) {
      audit(req, 'password_change_failed');
      return res.status(400).json({ error: 'Your current password is not right.' });
    }
    db.prepare('UPDATE users SET password_hash = ? WHERE id = ?').run(await hashPassword(body.next), req.user.id);
    db.prepare('DELETE FROM sessions WHERE user_id = ? AND id_hash <> ?').run(req.user.id, req.sess.id_hash);
    audit(req, 'password_changed');
    res.json({ ok: true });
  });

  // ---------- dashboard ----------
  api.get('/dashboard', guard(), (req, res) => {
    const pid = req.user.pharmacy_id;
    const t = now();
    const counts = Object.fromEntries(ACTIVE.map((s) => [s, 0]));
    for (const r of db.prepare(`SELECT status, COUNT(*) AS n FROM orders WHERE pharmacy_id = ? AND status IN (${ACTIVE.map(() => '?').join(',')}) GROUP BY status`).all(pid, ...ACTIVE)) {
      counts[r.status] = r.n;
    }
    const today = sastMidnight(t);
    const collectedToday = db.prepare(`
      SELECT COUNT(*) AS n FROM order_events e JOIN orders o ON o.id = e.order_id
      WHERE o.pharmacy_id = ? AND e.kind = 'status' AND e.to_status = 'collected' AND e.at >= ? AND e.at < ?`).get(pid, today, today + 86400000).n;
    // Cancellations, counted by the server time the order was cancelled
    const cancelledIn = (from, to) => db.prepare(`
      SELECT COUNT(*) AS n FROM order_events e JOIN orders o ON o.id = e.order_id
      WHERE o.pharmacy_id = ? AND e.kind = 'status' AND e.to_status = 'cancelled' AND e.at >= ? AND e.at < ?`).get(pid, from, to).n;
    const week = periodRange('week', 0, t);
    const cancelled = { today: cancelledIn(today, today + 86400000), thisWeek: cancelledIn(week.fromMs, week.toMs) };
    const delayedToday = delayedOrders(db, pid, resolveRange('today', null, null, t), t);
    const delayed30 = delayedOrders(db, pid, resolveRange('30d', null, null, t), t);
    // Pie chart: every open order in exactly one slice. "Delayed" uses the same rule as the list,
    // over all received dates, and is taken out of To prepare / Preparing so the slices add up.
    const delayedAll = delayedOrders(db, pid, {}, t).rows;
    const shelf = shelfCounts(db, pid, t);
    const delayedIn = (s) => delayedAll.filter((o) => o.status === s).length;
    const breakdown = [
      { key: 'to_prepare', label: 'To prepare (on time)', count: counts.to_prepare - delayedIn('to_prepare') },
      { key: 'delayed', label: 'Delayed', count: delayedAll.length },
      { key: 'preparing', label: 'Preparing (on time)', count: counts.preparing - delayedIn('preparing') },
      { key: 'ready', label: `Ready for collection (${SHELF_HOLD_DAYS} days or less)`, count: shelf.onShelf - shelf.overdue },
      { key: 'not_collected', label: `Not collected (over ${SHELF_HOLD_DAYS} days)`, count: shelf.overdue },
    ];
    res.json({
      breakdown,
      processingToday: processingStats(db, pid, resolveRange('today', null, null, t)),
      toPrepare: counts.to_prepare,
      preparing: counts.preparing,
      onShelf: shelf.onShelf,
      shelfOverdue: shelf.overdue,
      shelfHoldDays: SHELF_HOLD_DAYS,
      collectedToday,
      cancelled,
      delayed: { configured: delayedToday.configured, today: delayedToday.rows.length, last30: delayed30.rows.length, targetMinutes: minutes(delayedToday.targetMs) },
    });
  });

  // ---------- performance over time (aggregate counts only, no patient details) ----------
  const TREND_LENGTH = { week: 8, month: 6 };
  const MAX_OFFSET = { week: 104, month: 36 };
  api.get('/analytics', guard(), (req, res) => {
    const q = validate(req.query, {
      period: { type: 'string', oneOf: ['week', 'month'] },
      offset: { type: 'int', min: 0, max: 104 },
    });
    const kind = q.period ?? 'week';
    const offset = q.offset ?? 0;
    if (offset > MAX_OFFSET[kind]) throw new ValidationError('That is too far back.');
    const t = now();
    const pid = req.user.pharmacy_id;
    const cur = periodRange(kind, offset, t);
    const prev = periodRange(kind, offset + 1, t);
    const trend = [];
    for (let i = offset + TREND_LENGTH[kind] - 1; i >= offset; i--) {
      const p = periodRange(kind, i, t);
      const s = processingStats(db, pid, p);
      trend.push({ offset: i, label: p.label, short: p.short, averageMinutes: s.averageMinutes, medianMinutes: s.medianMinutes, onTimePct: s.onTimePct, count: s.count });
    }
    res.json({
      period: kind,
      offset,
      isCurrent: offset === 0,
      maxOffset: MAX_OFFSET[kind],
      label: cur.label,
      from: sastDate(cur.fromMs),
      to: sastDate(cur.toMs - 1),
      current: processingStats(db, pid, cur),
      previous: { label: prev.label, ...processingStats(db, pid, prev) },
      trend,
    });
  });

  // ---------- delayed orders ----------
  api.get('/delayed', guard(), (req, res) => {
    const q = validate(req.query, {
      range: { type: 'string', oneOf: ['today', '7d', '30d', 'custom'] },
      from: { type: 'string', max: 10 },
      to: { type: 'string', max: 10 },
      q: { type: 'string', max: 6, label: 'Order reference' },
      sort: { type: 'string', oneOf: ['oldest', 'overdue', 'newest'] },
      page: { type: 'int', min: 1, max: 100000 },
      pageSize: { type: 'int', min: 1, max: PAGE_MAX },
    });
    const ref = q.q ? q.q.toUpperCase() : null;
    if (ref && !/^[A-Z0-9]{1,6}$/.test(ref)) throw new ValidationError('Order references use only letters and numbers.');
    const t = now();
    const range = resolveRange(q.range ?? 'today', q.from, q.to, t);
    const result = delayedOrders(db, req.user.pharmacy_id, { ...range, refPrefix: ref }, t);
    const rows = sortDelayed(result.rows, q.sort ?? 'oldest');
    const { page: p, pageSize } = page(req.query);
    const slice = rows.slice((p - 1) * pageSize, p * pageSize);
    res.json({
      configured: result.configured,
      targetMinutes: minutes(result.targetMs),
      range: { name: q.range ?? 'today', from: sastDate(range.fromMs), to: sastDate(range.toMs - 1) },
      sort: q.sort ?? 'oldest',
      total: rows.length,
      page: p,
      pageSize,
      pages: Math.max(1, Math.ceil(rows.length / pageSize)),
      rows: slice.map((o) => ({
        reference: o.reference,
        patient: maskedPatient(o.patient_name, o.file_number),
        receivedAt: o.received_at,
        status: STATUS_LABEL[o.status],
        elapsedMinutes: minutes(o.elapsedMs),
        overMinutes: minutes(o.overMs),
        delayReason: o.delay_reason,
      })),
    });
  });

  // ---------- orders ----------
  api.get('/orders', guard(), (req, res) => {
    const q = validate(req.query, {
      status: { type: 'string', oneOf: [...ACTIVE, 'cancelled', 'uncollected'] },
      q: { type: 'string', max: 6, label: 'Order reference' },
      from: { type: 'date', label: 'Start date' },
      to: { type: 'date', label: 'End date' },
      page: { type: 'int', min: 1, max: 100000 },
      pageSize: { type: 'int', min: 1, max: PAGE_MAX },
    });
    const { page: p, pageSize } = page(req.query);
    const cancelled = q.status === 'cancelled';
    const where = ['o.pharmacy_id = ?'];
    const params = [req.user.pharmacy_id];
    const uncollected = q.status === 'uncollected'; // on the shelf for more than the hold period
    const statuses = uncollected ? ON_SHELF : q.status ? [q.status] : ACTIVE;
    where.push(`o.status IN (${statuses.map(() => '?').join(',')})`);
    params.push(...statuses);
    if (uncollected) {
      where.push(`${READY_AT_SQL} < ?`); // strictly more than the hold period
      params.push(shelfCutoff(now()));
    }
    if (q.q) {
      const ref = q.q.toUpperCase();
      if (!/^[A-Z0-9]{1,6}$/.test(ref)) throw new ValidationError('Order references use only letters and numbers.');
      where.push('o.reference LIKE ?');
      params.push(ref + '%');
    }
    // Date filter: for cancelled orders only, on the day the order was cancelled (South African time)
    if (q.from || q.to) {
      if (!cancelled) throw new ValidationError('Date filters are only for cancelled orders.');
      if (!q.from || !q.to) throw new ValidationError('Choose a start and end date.');
      if (q.from > q.to) throw new ValidationError('The start date must be on or before the end date.');
      const fromMs = sastDayStart(q.from);
      const toMs = sastDayStart(q.to) + 86400000;
      if (toMs - fromMs > 366 * 86400000) throw new ValidationError('Choose a range of one year or less.');
      where.push('o.updated_at >= ? AND o.updated_at < ?');
      params.push(fromMs, toMs);
    }
    const total = db.prepare(`SELECT COUNT(*) AS n FROM orders o WHERE ${where.join(' AND ')}`).get(...params).n;
    const rows = db.prepare(`
      SELECT o.reference, o.patient_name, o.file_number, o.received_at, o.status, o.collection_date, o.service_area,
             o.delay_reason, o.cancel_reason, o.updated_at, ${READY_AT_SQL} AS ready_at,
             (SELECT u.display_name FROM order_events e JOIN users u ON u.id = e.user_id
              WHERE e.order_id = o.id AND e.kind = 'status' AND e.to_status = 'cancelled' ORDER BY e.at DESC LIMIT 1) AS cancelled_by
      FROM orders o WHERE ${where.join(' AND ')}
      ORDER BY ${cancelled ? 'o.updated_at DESC, o.id DESC' : uncollected ? 'ready_at ASC, o.id ASC' : 'o.received_at ASC, o.id ASC'} LIMIT ? OFFSET ?`)
      .all(...params, pageSize, (p - 1) * pageSize);
    const cal = loadCalendar(db, req.user.pharmacy_id);
    const t = now();
    res.json({
      total, page: p, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)),
      rows: rows.map((o) => ({
        reference: o.reference,
        patient: maskedPatient(o.patient_name, o.file_number),
        receivedAt: o.received_at,
        status: o.status,
        statusLabel: STATUS_LABEL[o.status],
        collectionDate: o.collection_date,
        serviceArea: o.service_area,
        delayReason: o.delay_reason,
        // Working time so far, only while the order is still being worked on
        elapsedMinutes: ['to_prepare', 'preparing'].includes(o.status) ? minutes(workingMs(o.received_at, t, cal)) : null,
        readyAt: ON_SHELF.includes(o.status) ? o.ready_at : null,
        daysOnShelf: ON_SHELF.includes(o.status) && o.ready_at ? Math.floor((t - o.ready_at) / 86400000) : null,
        cancelledAt: o.status === 'cancelled' ? o.updated_at : null,
        cancelledBy: o.cancelled_by ?? null,
        cancelReason: o.cancel_reason,
      })),
    });
  });

  api.post('/orders', guard(), (req, res) => {
    const b = validate(req.body, {
      patientName: { type: 'string', required: true, min: 2, max: 100, label: 'Name and surname', pattern: /^[\p{L}\p{M}' .-]+$/u },
      patientDob: { type: 'date', required: true, label: 'Date of birth' },
      fileNumber: { type: 'string', max: 20, label: 'File number', pattern: /^[A-Za-z0-9 /-]+$/ },
      cellphone: { type: 'string', max: 20, label: 'Cellphone', pattern: /^\+?[0-9 ]{9,18}$/ },
      serviceArea: { type: 'string', oneOf: ['Chronic', 'Outpatient', 'Other'], label: 'Service area' },
      collectionDate: { type: 'date', label: 'Collection date' },
    });
    const t = now();
    if (b.patientDob > sastDate(t) || b.patientDob < '1900-01-01') throw new ValidationError('Date of birth is not valid.');
    if (b.collectionDate && b.collectionDate < sastDate(t)) throw new ValidationError('Collection date is in the past.');
    let reference;
    transaction(db, () => {
      for (let i = 0; ; i++) {
        reference = newReference();
        if (!db.prepare('SELECT 1 FROM orders WHERE reference = ?').get(reference)) break;
        if (i > 20) throw new Error('could not allocate reference');
      }
      const { lastInsertRowid: id } = db.prepare(`
        INSERT INTO orders (pharmacy_id, reference, patient_name, patient_dob, file_number, cellphone, service_area, collection_date, received_at, received_by, status, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'to_prepare', ?)`)
        .run(req.user.pharmacy_id, reference, b.patientName, b.patientDob, b.fileNumber, b.cellphone, b.serviceArea, b.collectionDate, t, req.user.id, t);
      db.prepare("INSERT INTO order_events (order_id, kind, from_status, to_status, at, user_id) VALUES (?, 'created', NULL, 'to_prepare', ?, ?)").run(id, t, req.user.id);
    });
    audit(req, 'order_created', reference);
    res.status(201).json({ reference });
  });

  api.get('/orders/:ref', guard(), (req, res) => {
    const o = findOrder(req, res, req.params.ref);
    if (!o) return;
    audit(req, 'order_viewed', o.reference);
    const events = db.prepare(`
      SELECT e.kind, e.from_status, e.to_status, e.at, e.note, u.display_name
      FROM order_events e JOIN users u ON u.id = e.user_id WHERE e.order_id = ? ORDER BY e.at ASC, e.id ASC`).all(o.id);
    const facts = delayFacts(db, o, now());
    res.json({
      reference: o.reference,
      patient: { name: o.patient_name, dob: o.patient_dob, fileNumber: o.file_number, cellphone: o.cellphone },
      serviceArea: o.service_area,
      collectionDate: o.collection_date,
      receivedAt: o.received_at,
      status: o.status,
      statusLabel: STATUS_LABEL[o.status],
      delayReason: o.delay_reason,
      cancelReason: o.cancel_reason,
      targetMinutes: minutes(facts.targetMs),
      elapsedMinutes: minutes(facts.elapsedMs),
      overMinutes: minutes(facts.overMs),
      delayed: facts.delayed,
      nextStatuses: TRANSITIONS[o.status].map((s) => ({ status: s, label: STATUS_LABEL[s] })),
      history: events.map((e) => ({
        at: e.at,
        by: e.display_name,
        action: e.kind === 'created' ? 'Order recorded (To prepare)'
          : e.kind === 'delay_reason' ? (e.note ? 'Reason for delay recorded' : 'Reason for delay cleared')
          : `${STATUS_LABEL[e.from_status]} → ${STATUS_LABEL[e.to_status]}`,
        note: e.note,
      })),
    });
  });

  api.post('/orders/:ref/status', guard(), (req, res) => {
    const o = findOrder(req, res, req.params.ref);
    if (!o) return;
    const b = validate(req.body, {
      from: { type: 'string', required: true, oneOf: Object.keys(TRANSITIONS) },
      to: { type: 'string', required: true, oneOf: Object.keys(TRANSITIONS) },
      reason: { type: 'string', max: 200, label: 'Reason' },
    });
    if (!TRANSITIONS[b.from].includes(b.to)) {
      audit(req, 'status_change_rejected', `${o.reference} ${b.from}->${b.to}`);
      return res.status(400).json({ error: 'That status change is not allowed.' });
    }
    if (b.to === 'cancelled' && (!b.reason || b.reason.length < 3)) throw new ValidationError('Give a reason for cancelling.');
    const t = now();
    const changed = transaction(db, () => {
      const r = db.prepare(`UPDATE orders SET status = ?, cancel_reason = CASE WHEN ? = 'cancelled' THEN ? ELSE cancel_reason END, updated_at = ?
        WHERE id = ? AND pharmacy_id = ? AND status = ?`).run(b.to, b.to, b.reason, t, o.id, req.user.pharmacy_id, b.from);
      if (r.changes !== 1) return false;
      db.prepare("INSERT INTO order_events (order_id, kind, from_status, to_status, at, user_id, note) VALUES (?, 'status', ?, ?, ?, ?, ?)")
        .run(o.id, b.from, b.to, t, req.user.id, b.to === 'cancelled' ? b.reason : null);
      return true;
    });
    if (!changed) return res.status(409).json({ error: 'Someone else has already changed this order. Reload to see its status.' });
    audit(req, 'order_status_changed', `${o.reference} ${b.from}->${b.to}`);
    res.json({ ok: true, status: b.to });
  });

  api.post('/orders/:ref/delay-reason', guard(), (req, res) => {
    const o = findOrder(req, res, req.params.ref);
    if (!o) return;
    const { reason } = validate(req.body, { reason: { type: 'string', max: 300, label: 'Reason for delay' } });
    if (!['to_prepare', 'preparing', 'ready', 'not_collected'].includes(o.status)) {
      return res.status(400).json({ error: 'This order is closed.' });
    }
    const t = now();
    transaction(db, () => {
      db.prepare('UPDATE orders SET delay_reason = ?, updated_at = ? WHERE id = ?').run(reason, t, o.id);
      db.prepare("INSERT INTO order_events (order_id, kind, at, user_id, note) VALUES (?, 'delay_reason', ?, ?, ?)").run(o.id, t, req.user.id, reason);
    });
    audit(req, 'delay_reason_updated', o.reference);
    res.json({ ok: true });
  });

  // ---------- settings ----------
  api.get('/settings', guard(), (req, res) => {
    const s = db.prepare('SELECT * FROM settings WHERE pharmacy_id = ?').get(req.user.pharmacy_id);
    const holidays = db.prepare('SELECT day, name FROM holidays WHERE pharmacy_id = ? ORDER BY day').all(req.user.pharmacy_id);
    res.json({
      targetMinutes: s.target_minutes,
      open: hhmm(s.open_minute),
      close: hhmm(s.close_minute),
      workDays: s.work_days.split(',').filter(Boolean).map(Number),
      holidays,
      canEdit: ROLES[req.user.role] >= ROLES.manager,
    });
  });

  api.post('/settings', guard({ minRole: 'manager' }), (req, res) => {
    const b = validate(req.body, {
      targetMinutes: { type: 'int', required: true, min: 30, max: 43200, label: 'Processing target' },
      open: { type: 'string', required: true, max: 5, label: 'Opening time' },
      close: { type: 'string', required: true, max: 5, label: 'Closing time' },
      workDays: { type: 'array', required: true, max: 7, label: 'Working days' },
      holidays: { type: 'array', max: 80, label: 'Public holidays' }, // optional: the built-in list stays when not sent
    });
    const open = toMinute(b.open);
    const close = toMinute(b.close);
    if (open == null || close == null || open >= close) throw new ValidationError('Opening time must be before closing time.');
    const days = [...new Set(b.workDays)];
    if (!days.length || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new ValidationError('Choose at least one working day.');
    const holidays = b.holidays == null ? null : b.holidays.map((h) => validate(h, {
      day: { type: 'date', required: true, label: 'Holiday date' },
      name: { type: 'string', required: true, max: 60, label: 'Holiday name' },
    }));
    const before = db.prepare('SELECT target_minutes, open_minute, close_minute, work_days FROM settings WHERE pharmacy_id = ?').get(req.user.pharmacy_id);
    transaction(db, () => {
      db.prepare('UPDATE settings SET target_minutes = ?, open_minute = ?, close_minute = ?, work_days = ?, updated_by = ?, updated_at = ? WHERE pharmacy_id = ?')
        .run(b.targetMinutes, open, close, days.sort().join(','), req.user.id, now(), req.user.pharmacy_id);
      if (holidays) {
        db.prepare('DELETE FROM holidays WHERE pharmacy_id = ?').run(req.user.pharmacy_id);
        const add = db.prepare('INSERT OR REPLACE INTO holidays (pharmacy_id, day, name) VALUES (?, ?, ?)');
        for (const h of holidays) add.run(req.user.pharmacy_id, h.day, h.name);
      }
    });
    audit(req, 'settings_changed', `target ${before.target_minutes ?? 'unset'}->${b.targetMinutes} min; hours ${b.open}-${b.close}; days ${days.join(',')}${holidays ? `; ${holidays.length} holidays` : ''}`);
    res.json({ ok: true });
  });

  // ---------- users (admin) ----------
  api.get('/users', guard({ minRole: 'admin' }), (req, res) => {
    const rows = db.prepare('SELECT id, username, display_name, role, active, totp_enabled, locked_until FROM users WHERE pharmacy_id = ? ORDER BY display_name').all(req.user.pharmacy_id);
    res.json({
      rows: rows.map((u) => ({
        id: u.id, username: u.username, name: u.display_name, role: u.role, active: !!u.active,
        twoStep: !!u.totp_enabled, locked: !!(u.locked_until && u.locked_until > now()), isYou: u.id === req.user.id,
      })),
    });
  });

  api.post('/users', guard({ minRole: 'admin' }), async (req, res) => {
    const b = validate(req.body, {
      username: { type: 'string', required: true, min: 3, max: 40, pattern: /^[A-Za-z0-9._-]+$/, label: 'Username' },
      name: { type: 'string', required: true, min: 2, max: 80, label: 'Name' },
      role: { type: 'string', required: true, oneOf: ['staff', 'manager', 'admin'], label: 'Role' },
      password: { type: 'string', required: true, min: 10, max: 200, label: 'Password' },
    });
    if (db.prepare('SELECT 1 FROM users WHERE username = ?').get(b.username)) return res.status(409).json({ error: 'That username is taken.' });
    const hash = await hashPassword(b.password);
    const { lastInsertRowid } = db.prepare('INSERT INTO users (pharmacy_id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(req.user.pharmacy_id, b.username, b.name, hash, b.role, now());
    audit(req, 'user_created', `user ${lastInsertRowid} role ${b.role}`);
    res.status(201).json({ id: Number(lastInsertRowid) });
  });

  api.post('/users/:id', guard({ minRole: 'admin' }), async (req, res) => {
    const { id } = validate({ id: req.params.id }, { id: { type: 'int', required: true, min: 1 } });
    const target = db.prepare('SELECT * FROM users WHERE id = ? AND pharmacy_id = ?').get(id, req.user.pharmacy_id);
    if (!target) return res.status(404).json({ error: 'User not found.' });
    const b = validate(req.body, {
      role: { type: 'string', oneOf: ['staff', 'manager', 'admin'], label: 'Role' },
      active: { type: 'bool', label: 'Active' },
      password: { type: 'string', min: 10, max: 200, label: 'New password' },
      unlock: { type: 'bool' },
      resetTwoStep: { type: 'bool' },
    });
    if (target.id === req.user.id && (b.role != null || b.active != null || b.resetTwoStep)) {
      audit(req, 'authorization_denied', 'tried to change own role, status or two-step');
      return res.status(403).json({ error: 'You cannot change your own role, status or two-step sign-in here.' });
    }
    const losingAdmin = target.role === 'admin' && ((b.role && b.role !== 'admin') || b.active === false);
    if (losingAdmin) {
      const admins = db.prepare("SELECT COUNT(*) AS n FROM users WHERE pharmacy_id = ? AND role = 'admin' AND active = 1").get(req.user.pharmacy_id).n;
      if (admins <= 1) return res.status(400).json({ error: 'There must be at least one active admin.' });
    }
    const hash = b.password ? await hashPassword(b.password) : null;
    const changes = [];
    transaction(db, () => {
      if (b.role && b.role !== target.role) {
        db.prepare('UPDATE users SET role = ? WHERE id = ?').run(b.role, id);
        changes.push(['role_changed', `user ${id} ${target.role}->${b.role}`]);
      }
      if (b.active != null && b.active !== !!target.active) {
        db.prepare('UPDATE users SET active = ? WHERE id = ?').run(b.active ? 1 : 0, id);
        changes.push([b.active ? 'user_activated' : 'user_deactivated', `user ${id}`]);
      }
      if (hash) {
        db.prepare('UPDATE users SET password_hash = ?, failed_logins = 0, locked_until = NULL WHERE id = ?').run(hash, id);
        changes.push(['password_reset_by_admin', `user ${id}`]);
      }
      if (b.unlock) {
        db.prepare('UPDATE users SET failed_logins = 0, locked_until = NULL WHERE id = ?').run(id);
        changes.push(['user_unlocked', `user ${id}`]);
      }
      if (b.resetTwoStep) {
        db.prepare('UPDATE users SET totp_secret = NULL, totp_enabled = 0, totp_last_step = 0 WHERE id = ?').run(id);
        changes.push(['mfa_reset_by_admin', `user ${id}`]);
      }
      // Any change to someone's access signs them out everywhere.
      if (changes.length) db.prepare('DELETE FROM sessions WHERE user_id = ?').run(id);
    });
    for (const [event, detail] of changes) audit(req, event, detail);
    res.json({ ok: true });
  });

  // ---------- audit log (manager, admin) ----------
  api.get('/audit', guard({ minRole: 'manager' }), (req, res) => {
    validate(req.query, { page: { type: 'int', min: 1, max: 100000 }, pageSize: { type: 'int', min: 1, max: PAGE_MAX } });
    const { page: p, pageSize } = page(req.query);
    const pid = req.user.pharmacy_id;
    const total = db.prepare('SELECT COUNT(*) AS n FROM audit_log WHERE pharmacy_id = ?').get(pid).n;
    const rows = db.prepare(`SELECT a.at, a.event, a.detail, a.ip, u.display_name FROM audit_log a LEFT JOIN users u ON u.id = a.user_id
      WHERE a.pharmacy_id = ? ORDER BY a.id DESC LIMIT ? OFFSET ?`).all(pid, pageSize, (p - 1) * pageSize);
    audit(req, 'audit_log_viewed', `page ${p}`);
    res.json({
      total, page: p, pageSize, pages: Math.max(1, Math.ceil(total / pageSize)),
      rows: rows.map((r) => ({ at: r.at, user: r.display_name ?? '—', event: r.event, detail: r.detail, ip: req.user.role === 'admin' ? r.ip : undefined })),
    });
  });

  api.use((req, res) => res.status(404).json({ error: 'Not found.' }));

  // ---------- screens ----------
  app.use(express.static(PUBLIC_DIR, {
    dotfiles: 'deny',
    index: 'index.html',
    setHeaders: (res, file) => res.set('Cache-Control', file.endsWith('.html') ? 'no-store' : 'no-cache'),
  }));
  app.use((req, res) => res.status(404).type('text/plain').send('Not found.'));

  // ---------- errors: never leak stack traces or internals ----------
  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err.type === 'entity.parse.failed') return res.status(400).json({ error: 'Invalid request.' });
    if (err.type === 'entity.too.large') return res.status(413).json({ error: 'Request too large.' });
    if (err instanceof ValidationError || err instanceof RangeError || err instanceof HttpError) {
      return res.status(err.status ?? 400).json({ error: err.message });
    }
    console.error(`[${new Date(now()).toISOString()}] ${req.method} ${req.path}: ${err.message}`);
    res.status(500).json({ error: 'Something went wrong. Try again, and tell your manager if it keeps happening.' });
  });

  return app;
}

export { isRealIsoDate };
