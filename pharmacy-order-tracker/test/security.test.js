// Security tests, numbered to match Part 9 of the brief.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startTestApp, createOrder, move, codeFor, PW, MIN, H } from './helpers.js';
import { createApp } from '../src/app.js';

async function withApp(opts, fn) {
  const t = await startTestApp(opts);
  try { await fn(t); } finally { await t.close(); }
}

test('1. Unauthenticated requests to protected APIs are refused', () => withApp({}, async (t) => {
  const c = t.client();
  for (const p of ['/api/dashboard', '/api/delayed', '/api/orders', '/api/orders/ABCDEF', '/api/settings', '/api/users', '/api/audit', '/api/mfa/setup']) {
    assert.equal((await c.get(p)).status, 401, p);
  }
  for (const p of ['/api/orders', '/api/orders/ABCDEF/status', '/api/settings', '/api/users', '/api/password']) {
    assert.equal((await c.post(p, {})).status, 401, p);
  }
  const logged = t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'unauthenticated_request'").get().n;
  assert.ok(logged >= 5);
}));

test('2 and 3. Staff cannot see or change another pharmacy\'s orders (patients do not sign in to this app)', () => withApp({}, async (t) => {
  const a = t.client({ autoRelogin: true }); await a.login('a.staff');
  const b = t.client({ autoRelogin: true }); await b.login('b.staff');
  const ref = await createOrder(a);
  t.advance(5 * H);
  assert.equal((await b.get(`/api/orders/${ref}`)).status, 404);
  assert.equal((await move(b, ref, 'to_prepare', 'preparing')).status, 404);
  assert.equal((await b.post(`/api/orders/${ref}/delay-reason`, { reason: 'x' })).status, 404);
  assert.equal((await b.get('/api/orders')).json.total, 0);
  assert.equal((await b.get('/api/delayed')).json.total, 0);
  assert.equal((await b.get('/api/dashboard')).json.toPrepare, 0);
  assert.equal((await a.get('/api/delayed')).json.total, 1);
  // Admin of pharmacy B cannot manage pharmacy A users.
  const badmin = t.client(); await badmin.login('b.admin');
  assert.equal((await badmin.post(`/api/users/${t.users['a.staff']}`, { active: false })).status, 404);
  assert.ok(!(await badmin.get('/api/users')).json.rows.some((u) => u.username.startsWith('a.')));
}));

