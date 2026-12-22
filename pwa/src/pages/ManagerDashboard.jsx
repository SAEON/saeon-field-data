import React, { useState, useEffect, useCallback } from 'react';
import { useOnReconnect } from '../hooks/useOnReconnect.js';
import { useOutboxStatus } from '../hooks/useSyncEngine.js';
import { useHasDraft } from '../hooks/useDraftVisit.js';
import { useAuth } from '../auth/AuthContext.jsx';
import SyncQueue from './SyncQueue.jsx';
import ProfileButton from '../auth/ProfileSheet.jsx';
import ReplaceFileButton from '../components/ReplaceFileButton.jsx';
import { groupErrors } from '../utils/errorItems.js';
import { waitForFile } from '../utils/waitForFile.js';
import { calculationName } from '../utils/calculation.js';
import { confirmFileStation, getFilesWithErrors, deleteFile, reparseFile, recalculateStation, getPendingColumnMappings, resolveColumnMapping, ignoreColumnMapping, getIgnoredColumnMappings, restoreColumnMapping, getAllPhenomena, getActiveMappings, updateColumnMappingNodes, createPhenomenon, updatePhenomenon, reassignColumnMapping, ignoreActiveColumnMapping } from '../services/api.js';
import DataTab from './DataTab.jsx';
import StationRegistry   from './StationRegistry.jsx';
import HistoryTab        from './HistoryTab.jsx';
import AnalyticsTab      from './AnalyticsTab.jsx';
import { FieldApp, HomeNavButton } from '../App.jsx';
import { useStream } from '../stream/StreamContext.jsx';
import { useErrorCount } from '../hooks/useErrorCount.js';
import HeaderTitle from '../components/HeaderTitle.jsx';

// ── Shared helpers ────────────────────────────────────────────────────────────

function AppBar({ title, subtitle, streamScoped = true }) {
  return (
    <header className="bg-navy h-14 flex items-center px-4 sticky top-0 z-50 shrink-0">
      <div className="w-10" />
      <HeaderTitle title={title} subtitle={subtitle} streamScoped={streamScoped} />
      <ProfileButton />
    </header>
  );
}

function formatDateTime(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-ZA', {
    day: 'numeric', month: 'short', year: 'numeric',
    hour: '2-digit', minute: '2-digit',
  });
}

// ── Errors tab ────────────────────────────────────────────────────────────────

function ConfirmDeleteSheet({ file, onClose, onDeleted }) {
  const [deleting, setDeleting] = useState(false);
  const [error,    setError]    = useState(null);

  async function handleDelete() {
    setDeleting(true);
    setError(null);
    try {
      await deleteFile(file.id);
      onDeleted(file.id);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setDeleting(false);
    }
  }

  return (
    <div className="back-sheet-overlay">
      <div className="back-sheet">
        <div className="text-[14px] font-bold text-text-dark mb-1">Delete file?</div>
        <div className="text-[12px] text-text-light mb-1 leading-relaxed">
          <strong>{file.original_name}</strong>
        </div>
        <div className="text-[11px] text-text-light mb-4">
          Station: {file.station_name} · Uploaded by {file.uploaded_by_name || file.technician_name}
        </div>
        <div className="px-3 py-2 rounded-xl mb-4"
          style={{ background: '#FFF3E0', border: '1px solid #FFE0B2' }}>
          <div className="text-[11px] font-medium text-warning mb-0.5">Parse error</div>
          <div className="text-[11px] text-text-med font-mono leading-relaxed break-words">
            {file.parse_error ?? 'Unknown error'}
          </div>
        </div>
        {error && <div className="text-[12px] text-error mb-3">{error}</div>}
        <div className="flex gap-2.5">
          <button onClick={onClose} disabled={deleting}
            className="flex-1 h-12 border-[1.5px] border-border rounded-xl bg-white text-text-med text-sm font-medium"
            style={{ fontSize: 13 }}>
            Cancel
          </button>
          <button onClick={handleDelete} disabled={deleting}
            className="flex-1 h-12 rounded-xl text-white text-sm font-medium border-none"
            style={{ fontSize: 13, background: 'var(--color-error)' }}>
            {deleting ? 'Deleting…' : 'Delete file'}
          </button>
        </div>
      </div>
    </div>
  );
}

// Errors on a file are resolved only by the person who uploaded it or a data manager with the admin flag (same rule as the API).
export function ErrorsTab() {
  const { family } = useStream();
  const me = useAuth();
  const isAdminDM  = !!me?.isAdmin && me?.role === 'data_manager';
  const canResolve = f => isAdminDM || (me?.id != null && f.technician_id === me.id);
  const canRerun   = s => isAdminDM || (me?.id != null && s.technician_ids.has(me.id));
  const [allFiles,    setFiles]       = useState([]);
  const files = family ? allFiles.filter(f => !f.data_family || f.data_family === family) : allFiles;
  const items = groupErrors(files);
  const [rerun,        setRerun]        = useState({});   // stationId -> 'running' | error message
  const [loading,     setLoading]     = useState(true);
  const [error,       setError]       = useState(null);
  const [deleteTarget, setDeleteTarget] = useState(null);
  const [reparse,      setReparse]      = useState({});   // fileId -> 'running' | 'failed' | error message
  const [replaced,     setReplaced]     = useState(null); // { name, outcome: 'reading' | 'ok' | 'failed' | 'timeout' } of the last replacement

  const load = useCallback(async (quiet = false) => {
    if (!quiet) setLoading(true);
    setError(null);
    try {
      setFiles(await getFilesWithErrors());
    } catch (err) {
      setError(err.message);
    } finally {
      if (!quiet) setLoading(false);
    }
  }, []);

  // Read the stored file again with the current parser. A file that now reads correctly drops off the list.
  async function handleReparse(file) {
    setReparse(prev => ({ ...prev, [file.id]: 'running' }));
    try {
      await reparseFile(file.id);
      await new Promise(r => setTimeout(r, 4000));   // parsing runs in the background on the server
      await load(true);
      setReparse(prev => ({ ...prev, [file.id]: 'failed' }));
    } catch (err) {
      setReparse(prev => ({ ...prev, [file.id]: err.message || 'Reparse failed' }));
    }
  }

  // A file held because its values differ from FDS data: Yes, it belongs to this station (it is then read)
  async function handleConfirmStation(file) {
    setReparse(prev => ({ ...prev, [file.id]: 'running' }));
    try {
      await confirmFileStation(file.id);
      await new Promise(r => setTimeout(r, 4000));   // parsing runs in the background on the server
      await load(true);
      setReparse(prev => { const n = { ...prev }; delete n[file.id]; return n; });
    } catch (err) {
      setReparse(prev => ({ ...prev, [file.id]: err.message || 'Could not confirm' }));
    }
  }

  // Rerun the station's calculation (after fixing the cause). On success the station drops off the list.
  async function handleRerun(item) {
    setRerun(prev => ({ ...prev, [item.station_id]: 'running' }));
    try {
      await recalculateStation(item.station_id);
      setRerun(prev => { const n = { ...prev }; delete n[item.station_id]; return n; });
    } catch (err) {
      setRerun(prev => ({ ...prev, [item.station_id]: err.message || 'Rerun failed' }));
    }
    await load(true);
  }

  useEffect(() => { load(); }, [load]);
  useOnReconnect(load);

  function handleDeleted(fileId) {
    setFiles(prev => prev.filter(f => f.id !== fileId));
  }

  // The new file is read in the background: drop the old one now, wait for the server's result, then reload
  // so a new file that also fails shows up in the list straight away.
  async function handleReplaced(oldFile, created) {
    setFiles(prev => prev.filter(f => f.id !== oldFile.id));
    setReplaced({ id: created.id, name: created.original_name, outcome: 'reading' });
    const { outcome } = await waitForFile({ visitId: created.visit_id, fileId: created.id, family: oldFile.data_family });
    setReplaced(prev => prev?.id === created.id ? { ...prev, outcome: outcome === 'gone' ? 'ok' : outcome } : prev);
    await load(true);
  }

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <AppBar
        title="Errors"
        subtitle={items.length ? `${items.length} error${items.length !== 1 ? 's' : ''} to resolve` : undefined}
      />

      <main className="flex-1 overflow-y-auto w-full max-w-[var(--max-width)] mx-auto">
        {loading && (
          <div className="flex items-center justify-center h-40 text-text-light text-sm">Loading…</div>
        )}
        {!loading && error && (
          <div className="mx-4 mt-4 p-4 bg-warning-light rounded-xl text-[13px] text-warning">{error}</div>
        )}
        {!loading && replaced && (
          <div className="mx-4 mt-4 text-[12px] text-text-dark" role="status">
            File replaced: {replaced.name}
            {replaced.outcome === 'reading' && <span className="text-text-light"> · Reading the file…</span>}
            {replaced.outcome === 'failed'  && <span> · It also has errors, shown below.</span>}
            {replaced.outcome === 'timeout' && <span className="text-text-light"> · Still being read. Check back shortly.</span>}
          </div>
        )}
        {!loading && !error && items.length === 0 && (
          <div className="flex flex-col items-center justify-center h-60 gap-3 text-center px-8">
            <div className="text-[13px] font-medium text-text-dark">No errors</div>
            <div className="text-[12px] text-text-light">All uploaded files have been parsed and processed successfully.</div>
          </div>
        )}
        {!loading && !error && items.length > 0 && (
          <div className="flex flex-col gap-2 p-4">
            {items.map(item => {
              if (item.kind === 'station') {
                const state = rerun[item.station_id];
                const errorMsg = item.error ?? 'Unknown error';
                return (
              <div key={item.key} className="bg-white rounded-2xl px-4 py-3"
                style={{ border: '1px solid #FFCDD2', boxShadow: '0 1px 3px rgba(0,0,0,0.04)' }}>
                <div className="flex items-start justify-between gap-2 mb-1">
                  <div className="min-w-0">
                    <div className="text-[13px] font-bold text-text-dark truncate mb-0.5">{item.station_name}</div>
                    <div className="text-[11px] text-text-light">
                      {calculationName(item.data_family)} failed · {item.files.length} file{item.files.length !== 1 ? 's' : ''} read correctly
                    </div>
                  </div>
                  {canRerun(item) && (
                  <button
                    onClick={() => handleRerun(item)}
                    disabled={state === 'running'}
                    title="Run the station's calculation again"
                    className="font-medium shrink-0"
                    style={{ fontSize: 12, height: 32, padding: '0 12px', borderRadius: 8, lineHeight: 1,
                             background: 'white', color: 'var(--color-text-dark)', border: '1px solid var(--color-border)',
                             opacity: state === 'running' ? 0.6 : 1 }}
                  >
                    {state === 'running' ? 'Rerunning…' : '↺ Rerun'}
                  </button>
                  )}
                </div>
                <div className="text-[11px] text-text-light leading-relaxed">
                  {errorMsg.slice(0, 120)}
                  {errorMsg.length > 120 && '…'}
                </div>
                {state && state !== 'running' && (
                  <div className="text-[11px] text-text-dark mt-1">Rerun: still failing. {state !== errorMsg && state}</div>
                )}
              </div>
                );
              }
              const file = item.file;
              const errorMsg = file.parse_error ?? 'Unknown error';
              return (
              <div key={item.key} className="bg-white rounded-2xl px-4 py-3"
                style={{ border: '1px solid #FFCDD2', boxShadow: '0 1px 3px rgba(0,0,0,0.04)' }}>
                <div className="flex items-start justify-between gap-2 mb-1">
                  <div className="min-w-0">
                    <div className="flex items-center gap-1.5 mb-0.5">
                      <div className="text-[13px] font-bold text-text-dark truncate">{file.original_name}</div>
                      <span className="text-[10px] font-medium px-1.5 py-0.5 rounded shrink-0"
                        style={{ background: '#FFEBEE', color: '#C62828' }}>
                        Parse
                      </span>
                    </div>
                    <div className="text-[11px] text-text-light">
                      {file.station_name} · Uploaded by {file.uploaded_by_name || file.technician_name}
                    </div>
                    <div className="text-[11px] text-text-light">{formatDateTime(file.uploaded_at)}</div>
                  </div>
                  {canResolve(file) && (
                  <div className="flex items-center gap-1.5 shrink-0">
                  <ReplaceFileButton
                    file={file}
                    family={file.data_family}
                    onReplaced={created => handleReplaced(file, created)}
                    className="font-medium shrink-0"
                    style={{ fontSize: 12, height: 32, padding: '0 12px', borderRadius: 8, lineHeight: 1,
                             background: 'white', color: 'var(--color-text-dark)', border: '1px solid var(--color-border)' }}
                  />
                  {file.identity_status === 'needs_confirm' ? (
                  <button
                    onClick={() => handleConfirmStation(file)}
                    disabled={reparse[file.id] === 'running'}
                    title="The file belongs to this station: read it"
                    className="font-medium shrink-0"
                    style={{ fontSize: 12, height: 32, padding: '0 12px', borderRadius: 8, lineHeight: 1,
                             background: 'white', color: 'var(--color-text-dark)', border: '1px solid var(--color-border)',
                             opacity: reparse[file.id] === 'running' ? 0.6 : 1 }}
                  >
                    {reparse[file.id] === 'running' ? 'Reading…' : 'Yes, right station'}
                  </button>
                  ) : (
                  <button
                    onClick={() => handleReparse(file)}
                    disabled={reparse[file.id] === 'running'}
                    title="Read the stored file again with the current parser"
                    className="font-medium shrink-0"
                    style={{ fontSize: 12, height: 32, padding: '0 12px', borderRadius: 8, lineHeight: 1,
                             background: 'white', color: 'var(--color-text-dark)', border: '1px solid var(--color-border)',
                             opacity: reparse[file.id] === 'running' ? 0.6 : 1 }}
                  >
                    {reparse[file.id] === 'running' ? 'Reparsing…' : '↺ Reparse'}
                  </button>
                  )}
                  <button
                    onClick={() => setDeleteTarget(file)}
                    className="font-medium shrink-0"
                    style={{ fontSize: 12, height: 32, padding: '0 12px', borderRadius: 8, lineHeight: 1,
                             background: '#FFEBEE', color: '#C62828', border: 'none' }}
                  >
                    Delete
                  </button>
                  </div>
                  )}
                </div>
                <div className="text-[11px] text-text-light leading-relaxed">
                  {errorMsg.slice(0, 120)}
                  {errorMsg.length > 120 && '…'}
                </div>
                {reparse[file.id] && reparse[file.id] !== 'running' && (
                  <div className="text-[11px] text-text-light mt-1.5">
                    {reparse[file.id] === 'failed' ? 'Reparsed: still failing with the message above.' : reparse[file.id]}
                  </div>
                )}
              </div>
              );
            })}
          </div>
        )}
      </main>

      {deleteTarget && (
        <ConfirmDeleteSheet
          file={deleteTarget}
          onClose={() => setDeleteTarget(null)}
          onDeleted={handleDeleted}
        />
      )}
    </div>
  );
}

