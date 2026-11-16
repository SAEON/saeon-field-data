import { useState, useEffect, useCallback } from 'react';
import { useOnReconnect } from '../hooks/useOnReconnect.js';
import { useAuth } from '../auth/AuthContext.jsx';
import ProfileButton from '../auth/ProfileSheet.jsx';
import BackButton from '../components/BackButton.jsx';
import { getUsers, createUser, updateUser, getDepartments, resetUserPassword } from '../services/api.js';

// Inputs and selects ignore Tailwind text-size classes (index.css resets them), so set it directly
const inputStyle = { fontSize: 13 };

// Opened from "Manage users" in the profile menu; the back arrow returns to the screen underneath
function AppBar({ title, onBack }) {
  return (
    <header className="bg-navy h-14 flex items-center px-4 sticky top-0 z-50 shrink-0">
      <BackButton onClick={onBack} />
      <div className="flex-1 text-center">
        <div className="text-white text-[17px] font-bold">{title}</div>
      </div>
      <ProfileButton />
    </header>
  );
}

function Fab({ label, onPress }) {
  return (
    <button
      onClick={onPress}
      className="fixed flex items-center gap-2 rounded-full bg-navy text-white text-[14px] font-medium shadow-lg border-none z-40"
      style={{ bottom: 72, right: 16, height: 48, paddingLeft: 20, paddingRight: 20, fontSize: 13 }}
    >
      <span style={{ fontSize: 22, lineHeight: 1, marginTop: -1 }}>+</span>
      {label}
    </button>
  );
}


const BADGE_STYLE = {
  fontSize: 10, fontWeight: 500, padding: '2px 7px', borderRadius: 4,
  background: 'var(--color-surface-dark)', color: 'var(--color-text-med)' };

function RoleBadge({ role }) {
  const LABELS = { technician: 'Technician', technician_lead: 'Lead', data_manager: 'Data Mgr' };
  return <span style={BADGE_STYLE}>{LABELS[role] || role}</span>;
}

function DeptBadge({ department }) {
  if (!department) return null;
  return <span style={BADGE_STYLE}>{department}</span>;
}

function InitialsAvatar({ initials, active }) {
  return (
    <div style={{
      width: 36, height: 36, borderRadius: '50%',
      background: active ? 'var(--color-navy)' : '#BDBDBD',
      color: 'white', fontSize: 13, fontWeight: 700,
      display: 'flex', alignItems: 'center', justifyContent: 'center',
      flexShrink: 0 }}>
      {initials ?? '??'}
    </div>
  );
}

function generatePassword() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789';
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, b => chars[b % chars.length]).join('');
}

