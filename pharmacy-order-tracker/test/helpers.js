// Test harness: in-memory database, controllable server clock, and a cookie-keeping HTTP client.
import { openDb } from '../src/db.js';
import { createApp } from '../src/app.js';
import { createPharmacy, createUser } from '../src/setup.js';
import { hotp, totpStep } from '../src/security.js';

export const PW = 'correct-horse-battery';
// Monday 7 December 2026, 10:00 SAST (08:00 UTC)
export const MONDAY_10AM = Date.parse('2026-12-07T08:00:00Z');
export const H = 3600 * 1000;
export const MIN = 60 * 1000;

export async function startTestApp({ requireMfa = false } = {}) {
  const db = openDb(':memory:');
  const clock = { t: MONDAY_10AM };
  const app = createApp({ db, now: () => clock.t, requireMfa });
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const a = createPharmacy(db, 'Pharmacy A');
  const b = createPharmacy(db, 'Pharmacy B');
  db.prepare('UPDATE settings SET target_minutes = 240 WHERE pharmacy_id IN (?, ?)').run(a, b);
  const users = {};
  for (const [username, pharmacyId, role] of [
    ['a.staff', a, 'staff'], ['a.staff2', a, 'staff'], ['a.manager', a, 'manager'], ['a.admin', a, 'admin'], ['b.staff', b, 'staff'], ['b.admin', b, 'admin'],
  ]) users[username] = await createUser(db, { pharmacyId, username, displayName: username, password: PW, role });
  return {
    db, clock, base, pharmacies: { a, b }, users,
    // autoRelogin: for tests that jump the clock by hours (which correctly ends idle sessions).
    client: (opts = {}) => new Client(base, opts.autoRelogin ? clock : null),
    advance: (ms) => { clock.t += ms; },
    close: () => new Promise((r) => server.close(r)),
  };
}

export class Client {
  constructor(base, clock = null) {
    this.base = base;
    this.cookie = null;
    this.csrf = null;
    this.clock = clock;
    this.creds = null;
    this.lastAt = null;
  }
  async req(method, path, body, headers = {}) {
    if (this.clock && this.creds && path !== '/api/login' && Math.abs(this.clock.t - this.lastAt) > 10 * 60 * 1000) {
      await this.login(...this.creds);
    }
    if (this.clock) this.lastAt = this.clock.t;
    const h = { Accept: 'application/json', ...headers };
    if (this.cookie) h.Cookie = `pot_sid=${this.cookie}`;
    if (method === 'POST') {
      h['Content-Type'] ??= 'application/json';
      if (this.csrf && !('X-CSRF-Token' in headers)) h['X-CSRF-Token'] = this.csrf;
    }
    const res = await fetch(this.base + path, { method, headers: h, body: method === 'POST' ? (typeof body === 'string' ? body : JSON.stringify(body ?? {})) : undefined });
    for (const c of res.headers.getSetCookie()) {
      const m = /^pot_sid=([^;]*)/.exec(c);
      if (m) this.cookie = m[1] || null;
    }
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* not JSON */ }
    return { status: res.status, json, text, headers: res.headers };
  }
  get(path) { return this.req('GET', path); }
  post(path, body, headers) { return this.req('POST', path, body, headers); }
  async refreshCsrf() {
    const r = await this.get('/api/session');
    this.csrf = r.json?.csrf ?? null;
    return r;
  }
  async login(username, password = PW) {
    this.creds = [username, password];
    const r = await this.post('/api/login', { username, password });
    if (r.status === 200) await this.refreshCsrf();
    return r;
  }
}

export const codeFor = (secret, nowMs, offsetSteps = 0) => hotp(secret, totpStep(nowMs) + offsetSteps);

export async function createOrder(client, fields = {}) {
  const r = await client.post('/api/orders', { patientName: 'Thandi Nkosi', patientDob: '1968-04-14', fileNumber: '204517', ...fields });
  if (r.status !== 201) throw new Error(`create failed ${r.status} ${r.text}`);
  return r.json.reference;
}

export async function move(client, ref, from, to, reason) {
  return client.post(`/api/orders/${ref}/status`, { from, to, reason });
}
