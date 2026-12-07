// Adds about six months of FICTIONAL completed orders to the demo pharmacy, so the Performance trend has data.
// Processing times improve over time (slower in June, faster by December) to show what tracking looks like.
// Only works on the demo database, never in production, and only once.
// Usage: npm run demo-history
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb, transaction } from '../src/db.js';
import { newReference } from '../src/security.js';
import { loadCalendar } from '../src/orders-core.js';
import { sastMidnight, SAST_OFFSET_MS } from '../src/workhours.js';

if (process.env.NODE_ENV === 'production') {
  console.error('Demo data is not allowed in production.');
  process.exit(1);
}
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const db = openDb(process.env.DB_FILE ?? path.join(root, 'data', 'tracker.db'));
const demo = db.prepare("SELECT id FROM pharmacies WHERE name = 'Demo Hospital Pharmacy (fictional)'").get();
if (!demo) {
  console.error('No demo pharmacy found. Run "npm run seed-demo" on a new database first.');
  process.exit(1);
}
// --this-week adds only this morning's orders (for a database that already has the history).
const thisWeekOnly = process.argv.includes('--this-week');
const marker = thisWeekOnly ? 'demo_this_week_added' : 'demo_history_added';
if (db.prepare('SELECT 1 FROM audit_log WHERE event = ? AND pharmacy_id = ?').get(marker, demo.id)) {
  console.error('This demo data has already been added to this database.');
  process.exit(1);
}
const staffIds = db.prepare('SELECT id FROM users WHERE pharmacy_id = ? AND active = 1').all(demo.id).map((r) => r.id);
const cal = loadCalendar(db, demo.id);

// Repeatable random numbers, so every run gives the same demo history.
let seed = 20261207;
const rand = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296);
const pick = (a) => a[Math.floor(rand() * a.length)];
const between = (a, b) => a + rand() * (b - a);

const DAY = 86400000;
const MIN = 60000;
const isWorkingDay = (dayStart) => {
  const d = new Date(dayStart + SAST_OFFSET_MS);
  return cal.days.has(d.getUTCDay()) && !cal.holidays.has(d.toISOString().slice(0, 10));
};
/** Adds working time to a moment, skipping nights, weekends and public holidays. */
function addWorkingMs(start, ms) {
  let day = sastMidnight(start);
  let t = start;
  for (let guard = 0; guard < 400; guard++, day += DAY) {
    if (!isWorkingDay(day)) continue;
    const open = day + cal.open * MIN, close = day + cal.close * MIN;
    const from = Math.max(t, open);
    if (from < close) {
      if (from + ms <= close) return from + ms;
      ms -= close - from;
    }
    t = day + DAY;
  }
  return t;
}

const FIRST = ['Thabo', 'Lerato', 'Sipho', 'Ayanda', 'Nomvula', 'Pieter', 'Fatima', 'Kagiso', 'Zinhle', 'Johan', 'Precious', 'Mpho', 'Naledi', 'Bongani', 'Anele', 'Grace', 'Tshepo', 'Refilwe', 'Andile', 'Lindiwe'];
const LAST = ['Mokoena', 'Dlamini', 'Nkosi', 'Botha', 'Khumalo', 'Ndlovu', 'Naidoo', 'Molefe', 'Zulu', 'Mahlangu', 'Pillay', 'van der Merwe', 'Mthembu', 'Sithole', 'Mabaso'];

const now = Date.now();
const firstMonday = (() => { // Monday 26 weeks ago
  const today = sastMidnight(now);
  const dow = new Date(today + SAST_OFFSET_MS).getUTCDay();
  return today - ((dow + 6) % 7) * DAY - 26 * 7 * DAY;
})();

const insOrder = db.prepare(`INSERT INTO orders (pharmacy_id, reference, patient_name, patient_dob, file_number, cellphone, service_area, received_at, received_by, status, cancel_reason, updated_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
const insEvent = db.prepare('INSERT INTO order_events (order_id, kind, from_status, to_status, at, user_id, note) VALUES (?, ?, ?, ?, ?, ?, ?)');
let added = 0, cancelled = 0;

transaction(db, () => {
  for (let w = thisWeekOnly ? 26 : 0; w <= 26; w++) { // 26 = the current week, up to now
    const inCurrentWeek = w === 26;
    // Typical processing time falls from about 4 h 30 min in June to about 1 h 20 min by December.
    const typical = 270 - w * 7.5;
    const perWeek = inCurrentWeek ? 8 : Math.round(between(9, 16));
    for (let i = 0; i < perWeek; i++) {
      // In the current week, use only today (orders received early this morning).
      const day = firstMonday + w * 7 * DAY + (inCurrentWeek ? 0 : Math.floor(rand() * 5) * DAY);
      if (!isWorkingDay(day)) continue;
      const received = day + cal.open * MIN + Math.floor(between(0, (inCurrentWeek ? 150 : cal.close - cal.open - 45) * MIN));
      if (received > now - 2 * 3600000) continue;
      // Skewed spread: most near typical, a few much slower.
      const minutes = Math.max(8, Math.round(typical * (rand() < 0.12 ? between(1.6, 2.6) : between(0.35, 1.25))));
      const ready = addWorkingMs(received, minutes * MIN);
      if (ready > now - 30 * MIN) continue;
      const staff = pick(staffIds);
      const name = `${pick(FIRST)} ${pick(LAST)}`;
      const dob = `${Math.floor(between(1940, 2004))}-${String(Math.floor(between(1, 13))).padStart(2, '0')}-${String(Math.floor(between(1, 29))).padStart(2, '0')}`;
      const file = String(Math.floor(between(100000, 499999)));
      const cancel = rand() < 0.04;
      const collected = Math.min(ready + Math.floor(between(0.2, 3)) * DAY + 2 * 3600000, now - 10 * MIN);
      const status = cancel ? 'cancelled' : 'collected';
      const { lastInsertRowid: id } = insOrder.run(demo.id, newReference(), name, dob, file, '082 555 0100', pick(['Chronic', 'Chronic', 'Outpatient']),
        received, staff, status, cancel ? 'Patient asked to cancel' : null, cancel ? received + 3600000 : collected);
      insEvent.run(id, 'created', null, 'to_prepare', received, staff, null);
      if (cancel) {
        insEvent.run(id, 'status', 'to_prepare', 'cancelled', received + 3600000, staff, 'Patient asked to cancel');
        cancelled++;
        continue;
      }
      const startPrep = addWorkingMs(received, Math.floor(minutes * 0.3) * MIN);
      insEvent.run(id, 'status', 'to_prepare', 'preparing', startPrep, staff, null);
      insEvent.run(id, 'status', 'preparing', 'ready', ready, staff, null);
      insEvent.run(id, 'status', 'ready', 'collected', Math.max(collected, ready + MIN), staff, null);
      added++;
    }
  }
  db.prepare('INSERT INTO audit_log (at, user_id, pharmacy_id, event, detail) VALUES (?, NULL, ?, ?, ?)')
    .run(now, demo.id, marker, `${added} completed and ${cancelled} cancelled fictional orders`);
});

console.log(`Added ${added} fictional completed orders and ${cancelled} cancelled ones over the last 26 weeks to the demo pharmacy.`);