// ── Add user sheet — create new user directly ────────────────────────────────
function AddUserSheet({ isLead, departments, onClose, onCreated }) {
  const [fullName,   setFullName]   = useState('');
  const [email,      setEmail]      = useState('');
  const [role,       setRole]       = useState('technician');
  const [department, setDepartment] = useState('');
  const [password,   setPassword]   = useState(() => generatePassword());
  const [copied,     setCopied]     = useState(false);
  const [error,      setError]      = useState(null);
  const [saving,     setSaving]     = useState(false);

  function handleCopy() {
    navigator.clipboard.writeText(password).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    });
  }

  function handleRegenerate() {
    setPassword(generatePassword());
    setCopied(false);
  }

  async function handleAdd(e) {
    e.preventDefault();
    if (!fullName || !email || !department || !password) return;
    setSaving(true);
    setError(null);
    try {
      const user = await createUser({
        email:      email.trim(),
        full_name:  fullName.trim(),
        role:       isLead ? 'technician' : role,
        department,
        password,
      });
      onCreated(user);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  const inputCls = 'w-full h-10 px-3 rounded-xl border border-border bg-white text-[13px] text-text-dark';
  const labelCls = 'text-[11px] font-medium text-text-light mb-1';

  const canSubmit = fullName && email && department && !saving;

  return (
    <div className="back-sheet-overlay">
      <div className="back-sheet" style={{ maxHeight: '90dvh', overflowY: 'auto' }}>
        <div className="text-[14px] font-bold text-text-dark mb-4">Add user</div>

        <form onSubmit={handleAdd}>
          <div className="mb-3">
            <div className={labelCls}>Full name</div>
            <input type="text" required className={inputCls} style={inputStyle} placeholder="Jane Smith"
              value={fullName} onChange={e => setFullName(e.target.value)} autoFocus />
          </div>

          <div className="mb-3">
            <div className={labelCls}>Email</div>
            <input type="email" required className={inputCls} style={inputStyle} placeholder="jane@saeon.ac.za"
              value={email} onChange={e => setEmail(e.target.value)} />
          </div>

          <div className="mb-3">
            <div className={labelCls}>Role</div>
            {isLead ? (
              <div className="px-3 py-2 rounded-xl bg-surface text-[12px] text-text-light">
                Role will be set to <strong>Technician</strong>. Only a Data Manager can assign elevated roles.
              </div>
            ) : (
              <select className={inputCls} style={inputStyle} value={role} onChange={e => setRole(e.target.value)}>
                <option value="technician">Technician</option>
                <option value="technician_lead">Technician Lead</option>
                <option value="data_manager">Data Manager</option>
              </select>
            )}
          </div>

          <div className="mb-3">
            <div className={labelCls}>Department</div>
            <select required className={inputCls} style={inputStyle} value={department} onChange={e => setDepartment(e.target.value)}>
              <option value="">Select department…</option>
              {departments.map(d => <option key={d} value={d}>{d}</option>)}
            </select>
          </div>

          <div className="mb-4">
            <div className={labelCls}>Temporary password</div>
            <div className="flex items-center gap-2">
              <div className="flex-1 h-10 px-3 rounded-xl border border-border bg-surface flex items-center text-[13px] font-mono text-text-dark tracking-wider select-all">
                {password}
              </div>
              <button type="button" onClick={handleCopy}
                className="h-10 px-3 rounded-xl border border-border bg-white text-[12px] font-medium text-text-med shrink-0"
                style={{ minWidth: 60, fontSize: 12 }}>
                {copied ? '✓ Copied' : 'Copy'}
              </button>
              <button type="button" onClick={handleRegenerate}
                className="h-10 px-3 rounded-xl border border-border bg-white text-[12px] font-medium text-text-med shrink-0"
                style={{ fontSize: 12 }}
                title="Generate a new password">
                ↻
              </button>
            </div>
          </div>

          {error && <div className="text-[12px] text-error mb-3">{error}</div>}

          <div className="flex gap-2.5">
            <button type="button" onClick={onClose} disabled={saving}
              className="flex-1 h-12 border-[1.5px] border-border rounded-xl bg-white text-text-med text-sm font-medium" style={{ fontSize: 13 }}>
              Cancel
            </button>
            <button type="submit" disabled={!canSubmit}
              className="flex-1 h-12 rounded-xl text-white text-sm font-medium border-none"
              style={{ fontSize: 13, background: canSubmit ? 'var(--color-navy)' : '#BDBDBD' }}>
              {saving ? 'Creating…' : 'Create user'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}

// ── Edit role sheet (data_manager only) ─────────────────────────────────────
// Forgotten password: an admin gives the user a temporary password, shown here once.
// The user is signed out everywhere and must choose a new password at their next sign-in.
function ResetPasswordSection({ user }) {
  const [step,  setStep]  = useState('idle');   // idle | confirm | working | done
  const [temp,  setTemp]  = useState(null);
  const [error, setError] = useState(null);

  async function handleReset() {
    setStep('working');
    setError(null);
    try {
      const r = await resetUserPassword(user.id);
      setTemp(r.temporary_password);
      setStep('done');
    } catch (err) {
      setError(err.message);
      setStep('confirm');
    }
  }

  const box = { border: '1px solid var(--color-border)', borderRadius: 12, padding: 12, marginTop: 16, background: 'var(--color-surface)' };

  if (step === 'done') {
    return (
      <div style={box}>
        <div className="text-[12px] font-medium text-text-dark mb-1">Temporary password</div>
        <div className="text-[18px] font-bold text-text-dark tracking-wide select-all"
          style={{ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, monospace', letterSpacing: '0.06em' }}>
          {temp}
        </div>
        <div className="text-[11px] text-text-light mt-1.5 leading-relaxed">
          Shown once only. They will choose a new password when they sign in.
        </div>
      </div>
    );
  }

  return (
    <div style={box}>
      <div className="text-[12px] font-medium text-text-dark">Forgotten password</div>
      <div className="text-[11px] text-text-light mt-0.5 leading-relaxed">
        {step === 'idle'
          ? 'Set a temporary password.'
          : 'Replace their current password?'}
      </div>
      {error && <div className="text-[12px] text-error mt-2">{error}</div>}
      {step === 'idle' ? (
        <button onClick={() => setStep('confirm')}
          className="mt-2 h-9 px-3 rounded-lg border-[1.5px] border-border bg-white text-text-dark font-medium" style={{ fontSize: 13 }}>
          Reset password
        </button>
      ) : (
        <div className="flex gap-2 mt-2">
          <button onClick={() => { setStep('idle'); setError(null); }} disabled={step === 'working'}
            className="h-9 px-3 rounded-lg border-[1.5px] border-border bg-white text-text-med font-medium" style={{ fontSize: 13 }}>
            Cancel
          </button>
          <button onClick={handleReset} disabled={step === 'working'}
            className="h-9 px-3 rounded-lg border-none bg-navy text-white font-medium" style={{ fontSize: 13 }}>
            {step === 'working' ? 'Resetting…' : 'Yes, reset password'}
          </button>
        </div>
      )}
    </div>
  );
}

function EditRoleSheet({ user, departments, onClose, onUpdated, isSelf }) {
  const [role,       setRole]       = useState(user.role);
  const [department, setDepartment] = useState(user.department ?? '');
  const [isAdmin,    setIsAdmin]    = useState(!!user.is_admin);
  const [saving,     setSaving]     = useState(false);
  const [error,      setError]      = useState(null);

  async function handleSave() {
    const adminChanged = role === 'data_manager' && isAdmin !== !!user.is_admin;
    const unchanged = role === user.role && department === (user.department ?? '') && !adminChanged;
    if (unchanged) { onClose(); return; }
    setSaving(true);
    setError(null);
    try {
      const updated = await updateUser(user.id, {
        role,
        department: department || null,
        ...(adminChanged ? { is_admin: isAdmin } : {}),
      });
      onUpdated(updated);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  const inputCls = 'w-full h-10 px-3 rounded-xl border border-border bg-white text-[13px] text-text-dark';
  const labelCls = 'text-[11px] font-medium text-text-light mb-1';

  return (
    <div className="back-sheet-overlay">
      <div className="back-sheet">
        <div className="text-[14px] font-bold text-text-dark mb-1">Edit user</div>
        <div className="text-[12px] text-text-light mb-4">{user.full_name ?? user.email}</div>

        <div className={labelCls}>Role</div>
        <select className={inputCls + ' mb-3'} style={inputStyle} value={role} onChange={e => setRole(e.target.value)}>
          <option value="technician">Technician</option>
          <option value="technician_lead">Technician Lead</option>
          <option value="data_manager">Data Manager</option>
        </select>

        {role === 'data_manager' && (
          <label className="flex items-start gap-2 mb-3 text-[13px] text-text-dark">
            <input type="checkbox" className="mt-0.5" checked={isAdmin} onChange={e => setIsAdmin(e.target.checked)} />
            <span>
              <span className="font-medium">Admin access</span>
              <span className="block text-[11px] text-text-light">Can manage users and open Analytics.</span>
            </span>
          </label>
        )}

        <div className={labelCls}>Department</div>
        <select className={inputCls} style={inputStyle} value={department} onChange={e => setDepartment(e.target.value)}>
          <option value="">None</option>
          {departments.map(d => <option key={d} value={d}>{d}</option>)}
        </select>

        {/* Your own password is changed from the profile menu */}
        {!isSelf && <ResetPasswordSection user={user} />}

        {error && <div className="text-[12px] text-error mt-3">{error}</div>}

        <div className="flex gap-2.5 mt-5">
          <button onClick={onClose} disabled={saving}
            className="flex-1 h-12 border-[1.5px] border-border rounded-xl bg-white text-text-med text-sm font-medium" style={{ fontSize: 13 }}>
            Cancel
          </button>
          <button onClick={handleSave} disabled={saving}
            className="flex-1 h-12 rounded-xl bg-navy text-white text-sm font-medium border-none" style={{ fontSize: 13 }}>
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </div>
    </div>
  );
}

export default function UserManagement({ onBack }) {
  const { id: currentUserId, hasRole } = useAuth() ?? {};
  const isManager = hasRole?.('data_manager') ?? false;
  const isLead    = (hasRole?.('technician_lead') ?? false) && !isManager;

  const [users,       setUsers]       = useState([]);
  const [departments, setDepartments] = useState([]);
  const [loading,     setLoading]     = useState(true);
  const [error,       setError]       = useState(null);
  const [toggling,    setToggling]    = useState(null);
  const [showAdd,     setShowAdd]     = useState(false);
  const [editTarget,  setEditTarget]  = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const [u, d] = await Promise.all([getUsers(), getDepartments()]);
      setUsers(u);
      setDepartments(d);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useOnReconnect(load);

  async function handleToggleActive(user) {
    if (isLead && user.role !== 'technician') return;
    setToggling(user.id);
    try {
      const updated = await updateUser(user.id, { active: !user.active });
      setUsers(prev => prev.map(u => u.id === updated.id ? updated : u));
    } catch (err) {
      console.error('Toggle failed:', err.message);
    } finally {
      setToggling(null);
    }
  }

  function handleCreated(user) {
    setUsers(prev => [...prev, user]);
  }

  function handleUpdated(updated) {
    setUsers(prev => prev.map(u => u.id === updated.id ? updated : u));
  }

  const active   = users.filter(u => u.active);
  const inactive = users.filter(u => !u.active);

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <AppBar title="Users" onBack={onBack} />

      <main className="flex-1 overflow-y-auto w-full max-w-[var(--max-width)] mx-auto pb-24">
        {loading && (
          <div className="flex items-center justify-center h-40 text-text-light text-sm">Loading…</div>
        )}

        {!loading && error && (
          <div className="mx-4 mt-4 p-4 bg-warning-light rounded-xl text-[13px] text-warning">{error}</div>
        )}

        {!loading && !error && (
          <div className="flex flex-col gap-1 p-4">
            {active.length > 0 && (
              <>
                <div className="text-[11px] font-medium text-text-light px-1 mb-1 mt-1">
                  Active · {active.length}
                </div>
                {active.map(user => (
                  <UserRow
                    key={user.id}
                    user={user}
                    isManager={isManager}
                    isLead={isLead}
                    toggling={toggling === user.id}
                    onToggle={() => handleToggleActive(user)}
                    isSelf={user.id === currentUserId}
                    onEditRole={() => setEditTarget(user)}
                  />
                ))}
              </>
            )}

            {inactive.length > 0 && (
              <>
                <div className="text-[11px] font-medium text-text-light px-1 mb-1 mt-4">
                  Inactive · {inactive.length}
                </div>
                {inactive.map(user => (
                  <UserRow
                    key={user.id}
                    user={user}
                    isManager={isManager}
                    isLead={isLead}
                    toggling={toggling === user.id}
                    onToggle={() => handleToggleActive(user)}
                    isSelf={user.id === currentUserId}
                    onEditRole={() => setEditTarget(user)}
                  />
                ))}
              </>
            )}

            {users.length === 0 && (
              <div className="text-center text-text-light text-[13px] mt-10">
                No users in FDS yet. Use the button below to add one.
              </div>
            )}
          </div>
        )}
      </main>

      <Fab label="Add user" onPress={() => setShowAdd(true)} />

      {showAdd && (
        <AddUserSheet
          isLead={isLead}
          departments={departments}
          onClose={() => setShowAdd(false)}
          onCreated={handleCreated}
        />
      )}

      {editTarget && (
        <EditRoleSheet
          user={editTarget}
          departments={departments}
          onClose={() => setEditTarget(null)}
          onUpdated={handleUpdated}
          isSelf={editTarget.id === currentUserId}
        />
      )}
    </div>
  );
}

function UserRow({ user, isManager, isLead, isSelf, toggling, onToggle, onEditRole }) {
  const canToggle = (isManager || (isLead && user.role === 'technician')) && !isSelf;

  return (
    <div
      className="bg-white rounded-2xl px-4 py-3 flex items-center gap-3"
      style={{
        border: '1px solid var(--color-border)',
        boxShadow: '0 1px 3px rgba(0,0,0,0.04)',
        opacity: user.active ? 1 : 0.6,
      }}
    >
      <InitialsAvatar initials={user.initials} active={user.active} />

      <div className="flex-1 min-w-0">
        <div className="text-[13px] font-bold text-text-dark truncate">{user.full_name ?? user.email}</div>
        <div className="text-[11px] text-text-light truncate">{user.email}</div>
      </div>

      <div className="flex items-center gap-2 shrink-0">
        <DeptBadge department={user.department} />
        <RoleBadge role={user.role} />
        {user.is_admin && <span style={BADGE_STYLE}>Admin</span>}
        {/* Old sign-in (Keycloak) account not yet tied to a Kratos identity: links on their next
            sign-in, or when an admin resets their password */}
        {user.linked === false && (
          <span style={BADGE_STYLE} title="Not linked to a sign-in account yet. It links on their next sign-in, or when you reset their password.">
            Not linked
          </span>
        )}

        {isManager && !isSelf && (
          <button
            onClick={onEditRole}
            className="h-7 px-2 rounded-lg text-[11px] font-medium border-none"
            style={{ fontSize: 11, background: '#EAF0FB', color: 'var(--color-navy)' }}
          >
            Edit
          </button>
        )}

        {canToggle && (
          <div className="flex flex-col items-center gap-0.5">
            <button
              onClick={onToggle}
              disabled={toggling}
              className="relative w-10 h-5 rounded-full transition-colors duration-200 border-none shrink-0"
              style={{ background: user.active ? 'var(--color-navy)' : '#BDBDBD' }}
              aria-label={user.active ? 'Deactivate' : 'Activate'}
              aria-pressed={user.active}
            >
              <span
                className="absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform duration-200"
                style={{ transform: user.active ? 'translateX(20px)' : 'translateX(0)' }}
              />
            </button>
            <span style={{ fontSize: 9, color: user.active ? 'var(--color-navy)' : '#9E9E9E', fontWeight: 500 }}>
              {user.active ? 'Active' : 'Inactive'}
            </span>
          </div>
        )}
      </div>
    </div>
  );
}
