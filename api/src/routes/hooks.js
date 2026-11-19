'use strict';
// Server-to-server webhooks from Kratos. No browser session: authenticated by a shared secret.
const crypto = require('crypto');
const express = require('express');
const pool = require('../db/pool');
const { log } = require('../middleware/logger');

const router = express.Router();

function tokenOk(given) {
  const secret = process.env.KRATOS_HOOK_SECRET;
  if (!secret || typeof given !== 'string') return false; // fail closed when no secret is configured
  const a = crypto.createHash('sha256').update(given).digest();
  const b = crypto.createHash('sha256').update(secret).digest();
  return crypto.timingSafeEqual(a, b);
}

const asDate = v => { const d = v ? new Date(v) : null; return d && !isNaN(d) ? d : null; };

// POST /api/hooks/login: Kratos after-login hook (password logins).
// Records the sign-in in login_events (the analytics table), deduplicated on session_id.
// Always answers 200 once the token is valid, because Kratos retries any non-2xx.
router.post('/login', async (req, res) => {
  if (!tokenOk(req.get('X-Hook-Token'))) return res.status(401).json({ error: 'Invalid hook token' });

  const { identity_id, email, session_id, authenticated_at } = req.body || {};
  try {
    if (!session_id || !identity_id) return res.json({ ok: true, stored: false, reason: 'missing fields' });

    const { rows } = await pool.query(
      'SELECT id FROM users WHERE auth_provider_id = $1', [identity_id]);
    if (!rows.length) {
      log.info('kratos login hook: identity not in FDS yet', { email });
      return res.json({ ok: true, stored: false, reason: 'unknown identity' });
    }
    const userId = rows[0].id;
    const ins = await pool.query(
      `INSERT INTO login_events (user_id, session_id, authenticated_at)
       VALUES ($1, $2, $3) ON CONFLICT (session_id) DO NOTHING RETURNING id`,
      [userId, session_id, asDate(authenticated_at)]);
    if (ins.rowCount) await pool.query('UPDATE users SET last_login = NOW() WHERE id = $1', [userId]);
    res.json({ ok: true, stored: !!ins.rowCount });
  } catch (err) {
    // Keep it 200 so Kratos does not retry-storm; the first request with this session still records it.
    log.warn('kratos login hook failed', { err });
    res.json({ ok: true, stored: false, reason: 'error' });
  }
});

module.exports = router;
