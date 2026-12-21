-- Logger details from the first line of a Campbell (TOA5) file: model, OS, program name and signature, table.
-- logger_label (station name in the file) and logger_serial already exist.
ALTER TABLE uploaded_files
  ADD COLUMN IF NOT EXISTS logger_model       TEXT,
  ADD COLUMN IF NOT EXISTS logger_os          TEXT,
  ADD COLUMN IF NOT EXISTS logger_program     TEXT,   -- program file name without the drive prefix (CPU:, USR:, CRD:)
  ADD COLUMN IF NOT EXISTS logger_program_sig TEXT,
  ADD COLUMN IF NOT EXISTS logger_table       TEXT;

CREATE INDEX IF NOT EXISTS idx_files_logger_program ON uploaded_files(logger_program, logger_program_sig);
