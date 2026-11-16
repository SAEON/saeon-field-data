const express = require('express');
const crypto  = require('crypto');
const router  = express.Router();
const db      = require('../db/queries');
const { requireAuth, requireRole, requireAdmin, ROLE_HIERARCHY } = require('../middleware/auth');
const { log } = require('../middleware/logger');
const { findIdentityByEmail } = require('../services/kratosIdentities');

router.use(requireAuth);

const VALID_ROLES  = ['technician', 'technician_lead', 'data_manager'];
const DEPARTMENTS  = [
  'Arid Lands', 'EFTEON', 'Egagasini', 'Elwandle',
  'Fynbos', 'GFW', 'Grasslands', 'Ndlovu', 'SAPRI', 'SMCRI', 'uLwazi',
];

// GET /api/users/departments
router.get('/departments', (req, res) => res.json(DEPARTMENTS));

// ── Kratos admin helper ───────────────────────────────────────────────────────

async function kratosAdminFetch(path, options = {}) {
  const url = `${process.env.KRATOS_ADMIN_URL}${path}`;
  const res  = await fetch(url, {
    ...options,
    headers: { 'Content-Type': 'application/json', ...(options.headers ?? {}) },
  });
  return res;
}

// Sign a user out everywhere: ends every Kratos session of the identity at once.
// 204 = revoked, 404 = nothing to revoke (unknown identity); both mean the user has no live session.
// Never throws: deactivation in FDS must succeed even if the auth service cannot be reached.
async function revokeKratosSessions(identityId) {
  if (!identityId) return false;
  try {
    const res = await kratosAdminFetch(`/admin/identities/${encodeURIComponent(identityId)}/sessions`, { method: 'DELETE' });
    if (res.status === 204 || res.status === 404) return true;
    log.error('Kratos session revoke rejected', { status: res.status, identity_id: identityId });
  } catch (err) {
    log.error('Kratos session revoke failed', { identity_id: identityId, err });
  }
  return false;
}

// =============================================================
// GET /api/users/available
// Returns Kratos identities that are not yet in FDS.
// =============================================================
router.get('/available', requireAdmin, async (req, res, next) => {
  try {
    const kratosRes = await kratosAdminFetch('/admin/identities?page_size=200');
    if (!kratosRes.ok) throw new Error('Failed to fetch identities from auth service');
    const identities = await kratosRes.json();

    const existing      = await db.getAllUsers();
    const existingEmails = new Set(existing.map(u => u.email?.toLowerCase()));

    const available = identities
      .filter(i => i.state === 'active' && i.traits?.email && !existingEmails.has(i.traits.email.toLowerCase()))
      .map(i => ({
        kratos_id: i.id,
        email:     i.traits.email,
        full_name: i.traits.name || i.traits.email,
      }))
      .sort((a, b) => a.full_name.localeCompare(b.full_name));

    res.json(available);
  } catch (err) {
    next(err);
  }
});

// =============================================================
// GET /api/users/me  — current authenticated user's FDS profile
// =============================================================
router.get('/me', async (req, res, next) => {
  try {
    const user = await db.getUserById(req.user.id);
    if (!user) return res.status(404).json({ error: 'User not found' });
    const { id, email, full_name, display_name, initials, role, department, active, password_change_required } = user;
    res.json({ id, email, full_name, display_name, initials, role, department, active, is_admin: !!user.is_admin, password_change_required: !!password_change_required });
  } catch (err) {
    next(err);
  }
});

// POST /api/users/me/password-changed — clear the forced-change flag after user sets new password
router.post('/me/password-changed', async (req, res, next) => {
  try {
    await db.clearPasswordChangeRequired(req.user.id);
    res.json({ ok: true });
  } catch (err) {
    next(err);
  }
});

// =============================================================
// GET /api/users
// Leads see technicians only. Managers see all roles.
// =============================================================
router.get('/', requireRole('technician_lead'), async (req, res, next) => {
  try {
    const callerLevel = ROLE_HIERARCHY[req.user.roles[0]] ?? 0;
    const role = callerLevel < ROLE_HIERARCHY['data_manager'] ? 'technician' : undefined;
    const users = await db.getAllUsers({ role });
    res.json(users);
  } catch (err) {
    next(err);
  }
});

