const pool = require('./pool');

const clampDays = (d) => Math.min(Math.max(parseInt(d, 10) || 30, 1), 365);
const since = (days) => `NOW() - ($1::int * INTERVAL '1 day')`;

async function rows(sql, params = []) {
  return (await pool.query(sql, params)).rows;
}

async function getSummary(days) {
  const [users, visits, files, mappings, events, logins] = await Promise.all([
    rows(`SELECT COUNT(*)::int AS total,
                 COUNT(*) FILTER (WHERE active)::int AS active,
                 COUNT(*) FILTER (WHERE last_seen_at >= ${since()})::int AS active_in_period,
                 COUNT(*) FILTER (WHERE active AND last_login IS NULL)::int AS never_signed_in
          FROM users`, [days]),
    rows(`SELECT COUNT(*) FILTER (WHERE status <> 'draft')::int AS total,
                 COUNT(*) FILTER (WHERE status = 'draft')::int AS drafts,
                 COUNT(*) FILTER (WHERE client_ref IS NOT NULL)::int AS started_offline
          FROM field_visits WHERE visited_at >= ${since()}`, [days]),
    rows(`SELECT COUNT(*)::int AS total,
                 COUNT(*) FILTER (WHERE parse_status = 'parsed')::int AS parsed,
                 COUNT(*) FILTER (WHERE parse_status = 'error')::int AS errors,
                 COUNT(*) FILTER (WHERE parse_status = 'pending')::int AS pending
          FROM uploaded_files WHERE uploaded_at >= ${since()}`, [days]),
    rows(`SELECT COUNT(*) FILTER (WHERE status = 'pending' AND (source_file_id IS NOT NULL
            OR EXISTS (SELECT 1 FROM column_mapping_files hf WHERE hf.mapping_id = column_name_mappings.id)))::int AS pending
          FROM column_name_mappings`),
    rows(`SELECT COUNT(*)::int AS total,
                 COUNT(*) FILTER (WHERE event = 'op_failed')::int AS failed_ops,
                 COUNT(*) FILTER (WHERE event = 'link_down')::int AS link_drops
          FROM client_events WHERE occurred_at >= ${since()}`, [days]),
    rows(`SELECT COUNT(*)::int AS total, COUNT(DISTINCT user_id)::int AS distinct_users
          FROM login_events WHERE seen_at >= ${since()}`, [days]),
  ]);
  return { days, users: users[0], visits: visits[0], files: files[0], column_mappings: mappings[0], device_events: events[0], sign_ins: logins[0] };
}

function getUsers(days) {
  return rows(
    `SELECT u.id, u.full_name, u.email, u.role, u.department, u.active, u.created_at, u.last_seen_at, u.last_login,
            COALESCE(v.visits, 0)::int      AS visits,
            COALESCE(v.submitted, 0)::int   AS submitted,
            COALESCE(f.files, 0)::int       AS files,
            COALESCE(l.sign_ins, 0)::int    AS sign_ins,
            COALESCE(e.failed_ops, 0)::int  AS failed_ops,
            COALESCE(e.link_drops, 0)::int  AS link_drops
     FROM users u
     LEFT JOIN (SELECT technician_id, COUNT(*) FILTER (WHERE status <> 'draft') AS visits,
                       COUNT(*) FILTER (WHERE status IN ('submitted','approved','flagged')) AS submitted
                FROM field_visits WHERE visited_at >= ${since()} GROUP BY technician_id) v ON v.technician_id = u.id
     LEFT JOIN (SELECT fv.technician_id, COUNT(*) AS files
                FROM uploaded_files uf JOIN field_visits fv ON fv.id = uf.visit_id
                WHERE uf.uploaded_at >= ${since()} GROUP BY fv.technician_id) f ON f.technician_id = u.id
     LEFT JOIN (SELECT user_id, COUNT(*) AS sign_ins FROM login_events
                WHERE seen_at >= ${since()} GROUP BY user_id) l ON l.user_id = u.id
     LEFT JOIN (SELECT user_id, COUNT(*) FILTER (WHERE event = 'op_failed') AS failed_ops,
                       COUNT(*) FILTER (WHERE event = 'link_down') AS link_drops
                FROM client_events WHERE occurred_at >= ${since()} GROUP BY user_id) e ON e.user_id = u.id
     ORDER BY u.active DESC, u.last_seen_at DESC NULLS LAST`, [days]);
}

async function getVisits(days) {
  const [per_day, by_status, by_station, by_family, not_visited] = await Promise.all([
    rows(`SELECT (visited_at AT TIME ZONE 'Africa/Johannesburg')::date AS day,   -- SA calendar day, not the server time zone
                 COUNT(*)::int AS started,
                 COUNT(*) FILTER (WHERE status IN ('submitted','approved','flagged'))::int AS submitted
          FROM field_visits WHERE status <> 'draft' AND visited_at >= ${since()} GROUP BY 1 ORDER BY 1`, [days]),
    rows(`SELECT status, COUNT(*)::int AS count FROM field_visits
          WHERE visited_at >= ${since()} GROUP BY status ORDER BY count DESC`, [days]),
    rows(`SELECT s.id, s.display_name, s.data_family, COUNT(*)::int AS visits, MAX(fv.visited_at) AS last_visit
          FROM field_visits fv JOIN stations s ON s.id = fv.station_id
          WHERE fv.status <> 'draft' AND fv.visited_at >= ${since()}
          GROUP BY s.id ORDER BY visits DESC, s.display_name LIMIT 100`, [days]),
    rows(`SELECT s.data_family, COUNT(*)::int AS visits
          FROM field_visits fv JOIN stations s ON s.id = fv.station_id
          WHERE fv.status <> 'draft' AND fv.visited_at >= ${since()} GROUP BY 1 ORDER BY 2 DESC`, [days]),
    rows(`SELECT s.id, s.display_name, s.data_family, MAX(fv.visited_at) AS last_visit
          FROM stations s LEFT JOIN field_visits fv ON fv.station_id = s.id AND fv.status <> 'draft'
          WHERE s.active GROUP BY s.id
          HAVING MAX(fv.visited_at) IS NULL OR MAX(fv.visited_at) < ${since()}
          ORDER BY last_visit NULLS FIRST, s.display_name LIMIT 100`, [days]),
  ]);
  return { days, per_day, by_status, by_station, by_family, stations_not_visited: not_visited };
}

async function getFiles(days) {
  const [by_format, per_day, recent_errors, error_history, flags] = await Promise.all([
    rows(`SELECT file_format, COUNT(*)::int AS files,
                 COUNT(*) FILTER (WHERE parse_status = 'error')::int AS errors,
                 COALESCE(SUM(file_size_bytes), 0)::bigint AS bytes
          FROM uploaded_files WHERE uploaded_at >= ${since()} GROUP BY 1 ORDER BY files DESC`, [days]),
    rows(`SELECT (uploaded_at AT TIME ZONE 'Africa/Johannesburg')::date AS day, COUNT(*)::int AS files,
                 COUNT(*) FILTER (WHERE parse_status = 'error')::int AS errors
          FROM uploaded_files WHERE uploaded_at >= ${since()} GROUP BY 1 ORDER BY 1`, [days]),
    rows(`SELECT uf.id, uf.original_name, uf.file_format, uf.parse_error, uf.rainfall_error, uf.uploaded_at,
                 s.display_name AS station
          FROM uploaded_files uf JOIN field_visits fv ON fv.id = uf.visit_id JOIN stations s ON s.id = fv.station_id
          WHERE uf.parse_status = 'error' OR uf.rainfall_status = 'error'
          ORDER BY uf.uploaded_at DESC LIMIT 50`),
    rows(`SELECT COALESCE(LEFT(error, 120), 'unknown') AS error, COUNT(*)::int AS count
          FROM parse_events WHERE status = 'error' AND at >= ${since()}
          GROUP BY 1 ORDER BY count DESC LIMIT 15`, [days]),
    rows(`SELECT COUNT(*) FILTER (WHERE has_gap)::int AS with_gap,
                 COUNT(*) FILTER (WHERE has_unmapped_columns)::int AS with_unmapped_columns
          FROM uploaded_files WHERE uploaded_at >= ${since()}`, [days]).catch(() => [{}]),
  ]);
  return { days, by_format, per_day, recent_errors, error_history, flags: flags[0] };
}

async function getSignIns(days) {
  const [per_day, per_user] = await Promise.all([
    rows(`SELECT (seen_at AT TIME ZONE 'Africa/Johannesburg')::date AS day, COUNT(*)::int AS sign_ins,
                 COUNT(DISTINCT user_id)::int AS users
          FROM login_events WHERE seen_at >= ${since()} GROUP BY 1 ORDER BY 1`, [days]),
    rows(`SELECT u.id, u.full_name, u.department, COUNT(*)::int AS sign_ins, MAX(le.seen_at) AS last_sign_in
          FROM login_events le JOIN users u ON u.id = le.user_id
          WHERE le.seen_at >= ${since()} GROUP BY u.id ORDER BY sign_ins DESC`, [days]),
  ]);
  return { days, per_day, per_user };
}

async function getDeviceEvents(days) {
  const [by_event, per_user, by_version] = await Promise.all([
    rows(`SELECT event, COUNT(*)::int AS count FROM client_events
          WHERE occurred_at >= ${since()} GROUP BY 1 ORDER BY count DESC`, [days]),
    rows(`SELECT u.id, u.full_name, u.department, ce.event, COUNT(*)::int AS count
          FROM client_events ce JOIN users u ON u.id = ce.user_id
          WHERE ce.occurred_at >= ${since()} GROUP BY u.id, ce.event ORDER BY u.full_name, count DESC`, [days]),
    rows(`SELECT COALESCE(app_version, 'unknown') AS app_version, COUNT(*)::int AS count
          FROM client_events WHERE occurred_at >= ${since()} GROUP BY 1 ORDER BY count DESC`, [days]),
  ]);
  return { days, by_event, per_user, by_version };
}