test('4. Users cannot raise their own permissions', () => withApp({}, async (t) => {
  const s = t.client(); await s.login('a.staff');
  assert.equal((await s.post('/api/users', { username: 'evil', name: 'Evil', role: 'admin', password: 'longpassword1' })).status, 403);
  assert.equal((await s.post(`/api/users/${t.users['a.staff']}`, { role: 'admin' })).status, 403);
  assert.equal((await s.post('/api/settings', { targetMinutes: 30, open: '07:00', close: '16:00', workDays: [1], holidays: [] })).status, 403);
  assert.equal((await s.get('/api/audit')).status, 403);
  // Extra fields such as role or pharmacy are rejected, not trusted.
  assert.equal((await s.post('/api/orders', { patientName: 'Ann Lee', patientDob: '1970-01-01', pharmacy_id: 2 })).status, 400);
  assert.equal((await s.post('/api/login', { username: 'a.staff', password: PW, role: 'admin' })).status, 400);
  const m = t.client(); await m.login('a.manager');
  assert.equal((await m.post(`/api/users/${t.users['a.manager']}`, { role: 'admin' })).status, 403);
  const ad = t.client(); await ad.login('a.admin');
  assert.equal((await ad.post(`/api/users/${t.users['a.admin']}`, { role: 'staff' })).status, 403, 'admin cannot change own role');
  assert.equal(t.db.prepare('SELECT role FROM users WHERE id = ?').get(t.users['a.staff']).role, 'staff');
  assert.ok(t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'authorization_denied'").get().n >= 4);
}));

test('5. Guessed or changed order references reveal nothing, and repeated guessing is blocked', () => withApp({}, async (t) => {
  const s = t.client(); await s.login('a.staff');
  await createOrder(s);
  for (const ref of ['AAAAAA', '../../x', '1 OR 1', 'abcdef'.repeat(5)]) {
    assert.equal((await s.get(`/api/orders/${encodeURIComponent(ref)}`)).status, 404);
  }
  let last;
  for (let i = 0; i < 15; i++) last = await s.get('/api/orders/ZZZZZ' + (i % 9 + 1));
  assert.equal(last.status, 429);
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'enumeration_suspected'").get().n, 1);
  // References are random, not counting up.
  const refs = [];
  for (let i = 0; i < 5; i++) refs.push(await createOrder(s));
  assert.equal(new Set(refs).size, 5);
  assert.ok(refs.every((r) => /^[A-Z0-9]{6}$/.test(r)));
}));

test('6. Status changes outside the allowed workflow are rejected', () => withApp({}, async (t) => {
  const s = t.client(); await s.login('a.staff');
  const ref = await createOrder(s);
  assert.equal((await move(s, ref, 'to_prepare', 'collected')).status, 400);
  assert.equal((await move(s, ref, 'to_prepare', 'ready')).status, 400);
  assert.equal((await move(s, ref, 'to_prepare', 'nonsense')).status, 400);
  assert.equal((await move(s, ref, 'to_prepare', 'cancelled')).status, 400, 'cancel needs a reason');
  assert.equal((await move(s, ref, 'preparing', 'ready')).status, 409, 'stale "from" status is refused');
  assert.equal((await move(s, ref, 'to_prepare', 'preparing')).status, 200);
  assert.equal((await move(s, ref, 'to_prepare', 'preparing')).status, 409, 'second identical change is refused');
  assert.equal((await move(s, ref, 'preparing', 'ready')).status, 200);
  assert.equal((await move(s, ref, 'ready', 'collected')).status, 200);
  assert.equal((await move(s, ref, 'collected', 'cancelled')).status, 400, 'closed orders cannot change');
  const hist = (await s.get(`/api/orders/${ref}`)).json.history;
  assert.deepEqual(hist.map((h) => h.action), ['Order recorded (To prepare)', 'To prepare → Preparing', 'Preparing → Ready for collection', 'Ready for collection → Collected']);
}));

test('7. SQL injection attempts are handled safely', () => withApp({}, async (t) => {
  const s = t.client();
  assert.equal((await s.post('/api/login', { username: "a.admin' --", password: 'x' })).status, 401);
  assert.equal((await s.post('/api/login', { username: "' OR '1'='1", password: "' OR '1'='1" })).status, 401);
  await s.login('a.staff');
  const ref = await createOrder(s);
  assert.equal((await s.get("/api/delayed?q=%27%20OR%201%3D1--")).status, 400);
  assert.equal((await s.get("/api/orders?q=%25")).status, 400, 'LIKE wildcards are not accepted');
  assert.equal((await s.post('/api/orders', { patientName: "x'); DROP TABLE orders;--", patientDob: '1970-01-01' })).status, 400);
  // Text with quotes is stored as data, not run as SQL.
  const r = await s.post(`/api/orders/${ref}/delay-reason`, { reason: "Robert'); DROP TABLE orders;--" });
  assert.equal(r.status, 200);
  assert.equal((await s.get(`/api/orders/${ref}`)).json.delayReason, "Robert'); DROP TABLE orders;--");
  assert.ok(t.db.prepare('SELECT COUNT(*) AS n FROM orders').get().n >= 1);
  assert.equal((await s.post('/api/orders', { patientName: "Sinéad O'Brien-Nkosi", patientDob: '1970-01-01' })).status, 201, "real names with ' and - still work");
}));

test('8. Cross-site scripting attempts are handled safely', () => withApp({}, async (t) => {
  const s = t.client(); await s.login('a.staff');
  assert.equal((await s.post('/api/orders', { patientName: '<script>alert(1)</script>', patientDob: '1970-01-01' })).status, 400);
  const ref = await createOrder(s);
  const payload = '<img src=x onerror=alert(1)>';
  await s.post(`/api/orders/${ref}/delay-reason`, { reason: payload });
  const r = await s.get(`/api/orders/${ref}`);
  assert.equal(r.json.delayReason, payload, 'stored as plain text');
  assert.match(r.headers.get('content-type'), /application\/json/);
  const page = await fetch(t.base + '/');
  const csp = page.headers.get('content-security-policy');
  assert.match(csp, /script-src 'self'/);
  assert.doesNotMatch(csp, /unsafe-inline|unsafe-eval/);
  // The screens never insert data as HTML.
  const js = fs.readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
  assert.doesNotMatch(js, /innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(/);
}));

test('9. CSRF protections reject forged requests', () => withApp({}, async (t) => {
  const s = t.client(); await s.login('a.staff');
  const ref = await createOrder(s);
  assert.equal((await s.post(`/api/orders/${ref}/status`, { from: 'to_prepare', to: 'preparing' }, { 'X-CSRF-Token': '' })).status, 403);
  assert.equal((await s.post(`/api/orders/${ref}/status`, { from: 'to_prepare', to: 'preparing' }, { 'X-CSRF-Token': 'wrong-token' })).status, 403);
  assert.equal((await s.post(`/api/orders/${ref}/status`, { from: 'to_prepare', to: 'preparing' }, { Origin: 'https://evil.example' })).status, 403);
  assert.equal((await s.post(`/api/orders/${ref}/status`, { from: 'to_prepare', to: 'preparing' }, { 'Sec-Fetch-Site': 'cross-site' })).status, 403);
  assert.equal((await s.post(`/api/orders/${ref}/status`, 'from=to_prepare&to=preparing', { 'Content-Type': 'application/x-www-form-urlencoded' })).status, 415);
  assert.equal((await s.get(`/api/orders/${ref}`)).json.status, 'to_prepare', 'nothing changed');
  // The cookie cannot be sent by other sites or read by scripts.
  const c = t.client();
  const res = await fetch(t.base + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: 'a.staff', password: PW }) });
  const cookie = res.headers.getSetCookie()[0];
  assert.match(cookie, /HttpOnly/);
  assert.match(cookie, /SameSite=Strict/);
  void c;
}));