// =============================================================
// POST /api/users
// Creates the Kratos identity first, then the FDS DB row.
// Rolls back the Kratos identity if the DB insert fails.
// =============================================================
router.post('/', requireAdmin, async (req, res, next) => {
  try {
    const { email, full_name, role, department, password } = req.body;

    if (!email || !full_name || !role || !password) {
      return res.status(400).json({ error: 'email, full_name, role, and password are required' });
    }
    if (!VALID_ROLES.includes(role)) {
      return res.status(400).json({ error: `role must be one of: ${VALID_ROLES.join(', ')}` });
    }
    if (!department || !DEPARTMENTS.includes(department)) {
      return res.status(400).json({ error: `department must be one of: ${DEPARTMENTS.join(', ')}` });
    }

    // Leads can only create accounts strictly below their own level
    const callerLevel   = ROLE_HIERARCHY[req.user.roles[0]] ?? 0;
    const targetLevel   = ROLE_HIERARCHY[role] ?? 0;
    const maxManageable = callerLevel === ROLE_HIERARCHY['data_manager'] ? callerLevel : callerLevel - 1;
    if (targetLevel > maxManageable) {
      return res.status(403).json({ error: 'Cannot create a user with this role' });
    }

    // 1. Create identity in Kratos
    const kratosRes = await kratosAdminFetch('/admin/identities', {
      method: 'POST',
      body: JSON.stringify({
        schema_id:   'fds-identity',
        traits:      { email, name: full_name, role },
        credentials: { password: { config: { password } } },
      }),
    });

    if (!kratosRes.ok) {
      const body = await kratosRes.json().catch(() => ({}));
      const msg  = body?.error?.message ?? body?.ui?.messages?.[0]?.text ?? 'Failed to create identity in auth service';
      return res.status(kratosRes.status === 409 ? 409 : 400).json({ error: msg });
    }

    const identity = await kratosRes.json();

    // 2. Insert into FDS DB — rollback Kratos identity on failure
    const parts    = full_name.trim().split(/\s+/).filter(Boolean);
    const initials = ((parts[0]?.[0] ?? '') + (parts[parts.length - 1]?.[0] ?? '')).toUpperCase();

    try {
      const user = await db.createUser({
        email,
        fullName:       full_name,
        initials,
        role,
        department,
        authProviderId: identity.id,
      });
      db.recordAudit({ actorId: req.user.id, action: 'user.create', targetType: 'user', targetId: user.id, requestId: req.id, detail: { role, department } });
      res.status(201).json(user);
    } catch (dbErr) {
      // Rollback: remove the Kratos identity so it doesn't become an orphan
      await kratosAdminFetch(`/admin/identities/${identity.id}`, { method: 'DELETE' }).catch(() => {});
      if (dbErr.code === '23505') return res.status(409).json({ error: 'A user with that email already exists' });
      throw dbErr;
    }
  } catch (err) {
    next(err);
  }
});

// =============================================================
// POST /api/users/:id
// Leads: can only toggle active on technician accounts.
// Managers: can update role or active on any user.
// =============================================================
router.post('/:id', requireAdmin, async (req, res, next) => {
  try {
    const id     = parseInt(req.params.id, 10);
    const target = await db.getUserById(id);
    if (!target) return res.status(404).json({ error: 'User not found' });

    const { role, active, department, is_admin } = req.body;

    const callerLevel   = ROLE_HIERARCHY[req.user.roles[0]] ?? 0;
    const targetLevel   = ROLE_HIERARCHY[target.role] ?? 0;
    const maxManageable = callerLevel === ROLE_HIERARCHY['data_manager'] ? callerLevel : callerLevel - 1;
    if (targetLevel > maxManageable) {
      return res.status(403).json({ error: 'Cannot manage this account' });
    }
    if (is_admin !== undefined) {
      if (typeof is_admin !== 'boolean') return res.status(400).json({ error: 'is_admin must be true or false' });
      if (is_admin && (role ?? target.role) !== 'data_manager') {
        return res.status(400).json({ error: 'Only data managers can be admins' });
      }
      if (!is_admin && target.is_admin) {
        if (id === req.user.id) return res.status(400).json({ error: 'You cannot remove your own admin access' });
        if (await db.countOtherAdmins(id) === 0) return res.status(400).json({ error: 'There must be at least one admin' });
      }
    }
    if (role !== undefined && role !== 'data_manager' && target.is_admin && is_admin === undefined) {
      if (id === req.user.id) return res.status(400).json({ error: 'You cannot remove your own admin access' });
      if (await db.countOtherAdmins(id) === 0) return res.status(400).json({ error: 'There must be at least one admin' });
    }
    if (department !== undefined && !DEPARTMENTS.includes(department)) {
      return res.status(400).json({ error: `department must be one of: ${DEPARTMENTS.join(', ')}` });
    }

    const updated = await db.updateUser(id, { role, active, department, isAdmin: is_admin });
    if (!updated) return res.status(400).json({ error: 'No valid fields to update' });

    const action = is_admin === true && !target.is_admin ? 'user.grant_admin'
      : is_admin === false && target.is_admin ? 'user.revoke_admin'
      : active === false ? 'user.deactivate' : active === true ? 'user.reactivate' : 'user.update';
    db.recordAudit({
      actorId: req.user.id, action,
      targetType: 'user', targetId: id, requestId: req.id,
      detail: { role, active, department, is_admin, previous_role: target.role, previous_active: target.active },
    });

    // Deactivating a user also signs them out of every device straight away
    const sessionsRevoked = active === false ? await revokeKratosSessions(target.auth_provider_id) : undefined;

    res.json(sessionsRevoked === undefined ? updated : { ...updated, sessions_revoked: sessionsRevoked });
  } catch (err) {
    next(err);
  }
});

