ALTER TABLE users ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;
UPDATE users SET last_seen_at = last_login WHERE last_seen_at IS NULL;

CREATE TABLE IF NOT EXISTS login_events (
  id               SERIAL PRIMARY KEY,
  user_id          INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  session_id       TEXT NOT NULL UNIQUE,
  authenticated_at TIMESTAMPTZ,
  seen_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip               TEXT
);
CREATE INDEX IF NOT EXISTS login_events_user_idx ON login_events (user_id, seen_at DESC);
CREATE INDEX IF NOT EXISTS login_events_seen_idx ON login_events (seen_at DESC);

CREATE TABLE IF NOT EXISTS audit_events (
  id          SERIAL PRIMARY KEY,
  actor_id    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  action      TEXT NOT NULL,
  target_type TEXT,
  target_id   TEXT,
  detail      JSONB,
  request_id  TEXT,
  at          TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS audit_events_at_idx ON audit_events (at DESC);

CREATE TABLE IF NOT EXISTS parse_events (
  id      SERIAL PRIMARY KEY,
  file_id INTEGER NOT NULL REFERENCES uploaded_files(id) ON DELETE CASCADE,
  status  TEXT NOT NULL CHECK (status IN ('parsed', 'error')),
  error   TEXT,
  at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS parse_events_at_idx ON parse_events (at DESC);
CREATE INDEX IF NOT EXISTS parse_events_file_idx ON parse_events (file_id);

CREATE TABLE IF NOT EXISTS client_events (
  id          SERIAL PRIMARY KEY,
  user_id     INTEGER REFERENCES users(id) ON DELETE SET NULL,
  event       TEXT NOT NULL,
  detail      JSONB,
  app_version TEXT,
  occurred_at TIMESTAMPTZ NOT NULL,
  received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS client_events_at_idx ON client_events (occurred_at DESC);
CREATE INDEX IF NOT EXISTS client_events_user_idx ON client_events (user_id, occurred_at DESC);