test('10. Rate limits and lockout stop password guessing', () => withApp({}, async (t) => {
  const c = t.client();
  for (let i = 0; i < 5; i++) assert.equal((await c.post('/api/login', { username: 'a.staff', password: 'wrong-password' })).status, 401);
  assert.equal((await c.login('a.staff')).status, 401, 'locked: even the right password is refused');
  assert.equal(t.db.prepare("SELECT COUNT(*) AS n FROM audit_log WHERE event = 'account_locked'").get().n, 1);
  t.advance(16 * MIN);
  assert.equal((await c.login('a.staff')).status, 200, 'unlocked after 15 minutes');
  // Per-username limit across many tries.
  const d = t.client();
  let r;
  for (let i = 0; i < 11; i++) r = await d.post('/api/login', { username: 'a.staff2', password: 'wrong' + i });
  assert.equal(r.status, 429);
  // The same message for unknown users and wrong passwords.
  const u1 = await t.client().post('/api/login', { username: 'nobody', password: 'x' });
  const u2 = await t.client().post('/api/login', { username: 'a.manager', password: 'x' });
  assert.equal(u1.json.error, u2.json.error);
}));

test('11. Bulk data extraction is limited', () => withApp({}, async (t) => {
  const s = t.client(); await s.login('a.staff');
  for (const p of ['/api/orders?pageSize=1000', '/api/delayed?pageSize=101', '/api/orders?pageSize=-1', '/api/orders?page=0']) {
    assert.equal((await s.get(p)).status, 400, p);
  }
  assert.equal((await s.get('/api/orders?pageSize=100')).status, 200);
  assert.equal((await s.get('/api/delayed?range=custom&from=2020-01-01&to=2026-12-07')).status, 400, 'custom range over a year refused');
  // Lists show a masked identifier, not the full name or date of birth.
  await createOrder(s);
  const row = (await s.get('/api/orders')).json.rows[0];
  assert.equal(row.patient, 'T.N. · …517');
  assert.ok(!JSON.stringify(row).includes('Thandi') && !JSON.stringify(row).includes('1968'));
  // Per-user request limit.
  let last;
  for (let i = 0; i < 301; i++) last = await s.get('/api/dashboard');
  assert.equal(last.status, 429);
}));