// =============================================================
// POST /api/users/:id/reset-password   (admin only)
// For a user who has forgotten their password. Sets a temporary password in Kratos
// (keeping the identity's traits as they are), makes the user choose a new one at their
// next sign-in, and signs them out everywhere. The temporary password is returned once,
// for the admin to pass on privately; it is never logged or stored by FDS.
// =============================================================

// 12 characters without look-alikes (0/O, 1/l/I), always with a digit and a symbol
function temporaryPassword() {
  const letters = 'abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ';
  const digits  = '23456789';
  const symbols = '@#%+=!';
  const pick = set => set[crypto.randomInt(set.length)];
  const chars = [pick(digits), pick(symbols), ...Array.from({ length: 10 }, () => pick(letters + digits))];
  for (let i = chars.length - 1; i > 0; i--) {
    const j = crypto.randomInt(i + 1);
    [chars[i], chars[j]] = [chars[j], chars[i]];
  }
  return chars.join('');
}

router.post('/:id/reset-password', requireAdmin, async (req, res, next) => {
  try {
    const id     = parseInt(req.params.id, 10);
    const target = await db.getUserById(id);
    if (!target) return res.status(404).json({ error: 'User not found' });
    if (id === req.user.id) return res.status(400).json({ error: 'Use Change password in your profile menu to change your own password' });
    // An account from the old sign-in (Keycloak) is linked to its Kratos identity by email first
    if (!target.auth_provider_id) {
      let identity;
      try {
        identity = await findIdentityByEmail(target.email);
      } catch (err) {
        log.error('Kratos identity lookup failed', { user_id: id, err });
        return res.status(502).json({ error: 'The sign-in service could not be reached' });
      }
      if (!identity) {
        return res.status(400).json({ error: `There is no sign-in account for ${target.email} yet, so there is no password to reset.` });
      }
      try {
        const linked = await db.linkUserToKratos(id, identity.id);
        if (!linked) return res.status(409).json({ error: 'This account changed while it was being linked. Try again.' });
      } catch (err) {
        if (err.code === '23505') return res.status(409).json({ error: `The sign-in account for ${target.email} already belongs to another FDS user.` });
        throw err;
      }
      db.recordAudit({ actorId: req.user.id, action: 'user.link_identity', targetType: 'user', targetId: id, requestId: req.id,
        detail: { from: target.auth_provider, via: 'password reset' } });
      target.auth_provider_id = identity.id;
    }

    const identityPath = `/admin/identities/${encodeURIComponent(target.auth_provider_id)}`;
    const current = await kratosAdminFetch(identityPath);
    if (!current.ok) {
      return res.status(current.status === 404 ? 404 : 502).json({ error: current.status === 404 ? 'Sign-in identity not found' : 'The sign-in service could not be reached' });
    }
    const identity = await current.json();

    const password = temporaryPassword();
    const update = await kratosAdminFetch(identityPath, {
      method: 'PUT',
      body: JSON.stringify({
        schema_id:       identity.schema_id,
        state:           identity.state,
        traits:          identity.traits,
        metadata_public: identity.metadata_public ?? null,
        metadata_admin:  identity.metadata_admin ?? null,
        credentials:     { password: { config: { password } } },
      }),
    });
    if (!update.ok) {
      const body = await update.json().catch(() => ({}));
      log.error('Kratos password reset rejected', { status: update.status, identity_id: target.auth_provider_id });
      return res.status(502).json({ error: body?.error?.reason ?? body?.error?.message ?? 'The sign-in service rejected the new password' });
    }

    await db.setPasswordChangeRequired(id);
    const sessionsRevoked = await revokeKratosSessions(target.auth_provider_id);
    db.recordAudit({ actorId: req.user.id, action: 'user.reset_password', targetType: 'user', targetId: id, requestId: req.id, detail: { sessions_revoked: sessionsRevoked } });

    res.json({ temporary_password: password, sessions_revoked: sessionsRevoked });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
