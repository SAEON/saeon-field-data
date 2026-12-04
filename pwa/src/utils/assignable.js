// People who can be assigned to a station or a visit: every active account that does field work.
// Data managers are included because many of them visit stations themselves.
const FIELD_ROLES = new Set(['technician', 'technician_lead', 'data_manager']);

export function assignableUsers(users) {
  return (users || []).filter(u => u.active && FIELD_ROLES.has(u.role));
}

// Search by name or the part of the email before the @ (the domain is the same for everyone).
export function matchesPerson(u, query) {
  const q = (query ?? '').trim().toLowerCase();
  if (!q) return true;
  const local = (u.email ?? '').toLowerCase().split('@')[0];
  return (u.full_name ?? '').toLowerCase().includes(q) || local.includes(q);
}