// ── Pheno Standard panel ──────────────────────────────────────────────────────

const NODES = ['arid', 'efteon', 'fynbos', 'gfw', 'ndlovu'];
const NODE_LABELS = { arid: 'Arid', efteon: 'EFTEON', fynbos: 'Fynbos', gfw: 'GFW', ndlovu: 'Ndlovu' };
// "temp_air_avg — Temperature, air (°C, avg)": unit and measure help pick the right phenomenon
function phenLabel(p) {
  const um = [p.unit, p.measure].filter(Boolean).join(', ');
  return `${p.name}${p.phen_type ? ` — ${p.phen_type}` : ''}${um ? ` (${um})` : ''}`;
}

const PANEL_TABS = [
  { id: 'pending',   label: 'Pending'        },
  { id: 'phenomena', label: 'Phenomena'      },
  { id: 'active',    label: 'Active Mappings' },
];

function NodeToggle({ label, active, onChange }) {
  return (
    <button
      onClick={() => onChange(!active)}
      style={{
        fontSize: 10, fontWeight: 600, padding: '2px 7px', borderRadius: 10,
        border: `1.5px solid ${active ? 'var(--color-navy)' : 'var(--color-border)'}`,
        background: active ? 'var(--color-navy)' : 'transparent',
        color: active ? 'white' : 'var(--color-text-light)',
        cursor: 'pointer', whiteSpace: 'nowrap',
      }}
    >{label}</button>
  );
}

const AM_PAGE_SIZES = [25, 50, 100];

function NodeCheck({ active, onChange, readOnly = false }) {
  return (
    <button
      onClick={readOnly ? undefined : () => onChange(!active)}
      disabled={readOnly}
      title={readOnly ? undefined : active ? 'Remove node' : 'Assign node'}
      style={{
        width: 18, height: 18, borderRadius: 4, cursor: readOnly ? 'default' : 'pointer',
        border: `1.5px solid ${active ? 'var(--color-navy)' : 'var(--color-border)'}`,
        background: active ? 'var(--color-navy)' : 'transparent',
        display: 'flex', alignItems: 'center', justifyContent: 'center', flexShrink: 0,
      }}
    >
      {active && <span style={{ color: 'white', fontSize: 10, lineHeight: 1 }}>✓</span>}
    </button>
  );
}

const FAMILY_LABELS = { met: 'Meteorological', groundwater: 'Groundwater', rainfall: 'Rainfall' };
function familyLabel(f) { return FAMILY_LABELS[f] || f || '—'; }

