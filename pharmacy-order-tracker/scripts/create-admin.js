// Creates a pharmacy (if needed) and its first admin. The password is typed, never stored in a file.
// Usage: npm run create-admin
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { openDb } from '../src/db.js';
import { createPharmacy, createUser } from '../src/setup.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const db = openDb(process.env.DB_FILE ?? path.join(root, 'data', 'tracker.db'));

function ask(question, hidden = false) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
    if (hidden) {
      rl._writeToOutput = (s) => rl.output.write(s.includes(question) ? s : '*'.repeat(s.length ? 1 : 0));
    }
    rl.question(question, (answer) => {
      rl.close();
      if (hidden) process.stdout.write('\n');
      resolve(answer.trim());
    });
  });
}

const pharmacyName = await ask('Pharmacy name: ');
let pharmacy = db.prepare('SELECT id FROM pharmacies WHERE name = ?').get(pharmacyName);
const pharmacyId = pharmacy ? pharmacy.id : createPharmacy(db, pharmacyName);
const username = await ask('Admin username: ');
const displayName = await ask('Admin full name: ');
const password = await ask('Password (at least 10 characters): ', true);
const again = await ask('Type the password again: ', true);
if (password !== again) {
  console.error('The passwords do not match. Nothing was created.');
  process.exit(1);
}
try {
  await createUser(db, { pharmacyId, username, displayName, password, role: 'admin' });
  db.prepare("INSERT INTO audit_log (at, user_id, pharmacy_id, event, detail) VALUES (?, NULL, ?, 'user_created', 'first admin via command line')").run(Date.now(), pharmacyId);
  console.log(`Admin "${username}" created. At first sign-in you will set up two-step sign-in with an authenticator app.`);
} catch (err) {
  console.error(`Not created: ${err.message}`);
  process.exit(1);
}
