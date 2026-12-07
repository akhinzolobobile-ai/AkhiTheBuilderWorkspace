// Starts the app on this computer only (127.0.0.1). See README.md before using it anywhere else.
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openDb } from './db.js';
import { createApp } from './app.js';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const production = process.env.NODE_ENV === 'production';
const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '127.0.0.1';
const dbFile = process.env.DB_FILE ?? path.join(root, 'data', 'tracker.db');

// Two-step sign-in for managers and admins can only be switched off for local testing.
const requireMfa = production || process.env.REQUIRE_MFA !== 'false';
const secureCookies = production || process.env.SECURE_COOKIES === 'true';

if (production && !secureCookies) throw new Error('Production needs HTTPS (SECURE_COOKIES).');
if (!requireMfa) console.warn('WARNING: two-step sign-in is OFF (REQUIRE_MFA=false). Use only for local testing.');

const db = openDb(dbFile);
const app = createApp({ db, requireMfa, secureCookies });

const server = app.listen(port, host, () => {
  console.log(`Pharmacy Order Tracker running at http://${host === '127.0.0.1' ? 'localhost' : host}:${port}`);
});
server.headersTimeout = 20000;
server.requestTimeout = 30000;

// Expired sessions are removed every 10 minutes.
setInterval(() => db.prepare('DELETE FROM sessions WHERE expires_at <= ? OR last_seen <= ?').run(Date.now(), Date.now() - 15 * 60 * 1000), 10 * 60 * 1000).unref();