function getAudit(limit) {
  return rows(
    `SELECT a.id, a.at, a.action, a.target_type, a.target_id, a.detail, u.full_name AS actor
     FROM audit_events a LEFT JOIN users u ON u.id = a.actor_id
     ORDER BY a.at DESC LIMIT $1`, [limit]);
}

const EVENTS = new Set(['op_failed', 'op_synced', 'link_down', 'link_restored', 'offline_start', 'reauth_prompt', 'reauth_done']);

async function recordClientEvents(userId, appVersion, events) {
  const clean = events
    .filter(e => e && EVENTS.has(e.event))
    .slice(0, 100)
    .map(e => {
      const at = new Date(e.at);
      const detail = e.detail && typeof e.detail === 'object' ? JSON.stringify(e.detail).slice(0, 500) : null;
      return { event: e.event, at: isNaN(at) ? new Date() : at, detail };
    });
  for (const e of clean) {
    await pool.query(
      `INSERT INTO client_events (user_id, event, detail, app_version, occurred_at)
       VALUES ($1, $2, $3::jsonb, $4, $5)`,
      [userId, e.event, e.detail, appVersion ? String(appVersion).slice(0, 40) : null, e.at]
    );
  }
  return clean.length;
}

// Live sessions from the Kratos Admin API, cached briefly so the page can be reopened freely
const SESSION_TTL_MS = 60 * 1000;
let sessionCache = null;

async function sessionsFor(identityId) {
  const res = await fetch(`${process.env.KRATOS_ADMIN_URL}/admin/identities/${encodeURIComponent(identityId)}/sessions?active=true&page_size=50`, {
    signal: AbortSignal.timeout(4000),
  });
  if (!res.ok) throw new Error(`Kratos answered ${res.status}`);
  return res.json();
}

async function getKratosSessions() {
  if (sessionCache && Date.now() - sessionCache.at < SESSION_TTL_MS) return sessionCache.data;
  const users = await rows(`SELECT id, full_name, role, department, auth_provider_id FROM users WHERE active AND auth_provider_id IS NOT NULL ORDER BY full_name`);
  const out = [];
  let failed = 0;
  for (let i = 0; i < users.length; i += 5) {
    await Promise.all(users.slice(i, i + 5).map(async (u) => {
      try {
        const list = await sessionsFor(u.auth_provider_id);
        const live = list.filter(x => x.active !== false);
        out.push({
          id: u.id, full_name: u.full_name, role: u.role, department: u.department,
          active_sessions: live.length,
          last_authenticated_at: live.map(x => x.authenticated_at).filter(Boolean).sort().pop() ?? null,
          next_expiry: live.map(x => x.expires_at).filter(Boolean).sort()[0] ?? null,
        });
      } catch (err) {
        failed += 1;
        require('../middleware/logger').log.warn('Kratos session lookup failed', { user_id: u.id, err });
      }
    }));
  }
  out.sort((a, b) => a.full_name.localeCompare(b.full_name));
  const data = { available: failed < users.length || users.length === 0, failed, users: out };
  sessionCache = { at: Date.now(), data };
  return data;
}


// ── Oversight (admins): what technicians recorded, across visits ─────────────

const DEFAULT_FREQUENCY = 30;   // same rule as the app's station status