test('12. Responses do not expose secrets or internals', () => withApp({}, async (t) => {
  const ad = t.client(); await ad.login('a.admin');
  const bodies = [];
  for (const p of ['/api/session', '/api/users', '/api/settings', '/api/audit', '/api/dashboard']) {
    const r = await ad.get(p);
    bodies.push(r.text);
    assert.equal(r.headers.get('x-powered-by'), null);
    assert.equal(r.headers.get('cache-control'), 'no-store');
  }
  const all = bodies.join('\n');
  assert.doesNotMatch(all, /scrypt\$|password_hash|totp_secret|id_hash/);
  const bad = await ad.post('/api/orders', '{not json', {});
  assert.equal(bad.status, 400);
  assert.doesNotMatch(bad.text, /at .*\.js|SyntaxError|stack/);
  assert.equal((await ad.req('PUT', '/api/orders')).status, 405);
  assert.equal((await ad.req('DELETE', '/api/orders')).status, 405);
  assert.equal((await ad.get('/api/debug')).status, 404);
  assert.equal((await fetch(t.base + '/.env')).status, 404);
}));

test('13. Report and audit data are refused to people without the right role', () => withApp({}, async (t) => {
  const s = t.client(); await s.login('a.staff');
  assert.equal((await s.get('/api/audit')).status, 403);
  assert.equal((await s.get('/api/users')).status, 403);
  assert.equal((await s.get('/api/export')).status, 404, 'no bulk export endpoint exists');
  const m = t.client(); await m.login('a.manager');
  assert.equal((await m.get('/api/audit')).status, 200);
  assert.equal((await m.get('/api/audit')).json.rows[0].ip, undefined, 'only admins see IP addresses');
  assert.equal((await m.get('/api/users')).status, 403);
}));

test('14. Sessions expire, logout ends them, and a new session ID is issued at sign-in', () => withApp({}, async (t) => {
  const s = t.client();
  // Session fixation: a cookie set before sign-in is never kept.
  s.cookie = 'attacker-chosen-value';
  await s.login('a.staff');
  assert.notEqual(s.cookie, 'attacker-chosen-value');
  assert.equal((await s.get('/api/dashboard')).status, 200);
  t.advance(16 * MIN);
  const r = await s.get('/api/dashboard');
  assert.equal(r.status, 401, 'idle for 16 minutes');
  assert.match(r.json.error, /session ended/);
  // Absolute limit of 8 hours even when active.
  await s.login('a.staff');
  for (let i = 0; i < 48; i++) { t.advance(10 * MIN); await s.get('/api/session'); }
  assert.equal((await s.get('/api/dashboard')).status, 401, 'over 8 hours');
  // Logout removes the session on the server; the old cookie no longer works.
  await s.login('a.staff');
  const old = s.cookie;
  assert.equal((await s.post('/api/logout', {})).status, 200);
  s.cookie = old;
  assert.equal((await s.get('/api/dashboard')).status, 401);
  // Deactivating a user ends their sessions at once.
  const victim = t.client(); await victim.login('a.staff2');
  const ad = t.client(); await ad.login('a.admin');
  await ad.post(`/api/users/${t.users['a.staff2']}`, { active: false });
  assert.equal((await victim.get('/api/dashboard')).status, 401);
}));

