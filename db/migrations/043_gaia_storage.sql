-- GAIA (SAEON Nextcloud) copies of uploaded logger files, and who uploaded each file.
ALTER TABLE uploaded_files
  ADD COLUMN IF NOT EXISTS uploaded_by    INTEGER REFERENCES users(id) ON DELETE SET NULL,
  -- NULL = not handled yet; copied = in GAIA; waiting_node = station has no node yet; error = will be retried
  ADD COLUMN IF NOT EXISTS gaia_status    TEXT,
  ADD COLUMN IF NOT EXISTS gaia_path      TEXT,          -- path under the GAIA user's files, e.g. 0_INCOMING/FDS/GFW/…
  ADD COLUMN IF NOT EXISTS gaia_file_id   BIGINT,        -- Nextcloud file id (stays the same if the file is moved)
  ADD COLUMN IF NOT EXISTS gaia_copied_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS gaia_error     TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'uploaded_files_gaia_status_check') THEN
    ALTER TABLE uploaded_files
      ADD CONSTRAINT uploaded_files_gaia_status_check
      CHECK (gaia_status IS NULL OR gaia_status IN ('copied', 'waiting_node', 'error'));
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS uploaded_files_gaia_todo_idx
  ON uploaded_files (id) WHERE gaia_status IS DISTINCT FROM 'copied';

-- Files replaced or deleted in FDS after reaching GAIA; kept in GAIA under <year>/_superseded/.
CREATE TABLE IF NOT EXISTS gaia_superseded_files (
  id                  SERIAL PRIMARY KEY,
  fds_file_id         INTEGER NOT NULL,                 -- the uploaded_files.id that was removed
  visit_id            INTEGER REFERENCES field_visits(id) ON DELETE SET NULL,
  station_id          INTEGER REFERENCES stations(id)     ON DELETE SET NULL,
  original_name       TEXT,
  file_hash           TEXT,
  file_size_bytes     BIGINT,
  file_format         TEXT,
  uploaded_by         INTEGER REFERENCES users(id) ON DELETE SET NULL,
  uploaded_at         TIMESTAMPTZ,
  gaia_path           TEXT NOT NULL,                    -- where it was before
  gaia_file_id        BIGINT,
  superseded_path     TEXT,                             -- where it is now (set once moved)
  reason              TEXT NOT NULL CHECK (reason IN ('replaced', 'removed')),
  replaced_by_file_id INTEGER,                          -- the uploaded_files.id that replaced it
  superseded_by       INTEGER REFERENCES users(id) ON DELETE SET NULL,
  superseded_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  moved_at            TIMESTAMPTZ,
  move_error          TEXT
);
CREATE INDEX IF NOT EXISTS gaia_superseded_files_todo_idx ON gaia_superseded_files (id) WHERE moved_at IS NULL;
CREATE INDEX IF NOT EXISTS gaia_superseded_files_replaced_by_idx ON gaia_superseded_files (replaced_by_file_id);
