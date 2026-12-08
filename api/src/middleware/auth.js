const pool = require('../db/pool');
const { log } = require('./logger');

// A Kratos session id seen for the first time is a sign-in; later requests reuse it.
const seenSessions = new Set();
function noteSession(userId, session, req) {
  if (!session?.id || seenSessions.has(session.id)) return;
  seenSessions.add(session.id);
  if (seenSessions.size > 5000) seenSessions.clear();
  pool.query(
    `INSERT INTO login_events (user_id, session_id, authenticated_at, ip)
     VALUES ($1, $2, $3, $4) ON CONFLICT (session_id) DO NOTHING RETURNING id`,
    [userId, session.id, session.authenticated_at ?? null, req.ip ?? null]
  ).then(r => {
    if (r.rowCount) return pool.query('UPDATE users SET last_login = NOW() WHERE id = $1', [userId]);
  }).catch(err => log.warn('login event record failed', { err }));
}

// Short-lived session cache — prevents concurrent requests for the same cookie
// from hammering Kratos sessions/whoami simultaneously (causes spurious 401s).
const SESSION_CACHE_TTL_MS = 10_000;
const sessionCache = new Map();

function getCached(cookie) {
  const entry = sessionCache.get(cookie);
  if (!entry) return null;
  if (Date.now() - entry.ts > SESSION_CACHE_TTL_MS) { sessionCache.delete(cookie); return null; }
  return entry.identity;
}

function setCached(cookie, identity) {
  sessionCache.set(cookie, { identity, ts: Date.now() });
  // Evict entries older than TTL to prevent unbounded growth
  if (sessionCache.size > 500) {
    const cutoff = Date.now() - SESSION_CACHE_TTL_MS;
    for (const [k, v] of sessionCache) { if (v.ts < cutoff) sessionCache.delete(k); }
  }
}

async function requireAuth(req, res, next) {
  const cookie = req.headers.cookie;
  if (!cookie) return res.status(401).json({ error: 'No session' });

  let identity = getCached(cookie);
  if (!identity) {
    try {
      const resp = await fetch(`${process.env.KRATOS_PUBLIC_URL}/sessions/whoami`, {
        headers: { Cookie: cookie },
      });
      // Kratos itself failing is not the user's session: 503 lets the app retry instead of asking to sign in again
      if (resp.status >= 500) return res.status(503).json({ error: 'Sign-in service unavailable' });
      if (!resp.ok) return res.status(401).json({ error: 'Invalid or expired session' });
      const body = await resp.json();
      identity = { ...body.identity, _session: { id: body.id, authenticated_at: body.authenticated_at } };
      setCached(cookie, identity);
    } catch {
      // Kratos down or unreachable: a server problem, not an expired session (a 401 would pause the app's queue)
      return res.status(503).json({ error: 'Sign-in service unavailable' });
    }
  }

  const { id: kratosId, traits } = identity;
  const { email, name, role: kratosRole } = traits;

  try {
    const existing = await pool.query(
      'SELECT id, role, active, is_admin FROM users WHERE auth_provider_id = $1',
      [kratosId]
    );

    let dbUser;
    if (existing.rows.length === 0) {
      const initials = deriveInitials(name);
      const VALID_ROLES = ['technician', 'technician_lead', 'data_manager'];
      const initialRole = VALID_ROLES.includes(kratosRole) ? kratosRole : 'technician';
      const result = await pool.query(
        `INSERT INTO users (auth_provider_id, auth_provider, email, full_name, display_name, initials, role, active)
         VALUES ($1, 'kratos', $2, $3, $3, $4, $5, true)
         ON CONFLICT (email) DO UPDATE
           SET auth_provider_id = EXCLUDED.auth_provider_id,
               auth_provider    = 'kratos',
               display_name     = EXCLUDED.display_name,
               initials         = EXCLUDED.initials,
               full_name        = COALESCE(users.full_name, EXCLUDED.full_name)
         RETURNING id, role, active, is_admin`,
        [kratosId, email, name, initials, initialRole]
      );
      dbUser = result.rows[0];
    } else {
      dbUser = existing.rows[0];
      pool.query(
        `UPDATE users SET last_seen_at = NOW()
         WHERE id = $1 AND (last_seen_at IS NULL OR last_seen_at < NOW() - INTERVAL '1 minute')`,
        [dbUser.id]
      ).catch(err => log.warn('last_seen_at update failed', { err }));
    }
    noteSession(dbUser.id, identity._session, req);

    if (!dbUser.active) {
      return res.status(403).json({ error: 'Account deactivated' });
    }

    req.user = {
      sub:   kratosId,
      email,
      name,
      id:    dbUser.id,
      roles: [dbUser.role],
      isAdmin: !!dbUser.is_admin,
    };
  } catch (dbErr) {
    return next(dbErr);
  }

  next();
}

const ROLE_HIERARCHY = {
  technician:      1,
  technician_lead: 2,
  data_manager:    3,
};

// Admin privileges: a data manager with the is_admin flag. Not a role of its own.
function requireAdmin(req, res, next) {
  if (req.user?.isAdmin) return next();
  return res.status(403).json({ error: 'Admin only' });
}

function requireRole(minimumRole) {
  const requiredLevel = ROLE_HIERARCHY[minimumRole] ?? 99;
  return (req, res, next) => {
    const userLevel = ROLE_HIERARCHY[req.user?.roles?.[0]] ?? 0;
    if (userLevel >= requiredLevel) return next();
    return res.status(403).json({ error: 'Insufficient role' });
  };
}

function deriveInitials(name) {
  if (!name) return '??';
  return name.split(' ').map(n => n[0]).join('').slice(0, 2).toUpperCase();
}

module.exports = { requireAuth, requireRole, requireAdmin, ROLE_HIERARCHY };
