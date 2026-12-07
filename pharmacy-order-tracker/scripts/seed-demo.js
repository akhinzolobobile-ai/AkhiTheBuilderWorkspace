// Fills a NEW database with fictional demo data for trying the app. Refuses to run in production
// or on a database that already has pharmacies.
// Usage: npm run seed-demo
import path from 'node:path';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { createPharmacy, createUser } from '../src/setup.js';
import { newReference } from '../src/security.js';
import { sastMidnight } from '../src/workhours.js';

if (process.env.NODE_ENV === 'production') {
  console.error('Demo data is not allowed in production.');
  process.exit(1);
}
const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const db = openDb(process.env.DB_FILE ?? path.join(root, 'data', 'tracker.db'));
if (db.prepare('SELECT COUNT(*) AS n FROM pharmacies').get().n > 0) {
  console.error('This database already has data. Demo data only goes into a new, empty database.');
  process.exit(1);
}

const pw = () => crypto.randomBytes(9).toString('base64url');
const demo = createPharmacy(db, 'Demo Hospital Pharmacy (fictional)');
const other = createPharmacy(db, 'Other Demo Pharmacy (fictional)');
db.prepare('UPDATE settings SET target_minutes = 240 WHERE pharmacy_id = ?').run(demo); // 4 working hours, demo value only

const accounts = [
  { pharmacyId: demo, username: 'demo.admin', displayName: 'Demo Admin', role: 'admin' },
  { pharmacyId: demo, username: 'demo.manager', displayName: 'Demo Manager', role: 'manager' },
  { pharmacyId: demo, username: 'demo.staff', displayName: 'Lindiwe M. (demo)', role: 'staff' },
  { pharmacyId: other, username: 'other.staff', displayName: 'Other Pharmacy Staff', role: 'staff' },
];
const ids = {};
const lines = ['Demo accounts (fictional, for this computer only). Delete this file when you no longer need it.', ''];
for (const a of accounts) {
  const password = pw();
  ids[a.username] = await createUser(db, { ...a, password });
  lines.push(`${a.username.padEnd(14)} ${a.role.padEnd(8)} ${password}`);
}
const accountsFile = path.join(path.dirname(process.env.DB_FILE ?? path.join(root, 'data', 'tracker.db')), 'demo-accounts.txt');
fs.writeFileSync(accountsFile, lines.join('\n') + '\n', { mode: 0o600 });
console.log(`\nDemo accounts and passwords written to ${accountsFile} (the data folder is not committed to Git).`);

const patients = [
  ['Thandi Nkosi', '1968-04-14', '204517'], ['Pieter van Wyk', '1951-02-02', '300112'], ['Nomsa Dlamini', '1979-07-30', '118940'],
  ['Kagiso Molefe', '1985-09-09', null], ['Ayesha Patel', '1962-12-21', '402288'], ['Sipho Zulu', '1990-03-11', '220604'],
  ['Lerato Mokoena', '1973-05-19', '311902'], ['Johan Botha', '1958-10-01', '287115'], ['Zanele Khumalo', '1982-01-27', '145560'],
  ['Mandla Ndlovu', '1966-06-06', '390021'],
];
const H = 3600 * 1000;
const D = 24 * H;
const today = sastMidnight(Date.now());
// [patient index, received (relative to today 00:00 SAST), status, delay reason]
const plan = [
  [0, 7.5 * H, 'to_prepare', null], [1, 8 * H, 'preparing', 'Waiting for file from Records'], [2, -1 * D + 9 * H, 'to_prepare', null],
  [3, -2 * D + 10 * H, 'preparing', 'Script expired, waiting for doctor'], [4, -5 * D + 8 * H, 'to_prepare', null],
  [5, -12 * D + 11 * H, 'preparing', null], [6, -1 * D + 14 * H, 'ready', null], [7, -3 * D + 9 * H, 'collected', null],
  [8, -4 * D + 10 * H, 'cancelled', null], [9, Math.max(0, Date.now() - today - 0.5 * H), 'to_prepare', null],
];
const staff = ids['demo.staff'];
const path_ = { to_prepare: [], preparing: ['preparing'], ready: ['preparing', 'ready'], collected: ['preparing', 'ready', 'collected'], cancelled: ['cancelled'] };
for (const [pi, offset, status, reason] of plan) {
  const [name, dob, file] = patients[pi];
  const received = Math.min(today + offset, Date.now() - 60000);
  const { lastInsertRowid: id } = db.prepare(`INSERT INTO orders (pharmacy_id, reference, patient_name, patient_dob, file_number, cellphone, service_area, received_at, received_by, status, delay_reason, cancel_reason, updated_at)
    VALUES (?, ?, ?, ?, ?, '082 555 0147', 'Chronic', ?, ?, ?, ?, ?, ?)`).run(demo, newReference(), name, dob, file, received, staff, status, reason, status === 'cancelled' ? 'Duplicate order' : null, received);
  db.prepare("INSERT INTO order_events (order_id, kind, to_status, at, user_id) VALUES (?, 'created', 'to_prepare', ?, ?)").run(id, received, staff);
  let prev = 'to_prepare';
  let t = received;
  for (const s of path_[status]) {
    t = Math.min(t + 2 * H, Date.now() - 30000);
    db.prepare("INSERT INTO order_events (order_id, kind, from_status, to_status, at, user_id, note) VALUES (?, 'status', ?, ?, ?, ?, ?)").run(id, prev, s, t, staff, s === 'cancelled' ? 'Duplicate order' : null);
    prev = s;
  }
  if (reason) db.prepare("INSERT INTO order_events (order_id, kind, at, user_id, note) VALUES (?, 'delay_reason', ?, ?, ?)").run(id, Math.min(received + H, Date.now() - 20000), staff, reason);
}
// One order in the other pharmacy, to show that staff only see their own pharmacy.
db.prepare(`INSERT INTO orders (pharmacy_id, reference, patient_name, patient_dob, received_at, received_by, status, updated_at)
  VALUES (?, ?, 'Other Patient', '1970-01-01', ?, ?, 'to_prepare', ?)`).run(other, newReference(), today - 3 * D + 9 * H, ids['other.staff'], today - 3 * D + 9 * H);

console.log('\nDemo pharmacy processing target: 4 working hours (change it in Settings as a manager).');
console.log('Start the app with: npm start   (add REQUIRE_MFA=false to skip two-step sign-in while testing)\n');
