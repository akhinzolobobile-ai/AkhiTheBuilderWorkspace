# Pharmacy Order Tracker: design and security plan (for review)

A separate app from NO-Q. Staff record each repeat order and its status changes here. The server records every
time, and a Pharmacy Dashboard shows a **Delayed Orders** card that opens **Delayed Orders – Action Required**.
Nothing is built yet. This plan is for your review first.

## 1. What changes compared to your brief

Your brief was written for changing NO-Q itself. Because this is a new app, three parts work differently:

| Brief | In the new app |
|---|---|
| Part 1: inspect the existing app | There is no existing code to inspect. Instead, this plan states the design, and the security review is done on the new code. NO-Q itself is **not** assessed: its code is not available here. |
| Preserve the existing workflow and statuses | The app copies NO-Q's statuses and order of steps so staff see the same flow. It does not connect to NO-Q. |
| Patients only see their own orders | Patients do not use this app. Only pharmacy staff sign in, so there is no patient login to protect. |

**Trade-off to accept:** staff record each order step in both NO-Q and this app, until NO-Q can send its data
directly (which needs the NO-Q developer).

## 2. Technology (chosen for few moving parts)

- **Node.js** (already installed, v26) with **Express 5**, which is the only outside package for the server.
- **SQLite** through Node's own built-in `node:sqlite`. It's a single database file on this computer, with no database server and no password to leak.
- Password hashing with Node's built-in **scrypt**. Two-step sign-in (TOTP codes from an authenticator app) uses Node's built-in crypto, so no extra service is needed.
- A plain HTML, CSS and JavaScript frontend served by the same server, with no build step and no inline scripts.
- Tests use Node's built-in test runner. Dependencies are checked with `npm audit`.

Runs at `http://localhost:3000` on this computer only, which means the server listens on 127.0.0.1 and the network can't reach it.

## 3. Order statuses (copied from NO-Q)

```
To prepare ──► Preparing ──► Ready for collection ──► Collected
     │             │                 │                    
     └──── Cancelled (reason required) ◄──────┘           Ready ──► Not collected ──► Collected / Cancelled
```

- **To prepare**: the order was recorded (accepted). This is the "received by the pharmacy" time.
- Only the moves shown are allowed. The server rejects anything else, for example jumping from To prepare straight to Collected.
- Every move is saved with the server time and the staff member who made it, and can't be edited afterwards.

## 4. When an order counts as delayed (one definition used everywhere)