// Things worth a second look, across all active stations, newest first
async function getOversightIssues(days) {
  const { getCalibrationReview } = require('./queries');
  const [cal, poor, serial, files, calc, stations, review, rain, gw, flags] = await Promise.all([
    rows(`SELECT cc.id, fv.id AS visit_id, st.id AS station_id, st.display_name AS station_name, st.data_family,
                 COALESCE(cc.performed_at, fv.visited_at) AS at, u.full_name AS technician_name,
                 mit.label AS sensor_label, ss.serial_no, cc.parameter, cc.as_found_error, cc.action_taken,
                 cc.within_tolerance, cc.post_cal_within_tolerance
          FROM   calibration_checks cc
          JOIN   field_visits fv          ON fv.id  = cc.visit_id
          JOIN   stations st              ON st.id  = fv.station_id AND st.active
          JOIN   station_sensors ss       ON ss.id  = cc.station_sensor_id
          JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
          LEFT   JOIN users u             ON u.id   = COALESCE(cc.technician_id, fv.technician_id)
          WHERE  fv.status <> 'draft' AND fv.visited_at >= ${since()}
            AND  ((cc.within_tolerance = false AND COALESCE(cc.action_taken, '') NOT IN ('offset_applied', 'replace_sensor'))
                  OR cc.post_cal_within_tolerance = false)
            -- cleared once a later check on the same sensor and measure passes
            AND  NOT EXISTS (SELECT 1 FROM calibration_checks c2 JOIN field_visits v2 ON v2.id = c2.visit_id AND v2.status <> 'draft'
                             WHERE c2.station_sensor_id = cc.station_sensor_id AND c2.parameter = cc.parameter
                               AND COALESCE(c2.performed_at, v2.visited_at) > COALESCE(cc.performed_at, fv.visited_at)
                               AND (c2.within_tolerance OR c2.post_cal_within_tolerance))`, [days]),
    rows(`SELECT mr.id, mr.reading_type, fv.id AS visit_id, st.id AS station_id, st.display_name AS station_name, st.data_family,
                 fv.visited_at AS at, u.full_name AS technician_name
          FROM   manual_readings mr
          JOIN   field_visits fv ON fv.id = mr.visit_id
          JOIN   stations st     ON st.id = fv.station_id AND st.active
          LEFT   JOIN users u    ON u.id  = fv.technician_id
          WHERE  fv.status <> 'draft' AND fv.visited_at >= ${since()}
            AND  mr.reading_type IN ('overall_site_condition', 'charge_controller_condition')
            AND  lower(mr.value_text) = 'poor'
            -- cleared once a later visit records it as not poor
            AND  NOT EXISTS (SELECT 1 FROM manual_readings m2 JOIN field_visits v2 ON v2.id = m2.visit_id AND v2.status <> 'draft'
                             WHERE v2.station_id = fv.station_id AND v2.visited_at > fv.visited_at
                               AND m2.reading_type = mr.reading_type AND lower(COALESCE(m2.value_text, '')) <> 'poor')`, [days]),
    rows(`SELECT mr.id, mr.value_text, mr.notes, fv.id AS visit_id, st.id AS station_id, st.display_name AS station_name, st.data_family,
                 fv.visited_at AS at, u.full_name AS technician_name
          FROM   manual_readings mr
          JOIN   field_visits fv ON fv.id = mr.visit_id
          JOIN   stations st     ON st.id = fv.station_id AND st.active
          LEFT   JOIN users u    ON u.id  = fv.technician_id
          WHERE  fv.status <> 'draft' AND fv.visited_at >= ${since()}
            AND  mr.reading_type = 'serial_mismatch_detected'
            -- cleared once a logger swap to that serial is recorded at this station, at or before the visit
            AND  NOT EXISTS (SELECT 1 FROM instrument_history ih
                             WHERE ih.station_id = fv.station_id AND ih.instrument_type = 'datalogger'
                               AND ih.serial_no = mr.value_text AND ih.effective_from <= fv.visited_at)`, [days]),
    // open until fixed, so not limited to the period (same list as the Errors tab)
    rows(`SELECT uf.id, uf.original_name, uf.parse_status, uf.identity_status, uf.parse_error, uf.date_range_start, uf.date_range_end,
                 fv.id AS visit_id, st.id AS station_id, st.display_name AS station_name, st.data_family,
                 uf.uploaded_at AS at, u.full_name AS technician_name,
                 (SELECT MAX(u2.date_range_end) FROM uploaded_files u2 JOIN field_visits f2 ON f2.id = u2.visit_id
                  WHERE f2.station_id = st.id AND u2.parse_status = 'parsed' AND u2.id <> uf.id AND u2.date_range_end <= uf.uploaded_at) AS prev_data_end
          FROM   uploaded_files uf
          JOIN   field_visits fv ON fv.id = uf.visit_id
          JOIN   stations st     ON st.id = fv.station_id AND st.active
          LEFT   JOIN users u    ON u.id  = COALESCE(uf.uploaded_by, fv.technician_id)
          WHERE  uf.parse_status = 'error' OR uf.identity_status = 'needs_confirm'`),
    // station calculations that failed (rain totals, water levels): set on every read file at the station
    rows(`SELECT st.id AS station_id, st.display_name AS station_name, st.data_family,
                 MAX(uf.uploaded_at) AS at, (array_agg(uf.rainfall_error ORDER BY uf.uploaded_at DESC))[1] AS error,
                 MIN(uf.date_range_start) AS data_from, MAX(uf.date_range_end) AS data_to, COUNT(*)::int AS files
          FROM   uploaded_files uf
          JOIN   field_visits fv ON fv.id = uf.visit_id
          JOIN   stations st     ON st.id = fv.station_id AND st.active
          WHERE  uf.rainfall_status = 'error'
          GROUP  BY st.id`),
    rows(`SELECT st.id AS station_id, st.display_name AS station_name, st.data_family, st.visit_frequency_days,
                 u.full_name AS technician_name, MAX(fv.visited_at) AS last_visit
          FROM   stations st
          LEFT   JOIN users u        ON u.id = st.assigned_technician_id
          LEFT   JOIN field_visits fv ON fv.station_id = st.id AND fv.status <> 'draft'
          WHERE  st.active
          GROUP  BY st.id, u.full_name`),
    getCalibrationReview(null),
    getRainChecks(null, days),
    getGwChecks(null, days),
    getDataFlags(days),
  ]);

  const num = v => (v == null ? '' : `${Number(v) >= 0 ? '+' : ''}${Number(Number(v).toFixed(3))}`);
  const issues = [];
  for (const c of cal) issues.push({
    key: `cal:${c.id}`, kind: 'calibration', at: c.at, visit_id: c.visit_id, station_id: c.station_id,
    station_name: c.station_name, data_family: c.data_family, technician_name: c.technician_name,
    issue: c.post_cal_within_tolerance === false ? 'Still out of tolerance after offset' : 'Out of tolerance, no offset applied',
    detail: `${c.sensor_label}${c.serial_no ? ` (${c.serial_no})` : ''} · ${c.parameter} · error ${num(c.as_found_error)}`,
    ...around(c.at, 3), focus: CAL_PHENOMENON[c.parameter] ?? null,
  });
  for (const f of review) issues.push({
    key: `review:${f.station_sensor_id}:${f.parameter}`, kind: 'review', at: f.last_check, visit_id: null,
    station_id: f.station_id, station_name: f.station_name, data_family: 'met', technician_name: null,
    issue: 'Sensor flagged for review', detail: `${f.sensor_label}${f.serial_no ? ` (${f.serial_no})` : ''} · ${f.parameter} · ${f.reason}`,
    ...around(f.last_check, 3), focus: CAL_PHENOMENON[f.parameter] ?? null,
  });
  for (const p of poor) issues.push({
    key: `poor:${p.id}`, kind: 'condition', at: p.at, visit_id: p.visit_id, station_id: p.station_id,
    station_name: p.station_name, data_family: p.data_family, technician_name: p.technician_name,
    issue: p.reading_type === 'overall_site_condition' ? 'Site in poor condition' : 'Charge controller in poor condition', detail: '',
    ...around(p.at, 3), focus: p.data_family === 'met' ? 'batt_avg' : null,
  });
  for (const m of serial) issues.push({
    key: `serial:${m.id}`, kind: 'serial', at: m.at, visit_id: m.visit_id, station_id: m.station_id,
    station_name: m.station_name, data_family: m.data_family, technician_name: m.technician_name,
    issue: 'Logger serial did not match', detail: m.notes || m.value_text || '',
    ...around(m.at, 3), focus: m.data_family === 'met' ? 'batt_avg' : null,
  });
  for (const f of files) issues.push({
    key: `file:${f.id}`, kind: 'file', at: f.at, visit_id: f.visit_id, station_id: f.station_id,
    station_name: f.station_name, data_family: f.data_family, technician_name: f.technician_name,
    issue: f.identity_status === 'needs_confirm' ? 'File held: may be another station' : 'File could not be read',
    detail: f.original_name,
    ...(f.date_range_start && f.date_range_end ? span(f.date_range_start, f.date_range_end, 2)
      : f.prev_data_end && (new Date(f.at) - new Date(f.prev_data_end)) / DAY_MS <= 360 ? span(f.prev_data_end, f.at, 2)
      : around(f.at, 3)), focus: null,
  });
  for (const c of calc) {
    const to = c.data_to ?? c.at;
    const from = c.data_from && new Date(c.data_from) > new Date(new Date(to) - 30 * DAY_MS) ? c.data_from : new Date(new Date(to) - 30 * DAY_MS);
    issues.push({
      key: `calc:${c.station_id}`, kind: 'calculation', at: c.at, visit_id: null, station_id: c.station_id,
      station_name: c.station_name, data_family: c.data_family, technician_name: null,
      issue: c.data_family === 'groundwater' ? 'Water levels could not be calculated' : 'Rain totals could not be calculated',
      detail: `${c.error ?? 'Calculation failed'} · ${c.files} file${c.files === 1 ? '' : 's'}`,
      ...span(from, to, 1), focus: c.data_family === 'groundwater' ? 'water_level_smp' : 'rain_tip',
    });
  }
  const rainBase = r => ({ at: r.visited_at, visit_id: r.visit_id, station_id: r.station_id, station_name: r.station_name, data_family: 'rainfall', technician_name: r.technician_name });
  const anomaliesBy = new Map();
  for (const r of rain) {
    if (r.gauge_check === 'outside') issues.push({ ...rainBase(r), key: `gauge:${r.visit_id}`, kind: 'rain',
      issue: 'Gauge and logger disagree', detail: `gauge ${r.gauge_mm} mm · logger ${Number(r.logger_mm.toFixed(1))} mm · ${r.diff_pct > 0 ? '+' : ''}${r.diff_pct}% (limit ±${RAIN.GAUGE_TOLERANCE_PCT}%)`,
      ...span(r.gauge_from, r.visited_at), focus: 'rain_mm' });
    if (r.tip_test_pass === false) issues.push({ ...rainBase(r), key: `tiptest:${r.visit_id}`, kind: 'calibration',
      issue: 'Gauge calibration check failed', detail: `${r.cal_actual} of ${r.cal_expected} expected tips (${r.tip_test_pct}%, limit ±${RAIN.TIP_TEST_TOLERANCE_PCT}%)`,
      ...around(r.visited_at, 1), focus: 'tip_count' });
    if (r.gauge_problems.length) issues.push({ ...rainBase(r), key: `gaugecond:${r.visit_id}`, kind: 'condition',
      issue: 'Rain gauge problem', detail: r.gauge_problems.join(', '), ...span(r.prev_visit ?? r.visited_at, r.visited_at), focus: 'rain_mm' });
    if (r.memory_high) issues.push({ ...rainBase(r), key: `memory:${r.visit_id}`, kind: 'logger',
      issue: 'Logger memory nearly full', detail: `${r.memory_pct}% used (limit ${RAIN.MEMORY_LIMIT_PCT}%)`, ...around(r.visited_at, 1), focus: 'tip_count' });
    if (r.anomalies > 0) {
      const a = anomaliesBy.get(r.station_id) ?? { ...rainBase(r), n: 0, first: r.prev_visit ?? r.visited_at, last: r.visited_at };
      a.n += r.anomalies;
      if (new Date(r.prev_visit ?? r.visited_at) < new Date(a.first)) a.first = r.prev_visit ?? r.visited_at;
      anomaliesBy.set(r.station_id, a);
    }
  }
  for (const { first, last, ...a } of anomaliesBy.values()) issues.push({ ...a, visit_id: null, key: `anomaly:${a.station_id}`, kind: 'data',
    ...span(first, last, 0), focus: 'rain_mm',
    issue: 'Unusually heavy rain recorded', detail: `${a.n} five-minute total${a.n === 1 ? '' : 's'} over 10 mm between visits` });
  const gwBase = r => ({ at: r.visited_at, visit_id: r.visit_id, station_id: r.station_id, station_name: r.station_name, data_family: 'groundwater', technician_name: r.technician_name });
  const m = x => `${x > 0 ? '+' : ''}${Number(x.toFixed(3))} m`;
  for (const r of gw.visits) {
    if (r.dipper_check === 'no_dipper') issues.push({ ...gwBase(r), key: `dipper:${r.visit_id}`, kind: 'dipper',
      issue: 'No dipper reading', detail: r.dipper_reason ? `Reason given: ${r.dipper_reason}` : 'No reason given', ...around(r.visited_at, 7), focus: 'level_m_asl' });
    if (r.dipper_check === 'outside') issues.push({ ...gwBase(r), key: `drift:${r.visit_id}`, kind: 'drift',
      issue: 'Logger drift changed', detail: `${m(r.offset_change_m)} since the last dipper reading (limit ±${GW.DRIFT_CHANGE_M} m)`,
      ...span(r.prev_dipper_at ?? r.dipper_at, r.dipper_at, 7), focus: 'level_m_asl' });
    if (r.casing_outside) issues.push({ ...gwBase(r), key: `casing:${r.visit_id}`, kind: 'casing',
      issue: 'Casing height differs from record', detail: `measured ${r.casing_m} m · on record ${r.casing_on_record} m (limit ±${GW.CASING_DIFF_M} m)`, ...around(r.visited_at, 7), focus: 'level_m_asl' });
  }
  for (const b of gw.boreholes) {
    const base = { at: b.data_to, visit_id: null, station_id: b.station_id, station_name: b.station_name, data_family: 'groundwater', technician_name: null };
    const low = b.monthly.filter(x => x.uncompensated_pct > GW.UNCOMPENSATED_PCT);
    const lastLow = low.length ? new Date(low[low.length - 1].month) : null;
    if (b.baro_low) issues.push({ ...base, key: `baro:${b.station_id}`, kind: 'baro', issue: 'Readings without barologger',
      ...(low.length ? span(low[0].month, new Date(lastLow.getFullYear(), lastLow.getMonth() + 1, 1), 2) : span(b.data_from, b.data_to)), focus: 'level_m_raw',
      detail: `${b.uncompensated_pct}% of logger readings (limit ${GW.UNCOMPENSATED_PCT}%)${b.baro_station_id ? '' : ' · no barologger assigned'}` });
    if (b.not_corrected_reason) issues.push({ ...base, key: `asl:${b.station_id}`, kind: 'dipper', issue: 'Levels not corrected to sea level', detail: b.not_corrected_reason,
      ...span(b.data_from, b.data_to, 0), focus: 'level_m_cleaned' });
  }
  const now = Date.now();
  for (const s of stations) {
    const freq = Number(s.visit_frequency_days) || DEFAULT_FREQUENCY;
    const daysSince = s.last_visit ? Math.floor((now - new Date(s.last_visit).getTime()) / 86400000) : null;
    if (daysSince != null && daysSince < freq) continue;
    issues.push({
      key: `due:${s.station_id}`, kind: 'overdue', at: s.last_visit, visit_id: null, station_id: s.station_id,
      station_name: s.station_name, data_family: s.data_family, technician_name: s.technician_name,
      issue: daysSince == null ? 'Never visited' : 'Visit overdue',
      detail: daysSince == null ? `every ${freq}d` : `${daysSince}d since last visit · every ${freq}d`,
      ...span(new Date(now - 30 * DAY_MS), new Date(now), 0), focus: null,
    });
  }
  issues.push(...dataFlagIssues(flags));
  return issues.sort((a, b) => (b.at ? new Date(b.at) : 0) - (a.at ? new Date(a.at) : 0));
}