function downloadCSV(rows) {
  const headers = ['raw_name', 'phenomenon_name', 'data_family', 'uz_units', 'uz_measure', 'nodes', 'mapped_date'];
  const lines = [
    headers.join(','),
    ...rows.map(r => {
      const activeNodes = NODES.filter(n => r[`node_${n}`]).map(n => NODE_LABELS[n]).join(', ');
      return [
        r.raw_name, r.phenomenon_name, familyLabel(r.data_family),
        r.uz_units || '', r.uz_measure || '',
        activeNodes,
        r.resolved_at ? new Date(r.resolved_at).toLocaleDateString('en-ZA') : '',
      ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(',');
    }),
  ];
  const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `pheno_standard_synonyms_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(a.href);
}

// canEdit: data managers change nodes, reassign and ignore; others see the table read-only
function ActiveMappingsTable({ rows, onNodeChange, onNodeSave, getNodeState, nodeEdits, saving, phenomena, onReassign, onIgnore, canEdit = true }) {
  const [search,   setSearch]   = useState('');
  const [family,   setFamily]   = useState('all');
  const [nodeFilter, setNodeFilter] = useState('all');
  const [page,     setPage]     = useState(1);
  const [pageSize, setPageSize] = useState(25);

  const [reassigningId,   setReassigningId]   = useState(null);
  const [reassignQuery,   setReassignQuery]    = useState('');
  const [reassignSelId,   setReassignSelId]    = useState(null);
  const [reassignSaving,  setReassignSaving]   = useState(false);
  const [reassignError,   setReassignError]    = useState(null);
  const [ignoringId,      setIgnoringId]       = useState(null);

  async function handleReassign(row) {
    if (!reassignSelId || reassignSelId === row.phenomenon_id) return;
    setReassignSaving(true);
    setReassignError(null);
    try {
      const updated = await reassignColumnMapping(row.id, reassignSelId);
      const selPhen = phenomena?.find(p => p.id === reassignSelId);
      onReassign?.({
        ...updated,
        phenomenon_id:   reassignSelId,
        phenomenon_name: selPhen?.name ?? updated.phenomenon_name,
      });
      setReassigningId(null);
      setReassignQuery('');
      setReassignSelId(null);
    } catch {
      setReassignError('Failed to reassign — please try again.');
    } finally {
      setReassignSaving(false);
    }
  }

  async function handleIgnore(row) {
    setReassignSaving(true);
    setReassignError(null);
    try {
      await ignoreActiveColumnMapping(row.id);
      onIgnore?.(row.id);
      setIgnoringId(null);
    } catch (err) {
      setReassignError(err?.message || 'Could not ignore — please try again.');
    } finally {
      setReassignSaving(false);
    }
  }

  function openReassign(row) {
    setIgnoringId(null);
    setReassigningId(row.id);
    setReassignQuery('');
    setReassignSelId(null);
    setReassignError(null);
  }

  function openIgnore(row) {
    setReassigningId(null);
    setReassignError(null);
    setIgnoringId(row.id);
  }

  const families = ['all', ...Array.from(new Set(rows.map(r => r.data_family).filter(Boolean))).sort()];

  const filtered = rows.filter(r => {
    if (family !== 'all' && r.data_family !== family) return false;
    if (nodeFilter !== 'all' && !r[`node_${nodeFilter}`]) return false;
    if (search) {
      const q = search.toLowerCase();
      return r.raw_name.toLowerCase().includes(q) || r.phenomenon_name.toLowerCase().includes(q);
    }
    return true;
  });

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const pageRows  = filtered.slice((page - 1) * pageSize, page * pageSize);

  function handleFilterChange(fn) {
    fn();
    setPage(1);
  }

  const thStyle = {
    padding: '6px 8px', textAlign: 'left', fontSize: 10, fontWeight: 500,
    color: 'var(--color-text-light)',
    borderBottom: '1.5px solid var(--color-border)', whiteSpace: 'nowrap', background: 'var(--color-surface)' };
  const tdStyle = { padding: '6px 8px', fontSize: 12, borderBottom: '1px solid var(--color-border)', verticalAlign: 'middle' };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>

      {/* Info banner */}
      <div style={{
        background: '#EBF2FB', border: '1px solid #C5D9F1', borderRadius: 8,
        padding: '8px 12px', fontSize: 12, color: '#1A3A5C', lineHeight: 1.5,
      }}>
        These column names are recognised automatically in all future uploads.
        {rows.length > 0 && <span style={{ marginLeft: 6, fontWeight: 500 }}>{rows.length} synonym{rows.length !== 1 ? 's' : ''} active.</span>}
        <span style={{ display: 'block', marginTop: 2, fontSize: 11, color: '#4A7AB5' }}>
          Use the node checkboxes to mark which SAEON research nodes use each synonym.
        </span>
      </div>

      {/* Toolbar */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <input
          type="text" placeholder="Search synonyms…" value={search}
          onChange={e => handleFilterChange(() => setSearch(e.target.value))}
          style={{
            fontSize: 12, padding: '5px 10px', borderRadius: 8, flex: '0 1 220px',
            border: '1.5px solid var(--color-border)', background: 'var(--color-surface)',
            color: 'var(--color-text-dark)',
          }}
        />
        <select value={family} onChange={e => handleFilterChange(() => setFamily(e.target.value))}
          style={{ fontSize: 12, padding: '5px 8px', borderRadius: 8, border: '1.5px solid var(--color-border)', background: 'var(--color-surface)', color: 'var(--color-text-dark)' }}>
          <option value="all">All families</option>
          {families.filter(f => f !== 'all').map(f => <option key={f} value={f}>{familyLabel(f)}</option>)}
        </select>
        <select value={nodeFilter} onChange={e => handleFilterChange(() => setNodeFilter(e.target.value))}
          style={{ fontSize: 12, padding: '5px 8px', borderRadius: 8, border: '1.5px solid var(--color-border)', background: 'var(--color-surface)', color: 'var(--color-text-dark)' }}>
          <option value="all">All nodes</option>
          {NODES.map(n => <option key={n} value={n}>{NODE_LABELS[n]}</option>)}
        </select>
        <button
          onClick={() => downloadCSV(filtered)}
          style={{
            fontSize: 11, fontWeight: 500, padding: '5px 12px', borderRadius: 8,
            border: '1.5px solid var(--color-border)', background: 'var(--color-surface)',
            color: 'var(--color-text-med)', cursor: 'pointer', whiteSpace: 'nowrap' }}
        >↓ Export CSV</button>
      </div>

      {rows.length === 0 && (
        <div style={{ textAlign: 'center', paddingTop: 40, fontSize: 13, color: 'var(--color-text-light)' }}>
          No active mappings yet
        </div>
      )}

      {rows.length > 0 && (
        <>
          <div style={{ overflowX: 'auto', borderRadius: 10, border: '1px solid var(--color-border)' }}>
            <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
              <thead>
                <tr>
                  <th style={thStyle}>Raw name (in file)</th>
                  <th style={thStyle}>Standard name</th>
                  <th style={thStyle}>Family</th>
                  <th style={thStyle}>Units</th>
                  <th style={thStyle}>Measure</th>
                  {NODES.map(n => (
                    <th key={n} style={{ ...thStyle, textAlign: 'center', minWidth: 52 }}>{NODE_LABELS[n]}</th>
                  ))}
                  <th style={thStyle}></th>
                </tr>
              </thead>
              <tbody>
                {pageRows.length === 0 && (
                  <tr>
                    <td colSpan={10} style={{ ...tdStyle, textAlign: 'center', color: 'var(--color-text-light)', padding: '24px 8px' }}>
                      No results match your filters
                    </td>
                  </tr>
                )}
                {pageRows.map(row => {
                  const isDirty    = !!nodeEdits[row.id];
                  const isSaving   = saving[`node_${row.id}`];
                  const isOpen     = reassigningId === row.id;
                  const isIgnoring = ignoringId === row.id;
                  const phenQuery  = reassignQuery.toLowerCase();
                  const phenMatches = isOpen && phenomena
                    ? phenomena.filter(p =>
                        p.name.toLowerCase().includes(phenQuery) ||
                        (p.display_name || '').toLowerCase().includes(phenQuery)
                      ).slice(0, 8)
                    : [];
                  return (
                    <React.Fragment key={row.id}>
                      <tr style={{ background: isOpen ? '#FFFDE7' : isDirty ? '#F0F4FF' : 'transparent' }}>
                        <td style={tdStyle}>
                          <span style={{ fontFamily: 'monospace', fontWeight: 700, color: 'var(--color-navy)' }}>{row.raw_name}</span>
                        </td>
                        <td style={tdStyle}>
                          <span style={{ fontFamily: 'monospace', color: 'var(--color-text-dark)' }}>{row.phenomenon_name}</span>
                        </td>
                        <td style={{ ...tdStyle, color: 'var(--color-text-med)' }}>
                          {familyLabel(row.data_family)}
                        </td>
                        <td style={{ ...tdStyle, fontFamily: 'monospace', color: 'var(--color-text-light)' }}>{row.uz_units || '—'}</td>
                        <td style={{ ...tdStyle, fontFamily: 'monospace', color: 'var(--color-text-light)' }}>{row.uz_measure || '—'}</td>
                        {NODES.map(n => (
                          <td key={n} style={{ ...tdStyle, textAlign: 'center' }}>
                            <NodeCheck
                              active={getNodeState(row, n)}
                              onChange={v => onNodeChange(row, n, v)}
                              readOnly={!canEdit}
                            />
                          </td>
                        ))}
                        <td style={{ ...tdStyle, whiteSpace: 'nowrap' }}>
                          {canEdit && <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
                            {isDirty && (
                              <button
                                disabled={isSaving}
                                onClick={() => onNodeSave(row)}
                                style={{
                                  fontSize: 10, fontWeight: 500, padding: '2px 10px', borderRadius: 6,
                                  background: 'var(--color-navy)', color: 'white',
                                  border: 'none', cursor: 'pointer', opacity: isSaving ? 0.6 : 1 }}
                              >{isSaving ? '…' : 'Save'}</button>
                            )}
                            <button
                              onClick={() => openReassign(row)}
                              style={{
                                fontSize: 10, fontWeight: 500, padding: '2px 8px', borderRadius: 6,
                                background: 'transparent', color: 'var(--color-text-med)',
                                border: '1px solid var(--color-border)',
                                cursor: 'pointer' }}
                            >Reassign</button>
                            <button
                              onClick={() => openIgnore(row)}
                              style={{
                                fontSize: 10, fontWeight: 500, padding: '2px 8px', borderRadius: 6,
                                background: 'transparent', color: '#C62828',
                                border: '1px solid #C62828',
                                cursor: 'pointer' }}
                            >Ignore</button>
                          </div>}
                        </td>
                      </tr>
                      {isIgnoring && (
                        <tr key={`ignore_${row.id}`}>
                          <td colSpan={10} style={{ padding: '0 8px 10px 8px', background: '#FFF5F5' }}>
                            <div style={{ padding: '10px 12px', borderRadius: 8, background: '#FFFAFA', border: '1px solid #C62828' }}>
                              <div style={{ fontSize: 12, marginBottom: 6, color: 'var(--color-text-dark)' }}>
                                Ignore <span style={{ fontFamily: 'monospace', fontWeight: 700 }}>{row.raw_name}</span>?
                              </div>
                              <div style={{ fontSize: 11, color: '#C62828', marginBottom: 6 }}>
                                FDS stops storing this column at every station. Its values are removed from charts and tables when the files are re-read (a few minutes). You can restore it from the Ignored list.
                              </div>
                              {reassignError && (
                                <div style={{ fontSize: 11, color: '#C62828', marginBottom: 6 }}>{reassignError}</div>
                              )}
                              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                                <button
                                  disabled={reassignSaving}
                                  onClick={() => handleIgnore(row)}
                                  style={{
                                    fontSize: 11, fontWeight: 500, padding: '5px 14px', borderRadius: 6,
                                    background: '#C62828', color: 'white',
                                    border: 'none', cursor: reassignSaving ? 'not-allowed' : 'pointer', opacity: reassignSaving ? 0.6 : 1 }}
                                >{reassignSaving ? 'Saving…' : 'Ignore'}</button>
                                <button
                                  onClick={() => setIgnoringId(null)}
                                  style={{
                                    fontSize: 11, padding: '5px 12px', borderRadius: 6,
                                    background: 'transparent', color: 'var(--color-text-med)',
                                    border: '1px solid var(--color-border)', cursor: 'pointer',
                                  }}
                                >Cancel</button>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                      {isOpen && (
                        <tr key={`reassign_${row.id}`}>
                          <td colSpan={10} style={{ padding: '0 8px 10px 8px', background: '#FFFDE7' }}>
                            <div style={{
                              padding: '10px 12px', borderRadius: 8,
                              background: '#FFFFF0', border: '1px solid #F9A825',
                            }}>
                              <div style={{ fontSize: 12, marginBottom: 6, color: 'var(--color-text-dark)' }}>
                                Reassign{' '}
                                <span style={{ fontFamily: 'monospace', fontWeight: 700 }}>{row.raw_name}</span>
                                {' '}from{' '}
                                <span style={{ fontFamily: 'monospace', color: 'var(--color-text-light)', textDecoration: 'line-through' }}>{row.phenomenon_name}</span>
                                {' '}to:
                              </div>
                              <div style={{ position: 'relative', marginBottom: 6 }}>
                                <input
                                  type="text"
                                  placeholder="Type to search phenomena…"
                                  value={reassignQuery}
                                  onChange={e => { setReassignQuery(e.target.value); setReassignSelId(null); }}
                                  onBlur={() => { if (!reassignSelId) setReassignQuery(''); }}
                                  style={{
                                    width: '100%', boxSizing: 'border-box',
                                    fontSize: 12, padding: '5px 10px', borderRadius: 6,
                                    border: `1.5px solid ${reassignSelId ? 'var(--color-navy)' : 'var(--color-border)'}`,
                                    background: 'white', color: 'var(--color-text-dark)',
                                  }}
                                />
                                {reassignQuery && !reassignSelId && (
                                  <div
                                    onMouseDown={e => e.preventDefault()}
                                    style={{
                                      position: 'absolute', top: '100%', left: 0, right: 0, zIndex: 20,
                                      background: 'white', border: '1.5px solid var(--color-border)',
                                      borderRadius: 6, boxShadow: '0 4px 12px rgba(0,0,0,0.10)',
                                      maxHeight: 180, overflowY: 'auto',
                                    }}>
                                    {phenMatches.length === 0 && (
                                      <div style={{ padding: '8px 10px', fontSize: 11, color: 'var(--color-text-light)' }}>No match</div>
                                    )}
                                    {phenMatches.map(p => (
                                      <div
                                        key={p.id}
                                        onClick={() => { setReassignSelId(p.id); setReassignQuery(p.name); }}
                                        style={{
                                          padding: '7px 10px', cursor: 'pointer', fontSize: 12,
                                          borderBottom: '1px solid var(--color-border)',
                                          display: 'flex', alignItems: 'baseline', gap: 6,
                                        }}
                                        onMouseEnter={e => e.currentTarget.style.background = '#F0F4FF'}
                                        onMouseLeave={e => e.currentTarget.style.background = 'white'}
                                      >
                                        <span style={{ fontFamily: 'monospace', fontWeight: 700, color: 'var(--color-navy)' }}>{p.name}</span>
                                        <span style={{ fontSize: 10, color: 'var(--color-text-light)' }}>{p.display_name}</span>
                                        {(p.unit || p.measure) && (
                                          <span style={{ fontSize: 10, color: 'var(--color-text-light)' }}>({[p.unit, p.measure].filter(Boolean).join(', ')})</span>
                                        )}
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </div>
                              <div style={{ fontSize: 11, color: '#856404', marginBottom: 6 }}>
                                All data files across all stations will be reparsed in the background to re-attribute measurements to the column reassignment.
                              </div>
                              {reassignError && (
                                <div style={{ fontSize: 11, color: '#C62828', marginBottom: 6 }}>{reassignError}</div>
                              )}
                              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                                <button
                                  disabled={!reassignSelId || reassignSelId === row.phenomenon_id || reassignSaving}
                                  onClick={() => handleReassign(row)}
                                  style={{
                                    fontSize: 11, fontWeight: 500, padding: '5px 14px', borderRadius: 6,
                                    background: (!reassignSelId || reassignSelId === row.phenomenon_id || reassignSaving) ? 'var(--color-border)' : 'var(--color-navy)',
                                    color: (!reassignSelId || reassignSelId === row.phenomenon_id || reassignSaving) ? 'var(--color-text-light)' : 'white',
                                    border: 'none', cursor: (!reassignSelId || reassignSaving) ? 'not-allowed' : 'pointer' }}
                                >{reassignSaving ? 'Saving…' : 'Reassign'}</button>
                                <button
                                  onClick={() => setReassigningId(null)}
                                  style={{
                                    fontSize: 11, padding: '5px 12px', borderRadius: 6,
                                    background: 'transparent', color: 'var(--color-text-med)',
                                    border: '1px solid var(--color-border)', cursor: 'pointer',
                                  }}
                                >Cancel</button>
                              </div>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Pagination */}
          <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
            <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
              {page > 1 && (
                <button onClick={() => setPage(p => p - 1)} style={{ fontSize: 11, padding: '3px 10px', borderRadius: 20, border: '1.5px solid var(--color-border)', background: 'white', cursor: 'pointer' }}>‹ Prev</button>
              )}
              <span style={{ fontSize: 11, color: 'var(--color-text-light)' }}>
                {filtered.length === 0 ? '0' : `${(page - 1) * pageSize + 1}–${Math.min(page * pageSize, filtered.length)}`} of {filtered.length}
              </span>
              {page < pageCount && (
                <button onClick={() => setPage(p => p + 1)} style={{ fontSize: 11, padding: '3px 10px', borderRadius: 20, border: '1.5px solid var(--color-border)', background: 'white', cursor: 'pointer' }}>Next ›</button>
              )}
            </div>
            <div style={{ display: 'flex', gap: 4 }}>
              {AM_PAGE_SIZES.map(s => (
                <button key={s} onClick={() => { setPageSize(s); setPage(1); }} style={{
                  fontSize: 11, padding: '3px 10px', borderRadius: 20,
                  border: `1.5px solid ${pageSize === s ? 'var(--color-navy)' : 'var(--color-border)'}`,
                  background: pageSize === s ? 'var(--color-navy)' : 'white',
                  color: pageSize === s ? 'white' : 'var(--color-text-med)', cursor: 'pointer',
                }}>{s}</button>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  );
}

const MEASURE_LABELS = { avg: 'Average', cumm: 'Cumulative', event: 'Event', logi: 'Logical', max: 'Maximum', min: 'Minimum', mode: 'Mode', sd: 'Std dev', smp: 'Sample', text: 'Text', tot: 'Total' };

const PHEN_TYPES = [
  'Albedo',
  'Battery level',
  'Bowen ratio',
  'Carbon dioxide',
  'Daytime',
  'Electroconductivity',
  'Evapotranspiration',
  'Humidity, relative',
  'Interference event',
  'Latitude',
  'Leaf wetness',
  'Logger serial number',
  'Longitude',
  'Moisture, soil',
  'Moisture, soil, pulse time',
  'Ping duration',
  'Precipitation',
  'Pressure, ambient vapour',
  'Pressure, atmosphere',
  'Pressure, saturation vapour',
  'Pressure, vapour deficit',
  'Program name',
  'Program signature',
  'Radiation, long wave incoming',
  'Radiation, long wave outgoing',
  'Radiation, net',
  'Radiation, short wave incoming',
  'Radiation, short wave outgoing',
  'Radiation, solar',
  'Radiation, ultra violet',
  'Radiation, ultra violet dose',
  'Radiation, ultra violet index',
  'Record identification',
  'Scan, count',
  'Signal strength',
  'Temperature, air',
  'Temperature, dew point',
  'Temperature, ground level',
  'Temperature, logger',
  'Temperature, soil',
  'Temperature, water',
  'Timestamp',
  'Water level',
  'Water vapour, density',
  'Water vapour, mass density',
  'Water vapour, mix ratio',
  'Water vapour, mole fraction',
  'Wind direction',
  'Wind speed',
];

const UNITS = [
  '°C', '%', 'hPa', 'W/m²', 'µW/cm²', 'm/s', '°', 'mm', 'm',
  'm³/m³', 'µS/cm', 'mV', 'V', 'mm/hr', 'kPa', 'ppm', '-',
];

const VAR_TYPES = [
  { code: 'chr',      label: 'Character string' },
  { code: 'difftime', label: 'Difference in time' },
  { code: 'fac',      label: 'Factor' },
  { code: 'int',      label: 'Integer' },
  { code: 'logi',     label: 'Logical' },
  { code: 'num',      label: 'Numeric' },
  { code: 'posix',    label: 'Date / time (POSIX)' },
  { code: 'text',     label: 'Text' },
];

const BLANK_ADD_FORM = { name: '', display_name: '', phen_type: '', data_family: 'met', unit: '°C', measure: 'avg', var_type: 'num' };

function PhenomenaTable({ rows, onAdd, onEdit, canManage }) {
  const [search,    setSearch]    = useState('');
  const [famFilter, setFamFilter] = useState('all');
  const [page,      setPage]      = useState(1);
  const [pageSize,  setPageSize]  = useState(25);
  const [showAdd,   setShowAdd]   = useState(false);
  const [addForm,   setAddForm]   = useState(BLANK_ADD_FORM);
  const [addErr,    setAddErr]    = useState(null);
  const [addSaving, setAddSaving] = useState(false);
  const [editOpenId, setEditOpenId] = useState(null);
  const [editForm,   setEditForm]   = useState({});
  const [editSaving, setEditSaving] = useState(false);
  const [editError,  setEditError]  = useState(null);

  function openEdit(p) {
    setEditOpenId(p.id);
    setEditForm({
      display_name: p.display_name || '',
      phen_type:    p.phen_type    || '',
      data_family:  p.data_family  || 'met',
      unit:         p.unit         || '°C',
      measure:      p.measure      || 'avg',
      var_type:     p.var_type     || 'num',
    });
    setEditError(null);
  }

  async function handleEditSave(phenId) {
    if (!editForm.display_name.trim()) { setEditError('Label is required.'); return; }
    setEditSaving(true);
    setEditError(null);
    try {
      const row = await updatePhenomenon(phenId, editForm);
      onEdit?.(row);
      setEditOpenId(null);
    } catch (err) {
      setEditError(err.message || 'Failed to save');
    } finally {
      setEditSaving(false);
    }
  }

  const families = ['all', ...Array.from(new Set(rows.map(r => r.data_family).filter(Boolean))).sort()];

  const filtered = rows.filter(r => {
    if (famFilter !== 'all' && r.data_family !== famFilter) return false;
    if (search) {
      const q = search.toLowerCase();
      return r.name.toLowerCase().includes(q) ||
             (r.display_name || '').toLowerCase().includes(q) ||
             (r.phen_type || '').toLowerCase().includes(q);
    }
    return true;
  }).sort((a, b) => (a.phen_type || '').localeCompare(b.phen_type || '') || a.name.localeCompare(b.name));

  const pageCount = Math.max(1, Math.ceil(filtered.length / pageSize));
  const pageRows  = filtered.slice((page - 1) * pageSize, page * pageSize);

  const byType = pageRows.reduce((acc, p) => {
    const key = p.phen_type || 'Other';
    if (!acc[key]) acc[key] = [];
    acc[key].push(p);
    return acc;
  }, {});

  const isFiltered = !!(search || famFilter !== 'all');

  function handleFilterChange(fn) { fn(); setPage(1); }

  async function handleAddSave() {
    setAddErr(null);
    if (!addForm.name.trim()) { setAddErr('Name is required.'); return; }
    if (!/^[a-z][a-z0-9_]*_[a-z0-9]+$/.test(addForm.name)) { setAddErr('Name must be lowercase with underscores — e.g. temp_air_avg.'); return; }
    if (!addForm.display_name.trim()) { setAddErr('Label is required.'); return; }
    setAddSaving(true);
    try {
      const row = await createPhenomenon(addForm);
      onAdd(row);
      setAddForm(BLANK_ADD_FORM);
      setShowAdd(false);
    } catch (err) {
      setAddErr(err.message || 'Failed to save');
    } finally {
      setAddSaving(false);
    }
  }

  const thStyle = {
    padding: '6px 12px', textAlign: 'left', fontSize: 10, fontWeight: 500,
    color: 'var(--color-text-light)',
    borderBottom: '1.5px solid var(--color-border)', background: 'var(--color-surface)',
    whiteSpace: 'nowrap' };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>

      {/* Toolbar */}
      <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', alignItems: 'center' }}>
        <input
          type="text" placeholder="Search phenomena…" value={search}
          onChange={e => handleFilterChange(() => setSearch(e.target.value))}
          style={{
            fontSize: 12, padding: '5px 10px', borderRadius: 8, flex: '0 1 220px',
            border: '1.5px solid var(--color-border)', background: 'var(--color-surface)',
            color: 'var(--color-text-dark)',
          }}
        />
        <select value={famFilter} onChange={e => handleFilterChange(() => setFamFilter(e.target.value))}
          style={{ fontSize: 12, padding: '5px 8px', borderRadius: 8, border: '1.5px solid var(--color-border)', background: 'var(--color-surface)', color: 'var(--color-text-dark)' }}>
          <option value="all">All families</option>
          {families.filter(f => f !== 'all').map(f => <option key={f} value={f}>{familyLabel(f)}</option>)}
        </select>
        {isFiltered && (
          <button onClick={() => { setSearch(''); setFamFilter('all'); setPage(1); }}
            style={{ fontSize: 11, color: 'var(--color-navy)', background: 'none', border: 'none', cursor: 'pointer', textDecoration: 'underline' }}>
            Clear
          </button>
        )}
        <button
          onClick={() => {
            const headers = ['name', 'display_name', 'phen_type', 'data_family', 'unit', 'measure'];
            const lines = [
              headers.join(','),
              ...filtered.map(p => [
                p.name, p.display_name || '', p.phen_type || '',
                familyLabel(p.data_family), p.unit || '', MEASURE_LABELS[p.measure] || p.measure || '',
              ].map(v => `"${String(v).replace(/"/g, '""')}"`).join(',')),
            ];
            const blob = new Blob([lines.join('\n')], { type: 'text/csv' });
            const a = document.createElement('a');
            a.href = URL.createObjectURL(blob);
            a.download = `phenomena_standard_${new Date().toISOString().slice(0, 10)}.csv`;
            a.click();
            URL.revokeObjectURL(a.href);
          }}
          style={{
            fontSize: 11, fontWeight: 500, padding: '5px 12px', borderRadius: 8,
            border: '1.5px solid var(--color-border)', background: 'var(--color-surface)',
            color: 'var(--color-text-med)', cursor: 'pointer', whiteSpace: 'nowrap' }}
        >↓ Export CSV</button>
        {canManage && <button
          onClick={() => { setShowAdd(v => !v); setAddErr(null); setAddForm(BLANK_ADD_FORM); }}
          style={{
            fontSize: 12, fontWeight: 700, padding: '5px 14px', borderRadius: 8,
            border: 'none', cursor: 'pointer', whiteSpace: 'nowrap', marginLeft: 'auto',
            background: showAdd ? 'var(--color-text-med)' : 'var(--color-navy)',
            color: 'white' }}
        >{showAdd ? '✕ Cancel' : '+ Add Phenomenon'}</button>}
      </div>

      {/* Add Phenomenon form */}
      {canManage && showAdd && (
        <div style={{
          border: '1.5px solid var(--color-navy)', borderRadius: 10,
          padding: '14px 16px', background: '#F8F9FB', display: 'flex', flexDirection: 'column', gap: 12,
        }}>
          <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--color-navy)' }}>Add Phenomenon</div>
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px 14px' }}>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
              <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Label</span>
              <input type="text" value={addForm.display_name}
                onChange={e => setAddForm(f => ({ ...f, display_name: e.target.value }))}
                placeholder="e.g. Air Temperature Average"
                style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }} />
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
              <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Name</span>
              <input type="text" value={addForm.name}
                onChange={e => setAddForm(f => ({ ...f, name: e.target.value }))}
                placeholder="e.g. temp_air_avg"
                style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white', fontFamily: 'monospace' }} />
              {addForm.name && !/^[a-z][a-z0-9_]*_[a-z0-9]+$/.test(addForm.name) && (
                <span style={{ fontSize: 10, color: '#C0392B' }}>Must be lowercase with underscores — e.g. temp_air_avg</span>
              )}
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
              <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Type</span>
              <select value={addForm.phen_type} onChange={e => setAddForm(f => ({ ...f, phen_type: e.target.value }))}
                style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }}>
                <option value="">— select type —</option>
                {PHEN_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
              <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Family</span>
              <select value={addForm.data_family} onChange={e => setAddForm(f => ({ ...f, data_family: e.target.value }))}
                style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }}>
                {['met', 'groundwater', 'rainfall', 'all'].map(fam => <option key={fam} value={fam}>{familyLabel(fam)}</option>)}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
              <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Unit</span>
              <select value={addForm.unit} onChange={e => setAddForm(f => ({ ...f, unit: e.target.value }))}
                style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }}>
                {UNITS.map(u => <option key={u} value={u}>{u}</option>)}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
              <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Measure</span>
              <select value={addForm.measure} onChange={e => setAddForm(f => ({ ...f, measure: e.target.value }))}
                style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }}>
                {Object.entries(MEASURE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
              </select>
            </label>
            <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
              <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Value type</span>
              <select value={addForm.var_type} onChange={e => setAddForm(f => ({ ...f, var_type: e.target.value }))}
                style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }}>
                {VAR_TYPES.map(t => <option key={t.code} value={t.code}>{t.label}</option>)}
              </select>
            </label>
          </div>
          {addErr && <div style={{ fontSize: 11, color: '#C0392B' }}>{addErr}</div>}
          <div style={{ display: 'flex', gap: 8 }}>
            <button onClick={handleAddSave} disabled={addSaving}
              style={{ fontSize: 12, fontWeight: 700, padding: '7px 18px', borderRadius: 8, background: addSaving ? 'var(--color-border)' : 'var(--color-navy)', color: 'white', border: 'none', cursor: addSaving ? 'default' : 'pointer' }}>
              {addSaving ? 'Saving…' : 'Save'}
            </button>
            <button onClick={() => { setShowAdd(false); setAddErr(null); setAddForm(BLANK_ADD_FORM); }}
              style={{ fontSize: 12, padding: '7px 14px', borderRadius: 8, border: '1.5px solid var(--color-border)', background: 'white', color: 'var(--color-text-med)', cursor: 'pointer' }}>
              Cancel
            </button>
          </div>
        </div>
      )}

      {filtered.length === 0 && (
        <div style={{ textAlign: 'center', paddingTop: 32, fontSize: 13, color: 'var(--color-text-light)' }}>
          No phenomena match your search
        </div>
      )}

      {filtered.length > 0 && (
        <div style={{ overflowX: 'auto', borderRadius: 10, border: '1px solid var(--color-border)', marginBottom: 2 }}>
          <table style={{ width: '100%', borderCollapse: 'collapse', fontSize: 12 }}>
            <thead>
              <tr>
                <th style={thStyle}>Name</th>
                <th style={thStyle}>Label</th>
                <th style={thStyle}>Family</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Unit</th>
                <th style={{ ...thStyle, textAlign: 'right' }}>Measure</th>
                <th style={thStyle}></th>
              </tr>
            </thead>
            <tbody>
              {Object.entries(byType).sort(([a], [b]) => a.localeCompare(b)).map(([type, phens]) => (
                <React.Fragment key={type}>
                  {/* Group header row */}
                  <tr>
                    <td colSpan={6} style={{
                      padding: '6px 12px', background: '#F2F4F8',
                      borderTop: '1px solid var(--color-border)',
                      borderBottom: '1px solid var(--color-border)',
                      fontSize: 10, fontWeight: 500, color: 'var(--color-text-light)' }}>
                      {type}
                    </td>
                  </tr>
                  {/* Phenomenon rows */}
                  {phens.sort((a, b) => a.name.localeCompare(b.name)).map((p, i) => (
                    <React.Fragment key={p.id}>
                      <tr style={{ background: editOpenId === p.id ? '#F0F4FF' : i % 2 === 0 ? 'white' : '#FAFBFC' }}>
                        <td style={{ padding: '6px 12px', borderBottom: '1px solid var(--color-border)', fontFamily: 'monospace', fontWeight: 500, color: 'var(--color-navy)', whiteSpace: 'nowrap' }}>
                          {p.name}
                        </td>
                        <td style={{ padding: '6px 12px', borderBottom: '1px solid var(--color-border)', color: 'var(--color-text-med)' }}>
                          {p.display_name || '—'}
                        </td>
                        <td style={{ padding: '6px 12px', borderBottom: '1px solid var(--color-border)', color: 'var(--color-text-light)', fontSize: 11 }}>
                          {familyLabel(p.data_family)}
                        </td>
                        <td style={{ padding: '6px 12px', borderBottom: '1px solid var(--color-border)', textAlign: 'right', color: 'var(--color-text-med)', fontFamily: 'monospace', fontSize: 11 }}>
                          {p.unit || '—'}
                        </td>
                        <td style={{ padding: '6px 12px', borderBottom: '1px solid var(--color-border)', textAlign: 'right', color: 'var(--color-text-light)', fontSize: 11, whiteSpace: 'nowrap' }}>
                          {MEASURE_LABELS[p.measure] || p.measure || '—'}
                        </td>
                        <td style={{ padding: '6px 12px', borderBottom: '1px solid var(--color-border)', textAlign: 'right' }}>
                          {canManage && <button
                            onClick={() => editOpenId === p.id ? setEditOpenId(null) : openEdit(p)}
                            style={{
                              fontSize: 10, fontWeight: 500, padding: '2px 8px', borderRadius: 6,
                              background: 'transparent', color: 'var(--color-text-med)',
                              border: '1px solid var(--color-border)', cursor: 'pointer' }}
                          >{editOpenId === p.id ? '✕' : 'Edit'}</button>}
                        </td>
                      </tr>
                      {canManage && editOpenId === p.id && (
                        <tr>
                          <td colSpan={6} style={{ padding: '10px 14px 14px', background: '#F0F4FF', borderBottom: '1px solid var(--color-border)' }}>
                            <div style={{ fontSize: 11, fontWeight: 500, color: 'var(--color-navy)', marginBottom: 10 }}>
                              Edit <span style={{ fontFamily: 'monospace' }}>{p.name}</span>
                            </div>
                            <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px 14px', marginBottom: 10 }}>
                              <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
                                <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Label</span>
                                <input type="text" value={editForm.display_name}
                                  onChange={e => setEditForm(f => ({ ...f, display_name: e.target.value }))}
                                  style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }} />
                              </label>
                              <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
                                <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Type</span>
                                <select value={editForm.phen_type} onChange={e => setEditForm(f => ({ ...f, phen_type: e.target.value }))}
                                  style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }}>
                                  <option value="">— none —</option>
                                  {PHEN_TYPES.map(t => <option key={t} value={t}>{t}</option>)}
                                </select>
                              </label>
                              <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
                                <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Family</span>
                                <select value={editForm.data_family} onChange={e => setEditForm(f => ({ ...f, data_family: e.target.value }))}
                                  style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }}>
                                  {['met', 'groundwater', 'rainfall', 'all'].map(fam => <option key={fam} value={fam}>{familyLabel(fam)}</option>)}
                                </select>
                              </label>
                              <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
                                <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Unit</span>
                                <select value={editForm.unit} onChange={e => setEditForm(f => ({ ...f, unit: e.target.value }))}
                                  style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }}>
                                  {UNITS.map(u => <option key={u} value={u}>{u}</option>)}
                                </select>
                              </label>
                              <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
                                <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Measure</span>
                                <select value={editForm.measure} onChange={e => setEditForm(f => ({ ...f, measure: e.target.value }))}
                                  style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }}>
                                  {Object.entries(MEASURE_LABELS).map(([k, v]) => <option key={k} value={k}>{v}</option>)}
                                </select>
                              </label>
                              <label style={{ display: 'flex', flexDirection: 'column', gap: 3, fontSize: 11 }}>
                                <span style={{ fontWeight: 500, color: 'var(--color-text-med)' }}>Value type</span>
                                <select value={editForm.var_type} onChange={e => setEditForm(f => ({ ...f, var_type: e.target.value }))}
                                  style={{ fontSize: 12, padding: '5px 8px', borderRadius: 6, border: '1.5px solid var(--color-border)', background: 'white' }}>
                                  {VAR_TYPES.map(t => <option key={t.code} value={t.code}>{t.label}</option>)}
                                </select>
                              </label>
                            </div>
                            {editError && <div style={{ fontSize: 11, color: '#C0392B', marginBottom: 8 }}>{editError}</div>}
                            <div style={{ display: 'flex', gap: 8 }}>
                              <button onClick={() => handleEditSave(p.id)} disabled={editSaving}
                                style={{ fontSize: 12, fontWeight: 700, padding: '6px 16px', borderRadius: 8, background: editSaving ? 'var(--color-border)' : 'var(--color-navy)', color: 'white', border: 'none', cursor: editSaving ? 'default' : 'pointer' }}>
                                {editSaving ? 'Saving…' : 'Save'}
                              </button>
                              <button onClick={() => { setEditOpenId(null); setEditError(null); }}
                                style={{ fontSize: 12, padding: '6px 14px', borderRadius: 8, border: '1.5px solid var(--color-border)', background: 'white', color: 'var(--color-text-med)', cursor: 'pointer' }}>
                                Cancel
                              </button>
                            </div>
                          </td>
                        </tr>
                      )}
                    </React.Fragment>
                  ))}
                </React.Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {/* Pagination */}
      {filtered.length > 0 && (
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', flexWrap: 'wrap', gap: 8 }}>
          <div style={{ display: 'flex', gap: 4, alignItems: 'center' }}>
            {page > 1 && (
              <button onClick={() => setPage(p => p - 1)} style={{ fontSize: 11, padding: '3px 10px', borderRadius: 20, border: '1.5px solid var(--color-border)', background: 'white', cursor: 'pointer' }}>‹ Prev</button>
            )}
            <span style={{ fontSize: 11, color: 'var(--color-text-light)' }}>
              {(page - 1) * pageSize + 1}–{Math.min(page * pageSize, filtered.length)} of {filtered.length}
            </span>
            {page < pageCount && (
              <button onClick={() => setPage(p => p + 1)} style={{ fontSize: 11, padding: '3px 10px', borderRadius: 20, border: '1.5px solid var(--color-border)', background: 'white', cursor: 'pointer' }}>Next ›</button>
            )}
          </div>
          <div style={{ display: 'flex', gap: 4 }}>
            {AM_PAGE_SIZES.map(s => (
              <button key={s} onClick={() => { setPageSize(s); setPage(1); }} style={{
                fontSize: 11, padding: '3px 10px', borderRadius: 20,
                border: `1.5px solid ${pageSize === s ? 'var(--color-navy)' : 'var(--color-border)'}`,
                background: pageSize === s ? 'var(--color-navy)' : 'white',
                color: pageSize === s ? 'white' : 'var(--color-text-med)', cursor: 'pointer',
              }}>{s}</button>
            ))}
          </div>
        </div>
      )}

    </div>
  );
}

