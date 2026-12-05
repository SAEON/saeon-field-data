-- Every uploaded file that raised an unrecognised column name, not only the first one.
-- Lets each person see the pending column names from their own uploads in Pheno;
-- data managers with the admin flag see them all.
CREATE TABLE IF NOT EXISTS column_mapping_files (
  mapping_id INTEGER NOT NULL REFERENCES column_name_mappings(id) ON DELETE CASCADE,
  file_id    INTEGER NOT NULL REFERENCES uploaded_files(id)       ON DELETE CASCADE,
  PRIMARY KEY (mapping_id, file_id)
);
CREATE INDEX IF NOT EXISTS column_mapping_files_file_idx ON column_mapping_files (file_id);

-- Existing names: link the file each one recorded when it was first seen
INSERT INTO column_mapping_files (mapping_id, file_id)
SELECT id, source_file_id FROM column_name_mappings WHERE source_file_id IS NOT NULL
ON CONFLICT DO NOTHING;
