-- Initial schema. Times are epoch milliseconds recorded by the server.

CREATE TABLE pharmacies (
  id          INTEGER PRIMARY KEY,
  name        TEXT NOT NULL UNIQUE
);

CREATE TABLE users (
  id             INTEGER PRIMARY KEY,
  pharmacy_id    INTEGER NOT NULL REFERENCES pharmacies(id),
  username       TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name   TEXT NOT NULL,
  password_hash  TEXT NOT NULL,
  role           TEXT NOT NULL CHECK (role IN ('staff', 'manager', 'admin')),
  totp_secret    TEXT,
  totp_enabled   INTEGER NOT NULL DEFAULT 0,
  totp_last_step INTEGER NOT NULL DEFAULT 0,
  active         INTEGER NOT NULL DEFAULT 1,
  failed_logins  INTEGER NOT NULL DEFAULT 0,
  locked_until   INTEGER,
  created_at     INTEGER NOT NULL
);

-- Only a SHA-256 hash of the session token is stored.
-- mfa_state: 0 = fully signed in, 1 = code required, 2 = two-step setup required
CREATE TABLE sessions (
  id_hash     TEXT PRIMARY KEY,
  user_id     INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  csrf_token  TEXT NOT NULL,
  mfa_state   INTEGER NOT NULL DEFAULT 0,
  created_at  INTEGER NOT NULL,
  last_seen   INTEGER NOT NULL,
  expires_at  INTEGER NOT NULL
);
CREATE INDEX sessions_user ON sessions(user_id);

-- target_minutes is NULL until a manager sets it: there is no built-in target.
CREATE TABLE settings (
  pharmacy_id     INTEGER PRIMARY KEY REFERENCES pharmacies(id),
  target_minutes  INTEGER CHECK (target_minutes IS NULL OR target_minutes BETWEEN 30 AND 43200),
  open_minute     INTEGER NOT NULL DEFAULT 420 CHECK (open_minute BETWEEN 0 AND 1439),
  close_minute    INTEGER NOT NULL DEFAULT 960 CHECK (close_minute BETWEEN 1 AND 1440),
  work_days       TEXT NOT NULL DEFAULT '1,2,3,4,5',
  updated_by      INTEGER REFERENCES users(id),
  updated_at      INTEGER
);

CREATE TABLE holidays (
  pharmacy_id  INTEGER NOT NULL REFERENCES pharmacies(id),
  day          TEXT NOT NULL,
  name         TEXT NOT NULL,
  PRIMARY KEY (pharmacy_id, day)
);

CREATE TABLE orders (
  id               INTEGER PRIMARY KEY,
  pharmacy_id      INTEGER NOT NULL REFERENCES pharmacies(id),
  reference        TEXT NOT NULL UNIQUE,
  patient_name     TEXT NOT NULL,
  patient_dob      TEXT NOT NULL,
  file_number      TEXT,
  cellphone        TEXT,
  service_area     TEXT,
  collection_date  TEXT,
  received_at      INTEGER NOT NULL,
  received_by      INTEGER NOT NULL REFERENCES users(id),
  status           TEXT NOT NULL CHECK (status IN ('to_prepare', 'preparing', 'ready', 'not_collected', 'collected', 'cancelled')),
  delay_reason     TEXT,
  cancel_reason    TEXT,
  updated_at       INTEGER NOT NULL
);
CREATE INDEX orders_scope ON orders(pharmacy_id, status, received_at);

-- The original received time can never be changed.
CREATE TRIGGER orders_received_at_fixed BEFORE UPDATE OF received_at ON orders
WHEN NEW.received_at IS NOT OLD.received_at
BEGIN SELECT RAISE(ABORT, 'received_at cannot be changed'); END;

CREATE TRIGGER orders_no_delete BEFORE DELETE ON orders
BEGIN SELECT RAISE(ABORT, 'orders cannot be deleted'); END;

-- Order history: one row per action. Append-only.
CREATE TABLE order_events (
  id           INTEGER PRIMARY KEY,
  order_id     INTEGER NOT NULL REFERENCES orders(id),
  kind         TEXT NOT NULL CHECK (kind IN ('created', 'status', 'delay_reason')),
  from_status  TEXT,
  to_status    TEXT,
  at           INTEGER NOT NULL,
  user_id      INTEGER NOT NULL REFERENCES users(id),
  note         TEXT
);
CREATE INDEX order_events_order ON order_events(order_id, at);
CREATE INDEX order_events_status_at ON order_events(to_status, at);

CREATE TRIGGER order_events_no_update BEFORE UPDATE ON order_events
BEGIN SELECT RAISE(ABORT, 'order history is append-only'); END;
CREATE TRIGGER order_events_no_delete BEFORE DELETE ON order_events
BEGIN SELECT RAISE(ABORT, 'order history is append-only'); END;

-- Security audit log. Append-only. Never holds passwords, tokens or patient details.
CREATE TABLE audit_log (
  id           INTEGER PRIMARY KEY,
  at           INTEGER NOT NULL,
  user_id      INTEGER,
  pharmacy_id  INTEGER,
  event        TEXT NOT NULL,
  detail       TEXT,
  ip           TEXT
);
CREATE INDEX audit_scope ON audit_log(pharmacy_id, at);

CREATE TRIGGER audit_no_update BEFORE UPDATE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER audit_no_delete BEFORE DELETE ON audit_log
BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