An order is **delayed** when **all** of these are true:
1. It has a received time (it was recorded as To prepare).
2. Its status is **To prepare** or **Preparing** (it hasn't reached Ready for collection).
3. **Time since received** (calculated on the server from the saved time) is longer than **the pharmacy's processing target**.
4. It is not **Cancelled**.

- **The processing target is set by a manager or admin in Settings** (in hours). The app has **no built-in target**. Until one is set, the Delayed Orders card shows "Set a processing target" and counts nothing.
- Every change to the target is recorded in the audit log.
- The dashboard count and the Delayed Orders list use **the same server function**, so they always agree.
- Times are measured in **calendar hours**, including nights and weekends. ➜ *Decision for you: counting only working hours (Monday to Friday, 07:00 to 16:00) is possible, but makes the rule more complex.*

## 5. Screens

1. **Sign in**: username and password, then a 6-digit code for managers and admins.
2. **Pharmacy Dashboard**: cards for To prepare, Preparing, Ready for collection, Collected today, and **Delayed Orders** (clickable, highlighted when above 0).
3. **Delayed Orders – Action Required**
   - Columns: order reference, patient identifier (initials and the last 3 digits of the file number, for example `T.N. · …517`), received date and time, status, total time since received, time over target, reason for delay, and **View**.
   - Filter **Date received**: Today (default), Last 7 days, Last 30 days, Custom range.
   - **Search by order reference.**
   - Sort: **Oldest first** (default), Most overdue first, Newest first.
   - Shows "**N delayed orders**" for the chosen filter. 25 per page, and the server caps it at 100.
   - There is **no** severity filter and **no** service-area filter. The service area is still stored with each order.
4. **Order details**: reference, the patient's full name and date of birth (staff only; each view is recorded in the audit log), received time, current status, the full status history with times and staff names, the reason for delay (staff can add or edit it, and each edit is recorded), and buttons for the next allowed status change.
5. **Record order**: patient name, date of birth, file number (optional), cellphone, service area, collection date. The server creates a random 6-character order reference that can't be guessed (not 1, 2, 3...).
6. **Settings** (manager or admin): processing target and two-step sign-in setup.
7. **Users** (admin): add staff, change roles, deactivate accounts. **Audit log** (manager or admin): read-only.

## 6. Database (SQLite, one file)

| Table | Holds |
|---|---|
| `pharmacies` | id, name |
| `users` | pharmacy, username, scrypt password hash, role (`staff`, `manager`, `admin`), two-step secret, active, failed sign-ins, locked until |
| `sessions` | **hashed** session ID, user, CSRF token, created, last active, expires |
| `settings` | pharmacy, processing target (hours), who changed it and when |
| `orders` | pharmacy, random reference, patient name, date of birth, file number, cellphone, service area, collection date, **received_at (server time)**, status, reason for delay, reason for cancelling |
| `order_events` | order, from status, to status, **server time**, staff member, note. Can only be added to. |
| `audit_log` | time, user, pharmacy, event, short detail, IP. **Database triggers block any UPDATE or DELETE.** |

Changes to the database structure are numbered migration files, and the app copies the database file before running one.

## 7. Security controls (mapped to your brief)

| Area | What the app does |
|---|---|
| Passwords (5.3) | scrypt with a random salt. At least 10 characters. Never logged. |
| Sessions (5.3) | Random 256-bit ID in an `HttpOnly`, `SameSite=Strict` cookie (`Secure` when on HTTPS). Only a hash is stored. A **new ID is issued at sign-in** (stops session fixation). Signs out after **15 minutes idle** and after **8 hours** in total. Signing out deletes the session on the server. |
| Sign-in abuse (5.3) | 5 failed attempts locks the account for 15 minutes. The number of sign-in attempts per IP is limited. The same message is shown whatever was wrong, so usernames can't be guessed. |
| Two-step sign-in (5.3) | Required for managers and admins (TOTP). Optional for staff. |
| Roles (5.3) | Role and pharmacy are **always read from the server session**, never from the request. Every route checks the role. |
| IDOR (5.4) | Every order lookup is limited to "this reference **and** the signed-in user's pharmacy". Another pharmacy's order looks the same as one that doesn't exist (404). Status changes are checked against the allowed moves and the role. |
| Input and SQL (5.5) | Every query uses `?` placeholders. Every request body is checked against an allow-list of fields, types and lengths. |
| XSS (5.5) | The frontend only uses `textContent`, never `innerHTML` with data. A strict Content-Security-Policy is set, with no inline scripts. |
| CSRF (5.5) | `SameSite=Strict` cookie, plus a per-session CSRF token checked on every change. |
| API (5.2) | Every `/api` route needs a session, except sign-in. Responses only contain the fields the screen needs. List pages have a maximum size. Requests are limited per user. `Cache-Control: no-store` on all API responses. No debug or schema endpoints. |
| Enumeration (5.2) | Order references are random. Reference searches are limited per user. Repeated not-found lookups are recorded as unusual activity. |
| Headers (5.6) | CSP, `X-Content-Type-Options`, `frame-ancestors 'none'`, `Referrer-Policy`, `Permissions-Policy`. HSTS only on HTTPS. The `X-Powered-By` header is removed. Only GET and POST are allowed. No CORS (the frontend and API share one origin). |
| Secrets (5.1) | There are none in the code. The first admin is created with a command that asks for the password. There is no default password. The database file and backups are excluded from Git. |
| Audit (7) | Records sign-in success and failure, lockouts, denied access, order views, status changes, delay-reason edits, target changes, user and role changes, two-step sign-in changes, and rate-limit hits. Passwords, session IDs and full patient details are never recorded (only the order reference). |
| Demo data (8) | A separate seed command with fictional patients. It refuses to run when `NODE_ENV=production`. |

## 8. Tests that will be written and run

Automated tests (`npm test`) for your Part 9 list. Item 2 becomes "staff of pharmacy A cannot reach pharmacy B", because patients don't sign in. The tests cover:
- no access without signing in
- no access to another pharmacy's records
- users can't give themselves a higher role
- changed or guessed order references don't reveal other orders
- status moves that aren't allowed are rejected
- SQL injection and XSS text is stored safely and shown as plain text
- CSRF is rejected
- rate limits and the page-size cap work
- no secrets or hashes appear in responses
- signing out and session expiry work
- the audit log records events and can't be edited
- delay times come from the server's times
- **the dashboard count equals the list count**
- the date filters and sorting work

`npm audit` will also be run.

## 9. What this plan will NOT cover (recorded in the final report)

- **NO-Q itself** has not been assessed. Its code wasn't available.
- **HTTPS, a server, network firewall, offsite backups and monitoring** are needed before other computers or real patient data are involved.
- **A professional penetration test** before real use.
- **POPIA**, which also needs people and paperwork, not just code: an Information Officer, a reason for processing, patient notices, an operator agreement with any host, a decision on how long records are kept, a breach response procedure, and staff training. Code alone does not make the app compliant.
- **Real patient data must not be entered** while it runs as a test on this computer.

## 10. Decisions needed from you

1. Approve this plan, or say what to change.
2. Calendar hours or working hours for the delay rule (section 4)?
3. App name: **Pharmacy Order Tracker** (or another name).