test('15. Audit log records security events and cannot be changed', () => withApp({}, async (t) => {
  const s = t.client();
  await s.post('/api/login', { username: 'a.staff', password: 'nope' });
  await s.login('a.staff');
  const ref = await createOrder(s);
  await s.get(`/api/orders/${ref}`);
  await move(s, ref, 'to_prepare', 'preparing');
  await s.get('/api/users');
  const m = t.client(); await m.login('a.manager');
  await m.post('/api/settings', { targetMinutes: 300, open: '07:00', close: '16:00', workDays: [1, 2, 3, 4, 5], holidays: [] });
  const events = t.db.prepare('SELECT event, detail FROM audit_log').all();
  const names = new Set(events.map((e) => e.event));
  for (const e of ['login_failed', 'login_success', 'order_created', 'order_viewed', 'order_status_changed', 'authorization_denied', 'settings_changed']) {
    assert.ok(names.has(e), e);
  }
  const text = JSON.stringify(events);
  assert.ok(!text.includes(PW) && !text.includes('Thandi') && !text.includes('nope'), 'no passwords or patient names in the log');
  assert.throws(() => t.db.prepare('UPDATE audit_log SET event = ?').run('x'), /append-only/);
  assert.throws(() => t.db.prepare('DELETE FROM audit_log').run(), /append-only/);
  assert.throws(() => t.db.prepare('DELETE FROM order_events').run(), /append-only/);
}));

test('Two-step sign-in is required for managers and admins and cannot be replayed', () => withApp({ requireMfa: true }, async (t) => {
  const m = t.client();
  assert.equal((await m.login('a.manager')).json.mfa, 'setup');
  assert.equal((await m.get('/api/dashboard')).status, 401, 'no access before two-step setup');
  const { secret } = (await m.get('/api/mfa/setup')).json;
  assert.equal((await m.post('/api/mfa/enable', { code: '000000' })).status, 400);
  assert.equal((await m.post('/api/mfa/enable', { code: codeFor(secret, t.clock.t) })).status, 200);
  await m.refreshCsrf();
  assert.equal((await m.get('/api/dashboard')).status, 200);
  // Next sign-in asks for a code; the code just used cannot be reused.
  const m2 = t.client();
  assert.equal((await m2.login('a.manager')).json.mfa, 'code');
  assert.equal((await m2.get('/api/dashboard')).status, 401);
  assert.equal((await m2.post('/api/login/code', { code: codeFor(secret, t.clock.t) })).status, 401, 'replay refused');
  t.advance(30000);
  assert.equal((await m2.post('/api/login/code', { code: codeFor(secret, t.clock.t) })).status, 200);
  await m2.refreshCsrf();
  assert.equal((await m2.get('/api/dashboard')).status, 200);
  // Five wrong codes end the half-signed-in session.
  t.advance(6 * MIN); // start a fresh 5-minute limit window
  const m3 = t.client();
  await m3.login('a.manager');
  let r;
  for (let i = 0; i < 6; i++) r = await m3.post('/api/login/code', { code: '123456' });
  assert.equal(r.status, 429);
  assert.equal((await m3.get('/api/session')).status, 401);
  // Staff do not need it.
  assert.equal((await t.client().login('a.staff')).json.mfa, 'ok');
}));

test('Turning two-step on stops manager sessions that started while it was off', () => withApp({ requireMfa: false }, async (t) => {
  const m = t.client(); await m.login('a.manager');
  assert.equal((await m.get('/api/dashboard')).status, 200, 'two-step off: allowed');
  // Same database, app restarted with two-step required.
  const strict = createApp({ db: t.db, now: () => t.clock.t, requireMfa: true });
  const server = await new Promise((resolve) => { const s = strict.listen(0, '127.0.0.1', () => resolve(s)); });
  try {
    m.base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await m.get('/api/dashboard')).status, 401, 'old session must set up two-step first');
    assert.equal((await m.get('/api/session')).json.mfa, 'setup');
    assert.equal((await m.get('/api/mfa/setup')).status, 200);
    const s = t.client(); s.base = m.base; await s.login('a.staff');
    assert.equal((await s.get('/api/dashboard')).status, 200, 'staff are not affected');
  } finally { await new Promise((r) => server.close(r)); }
}));

test('Security headers are set', () => withApp({}, async (t) => {
  const r = await fetch(t.base + '/');
  assert.equal(r.headers.get('x-content-type-options'), 'nosniff');
  assert.equal(r.headers.get('x-frame-options'), 'DENY');
  assert.equal(r.headers.get('referrer-policy'), 'no-referrer');
  assert.match(r.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  assert.equal(r.headers.get('access-control-allow-origin'), null, 'no CORS');
  assert.equal(r.headers.get('x-powered-by'), null);
}));
