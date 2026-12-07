// Creating pharmacies and users outside the web API (first admin, demo data, tests).
import { hashPassword } from './security.js';

// South African public holidays (Public Holidays Act; a holiday on a Sunday moves to the Monday).
// Managers must check this list every year in Settings.
export const SA_PUBLIC_HOLIDAYS = [
  ['2026-01-01', "New Year's Day"], ['2026-03-21', 'Human Rights Day'], ['2026-04-03', 'Good Friday'],
  ['2026-04-06', 'Family Day'], ['2026-04-27', 'Freedom Day'], ['2026-05-01', "Workers' Day"],
  ['2026-06-16', 'Youth Day'], ['2026-08-09', "National Women's Day"], ['2026-08-10', "National Women's Day (observed)"],
  ['2026-09-24', 'Heritage Day'], ['2026-12-16', 'Day of Reconciliation'], ['2026-12-25', 'Christmas Day'],
  ['2026-12-26', 'Day of Goodwill'],
  ['2027-01-01', "New Year's Day"], ['2027-03-21', 'Human Rights Day'], ['2027-03-22', 'Human Rights Day (observed)'],
  ['2027-03-26', 'Good Friday'], ['2027-03-29', 'Family Day'], ['2027-04-27', 'Freedom Day'],
  ['2027-05-01', "Workers' Day"], ['2027-06-16', 'Youth Day'], ['2027-08-09', "National Women's Day"],
  ['2027-09-24', 'Heritage Day'], ['2027-12-16', 'Day of Reconciliation'], ['2027-12-25', 'Christmas Day'],
  ['2027-12-26', 'Day of Goodwill'], ['2027-12-27', 'Day of Goodwill (observed)'],
];

export function createPharmacy(db, name) {
  const { lastInsertRowid: id } = db.prepare('INSERT INTO pharmacies (name) VALUES (?)').run(name);
  db.prepare('INSERT INTO settings (pharmacy_id) VALUES (?)').run(id);
  const add = db.prepare('INSERT INTO holidays (pharmacy_id, day, name) VALUES (?, ?, ?)');
  for (const [day, hname] of SA_PUBLIC_HOLIDAYS) add.run(id, day, hname);
  return Number(id);
}

export async function createUser(db, { pharmacyId, username, displayName, password, role }) {
  if (!['staff', 'manager', 'admin'].includes(role)) throw new Error('invalid role');
  if (typeof password !== 'string' || password.length < 10) throw new Error('password must be at least 10 characters');
  const hash = await hashPassword(password);
  const { lastInsertRowid } = db.prepare(
    'INSERT INTO users (pharmacy_id, username, display_name, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(pharmacyId, username, displayName, hash, role, Date.now());
  return Number(lastInsertRowid);
}