// ── Rainfall checks ──────────────────────────────────────────────────────────
// Agreed limits: gauge vs logger more than ±10% apart (only when the gauge holds at least 5 mm);
// calibration check more than 3% off (same rule as the visit form); logger memory at or above 80%.
const RAIN = { GAUGE_TOLERANCE_PCT: 10, GAUGE_MIN_MM: 5, TIP_TEST_TOLERANCE_PCT: 3, MEMORY_LIMIT_PCT: 80 };
const GAUGE_PROBLEMS = { missing: 'Gauge missing', mechanism_washed: 'Mechanism washed', blocked: 'Gauge blocked', bucket_obstructed: 'Bucket obstructed',
  orifice_missing: 'Orifice missing', debris: 'Debris inside gauge', damaged: 'Gauge damaged', submerged: 'Gauge submerged' };

// Per rainfall visit: the manual gauge against the logger's valid rain since the gauge was last checked
// (or since the previous visit), and the data quality counts since the previous visit.
async function getRainChecks(stationId, days) {
  const list = await rows(`
    WITH v AS (
      SELECT fv.id AS visit_id, fv.station_id, st.display_name AS station_name, fv.visited_at, u.full_name AS technician_name,
             LAG(fv.visited_at) OVER (PARTITION BY fv.station_id ORDER BY fv.visited_at, fv.id) AS prev_visit,
             (SELECT value_numeric FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'gauge_reading' ORDER BY id DESC LIMIT 1) AS gauge_mm,
             (SELECT value_text FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'last_emptied' ORDER BY id DESC LIMIT 1) AS last_emptied,
             (SELECT value_text FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'did_tip' ORDER BY id DESC LIMIT 1) AS did_tip,
             (SELECT value_text FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'gauge_condition' ORDER BY id DESC LIMIT 1) AS gauge_condition,
             (SELECT value_numeric FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'memory_used_pct' ORDER BY id DESC LIMIT 1) AS memory_pct,
             (SELECT value_numeric FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'cal_check_expected_tips' ORDER BY id DESC LIMIT 1) AS cal_expected,
             (SELECT value_numeric FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'cal_check_actual_tips' ORDER BY id DESC LIMIT 1) AS cal_actual
      FROM   field_visits fv
      JOIN   stations st ON st.id = fv.station_id AND st.data_family = 'rainfall' AND st.active
      LEFT   JOIN users u ON u.id = fv.technician_id
      WHERE  fv.status <> 'draft' AND ($1::int IS NULL OR fv.station_id = $1)
    ), w AS (
      SELECT v.*,
             CASE WHEN v.last_emptied ~ '^\\d{4}-\\d{2}-\\d{2}' AND v.last_emptied::timestamptz < v.visited_at
                  THEN v.last_emptied::timestamptz ELSE v.prev_visit END AS gauge_from,
             (SELECT r.stream_id FROM rainfall r WHERE r.station_id = v.station_id GROUP BY r.stream_id ORDER BY COUNT(*) DESC LIMIT 1) AS stream_id
      FROM   v
    )
    SELECT w.visit_id, w.station_id, w.station_name, w.visited_at, w.technician_name, w.prev_visit, w.gauge_from,
           w.gauge_mm, w.did_tip, w.gauge_condition, w.memory_pct, w.cal_expected, w.cal_actual,
           g.logger_mm, q.tips, q.valid_tips, q.anomalies, q.double_tips, q.interference, q.pseudo_events, q.manual_tips, q.non_rainfall,
           (w.gauge_from IS NOT NULL AND EXISTS (
              SELECT 1 FROM uploaded_files uf JOIN field_visits f2 ON f2.id = uf.visit_id
              WHERE  f2.station_id = w.station_id AND uf.parse_status = 'parsed'
                AND  uf.date_range_start <= w.gauge_from + INTERVAL '1 day'
                AND  uf.date_range_end   >= w.visited_at - INTERVAL '1 day')) AS logger_covered
    FROM   w
    LEFT   JOIN LATERAL (
      SELECT COALESCE(SUM(r.rain_mm), 0)::float AS logger_mm FROM rainfall r
      WHERE  r.stream_id = w.stream_id AND r.period_start >= w.gauge_from AND r.period_start < w.visited_at
    ) g ON w.gauge_from IS NOT NULL
    LEFT   JOIN LATERAL (
      SELECT COALESCE(SUM(r.tip_count), 0)::int AS tips, COALESCE(SUM(r.valid_tips), 0)::int AS valid_tips,
             COUNT(*) FILTER (WHERE r.is_anomaly)::int AS anomalies, COALESCE(SUM(r.double_tip_count), 0)::int AS double_tips,
             COALESCE(SUM(r.interfere_count), 0)::int AS interference, COALESCE(SUM(r.pseudo_event_count), 0)::int AS pseudo_events,
             COALESCE(SUM(r.manual_tip_count), 0)::int AS manual_tips, COALESCE(SUM(r.non_rainfall_count), 0)::int AS non_rainfall
      FROM   rainfall r
      WHERE  r.stream_id = w.stream_id AND r.period_start >= w.prev_visit AND r.period_start < w.visited_at
    ) q ON w.prev_visit IS NOT NULL
    WHERE  w.visited_at >= NOW() - ($2::int * INTERVAL '1 day')
    ORDER  BY w.visited_at DESC, w.visit_id DESC`, [stationId, days]);

  return list.map(r => {
    const gauge = r.gauge_mm == null ? null : Number(r.gauge_mm);
    const logger = r.logger_mm == null || !r.logger_covered ? null : Number(r.logger_mm);   // no total when the files don't cover the period
    let gauge_check = 'no_gauge', diff_mm = null, diff_pct = null;
    if (gauge != null) {
      if (!r.gauge_from) gauge_check = 'no_start';
      else if (!r.logger_covered) gauge_check = 'no_logger_data';
      else {
        diff_mm = Number((logger - gauge).toFixed(2));
        diff_pct = gauge > 0 ? Number(((logger - gauge) / gauge * 100).toFixed(1)) : null;
        gauge_check = gauge < RAIN.GAUGE_MIN_MM ? 'too_little' : Math.abs(diff_pct) > RAIN.GAUGE_TOLERANCE_PCT ? 'outside' : 'within';
      }
    }
    let condition = [];
    try { const c = JSON.parse(r.gauge_condition); condition = Array.isArray(c) ? c : [String(c)]; } catch { if (r.gauge_condition) condition = [r.gauge_condition]; }
    const problems = condition.filter(c => GAUGE_PROBLEMS[c]).map(c => GAUGE_PROBLEMS[c]);
    const tipTestPct = r.cal_expected > 0 && r.cal_actual != null ? Number((Number(r.cal_actual) / Number(r.cal_expected) * 100).toFixed(1)) : null;
    return {
      ...r, gauge_mm: gauge, logger_mm: logger, diff_mm, diff_pct, gauge_check, manual_tipped: r.did_tip === 'yes',
      gauge_problems: problems,
      tip_test_pct: tipTestPct,
      tip_test_pass: tipTestPct == null ? null : Math.abs(100 - tipTestPct) <= RAIN.TIP_TEST_TOLERANCE_PCT,
      memory_pct: r.memory_pct == null ? null : Number(r.memory_pct),
      memory_high: r.memory_pct != null && Number(r.memory_pct) >= RAIN.MEMORY_LIMIT_PCT,
    };
  });
}

// ── Groundwater checks ───────────────────────────────────────────────────────
// Agreed limits: logger drift (dipper level minus logger level) changing by more than 5 cm between dipper
// readings; casing height measured on the visit more than 2 cm from the height on record; more than 10% of
// logger readings without barometric compensation.
const GW = { DRIFT_CHANGE_M: 0.05, CASING_DIFF_M: 0.02, UNCOMPENSATED_PCT: 10, WINDOW_HOURS: 6 };

