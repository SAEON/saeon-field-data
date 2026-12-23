import { useState, useEffect, useCallback } from 'react';
import { useStations } from '../hooks/useStations.js';
import { getMyVisitCount, getStationLoggerSnapshots, getVisits } from '../services/api.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useOnReconnect } from '../hooks/useOnReconnect.js';
import ProfileButton from '../auth/ProfileSheet.jsx';
import { useStream } from '../stream/StreamContext.jsx';
import StationProgram from '../components/StationProgram.jsx';
import { stationStatus, isLate } from '../streams.js';

// Overdue and due soon follow each station's own visit interval (shared rule in streams.js)
const stationLate = s => isLate(stationStatus(s));

function daysSince(isoDate) {
  if (!isoDate) return Infinity;
  return (Date.now() - new Date(isoDate).getTime()) / (1000 * 60 * 60 * 24);
}

function lastVisitLabel(isoDate) {
  if (!isoDate) return 'Never visited';
  const days = daysSince(isoDate);
  if (days < 1)  return 'Today';
  if (days < 7)  return `${Math.floor(days)}d ago`;
  if (days < 30) return `${Math.floor(days / 7)}w ago`;
  if (days < 365) return `${Math.floor(days / 30)} month${Math.floor(days / 30) !== 1 ? 's' : ''} ago`;
  return `${Math.floor(days / 365)}y ago`;
}

function statusDotClass(station) {
  const status = stationStatus(station);
  if (status === 'Never visited') return 'dot-never';
  if (status === 'Current')       return 'dot-ok';
  if (status === 'Due soon')      return 'dot-warning';
  return 'dot-overdue';
}

const FAMILY_ICONS = {
  rainfall:    '≀',
  groundwater: '⊥',
  met:         '△',
};

const FAMILY_LABELS = {
  rainfall:    'Rainfall',
  groundwater: 'Groundwater',
  met:         'Meteorological',
  overdue:     'Overdue',
};

