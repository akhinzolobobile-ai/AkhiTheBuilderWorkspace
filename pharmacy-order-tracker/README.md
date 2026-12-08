# Pharmacy Order Tracker

A separate app from NO-Q. Staff record each repeat order and its status changes. A Pharmacy Dashboard has a
**Delayed Orders** card that opens **Delayed Orders – Action Required**. Delays are measured in working hours
against a processing target set by a manager.

**Status: a local test build.** It runs on this computer only. Do not enter real patient information until the
items in [REPORT.md](REPORT.md), section 10 are done.

## Run it on this computer

Needs Node.js 22.13 or newer (this computer has v26).

```
npm install
npm run seed-demo       # fictional demo data in a new database; passwords go to data/demo-accounts.txt
npm run demo-history    # optional: about 6 months of fictional completed orders, so the Performance trend has data
npm start               # http://localhost:3000
```

Two-step sign-in is required for managers and admins. To try the manager and admin screens without an authenticator app
**on this computer only**, start it with `REQUIRE_MFA=false` (refused when `NODE_ENV=production`).

To start with an empty database and your own first admin instead of demo data:

```
npm run create-admin
```

## Browser-only demo (for sharing)

```
npm run build-demo
```

This builds `demo/index.html`: one web page with the real screens and calculations, plus a demo engine with fictional
patients in place of the server. Open it in a browser, or host it on any static site. There is nothing to install, no
passwords, and no two-step sign-in (one-click Staff / Manager / Admin buttons), and changes reset when the page is reloaded.
It shows the screens and workflow only: the real security controls live on the server and are not part of the demo.

## Tests

```
npm test                # 22 automated security and delayed-order tests
npm audit               # known vulnerabilities in dependencies
```

## Where things are

| Path | What it is |
|---|---|
| `src/app.js` | Security middleware, sign-in, and every API route |
| `src/orders-core.js` | **The one definition** of statuses, allowed moves and "delayed" |
| `src/workhours.js` | Working-time arithmetic (South African time, working days, public holidays) |
| `src/security.js` | Password hashing, session tokens, two-step codes, rate limiting |
| `src/migrations/` | Database structure, applied in order. A backup is taken before each new migration |
| `public/` | The screens (plain HTML, CSS and JavaScript, with no inline scripts) |
| `test/` | Automated tests |
| `data/` | The database, backups and demo passwords. **Never commit this folder** (it's in `.gitignore`) |