export function PhenoStandardPanel({ onCountChange, onGoToField }) {
  const user = useAuth();
  const hasDraft = useHasDraft(user?.id);
  const [panelTab,   setPanelTab]   = useState('phenomena');
  const [pending,    setPending]    = useState([]);
  const [active,     setActive]     = useState([]);
  const [ignored,    setIgnored]    = useState([]);
  const [phenomena,  setPhenomena]  = useState([]);
  const [loading,    setLoading]    = useState(true);
  const [loadError,  setLoadError]  = useState(false);   // lists could not be loaded: say so, never "All mapped"
  const [selected,   setSelected]   = useState({});
  const [saving,     setSaving]     = useState({});
  const [resolved,   setResolved]   = useState({});
  const [resolveErr, setResolveErr] = useState({});
  const [nodeEdits,  setNodeEdits]  = useState({});

  function reload() {
    setLoading(true);
    Promise.all([getPendingColumnMappings(), getActiveMappings(), getAllPhenomena(), getIgnoredColumnMappings().catch(() => [])])
      .then(([pend, act, phens, ign]) => {
        setLoadError(false);
        setPending(pend);
        setActive(act);
        setIgnored(ign);
        setPhenomena(phens);
        onCountChange?.(pend.length);
      })
      .catch(() => setLoadError(true))
      .finally(() => setLoading(false));
  }

  useEffect(() => { reload(); }, []);

  function removePending(id) {
    setPending(r => {
      const next = r.filter(row => row.id !== id);
      onCountChange?.(next.length);
      return next;
    });
  }

  async function handleResolve(id) {
    const phenId = selected[id];
    if (!phenId) return;
    setSaving(s => ({ ...s, [id]: true }));
    setResolveErr(e => ({ ...e, [id]: null }));
    try {
      await resolveColumnMapping(id, parseInt(phenId, 10));
      setSaving(s => ({ ...s, [id]: false }));
      setResolved(r => ({ ...r, [id]: true }));
      reload();
      setTimeout(() => removePending(id), 900);
    } catch {
      setSaving(s => ({ ...s, [id]: false }));
      setResolveErr(e => ({ ...e, [id]: 'Failed to save — please try again.' }));
    }
  }

  async function handleIgnore(id) {
    setSaving(s => ({ ...s, [id]: true }));
    setResolveErr(e => ({ ...e, [id]: null }));
    try {
      await ignoreColumnMapping(id);
      setSaving(s => ({ ...s, [id]: false }));
      setResolved(r => ({ ...r, [id]: 'ignored' }));
      setTimeout(() => removePending(id), 700);
      getIgnoredColumnMappings().then(setIgnored).catch(() => {});
    } catch {
      setSaving(s => ({ ...s, [id]: false }));
      setResolveErr(e => ({ ...e, [id]: 'Failed — please try again.' }));
    }
  }

  // Undo an ignore: the name returns to Pending.
  async function handleRestore(id) {
    setSaving(s => ({ ...s, [`ign_${id}`]: true }));
    setResolveErr(e => ({ ...e, [`ign_${id}`]: null }));
    try {
      await restoreColumnMapping(id);
      setResolved(r => { const n = { ...r }; delete n[id]; return n; });
      reload();
    } catch (err) {
      setResolveErr(e => ({ ...e, [`ign_${id}`]: err.message || 'Failed — please try again.' }));
    } finally {
      setSaving(s => ({ ...s, [`ign_${id}`]: false }));
    }
  }

  // Map an ignored name straight away; the server re-reads the files that contain it.
  async function handleMapIgnored(id) {
    const phenId = selected[id];
    if (!phenId) return;
    setSaving(s => ({ ...s, [`ign_${id}`]: true }));
    setResolveErr(e => ({ ...e, [`ign_${id}`]: null }));
    try {
      await resolveColumnMapping(id, parseInt(phenId, 10));
      reload();
    } catch (err) {
      setResolveErr(e => ({ ...e, [`ign_${id}`]: err.message || 'Failed to save — please try again.' }));
    } finally {
      setSaving(s => ({ ...s, [`ign_${id}`]: false }));
    }
  }

  async function handleNodeSave(row) {
    const edits = nodeEdits[row.id];
    if (!edits) return;
    setSaving(s => ({ ...s, [`node_${row.id}`]: true }));
    try {
      const updated = await updateColumnMappingNodes(row.id, edits);
      setActive(a => a.map(r => r.id === row.id ? { ...r, ...updated } : r));
      setNodeEdits(e => { const n = { ...e }; delete n[row.id]; return n; });
    } finally {
      setSaving(s => ({ ...s, [`node_${row.id}`]: false }));
    }
  }

  function getNodeState(row, node) {
    return nodeEdits[row.id]
      ? (nodeEdits[row.id][node] ?? false)
      : (row[`node_${node}`] ?? false);
  }

  function setNode(row, node, val) {
    const current = NODES.reduce((acc, n) => ({
      ...acc, [n]: nodeEdits[row.id]?.[n] ?? row[`node_${n}`] ?? false,
    }), {});
    setNodeEdits(e => ({ ...e, [row.id]: { ...current, [node]: val } }));
  }

  const cardStyle = {
    background: 'var(--color-surface)', border: '1px solid var(--color-border)',
    borderRadius: 12, padding: '12px 14px', marginBottom: 10,
  };

  const subLabelStyle = { fontSize: 10, color: 'var(--color-text-light)', fontWeight: 500 };

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <AppBar streamScoped={false} title="Phenomenon Standard" subtitle={loadError ? 'Not loaded' : pending.length > 0 ? `${pending.length} pending` : 'All mapped'} />

      {/* Panel tab strip */}
      <div style={{ display: 'flex', borderBottom: '1px solid var(--color-border)', background: 'var(--color-surface)', flexShrink: 0 }}>
        {PANEL_TABS.map(t => (
          <button key={t.id} onClick={() => setPanelTab(t.id)} style={{
            flex: 1, padding: '9px 0', fontSize: 12,
            fontWeight: panelTab === t.id ? 700 : 500,
            color: panelTab === t.id ? 'var(--color-navy)' : 'var(--color-text-light)',
            background: 'transparent', border: 'none', cursor: 'pointer',
            borderBottom: panelTab === t.id ? '2px solid var(--color-navy)' : '2px solid transparent',
            position: 'relative' }}>
            {t.label}
            {t.id === 'pending' && pending.length > 0 && (
              <span style={{
                position: 'absolute', top: 4, right: 6,
                background: '#C62828', color: 'white',
                fontSize: 9, fontWeight: 500, lineHeight: 1,
                padding: '2px 4px', borderRadius: 8, minWidth: 14, textAlign: 'center' }}>{pending.length}</span>
            )}
          </button>
        ))}
      </div>

      <div className="flex-1 overflow-y-auto" style={{ padding: '12px 16px' }}>
        {loading && <p style={{ fontSize: 13, color: 'var(--color-text-light)' }}>Loading…</p>}
        {!loading && loadError && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 13, color: 'var(--color-text-med)' }}>
            Couldn't load.
            <button onClick={reload} style={{ fontSize: 12, height: 30, padding: '0 12px', borderRadius: 8, background: 'white',
              border: '1px solid var(--color-border)', color: '#374151', cursor: 'pointer' }}>Try again</button>
          </div>
        )}

        {/* ── Pending tab ─────────────────────────────────────────────────── */}
        {!loading && !loadError && panelTab === 'pending' && (
          <>
            {hasDraft && onGoToField && (Object.keys(resolved).length > 0 || pending.length === 0) && (
              <button
                onClick={onGoToField}
                style={{
                  display: 'block', width: '100%', textAlign: 'left', marginBottom: 12,
                  padding: '10px 12px', borderRadius: 10, fontSize: 13, fontWeight: 500,
                  background: 'white', color: 'var(--color-navy)', border: '1.5px solid var(--color-navy)' }}
              >
                You have a visit in progress. Return to your visit in Field to submit
              </button>
            )}
            {pending.length === 0 && (
              <div style={{ textAlign: 'center', paddingTop: 40, fontSize: 13, color: 'var(--color-text-light)' }}>
                All columns recognised
              </div>
            )}
            {pending.map(row => {
              const isResolved = resolved[row.id] === true;
              const isIgnored  = resolved[row.id] === 'ignored';
              const isSaving   = saving[row.id];
              const err        = resolveErr[row.id];

              if (isResolved || isIgnored) {
                return (
                  <div key={row.id} style={{ ...cardStyle, background: isResolved ? '#F1F8E9' : 'var(--color-surface)', border: `1px solid ${isResolved ? '#C5E1A5' : 'var(--color-border)'}` }}>
                    <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                      <span style={{ fontFamily: 'monospace', fontSize: 13, fontWeight: 700, color: isResolved ? '#388E3C' : 'var(--color-text-light)' }}>
                        {row.raw_name}
                      </span>
                      <span style={{ fontSize: 12, fontWeight: 500, color: isResolved ? '#388E3C' : 'var(--color-text-light)' }}>
                        {isResolved ? 'Mapped' : 'Ignored'}
                      </span>
                    </div>
                  </div>
                );
              }

              return (
                <div key={row.id} style={cardStyle}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 6 }}>
                    <span style={{ fontFamily: 'monospace', fontSize: 13, fontWeight: 700, color: 'var(--color-navy)' }}>
                      {row.raw_name}
                    </span>
                    {row.data_family && (
                      <span style={{
                        fontSize: 10, fontWeight: 500, padding: '2px 7px', borderRadius: 8,
                        background: '#FFF3E0', color: '#E65100' }}>{row.data_family}</span>
                    )}
                  </div>
                  <div style={{ fontSize: 11, color: 'var(--color-text-light)', marginBottom: 6 }}>
                    {row.station_name && <span>{row.station_name}</span>}
                    {row.source_file_name && <span style={{ marginLeft: 8, opacity: 0.7 }}>· {row.source_file_name}</span>}
                  </div>
                  {(row.uz_units || row.uz_measure) && (
                    <div style={{ display: 'flex', gap: 10, marginBottom: 8 }}>
                      {row.uz_units && (
                        <div>
                          <div style={subLabelStyle}>Units (in file)</div>
                          <div style={{ fontFamily: 'monospace', fontSize: 12, color: 'var(--color-text-dark)' }}>{row.uz_units}</div>
                        </div>
                      )}
                      {row.uz_measure && (
                        <div>
                          <div style={subLabelStyle}>Measure (in file)</div>
                          <div style={{ fontFamily: 'monospace', fontSize: 12, color: 'var(--color-text-dark)' }}>{row.uz_measure}</div>
                        </div>
                      )}
                    </div>
                  )}
                  <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                    <select
                      value={selected[row.id] || ''}
                      onChange={e => setSelected(s => ({ ...s, [row.id]: e.target.value }))}
                      style={{
                        flex: 1, fontSize: 12, padding: '4px 8px', borderRadius: 8,
                        border: '1.5px solid var(--color-border)', background: 'var(--color-surface)',
                        color: 'var(--color-text-dark)',
                      }}
                    >
                      <option value="">Select phenomenon…</option>
                      {phenomena.map(p => (
                        <option key={p.id} value={p.id}>{phenLabel(p)}</option>
                      ))}
                    </select>
                    <button
                      disabled={!selected[row.id] || isSaving}
                      onClick={() => handleResolve(row.id)}
                      style={{
                        padding: '4px 12px', borderRadius: 8, fontSize: 12, fontWeight: 500,
                        background: selected[row.id] && !isSaving ? 'var(--color-navy)' : 'var(--color-border)',
                        color: selected[row.id] && !isSaving ? 'white' : 'var(--color-text-light)',
                        border: 'none', cursor: selected[row.id] && !isSaving ? 'pointer' : 'default',
                        minWidth: 60 }}
                    >{isSaving ? 'Saving…' : 'Map'}</button>
                    <button
                      disabled={isSaving}
                      onClick={() => handleIgnore(row.id)}
                      title="Stop asking about this column name. You can restore it from the Ignored tab."
                      style={{
                        padding: '4px 10px', borderRadius: 8, fontSize: 12,
                        background: 'transparent', color: 'var(--color-text-light)',
                        border: '1px solid var(--color-border)', cursor: 'pointer',
                      }}
                    >Ignore</button>
                  </div>
                  {err && <div style={{ fontSize: 11, color: '#C0392B', marginTop: 6 }}>{err}</div>}
                </div>
              );
            })}
            {/* ── Ignored: undo an ignore, or map the name after all ─────────── */}
            {ignored.length > 0 && (
              <div style={{ marginTop: 20, paddingTop: 16, borderTop: '1px solid var(--color-border)' }}>
                <div style={{ fontSize: 12, fontWeight: 700, color: 'var(--color-text-dark)', marginBottom: 2 }}>
                  Ignored
                </div>
                <div style={{ fontSize: 11, color: 'var(--color-text-light)', marginBottom: 10, lineHeight: 1.5 }}>
                  Restore to move back to the list above, or map now.
                </div>
                {ignored.map(row => {
                  const key      = `ign_${row.id}`;
                  const isSaving = saving[key];
                  const err      = resolveErr[key];
                  return (
                    <div key={row.id} style={cardStyle}>
                      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', marginBottom: 6 }}>
                        <span style={{ fontFamily: 'monospace', fontSize: 13, fontWeight: 700, color: 'var(--color-navy)' }}>
                          {row.raw_name}
                        </span>
                        {row.data_family && (
                          <span style={{ fontSize: 10, fontWeight: 500, padding: '2px 7px', borderRadius: 8,
                            background: 'var(--color-surface-dark)', color: 'var(--color-text-med)' }}>{row.data_family}</span>
                        )}
                      </div>
                      <div style={{ fontSize: 11, color: 'var(--color-text-light)', marginBottom: 8 }}>
                        {row.station_name && <span>{row.station_name}</span>}
                        {row.source_file_name && <span style={{ marginLeft: 8, opacity: 0.7 }}>· {row.source_file_name}</span>}
                        {(row.resolved_by_name || row.resolved_at) && (
                          <div style={{ marginTop: 2 }}>
                            Ignored{row.resolved_by_name ? ` by ${row.resolved_by_name}` : ''}
                            {row.resolved_at ? ` on ${new Date(row.resolved_at).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' })}` : ''}
                          </div>
                        )}
                      </div>
                      <div style={{ display: 'flex', gap: 6, alignItems: 'center' }}>
                        <select
                          value={selected[row.id] || ''}
                          onChange={e => setSelected(s => ({ ...s, [row.id]: e.target.value }))}
                          style={{
                            flex: 1, fontSize: 12, padding: '4px 8px', borderRadius: 8,
                            border: '1.5px solid var(--color-border)', background: 'var(--color-surface)',
                            color: 'var(--color-text-dark)',
                          }}
                        >
                          <option value="">Select phenomenon…</option>
                          {phenomena.map(p => (
                            <option key={p.id} value={p.id}>{phenLabel(p)}</option>
                          ))}
                        </select>
                        <button
                          disabled={!selected[row.id] || isSaving}
                          onClick={() => handleMapIgnored(row.id)}
                          style={{ padding: '4px 12px', borderRadius: 8, fontSize: 12, fontWeight: 500, minWidth: 60, border: 'none',
                            background: selected[row.id] && !isSaving ? 'var(--color-navy)' : 'var(--color-border)',
                            color: selected[row.id] && !isSaving ? 'white' : 'var(--color-text-light)',
                            cursor: selected[row.id] && !isSaving ? 'pointer' : 'default' }}
                        >{isSaving ? 'Saving…' : 'Map'}</button>
                        <button
                          disabled={isSaving}
                          onClick={() => handleRestore(row.id)}
                          style={{ padding: '4px 10px', borderRadius: 8, fontSize: 12, background: 'transparent',
                            color: 'var(--color-text-dark)', border: '1px solid var(--color-border)', cursor: 'pointer' }}
                        >Restore</button>
                      </div>
                      {err && <div style={{ fontSize: 11, color: '#C0392B', marginTop: 6 }}>{err}</div>}
                    </div>
                  );
                })}
              </div>
            )}
          </>
        )}

        {/* ── Active Mappings tab ──────────────────────────────────────────── */}
        {!loading && !loadError && panelTab === 'active' && (
          <ActiveMappingsTable
            rows={active}
            onNodeChange={(row, node, val) => setNode(row, node, val)}
            onNodeSave={handleNodeSave}
            getNodeState={getNodeState}
            nodeEdits={nodeEdits}
            saving={saving}
            phenomena={phenomena}
            onReassign={updated => setActive(a => a.map(r => r.id === updated.id ? { ...r, phenomenon_name: updated.phenomenon_name, phenomenon_id: updated.phenomenon_id } : r))}
            onIgnore={id => setActive(a => a.filter(r => r.id !== id))}
            canEdit={user?.role === 'data_manager'}
          />
        )}

        {/* ── Phenomena tab ────────────────────────────────────────────────── */}
        {!loading && !loadError && panelTab === 'phenomena' && (
          <PhenomenaTable
            rows={phenomena}
            canManage={!!user?.isAdmin && user?.role === 'data_manager'}
            onAdd={row => setPhenomena(prev => [...prev, row])}
            onEdit={row => setPhenomena(prev => prev.map(p => p.id === row.id ? row : p))}
          />
        )}
      </div>
    </div>
  );
}

