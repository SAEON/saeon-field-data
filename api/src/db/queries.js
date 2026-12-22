const pool = require('./pool');
const { log } = require('../middleware/logger');

// =============================================================
// STATIONS
// =============================================================

async function getAllStations() {
  const result = await pool.query(`
    SELECT s.id, s.name, s.display_name, s.data_family, s.region, s.node,
           s.is_barologger, s.baro_station_id, s.visit_frequency_days,
           MAX(fv.visited_at) AS last_visited_at
    FROM   stations s
    LEFT JOIN field_visits fv ON fv.station_id = s.id AND fv.status <> 'draft'
    WHERE  s.active = true
    GROUP  BY s.id
    ORDER  BY s.name
  `);
  return result.rows;
}

async function getStationById(id) {
  const result = await pool.query(
    `SELECT * FROM stations WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

async function getStationStreams(stationId) {
  const result = await pool.query(
    `SELECT id, stream_name, record_interval_type, record_interval, logger_type
     FROM   station_data_streams
     WHERE  station_id = $1
     ORDER  BY stream_name`,
    [stationId]
  );
  return result.rows;
}

async function getStationLastVisit(stationId) {
  const result = await pool.query(
    `SELECT fv.id, fv.visited_at, fv.status, u.full_name AS technician_name
     FROM   field_visits fv
     JOIN   users u ON u.id = fv.technician_id
     WHERE  fv.station_id = $1 AND fv.status <> 'draft'
     ORDER  BY fv.visited_at DESC
     LIMIT  1`,
    [stationId]
  );
  return result.rows[0] || null;
}

async function getLatestPowerSpecs(stationId) {
  const result = await pool.query(
    `SELECT DISTINCT ON (mr.reading_type) mr.reading_type, mr.value_numeric, mr.value_text
     FROM   manual_readings mr
     JOIN   field_visits fv ON fv.id = mr.visit_id
     WHERE  fv.station_id = $1
       AND  fv.status <> 'draft'
       AND  mr.reading_type IN ('solar_panel_capacity_w', 'charge_controller_model', 'battery_capacity_ah')
     ORDER  BY mr.reading_type, fv.visited_at DESC`,
    [stationId]
  );
  return result.rows;
}

// What the previous visits recorded at this station, to prefill the next one: the latest site notes, and the
// latest answer for each condition question and per-sensor maintenance answer. Measurements are not included.
async function getLastVisitSnapshot(stationId) {
  const readings = await pool.query(
    `SELECT DISTINCT ON (mr.reading_type) mr.reading_type, mr.value_text, mr.value_numeric
     FROM   manual_readings mr
     JOIN   field_visits fv ON fv.id = mr.visit_id
     WHERE  fv.station_id = $1 AND fv.status <> 'draft'
       AND  (mr.reading_type IN ('charge_controller_condition', 'cables_condition') OR mr.reading_type LIKE 'smaint:%')
     ORDER  BY mr.reading_type, fv.visited_at DESC`,
    [stationId]
  );
  const notes = await pool.query(
    `SELECT visited_at, notes FROM field_visits
     WHERE  station_id = $1 AND status <> 'draft' AND notes IS NOT NULL AND btrim(notes) <> ''
     ORDER  BY visited_at DESC LIMIT 1`,
    [stationId]
  );
  return {
    visited_at: notes.rows[0]?.visited_at ?? null,
    notes:      notes.rows[0]?.notes ?? null,
    readings:   Object.fromEntries(readings.rows.map(r => [r.reading_type, { value_text: r.value_text, value_numeric: r.value_numeric }])),
  };
}

async function getAllStationsWithLastVisit(assignedToUserId = null) {
  const params = [];
  let assignmentClause = '';
  if (assignedToUserId) {
    params.push(assignedToUserId);
    assignmentClause = `AND s.assigned_technician_id = $${params.length}`;
  }
  const result = await pool.query(`
    SELECT s.id, s.name, s.display_name, s.data_family, s.region,
           s.active, s.visit_frequency_days, s.assigned_technician_id,
           s.is_barologger, s.baro_station_id,
           u.full_name AS assigned_technician_name,
           ST_Y(s.location::geometry) AS latitude,
           ST_X(s.location::geometry) AS longitude,
           MAX(fv.visited_at) AS last_visited_at
    FROM   stations s
    LEFT JOIN users u        ON u.id  = s.assigned_technician_id
    LEFT JOIN field_visits fv ON fv.station_id = s.id AND fv.status <> 'draft'
    WHERE  s.active = true ${assignmentClause}
    GROUP  BY s.id, u.full_name
    ORDER  BY s.name
  `, params);
  return result.rows;
}

// Registry view (leads/managers) — includes inactive stations
async function getAllStationsRegistry() {
  const result = await pool.query(`
    SELECT s.id, s.name, s.display_name, s.data_family, s.region, s.node,
           s.active, s.visit_frequency_days, s.assigned_technician_id,
           u.full_name AS assigned_technician_name,
           s.elevation_m, s.notes, s.serial_no, s.asset_no,
           s.is_barologger, s.casing_ht_m, s.baro_station_id,
           s.well_depth_m, s.survey_method, s.surveyed_at,
           ST_Y(s.location::geometry) AS latitude,
           ST_X(s.location::geometry) AS longitude,
           MAX(fv.visited_at) AS last_visited_at
    FROM   stations s
    LEFT JOIN users u         ON u.id  = s.assigned_technician_id
    LEFT JOIN field_visits fv ON fv.station_id = s.id AND fv.status <> 'draft'
    GROUP  BY s.id, u.full_name
    ORDER  BY s.active DESC, s.name
  `);
  return result.rows;
}

async function createStation({ name, displayName, dataFamily, region, node, latitude, longitude, elevationM, notes, visitFrequencyDays, assignedTechnicianId, serialNo, assetNo, isBarologger, casingHtM, baroStationId, wellDepthM, surveyMethod, surveyedAt }) {
  const result = await pool.query(
    `WITH inserted AS (
       INSERT INTO stations
         (name, display_name, data_family, region, node, location, elevation_m, notes,
          visit_frequency_days, assigned_technician_id, serial_no,
          is_barologger, casing_ht_m, baro_station_id,
          well_depth_m, survey_method, surveyed_at, asset_no)
       VALUES ($1, $2, $3, $4, $5,
         CASE WHEN $6::numeric IS NOT NULL AND $7::numeric IS NOT NULL
              THEN ST_MakePoint($7, $6)::geography ELSE NULL END,
         $8, $9, COALESCE($10, 30), $11, $12,
         $13, $14, $15, $16, $17, $18, $19)
       RETURNING *
     )
     SELECT s.*,
            ST_Y(s.location::geometry) AS latitude,
            ST_X(s.location::geometry) AS longitude
     FROM inserted s`,
    [name, displayName, dataFamily, region ?? null, node ?? null,
     latitude ?? null, longitude ?? null,
     elevationM ?? null, notes ?? null,
     visitFrequencyDays ?? null, assignedTechnicianId ?? null, serialNo ?? null,
     isBarologger ?? false, casingHtM ?? null, baroStationId ?? null,
     wellDepthM ?? null, surveyMethod ?? null, surveyedAt ?? null, assetNo ?? null]
  );
  return result.rows[0];
}

async function updateStation(id, fields) {
  const {
    name, displayName, dataFamily, region, node,
    latitude, longitude, elevationM, notes,
    visitFrequencyDays, assignedTechnicianId, active, serialNo, assetNo,
    isBarologger, casingHtM, baroStationId,
    wellDepthM, surveyMethod, surveyedAt,
  } = fields;

  const sets = [];
  const vals = [id];
  let i = 2;

  if (name              !== undefined) { sets.push(`name = $${i++}`);                     vals.push(name); }
  if (displayName       !== undefined) { sets.push(`display_name = $${i++}`);              vals.push(displayName); }
  if (dataFamily        !== undefined) { sets.push(`data_family = $${i++}`);               vals.push(dataFamily); }
  if (region            !== undefined) { sets.push(`region = $${i++}`);                    vals.push(region); }
  if (node              !== undefined) { sets.push(`node = $${i++}`);                      vals.push(node); }
  if (elevationM        !== undefined) { sets.push(`elevation_m = $${i++}`);               vals.push(elevationM); }
  if (notes             !== undefined) { sets.push(`notes = $${i++}`);                     vals.push(notes); }
  if (visitFrequencyDays !== undefined){ sets.push(`visit_frequency_days = $${i++}`);      vals.push(visitFrequencyDays); }
  if (assignedTechnicianId !== undefined){ sets.push(`assigned_technician_id = $${i++}`); vals.push(assignedTechnicianId); }
  if (active            !== undefined) { sets.push(`active = $${i++}`);                    vals.push(active); }
  if (serialNo          !== undefined) { sets.push(`serial_no = $${i++}`);                 vals.push(serialNo); }
  if (assetNo           !== undefined) { sets.push(`asset_no = $${i++}`);                  vals.push(assetNo); }
  if (isBarologger      !== undefined) { sets.push(`is_barologger = $${i++}`);             vals.push(isBarologger); }
  if (casingHtM         !== undefined) { sets.push(`casing_ht_m = $${i++}`);              vals.push(casingHtM); }
  if (baroStationId     !== undefined) { sets.push(`baro_station_id = $${i++}`);           vals.push(baroStationId); }
  if (wellDepthM        !== undefined) { sets.push(`well_depth_m = $${i++}`);              vals.push(wellDepthM); }
  if (surveyMethod      !== undefined) { sets.push(`survey_method = $${i++}`);             vals.push(surveyMethod); }
  if (surveyedAt        !== undefined) { sets.push(`surveyed_at = $${i++}`);               vals.push(surveyedAt); }

  if (latitude !== undefined && longitude !== undefined) {
    sets.push(`location = ST_MakePoint($${i}, $${i + 1})::geography`);
    vals.push(longitude, latitude);
    i += 2;
  }

  if (sets.length === 0) return null;

  const result = await pool.query(
    `WITH updated AS (
       UPDATE stations SET ${sets.join(', ')} WHERE id = $1 RETURNING *
     )
     SELECT s.*,
            ST_Y(s.location::geometry) AS latitude,
            ST_X(s.location::geometry) AS longitude,
            u.full_name AS assigned_technician_name
     FROM   updated s
     LEFT JOIN users u ON u.id = s.assigned_technician_id`,
    vals
  );
  return result.rows[0] || null;
}

async function deactivateStation(id) {
  await pool.query(`UPDATE stations SET active = false WHERE id = $1`, [id]);
}

async function getBarologgerStations() {
  const result = await pool.query(`
    SELECT id, name, display_name
    FROM   stations
    WHERE  is_barologger = true AND active = true
    ORDER  BY display_name
  `);
  return result.rows;
}

async function getStationsByBaroStationId(baroStationId) {
  const result = await pool.query(`
    SELECT id FROM stations
    WHERE  baro_station_id = $1 AND active = true
  `, [baroStationId]);
  return result.rows;
}


// =============================================================
// FIELD VISITS
// =============================================================

// A repeated request with the same client_ref (a queued create whose reply was lost) returns the visit
// that was already made instead of a second one.
async function createFieldVisit({ stationId, technicianId, visitedAt, notes, status, clientRef }) {
  const result = await pool.query(
    `INSERT INTO field_visits (station_id, technician_id, visited_at, notes, status, client_ref)
     VALUES ($1, $2, COALESCE($3, NOW()), $4, COALESCE($5, 'draft'), $6)
     ON CONFLICT (technician_id, client_ref) WHERE client_ref IS NOT NULL
     DO UPDATE SET client_ref = EXCLUDED.client_ref
     RETURNING *`,
    [stationId, technicianId, visitedAt || null, notes || null, status || null, clientRef || null]
  );
  return result.rows[0];
}

async function updateVisitDetails(id, { visitedAt, notes }) {
  const result = await pool.query(
    `UPDATE field_visits
     SET visited_at = COALESCE($2, visited_at),
         notes      = $3
     WHERE id = $1
     RETURNING *`,
    [id, visitedAt || null, notes ?? null]
  );
  return result.rows[0] || null;
}

// stationQuery: part of a station name (History search); before: only visits earlier than this time
// (History "Show older visits"). Results are newest first, at most `limit` (default 100, max 200).
// needsAttention: only visits with a logger file that failed to read, has a data gap or has unrecognised columns
// Visits the user has submitted (drafts and cancelled visits never count), optionally for one stream
async function countSubmittedVisits(technicianId, family = null) {
  const params = [technicianId];
  let familyClause = '';
  if (family) { params.push(family); familyClause = `AND s.data_family = $2`; }
  const result = await pool.query(
    `SELECT COUNT(*)::int AS n
     FROM   field_visits fv
     JOIN   stations s ON s.id = fv.station_id
     WHERE  fv.technician_id = $1 AND fv.status IN ('submitted', 'approved', 'flagged') ${familyClause}`,
    params
  );
  return result.rows[0].n;
}

// The signed-in person's own activity for the home screen. Visits count the same way as "My visits":
// submitted, approved or flagged (drafts and cancelled visits are not counted). Months and years are SA time.
async function getMyVisitSummary(technicianId) {
  const DONE = `fv.status IN ('submitted', 'approved', 'flagged')`;
  const LOCAL = `(fv.visited_at AT TIME ZONE 'Africa/Johannesburg')`;
  const NOW   = `(now() AT TIME ZONE 'Africa/Johannesburg')`;
  const [counts, byFamily, files, last] = await Promise.all([
    pool.query(`
      SELECT COUNT(*) FILTER (WHERE date_trunc('month', ${LOCAL}) = date_trunc('month', ${NOW}))::int AS month,
             COUNT(*) FILTER (WHERE date_trunc('year',  ${LOCAL}) = date_trunc('year',  ${NOW}))::int AS year,
             COUNT(*)::int AS total
      FROM   field_visits fv
      WHERE  fv.technician_id = $1 AND ${DONE}`, [technicianId]),
    pool.query(`
      SELECT s.data_family, COUNT(*)::int AS n
      FROM   field_visits fv JOIN stations s ON s.id = fv.station_id
      WHERE  fv.technician_id = $1 AND ${DONE}
      GROUP  BY s.data_family`, [technicianId]),
    pool.query(`
      SELECT COUNT(*) FILTER (WHERE ${DONE})::int AS uploaded,
             COUNT(*) FILTER (WHERE uf.parse_status = 'error' OR uf.rainfall_status = 'error')::int AS failing
      FROM   uploaded_files uf JOIN field_visits fv ON fv.id = uf.visit_id
      WHERE  fv.technician_id = $1`, [technicianId]),
    pool.query(`
      SELECT fv.id, fv.visited_at, s.display_name AS station_name, s.data_family
      FROM   field_visits fv JOIN stations s ON s.id = fv.station_id
      WHERE  fv.technician_id = $1 AND ${DONE}
      ORDER  BY fv.visited_at DESC LIMIT 1`, [technicianId]),
  ]);
  return {
    visits:     counts.rows[0],
    by_family:  Object.fromEntries(byFamily.rows.map(r => [r.data_family, r.n])),
    files:      files.rows[0],
    last_visit: last.rows[0] || null,
  };
}

async function getAllVisits({ stationId, status, technicianId, personId, stationQuery, before, family, needsAttention, limit = 100 } = {}) {
  const params = [];
  const clauses = [];
  if (stationId)    { params.push(stationId);    clauses.push(`fv.station_id = $${params.length}`); }
  if (status)       { params.push(status);       clauses.push(`fv.status = $${params.length}`); }
  if (technicianId) { params.push(technicianId); clauses.push(`fv.technician_id = $${params.length}`); }
  // The visit's technician, or someone who uploaded a file to it
  if (personId)     { params.push(personId);     clauses.push(`(fv.technician_id = $${params.length} OR EXISTS (
     SELECT 1 FROM uploaded_files ufp WHERE ufp.visit_id = fv.id AND ufp.uploaded_by = $${params.length}))`); }
  if (stationQuery) { params.push(`%${stationQuery.replace(/[\\%_]/g, '\\$&')}%`); clauses.push(`s.display_name ILIKE $${params.length}`); }
  if (before)       { params.push(before);       clauses.push(`fv.visited_at < $${params.length}`); }
  if (family)       { params.push(family);       clauses.push(`s.data_family = $${params.length}`); }
  if (needsAttention) clauses.push(`EXISTS (SELECT 1 FROM uploaded_files uf WHERE uf.visit_id = fv.id
     AND (uf.parse_status = 'error' OR uf.rainfall_status = 'error' OR uf.has_gap OR uf.has_unmapped_columns))`);
  const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
  const result = await pool.query(
    `SELECT fv.id, fv.visited_at, fv.submitted_at, fv.status, fv.notes,
            fv.assigned_technician_id,
            s.id AS station_id, s.display_name AS station_display_name, s.data_family,
            u.id  AS technician_id,          u.full_name  AS technician_name,
            au.id AS assigned_technician_id, au.full_name AS assigned_technician_name,
            (SELECT COUNT(*) FROM uploaded_files  uf WHERE uf.visit_id = fv.id)::int  AS file_count,
            (SELECT COUNT(*) FROM uploaded_files  uf WHERE uf.visit_id = fv.id AND uf.parse_status = 'error')::int AS file_error_count,
            (SELECT COUNT(*) FROM uploaded_files  uf WHERE uf.visit_id = fv.id AND uf.has_gap = true)::int         AS file_gap_count,
            (SELECT COUNT(*) FROM uploaded_files  uf WHERE uf.visit_id = fv.id AND uf.has_unmapped_columns = true)::int AS file_unmapped_count,
            (SELECT COUNT(*) FROM manual_readings mr WHERE mr.visit_id = fv.id)::int  AS reading_count,
            (SELECT mr.value_text FROM manual_readings mr WHERE mr.visit_id = fv.id AND mr.reading_type = 'overall_site_condition' LIMIT 1) AS site_condition
     FROM   field_visits fv
     JOIN   stations s  ON s.id  = fv.station_id
     JOIN   users    u  ON u.id  = fv.technician_id
     LEFT JOIN users au ON au.id = fv.assigned_technician_id
     ${where}
     ORDER  BY fv.visited_at DESC
     LIMIT  ${Math.min(Math.max(parseInt(limit, 10) || 100, 1), 200)}`,
    params
  );
  return result.rows;
}

async function getVisitById(id) {
  const result = await pool.query(
    `SELECT fv.id, fv.visited_at, fv.submitted_at, fv.status, fv.notes,
            s.id AS station_id, s.display_name AS station_display_name, s.data_family,
            u.id AS technician_id, u.full_name AS technician_name
     FROM   field_visits fv
     JOIN   stations s ON s.id = fv.station_id
     JOIN   users    u ON u.id = fv.technician_id
     WHERE  fv.id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

async function getVisitFollowupNotes(visitId) {
  const result = await pool.query(
    `SELECT n.id, n.note, n.created_at, n.edited_at, n.author_id, u.full_name AS author_name,
           n.edited_by, e.full_name AS edited_by_name
     FROM   followup_notes n
     LEFT JOIN users u ON u.id = n.author_id
     LEFT JOIN users e ON e.id = n.edited_by
     WHERE  n.visit_id = $1
     ORDER  BY n.created_at, n.id`,
    [visitId]
  );
  return result.rows;
}

async function addVisitFollowupNote(visitId, authorId, note) {
  const result = await pool.query(
    `WITH ins AS (
       INSERT INTO followup_notes (visit_id, author_id, note)
       VALUES ($1, $2, $3) RETURNING *
     )
     SELECT ins.id, ins.note, ins.created_at, ins.edited_at, ins.author_id, u.full_name AS author_name,
            ins.edited_by, NULL::text AS edited_by_name
     FROM ins LEFT JOIN users u ON u.id = ins.author_id`,
    [visitId, authorId, note]
  );
  return result.rows[0];
}

async function getVisitFollowupNote(noteId) {
  const result = await pool.query(`SELECT * FROM followup_notes WHERE id = $1`, [noteId]);
  return result.rows[0] || null;
}

async function updateVisitFollowupNote(noteId, note, editorId) {
  const result = await pool.query(
    `WITH upd AS (
       UPDATE followup_notes SET note = $2, edited_at = NOW(), edited_by = $3 WHERE id = $1 RETURNING *
     )
     SELECT upd.id, upd.note, upd.created_at, upd.edited_at, upd.author_id, u.full_name AS author_name,
            upd.edited_by, e.full_name AS edited_by_name
     FROM upd LEFT JOIN users u ON u.id = upd.author_id
              LEFT JOIN users e ON e.id = upd.edited_by`,
    [noteId, note, editorId]
  );
  return result.rows[0] || null;
}

// Logger programs seen in a station's Campbell files, newest first (worked out from the files)
async function getStationLoggerPrograms(stationId) {
  const result = await pool.query(
    `SELECT uf.logger_model, uf.logger_serial, uf.logger_program, uf.logger_program_sig,
            MIN(uf.date_range_start) AS from_date,
            MAX(uf.date_range_end)   AS to_date,
            COUNT(*)::int            AS file_count
     FROM   uploaded_files uf
     JOIN   field_visits fv ON fv.id = uf.visit_id
     WHERE  fv.station_id = $1
       AND  uf.parse_status = 'parsed'
       AND  uf.logger_program IS NOT NULL
     GROUP  BY uf.logger_model, uf.logger_serial, uf.logger_program, uf.logger_program_sig
     ORDER  BY MAX(uf.date_range_end) DESC NULLS LAST`,
    [stationId]
  );
  return result.rows;
}

// Files on a visit with where they are stored (file limit and logger table checks)
async function getVisitFileHeads(visitId) {
  const result = await pool.query(
    `SELECT id, original_name, file_format, storage_path FROM uploaded_files WHERE visit_id = $1 ORDER BY id`,
    [visitId]
  );
  return result.rows;
}

async function getVisitFiles(visitId) {
  const result = await pool.query(
    `SELECT uf.id, uf.original_name, uf.file_format, uf.parse_status, uf.parse_error,
            uf.date_range_start, uf.date_range_end, uf.record_count,
            uf.has_gap, uf.gap_days, uf.has_overlap, uf.overlap_days, uf.stream_name, uf.uploaded_at,
            uf.rainfall_status, uf.rainfall_error, uf.has_unmapped_columns,
            uf.uploaded_by, ub.full_name AS uploaded_by_name,
            uf.logger_label, uf.logger_serial, uf.logger_model, uf.logger_program, uf.logger_program_sig, uf.logger_table,
            uf.identity_status, uf.identity_detail, uf.identity_confirmed_at, cb.full_name AS identity_confirmed_by_name,
            prev.logger_program     AS prev_program,
            prev.logger_program_sig AS prev_program_sig,
            (prev.id IS NOT NULL AND (prev.logger_program     IS DISTINCT FROM uf.logger_program
                                   OR prev.logger_program_sig IS DISTINCT FROM uf.logger_program_sig)) AS program_changed,
            -- Column names in this file still waiting to be matched in Pheno
            ARRAY(SELECT cnm.raw_name FROM column_name_mappings cnm
                   WHERE cnm.status = 'pending'
                     AND (cnm.source_file_id = uf.id
                          OR EXISTS (SELECT 1 FROM column_mapping_files cmf WHERE cmf.mapping_id = cnm.id AND cmf.file_id = uf.id))
                   ORDER BY cnm.raw_name) AS unmapped_names
     FROM   uploaded_files uf
     JOIN   field_visits fv ON fv.id = uf.visit_id
     LEFT JOIN users ub ON ub.id = uf.uploaded_by
     LEFT JOIN users cb ON cb.id = uf.identity_confirmed_by
     -- The station's previous Campbell file from the same table, to show when the logger program changed
     LEFT JOIN LATERAL (
       SELECT p.id, p.logger_program, p.logger_program_sig
       FROM   uploaded_files p
       JOIN   field_visits pv ON pv.id = p.visit_id
       WHERE  uf.logger_program IS NOT NULL
         AND  pv.station_id = fv.station_id
         AND  p.id <> uf.id
         AND  p.parse_status = 'parsed'
         AND  p.logger_program IS NOT NULL
         AND  p.logger_table IS NOT DISTINCT FROM uf.logger_table
         AND  (p.date_range_start, p.id) < (uf.date_range_start, uf.id)   -- same start: the earlier upload comes first
       ORDER  BY p.date_range_start DESC, p.id DESC
       LIMIT  1
     ) prev ON true
     WHERE  uf.visit_id = $1
     ORDER  BY uf.uploaded_at`,
    [visitId]
  );
  return result.rows;
}

async function getVisitReadings(visitId) {
  const result = await pool.query(
    `SELECT id, reading_type, value_numeric, value_text, unit, recorded_at, notes
     FROM   manual_readings
     WHERE  visit_id = $1
     ORDER  BY recorded_at`,
    [visitId]
  );
  return result.rows;
}

async function updateVisitStatus(id, status) {
  const result = await pool.query(
    `UPDATE field_visits
     SET status = $2,
         submitted_at = CASE WHEN $2 = 'submitted' THEN NOW() ELSE submitted_at END
     WHERE id = $1
     RETURNING *`,
    [id, status]
  );
  return result.rows[0] || null;
}


// =============================================================
// UPLOADED FILES
// =============================================================

async function getFileByHash(fileHash) {
  const result = await pool.query(
    `SELECT * FROM uploaded_files WHERE file_hash = $1`,
    [fileHash]
  );
  return result.rows[0] || null;
}

async function getFileByHashAndVisit(fileHash, visitId) {
  const result = await pool.query(
    `SELECT * FROM uploaded_files WHERE file_hash = $1 AND visit_id = $2`,
    [fileHash, visitId]
  );
  return result.rows[0] || null;
}

async function createUploadedFile({ visitId, originalName, fileHash, fileSizeBytes, storagePath, fileFormat, uploadedBy = null,
                                    identityStatus = null, identityDetail = null, identityConfirmedBy = null }) {
  const result = await pool.query(
    `INSERT INTO uploaded_files
       (visit_id, original_name, file_hash, file_size_bytes, storage_path, file_format, uploaded_by,
        identity_status, identity_detail, identity_confirmed_by, identity_confirmed_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, CASE WHEN $10::int IS NULL THEN NULL ELSE NOW() END)
     RETURNING *`,
    [visitId, originalName, fileHash, fileSizeBytes, storagePath, fileFormat, uploadedBy,
     identityStatus, identityDetail ? JSON.stringify(identityDetail) : null, identityConfirmedBy]
  );
  return result.rows[0];
}

async function updateFileParsed(id, { dateRangeStart, dateRangeEnd, recordCount, streamName, loggerLabel, loggerSerial, loggerLaunchedAt, loggerDownloadedAt,
                                     loggerModel, loggerOs, loggerProgram, loggerProgramSig, loggerTable }) {
  const result = await pool.query(
    `UPDATE uploaded_files
     SET    parse_status          = 'parsed',
            date_range_start      = $2,
            date_range_end        = $3,
            record_count          = $4,
            stream_name           = $5,
            logger_label          = COALESCE($6, logger_label),
            logger_serial         = COALESCE($7, logger_serial),
            logger_launched_at    = COALESCE($8, logger_launched_at),
            logger_downloaded_at  = COALESCE($9, logger_downloaded_at),
            logger_model          = COALESCE($10, logger_model),
            logger_os             = COALESCE($11, logger_os),
            logger_program        = COALESCE($12, logger_program),
            logger_program_sig    = COALESCE($13, logger_program_sig),
            logger_table          = COALESCE($14, logger_table)
     WHERE  id = $1
     RETURNING *`,
    [id, dateRangeStart, dateRangeEnd, recordCount, streamName ?? null,
     loggerLabel ?? null, loggerSerial ?? null, loggerLaunchedAt ?? null, loggerDownloadedAt ?? null,
     loggerModel ?? null, loggerOs ?? null, loggerProgram ?? null, loggerProgramSig ?? null, loggerTable ?? null]
  );
  await recordParseEvent(id, 'parsed', null);
  return result.rows[0] || null;
}

async function updateFileParseError(id, errorMessage) {
  const result = await pool.query(
    `UPDATE uploaded_files
     SET    parse_status = 'error',
            parse_error  = $2
     WHERE  id = $1
     RETURNING *`,
    [id, errorMessage]
  );
  await recordParseEvent(id, 'error', errorMessage);
  return result.rows[0] || null;
}

async function recordParseEvent(fileId, status, error) {
  try {
    await pool.query('INSERT INTO parse_events (file_id, status, error) VALUES ($1, $2, $3)', [fileId, status, error]);
  } catch (err) {
    log.warn('parse event record failed', { file_id: fileId, err });
  }
}

async function recordAudit({ actorId, action, targetType, targetId, detail, requestId }) {
  try {
    await pool.query(
      `INSERT INTO audit_events (actor_id, action, target_type, target_id, detail, request_id)
       VALUES ($1, $2, $3, $4, $5, $6)`,
      [actorId ?? null, action, targetType ?? null, targetId == null ? null : String(targetId),
       detail ? JSON.stringify(detail) : null, requestId ?? null]
    );
  } catch (err) {
    log.warn('audit record failed', { action, err });
  }
}

async function getPriorCoverageEnd(stationId, streamName, excludeFileId, beforeDate) {
  const result = await pool.query(
    `SELECT MAX(uf.date_range_end) AS prior_end
     FROM   uploaded_files uf
     JOIN   field_visits   fv ON fv.id = uf.visit_id
     WHERE  fv.station_id      = $1
       AND  uf.stream_name     = $2
       AND  uf.parse_status    = 'parsed'
       AND  uf.id             != $3
       AND  uf.date_range_end <= $4`,
    [stationId, streamName, excludeFileId, beforeDate]
  );
  return result.rows[0]?.prior_end ?? null;
}

async function markFileGap(fileId, gapDays) {
  const result = await pool.query(
    `UPDATE uploaded_files
     SET    has_gap  = true,
            gap_days = $2
     WHERE  id = $1
     RETURNING id, has_gap, gap_days`,
    [fileId, gapDays]
  );
  return result.rows[0] || null;
}

async function clearFileGap(fileId) {
  await pool.query(
    `UPDATE uploaded_files SET has_gap = false, gap_days = NULL WHERE id = $1`,
    [fileId]
  );
}

async function markFileOverlap(fileId, overlapDays) {
  await pool.query(
    `UPDATE uploaded_files SET has_overlap = true, overlap_days = $2 WHERE id = $1`,
    [fileId, overlapDays]
  );
}

async function clearFileOverlap(fileId) {
  await pool.query(
    `UPDATE uploaded_files SET has_overlap = false, overlap_days = NULL WHERE id = $1`,
    [fileId]
  );
}

async function getFilesWithGaps() {
  const result = await pool.query(
    `SELECT uf.id, uf.original_name, uf.stream_name, uf.gap_days,
            uf.date_range_start, uf.date_range_end, uf.uploaded_at,
            s.display_name AS station_name,
            u.full_name    AS technician_name,
            fv.visited_at
     FROM   uploaded_files uf
     JOIN   field_visits   fv ON fv.id = uf.visit_id
     JOIN   stations        s  ON s.id  = fv.station_id
     JOIN   users           u  ON u.id  = fv.technician_id
     WHERE  uf.has_gap = true
     ORDER  BY uf.gap_days DESC NULLS LAST, uf.uploaded_at DESC`
  );
  return result.rows;
}

// ── Station gaps ─────────────────────────────────────────────────────────────

async function getFilesForGapProcessing(stationId) {
  const result = await pool.query(
    `SELECT uf.id, uf.date_range_start, uf.date_range_end, sds.id AS stream_id
     FROM   uploaded_files uf
     JOIN   field_visits   fv  ON fv.id  = uf.visit_id
     JOIN   station_data_streams sds ON sds.station_id = fv.station_id
                                    AND sds.stream_name = uf.stream_name
     WHERE  fv.station_id      = $1
       AND  uf.parse_status    = 'parsed'
       AND  uf.date_range_start IS NOT NULL
       AND  uf.date_range_end   IS NOT NULL
     ORDER  BY uf.date_range_start ASC`,
    [stationId]
  );
  return result.rows;
}

async function getVisitNotesInGap(stationId, gapStart, gapEnd) {
  const result = await pool.query(
    `SELECT fv.id AS visit_id, fv.visited_at,
            la.value_text AS logger_activities,
            pn.value_text AS problem_notes
     FROM   field_visits fv
     JOIN   manual_readings la ON la.visit_id = fv.id AND la.reading_type = 'logger_activities'
     LEFT JOIN manual_readings pn ON pn.visit_id = fv.id AND pn.reading_type = 'logger_problem_notes'
     WHERE  fv.station_id = $1
       AND  fv.visited_at >= $2
       AND  fv.visited_at <= $3`,
    [stationId, gapStart, gapEnd]
  );
  return result.rows;
}

async function upsertStationGaps(gaps) {
  if (!gaps.length) return;
  for (const g of gaps) {
    await pool.query(
      `INSERT INTO station_gaps (station_id, stream_id, gap_start, gap_end, gap_seconds, gap_days, is_problem, gap_type, notes)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (stream_id, gap_start) DO UPDATE SET
         gap_end     = EXCLUDED.gap_end,
         gap_seconds = EXCLUDED.gap_seconds,
         gap_days    = EXCLUDED.gap_days,
         is_problem  = EXCLUDED.is_problem,
         gap_type    = EXCLUDED.gap_type,
         notes       = EXCLUDED.notes`,
      [g.stationId, g.streamId, g.gapStart, g.gapEnd, g.gapSeconds, g.gapDays, g.isProblem, g.gapType, g.notes ?? null]
    );
  }
}

async function deleteStaleGaps(stationId, streamId, keepGapStarts) {
  if (keepGapStarts.length === 0) {
    await pool.query(
      `DELETE FROM station_gaps WHERE station_id = $1 AND stream_id = $2`,
      [stationId, streamId]
    );
  } else {
    await pool.query(
      `DELETE FROM station_gaps
       WHERE station_id = $1
         AND stream_id  = $2
         AND gap_start  != ALL($3::timestamptz[])`,
      [stationId, streamId, keepGapStarts]
    );
  }
}

async function getStationGaps(stationId) {
  const result = await pool.query(
    `SELECT id, gap_start, gap_end, gap_seconds, gap_days, is_problem, gap_type, notes
     FROM   station_gaps
     WHERE  station_id = $1
     ORDER  BY gap_start ASC`,
    [stationId]
  );
  return result.rows;
}

// Returns the most recent temp_c and batt_v from raw_measurements for every
// station in a single query — used to display logger conditions on station cards.
async function getStationLoggerSnapshots() {
  const result = await pool.query(
    `WITH latest AS (
       SELECT DISTINCT ON (sds.station_id, p.name)
         sds.station_id,
         p.name,
         rm.value_numeric,
         rm.measured_at
       FROM raw_measurements rm
       JOIN station_data_streams sds ON sds.id = rm.stream_id
       JOIN phenomena p              ON p.id   = rm.phenomenon_id
       WHERE p.name IN ('temp_logg_avg', 'batt_avg')
       ORDER BY sds.station_id, p.name, rm.measured_at DESC
     )
     SELECT
       station_id,
       MAX(CASE WHEN name = 'temp_logg_avg' THEN value_numeric END) AS last_temp_c,
       MAX(CASE WHEN name = 'batt_avg' THEN value_numeric END) AS last_batt_v,
       MAX(measured_at) AS last_logger_at
     FROM latest
     GROUP BY station_id`
  );
  return Object.fromEntries(result.rows.map(r => [r.station_id, {
    last_temp_c:    r.last_temp_c  != null ? parseFloat(parseFloat(r.last_temp_c).toFixed(1)) : null,
    last_batt_v:    r.last_batt_v  != null ? parseFloat(parseFloat(r.last_batt_v).toFixed(2)) : null,
    last_logger_at: r.last_logger_at || null,
  }]));
}

// Returns the most recent temp_c and batt_v reading within ±24h of a visit —
// used to pre-populate the manual readings form with logger conditions at download.
async function getLoggerSnapshotForVisit(visitId) {
  const result = await pool.query(
    `SELECT p.name AS phenomenon, rm.value_numeric, rm.measured_at
     FROM   field_visits fv
     JOIN   station_data_streams sds ON sds.station_id = fv.station_id
     JOIN   raw_measurements rm      ON rm.stream_id   = sds.id
     JOIN   phenomena p              ON p.id           = rm.phenomenon_id
     WHERE  fv.id  = $1
       AND  p.name IN ('temp_logg_avg', 'batt_avg')
       AND  rm.measured_at BETWEEN fv.visited_at - INTERVAL '24 hours'
                                AND fv.visited_at + INTERVAL '1 hour'
     ORDER  BY rm.measured_at DESC`,
    [visitId]
  );
  const snapshot = {};
  for (const row of result.rows) {
    if (!snapshot[row.phenomenon]) {
      snapshot[row.phenomenon] = { value: parseFloat(row.value_numeric), measured_at: row.measured_at };
    }
  }
  return snapshot;
}

async function resetFileToPending(id) {
  const result = await pool.query(
    `UPDATE uploaded_files
     SET    parse_status = 'pending',
            parse_error  = NULL
     WHERE  id = $1
     RETURNING *`,
    [id]
  );
  return result.rows[0] || null;
}

async function getFileById(id) {
  const result = await pool.query(
    `SELECT * FROM uploaded_files WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

async function getUnparsedFiles() {
  const result = await pool.query(
    `SELECT * FROM uploaded_files WHERE parse_status = 'pending' ORDER BY uploaded_at`
  );
  return result.rows;
}

async function deleteMeasurementsByFile(fileId) {
  const result = await pool.query(`DELETE FROM raw_measurements WHERE file_id = $1`, [fileId]);
  return result.rowCount;
}

async function countFilesByStoragePath(storagePath) {
  const result = await pool.query(`SELECT count(*)::int AS n FROM uploaded_files WHERE storage_path = $1`, [storagePath]);
  return result.rows[0].n;
}

async function deleteUploadedFile(id) {
  const result = await pool.query(
    `DELETE FROM uploaded_files WHERE id = $1 RETURNING *`,
    [id]
  );
  return result.rows[0] || null;
}

// Returns the visit's files (storage_path, parse_status) then deletes uploaded_files + manual_readings + the visit itself.
// Only call this for status='draft' visits.
async function deleteDraftVisit(visitId) {
  const files = await pool.query(
    `SELECT id, visit_id, storage_path, parse_status, file_format, stream_name, date_range_start, date_range_end
     FROM uploaded_files WHERE visit_id = $1`,
    [visitId]
  );
  await pool.query(`DELETE FROM uploaded_files   WHERE visit_id = $1`, [visitId]);
  await pool.query(`DELETE FROM manual_readings  WHERE visit_id = $1`, [visitId]);
  await pool.query(`DELETE FROM field_visits     WHERE id = $1`,       [visitId]);
  return files.rows;
}


// =============================================================
// MANUAL READINGS
// =============================================================

async function createManualReading({ visitId, readingType, valueNumeric, valueText, unit, recordedAt, notes }) {
  const result = await pool.query(
    `INSERT INTO manual_readings
       (visit_id, reading_type, value_numeric, value_text, unit, recorded_at, notes)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (visit_id, reading_type) DO UPDATE SET
       value_numeric = EXCLUDED.value_numeric,
       value_text    = EXCLUDED.value_text,
       unit          = EXCLUDED.unit,
       recorded_at   = EXCLUDED.recorded_at,
       notes         = EXCLUDED.notes
     RETURNING *`,
    [visitId, readingType, valueNumeric ?? null, valueText || null, unit || null, recordedAt, notes || null]
  );
  return result.rows[0];
}

async function getReadingsByVisit(visitId) {
  return getVisitReadings(visitId);
}

async function deleteReadingByType(visitId, readingType) {
  await pool.query(
    `DELETE FROM manual_readings WHERE visit_id = $1 AND reading_type = $2`,
    [visitId, readingType]
  );
}


// =============================================================
// RAW MEASUREMENTS
// =============================================================

// measurements: [{ streamId, phenomenonId, measuredAt, valueNumeric, valueText, isInterference }]
// Uses PostgreSQL unnest() — 7 typed array params regardless of row count.
// Far more efficient than VALUES ($1,$2,...) for large batches.
async function bulkInsertMeasurements(fileId, measurements) {
  if (!measurements.length) return;

  const fileIds    = measurements.map(() => fileId);
  const streamIds  = measurements.map(m => m.streamId);
  const phenIds    = measurements.map(m => m.phenomenonId);
  const timestamps = measurements.map(m => m.measuredAt);
  const numerics   = measurements.map(m => m.valueNumeric  ?? null);
  const texts      = measurements.map(m => m.valueText      ?? null);
  const interfs    = measurements.map(m => m.isInterference ?? false);

  await pool.query(
    `INSERT INTO raw_measurements
       (file_id, stream_id, phenomenon_id, measured_at, value_numeric, value_text, is_interference)
     SELECT * FROM unnest(
       $1::int[], $2::int[], $3::int[], $4::timestamptz[],
       $5::numeric[], $6::text[], $7::bool[]
     )`,
    [fileIds, streamIds, phenIds, timestamps, numerics, texts, interfs]
  );
}

async function deleteMeasurementsInRange(streamId, from, to, excludeFileId) {
  await pool.query(
    `DELETE FROM raw_measurements
     WHERE stream_id = $1
       AND measured_at BETWEEN $2 AND $3
       AND file_id != $4`,
    [streamId, from, to, excludeFileId]
  );
}

// When two files contain the same reading (same logger table, measurement and time), keep only the copy from the
// file uploaded last. Readings repeated inside one file, like two rain tips in the same minute, are all kept.
async function removeOverlappedValues(fileId, streamId, from, to) {
  const result = await pool.query(
    `DELETE FROM raw_measurements r
     USING  raw_measurements o, uploaded_files fr, uploaded_files fo
     WHERE  r.stream_id = $2 AND o.stream_id = $2
       AND  r.measured_at BETWEEN $3 AND $4
       AND  o.measured_at = r.measured_at
       AND  o.phenomenon_id = r.phenomenon_id
       AND  r.file_id <> o.file_id
       AND  (r.file_id = $1 OR o.file_id = $1)
       AND  fr.id = r.file_id AND fo.id = o.file_id
       AND  (fr.uploaded_at, fr.id) < (fo.uploaded_at, fo.id)`,
    [fileId, streamId, from, to]
  );
  return result.rowCount;
}

// =============================================================
// WRONG-STATION CHECK
// =============================================================

// Loggers seen on files FDS accepted: one row per station + file type + serial, newest data last seen.
// With stationId/serial: only rows for that station or that serial (the API check); without: every station (the app's copy).
async function getLoggerIdentities({ stationId = null, serial = null, excludeFileId = null } = {}) {
  const result = await pool.query(
    `SELECT fv.station_id, s.display_name AS station_name,
            CASE WHEN uf.file_format = 'hobo_binary' THEN 'hobo_csv' ELSE uf.file_format END AS file_format,
            uf.logger_serial AS serial,
            (ARRAY_AGG(uf.logger_label ORDER BY COALESCE(uf.date_range_end, uf.uploaded_at) DESC))[1] AS label,
            MAX(COALESCE(uf.date_range_end, uf.uploaded_at)) AS last_at
     FROM   uploaded_files uf
     JOIN   field_visits fv ON fv.id = uf.visit_id
     JOIN   stations s      ON s.id  = fv.station_id
     WHERE  uf.parse_status = 'parsed'
       AND  uf.logger_serial IS NOT NULL
       AND  uf.identity_status IS DISTINCT FROM 'needs_confirm'
       AND  ($1::int IS NULL OR fv.station_id = $1 OR uf.logger_serial = $2)
       AND  ($3::int IS NULL OR uf.id <> $3)
     GROUP  BY 1, 2, 3, 4`,
    [stationId, serial, excludeFileId]
  );
  return result.rows;
}

// Registered logger serial per station (only stations that have one)
async function getStationSerials() {
  const result = await pool.query(`SELECT id, serial_no FROM stations WHERE serial_no IS NOT NULL AND serial_no <> ''`);
  return result.rows;
}

// Earliest and latest time FDS holds on a stream from files other than this one (null if none)
async function getStreamRangeExcludingFile(streamId, fileId) {
  const result = await pool.query(
    `SELECT MIN(measured_at) AS from_at, MAX(measured_at) AS to_at
     FROM   raw_measurements WHERE stream_id = $1 AND file_id <> $2`,
    [streamId, fileId]
  );
  const r = result.rows[0];
  return r?.from_at ? r : null;
}

// Stored values (from other files) at the given times on a stream
async function getStoredValuesAt(streamId, fileId, times) {
  if (!times.length) return [];
  const result = await pool.query(
    `SELECT phenomenon_id, measured_at, value_numeric
     FROM   raw_measurements
     WHERE  stream_id = $1 AND file_id <> $2
       AND  measured_at = ANY($3::timestamptz[])
       AND  value_numeric IS NOT NULL AND is_interference = false`,
    [streamId, fileId, times]
  );
  return result.rows;
}

// The "serial mismatch" note a file created on its visit (one per visit + serial)
async function hasSerialMismatchReading(visitId, serial) {
  const result = await pool.query(
    `SELECT 1 FROM manual_readings WHERE visit_id = $1 AND reading_type = 'serial_mismatch_detected' AND value_text = $2 LIMIT 1`,
    [visitId, serial]
  );
  return result.rows.length > 0;
}

// A removed file's "serial mismatch" note goes with it, unless another file on the visit has the same serial
async function removeSerialMismatchReading(visitId, serial) {
  if (!serial) return;
  await pool.query(
    `DELETE FROM manual_readings
     WHERE  visit_id = $1 AND reading_type = 'serial_mismatch_detected' AND value_text = $2
       AND  NOT EXISTS (SELECT 1 FROM uploaded_files WHERE visit_id = $1 AND logger_serial = $2)`,
    [visitId, serial]
  );
}

// Values differ from FDS data: hold the file until someone answers
async function holdFileForStation(fileId, detail) {
  await pool.query(
    `UPDATE uploaded_files SET identity_status = 'needs_confirm', identity_detail = $2 WHERE id = $1`,
    [fileId, JSON.stringify(detail)]
  );
}

// Someone said Yes, it belongs to this station
async function confirmFileStation(fileId, userId) {
  const result = await pool.query(
    `UPDATE uploaded_files
     SET    identity_status = 'confirmed', identity_confirmed_by = $2, identity_confirmed_at = NOW()
     WHERE  id = $1 AND identity_status = 'needs_confirm'
     RETURNING *`,
    [fileId, userId]
  );
  return result.rows[0] || null;
}

// Parsed files at the same station and stream whose dates overlap this file, oldest upload first
async function getOverlappingParsedFiles(file, stationId) {
  if (!stationId || !file.stream_name || !file.date_range_start || !file.date_range_end) return [];
  const result = await pool.query(
    `SELECT uf.*
     FROM   uploaded_files uf
     JOIN   field_visits fv ON fv.id = uf.visit_id
     WHERE  fv.station_id = $1
       AND  uf.id <> $2
       AND  uf.stream_name = $3
       AND  uf.parse_status = 'parsed'
       AND  uf.identity_status IS DISTINCT FROM 'needs_confirm'
       AND  uf.date_range_start <= $5 AND uf.date_range_end >= $4
     ORDER  BY uf.uploaded_at, uf.id`,
    [stationId, file.id, file.stream_name, file.date_range_start, file.date_range_end]
  );
  return result.rows;
}

// stub — used in Phase 2
async function getMeasurementsByStream(streamId, from, to, limit = 10000) {
  const result = await pool.query(
    `SELECT rm.measured_at, rm.value_numeric, rm.value_text, rm.is_interference,
            p.name AS phenomenon_name, p.unit
     FROM   raw_measurements rm
     JOIN   phenomena p ON p.id = rm.phenomenon_id
     WHERE  rm.stream_id = $1
       AND  rm.measured_at BETWEEN $2 AND $3
       AND  rm.is_interference = false
     ORDER  BY rm.measured_at
     LIMIT  $4`,
    [streamId, from, to, limit]
  );
  return result.rows;
}

async function getMeasurementCount(fileId) {
  const result = await pool.query(
    `SELECT COUNT(*)::integer AS count FROM raw_measurements WHERE file_id = $1`,
    [fileId]
  );
  return result.rows[0].count;
}


// =============================================================
// RAINFALL PROCESSING
// =============================================================

// Raw rainfall tips for a station — sorted by time, with current flag
async function getRawTipsForStation(stationId) {
  const result = await pool.query(
    `SELECT rm.id, rm.stream_id, rm.measured_at, rm.value_numeric, rm.qa_flag, rm.flag_reason
     FROM   raw_measurements rm
     JOIN   station_data_streams sds ON sds.id = rm.stream_id
     JOIN   phenomena p ON p.id = rm.phenomenon_id
     WHERE  sds.station_id = $1
       AND  p.name = 'rain_tip'
       AND  rm.is_interference = false
     ORDER  BY rm.measured_at`,
    [stationId]
  );
  return result.rows;
}

async function getRawTipsForStationFiltered(stationId, { from, to } = {}) {
  const result = await pool.query(
    `SELECT rm.measured_at, rm.value_numeric, rm.qa_flag, rm.flag_reason
     FROM   raw_measurements rm
     JOIN   station_data_streams sds ON sds.id = rm.stream_id
     JOIN   phenomena p ON p.id = rm.phenomenon_id
     WHERE  sds.station_id = $1
       AND  p.name = 'rain_tip'
       AND  rm.is_interference = false
       AND  ($2::timestamptz IS NULL OR rm.measured_at >= $2)
       AND  ($3::timestamptz IS NULL OR rm.measured_at <= $3)
     ORDER  BY rm.measured_at`,
    [stationId, from || null, to || null]
  );
  return result.rows;
}

// Interference event timestamps for a station — used for ±600s interfere window.
//
// Uses actual logger interference events (Coupler Detached / Host Connected)
// stored in raw_measurements (is_interference = true) rather than
// field_visits.visited_at. This is the JS equivalent of R's logg_interfere
// table (auto-extracted from the logger file itself).
//
// Reason: visited_at reflects when the technician submitted the visit in the
// app, which may be hours after the physical download (e.g. from home). The
// interference event timestamp in the file is the true anchor for the ±600s
// false-tip window.
//
// Also carries raining flag (R spec line 156): if the technician confirmed it
// was raining during that visit, tips near the logger connection are real
// rainfall and must not be flagged as interfere.
async function getVisitTimestampsForStation(stationId) {
  const result = await pool.query(
    `SELECT rm.measured_at,
            EXISTS (
              SELECT 1 FROM manual_readings mr
              WHERE  mr.visit_id     = uf.visit_id
                AND  mr.reading_type = 'raining'
                AND  mr.value_text   = 'true'
            ) AS raining
     FROM   raw_measurements rm
     JOIN   station_data_streams sds ON sds.id  = rm.stream_id
     JOIN   uploaded_files        uf  ON uf.id   = rm.file_id
     WHERE  sds.station_id    = $1
       AND  rm.is_interference = true
       AND  uf.parse_status    = 'parsed'
     ORDER  BY rm.measured_at`,
    [stationId]
  );
  return result.rows.map(r => ({ time: new Date(r.measured_at), raining: r.raining }));
}

// Pseudo-event windows anchored to logger_downloaded_at (the Host Connected event —
// the exact moment the technician plugged the cable in to download data).
// Window = [logger_downloaded_at - 10 min, logger_downloaded_at + 10 min].
// Falls back to date_range_end if logger_downloaded_at is not populated (older files).
// Returns reason per window: 'manual_tip' or 'non_rainfall_entry'.
async function getPseudoEventWindows(stationId) {
  const result = await pool.query(
    `SELECT
       COALESCE(MAX(uf.logger_downloaded_at), MAX(uf.date_range_end)) - INTERVAL '10 minutes' AS window_start,
       COALESCE(MAX(uf.logger_downloaded_at), MAX(uf.date_range_end)) + INTERVAL '10 minutes' AS window_end,
       CASE
         WHEN mr.reading_type = 'did_tip'    THEN 'manual_tip'
         WHEN mr.reading_type = 'event_type' THEN 'non_rainfall_entry'
       END AS reason
     FROM   field_visits fv
     JOIN   manual_readings mr ON mr.visit_id = fv.id
     JOIN   uploaded_files  uf ON uf.visit_id = fv.id
     WHERE  fv.station_id = $1
       AND  fv.status IN ('draft', 'submitted', 'approved', 'flagged')
       AND  (
              (mr.reading_type = 'did_tip'    AND mr.value_text = 'yes')
           OR (mr.reading_type = 'event_type' AND mr.value_text = 'pseudo_events')
            )
       -- Suppress manual-tip window when technician confirmed it was raining:
       -- a bucket tip during active rainfall should not erase real rain tips.
       -- (non-rainfall water entry / pseudo_events is deliberate and is NOT suppressed)
       AND NOT (
         mr.reading_type = 'did_tip'
         AND EXISTS (
           SELECT 1 FROM manual_readings mr2
           WHERE  mr2.visit_id      = fv.id
             AND  mr2.reading_type  = 'raining'
             AND  mr2.value_text    = 'true'
         )
       )
       AND  uf.stream_name  = 'raw_rainfall'
       AND  uf.parse_status = 'parsed'
       AND  COALESCE(uf.logger_downloaded_at, uf.date_range_end) IS NOT NULL
     GROUP  BY fv.id, mr.reading_type`,
    [stationId]
  );
  return result.rows.map(r => ({ start: new Date(r.window_start), end: new Date(r.window_end), reason: r.reason }));
}

// Bulk-update flag + reason on raw_measurements — only changed rows are passed in
async function bulkUpdateFlags(updates) {
  if (!updates.length) return;
  const ids     = updates.map(u => u.id);
  const flags   = updates.map(u => u.flag);   // null = valid (clears flag)
  const reasons = updates.map(u => u.reason); // null = valid (clears reason)
  await pool.query(
    `UPDATE raw_measurements rm
     SET    qa_flag     = u.flag,
            flag_reason = u.reason
     FROM   unnest($1::bigint[], $2::text[], $3::text[]) AS u(id, flag, reason)
     WHERE  rm.id = u.id`,
    [ids, flags, reasons]
  );
}

// A station's results always match its raw data: the calculation replaces all of the station's rows in one
// transaction, so results from removed files never stay behind (rows = [] clears them).
async function replaceStationResults(table, stationId, rows, write) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`DELETE FROM ${table} WHERE station_id = $1`, [stationId]);
    if (rows.length) await write(rows, client);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
const replaceStationRainfall    = (stationId, rows) => replaceStationResults('rainfall', stationId, rows, upsertRainfallRows);
const replaceStationGroundwater = (stationId, rows) => replaceStationResults('groundwater_levels', stationId, rows, upsertGroundwaterLevels);

// Upsert 5-min rainfall aggregates — recalculated on every processing run
async function upsertRainfallRows(rows, client = pool) {
  if (!rows.length) return;
  const stationIds        = rows.map(r => r.stationId);
  const streamIds         = rows.map(r => r.streamId);
  const starts            = rows.map(r => r.periodStart);
  const rainMms           = rows.map(r => r.rainMm);
  const tipCounts         = rows.map(r => r.tipCount);
  const validTipss        = rows.map(r => r.validTips);
  const doubleTipCounts   = rows.map(r => r.doubleTipCount);
  const interfereCounts   = rows.map(r => r.interfereCount);
  const pseudoEventCounts = rows.map(r => r.pseudoEventCount);
  const manualTipCounts   = rows.map(r => r.manualTipCount);
  const nonRainfallCounts = rows.map(r => r.nonRainfallCount);
  const anomalies         = rows.map(r => r.isAnomaly);

  await client.query(
    `INSERT INTO rainfall
       (station_id, stream_id, period_start, rain_mm, tip_count, valid_tips,
        double_tip_count, interfere_count, pseudo_event_count,
        manual_tip_count, non_rainfall_count, is_anomaly)
     SELECT * FROM unnest(
       $1::int[], $2::int[], $3::timestamptz[],
       $4::numeric[], $5::int[], $6::int[],
       $7::int[], $8::int[], $9::int[],
       $10::int[], $11::int[], $12::bool[]
     )
     ON CONFLICT (stream_id, period_start) DO UPDATE SET
       rain_mm            = EXCLUDED.rain_mm,
       tip_count          = EXCLUDED.tip_count,
       valid_tips         = EXCLUDED.valid_tips,
       double_tip_count   = EXCLUDED.double_tip_count,
       interfere_count    = EXCLUDED.interfere_count,
       pseudo_event_count = EXCLUDED.pseudo_event_count,
       manual_tip_count   = EXCLUDED.manual_tip_count,
       non_rainfall_count = EXCLUDED.non_rainfall_count,
       is_anomaly         = EXCLUDED.is_anomaly,
       processed_at       = NOW()`,
    [stationIds, streamIds, starts, rainMms, tipCounts, validTipss,
     doubleTipCounts, interfereCounts, pseudoEventCounts,
     manualTipCounts, nonRainfallCounts, anomalies]
  );
}

// Query rainfall aggregates at any resolution — aggregation happens here at runtime
// resolution: '5min' | '10min' | 'hourly' | 'daily' | 'saws_daily' | 'monthly' | 'yearly'
async function getRainfallData(stationId, from, to, resolution = 'daily') {
  if (resolution === '5min') {
    const result = await pool.query(
      `SELECT period_start, rain_mm, tip_count, valid_tips,
              double_tip_count, interfere_count, pseudo_event_count,
              manual_tip_count, non_rainfall_count,
              is_anomaly AS has_anomaly
       FROM   rainfall
       WHERE  station_id = $1
         AND  period_start BETWEEN $2 AND $3
       ORDER  BY period_start`,
      [stationId, from, to]
    );
    return result.rows;
  }

  // Validated against fixed map — safe to interpolate into SQL
  const truncMap = {
    '10min':    `DATE_TRUNC('hour', period_start) + INTERVAL '10 minutes' * FLOOR(EXTRACT(MINUTE FROM period_start) / 10)`,
    hourly:     `DATE_TRUNC('hour',  period_start)`,
    // Days, months and years start at SA midnight, whatever the database server's time zone
    daily:      `DATE_TRUNC('day',   period_start, 'Africa/Johannesburg')`,
    saws_daily: `DATE_TRUNC('day',   period_start - INTERVAL '8 hours', 'Africa/Johannesburg') + INTERVAL '8 hours'`,
    monthly:    `DATE_TRUNC('month', period_start, 'Africa/Johannesburg')`,
    yearly:     `DATE_TRUNC('year',  period_start, 'Africa/Johannesburg')`,
  };
  if (!truncMap[resolution]) throw new Error(`Invalid resolution: ${resolution}`);
  const trunc = truncMap[resolution];

  const result = await pool.query(
    `SELECT
       ${trunc}                            AS period_start,
       SUM(rain_mm)::numeric(8,3)          AS rain_mm,
       SUM(tip_count)::integer             AS tip_count,
       SUM(valid_tips)::integer            AS valid_tips,
       SUM(double_tip_count)::integer      AS double_tip_count,
       SUM(interfere_count)::integer       AS interfere_count,
       SUM(pseudo_event_count)::integer    AS pseudo_event_count,
       SUM(manual_tip_count)::integer      AS manual_tip_count,
       SUM(non_rainfall_count)::integer    AS non_rainfall_count,
       BOOL_OR(is_anomaly)                 AS has_anomaly
     FROM   rainfall
     WHERE  station_id = $1
       AND  period_start BETWEEN $2 AND $3
     GROUP  BY ${trunc}
     ORDER  BY ${trunc}`,
    [stationId, from, to]
  );
  return result.rows;
}


// Single-row summary of rainfall for a station over a date range
async function getRainfallSummary(stationId, from, to) {
  const result = await pool.query(
    `SELECT
       COUNT(*)::integer                                        AS period_count,
       COALESCE(SUM(rain_mm), 0)                               AS total_mm,
       COALESCE(SUM(tip_count), 0)::integer                    AS total_tips,
       COALESCE(SUM(valid_tips), 0)::integer                   AS total_valid,
       COALESCE(SUM(double_tip_count), 0)::integer             AS double_tip_count,
       COALESCE(SUM(interfere_count), 0)::integer              AS interfere_count,
       COALESCE(SUM(pseudo_event_count), 0)::integer           AS pseudo_event_count,
       COALESCE(SUM(manual_tip_count), 0)::integer             AS manual_tip_count,
       COALESCE(SUM(non_rainfall_count), 0)::integer           AS non_rainfall_count,
       COUNT(*) FILTER (WHERE is_anomaly)::integer             AS anomaly_count,
       MIN(period_start)                                       AS first_record,
       MAX(period_start)                                       AS last_record,
       (SELECT MIN(period_start) FROM rainfall WHERE station_id = $1) AS earliest_record
     FROM rainfall
     WHERE station_id = $1
       AND period_start BETWEEN $2 AND $3`,
    [stationId, from, to]
  );
  return result.rows[0];
}


// =============================================================
// LOOKUPS — PHENOMENA
// =============================================================

async function getPhenomenonByName(name) {
  const result = await pool.query(
    `SELECT * FROM phenomena WHERE name = $1`,
    [name]
  );
  return result.rows[0] || null;
}

async function createPhenomenon({ name, displayName, dataFamily, unit, measure, varType, phenType }) {
  const result = await pool.query(
    `INSERT INTO phenomena (name, display_name, data_family, unit, measure, var_type, phen_type)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     RETURNING *`,
    [name, displayName, dataFamily, unit, measure, varType, phenType ?? null]
  );
  return result.rows[0];
}

async function updatePhenomenon(id, { displayName, phenType, dataFamily, unit, measure, varType }) {
  const result = await pool.query(
    `UPDATE phenomena
     SET display_name = $2, phen_type = $3, data_family = $4, unit = $5, measure = $6, var_type = $7
     WHERE id = $1
     RETURNING *`,
    [id, displayName, phenType ?? null, dataFamily, unit, measure, varType]
  );
  return result.rows[0] ?? null;
}

// Returns a map keyed by phenomenon name — load once at parser startup
async function getAllPhenomena() {
  const result = await pool.query(`SELECT * FROM phenomena ORDER BY name`);
  const map = {};
  for (const row of result.rows) map[row.name] = row;
  return map;
}


// =============================================================
// LOOKUPS — STREAMS
// =============================================================

async function getOrCreateStream(stationId, streamName) {
  const existing = await pool.query(
    `SELECT id FROM station_data_streams WHERE station_id = $1 AND stream_name = $2`,
    [stationId, streamName]
  );
  if (existing.rows[0]) return existing.rows[0].id;

  const created = await pool.query(
    `INSERT INTO station_data_streams (station_id, stream_name, record_interval_type)
     VALUES ($1, $2, 'continuous')
     ON CONFLICT (station_id, stream_name) DO UPDATE SET station_id = EXCLUDED.station_id
     RETURNING id`,
    [stationId, streamName]
  );
  return created.rows[0].id;
}


// =============================================================
// USERS
// =============================================================

async function getUserById(id) {
  const result = await pool.query(`SELECT * FROM users WHERE id = $1`, [id]);
  return result.rows[0] || null;
}

async function getUserByEmail(email) {
  const result = await pool.query(`SELECT * FROM users WHERE email = $1`, [email]);
  return result.rows[0] || null;
}

// role filter: 'technician' | 'technician_lead' | 'data_manager' | undefined (all)
async function getAllUsers({ role } = {}) {
  const params = [];
  const clauses = ['1=1'];
  if (role) { params.push(role); clauses.push(`role = $${params.length}`); }
  const result = await pool.query(
    `SELECT id, email, full_name, display_name, initials, role, department, active, is_admin, last_login, created_at,
            (auth_provider_id IS NOT NULL) AS linked
     FROM   users
     WHERE  ${clauses.join(' AND ')}
     ORDER  BY full_name`,
    params
  );
  return result.rows;
}

// Accounts not yet linked to a Kratos identity (e.g. created under the old Keycloak sign-in)
async function getUnlinkedUsers() {
  const result = await pool.query(
    `SELECT id, email, full_name, role, active, auth_provider FROM users
     WHERE auth_provider_id IS NULL ORDER BY active DESC, full_name`);
  return result.rows;
}

// Link an account to its Kratos identity. Only an unlinked row is changed; the UNIQUE index on
// auth_provider_id refuses an identity that already belongs to another account (error 23505).
async function linkUserToKratos(id, identityId) {
  const result = await pool.query(
    `UPDATE users SET auth_provider = 'kratos', auth_provider_id = $2
     WHERE id = $1 AND auth_provider_id IS NULL RETURNING id, email, auth_provider_id`,
    [id, identityId]);
  return result.rows[0] || null;
}

async function createUser({ email, fullName, initials, role, department, authProviderId }) {
  const result = await pool.query(
    `INSERT INTO users (email, full_name, display_name, initials, role, department, active, auth_provider, auth_provider_id, password_change_required)
     VALUES ($1, $2, $2, $3, $4, $5, true, 'kratos', $6, true)
     RETURNING id, email, full_name, display_name, initials, role, department, active, created_at`,
    [email, fullName, initials, role, department ?? null, authProviderId ?? null]
  );
  return result.rows[0];
}

async function clearPasswordChangeRequired(id) {
  await pool.query('UPDATE users SET password_change_required = false WHERE id = $1', [id]);
}

async function setPasswordChangeRequired(id) {
  await pool.query('UPDATE users SET password_change_required = true WHERE id = $1', [id]);
}

async function countOtherAdmins(id) {
  const r = await pool.query('SELECT COUNT(*)::int AS n FROM users WHERE is_admin AND active AND id <> $1', [id]);
  return r.rows[0].n;
}

async function updateUser(id, { role, active, department, isAdmin }) {
  const sets = [];
  const vals = [id];
  let i = 2;
  if (role       !== undefined) { sets.push(`role = $${i++}`);       vals.push(role); }
  // Admin privileges only exist on data managers: leaving that role drops them
  if (isAdmin    !== undefined) { sets.push(`is_admin = $${i++}`);   vals.push(isAdmin); }
  else if (role !== undefined && role !== 'data_manager') { sets.push('is_admin = false'); }
  if (active     !== undefined) { sets.push(`active = $${i++}`);     vals.push(active); }
  if (department !== undefined) { sets.push(`department = $${i++}`); vals.push(department); }
  if (!sets.length) return null;
  const result = await pool.query(
    `UPDATE users SET ${sets.join(', ')} WHERE id = $1
     RETURNING id, email, full_name, display_name, initials, role, department, active, is_admin`,
    vals
  );
  return result.rows[0] || null;
}


// =============================================================
// DASHBOARD — Phase 2 prep (stubs)
// =============================================================

// Stations where time since the last visit (drafts do not count) exceeds their visit_frequency_days.
// Stations never visited are always overdue.
async function getOverdueStations() {
  const result = await pool.query(`
    SELECT s.id, s.name, s.display_name, s.data_family, s.region,
           s.visit_frequency_days,
           s.assigned_technician_id,
           u.full_name AS assigned_technician_name,
           MAX(fv.visited_at) AS last_visited_at,
           EXTRACT(DAY FROM NOW() - MAX(fv.visited_at))::int AS days_since_visit
    FROM   stations s
    LEFT JOIN field_visits fv ON fv.station_id = s.id AND fv.status <> 'draft'
    LEFT JOIN users u ON u.id = s.assigned_technician_id
    WHERE  s.active = true
    GROUP  BY s.id, u.full_name
    HAVING MAX(fv.visited_at) IS NULL
        OR NOW() - MAX(fv.visited_at) > (s.visit_frequency_days * INTERVAL '1 day')
    ORDER  BY days_since_visit DESC NULLS FIRST
  `);
  return result.rows;
}

async function assignVisit(visitId, technicianId) {
  const result = await pool.query(
    `UPDATE field_visits
     SET assigned_technician_id = $2
     WHERE id = $1
     RETURNING *`,
    [visitId, technicianId]
  );
  return result.rows[0] || null;
}

async function getRecentVisitsAllStations(limit = 20) {
  const result = await pool.query(
    `SELECT fv.id, fv.visited_at, fv.status,
            s.display_name AS station_name,
            u.full_name    AS technician_name
     FROM   field_visits fv
     JOIN   stations s ON s.id = fv.station_id
     JOIN   users    u ON u.id = fv.technician_id
     ORDER  BY fv.visited_at DESC
     LIMIT  $1`,
    [limit]
  );
  return result.rows;
}

async function getStationsNotVisitedSince(date) {
  const result = await pool.query(
    `SELECT s.id, s.display_name, s.data_family, s.region,
            MAX(fv.visited_at) AS last_visited
     FROM   stations s
     LEFT JOIN field_visits fv ON fv.station_id = s.id AND fv.status <> 'draft'
     WHERE  s.active = true
     GROUP  BY s.id
     HAVING MAX(fv.visited_at) < $1 OR MAX(fv.visited_at) IS NULL
     ORDER  BY last_visited NULLS FIRST`,
    [date]
  );
  return result.rows;
}

async function getGroundwaterStationsMissingDipper() {
  const result = await pool.query(
    `SELECT s.id, s.display_name, fv.id AS visit_id, fv.visited_at
     FROM   stations s
     JOIN   field_visits fv ON fv.station_id = s.id
     WHERE  s.data_family = 'groundwater'
       AND  s.active = true
       AND  fv.status <> 'draft'
       -- the dipper reading belongs to a visit that downloaded the logger; other visits (maintenance only) are not checked
       AND  EXISTS (SELECT 1 FROM manual_readings dl WHERE dl.visit_id = fv.id
                      AND dl.reading_type = 'logger_activities' AND dl.value_text LIKE '%logger_download%')
       AND  fv.visited_at = (
              SELECT MAX(v2.visited_at)
              FROM   field_visits v2
              WHERE  v2.station_id = s.id AND v2.status <> 'draft'
                AND  EXISTS (SELECT 1 FROM manual_readings dl2 WHERE dl2.visit_id = v2.id
                               AND dl2.reading_type = 'logger_activities' AND dl2.value_text LIKE '%logger_download%')
            )
       AND  NOT EXISTS (
              SELECT 1 FROM manual_readings mr
              WHERE  mr.visit_id = fv.id
                AND  mr.reading_type = 'dipper_depth'
            )
     ORDER  BY fv.visited_at DESC`
  );
  return result.rows;
}

async function getFilesWithParseErrors({ technicianId } = {}) {
  // When technicianId is supplied, scope to files on stations assigned to that technician
  // or files they uploaded themselves — used for the technician's own error feed.
  const params = [];
  let where = `WHERE (uf.parse_status = 'error' OR uf.rainfall_status = 'error')`;
  if (technicianId != null) {
    params.push(technicianId);
    where += ` AND (s.assigned_technician_id = $${params.length} OR fv.technician_id = $${params.length})`;
  }
  const result = await pool.query(
    `SELECT uf.id, uf.original_name, uf.parse_error, uf.rainfall_error, uf.uploaded_at,
            s.id           AS station_id,
            s.display_name AS station_name,
            s.data_family,
            u.full_name    AS technician_name,
            fv.technician_id,
            ub.full_name   AS uploaded_by_name,
            uf.identity_status,
            CASE WHEN uf.parse_status = 'error' THEN 'parse' ELSE 'calculation' END AS error_type
     FROM   uploaded_files uf
     JOIN   field_visits fv ON fv.id = uf.visit_id
     JOIN   stations     s  ON s.id  = fv.station_id
     JOIN   users        u  ON u.id  = fv.technician_id
     LEFT JOIN users     ub ON ub.id = uf.uploaded_by
     ${where}
     ORDER  BY uf.uploaded_at DESC`,
    params
  );
  return result.rows;
}

async function getStationDataCoverage(stationId) {
  const result = await pool.query(
    `SELECT sds.stream_name,
            MIN(uf.date_range_start) AS coverage_start,
            MAX(uf.date_range_end)   AS coverage_end,
            COUNT(uf.id)::integer    AS file_count
     FROM   station_data_streams sds
     JOIN   uploaded_files uf ON uf.visit_id IN (
              SELECT id FROM field_visits WHERE station_id = $1
            )
     WHERE  sds.station_id = $1
     GROUP  BY sds.stream_name
     ORDER  BY sds.stream_name`,
    [stationId]
  );
  return result.rows;
}


// =============================================================
// GROUNDWATER PROCESSING
// =============================================================

async function getRawGroundwaterForStation(stationId) {
  const result = await pool.query(
    `SELECT rm.id, rm.stream_id, rm.measured_at, rm.value_numeric,
            p.name AS phenomenon_name
     FROM   raw_measurements rm
     JOIN   station_data_streams sds ON sds.id = rm.stream_id
     JOIN   phenomena p ON p.id = rm.phenomenon_id
     WHERE  sds.station_id = $1
       AND  p.name IN ('water_level_smp', 'water_temp_smp', 'conductivity_smp')
       AND  rm.is_interference = false
     ORDER  BY rm.measured_at`,
    [stationId]
  );
  return result.rows;
}

async function getBaroSeriesForStation(stationId) {
  const result = await pool.query(
    `SELECT rm.measured_at, rm.value_numeric
     FROM   raw_measurements rm
     JOIN   station_data_streams sds ON sds.id = rm.stream_id
     JOIN   phenomena p ON p.id = rm.phenomenon_id
     WHERE  sds.station_id = (SELECT baro_station_id FROM stations WHERE id = $1)
       AND  p.name = 'baro_pressure_smp'
       AND  rm.is_interference = false
     ORDER  BY rm.measured_at`,
    [stationId]
  );
  return result.rows;
}

async function getDipperAnchorReadings(stationId) {
  const result = await pool.query(
    `SELECT fv.id AS visit_id,
            dr.recorded_at,
            dr.value_numeric AS dipper_depth_m,
            COALESCE(cv.value_numeric, s.casing_ht_m) AS casing_ht_m
     FROM   field_visits fv
     JOIN   stations s ON s.id = fv.station_id
     JOIN   manual_readings dr
            ON dr.visit_id = fv.id AND dr.reading_type = 'dipper_depth'
     LEFT JOIN manual_readings cv
            ON cv.visit_id = fv.id AND cv.reading_type = 'casing_ht_verification'
     WHERE  fv.station_id = $1
       AND  dr.value_numeric IS NOT NULL
     ORDER  BY dr.recorded_at`,
    [stationId]
  );
  return result.rows;
}

async function getDataHandlesForStation(stationId) {
  const result = await pool.query(
    `SELECT id, handle_type, start_at, end_at, notes
     FROM   data_handles
     WHERE  station_id = $1
       AND  qa = TRUE
     ORDER  BY start_at`,
    [stationId]
  );
  return result.rows;
}

async function upsertGroundwaterLevels(rows, client = pool) {
  if (!rows.length) return;
  const stationIds   = rows.map(r => r.stationId);
  const streamIds    = rows.map(r => r.streamId);
  const measuredAts  = rows.map(r => r.measuredAt);
  const levelMRaws   = rows.map(r => r.levelMRaw         ?? null);
  const baroKpas     = rows.map(r => r.baroKpa           ?? null);
  const levelMComps  = rows.map(r => r.levelMComp        ?? null);
  const tempCs       = rows.map(r => r.tempC             ?? null);
  const condUs       = rows.map(r => r.conductivityUsCm  ?? null);
  const btOutliers   = rows.map(r => r.btOutlier         ?? false);
  const btRules      = rows.map(r => r.btOutlierRule     ?? null);
  const levelMCleans = rows.map(r => r.levelMCleaned     ?? null);
  const driftOffsets = rows.map(r => r.driftOffsetM      ?? null);
  const levelMAsls   = rows.map(r => r.levelMAsl         ?? null);

  await client.query(
    `INSERT INTO groundwater_levels
       (station_id, stream_id, measured_at,
        level_m_raw, baro_kpa, level_m_comp,
        temp_c, conductivity_us_cm,
        bt_outlier, bt_outlier_rule,
        level_m_cleaned, drift_offset_m, level_m_asl)
     SELECT * FROM unnest(
       $1::int[], $2::int[], $3::timestamptz[],
       $4::numeric[], $5::numeric[], $6::numeric[],
       $7::numeric[], $8::numeric[],
       $9::bool[], $10::text[],
       $11::numeric[], $12::numeric[], $13::numeric[]
     )
     ON CONFLICT (stream_id, measured_at) DO UPDATE SET
       level_m_raw        = EXCLUDED.level_m_raw,
       baro_kpa           = EXCLUDED.baro_kpa,
       level_m_comp       = EXCLUDED.level_m_comp,
       temp_c             = EXCLUDED.temp_c,
       conductivity_us_cm = EXCLUDED.conductivity_us_cm,
       bt_outlier         = EXCLUDED.bt_outlier,
       bt_outlier_rule    = EXCLUDED.bt_outlier_rule,
       level_m_cleaned    = EXCLUDED.level_m_cleaned,
       drift_offset_m     = EXCLUDED.drift_offset_m,
       level_m_asl        = EXCLUDED.level_m_asl,
       processed_at       = NOW()`,
    [stationIds, streamIds, measuredAts, levelMRaws, baroKpas, levelMComps,
     tempCs, condUs, btOutliers, btRules, levelMCleans, driftOffsets, levelMAsls]
  );
}

async function getBarologgerSeries(stationId, from, to) {
  const result = await pool.query(
    `SELECT rm.measured_at,
            MAX(rm.value_numeric) FILTER (WHERE p.name = 'baro_pressure_smp') AS pressure_kpa,
            MAX(rm.value_numeric) FILTER (WHERE p.name = 'water_temp_smp')    AS temp_c
     FROM   raw_measurements rm
     JOIN   station_data_streams sds ON sds.id = rm.stream_id
     JOIN   phenomena p ON p.id = rm.phenomenon_id
     WHERE  sds.station_id = $1
       AND  p.name IN ('baro_pressure_smp', 'water_temp_smp')
       AND  rm.is_interference = false
       AND  ($2::timestamptz IS NULL OR rm.measured_at >= $2)
       AND  ($3::timestamptz IS NULL OR rm.measured_at <= $3)
     GROUP  BY rm.measured_at
     ORDER  BY rm.measured_at`,
    [stationId, from || null, to || null]
  );
  return result.rows;
}

async function getGroundwaterLevels(stationId, from, to) {
  const result = await pool.query(
    `SELECT measured_at, level_m_raw, baro_kpa, level_m_comp,
            bt_outlier, bt_outlier_rule, level_m_cleaned,
            drift_offset_m, level_m_asl, temp_c, conductivity_us_cm,
            processed_at
     FROM   groundwater_levels
     WHERE  station_id = $1
       AND  ($2::timestamptz IS NULL OR measured_at >= $2)
       AND  ($3::timestamptz IS NULL OR measured_at <= $3)
     ORDER  BY measured_at`,
    [stationId, from || null, to || null]
  );
  return result.rows;
}


// =============================================================
// Instrument history
// =============================================================

async function getInstrumentHistory(stationId) {
  const result = await pool.query(
    `SELECT ih.id, ih.instrument_type, ih.serial_no, ih.asset_no, ih.mm_per_tip,
            ih.effective_from, ih.notes, ih.created_at, ih.visit_id,
            u.full_name AS recorded_by_name,
            fv.visited_at
     FROM   instrument_history ih
     JOIN   users u        ON u.id  = ih.recorded_by
     LEFT   JOIN field_visits fv ON fv.id = ih.visit_id
     WHERE  ih.station_id = $1
     ORDER  BY ih.instrument_type, ih.effective_from DESC`,
    [stationId]
  );
  return result.rows;
}

async function getCalibrationPeriodsForStation(stationId) {
  const result = await pool.query(
    `SELECT serial_no, mm_per_tip, effective_from
     FROM   instrument_history
     WHERE  station_id      = $1
       AND  instrument_type = 'raingauge'
       AND  mm_per_tip      IS NOT NULL
     ORDER  BY effective_from ASC`,
    [stationId]
  );
  return result.rows;
}

// Who uploaded the station's files that currently carry a calculation error (they may rerun the calculation).
async function getCalcErrorUploaders(stationId) {
  const result = await pool.query(
    `SELECT DISTINCT fv.technician_id
     FROM   uploaded_files uf
     JOIN   field_visits fv ON fv.id = uf.visit_id
     WHERE  fv.station_id = $1 AND uf.rainfall_status = 'error'`,
    [stationId]
  );
  return result.rows.map(r => r.technician_id);
}

// Records the station calculation outcome (rainfall totals or groundwater levels) on all its read files.
async function setCalcStatusForStation(stationId, status, error = null) {
  await pool.query(
    `UPDATE uploaded_files
     SET    rainfall_status = $2,
            rainfall_error  = $3
     WHERE  visit_id IN (SELECT id FROM field_visits WHERE station_id = $1)
       AND  parse_status = 'parsed'`,
    [stationId, status, error]
  );
}

async function createInstrumentRecord({ stationId, instrumentType, serialNo, assetNo, mmPerTip, visitId, effectiveFrom, recordedBy, notes }) {
  // An identical record for the same visit is a repeated request (queued retry), not a new instrument
  const same = await pool.query(
    `SELECT * FROM instrument_history
     WHERE station_id = $1 AND instrument_type = $2
       AND serial_no   IS NOT DISTINCT FROM $3::text
       AND asset_no    IS NOT DISTINCT FROM $7::text
       AND visit_id    IS NOT DISTINCT FROM $4::integer
       AND mm_per_tip  IS NOT DISTINCT FROM $5::numeric
       AND notes       IS NOT DISTINCT FROM $6::text
     ORDER BY id LIMIT 1`,
    [stationId, instrumentType, serialNo ?? null, visitId ?? null, mmPerTip ?? null, notes ?? null, assetNo ?? null]
  );
  if (same.rows[0]) return same.rows[0];

  const result = await pool.query(
    `INSERT INTO instrument_history
       (station_id, instrument_type, serial_no, asset_no, mm_per_tip, visit_id, effective_from, recorded_by, notes)
     VALUES ($1, $2, $3, $9, $4, $5, $6, $7, $8)
     RETURNING *`,
    [stationId, instrumentType, serialNo ?? null, mmPerTip ?? null, visitId ?? null, effectiveFrom, recordedBy, notes ?? null, assetNo ?? null]
  );
  return result.rows[0];
}

// =============================================================
// Met instruments
// =============================================================

async function getMetInstrumentTypeById(id) {
  const result = await pool.query(
    `SELECT id, category, requires_sensitivity, serial_expected FROM met_instrument_types WHERE id = $1`,
    [id]
  );
  return result.rows[0] || null;
}

async function getSensorParametersForCalibration(stationSensorId) {
  const result = await pool.query(`
    SELECT mit.parameters
    FROM   station_sensors ss
    JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
    WHERE  ss.id = $1
  `, [stationSensorId]);
  return result.rows[0]?.parameters ?? null;
}

async function getAllMetInstrumentTypes() {
  const result = await pool.query(`
    SELECT id, label, category, manufacturer, model,
           parameters, requires_sensitivity, requires_transfer_std,
           transfer_std_parameters, maintenance_checks, active, serial_expected
    FROM   met_instrument_types
    WHERE  active = true
    ORDER  BY category, label
  `);
  return result.rows;
}

async function getMetInstrumentTypesByCategory(category) {
  const result = await pool.query(`
    SELECT id, label, category, manufacturer, model,
           parameters, requires_sensitivity, requires_transfer_std,
           transfer_std_parameters, maintenance_checks, active, serial_expected
    FROM   met_instrument_types
    WHERE  active = true AND category = $1
    ORDER  BY label
  `, [category]);
  return result.rows;
}

async function getActiveSensorsForStation(stationId) {
  const result = await pool.query(`
    SELECT ss.id, ss.station_id, ss.serial_no, ss.asset_no, ss.position_label, ss.sensitivity_value,
           ss.effective_from, ss.effective_to, ss.notes,
           mit.id AS instrument_type_id, mit.label, mit.category,
           mit.manufacturer, mit.model, mit.parameters,
           mit.requires_sensitivity, mit.requires_transfer_std,
           mit.transfer_std_parameters, mit.maintenance_checks, mit.serial_expected,
           u.full_name AS deployed_by_name,
           (EXISTS (SELECT 1 FROM calibration_checks cc WHERE cc.station_sensor_id = ss.id)
            OR EXISTS (SELECT 1 FROM manual_readings mr WHERE mr.reading_type LIKE 'smaint:' || ss.id || ':%')) AS has_records
    FROM   station_sensors ss
    JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
    LEFT   JOIN users u ON u.id = ss.deployed_by
    WHERE  ss.station_id = $1 AND ss.effective_to IS NULL
    ORDER  BY mit.category, mit.label
  `, [stationId]);
  return result.rows;
}

async function getSensorHistoryForStation(stationId) {
  const result = await pool.query(`
    SELECT ss.id, ss.station_id, ss.serial_no, ss.asset_no, ss.position_label, ss.sensitivity_value,
           ss.effective_from, ss.effective_to, ss.notes,
           mit.id AS instrument_type_id, mit.label, mit.category,
           mit.manufacturer, mit.model,
           u.full_name AS deployed_by_name
    FROM   station_sensors ss
    JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
    LEFT   JOIN users u ON u.id = ss.deployed_by
    WHERE  ss.station_id = $1
    ORDER  BY ss.effective_from DESC
  `, [stationId]);
  return result.rows;
}

async function assignSensorToStation({ stationId, instrumentTypeId, serialNo, assetNo, positionLabel, replacesSensorId, sensitivityValue, effectiveFrom, deployedBy, visitId, notes }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    if (replacesSensorId) {
      // A swap names the sensor being replaced, so exactly that deployment ends
      await client.query(`
        UPDATE station_sensors
        SET    effective_to = $1
        WHERE  id = $2 AND station_id = $3 AND effective_to IS NULL
      `, [effectiveFrom, replacesSensorId, stationId]);
    } else {
      // Otherwise the new sensor takes over from an open one of the same type in the same position
      // (unlabelled sensors behave as before; differently-labelled probes can sit side by side)
      await client.query(`
        UPDATE station_sensors
        SET    effective_to = $1
        WHERE  station_id = $2 AND instrument_type_id = $3 AND effective_to IS NULL
          AND  position_label IS NOT DISTINCT FROM $4::text
      `, [effectiveFrom, stationId, instrumentTypeId, positionLabel ?? null]);
    }
    const result = await client.query(`
      INSERT INTO station_sensors
        (station_id, instrument_type_id, serial_no, asset_no, position_label, sensitivity_value,
         effective_from, deployed_by, visit_id, notes)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING *
    `, [stationId, instrumentTypeId, serialNo ?? null, assetNo ?? null, positionLabel ?? null,
        sensitivityValue ?? null, effectiveFrom, deployedBy, visitId ?? null, notes ?? null]);
    await client.query('COMMIT');
    return result.rows[0];
  } catch (err) {
    await client.query('ROLLBACK');
    throw err;
  } finally {
    client.release();
  }
}

async function getActiveTransferStandards() {
  const result = await pool.query(`
    SELECT id, kit_label, manufacturer, model, serial_no,
           parameters, measurement_range, accuracy,
           certificate_number, calibration_lab,
           calibration_date, calibration_due_date, status,
           calibration_due_date < CURRENT_DATE AS overdue
    FROM   transfer_standards
    WHERE  status = 'active'
    ORDER  BY kit_label, model
  `);
  return result.rows;
}

// One check per sensor × parameter per visit. Lets the API answer a repeated request (a queued retry
// whose first reply was lost) with the stored check instead of inserting a second one.
async function findCalibrationCheck(visitId, stationSensorId, parameter) {
  const result = await pool.query(`
    SELECT cc.*, u.full_name AS technician_name
    FROM   calibration_checks cc
    LEFT   JOIN users u ON u.id = cc.technician_id
    WHERE  cc.visit_id = $1 AND cc.station_sensor_id = $2 AND cc.parameter = $3
    ORDER  BY cc.id
    LIMIT  1
  `, [visitId, stationSensorId, parameter]);
  return result.rows[0] || null;
}

async function createCalibrationCheck({
  visitId, stationSensorId, transferStandardId, parameter,
  calibrationDate, calibrationMethod,
  transferStdReading, sensorReading,
  asFoundError, withinTolerance,
  correctionApplied, offsetApplied,
  stationReadingPostCal, transferStdVerificationReading,
  asLeftError, postCalWithinTolerance,
  certificateIssued, certificateNumber,
  technicianId, remarks,
  actionTaken, offsetBefore, performedAt,
}) {
  const result = await pool.query(`
    WITH inserted AS (
      INSERT INTO calibration_checks (
        visit_id, station_sensor_id, transfer_standard_id, parameter,
        calibration_date, calibration_method,
        transfer_std_reading, sensor_reading,
        as_found_error, within_tolerance,
        correction_applied, offset_applied,
        station_reading_post_cal, transfer_std_verification_reading,
        as_left_error, post_cal_within_tolerance,
        certificate_issued, certificate_number,
        technician_id, remarks,
        action_taken, offset_before, performed_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,COALESCE($23, NOW())
      ) RETURNING *
    )
    SELECT i.*, u.full_name AS technician_name
    FROM   inserted i
    LEFT   JOIN users u ON u.id = i.technician_id
  `, [
    visitId, stationSensorId, transferStandardId, parameter,
    calibrationDate, calibrationMethod ?? 'Field verification',
    transferStdReading ?? null, sensorReading ?? null,
    asFoundError ?? null, withinTolerance ?? null,
    correctionApplied ?? false, offsetApplied ?? null,
    stationReadingPostCal ?? null, transferStdVerificationReading ?? null,
    asLeftError ?? null, postCalWithinTolerance ?? null,
    certificateIssued ?? null, certificateNumber ?? null,
    technicianId ?? null, remarks ?? null,
    actionTaken ?? null, offsetBefore ?? null, performedAt ?? null,
  ]);
  return result.rows[0];
}

// The total offset set in the datalogger for this sensor and parameter at a moment (default: now), as last
// recorded before then (0 if none). A check saved late (offline) still sees what was in effect when it was done.
async function getOffsetInEffect(stationSensorId, parameter, at = null) {
  const result = await pool.query(`
    SELECT offset_applied
    FROM   calibration_checks
    WHERE  station_sensor_id = $1 AND parameter = $2
      AND  action_taken = 'offset_applied' AND offset_applied IS NOT NULL
      AND  COALESCE(performed_at, created_at) <= COALESCE($3::timestamptz, NOW())
    ORDER  BY COALESCE(performed_at, created_at) DESC, id DESC
    LIMIT  1
  `, [stationSensorId, parameter, at]);
  return result.rows[0] ? Number(result.rows[0].offset_applied) : 0;
}

// Offset in effect for every calibrated parameter of the station's current sensors
async function getCurrentOffsetsForStation(stationId) {
  const result = await pool.query(`
    SELECT ss.id AS station_sensor_id, p.parameter,
           COALESCE((
             SELECT cc.offset_applied FROM calibration_checks cc
             WHERE  cc.station_sensor_id = ss.id AND cc.parameter = p.parameter
               AND  cc.action_taken = 'offset_applied' AND cc.offset_applied IS NOT NULL
             ORDER  BY COALESCE(cc.performed_at, cc.created_at) DESC, cc.id DESC LIMIT 1
           ), 0)::float AS "offset"
    FROM   station_sensors ss
    JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
    CROSS  JOIN LATERAL unnest(mit.transfer_std_parameters) AS p(parameter)
    WHERE  ss.station_id = $1 AND ss.effective_to IS NULL AND mit.requires_transfer_std
  `, [stationId]);
  return result.rows;
}

// Sensors worth a second look: out of tolerance at the last N checks in a row (N from the sensor type's
// review_rules, default 2), or marked for replacement / factory calibration at the latest check.
// stationId null = every active station (network-wide, for the Home page).
async function getCalibrationReview(stationId = null) {
  const result = await pool.query(`
    WITH ranked AS (
      SELECT cc.station_sensor_id, cc.parameter, cc.within_tolerance, cc.action_taken, cc.calibration_date,
             row_number() OVER (PARTITION BY cc.station_sensor_id, cc.parameter
                                ORDER BY COALESCE(cc.performed_at, cc.created_at) DESC, cc.id DESC) AS rn
      FROM   calibration_checks cc
      JOIN   station_sensors ss ON ss.id = cc.station_sensor_id
      WHERE  ($1::int IS NULL OR ss.station_id = $1) AND ss.effective_to IS NULL
    )
    SELECT r.station_sensor_id, r.parameter, r.within_tolerance, r.action_taken, r.calibration_date, r.rn,
           mit.label AS sensor_label, ss.serial_no, ss.asset_no, ss.position_label,
           st.id AS station_id, st.display_name AS station_name,
           COALESCE((mit.review_rules->>'consecutive_fails')::int, 2) AS needed
    FROM   ranked r
    JOIN   station_sensors ss       ON ss.id  = r.station_sensor_id
    JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
    JOIN   stations st              ON st.id  = ss.station_id
    WHERE  r.rn <= 10 AND st.active
    ORDER  BY r.station_sensor_id, r.parameter, r.rn
  `, [stationId]);

  const groups = new Map();
  for (const row of result.rows) {
    const key = `${row.station_sensor_id}:${row.parameter}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(row);
  }
  const flags = [];
  for (const rows of groups.values()) {
    const latest = rows[0];
    const needed = Math.max(1, latest.needed);
    let reason = null;
    if (latest.action_taken === 'replace_sensor') {
      reason = 'Marked for replacement or factory calibration';
    } else if (rows.length >= needed && rows.slice(0, needed).every(r => r.within_tolerance === false)) {
      reason = `Out of tolerance at the last ${needed} check${needed !== 1 ? 's' : ''}`;
    }
    if (reason) {
      flags.push({
        station_sensor_id: latest.station_sensor_id, parameter: latest.parameter, reason,
        sensor_label: latest.sensor_label, serial_no: latest.serial_no, asset_no: latest.asset_no,
        position_label: latest.position_label, last_check: latest.calibration_date,
        station_id: latest.station_id, station_name: latest.station_name,
      });
    }
  }
  return flags;
}

// Retire a sensor: now (during a visit) or from a given date (setting up a station's history).
// stationId, when given, makes sure the sensor belongs to that station.
async function decommissionSensor(stationSensorId, { stationId = null, effectiveTo = null } = {}) {
  const result = await pool.query(`
    UPDATE station_sensors
    SET    effective_to = GREATEST(COALESCE($2::timestamptz, NOW()), effective_from)   -- never before it was deployed
    WHERE  id = $1 AND effective_to IS NULL
      AND  ($3::int IS NULL OR station_id = $3)
    RETURNING *
  `, [stationSensorId, effectiveTo, stationId]);
  return result.rows[0] || null;
}

async function getStationSensorById(stationSensorId) {
  const result = await pool.query('SELECT * FROM station_sensors WHERE id = $1', [stationSensorId]);
  return result.rows[0] || null;
}

async function getCalibrationHistoryForStation(stationId) {
  const result = await pool.query(`
    SELECT cc.id, cc.parameter, cc.calibration_date,
           cc.transfer_std_reading, cc.sensor_reading, cc.as_found_error,
           cc.within_tolerance, cc.correction_applied,
           cc.as_left_error, cc.post_cal_within_tolerance,
           cc.offset_applied, cc.offset_before, cc.action_taken, cc.performed_at,
           cc.station_reading_post_cal, cc.transfer_std_verification_reading,
           (cc.as_found_error + COALESCE(cc.offset_before, 0)) AS raw_error,
           cc.remarks,
           fv.id   AS visit_id,
           fv.visited_at,
           mit.label          AS sensor_label,
           ss.serial_no       AS sensor_serial_no,
           ss.asset_no        AS sensor_asset_no,
           ss.position_label  AS sensor_position_label,
           ts.kit_label,
           ts.model           AS transfer_std_model,
           ts.serial_no       AS transfer_std_serial,
           u.full_name        AS technician_name
    FROM   calibration_checks cc
    JOIN   field_visits fv          ON fv.id  = cc.visit_id
    JOIN   station_sensors ss       ON ss.id  = cc.station_sensor_id
    JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
    JOIN   transfer_standards ts    ON ts.id  = cc.transfer_standard_id
    LEFT   JOIN users u             ON u.id   = cc.technician_id
    WHERE  fv.station_id = $1
    ORDER  BY cc.calibration_date DESC, mit.label, cc.parameter
  `, [stationId]);
  return result.rows;
}

async function getCalibrationChecksForVisit(visitId) {
  const result = await pool.query(`
    SELECT cc.*,
           (cc.as_found_error + COALESCE(cc.offset_before, 0)) AS raw_error,
           mit.label          AS sensor_label,
           mit.category       AS sensor_category,
           ss.serial_no       AS sensor_serial_no,
           ss.asset_no        AS sensor_asset_no,
           ss.position_label  AS sensor_position_label,
           ts.kit_label,
           ts.model           AS transfer_std_model,
           ts.serial_no       AS transfer_std_serial,
           u.full_name        AS technician_name
    FROM   calibration_checks cc
    JOIN   station_sensors ss       ON ss.id  = cc.station_sensor_id
    JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
    JOIN   transfer_standards ts    ON ts.id  = cc.transfer_standard_id
    LEFT   JOIN users u             ON u.id   = cc.technician_id
    WHERE  cc.visit_id = $1
    ORDER  BY cc.created_at
  `, [visitId]);
  return result.rows;
}

async function getMetData(stationId, { from, to, phenomena, resolution }) {
  // A station can log one phenomenon in several tables (e.g. five-minute and hourly). Within each SA hour use one
  // table per phenomenon, the one with the most values, so tables are never mixed and totals never counted twice.
  const picked = `
    WITH v AS (
      SELECT rm.stream_id, rm.measured_at, rm.value_numeric, p.name AS phenomenon,
             date_trunc('hour', rm.measured_at, 'Africa/Johannesburg') AS hr
      FROM   raw_measurements rm
      JOIN   station_data_streams sds ON sds.id = rm.stream_id
      JOIN   phenomena p              ON p.id   = rm.phenomenon_id
      WHERE  sds.station_id = $1
        AND  p.name = ANY($2)
        AND  rm.measured_at >= $3
        AND  rm.measured_at <= $4
    ),
    per_hour AS (
      SELECT phenomenon, hr, stream_id, COUNT(*) AS n,
             SUM(COUNT(*)) OVER (PARTITION BY phenomenon, stream_id) AS n_all
      FROM   v GROUP BY phenomenon, hr, stream_id
    ),
    pick AS (
      SELECT DISTINCT ON (phenomenon, hr) phenomenon, hr, stream_id
      FROM   per_hour
      ORDER  BY phenomenon, hr, n DESC, n_all DESC, stream_id
    ),
    chosen AS (
      SELECT v.* FROM v JOIN pick USING (phenomenon, hr, stream_id)
    )`;
  if (resolution === 'raw') {
    const result = await pool.query(`${picked}
      SELECT measured_at AS period, phenomenon, value_numeric AS value
      FROM   chosen
      ORDER  BY measured_at
    `, [stationId, phenomena, from, to]);
    return result.rows;
  }
  const result = await pool.query(`${picked}
    SELECT date_trunc($5, measured_at, 'Africa/Johannesburg') AS period,   -- SA days, whatever the server's time zone
           phenomenon,
           CASE WHEN phenomenon = 'rain_tot'
                THEN SUM(value_numeric)
                ELSE AVG(value_numeric) END AS value
    FROM   chosen
    GROUP  BY period, phenomenon
    ORDER  BY period
  `, [stationId, phenomena, from, to, resolution]);
  return result.rows;
}

async function getActiveColumnMappings() {
  const result = await pool.query(`
    SELECT cnm.raw_name, p.name AS phenomenon_name
    FROM column_name_mappings cnm
    LEFT JOIN phenomena p ON p.id = cnm.phenomenon_id
    WHERE cnm.status = 'active'
      AND p.name IS NOT NULL
  `);
  return Object.fromEntries(result.rows.map(r => [r.raw_name.toLowerCase(), r.phenomenon_name]));
}

async function upsertPendingColumnMapping(rawName, { dataFamily, sourceFileId, stationId, uzUnits, uzMeasure }) {
  const normalizedName = rawName.toLowerCase();
  await pool.query(`
    INSERT INTO column_name_mappings (raw_name, status, data_family, source_file_id, station_id, uz_units, uz_measure)
    VALUES ($1, 'pending', $2, $3, $4, $5, $6)
    ON CONFLICT (raw_name) DO UPDATE
      SET source_file_id = COALESCE(column_name_mappings.source_file_id, EXCLUDED.source_file_id),
          station_id     = COALESCE(column_name_mappings.station_id,     EXCLUDED.station_id),
          uz_units       = COALESCE(column_name_mappings.uz_units,       EXCLUDED.uz_units),
          uz_measure     = COALESCE(column_name_mappings.uz_measure,     EXCLUDED.uz_measure)
      WHERE column_name_mappings.status = 'pending'   -- active stays mapped; ignored stays ignored
  `, [normalizedName, dataFamily || null, sourceFileId || null, stationId || null, uzUnits || null, uzMeasure || null]);
  // Remember every file that raised this name, so its uploader sees it in Pheno
  if (sourceFileId) {
    await pool.query(`
      INSERT INTO column_mapping_files (mapping_id, file_id)
      SELECT id, $2 FROM column_name_mappings WHERE raw_name = $1
      ON CONFLICT DO NOTHING
    `, [normalizedName, sourceFileId]);
  }
}

// True when the user uploaded one of the files that raised this column name (uploader = the visit's technician).
async function isMappingFromUser(mappingId, userId) {
  const result = await pool.query(`
    SELECT 1
    FROM   column_mapping_files cmf
    JOIN   uploaded_files uf ON uf.id = cmf.file_id
    JOIN   field_visits   fv ON fv.id = uf.visit_id
    WHERE  cmf.mapping_id = $1 AND fv.technician_id = $2
    LIMIT  1
  `, [mappingId, userId]);
  return result.rowCount > 0;
}

async function flagFileUnmappedColumns(fileId) {
  await pool.query(
    `UPDATE uploaded_files SET has_unmapped_columns = true WHERE id = $1`,
    [fileId]
  );
}

async function clearFileUnmappedColumns(fileId) {
  await pool.query(
    `UPDATE uploaded_files SET has_unmapped_columns = false WHERE id = $1`,
    [fileId]
  );
}

// The name still has at least one uploaded file behind it (links are removed when a file is deleted)
const HAS_FILE = `(cnm.source_file_id IS NOT NULL
  OR EXISTS (SELECT 1 FROM column_mapping_files hf WHERE hf.mapping_id = cnm.id))`;

// Column names with the given status ('pending' or 'ignored').
// userId: only names raised by files that user uploaded. Omit for all (data managers with the admin flag).
async function getColumnMappingsByStatus(status, { userId = null } = {}) {
  const params = [status];
  // A pending name whose files have all been deleted or replaced has nothing left to map
  let mine = status === 'pending' ? `AND ${HAS_FILE}` : '';
  if (userId != null) {
    params.push(userId);
    mine += ` AND EXISTS (
      SELECT 1 FROM column_mapping_files cmf
      JOIN uploaded_files ouf ON ouf.id = cmf.file_id
      JOIN field_visits   ofv ON ofv.id = ouf.visit_id
      WHERE cmf.mapping_id = cnm.id AND ofv.technician_id = $2)`;
  }
  const result = await pool.query(`
    SELECT cnm.id, cnm.raw_name, cnm.data_family, cnm.uz_units, cnm.uz_measure, cnm.created_at,
           cnm.resolved_at, ru.full_name AS resolved_by_name,
           s.display_name AS station_name,
           uf.original_name AS source_file_name
    FROM column_name_mappings cnm
    LEFT JOIN stations s        ON s.id  = cnm.station_id
    LEFT JOIN uploaded_files uf ON uf.id = cnm.source_file_id
    LEFT JOIN users ru          ON ru.id = cnm.resolved_by
    WHERE cnm.status = $1
    ${mine}
    ORDER BY COALESCE(cnm.resolved_at, cnm.created_at) DESC
  `, params);
  return result.rows;
}

function getPendingColumnMappings(opts) {
  return getColumnMappingsByStatus('pending', opts);
}

// Lower-cased names someone chose to ignore: they never return to the pending list or flag a file.
async function getIgnoredColumnNames() {
  const result = await pool.query(`SELECT raw_name FROM column_name_mappings WHERE status = 'ignored'`);
  return new Set(result.rows.map(r => r.raw_name.toLowerCase()));
}

// Ignored → pending again (undo). Files that raised the name get their warning back.
async function restoreColumnMapping(id) {
  const result = await pool.query(`
    UPDATE column_name_mappings
    SET status = 'pending', resolved_by = NULL, resolved_at = NULL
    WHERE id = $1 AND status = 'ignored'
    RETURNING *
  `, [id]);
  if (result.rows[0]) {
    await pool.query(`
      UPDATE uploaded_files SET has_unmapped_columns = true
      WHERE id IN (SELECT file_id FROM column_mapping_files WHERE mapping_id = $1) AND parse_status = 'parsed'
    `, [id]);
  }
  return result.rows[0] || null;
}

// After a name is ignored: files that raised it lose their warning unless another name of theirs is still pending.
async function clearUnmappedFlagsAfterIgnore(id) {
  await pool.query(`
    UPDATE uploaded_files uf SET has_unmapped_columns = false
    WHERE uf.id IN (SELECT file_id FROM column_mapping_files WHERE mapping_id = $1)
      AND NOT EXISTS (
        SELECT 1 FROM column_mapping_files c2
        JOIN column_name_mappings m2 ON m2.id = c2.mapping_id
        WHERE c2.file_id = uf.id AND m2.status = 'pending')
  `, [id]);
}

// Read files that raised this name (used when it is mapped, so its readings are filled in).
async function getFilesForMapping(id) {
  const result = await pool.query(`
    SELECT uf.* FROM uploaded_files uf
    JOIN column_mapping_files cmf ON cmf.file_id = uf.id
    WHERE cmf.mapping_id = $1 AND uf.parse_status = 'parsed'
  `, [id]);
  return result.rows;
}

async function resolveColumnMapping(id, { phenomenonId, resolvedBy }) {
  const result = await pool.query(`
    UPDATE column_name_mappings
    SET status = 'active', phenomenon_id = $2, resolved_by = $3, resolved_at = NOW()
    WHERE id = $1
    RETURNING *
  `, [id, phenomenonId, resolvedBy || null]);
  return result.rows[0];
}

async function ignoreColumnMapping(id, resolvedBy) {
  const result = await pool.query(`
    UPDATE column_name_mappings
    SET status = 'ignored', resolved_by = $2, resolved_at = NOW()
    WHERE id = $1 AND status = 'pending'
    RETURNING *
  `, [id, resolvedBy || null]);
  return result.rows[0];
}

// Stop storing a mapped column name: it becomes ignored (restorable from the Ignored list)
async function ignoreActiveColumnMapping(id, resolvedBy) {
  const result = await pool.query(`
    UPDATE column_name_mappings
    SET status = 'ignored', phenomenon_id = NULL, resolved_by = $2, resolved_at = NOW()
    WHERE id = $1 AND status = 'active'
    RETURNING *
  `, [id, resolvedBy || null]);
  return result.rows[0];
}

async function getAllActiveMappings() {
  const result = await pool.query(`
    SELECT cnm.id, cnm.raw_name, cnm.data_family, cnm.uz_units, cnm.uz_measure,
           cnm.node_arid, cnm.node_efteon, cnm.node_fynbos, cnm.node_gfw, cnm.node_ndlovu,
           cnm.resolved_at, cnm.source_file_id,
           p.id AS phenomenon_id, p.name AS phenomenon_name, p.display_name AS phenomenon_display,
           p.phen_type, p.unit, p.measure,
           s.display_name AS station_name,
           u.display_name AS resolved_by_name
    FROM column_name_mappings cnm
    JOIN phenomena p ON p.id = cnm.phenomenon_id
    LEFT JOIN stations s ON s.id = cnm.station_id
    LEFT JOIN users u ON u.id = cnm.resolved_by
    WHERE cnm.status = 'active'
    ORDER BY cnm.raw_name
  `);
  return result.rows;
}

async function getParsedFilesForDataFamily(dataFamily) {
  const result = await pool.query(
    `SELECT uf.*
     FROM uploaded_files uf
     JOIN field_visits fv ON fv.id = uf.visit_id
     JOIN stations s ON s.id = fv.station_id
     WHERE s.data_family = $1
       AND uf.parse_status = 'parsed'
     ORDER BY uf.date_range_start ASC`,
    [dataFamily]
  );
  return result.rows;
}

async function getFlaggedFilesForDataFamily(dataFamily) {
  const result = await pool.query(
    `SELECT uf.*
     FROM uploaded_files uf
     JOIN field_visits fv ON fv.id = uf.visit_id
     JOIN stations s ON s.id = fv.station_id
     WHERE s.data_family = $1
       AND uf.parse_status = 'parsed'
       AND uf.has_unmapped_columns = true
     ORDER BY uf.date_range_start ASC`,
    [dataFamily]
  );
  return result.rows;
}

async function updateColumnMappingNodes(id, nodes) {
  const result = await pool.query(`
    UPDATE column_name_mappings
    SET node_arid    = $2,
        node_efteon  = $3,
        node_fynbos  = $4,
        node_gfw     = $5,
        node_ndlovu  = $6
    WHERE id = $1
    RETURNING *
  `, [id,
    nodes.arid    ?? false,
    nodes.efteon  ?? false,
    nodes.fynbos  ?? false,
    nodes.gfw     ?? false,
    nodes.ndlovu  ?? false,
  ]);
  return result.rows[0];
}

// ── Correcting a wrongly entered serial or asset number ───────────────────────
// Allowed only while nothing is recorded against the instrument; after that a change is a swap at a visit.
async function sensorHasRecords(sensorId) {
  const r = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM calibration_checks WHERE station_sensor_id = $1)
         OR EXISTS (SELECT 1 FROM manual_readings WHERE reading_type LIKE 'smaint:' || $1::text || ':%') AS used`, [sensorId]);
  return r.rows[0].used;
}

async function updateSensorIdentity(sensorId, { serialNo, assetNo }) {
  const r = await pool.query(
    `UPDATE station_sensors SET serial_no = $2, asset_no = $3 WHERE id = $1 AND effective_to IS NULL RETURNING *`,
    [sensorId, serialNo ?? null, assetNo ?? null]);
  return r.rows[0] || null;
}

// Remove a sensor added by mistake: only while nothing is recorded against it (checked in the same statement)
async function removeUnusedSensor(sensorId, stationId) {
  const r = await pool.query(
    `DELETE FROM station_sensors ss
     WHERE ss.id = $1 AND ss.station_id = $2
       AND NOT EXISTS (SELECT 1 FROM calibration_checks WHERE station_sensor_id = ss.id)
       AND NOT EXISTS (SELECT 1 FROM manual_readings WHERE reading_type LIKE 'smaint:' || ss.id || ':%')
     RETURNING *`, [sensorId, stationId]);
  return r.rows[0] || null;
}

// Files read at the station that came from this logger (then its serial is fixed)
async function countFilesFromLogger(stationId, serial) {
  if (!serial) return 0;
  const r = await pool.query(
    `SELECT COUNT(*)::int AS n FROM uploaded_files uf JOIN field_visits fv ON fv.id = uf.visit_id
     WHERE fv.station_id = $1 AND uf.logger_serial = $2 AND uf.parse_status = 'parsed'`, [stationId, String(serial)]);
  return r.rows[0].n;
}

// The station's registered logger: the latest datalogger record, else the number entered with the station
async function getStationLogger(stationId) {
  const [st, rec] = await Promise.all([
    pool.query(`SELECT serial_no, asset_no FROM stations WHERE id = $1`, [stationId]),
    pool.query(`SELECT id, serial_no, asset_no, effective_from, visit_id FROM instrument_history
                WHERE station_id = $1 AND instrument_type = 'datalogger' ORDER BY effective_from DESC, id DESC LIMIT 1`, [stationId]),
  ]);
  if (!st.rows[0]) return null;
  return { serial_no: st.rows[0].serial_no, asset_no: st.rows[0].asset_no, latest_record: rec.rows[0] || null };
}

async function correctStationLogger(stationId, { serialNo, assetNo, recordId }) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`UPDATE stations SET serial_no = $2, asset_no = $3 WHERE id = $1`, [stationId, serialNo ?? null, assetNo ?? null]);
    if (recordId) await client.query(`UPDATE instrument_history SET serial_no = $2, asset_no = $3 WHERE id = $1`, [recordId, serialNo ?? null, assetNo ?? null]);
    await client.query('COMMIT');
  } catch (e) { await client.query('ROLLBACK'); throw e; } finally { client.release(); }
}

module.exports = {
  sensorHasRecords, updateSensorIdentity, removeUnusedSensor, countFilesFromLogger, getStationLogger, correctStationLogger,
  countSubmittedVisits,
  getMyVisitSummary,
  // Stations
  getAllStations,
  getBarologgerStations,
  getStationsByBaroStationId,
  getAllStationsWithLastVisit,
  getAllStationsRegistry,
  getStationById,
  getStationStreams,
  getStationLastVisit,
  getLatestPowerSpecs,
  getLastVisitSnapshot,
  createStation,
  updateStation,
  deactivateStation,
  // Visits
  createFieldVisit,
  updateVisitDetails,
  getAllVisits,
  getVisitById,
  getVisitFiles,
  getVisitReadings,
  updateVisitStatus,
  // Files
  getFileByHash,
  getFileByHashAndVisit,
  createUploadedFile,
  updateFileParsed,
  updateFileParseError,
  recordAudit,
  countOtherAdmins,
  resetFileToPending,
  getPriorCoverageEnd,
  markFileGap,
  clearFileGap,
  markFileOverlap,
  clearFileOverlap,
  getFilesWithGaps,
  getFileById,
  getUnparsedFiles,
  deleteMeasurementsByFile,
  deleteUploadedFile,
  countFilesByStoragePath,
  deleteDraftVisit,
  // Readings
  createManualReading,
  deleteReadingByType,
  getReadingsByVisit,
  // Rainfall processing
  setCalcStatusForStation,
  getCalcErrorUploaders,
  getRawTipsForStation,
  getRawTipsForStationFiltered,
  getVisitTimestampsForStation,
  getPseudoEventWindows,
  bulkUpdateFlags,
  upsertRainfallRows,
  replaceStationRainfall,
  getRainfallData,
  getRainfallSummary,
  // Measurements
  bulkInsertMeasurements,
  deleteMeasurementsInRange,
  removeOverlappedValues,
  getLoggerIdentities,
  getStationSerials,
  getStreamRangeExcludingFile,
  getStoredValuesAt,
  holdFileForStation,
  confirmFileStation,
  getOverlappingParsedFiles,
  hasSerialMismatchReading,
  removeSerialMismatchReading,
  getMeasurementsByStream,
  getMeasurementCount,
  // Lookups
  createPhenomenon,
  updatePhenomenon,
  getPhenomenonByName,
  getAllPhenomena,
  getOrCreateStream,
  getVisitFileHeads,
  // Users
  getUserById,
  getUserByEmail,
  getAllUsers,
  createUser,
  updateUser,
  clearPasswordChangeRequired,
  getUnlinkedUsers,
  linkUserToKratos,
  setPasswordChangeRequired,
  // Groundwater processing
  getRawGroundwaterForStation,
  getBaroSeriesForStation,
  getDipperAnchorReadings,
  getDataHandlesForStation,
  upsertGroundwaterLevels,
  replaceStationGroundwater,
  getGroundwaterLevels,
  getBarologgerSeries,
  // Instrument history
  getInstrumentHistory,
  getCalibrationPeriodsForStation,
  createInstrumentRecord,
  // Dashboard
  getOverdueStations,
  assignVisit,
  getRecentVisitsAllStations,
  getStationsNotVisitedSince,
  getGroundwaterStationsMissingDipper,
  getFilesWithParseErrors,
  getStationDataCoverage,
  // Gaps
  getFilesForGapProcessing,
  getVisitNotesInGap,
  upsertStationGaps,
  deleteStaleGaps,
  getStationGaps,
  getLoggerSnapshotForVisit,
  getStationLoggerSnapshots,
  // Met instruments
  getMetInstrumentTypeById,
  getSensorParametersForCalibration,
  getAllMetInstrumentTypes,
  getMetInstrumentTypesByCategory,
  getActiveSensorsForStation,
  getSensorHistoryForStation,
  assignSensorToStation,
  decommissionSensor,
  getStationSensorById,
  getActiveTransferStandards,
  createCalibrationCheck,
  getOffsetInEffect,
  getCurrentOffsetsForStation,
  getCalibrationReview,
  findCalibrationCheck,
  getCalibrationChecksForVisit,
  getCalibrationHistoryForStation,
  // Met data
  getMetData,
  getStationLoggerPrograms,
  // Column name mappings
  getActiveColumnMappings,
  upsertPendingColumnMapping,
  flagFileUnmappedColumns,
  clearFileUnmappedColumns,
  getPendingColumnMappings,
  getColumnMappingsByStatus,
  getIgnoredColumnNames,
  restoreColumnMapping,
  clearUnmappedFlagsAfterIgnore,
  getFilesForMapping,
  isMappingFromUser,
  resolveColumnMapping,
  ignoreColumnMapping,
  ignoreActiveColumnMapping,
  getAllActiveMappings,
  updateColumnMappingNodes,
  getParsedFilesForDataFamily,
  getVisitFollowupNotes,
  addVisitFollowupNote,
  getVisitFollowupNote,
  updateVisitFollowupNote,
  getFlaggedFilesForDataFamily,
};