// Per borehole visit: the dipper water level against the logger's level at the dipper time (median of the
// cleaned level within ±6 h, before drift correction), and the change in that offset since the last dipper.
// Per borehole: barologger coverage and how much of the record is corrected to sea level.
async function getGwChecks(stationId, days) {
  const [list, stations, monthly] = await Promise.all([
    rows(`
      WITH v AS (
        SELECT fv.id AS visit_id, fv.station_id, st.display_name AS station_name, fv.visited_at, u.full_name AS technician_name,
               st.elevation_m, st.casing_ht_m AS casing_on_record,
               (SELECT value_numeric FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'dipper_depth' ORDER BY id DESC LIMIT 1) AS dipper_m,
               (SELECT recorded_at   FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'dipper_depth' ORDER BY id DESC LIMIT 1) AS dipper_recorded_at,
               (SELECT value_text    FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'dipper_time' ORDER BY id DESC LIMIT 1) AS dipper_time,
               (SELECT value_text    FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'dipper_not_taken' ORDER BY id DESC LIMIT 1) AS dipper_reason,
               (SELECT value_numeric FROM manual_readings WHERE visit_id = fv.id AND reading_type = 'casing_ht_verification' ORDER BY id DESC LIMIT 1) AS casing_m
        FROM   field_visits fv
        JOIN   stations st ON st.id = fv.station_id AND st.data_family = 'groundwater' AND st.active AND NOT COALESCE(st.is_barologger, false)
        LEFT   JOIN users u ON u.id = fv.technician_id
        WHERE  fv.status <> 'draft' AND ($1::int IS NULL OR fv.station_id = $1)
      ), t AS (
        SELECT v.*,
               CASE WHEN v.dipper_time ~ '^\\d{1,2}:\\d{2}$'
                    THEN ((v.visited_at AT TIME ZONE 'Africa/Johannesburg')::date + v.dipper_time::time) AT TIME ZONE 'Africa/Johannesburg'
                    ELSE v.dipper_recorded_at END AS dipper_at
        FROM   v
      )
      SELECT t.*, g.logger_m, g.logger_n
      FROM   t
      LEFT   JOIN LATERAL (
        SELECT (percentile_cont(0.5) WITHIN GROUP (ORDER BY gl.level_m_cleaned))::float AS logger_m, COUNT(gl.level_m_cleaned)::int AS logger_n
        FROM   groundwater_levels gl
        WHERE  gl.station_id = t.station_id
          AND  gl.measured_at BETWEEN t.dipper_at - ($2::int * INTERVAL '1 hour') AND t.dipper_at + ($2::int * INTERVAL '1 hour')
      ) g ON t.dipper_m IS NOT NULL
      ORDER  BY t.station_id, t.visited_at, t.visit_id`, [stationId, GW.WINDOW_HOURS]),
    rows(`
      SELECT st.id AS station_id, st.display_name AS station_name, st.elevation_m, st.casing_ht_m, st.baro_station_id,
             b.display_name AS baro_name,
             COUNT(gl.id)::int AS levels,
             COUNT(gl.id) FILTER (WHERE gl.level_m_comp IS NULL)::int AS uncompensated,
             COUNT(gl.id) FILTER (WHERE gl.bt_outlier)::int AS outliers,
             COUNT(gl.id) FILTER (WHERE gl.level_m_asl IS NOT NULL)::int AS corrected,
             MIN(gl.measured_at) AS data_from, MAX(gl.measured_at) AS data_to,
             (SELECT COUNT(*)::int FROM manual_readings mr JOIN field_visits fv ON fv.id = mr.visit_id
              WHERE fv.station_id = st.id AND fv.status <> 'draft' AND mr.reading_type = 'dipper_depth' AND mr.value_numeric IS NOT NULL) AS dippers
      FROM   stations st
      LEFT   JOIN stations b ON b.id = st.baro_station_id
      LEFT   JOIN groundwater_levels gl ON gl.station_id = st.id AND gl.measured_at >= NOW() - ($2::int * INTERVAL '1 day')
      WHERE  st.data_family = 'groundwater' AND st.active AND NOT COALESCE(st.is_barologger, false)
        AND  ($1::int IS NULL OR st.id = $1)
      GROUP  BY st.id, b.display_name
      ORDER  BY st.display_name`, [stationId, days]),
    rows(`
      SELECT gl.station_id, date_trunc('month', gl.measured_at) AS month, COUNT(*)::int AS levels,
             COUNT(*) FILTER (WHERE gl.level_m_comp IS NULL)::int AS uncompensated
      FROM   groundwater_levels gl
      JOIN   stations st ON st.id = gl.station_id AND st.active AND NOT COALESCE(st.is_barologger, false)
      WHERE  gl.measured_at >= NOW() - ($2::int * INTERVAL '1 day') AND ($1::int IS NULL OR gl.station_id = $1)
      GROUP  BY 1, 2 ORDER BY 1, 2`, [stationId, days]),
  ]);

  const since = Date.now() - days * 86400000;
  const lastOffset = new Map();
  const visits = [];
  for (const r of list) {
    const dipper = r.dipper_m == null ? null : Number(r.dipper_m);
    const casingUsed = r.casing_m != null ? Number(r.casing_m) : r.casing_on_record != null ? Number(r.casing_on_record) : 0;
    const manual = dipper != null && r.elevation_m != null ? Number(r.elevation_m) + casingUsed - dipper : null;
    const offset = manual != null && r.logger_m != null ? manual - r.logger_m : null;
    const prev = lastOffset.get(r.station_id) ?? null;
    let dipper_check;
    if (dipper == null) dipper_check = 'no_dipper';
    else if (r.elevation_m == null) dipper_check = 'no_elevation';
    else if (r.logger_m == null) dipper_check = 'no_logger_data';
    else if (prev == null) dipper_check = 'first';
    else dipper_check = Math.abs(offset - prev.offset) > GW.DRIFT_CHANGE_M ? 'outside' : 'within';
    const change = offset != null && prev ? offset - prev.offset : null;
    if (offset != null) lastOffset.set(r.station_id, { offset, at: r.dipper_at });
    const casingDiff = r.casing_m != null && r.casing_on_record != null ? Number(r.casing_m) - Number(r.casing_on_record) : null;
    if (new Date(r.visited_at).getTime() < since) continue;   // earlier visits only feed the previous offset
    const round = (x, d = 3) => (x == null ? null : Number(x.toFixed(d)));
    visits.push({
      visit_id: r.visit_id, station_id: r.station_id, station_name: r.station_name, visited_at: r.visited_at,
      technician_name: r.technician_name, dipper_at: r.dipper_at, dipper_m: dipper,
      dipper_skipped: r.dipper_reason != null, dipper_reason: r.dipper_reason,
      casing_m: r.casing_m == null ? null : Number(r.casing_m), casing_on_record: r.casing_on_record == null ? null : Number(r.casing_on_record),
      casing_diff_m: round(casingDiff), casing_outside: casingDiff != null && Math.abs(casingDiff) > GW.CASING_DIFF_M + 1e-9,
      manual_level_m: round(manual), logger_m: round(r.logger_m), logger_n: r.logger_n ?? 0,
      offset_m: round(offset), offset_change_m: round(change), prev_dipper_at: prev?.at ?? null, dipper_check,
    });
  }
  visits.sort((a, b) => new Date(b.visited_at) - new Date(a.visited_at) || b.visit_id - a.visit_id);

  const months = new Map();
  for (const m of monthly) months.set(m.station_id, [...(months.get(m.station_id) ?? []), {
    month: m.month, levels: m.levels, uncompensated: m.uncompensated, uncompensated_pct: Number((m.uncompensated / m.levels * 100).toFixed(1)) }]);
  const boreholes = stations.map(s => {
    const pct = s.levels ? Number((s.uncompensated / s.levels * 100).toFixed(1)) : null;
    return {
      ...s, elevation_m: s.elevation_m == null ? null : Number(s.elevation_m), casing_ht_m: s.casing_ht_m == null ? null : Number(s.casing_ht_m),
      uncompensated_pct: pct, baro_low: pct != null && pct > GW.UNCOMPENSATED_PCT,
      corrected_pct: s.levels ? Number((s.corrected / s.levels * 100).toFixed(1)) : null,
      not_corrected_reason: !s.levels || s.corrected ? null : s.elevation_m == null ? 'No elevation on record' : s.dippers === 0 ? 'No dipper readings' : 'Dipper readings outside the logger record',
      monthly: months.get(s.station_id) ?? [],
    };
  });
  return { visits, boreholes };
}

// Logger water level (daily median, corrected to sea level) for one borehole over the period
function getGwDaily(stationId, days) {
  return rows(`SELECT date_trunc('day', measured_at) AS day,
                      (percentile_cont(0.5) WITHIN GROUP (ORDER BY level_m_asl))::float AS level_m_asl,
                      (percentile_cont(0.5) WITHIN GROUP (ORDER BY level_m_cleaned))::float AS level_m_cleaned
               FROM   groundwater_levels
               WHERE  station_id = $1 AND measured_at >= NOW() - ($2::int * INTERVAL '1 day')
               GROUP  BY 1 ORDER BY 1`, [stationId, days]);
}

// ── Data-side flags: places of interest found in the logger data itself ──────
// A gap: no data for at least 6 hours and at least 3 missed readings (met stations and boreholes; rain gauges
// only log when the bucket tips, so their gaps come from the rain calculation's own gap records).
// A stuck value: the same value for at least 6 hours (6+ readings) in a measure that should always move.
// Outliers: borehole readings the outlier filter removed, joined into stretches when within 6 hours.
const FLAGS = { GAP_MIN_HOURS: 6, GAP_MIN_STEPS: 3, STUCK_MIN_HOURS: 6, STUCK_MIN_READINGS: 6, OUTLIER_JOIN_HOURS: 6 };
const STUCK_MEASURES = ['temp_air_avg', 'temp_air_min', 'temp_air_max', 'humid_rel_avg', 'pressure_atm_avg', 'temp_dew_avg',
  'temp_ground_avg', 'temp_soil_avg', 'wind_speed_avg', 'baro_pressure_smp'];

