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

module.exports = { getKratosSessions, clampDays, getSummary, getUsers, getVisits, getFiles, getSignIns, getDeviceEvents, getAudit, recordClientEvents };
