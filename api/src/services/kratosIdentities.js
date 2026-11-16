'use strict';
// Read-only lookups in the Kratos Admin API, used to link FDS accounts to their sign-in identity.
// Identities are created by Kratos; FDS only reads them here.

async function adminFetch(path) {
  return fetch(`${process.env.KRATOS_ADMIN_URL}${path}`, { signal: AbortSignal.timeout(8000) });
}

// The Kratos identity whose email trait matches (case-insensitive), or null. Uses the
// credentials_identifier filter; the email check also guards against a Kratos version that ignores it.
async function findIdentityByEmail(email) {
  const want = String(email || '').trim().toLowerCase();
  if (!want) return null;
  const res = await adminFetch(`/admin/identities?credentials_identifier=${encodeURIComponent(want)}`);
  if (!res.ok) throw new Error(`Kratos lookup failed (HTTP ${res.status})`);
  const list = await res.json();
  const matches = (Array.isArray(list) ? list : []).filter(i => String(i.traits?.email || '').trim().toLowerCase() === want);
  if (matches.length > 1) throw new Error(`More than one sign-in identity has the email ${email}`);
  return matches[0] || null;
}

module.exports = { findIdentityByEmail };