async function getDataFlags(days) {
  const inPeriod = `NOW() - ($1::int * INTERVAL '1 day')`;
  const [gaps, rainGaps, stuck, outliers] = await Promise.all([
    // gaps across all of a station's tables together: a gap is when none of them has data
    rows(`WITH t AS (
            SELECT DISTINCT sds.station_id, rm.measured_at
            FROM   raw_measurements rm
            JOIN   station_data_streams sds ON sds.id = rm.stream_id
            JOIN   stations st ON st.id = sds.station_id AND st.active AND st.data_family IN ('met', 'groundwater')
            WHERE  rm.measured_at >= ${inPeriod}
          ), d AS (
            SELECT station_id, measured_at, EXTRACT(EPOCH FROM measured_at - LAG(measured_at) OVER (PARTITION BY station_id ORDER BY measured_at)) AS secs
            FROM   t
          ), typ AS (
            SELECT station_id, percentile_cont(0.5) WITHIN GROUP (ORDER BY secs) AS step FROM d WHERE secs > 0 GROUP BY station_id
          )
          SELECT d.station_id, st.display_name AS station_name, st.data_family,
                 d.measured_at - d.secs * INTERVAL '1 second' AS gap_start, d.measured_at AS gap_end, d.secs, typ.step
          FROM   d JOIN typ USING (station_id) JOIN stations st ON st.id = d.station_id
          WHERE  d.secs >= GREATEST($2::int * 3600, $3::int * typ.step)`, [days, FLAGS.GAP_MIN_HOURS, FLAGS.GAP_MIN_STEPS]),
    rows(`SELECT g.station_id, st.display_name AS station_name, g.gap_start, g.gap_end, g.gap_seconds AS secs
          FROM   station_gaps g JOIN stations st ON st.id = g.station_id AND st.active
          WHERE  g.is_problem AND g.gap_end >= ${inPeriod} AND g.gap_seconds >= $2::int * 3600`, [days, FLAGS.GAP_MIN_HOURS]),
    // runs of one value, per table and measure (tables are never mixed)
    rows(`WITH v AS (
            SELECT sds.station_id, rm.stream_id, p.name, COALESCE(p.display_name, p.name) AS label, COALESCE(p.unit, '') AS unit,
                   rm.measured_at, rm.value_numeric AS v,
                   LAG(rm.value_numeric) OVER (PARTITION BY rm.stream_id, p.name ORDER BY rm.measured_at) AS pv
            FROM   raw_measurements rm
            JOIN   station_data_streams sds ON sds.id = rm.stream_id
            JOIN   stations st ON st.id = sds.station_id AND st.active
            JOIN   phenomena p ON p.id = rm.phenomenon_id AND p.name = ANY($2)
            WHERE  rm.measured_at >= ${inPeriod} AND rm.value_numeric IS NOT NULL
          ), g AS (
            SELECT *, SUM(CASE WHEN pv IS DISTINCT FROM v THEN 1 ELSE 0 END) OVER (PARTITION BY stream_id, name ORDER BY measured_at) AS grp FROM v
          )
          SELECT g.station_id, st.display_name AS station_name, st.data_family, g.stream_id, g.name, g.label, g.unit,
                 MIN(g.v)::float AS value, MIN(g.measured_at) AS run_start, MAX(g.measured_at) AS run_end, COUNT(*)::int AS readings
          FROM   g JOIN stations st ON st.id = g.station_id
          GROUP  BY g.station_id, st.display_name, st.data_family, g.stream_id, g.name, g.label, g.unit, g.grp
          HAVING COUNT(*) >= $3 AND MAX(g.measured_at) - MIN(g.measured_at) >= $4::int * INTERVAL '1 hour'
             AND NOT (MIN(g.name) = 'humid_rel_avg' AND MIN(g.v) >= 99.5)   -- fog: humidity sits at saturation
             AND NOT (MIN(g.name) = 'wind_speed_avg' AND MIN(g.v) = 0)       -- calm`, [days, STUCK_MEASURES, FLAGS.STUCK_MIN_READINGS, FLAGS.STUCK_MIN_HOURS]),
    rows(`WITH o AS (
            SELECT gl.station_id, gl.measured_at,
                   CASE WHEN gl.measured_at - LAG(gl.measured_at) OVER (PARTITION BY gl.station_id ORDER BY gl.measured_at) <= $2::int * INTERVAL '1 hour'
                        THEN 0 ELSE 1 END AS new_run
            FROM   groundwater_levels gl JOIN stations st ON st.id = gl.station_id AND st.active
            WHERE  gl.bt_outlier AND gl.measured_at >= ${inPeriod}
          ), r AS (SELECT *, SUM(new_run) OVER (PARTITION BY station_id ORDER BY measured_at) AS grp FROM o)
          SELECT r.station_id, st.display_name AS station_name, MIN(r.measured_at) AS run_start, MAX(r.measured_at) AS run_end, COUNT(*)::int AS readings
          FROM   r JOIN stations st ON st.id = r.station_id
          GROUP  BY r.station_id, st.display_name, r.grp`, [days, FLAGS.OUTLIER_JOIN_HOURS]),
  ]);
  return { gaps, rainGaps, stuck, outliers };
}

