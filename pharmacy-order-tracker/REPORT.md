# Pharmacy Order Tracker: build and security report

Date: 7 December 2026. Scope: the new, separate Pharmacy Order Tracker, as approved in [PLAN.md](PLAN.md)
(delays counted in working hours).

**This app is not production-ready, and it is not "secure" just because it works.** It is a tested local build.
Section 10 lists what must happen before any real patient data is used.

How to read the labels:
- **TESTED**: implemented and checked by the automated tests (`npm test`, 22 of 22 pass).
- **CHECKED BY HAND**: implemented and tried in the browser on this computer, but not covered by an automated test or an independent reviewer.
- **RECOMMENDED**: not implemented.
- **EXTERNAL**: needs infrastructure, people or a professional assessment outside this code.

---

## 1. Existing architecture assessment

- **NO-Q was not assessed.** Its source code is not on this computer: the desktop "NO-Q" is a Chrome shortcut to the hosted site, and the GitHub repository name was not provided. The brief's Part 1 (NO-Q endpoints, database, credentials, hosting) therefore remains **open**. **EXTERNAL**: it needs NO-Q's developer or the repository.
- The new app's architecture:
  - One Node.js process (Express 5) serves both the screens and a JSON API, from the same origin.
  - One SQLite database file, using Node's built-in `node:sqlite`.
  - It listens on 127.0.0.1 only.
  - Its only outside package is Express (plus Express's own dependencies).

## 2. Security weaknesses identified (in the design and build of the new app)

| # | Weakness | What was done |
|---|---|---|
| 1 | Elapsed time could be faked if the browser sent times | The server sets every time. Sending `receivedAt` or similar fields is refused. A database trigger blocks changing `received_at`. **TESTED** |
| 2 | Guessable, counting-up order numbers make enumeration easy | Random 6-character references. Repeated misses are rate-limited and recorded. **TESTED** |
| 3 | Another pharmacy's records reached by changing an ID (IDOR) | Every query is limited to the signed-in user's pharmacy. Foreign orders return the same "not found". **TESTED** |
| 4 | Role or pharmacy taken from the request | Role and pharmacy come only from the server session. Unknown fields are rejected. **TESTED** |
| 5 | Two-step secrets are stored unencrypted in the database | **RECOMMENDED**: encrypt them with a key held outside the database (see section 10). |
| 6 | Rate-limit counters live in memory and reset when the server restarts | Acceptable for one process on one PC. **RECOMMENDED**: a shared store if it is ever run as several processes. |
| 7 | The database file is not encrypted at rest | **EXTERNAL**: use full-disk encryption (BitLocker) on the host and encrypted backups. |
| 8 | Plain HTTP on localhost | Fine on one PC. **EXTERNAL**: HTTPS is required before any other computer connects. With `NODE_ENV=production` the app refuses to start without Secure cookies, and turns on HSTS. |

## 3. Security improvements implemented

| Control | Status |
|---|---|
| scrypt password hashing (random salt, N=32768), minimum 10 characters, same-time response for unknown users | **TESTED** |
| Sessions: random 256-bit token, only a hash stored, `HttpOnly` + `SameSite=Strict` (`Secure` on HTTPS), new token at every sign-in (fixation), 15-minute idle and 8-hour absolute limits, logout deletes the server session, deactivation or role change signs the user out | **TESTED** |
| Lockout after 5 wrong passwords (15 minutes), per-IP and per-username sign-in limits, identical error message for every failure | **TESTED** |
| Two-step sign-in (TOTP) required for managers and admins, optional for staff, codes can't be replayed, 5 wrong codes end the half-signed-in session | **TESTED** |
| Role-based access (staff, manager, admin). Users can't change their own role, status or two-step. There is always at least one admin | **TESTED** |
| CSRF token on every change, `SameSite=Strict`, Origin and `Sec-Fetch-Site` checks, JSON-only POSTs | **TESTED** |
| Parameterised SQL everywhere. Allow-list validation of every body and query string, with field lengths and patterns. 16 KB body limit | **TESTED** |
| XSS: the screens build pages with DOM text only. Strict CSP without `unsafe-inline` | **TESTED** (also seen by hand: HTML typed into a reason displays as text) |
| Response filtering: lists show `T.N. · …517`, not names or dates of birth. No hashes, secrets or stack traces in responses | **TESTED** |
| Paging with a maximum of 100 per page. Custom date range of at most a year. 300 requests per 5 minutes per user, 600 per IP | **TESTED** |
| Headers: CSP, `nosniff`, `X-Frame-Options: DENY`, `frame-ancestors 'none'`, `Referrer-Policy: no-referrer`, `Permissions-Policy`, COOP, CORP. No `X-Powered-By`. `Cache-Control: no-store` on the API. No CORS. Only GET, HEAD and POST | **TESTED** |
| Append-only audit log and order history (database triggers block UPDATE and DELETE). Orders can't be deleted | **TESTED** |
| Backup copy of the database before each new migration | **CHECKED BY HAND** (code path; no second migration exists yet) |
| No secrets in code. The first admin is created at the command line with a typed password. Demo passwords are written to `data/`, which is excluded from Git | **CHECKED BY HAND** |

## 4. API endpoints reviewed and protected

All of them, except sign-in, need a valid session. Every POST needs the CSRF token. All are limited to the user's pharmacy.

| Endpoint | Who | Notes |
|---|---|---|
| `POST /api/login` | anyone | Rate-limited, lockout, generic error |
| `POST /api/login/code` | half-signed-in | 5 tries, then the session is ended |
| `POST /api/logout`, `GET /api/session` | signed in | |
| `GET /api/mfa/setup`, `POST /api/mfa/enable` | signed in, or setup pending | Secret shown only until two-step is turned on |
| `POST /api/password` | signed in | Current password required. Signs out other sessions |
| `GET /api/dashboard` | staff and up | Uses the same delayed function as the list |
| `GET /api/delayed` | staff and up | Filters: date received, reference. Sort: 3 options. Paged |
| `GET /api/orders`, `POST /api/orders` | staff and up | Masked list. The server sets the reference and time |
| `GET /api/orders/:ref` | staff and up | Full patient details. Each view is audited |
| `POST /api/orders/:ref/status` | staff and up | Allowed moves only, with a stale-status check (409) |
| `POST /api/orders/:ref/delay-reason` | staff and up | Recorded in history and the audit log |
| `GET /api/settings` / `POST /api/settings` | read: staff / change: manager and up | Target, hours, days, holidays |
| `GET`/`POST /api/users`, `POST /api/users/:id` | admin | Own pharmacy only |
| `GET /api/audit` | manager and up | IP addresses shown to admins only |

There is no export or download endpoint, no debug endpoint and no schema endpoint.

## 5. Database changes

This is a new database (`data/tracker.db`), created by `src/migrations/001_init.sql`. Nothing in NO-Q is touched. The tables are `pharmacies`, `users`, `sessions`, `settings`, `holidays`, `orders`, `order_events` and `audit_log`. Section 6 of PLAN.md gives the details. Future changes go in new numbered migration files, and a copy of the database is taken first.

## 6. to 8. Delayed Orders screen, filters, search and sorting

- **The rule** (in `src/orders-core.js`): status is To prepare or Preparing, the order isn't cancelled, and the working time since the server-recorded received time is longer than the manager's target. With no target set, nothing is delayed and the screen says so. **TESTED**
- **Working time:** Monday to Friday, 07:00 to 16:00, South African time, excluding listed public holidays. All of these are editable by managers. The South African holidays for 2026 and 2027 are pre-filled and must be checked every year. **TESTED**, and the sums were checked by hand on the demo data.
- **Screen title "Delayed Orders – Action Required".** Columns: reference, masked patient, received date and time, status, time since received, over target, reason for delay, and View. **CHECKED BY HAND**
- **Date received:** Today (default), Last 7 days, Last 30 days, Custom range. **Search** by order reference (full or start of the reference, any case). **TESTED**
- **Sort:** Oldest first (default), Most overdue first, Newest first. **TESTED**
- **Total count** shown. The dashboard card count equals the list count for the same filter. **TESTED**
- There are **no severity or service-area filters**, and the API refuses them. Service area is still stored with each order. **TESTED**
- **Dashboard charts:**
  - **Average processing time · Today**, with the median, the number of orders completed today and the target, plus a "Within target" or "Above target" label.
  - **How quickly are we processing orders?** groups the same orders into 0–15, 16–30, 31–60, 61–120 and over 120 minutes.
  - **Open orders by status** is a pie chart.

  Processing time is working time from the server-recorded received time to the server time the order was moved to Ready for collection. All of these figures come from real data, not examples. **TESTED** (the sums and group counts were checked against known times; other pharmacies, other days and cancelled orders are left out).
- **Performance periods:** the dashboard's Performance section opens on **this week** (Monday to Sunday, so far). It can switch to **months** and step back up to 104 weeks or 36 months. Each figure shows its change against the previous period (green when better, red when worse). The **"Are we improving?"** trend covers the last 8 weeks or 6 months, as a line against the target with a table underneath. "On time" uses the target set now, because past targets are not stored. The new route is `GET /api/analytics` (staff and up, counts only, own pharmacy). **TESTED**
- **Order details:** status history with server times and staff names, the reason for delay, and the allowed next steps only. **TESTED** (API) and **CHECKED BY HAND** (screen)

## 9. Security test results

`npm test`: **22 tests, 22 pass, 0 fail** (Node 26.13, 7 December 2026). Tests 1 to 18 in your Part 9 list each have a numbered test. Item 2 is tested as "staff of pharmacy A can't reach pharmacy B", because patients don't sign in to this app.
`npm audit`: **0 known vulnerabilities**.
The tests are the developer's own. They are **not** an independent assessment or a penetration test.

## 10. Remaining risks, and what must happen before real patient data

1. **EXTERNAL:** Choose the server (pharmacy PC or hosted), put it behind **HTTPS** (an internal certificate or a reverse proxy), and start it with `NODE_ENV=production`.
2. **EXTERNAL:** Turn on **BitLocker** on the host. Take **encrypted daily backups kept somewhere else**, and test a restore.
3. **RECOMMENDED:** Encrypt the two-step secrets with a key from the host's secret store.
4. **RECOMMENDED:** Send the audit log to a second place that admins of the app cannot change, and add alerting on `account_locked`, `enumeration_suspected` and `authorization_denied`.
5. **RECOMMENDED:** Add a retention rule (how long orders, sessions and audit entries are kept), once the pharmacy has decided the periods.
6. **EXTERNAL:** An **independent security review and penetration test** of the deployed app (not of live NO-Q without permission).
7. **EXTERNAL, POPIA:**
   - Appoint and register an Information Officer.
   - Record the purpose and lawful basis for processing.
   - Tell patients how their information is used.
   - Have an operator agreement with any host.
   - Set a breach-notification procedure (to the Information Regulator and patients).
   - Train staff.
   - Have a policy on who may see full patient details.
   Code alone does not make the app compliant.
8. **Workflow risk:** staff record every step in NO-Q and here. Steps missed in either one make the delay figures wrong. Removing this needs NO-Q to share its order events, which depends on NO-Q's developer.
9. **Not done:** NO-Q's own security (section 1).

## 11. Deployment and backup recommendations

- Keep a separate database and admin accounts for testing and for real use. Never copy the demo database into real use.
- Run `npm audit` and `npm test` before every update. Pin Node to a supported LTS version.
- Back up `data/tracker.db` with SQLite's online backup (`VACUUM INTO`) or by copying it while the app is stopped. Keep 30 daily and 12 monthly copies, encrypted and off the machine.
- Restrict who can log in to the host computer, because anyone with the database file can read it.
- Delete `data/demo-accounts.txt` once you no longer need the demo.