export default function SelectStation({ onStartVisit, hasDraft, draftStation, onResumeDraft, initialSelectedId = null,
                                        currentDraftId = null, onResumeServerDraft, keptDrafts = [], onResumeKept, onRemoveDraft }) {
  const { stations: allStations, loading } = useStations();
  const { family, label: streamLabel } = useStream();
  const auth = useAuth();

  // Your visits that are still drafts on the server, e.g. started on another phone or browser
  const [serverDrafts, setServerDrafts] = useState([]);
  const userId    = auth?.id;
  const canResume = !!onResumeServerDraft;
  const loadDrafts = useCallback(() => {
    if (!userId || !canResume) return;
    getVisits({ status: 'draft', technician_id: userId })
      .then(v => setServerDrafts((v || []).filter(d => d.technician_id == null || d.technician_id === userId)))
      .catch(() => {});
  }, [userId, canResume]);
  useEffect(() => { loadDrafts(); }, [loadDrafts, currentDraftId]);
  useOnReconnect(loadDrafts);
  // Draft the user asked to remove (confirmed in a sheet first): { key } or { visitId }, plus its station name
  const [toRemove, setToRemove] = useState(null);
  const [removing, setRemoving] = useState(false);
  const [removedIds, setRemovedIds] = useState(() => new Set());   // hide at once, even before the server list refreshes
  async function confirmRemove() {
    setRemoving(true);
    try {
      await onRemoveDraft?.({ key: toRemove.key, visitId: toRemove.visitId });
      // hide its server copy too (a kept draft is also in the server's list until the removal reaches it)
      setRemovedIds(prev => new Set(prev).add(String(toRemove.hideId)));
      loadDrafts();
    } finally {
      setRemoving(false);
      setToRemove(null);
    }
  }

  // Visits kept for later on this device (resume with no connection). The server's copy of the same visit is
  // left out of the list below: the device copy holds changes the server may not have yet.
  const kept = keptDrafts.filter(d => !family || d.station?.data_family === family);
  const keptIds = new Set(keptDrafts.map(d => String(d.visitId)));
  const unfinished = serverDrafts.filter(d =>
    String(d.id) !== String(currentDraftId) && !keptIds.has(String(d.id)) && !removedIds.has(String(d.id)) && (!family || d.data_family === family));
  // Inside a stream, only that stream's stations
  const stations = family ? allStations.filter(s => s.data_family === family) : allStations;

  const [query,           setQuery]           = useState('');
  const [filter,          setFilter]          = useState('all');
  const [selectedId,      setSelectedId]      = useState(initialSelectedId);
  const [myVisits,        setMyVisits]        = useState(null);
  const [loggerSnapshots, setLoggerSnapshots] = useState({});

  const [visitsChecked, setVisitsChecked] = useState(false);

  const loadCounts = useCallback(() => {
    getMyVisitCount(family)
      .then(n => setMyVisits(n))
      .catch(() => {})
      .finally(() => setVisitsChecked(true));
    getStationLoggerSnapshots()
      .then(setLoggerSnapshots)
      .catch(() => {});
  }, [family]);

  useEffect(() => { loadCounts(); }, [loadCounts]);
  useOnReconnect(loadCounts);     // fill in again as soon as the connection is back

  const overdueCount = stations.filter(stationLate).length;

  const filtered = stations
    .filter(s => {
      const q      = query.toLowerCase();
      const matchQ = s.display_name.toLowerCase().includes(q) ||
                     (s.region || '').toLowerCase().includes(q);
      const matchF = filter === 'all'      ? true :
                     filter === 'overdue'  ? stationLate(s) :
                     s.data_family === filter;
      return matchQ && matchF;
    })
    .sort((a, b) => a.display_name.localeCompare(b.display_name));

  const selectedStation = stations.find(s => s.id === selectedId);

  function handleStart() {
    if (!selectedStation) return;
    onStartVisit(selectedStation);
  }

  return (
    <div className="flex flex-col min-h-dvh max-w-[var(--max-width)] mx-auto w-full bg-surface">

      {/* ── Custom app bar — no step counter on Screen 1 ─────────── */}
      <header className="bg-navy px-5 pt-2 pb-4 flex items-center justify-between shrink-0">
        <div className="flex items-center gap-2.5">
          <div className="nav-icon nav-icon--logo">🛰</div>
          <div>
            <div className="text-white font-bold text-base tracking-wide">SAEON FDS</div>
            <div className="text-white/40 text-[10px] mt-0.5">Field Data System</div>
          </div>
        </div>

        <div className="flex items-center gap-2 min-w-0">
          {streamLabel && (
            <span className="text-white text-[12px] font-medium px-2.5 py-1 rounded-full truncate"
              style={{ background: 'rgba(255,255,255,0.12)', border: '1px solid rgba(255,255,255,0.2)' }}>
              {streamLabel}
            </span>
          )}
          <ProfileButton />
        </div>
      </header>

      {/* ── Summary strip ─────────────────────────────────────────── */}
      <div className="bg-navy px-5 pb-4 flex gap-2.5 shrink-0" style={{ borderBottom: '1px solid rgba(255,255,255,0.06)' }}>
        <div className="stat-tile">
          <div className="text-lg font-bold text-white/90">{loading ? '…' : stations.length}</div>
          <div className="text-[10px] text-white/40 mt-0.5">Stations</div>
        </div>
        <div className="stat-tile">
          <div className={`text-lg font-bold ${overdueCount > 0 ? 'text-warning' : 'text-white/90'}`}>
            {loading ? '…' : overdueCount}
          </div>
          <div className="text-[10px] text-white/40 mt-0.5">Overdue</div>
        </div>
        <div className="stat-tile">
          <div className="text-lg font-bold text-white/90">{myVisits ?? (visitsChecked ? '–' : '…')}</div>
          <div className="text-[10px] text-white/40 mt-0.5">My visits</div>
        </div>
      </div>

      {/* ── Active draft banner ───────────────────────────────────── */}
      {hasDraft && draftStation && (
        <div className="px-4 pt-3 pb-1 shrink-0">
          <button onClick={onResumeDraft} className="resume-card">
            <div className="text-left">
              <div className="text-[10px] font-medium text-blue mb-0.5">
                Draft in progress
              </div>
              <div className="text-[14px] font-bold text-text-dark leading-tight">
                {draftStation.display_name}
              </div>
              <div className="text-[11px] text-text-light mt-0.5">
                Tap to continue — or select a new station below
              </div>
            </div>
            <span className="resume-btn">Resume →</span>
          </button>
        </div>
      )}

      {kept.length > 0 && (
        <div className="px-4 pt-3 pb-1 shrink-0">
          <div className="text-[10px] font-medium text-text-light mb-1.5">Current drafts</div>
          <div className="flex flex-col gap-1.5">
            {kept.map(d => {
              const keptAt = d.keptAt ? new Date(d.keptAt).toLocaleString('en-ZA', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
              return (
                <div key={d.key} className="station-card" style={{ padding: '8px 12px', gap: 10, borderRadius: 12, cursor: 'default' }}>
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-text-dark truncate" style={{ fontSize: 12 }}>{d.station?.display_name}</div>
                    <div className="text-[10px] text-text-light mt-0.5">Saved {keptAt}</div>
                  </div>
                  {onRemoveDraft && (
                    <button onClick={() => setToRemove({ key: d.key, hideId: d.visitId, name: d.station?.display_name })} className="remove-btn shrink-0">Remove</button>
                  )}
                  <button onClick={() => onResumeKept(d.key)} className="resume-btn shrink-0">Resume →</button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {unfinished.length > 0 && (
        <div className="px-4 pt-3 pb-1 shrink-0">
          <div className="text-[10px] font-medium text-text-light mb-1.5">
            Your unfinished visits
          </div>
          <div className="flex flex-col gap-1.5">
            {unfinished.map(d => {
              const station = allStations.find(s => s.id === d.station_id)
                || { id: d.station_id, display_name: d.station_display_name, data_family: d.data_family };
              const started = new Date(d.visited_at).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric' });
              return (
                <div key={d.id} className="station-card" style={{ padding: '8px 12px', gap: 10, borderRadius: 12, cursor: 'default' }}>
                  <div className="flex-1 min-w-0">
                    <div className="font-medium text-text-dark truncate" style={{ fontSize: 12 }}>{d.station_display_name}</div>
                    <div className="text-[10px] text-text-light mt-0.5">
                      Started {started} · {d.reading_count ?? 0} reading{d.reading_count === 1 ? '' : 's'} · {d.file_count ?? 0} file{d.file_count === 1 ? '' : 's'}
                    </div>
                  </div>
                  {onRemoveDraft && (
                    <button onClick={() => setToRemove({ visitId: d.id, hideId: d.id, name: d.station_display_name })} className="remove-btn shrink-0">Remove</button>
                  )}
                  <button onClick={() => onResumeServerDraft(d, station)} className="resume-btn shrink-0">
                    Resume →
                  </button>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* ── Search ────────────────────────────────────────────────── */}
      <div className="px-4 pt-3.5 pb-1.5 shrink-0">
        <div className="relative flex items-center">
          <span className="absolute left-3.5 text-text-light pointer-events-none">⌕</span>
          <input
            className="search-input"
            style={{ height: 38, fontSize: 13, borderRadius: 10 }}
            value={query}
            onChange={e => setQuery(e.target.value)}
            placeholder="Search by station or region…"
          />
          {query && (
            <button
              onClick={() => setQuery('')}
              className="absolute right-3 w-[22px] h-[22px] rounded-full bg-surface-dark text-text-med text-[11px] border-none flex items-center justify-center"
              style={{ fontSize: 11 }}
            >
              ✕
            </button>
          )}
        </div>
      </div>

      {/* ── Filter chips ──────────────────────────────────────────── */}
      <div className="flex items-center px-4 py-2 gap-1.5 overflow-x-auto shrink-0">
        {(family ? ['all', 'overdue'] : ['all', 'rainfall', 'groundwater', 'met', 'overdue']).map(f => (
          <button
            key={f}
            data-family={f}
            data-active={filter === f ? 'true' : undefined}
            onClick={() => setFilter(f)}
            className="filter-chip"
            style={{ height: 26, fontSize: 10, padding: '0 10px' }}
          >
            {f === 'overdue' && <span>⚠</span>}
            {f !== 'all' && f !== 'overdue' && <span>{FAMILY_ICONS[f]}</span>}
            {f === 'all' ? 'All' : f === 'overdue' ? 'Overdue' : FAMILY_LABELS[f]}
          </button>
        ))}
      </div>

      {/* Results count */}
      <div className="px-4 pb-2 text-[11px] text-text-light font-medium shrink-0">
        {loading
          ? 'Loading stations…'
          : `${filtered.length} station${filtered.length !== 1 ? 's' : ''}`}
        {filter !== 'all' && ` · ${filter === 'overdue' ? 'Overdue' : FAMILY_LABELS[filter]}`}
        {query && ` · "${query}"`}
      </div>

      {/* ── Start visit CTA ───────────────────────────────────────── */}
      {selectedId && (
        <div className="px-4 pb-3 shrink-0">
          <button onClick={handleStart} className="cta-btn">
            Start Visit
            <span className="text-lg">→</span>
          </button>
          {(selectedStation?.data_family === 'met' || selectedStation?.data_family === 'groundwater') && (
            <StationProgram key={selectedStation.id} station={selectedStation} />
          )}
        </div>
      )}

      {/* ── Station list ──────────────────────────────────────────── */}
      <div className="station-list flex-1 px-4 flex flex-col gap-1.5">
        {filtered.map(s => (
          <div
            key={s.id}
            data-family={s.data_family}
            data-selected={selectedId === s.id ? 'true' : undefined}
            onClick={() => setSelectedId(prev => prev === s.id ? null : s.id)}
            className="station-card"
            style={{ padding: '8px 12px', gap: 10, borderRadius: 12 }}
          >
            <div className="flex-1 min-w-0">
              <div className="font-medium text-text-dark truncate flex items-center gap-1.5" style={{ fontSize: 12 }}>
                {s.display_name}
                {s.data_family === 'groundwater' && (
                  <span className="shrink-0 text-[9px] font-medium px-1.5 py-0.5 rounded"
                    style={{ background: 'var(--color-surface)', color: 'var(--color-text-light)', border: '1px solid var(--color-border)' }}>
                    {s.is_barologger ? 'Barologger' : 'Level logger'}
                  </span>
                )}
              </div>
              <div className={`text-[10px] mt-0.5 flex items-center gap-1 ${stationLate(s) ? 'text-warning' : 'text-text-light'}`}>
                {stationLate(s) && <span>⚠</span>}
                {s.region && <span>{s.region}</span>}
                {s.region && <span>·</span>}
                <span>Last: {lastVisitLabel(s.last_visited_at)}</span>
              </div>
              {loggerSnapshots[s.id] && (
                <div className="flex items-center gap-2 mt-0.5 text-[10px] text-text-light" title="Last logger reading">
                  {loggerSnapshots[s.id].last_temp_c != null && (
                    <span>🌡 <span className="font-medium text-text-dark">{loggerSnapshots[s.id].last_temp_c}°C</span></span>
                  )}
                  {loggerSnapshots[s.id].last_batt_v != null && (
                    <span>🔋 <span className="font-medium text-text-dark">{loggerSnapshots[s.id].last_batt_v} V</span></span>
                  )}
                </div>
              )}
            </div>

            <div className="flex flex-col items-center gap-1 shrink-0">
              <div className={`status-dot ${statusDotClass(s)}`} />
              <span className={`${selectedId === s.id ? 'text-blue' : 'text-border'}`} style={{ fontSize: 14, lineHeight: 1 }}>›</span>
            </div>
          </div>
        ))}

        {!loading && filtered.length === 0 && (
          <div className="text-center py-12 text-text-light text-sm">
            No stations match your search.
          </div>
        )}

        <div className="h-4" />
      </div>

      {/* Remove a draft: same wording and look as Cancel visit. Tap outside to go back. */}
      {toRemove && (
        <div className="back-sheet-overlay" onClick={e => e.target === e.currentTarget && !removing && setToRemove(null)}>
          <div className="back-sheet">
            <div className="text-[15px] font-bold text-text-dark mb-1.5">
              Remove this draft?
            </div>
            <div className="text-[13px] text-text-light mb-5 leading-relaxed">
              The draft visit for <strong>{toRemove.name}</strong> will be permanently deleted — including any uploaded files and readings. This cannot be undone.
            </div>
            <div className="flex gap-2.5">
              <button onClick={() => setToRemove(null)} disabled={removing}
                className="flex-1 h-12 border-[1.5px] border-border rounded-xl bg-white text-text-med text-sm font-medium">
                Keep draft
              </button>
              <button onClick={confirmRemove} disabled={removing}
                className="flex-1 h-12 border-none rounded-xl text-white text-sm font-medium"
                style={{ background: 'var(--color-error)' }}>
                {removing ? 'Removing…' : 'Remove'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