const fmtSa = v => new Date(v).toLocaleString('en-ZA', { timeZone: 'Africa/Johannesburg', day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const duration = secs => secs >= 2 * 86400 ? `${Number((secs / 86400).toFixed(1))} days`
  : secs >= 3600 ? `${Number((secs / 3600).toFixed(1))} hour${secs === 3600 ? '' : 's'}` : `${Math.round(secs / 60)} min`;
// a window that shows the stretch with some data either side, at most 366 days
const aroundStretch = (a, b) => {
  const len = new Date(b) - new Date(a);
  const pad = Math.max(DAY_MS, len * 0.25);
  const from = Math.max(new Date(a).getTime() - pad, new Date(b).getTime() + pad - 360 * DAY_MS);
  return { from: new Date(from).toISOString(), to: new Date(Math.min(new Date(b).getTime() + pad, Date.now() + DAY_MS)).toISOString() };
};

// One issue per station and kind (gaps, stuck values, outliers); each stretch is listed on the issue page
function dataFlagIssues({ gaps, rainGaps, stuck, outliers }) {
  const items = [];   // one per stretch
  const base = r => ({ visit_id: null, station_id: r.station_id, station_name: r.station_name, technician_name: null });
  for (const g of gaps) items.push({ ...base(g), data_family: g.data_family, kind: 'gap', secs: Number(g.secs), readings: 0,
    at: g.gap_end, start: g.gap_start, issue: `No logger data for ${duration(Number(g.secs))}`, detail: `${fmtSa(g.gap_start)} to ${fmtSa(g.gap_end)} · readings normally every ${duration(Number(g.step))}`,
    ...aroundStretch(g.gap_start, g.gap_end), focus: g.data_family === 'groundwater' ? 'level_m_comp' : null });
  for (const g of rainGaps) items.push({ ...base(g), data_family: 'rainfall', kind: 'gap', secs: Number(g.secs), readings: 0, rain: true,
    at: g.gap_end, start: g.gap_start, issue: `No rain logger data for ${duration(Number(g.secs))}`, detail: `${fmtSa(g.gap_start)} to ${fmtSa(g.gap_end)}`,
    ...aroundStretch(g.gap_start, g.gap_end), focus: 'rain_tip' });
  // measures of one table stuck over the same stretch make one stretch
  const runs = new Map();
  for (const s of stuck) {
    const k = `${s.stream_id}:${new Date(s.run_start).getTime()}:${new Date(s.run_end).getTime()}`;
    if (!runs.has(k)) runs.set(k, { ...s, measures: [] });
    runs.get(k).measures.push(s);
  }
  for (const r of runs.values()) {
    const secs = (new Date(r.run_end) - new Date(r.run_start)) / 1000;
    const m = r.measures;
    const what = m.length === 1 ? `${m[0].label} stuck at ${m[0].value}${m[0].unit ? ` ${m[0].unit}` : ''}` : `${m.length} measures stuck`;
    const names = m.length === 1 ? '' : `${m.map(x => `${x.label} ${x.value}${x.unit ? ` ${x.unit}` : ''}`).join(', ')} · `;
    items.push({ ...base(r), data_family: r.data_family, kind: 'stuck', secs, readings: r.readings, at: r.run_end, start: r.run_start, issue: what,
      detail: `${names}${duration(secs)}, ${r.readings} readings · ${fmtSa(r.run_start)} to ${fmtSa(r.run_end)}`,
      ...aroundStretch(r.run_start, r.run_end), focus: m[0].name });
  }
  for (const o of outliers) items.push({ ...base(o), data_family: 'groundwater', kind: 'outlier', secs: 0, readings: o.readings,
    at: o.run_end, start: o.run_start, issue: `${o.readings} reading${o.readings === 1 ? '' : 's'} removed as outliers`, detail: `${fmtSa(o.run_start)} to ${fmtSa(o.run_end)}`,
    ...aroundStretch(o.run_start, o.run_end), focus: 'level_m_comp' });

  const groups = new Map();
  for (const it of items) {
    const k = `${it.kind}:${it.station_id}`;
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const issues = [];
  const plain = ({ secs, readings, rain, ...rest }) => rest;   // eslint-disable-line no-unused-vars
  for (const [key, list] of groups) {
    list.sort((x, y) => new Date(y.at) - new Date(x.at));
    const latest = list[0], n = list.length;
    const range = `${fmtSa(latest.start)} to ${fmtSa(latest.at)}`;
    let issue = latest.issue, detail = latest.detail;
    if (n > 1) {
      if (latest.kind === 'gap') {
        issue = `${latest.rain ? 'No rain logger data' : 'No logger data'}: ${n} gaps`;
        detail = `Longest ${duration(Math.max(...list.map(x => x.secs)))} · latest ${range}`;
      } else if (latest.kind === 'stuck') {
        issue = `Stuck values: ${n} stretches`;
        detail = `Latest: ${latest.issue} · ${range}`;
      } else {
        issue = `Outliers removed: ${n} stretches`;
        detail = `${list.reduce((t, x) => t + x.readings, 0)} readings · latest ${range}`;
      }
    }
    issues.push({ ...plain(latest), key, issue, detail,
      stretches: list.map(x => ({ start: x.start, end: x.at, issue: x.issue, detail: x.detail, focus: x.focus, from: x.from, to: x.to })) });
  }
  return issues;
}

// ── Issue context: the data we hold around a place of interest ──────────────
// The calibration parameter a technician checked, and the logger measurement it applies to
const CAL_PHENOMENON = { temperature: 'temp_air_avg', humidity: 'humid_rel_avg', pressure: 'pressure_atm_avg' };
const RAIN_MEASURES = [
  ['rain_mm', 'Rain (valid tips)', 'mm'], ['tip_count', 'Tips', ''], ['double_tip_count', 'Double tips', ''],
  ['interfere_count', 'Interference', ''], ['pseudo_event_count', 'Pseudo events', ''], ['manual_tip_count', 'Manual tips', ''],
];
const GW_MEASURES = [
  ['level_m_asl', 'Water level (above sea level)', 'm'], ['level_m_cleaned', 'Logger level, cleaned', 'm'],
  ['level_m_comp', 'Logger level, compensated', 'm'], ['level_m_raw', 'Logger level, raw', 'm'],
  ['baro_kpa', 'Barometric pressure', 'kPa'], ['temp_c', 'Water temperature', '°C'],
];
const MAX_WINDOW_DAYS = 366;
// raw readings for a week, hourly to two months, daily beyond
const resolutionFor = (from, to) => { const d = (to - from) / 86400000; return d <= 7 ? 'raw' : d <= 62 ? 'hour' : 'day'; };
// rain is stored in five-minute totals: those only for a day, hourly totals to a month
const rainResolutionFor = (from, to) => { const d = (to - from) / 86400000; return d <= 1.05 ? 'raw' : d <= 31 ? 'hour' : 'day'; };

async function getOversightContext(stationId, from, to, focus, visitId) {
  const [station] = await rows(
    `SELECT id, display_name, data_family, elevation_m, casing_ht_m, baro_station_id, is_barologger FROM stations WHERE id = $1`, [stationId]);
  if (!station) return null;
  const resolution = station.data_family === 'rainfall' ? rainResolutionFor(from, to) : resolutionFor(from, to);
  const p = [stationId, from, to];
  let measures = [], series = [], recorded = [];

  // what the logger files hold, before any calculation (shown for every station type)
  const rawMeasures = await rows(`SELECT p.name, COALESCE(p.display_name, p.name) AS label, COALESCE(p.unit, '') AS unit, COUNT(*)::int AS count
                         FROM raw_measurements rm
                         JOIN station_data_streams sds ON sds.id = rm.stream_id AND sds.station_id = $1
                         JOIN phenomena p ON p.id = rm.phenomenon_id
                         WHERE rm.measured_at >= $2 AND rm.measured_at <= $3 AND rm.value_numeric IS NOT NULL
                         GROUP BY p.name, p.display_name, p.unit ORDER BY COUNT(*) DESC, p.name`, p);
  const rawLabel = m => ({ ...m, label: `${m.label} (logger file)` });
  // rain gauges and boreholes: a raw measure is summed (tips, totals) or averaged per bucket
  const rawSeries = name => {
    const bucket = resolution === 'raw' ? 'rm.measured_at' : `date_trunc('${resolution}', rm.measured_at, 'Africa/Johannesburg')`;
    const agg = /(_tot|_tip)$/.test(name) ? 'SUM' : 'AVG';
    return rows(`SELECT ${bucket} AS t, ${agg}(rm.value_numeric)::float AS v, bool_or(rm.is_interference OR rm.qa_flag IS NOT NULL) AS flag
                 FROM raw_measurements rm
                 JOIN station_data_streams sds ON sds.id = rm.stream_id AND sds.station_id = $1
                 JOIN phenomena ph ON ph.id = rm.phenomenon_id AND ph.name = $4
                 WHERE rm.measured_at >= $2 AND rm.measured_at <= $3 AND rm.value_numeric IS NOT NULL
                 GROUP BY 1 ORDER BY 1`, [...p, name]);
  };

  if (station.data_family === 'rainfall') {
    measures = [...RAIN_MEASURES.map(([name, label, unit]) => ({ name, label, unit })), ...rawMeasures.map(rawLabel)];
    const m = measures.find(x => x.name === focus) ?? measures[0];
    focus = m.name;
    if (rawMeasures.some(x => x.name === focus)) series = await rawSeries(focus);
    else {
    const bucket = resolution === 'raw' ? 'period_start' : `date_trunc('${resolution}', period_start, 'Africa/Johannesburg')`;
    series = await rows(`SELECT ${bucket} AS t, SUM(${focus})::float AS v, bool_or(is_anomaly) AS flag
                         FROM rainfall WHERE station_id = $1 AND period_start >= $2 AND period_start <= $3
                         GROUP BY 1 ORDER BY 1`, p);
    }
  } else if (station.data_family === 'groundwater' && !station.is_barologger) {
    const have = (await rows(`SELECT ${GW_MEASURES.map(([n]) => `COUNT(${n})::int AS ${n}`).join(', ')}
                              FROM groundwater_levels WHERE station_id = $1 AND measured_at >= $2 AND measured_at <= $3`, p))[0];
    measures = [...GW_MEASURES.filter(([n]) => have[n] > 0).map(([name, label, unit]) => ({ name, label, unit, count: have[name] })), ...rawMeasures.map(rawLabel)];
    const m = measures.find(x => x.name === focus) ?? measures[0];
    focus = m?.name ?? null;
    if (focus && rawMeasures.some(x => x.name === focus)) series = await rawSeries(focus);
    else if (focus) {
      const bucket = resolution === 'raw' ? 'measured_at' : `date_trunc('${resolution}', measured_at, 'Africa/Johannesburg')`;
      series = await rows(`SELECT ${bucket} AS t, AVG(${focus})::float AS v, bool_or(bt_outlier) AS flag
                           FROM groundwater_levels WHERE station_id = $1 AND measured_at >= $2 AND measured_at <= $3
                           GROUP BY 1 HAVING COUNT(${focus}) > 0 ORDER BY 1`, p);
    }
  } else {
    // met stations and barologgers: what the logger files hold
    measures = rawMeasures;
    const m = measures.find(x => x.name === focus) ?? measures.find(x => x.name === 'temp_air_avg') ?? measures[0];
    focus = m?.name ?? null;
    if (focus) {
      const { getMetData } = require('./queries');
      series = (await getMetData(stationId, { from, to, phenomena: [focus], resolution }))
        .map(r => ({ t: r.period, v: r.value == null ? null : Number(r.value), flag: false })).filter(r => r.v != null);
    }
  }

  const [visits, files, gaps, focusVisit] = await Promise.all([
    rows(`SELECT fv.id, fv.visited_at, u.full_name AS technician_name
          FROM field_visits fv LEFT JOIN users u ON u.id = fv.technician_id
          WHERE fv.station_id = $1 AND fv.status <> 'draft' AND fv.visited_at >= $2 AND fv.visited_at <= $3
          ORDER BY fv.visited_at`, p),
    rows(`WITH f AS (
            SELECT rm.file_id, COUNT(*)::int AS readings, MIN(rm.measured_at) AS first_at, MAX(rm.measured_at) AS last_at
            FROM   raw_measurements rm JOIN station_data_streams sds ON sds.id = rm.stream_id AND sds.station_id = $1
            WHERE  rm.measured_at >= $2 AND rm.measured_at <= $3 AND rm.file_id IS NOT NULL
            GROUP  BY rm.file_id)
          SELECT uf.id, uf.original_name, uf.uploaded_at, uf.parse_status, uf.identity_status, uf.date_range_start, uf.date_range_end,
                 uf.record_count, fv.id AS visit_id, fv.station_id AS visit_station_id, vs.display_name AS visit_station_name,
                 u.full_name AS uploaded_by_name, COALESCE(f.readings, 0) AS readings, f.first_at, f.last_at
          FROM   uploaded_files uf
          JOIN   field_visits fv ON fv.id = uf.visit_id
          JOIN   stations vs     ON vs.id = fv.station_id
          LEFT   JOIN users u    ON u.id  = COALESCE(uf.uploaded_by, fv.technician_id)
          LEFT   JOIN f          ON f.file_id = uf.id
          WHERE  f.file_id IS NOT NULL
             OR  (fv.station_id = $1 AND uf.date_range_start <= $3 AND uf.date_range_end >= $2)
          ORDER  BY COALESCE(f.first_at, uf.date_range_start), uf.id`, p),
    rows(`SELECT gap_start, gap_end, gap_days, gap_type, is_problem FROM station_gaps
          WHERE station_id = $1 AND gap_start <= $3 AND gap_end >= $2 ORDER BY gap_start`, p),
    visitId ? rows(`SELECT fv.id, fv.visited_at, fv.notes, u.full_name AS technician_name
                    FROM field_visits fv LEFT JOIN users u ON u.id = fv.technician_id
                    WHERE fv.id = $1 AND fv.station_id = $2`, [visitId, stationId]).then(r => r[0] ?? null) : null,
  ]);

  const visitIds = [...new Set([...visits.map(v => v.id), ...(focusVisit ? [focusVisit.id] : [])])];
  const [readings, calibration] = visitIds.length ? await Promise.all([
    rows(`SELECT visit_id, reading_type, value_numeric, value_text, unit, recorded_at FROM manual_readings
          WHERE visit_id = ANY($1) AND reading_type NOT LIKE 'smaint:%' ORDER BY id`, [visitIds]),
    rows(`SELECT cc.visit_id, cc.parameter, COALESCE(cc.performed_at, fv.visited_at) AS at, cc.transfer_std_reading, cc.sensor_reading,
                 cc.as_found_error, cc.offset_applied, cc.within_tolerance, cc.post_cal_within_tolerance, cc.action_taken,
                 mit.label AS sensor_label, ss.serial_no, ss.position_label
          FROM calibration_checks cc
          JOIN field_visits fv ON fv.id = cc.visit_id
          JOIN station_sensors ss ON ss.id = cc.station_sensor_id
          JOIN met_instrument_types mit ON mit.id = ss.instrument_type_id
          WHERE cc.visit_id = ANY($1) ORDER BY at`, [visitIds]),
  ]) : [[], []];

  // What technicians recorded that can sit on the same chart as the logger data
  const inWindow = t => new Date(t) >= from && new Date(t) <= to;
  if (station.data_family === 'met' && focus) {
    const param = Object.keys(CAL_PHENOMENON).find(k => CAL_PHENOMENON[k] === focus);
    for (const c of calibration) {
      if (c.parameter === param && c.transfer_std_reading != null && inWindow(c.at)) {
        recorded.push({ t: c.at, v: Number(c.transfer_std_reading), label: 'Transfer standard', visit_id: c.visit_id, alert: c.within_tolerance === false });
      }
    }
  }
  if (station.data_family === 'groundwater' && focus === 'level_m_asl' && station.elevation_m != null) {
    const byVisit = new Map();
    for (const r of readings) (byVisit.get(r.visit_id) ?? byVisit.set(r.visit_id, {}).get(r.visit_id))[r.reading_type] = r;
    for (const [vid, rs] of byVisit) {
      if (rs.dipper_depth?.value_numeric == null || !inWindow(rs.dipper_depth.recorded_at)) continue;
      const casing = rs.casing_ht_verification?.value_numeric ?? station.casing_ht_m ?? 0;
      recorded.push({ t: rs.dipper_depth.recorded_at, v: Number(station.elevation_m) + Number(casing) - Number(rs.dipper_depth.value_numeric), label: 'Dipper level', visit_id: vid });
    }
  }

  return { station, from, to, resolution, measures, focus, series, recorded, visits, readings, calibration, files, gaps, visit: focusVisit };
}

// The window and measure each issue opens on (the admin can change both)
const DAY_MS = 86400000;
const around = (t, days) => {
  const at = t ? new Date(t).getTime() : Date.now();
  return { from: new Date(at - days * DAY_MS).toISOString(), to: new Date(Math.min(at + days * DAY_MS, Date.now() + DAY_MS)).toISOString() };
};
const span = (a, b, padDays = 1) => ({
  from: new Date(new Date(a).getTime() - padDays * DAY_MS).toISOString(),
  to: new Date(Math.min(new Date(b).getTime() + padDays * DAY_MS, Date.now() + DAY_MS)).toISOString(),
});

// One station's records over the period: visits and what was recorded on them, calibration,
// sensor changes and uploaded files
async function getOversightStation(stationId, days) {
  const [station] = await rows(
    `SELECT st.id, st.display_name, st.name, st.data_family, st.region, st.active, st.visit_frequency_days,
            u.full_name AS assigned_technician_name,
            st.node, st.notes, st.serial_no, st.asset_no, st.elevation_m, st.is_barologger, st.casing_ht_m, st.well_depth_m,
            st.survey_method, st.surveyed_at, st.casing_reference_mark, st.external_codes,
            ST_Y(st.location::geometry) AS latitude, ST_X(st.location::geometry) AS longitude,
            baro.display_name AS baro_station_name
     FROM   stations st LEFT JOIN users u ON u.id = st.assigned_technician_id
     LEFT   JOIN stations baro ON baro.id = st.baro_station_id
     WHERE  st.id = $1`, [stationId]);
  if (!station) return null;
  const p = [stationId, days];
  const inPeriod = `NOW() - ($2::int * INTERVAL '1 day')`;
  const [visits, readings, notes, calibration, sensors, files] = await Promise.all([
    rows(`SELECT fv.id, fv.visited_at, fv.submitted_at, fv.status, fv.notes, u.full_name AS technician_name
          FROM   field_visits fv LEFT JOIN users u ON u.id = fv.technician_id
          WHERE  fv.station_id = $1 AND fv.status <> 'draft' AND fv.visited_at >= ${inPeriod}
          ORDER  BY fv.visited_at DESC, fv.id DESC`, p),
    rows(`SELECT mr.visit_id, mr.reading_type, mr.value_numeric, mr.value_text, mr.unit, mr.notes
          FROM   manual_readings mr JOIN field_visits fv ON fv.id = mr.visit_id
          WHERE  fv.station_id = $1 AND fv.status <> 'draft' AND fv.visited_at >= ${inPeriod}
          ORDER  BY mr.id`, p),
    rows(`SELECT fn.visit_id, fn.note, fn.created_at, u.full_name AS author_name
          FROM   followup_notes fn JOIN field_visits fv ON fv.id = fn.visit_id
          LEFT   JOIN users u ON u.id = fn.author_id
          WHERE  fv.station_id = $1 AND fv.status <> 'draft' AND fv.visited_at >= ${inPeriod}
          ORDER  BY fn.created_at`, p),
    rows(`SELECT cc.id, cc.visit_id, cc.station_sensor_id, cc.parameter, cc.calibration_date, cc.performed_at,
                 cc.transfer_std_reading, cc.sensor_reading, cc.as_found_error, cc.within_tolerance,
                 cc.offset_before, cc.offset_applied, cc.as_left_error, cc.post_cal_within_tolerance,
                 cc.action_taken, cc.remarks,
                 (mit.parameters -> cc.parameter ->> 'tolerance')::numeric AS tolerance,
                 mit.label AS sensor_label, mit.category AS sensor_category,
                 ss.serial_no AS sensor_serial_no, ss.position_label AS sensor_position_label,
                 ts.kit_label, ts.model AS transfer_std_model, ts.serial_no AS transfer_std_serial,
                 u.full_name AS technician_name
          FROM   calibration_checks cc
          JOIN   field_visits fv          ON fv.id  = cc.visit_id
          JOIN   station_sensors ss       ON ss.id  = cc.station_sensor_id
          JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
          LEFT   JOIN transfer_standards ts ON ts.id = cc.transfer_standard_id
          LEFT   JOIN users u             ON u.id   = COALESCE(cc.technician_id, fv.technician_id)
          WHERE  fv.station_id = $1 AND fv.status <> 'draft'
            AND  COALESCE(cc.performed_at, cc.calibration_date::timestamptz, fv.visited_at) >= ${inPeriod}
          ORDER  BY COALESCE(cc.performed_at, cc.calibration_date::timestamptz, fv.visited_at) DESC, cc.id DESC`, p),
    rows(`SELECT ss.id, mit.label AS sensor_label, mit.category, ss.serial_no, ss.asset_no, ss.position_label,
                 ss.effective_from, ss.effective_to, ss.visit_id, ss.notes, u.full_name AS deployed_by_name
          FROM   station_sensors ss
          JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
          LEFT   JOIN users u ON u.id = ss.deployed_by
          WHERE  ss.station_id = $1
          ORDER  BY ss.effective_from DESC NULLS LAST, ss.id DESC`, [stationId]),
    rows(`SELECT uf.id, uf.visit_id, uf.original_name, uf.uploaded_at, uf.file_format, uf.stream_name,
                 uf.date_range_start, uf.date_range_end, uf.record_count, uf.parse_status, uf.identity_status,
                 uf.parse_error, uf.logger_program, uf.logger_table, u.full_name AS uploaded_by_name
          FROM   uploaded_files uf
          JOIN   field_visits fv ON fv.id = uf.visit_id
          LEFT   JOIN users u ON u.id = COALESCE(uf.uploaded_by, fv.technician_id)
          WHERE  fv.station_id = $1 AND uf.uploaded_at >= ${inPeriod}
          ORDER  BY uf.uploaded_at DESC, uf.id DESC`, p),
  ]);
  let rain = [], gauges = [];
  if (station.data_family === 'rainfall') {
    [rain, gauges] = await Promise.all([
      getRainChecks(stationId, days),
      rows(`SELECT ih.serial_no, ih.asset_no, ih.mm_per_tip, ih.effective_from, ih.notes, u.full_name AS recorded_by_name
            FROM instrument_history ih LEFT JOIN users u ON u.id = ih.recorded_by
            WHERE ih.station_id = $1 AND ih.instrument_type = 'raingauge'
            ORDER BY ih.effective_from DESC`, [stationId]),
    ]);
  }
  let gw = null, gwDaily = [];
  if (station.data_family === 'groundwater') [gw, gwDaily] = await Promise.all([getGwChecks(stationId, days), getGwDaily(stationId, days)]);
  // loggers recorded at the station over time (all periods), and the logger program on its latest file
  const [loggers, [program]] = await Promise.all([
    rows(`SELECT ih.serial_no, ih.asset_no, ih.effective_from, ih.notes, u.full_name AS recorded_by_name
          FROM instrument_history ih LEFT JOIN users u ON u.id = ih.recorded_by
          WHERE ih.station_id = $1 AND ih.instrument_type = 'datalogger'
          ORDER BY ih.effective_from DESC`, [stationId]),
    rows(`SELECT uf.logger_model, uf.logger_serial, uf.logger_program, uf.date_range_end
          FROM uploaded_files uf JOIN field_visits fv ON fv.id = uf.visit_id
          WHERE fv.station_id = $1 AND uf.parse_status = 'parsed' AND uf.logger_program IS NOT NULL
          ORDER BY uf.date_range_end DESC NULLS LAST, uf.id DESC LIMIT 1`, [stationId]),
  ]);
  return { station, visits, readings, notes, calibration, sensors, files, rain, gauges, gw, gwDaily, loggers, program: program ?? null, limits: { ...RAIN, ...GW } };
}

// One station type, every active station: calibration results and numeric visit readings over the period,
// plus sensor installs (to mark swaps). The app draws one small chart per station on a shared scale.
async function getOversightCompare(family, days) {
  const p = [family, days];
  const inPeriod = `NOW() - ($2::int * INTERVAL '1 day')`;
  const [stations, calibration, readings, sensors] = await Promise.all([
    rows(`SELECT id, display_name FROM stations WHERE data_family = $1 AND active ORDER BY display_name`, [family]),
    rows(`SELECT fv.station_id, cc.station_sensor_id, cc.parameter, mit.category, ss.serial_no, ss.position_label,
                 COALESCE(cc.performed_at, cc.calibration_date::timestamptz, fv.visited_at) AS at,
                 cc.as_found_error, cc.offset_applied, cc.within_tolerance,
                 (mit.parameters -> cc.parameter ->> 'tolerance')::numeric AS tolerance
          FROM   calibration_checks cc
          JOIN   field_visits fv          ON fv.id  = cc.visit_id
          JOIN   stations st              ON st.id  = fv.station_id AND st.active AND st.data_family = $1
          JOIN   station_sensors ss       ON ss.id  = cc.station_sensor_id
          JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
          WHERE  fv.status <> 'draft'
            AND  COALESCE(cc.performed_at, cc.calibration_date::timestamptz, fv.visited_at) >= ${inPeriod}
          ORDER  BY at`, p),
    rows(`SELECT fv.station_id, mr.visit_id, fv.visited_at AS at, mr.reading_type, mr.value_numeric AS value
          FROM   manual_readings mr
          JOIN   field_visits fv ON fv.id = mr.visit_id
          JOIN   stations st     ON st.id = fv.station_id AND st.active AND st.data_family = $1
          WHERE  fv.status <> 'draft' AND fv.visited_at >= ${inPeriod}
            AND  mr.value_numeric IS NOT NULL AND mr.reading_type NOT LIKE 'smaint:%'
          ORDER  BY fv.visited_at`, p),
    rows(`SELECT ss.station_id, ss.id, mit.category, ss.position_label, ss.serial_no, ss.effective_from
          FROM   station_sensors ss
          JOIN   met_instrument_types mit ON mit.id = ss.instrument_type_id
          JOIN   stations st ON st.id = ss.station_id AND st.active AND st.data_family = $1`, [family]),
  ]);
  const rain = family === 'rainfall' ? await getRainChecks(null, days) : [];
  const gw = family === 'groundwater' ? await getGwChecks(null, days) : null;
  return { family, stations, calibration, readings, sensors, rain, gw, limits: { ...RAIN, ...GW } };
}

module.exports = { getDataFlags, FLAGS, getOversightContext, MAX_WINDOW_DAYS, getRainChecks, getGwChecks, getOversightIssues, getOversightStation, getOversightCompare, getKratosSessions, clampDays, getSummary, getUsers, getVisits, getFiles, getSignIns, getDeviceEvents, getAudit, recordClientEvents };