// ── Dashboard shell ───────────────────────────────────────────────────────────

// History, Stations, Field, Data and Errors show the chosen stream only.
// Pheno, Queue and Analytics are network-wide: they show every stream. Users is in the profile menu.
const TABS = [
  { id: 'history',  label: 'History',  icon: '≡' },
  { id: 'stations', label: 'Stations', icon: '⊞' },
  { id: 'field',    label: 'Field',    icon: '⊕' },
  { id: 'columns',  label: 'Pheno',    icon: '⌗' },
  { id: 'data',     label: 'Data',     icon: '≀' },
  { id: 'queue',    label: 'Queue',    icon: '▤' },
  { id: 'errors',   label: 'Errors',   icon: '⚠' },
  { id: 'analytics', label: 'Analytics', icon: '▥', admin: true },
];

export default function ManagerDashboard() {
  const auth = useAuth();
  const isAdmin = !!auth?.isAdmin;
  const { landing } = useStream();
  // Tabs tagged `admin` are for data managers with admin privileges; the API enforces the same rule
  const visibleTabs = TABS.filter(t => !t.admin || isAdmin);
  const home = 'history';
  // Home can open a tab directly (Needs attention); the own visit and station start go through Field
  const [activeTab,        setActiveTab]        = useState(
    visibleTabs.some(t => t.id === landing?.tab) ? landing.tab : landing ? 'field' : home);
  const outbox = useOutboxStatus();
  const hasDraft = useHasDraft(auth?.id);
  const [pendingColCount,  setPendingColCount]  = useState(null);
  const errorCount = useErrorCount(activeTab);
  // A visit opened from Analytics → Oversight; forgotten once History is left
  const [openVisitId, setOpenVisitId] = useState(null);
  const [analyticsPlace, setAnalyticsPlace] = useState(null);   // where Analytics was, so coming back reopens it
  const [shownTab, setShownTab] = useState(activeTab);
  if (shownTab !== activeTab) {
    setShownTab(activeTab);
    if (activeTab !== 'history' && openVisitId) setOpenVisitId(null);
  }

  useEffect(() => {
    getPendingColumnMappings()
      .then(rows => setPendingColCount(rows.length))
      .catch(() => {});
  }, []);

  return (
    <div className="flex flex-col min-h-dvh app-layout">
      {activeTab === 'history'  && (
        <div className="flex flex-col flex-1 overflow-hidden">
          <header className="bg-navy h-14 flex items-center px-4 shrink-0">
            <div className="w-10" />
            <HeaderTitle title="History" />
            <ProfileButton />
          </header>
          <div className="flex-1 flex flex-col overflow-hidden w-full max-w-[var(--max-width)] mx-auto">
            <HistoryTab defaultScope="all" onGoToColumns={() => setActiveTab('columns')} initialStatus={landing?.status ?? 'all'} initialVisitId={openVisitId ?? landing?.visitId ?? null} />
          </div>
        </div>
      )}
      {activeTab === 'stations' && <StationRegistry />}
      {activeTab === 'queue'    && <SyncQueue />}
      {activeTab === 'errors'   && <ErrorsTab />}
      {activeTab === 'columns'  && <PhenoStandardPanel onCountChange={setPendingColCount} onGoToField={() => setActiveTab('field')} />}
      {activeTab === 'data'     && <DataTab />}
      {activeTab === 'analytics' && isAdmin && <AnalyticsTab initialSection={landing?.section ?? 'summary'} place={analyticsPlace} onPlace={setAnalyticsPlace} onOpenVisit={id => { setOpenVisitId(id); setActiveTab('history'); }} onOpenTab={setActiveTab} />}
      {activeTab === 'field'    && <FieldApp embedded={true} onLanding={() => setActiveTab(home)} onGoToColumns={() => setActiveTab('columns')} onUnmappedDetected={() => getPendingColumnMappings().then(r => setPendingColCount(r.length)).catch(() => {})} />}

      <nav className="bottom-tab-bar shrink-0">
        <div className="sidebar-brand">
          <span style={{ fontSize: '22px' }}>🛰</span>
          <div>
            <div style={{ fontSize: '13px', fontWeight: '700', color: 'var(--color-navy)' }}>SAEON FDS</div>
            <div style={{ fontSize: '10px', color: 'var(--color-text-light)' }}>Field Data System</div>
          </div>
        </div>
        <HomeNavButton />
        {visibleTabs.map(tab => (
          <button
            key={tab.id}
            onClick={() => setActiveTab(tab.id)}
            data-active={activeTab === tab.id ? 'true' : undefined}
            className="tab-btn"
            style={{ position: 'relative' }}
          >
            <span className="tab-icon">{tab.icon}</span>
            <span>{tab.label}</span>
            {tab.id === 'queue' && outbox.queued + outbox.failed > 0 && (
              <span style={{
                position: 'absolute', top: 4, right: 4,
                background: outbox.failed > 0 ? '#C62828' : '#E65100', color: 'white',
                fontSize: 9, fontWeight: 500, lineHeight: 1,
                padding: '2px 4px', borderRadius: 8,
                minWidth: 14, textAlign: 'center' }}>
                {outbox.queued + outbox.failed}
              </span>
            )}
            {tab.id === 'field' && hasDraft && (
              <span title="Visit in progress" style={{
                position: 'absolute', top: 4, right: 4,
                background: '#C62828', color: 'white',
                fontSize: 9, fontWeight: 500, lineHeight: 1,
                padding: '2px 4px', borderRadius: 8,
                minWidth: 14, textAlign: 'center' }}>1</span>
            )}
            {tab.id === 'errors' && errorCount > 0 && (
              <span title="Files that failed to read" style={{
                position: 'absolute', top: 4, right: 4,
                background: '#C62828', color: 'white',
                fontSize: 9, fontWeight: 500, lineHeight: 1,
                padding: '2px 4px', borderRadius: 8,
                minWidth: 14, textAlign: 'center' }}>
                {errorCount}
              </span>
            )}
            {tab.id === 'columns' && pendingColCount > 0 && (
              <span style={{
                position: 'absolute', top: 4, right: 4,
                background: '#C62828', color: 'white',
                fontSize: 9, fontWeight: 500, lineHeight: 1,
                padding: '2px 4px', borderRadius: 8,
                minWidth: 14, textAlign: 'center' }}>
                {pendingColCount}
              </span>
            )}
          </button>
        ))}
      </nav>
    </div>
  );
}
