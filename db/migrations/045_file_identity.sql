-- Wrong-station check: what FDS found when comparing an uploaded logger file with the station.
-- identity_status:
--   NULL           uploaded before this check existed
--   ok             the logger matches the station's earlier files
--   no_history     nothing to compare with (first file from an unknown logger)
--   confirmed      it did not match, and a person said Yes, it belongs to this station
--   needs_confirm  its values differ from FDS data for the same times; held until a person answers
-- Safe to run more than once.

ALTER TABLE uploaded_files
  ADD COLUMN IF NOT EXISTS identity_status       TEXT,
  ADD COLUMN IF NOT EXISTS identity_detail       JSONB,
  ADD COLUMN IF NOT EXISTS identity_confirmed_by INTEGER REFERENCES users(id),
  ADD COLUMN IF NOT EXISTS identity_confirmed_at TIMESTAMPTZ;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_identity_status') THEN
    ALTER TABLE uploaded_files ADD CONSTRAINT chk_identity_status
      CHECK (identity_status IS NULL OR identity_status IN ('ok', 'no_history', 'confirmed', 'needs_confirm'));
  END IF;
  -- A confirmation always records who said Yes and when
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_identity_confirmed') THEN
    ALTER TABLE uploaded_files ADD CONSTRAINT chk_identity_confirmed
      CHECK (identity_status IS DISTINCT FROM 'confirmed'
             OR (identity_confirmed_by IS NOT NULL AND identity_confirmed_at IS NOT NULL));
  END IF;
END $$;

-- Finding a logger's files by serial (which station it last sent files to)
CREATE INDEX IF NOT EXISTS idx_files_logger_serial_format ON uploaded_files(logger_serial, file_format);

-- Backstop, whatever code path writes values:
--   * values of a held file are never stored
--   * values always sit on a stream of their own file's station
-- One check per statement (the API inserts in 20K-row chunks), not per row.
CREATE OR REPLACE FUNCTION check_measurement_placement() RETURNS trigger AS $$
BEGIN
  IF EXISTS (
    SELECT 1 FROM uploaded_files f
    WHERE  f.id IN (SELECT DISTINCT file_id FROM new_rows)
      AND  f.identity_status = 'needs_confirm'
  ) THEN
    RAISE EXCEPTION 'Held: answer "Yes, right station" first.';
  END IF;
  IF EXISTS (
    SELECT 1
    FROM   (SELECT DISTINCT file_id, stream_id FROM new_rows) n
    JOIN   uploaded_files f       ON f.id  = n.file_id
    JOIN   field_visits v         ON v.id  = f.visit_id
    JOIN   station_data_streams d ON d.id  = n.stream_id
    WHERE  d.station_id <> v.station_id
  ) THEN
    RAISE EXCEPTION 'Values must be stored at their own file''s station.';
  END IF;
  RETURN NULL;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_measurement_placement_insert ON raw_measurements;
CREATE TRIGGER trg_measurement_placement_insert
  AFTER INSERT ON raw_measurements
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE PROCEDURE check_measurement_placement();
DROP TRIGGER IF EXISTS trg_measurement_placement_update ON raw_measurements;
CREATE TRIGGER trg_measurement_placement_update
  AFTER UPDATE ON raw_measurements
  REFERENCING NEW TABLE AS new_rows
  FOR EACH STATEMENT EXECUTE PROCEDURE check_measurement_placement();

-- A visit with files keeps its station (its files' values belong to that station)
CREATE OR REPLACE FUNCTION keep_visit_station() RETURNS trigger AS $$
BEGIN
  IF NEW.station_id IS DISTINCT FROM OLD.station_id
     AND EXISTS (SELECT 1 FROM uploaded_files WHERE visit_id = OLD.id) THEN
    RAISE EXCEPTION 'This visit has files: its station cannot change.';
  END IF;
  RETURN NEW;
END $$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_keep_visit_station ON field_visits;
CREATE TRIGGER trg_keep_visit_station
  BEFORE UPDATE OF station_id ON field_visits
  FOR EACH ROW EXECUTE PROCEDURE keep_visit_station();
