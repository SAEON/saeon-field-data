// HistoryTab — visit history with scope toggle (all/mine), status filters, overdue view,
// and oversight actions (notes edit, reparse, assign) for lead/manager roles.
import ReplaceFileButton from '../components/ReplaceFileButton.jsx';
import { waitForFile } from '../utils/waitForFile.js';
import { calculationName } from '../utils/calculation.js';
import { assignableUsers, matchesPerson } from '../utils/assignable.js';
import { useState, useEffect, useRef, useCallback } from 'react';
import { useOnReconnect } from '../hooks/useOnReconnect.js';
import {
  getVisits, getVisit, uploadFile, getStationRainfall,
  getUsers, getOverdueStations, assignVisit, addVisitFollowupNote, updateVisitFollowupNote, reparseFile, updateStation, getStationSensorHistory,
  deleteFile, confirmFileStation,
} from '../services/api.js';
import { MISMATCH_LEAD } from '../utils/fileIdentity.js';
import { checkPickedFiles } from '../utils/pickedFiles.js';
import NoticeSheet from '../components/NoticeSheet.jsx';
import { parseMaintType, maintFieldLabel, maintValueLabel } from '../utils/sensorMaintenance.js';
import { sensorName } from '../utils/sensorIdentity.js';
import { useAuth } from '../auth/AuthContext.jsx';
import { useStream } from '../stream/StreamContext.jsx';
import BackButton from '../components/BackButton.jsx';

const ADD_FILE_WINDOW_DAYS = 7;

// Visit notes are stored as "• Site access: No issues · • Equipment: All good" (the visit form reads
// that format back), so split them into separate items for display.
function noteItems(notes) {
  if (!notes) return [];
  return notes.split(/\s+·\s+(?=•)/).map(n => n.replace(/^•\s*/, '').trim()).filter(Boolean);
}

// Short form for the key facts at the top of the visit sheet
function rainfallPendingShort(files) {
  if (files.length === 0) return 'No logger file';
  if (files.some(f => f.parse_status === 'parsed')) return 'Loading…';
  if (files.every(f => f.parse_status === 'error')) return 'File not read';
  return 'Processing…';
}

// A titled section of the visit sheet, with an optional action on the right and a hint below the title
function DetailSection({ title, action, hint, children }) {
  return (
    <section>
      <div className="flex items-center justify-between mb-1.5 px-1">
        <h3 className="text-[12px] font-medium text-text-med m-0">{title}</h3>
        {action || null}
      </div>
      {hint && <div className="text-[11px] text-text-light mb-1.5 px-1">{hint}</div>}
      {children}
    </section>
  );
}

const OVERSIGHT_ROLES = new Set(['technician_lead', 'data_manager']);

function daysSince(isoDate) {
  return (Date.now() - new Date(isoDate).getTime()) / (1000 * 60 * 60 * 24);
}

// Long logger program names are cut in the middle so the start and the date/version at the end stay visible
function shortProgram(name, max = 32) {
  if (!name || name.length <= max) return name;
  const keep = Math.floor((max - 1) / 2);
  return `${name.slice(0, keep)}…${name.slice(-keep)}`;
}

function fmtDate(iso) {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric' });
}

function fmtDateTime(iso) {
  if (!iso) return '—';
  const d = new Date(iso);
  return `${d.toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric' })} at ${d.toLocaleTimeString('en-ZA', { hour: '2-digit', minute: '2-digit' })}`;
}

// ── Lookup tables ─────────────────────────────────────────────────────────────

const FAMILY_CONFIG = {
  rainfall:    { label: 'Rainfall',       icon: '≀', color: '#1565C0', bg: '#EBF2FB', border: '#3B7DD8' },
  groundwater: { label: 'Groundwater',    icon: '⊥', color: '#00695C', bg: '#E0F2F1', border: '#00695C' },
  met:         { label: 'Meteorological', icon: '△', color: '#2E7D32', bg: '#E8F5E9', border: '#2E7D32' },
};

const READING_META = {
  dipper_depth:           { label: 'Dipper depth',          unit: 'm'  },
  dipper_time:            { label: 'Time of measurement',   unit: ''   },
  dipper_not_taken:       { label: 'No dipper reading',     unit: ''   },
  file_downloaded:        { label: 'File downloaded',       unit: ''   },
  water_colour:           { label: 'Water colour',          unit: ''   },
  battery_voltage:        { label: 'Battery level',         unit: '%'  },
  overall_site_condition: { label: 'Site condition',        unit: ''   },
  gauge_condition:        { label: 'Raingauge condition',   unit: ''   },
  gauge_reading:          { label: 'Rainfall in gauge',     unit: 'mm' },
  last_emptied:           { label: 'Gauge last checked',    unit: ''   },
  met_activities:         { label: 'Purpose of visit',      unit: ''   },
  solar_panel_capacity_w:       { label: 'Solar panel capacity',                     unit: 'W'  },
  solar_panel_voltage:          { label: 'Solar panel voltage (open circuit)',       unit: 'V'  },
  charge_controller_model:      { label: 'Charge controller model',                  unit: ''   },
  charge_controller_voltage:    { label: 'Charge controller output voltage',         unit: 'V'  },
  charge_controller_condition:  { label: 'Charge controller condition',              unit: ''   },
  battery_capacity_ah:          { label: 'Battery capacity',                         unit: 'Ah' },
  battery_voltage_disconnected: { label: 'Battery voltage (controller disconnected)', unit: 'V' },
  battery_voltage_connected:    { label: 'Battery voltage (controller connected)',    unit: 'V' },
  cables_condition:             { label: 'Cables intact',                            unit: ''   },
  pyranometer_clean:      { label: 'Pyranometer clean',     unit: ''   },
  anemometer_spinning:    { label: 'Anemometer spinning',   unit: ''   },
  rain_gauge_clear:       { label: 'Rain gauge clear',      unit: ''   },
  wind_vane:              { label: 'Wind vane readable',    unit: ''   },
  logger_screen:          { label: 'Logger screen reading', unit: ''   },
  raining:                { label: 'Was it raining',        unit: ''   },
  no_rainfall_confirmed:  { label: 'No rainfall confirmed', unit: ''   },
  event_type:             { label: 'Visit activity',        unit: ''   },
  event_problem_notes:    { label: 'Problem description',   unit: ''   },
  did_tip:                { label: 'Tipped bucket',         unit: ''   },
  memory_used_pct:        { label: 'Logger memory used',    unit: '%'  },
};

const REQUIRED_PER_FAMILY = {
  rainfall:    ['event_type', 'gauge_condition'],
  groundwater: ['dipper_depth', 'dipper_time', 'dipper_not_taken'],
  met:         ['met_activities'],
};

const EVENT_TYPE_LABELS = {
  logger_download: 'Logger download', logger_maintenance: 'Logger maintenance',
  logger_missing: 'Logger missing', logger_deploy: 'Logger deployed',
  logger_decommission: 'Logger decommissioned', logger_program: 'Logger programmed',
  logger_stopped: 'Logger stopped', raingauge_maintenance: 'Raingauge maintenance',
  raingauge_download: 'Raingauge download', raingauge_missing: 'Raingauge missing',
  raingauge_deploy: 'Raingauge deployed', raingauge_decommission: 'Raingauge decommissioned',
  raingauge_calibrate: 'Raingauge calibration', raingauge_calibration_check: 'Calibration check',
  pseudo_events: 'Non-rainfall water entry',
  download: 'Download', maintenance: 'Maintenance',
  calibration_check: 'Calibration check', instrument_change: 'Instrument change',
};

// Dates in readings (e.g. when the gauge was last checked) are stored as ISO text. Any value that looks
// like one is shown in local time: "02 Sept 2026, 00:00", or "02 Sept 2026" when there is no time.
const ISO_DATE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
function formatIfDate(text) {
  if (typeof text !== 'string' || !ISO_DATE.test(text.trim())) return text;
  const hasTime = text.length > 10;
  const d = new Date(hasTime ? text : `${text}T00:00:00`);
  if (isNaN(d)) return text;
  return hasTime
    ? d.toLocaleString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' })
    : d.toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' });
}

function readingValue(r) {
  if (r.value_numeric != null) {
    const meta = READING_META[r.reading_type];
    // A logger's battery is always a percentage, even on older entries saved with the unit "V"
    const unit = r.reading_type === 'battery_voltage' ? '%' : (r.unit || meta?.unit || '');
    return unit ? `${r.value_numeric} ${unit}` : String(r.value_numeric);
  }
  const text = r.value_text ?? '';
  if (text.startsWith('[')) {
    try {
      const arr = JSON.parse(text);
      if (Array.isArray(arr)) {
        const isActivity = r.reading_type === 'logger_activities' || r.reading_type === 'raingauge_activities' || r.reading_type === 'met_activities';
        return arr.map(v => isActivity ? (EVENT_TYPE_LABELS[v] || v) : v).join(', ') || '—';
      }
    } catch {}
  }
  if (ISO_DATE.test(text.trim())) return formatIfDate(text);
  if (r.reading_type === 'raining') return text === 'true' ? 'Yes' : 'No';
  if (r.reading_type === 'no_rainfall_confirmed') return 'Confirmed';
  if (r.reading_type === 'event_type') return EVENT_TYPE_LABELS[text] || text;
  if (r.reading_type === 'did_tip') return text === 'yes' ? 'Yes' : 'No';
  return text || '—';
}

// ── Assign visit sheet ────────────────────────────────────────────────────────

function AssignVisitSheet({ visit, technicians, onClose, onAssigned }) {
  const [selected, setSelected] = useState(visit.assigned_technician_id ?? '');
  const [search,   setSearch]   = useState('');
  const [saving,   setSaving]   = useState(false);
  const [error,    setError]    = useState(null);

  const filtered = search.trim()
    ? technicians.filter(t => matchesPerson(t, search))
    : [];

  async function handleSave() {
    setSaving(true); setError(null);
    try {
      await assignVisit(visit.id, selected || null);
      onAssigned(visit.id, selected || null);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="back-sheet-overlay">
      <div className="back-sheet">
        <div className="text-[14px] font-bold text-text-dark mb-1">Assign visit</div>
        <div className="text-[12px] text-text-light mb-3">
          {visit.station_display_name} · {fmtDate(visit.visited_at)}
        </div>
        <input
          type="text" placeholder="Search by name or email…" value={search}
          onChange={e => setSearch(e.target.value)} autoFocus
          className="w-full h-10 px-3 rounded-xl border border-border bg-white text-[13px] text-text-dark mb-2" style={{ fontSize: 13 }}
        />
        <div className="flex flex-col gap-2 mb-4 max-h-52 overflow-y-auto">
          <button onClick={() => setSelected('')} className="text-left px-3 py-2.5 rounded-xl border text-[13px]"
            style={{ fontSize: 13, borderColor: !selected ? 'var(--color-navy)' : 'var(--color-border)', background: !selected ? '#EAF0FB' : 'white', fontWeight: !selected ? 600 : 400 }}>
            Unassigned
          </button>
          {filtered.map(t => (
            <button key={t.id} onClick={() => setSelected(t.id)} className="text-left px-3 py-2.5 rounded-xl border text-[13px]"
              style={{ fontSize: 13, borderColor: selected === t.id ? 'var(--color-navy)' : 'var(--color-border)', background: selected === t.id ? '#EAF0FB' : 'white', fontWeight: selected === t.id ? 600 : 400 }}>
              <div>{t.full_name}</div>
              <div style={{ fontSize: 11, color: 'var(--color-text-light)' }}>{t.email}</div>
            </button>
          ))}
          {!search.trim() && (
            <div className="text-center text-[13px] text-text-light py-3">Type a name or email to search</div>
          )}
          {search.trim() && filtered.length === 0 && (
            <div className="text-center text-[13px] text-text-light py-2">No matches.</div>
          )}
        </div>
        {error && <div className="text-[12px] text-error mb-3">{error}</div>}
        <div className="flex gap-2.5">
          <button onClick={onClose} disabled={saving}
            className="flex-1 h-12 border-[1.5px] border-border rounded-xl bg-white text-text-med text-sm font-medium" style={{ fontSize: 13 }}>
            Cancel
          </button>
          <button onClick={handleSave} disabled={saving}
            className="flex-1 h-12 rounded-xl bg-navy text-white text-sm font-medium border-none" style={{ fontSize: 13 }}>
            {saving ? 'Saving…' : 'Assign'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Assign station sheet (overdue mode) ───────────────────────────────────────

function AssignStationSheet({ station, technicians, onClose, onAssigned }) {
  const [selected, setSelected] = useState(station.assigned_technician_id ?? '');
  const [search,   setSearch]   = useState('');
  const [saving,   setSaving]   = useState(false);
  const [error,    setError]    = useState(null);

  const filtered = search.trim()
    ? technicians.filter(t => matchesPerson(t, search))
    : [];

  async function handleSave() {
    setSaving(true); setError(null);
    try {
      await updateStation(station.id, { assigned_technician_id: selected || null });
      onAssigned(station.id, selected || null);
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="back-sheet-overlay">
      <div className="back-sheet">
        <div className="text-[14px] font-bold text-text-dark mb-1">Assign technician</div>
        <div className="text-[12px] text-text-light mb-3">{station.display_name}</div>
        <input
          type="text" placeholder="Search by name or email…" value={search}
          onChange={e => setSearch(e.target.value)} autoFocus
          className="w-full h-10 px-3 rounded-xl border border-border bg-white text-[13px] text-text-dark mb-2" style={{ fontSize: 13 }}
        />
        <div className="flex flex-col gap-2 mb-4 max-h-52 overflow-y-auto">
          <button onClick={() => setSelected('')} className="text-left px-3 py-2.5 rounded-xl border text-[13px]"
            style={{ fontSize: 13, borderColor: selected === '' ? 'var(--color-navy)' : 'var(--color-border)', background: selected === '' ? '#EAF0FB' : 'white', fontWeight: selected === '' ? 600 : 400 }}>
            Unassigned
          </button>
          {filtered.map(t => (
            <button key={t.id} onClick={() => setSelected(t.id)} className="text-left px-3 py-2.5 rounded-xl border text-[13px]"
              style={{ fontSize: 13, borderColor: selected === t.id ? 'var(--color-navy)' : 'var(--color-border)', background: selected === t.id ? '#EAF0FB' : 'white', fontWeight: selected === t.id ? 600 : 400 }}>
              <div>{t.full_name}</div>
              <div style={{ fontSize: 11, color: 'var(--color-text-light)' }}>{t.email}</div>
            </button>
          ))}
          {!search.trim() && (
            <div className="text-center text-[13px] text-text-light py-3">Type a name or email to search</div>
          )}
          {search.trim() && filtered.length === 0 && (
            <div className="text-center text-[13px] text-text-light py-2">No matches.</div>
          )}
        </div>
        {error && <div className="text-[12px] text-error mb-3">{error}</div>}
        <div className="flex gap-2.5">
          <button onClick={onClose} disabled={saving}
            className="flex-1 h-12 border-[1.5px] border-border rounded-xl bg-white text-text-med text-sm font-medium" style={{ fontSize: 13 }}>
            Cancel
          </button>
          <button onClick={handleSave} disabled={saving}
            className="flex-1 h-12 rounded-xl bg-navy text-white text-sm font-medium border-none" style={{ fontSize: 13 }}>
            {saving ? 'Saving…' : 'Assign'}
          </button>
        </div>
      </div>
    </div>
  );
}

// ── Add-file sheet (nested inside detail sheet) ───────────────────────────────

function AddFileSheet({ visit, onClose, onVisit }) {
  const [files,    setFiles]    = useState([]);
  const [dragging, setDragging] = useState(false);
  const [notice,   setNotice]   = useState(null);   // why picked files cannot be added
  const inputRef = useRef(null);
  const closed   = useRef(false);
  useEffect(() => { closed.current = false; return () => { closed.current = true; }; }, []);

  function setState(localId, parseState) {
    setFiles(prev => prev.map(x => x.localId === localId ? { ...x, parseState } : x));
  }

  // Follow the file until the server has finished reading it, so the row shows the real outcome
  async function follow(localId, fileId) {
    const { outcome } = await waitForFile({
      visitId: visit.id, fileId, family: visit.data_family, onUpdate: onVisit, isCancelled: () => closed.current,
    });
    if (outcome === 'ok')      setState(localId, 'parsed');
    if (outcome === 'failed')  setState(localId, 'error');
    if (outcome === 'timeout') setState(localId, 'slow');   // still going on the server: let the sheet close
  }

  async function addFiles(fileList) {
    // File limit per visit, and only five-minute, 10-minute, hourly and daily logger tables (one of each).
    // Files on the visit, plus files sent from this sheet that the visit does not list yet.
    const listed  = new Set((visit.files || []).map(f => f.id));
    const sending = files.filter(f => !f.uploadFailed && !f.refused && !(f.fileId && listed.has(f.fileId)));
    const { allowed, problems } = await checkPickedFiles(Array.from(fileList), {
      family:  visit.data_family,
      already: listed.size + sending.length,
      known:   files.filter(f => f.step && !f.uploadFailed && !f.refused).map(f => ({ name: f.name, step: f.step })),
    });
    if (problems.length) setNotice(problems);
    const added = allowed.map(({ raw, step }, i) => ({
      localId: `${Date.now()}-${i}`,
      name: raw.name, raw, step,
      parseState: 'uploading',
    }));
    setFiles(prev => [...prev, ...added]);
    for (const f of added) await send(f);
  }

  async function send(f, confirmStation = false) {
    try {
      const created = await uploadFile(visit.id, f.raw, undefined, { confirmStation });
      setFiles(prev => prev.map(x => x.localId === f.localId ? { ...x, parseState: 'pending', askStation: null, fileId: created?.id } : x));
      if (created?.id) follow(f.localId, created.id);
    } catch (err) {
      // The file may be from another station: ask before uploading it
      if (err?.status === 409 && String(err.message || '').startsWith(MISMATCH_LEAD)) {
        setFiles(prev => prev.map(x => x.localId === f.localId ? { ...x, parseState: 'ask', askStation: err.message } : x));
        return;
      }
      // Refused by the server (file limit, logger table): show why
      if (err?.status === 400) {
        setFiles(prev => prev.map(x => x.localId === f.localId ? { ...x, parseState: 'error', refused: err.message } : x));
        return;
      }
      // Never reached the server (offline, or refused): the file has to be added again
      setFiles(prev => prev.map(x => x.localId === f.localId ? { ...x, parseState: 'error', uploadFailed: true } : x));
    }
  }

  function answerYes(f) {
    setFiles(prev => prev.map(x => x.localId === f.localId ? { ...x, parseState: 'uploading', askStation: null } : x));
    send(f, true);
  }
  function answerCancel(f) {
    setFiles(prev => prev.filter(x => x.localId !== f.localId));
  }

  const allDone = files.length > 0 && files.every(f => !['uploading', 'ask', 'pending'].includes(f.parseState));

  return (
    <div className="back-sheet-overlay">
      <div className="back-sheet" style={{ maxHeight: '80vh', overflowY: 'auto' }}>
        <div className="flex items-center justify-between mb-3">
          <div className="text-[14px] font-bold text-text-dark">Add file to visit</div>
          <button onClick={onClose} className="text-text-light text-[20px] leading-none bg-transparent border-none" style={{ fontSize: 20 }}>×</button>
        </div>
        <div className="text-[12px] text-text-light mb-4">
          {visit.station_display_name} · {fmtDate(visit.visited_at)}
        </div>
        <div
          data-dragging={dragging ? 'true' : undefined}
          onDragOver={e => { e.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={e => { e.preventDefault(); setDragging(false); addFiles(e.dataTransfer.files); }}
          onClick={() => inputRef.current.click()}
          className="drop-zone mb-4"
          style={{ padding: '24px 16px' }}
        >
          <div className="text-[28px] mb-1.5">▢</div>
          <div className="text-[13px] font-medium text-text-dark mb-1">
            {dragging ? 'Drop here' : 'Tap to select a file'}
          </div>
          <input ref={inputRef} type="file" multiple onChange={e => { addFiles(e.target.files); e.target.value = ''; }} className="hidden" />
        </div>
        {files.map(f => f.parseState === 'ask' ? (
          <div key={f.localId} className="py-2" style={{ borderBottom: '1px solid var(--color-surface-dark)' }}>
            <div className="text-[12px] font-medium text-text-dark truncate">{f.name}</div>
            <div className="mt-1 rounded-lg px-2.5 py-1.5 text-[11px] font-medium"
              style={{ background: '#FFF3E0', color: '#E65100', border: '1px solid #E6510033' }}>
              {f.askStation}
            </div>
            <div className="mt-2 flex gap-2">
              <button onClick={() => answerYes(f)} className="flex-1 h-9 border-none rounded-lg text-white text-[12px] font-medium"
                style={{ background: 'var(--color-blue)' }}>Yes, upload here</button>
              <button onClick={() => answerCancel(f)}
                className="flex-1 h-9 border-[1.5px] border-border rounded-lg bg-white text-text-med text-[12px] font-medium">Cancel</button>
            </div>
          </div>
        ) : f.refused ? (
          <div key={f.localId} className="py-2" style={{ borderBottom: '1px solid var(--color-surface-dark)' }}>
            <div className="text-[12px] font-medium text-text-dark truncate">{f.name}</div>
            <div className="mt-1 text-[11px] font-medium text-error">⚠ {f.refused}</div>
          </div>
        ) : (
          <div key={f.localId} className="flex items-center justify-between py-2"
            style={{ borderBottom: '1px solid var(--color-surface-dark)' }}>
            <span className="text-[12px] font-medium text-text-dark truncate flex-1 mr-2">{f.name}</span>
            <span className={`text-[11px] font-medium shrink-0 ${
              f.parseState === 'parsed'  ? 'text-success' :
              f.parseState === 'error'   ? 'text-error'   :
              f.parseState === 'pending' || f.parseState === 'slow' ? 'text-warning' : 'text-blue'
            }`}>
              {f.parseState === 'uploading' ? 'Uploading…'
               : f.parseState === 'pending' ? 'Processing…'
               : f.parseState === 'slow'    ? 'Still processing'
               : f.parseState === 'parsed'  ? 'Done'
               : f.uploadFailed             ? '⚠ Upload failed. Add it again'
               : '⚠ Parse failed'}
            </span>
          </div>
        ))}
        <button onClick={onClose} disabled={files.length > 0 && !allDone} className="cta-btn mt-4">
          {allDone ? 'Done' : 'Close'}
        </button>
      </div>
      {notice && <NoticeSheet title="File not added" lines={notice} onClose={() => setNotice(null)} />}
    </div>
  );
}

// ── Visit detail sheet ────────────────────────────────────────────────────────

function VisitDetailSheet({ visitId, onClose, technicians = [], onGoToColumns, onVisitAssigned }) {
  const [visit,           setVisit]           = useState(null);
  const [loading,         setLoading]         = useState(true);
  const [showAdd,         setShowAdd]         = useState(false);
  const [rainfallSummary, setRainfallSummary] = useState(null);
  const [reparsing,       setReparsing]       = useState(new Set());
  const [assignOpen,      setAssignOpen]      = useState(false);
  const [removingId,      setRemovingId]      = useState(null);   // confirmed file waiting for "Remove?" answer
  const [fileBusy,        setFileBusy]        = useState(null);
  const [fileActionError, setFileActionError] = useState(null);
  const [followupNote,        setFollowupNote]        = useState('');
  const [followupNoteSaving,  setFollowupNoteSaving]  = useState(false);
  const [followupNoteErr,     setFollowupNoteErr]     = useState(null);
  const [editingId,       setEditingId]       = useState(null);
  const [editText,        setEditText]        = useState('');
  const [addingNote,      setAddingNote]      = useState(false);
  const me = useAuth();
  const [sensorNames,     setSensorNames]     = useState({});

  const isOversight = technicians.length > 0;

  useEffect(() => {
    getVisit(visitId)
      .then(v => setVisit(v))
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [visitId]);

  useEffect(() => {
    if (!visit || !(visit.readings || []).some(r => parseMaintType(r.reading_type))) return;
    getStationSensorHistory(visit.station_id)
      .then(list => setSensorNames(Object.fromEntries(
        list.map(s => [String(s.id), sensorName(s)])
      )))
      .catch(() => {});
  }, [visit]);

  useEffect(() => {
    if (!visit || visit.data_family !== 'rainfall') return;
    const parsedFile = (visit.files || []).find(f => f.parse_status === 'parsed' && f.date_range_start);
    if (!parsedFile) return;
    getStationRainfall(visit.station_id, {
      resolution: 'daily',
      from: parsedFile.date_range_start,
      to:   parsedFile.date_range_end,
    }).then(data => {
      const totalMm = (data.data || []).reduce((sum, r) => sum + parseFloat(r.rain_mm || 0), 0);
      const days    = (data.data || []).length;
      setRainfallSummary({ totalMm, days });
    }).catch(() => {});
  }, [visit]);

  async function handleAddFollowupNote() {
    const text = followupNote.trim();
    if (!text || followupNoteSaving) return;
    setFollowupNoteSaving(true);
    setFollowupNoteErr(null);
    try {
      const saved = await addVisitFollowupNote(visitId, text);
      setVisit(v => ({ ...v, followup_notes: [...(v.followup_notes || []), saved] }));
      setFollowupNote('');
      setAddingNote(false);
    } catch (err) {
      setFollowupNoteErr(err.message || 'Could not save the note — please try again.');
    } finally {
      setFollowupNoteSaving(false);
    }
  }

  async function handleSaveEdit(noteId) {
    const text = editText.trim();
    if (!text || followupNoteSaving) return;
    setFollowupNoteSaving(true);
    setFollowupNoteErr(null);
    try {
      const saved = await updateVisitFollowupNote(visitId, noteId, text);
      setVisit(v => ({ ...v, followup_notes: v.followup_notes.map(n => n.id === noteId ? saved : n) }));
      setEditingId(null);
    } catch (err) {
      setFollowupNoteErr(err.message || 'Could not save the note — please try again.');
    } finally {
      setFollowupNoteSaving(false);
    }
  }

  // After a replace: show the new file straight away, then keep its status current until the server has finished with it.
  const closed = useRef(false);
  useEffect(() => { closed.current = false; return () => { closed.current = true; }; }, []);
  function followReplacement(created) {
    getVisit(visitId).then(setVisit).catch(() => {});
    waitForFile({ visitId, fileId: created.id, family: visit?.data_family, onUpdate: setVisit, isCancelled: () => closed.current });
  }

  // A file confirmed as "right station" that was wrong after all: remove it (FDS restores the values it replaced)
  async function removeConfirmedFile(fileId) {
    setFileBusy(fileId);
    setFileActionError(null);
    try {
      await deleteFile(fileId);
      setRemovingId(null);
      getVisit(visitId).then(setVisit).catch(() => {});
    } catch (err) {
      setFileActionError({ id: fileId, message: err.message || 'The file could not be removed.' });
    } finally {
      setFileBusy(null);
    }
  }

  // A file held because its values differ from FDS data: Yes, it belongs to this station
  async function confirmHeld(fileId) {
    setFileBusy(fileId);
    setFileActionError(null);
    try {
      await confirmFileStation(fileId);
      followReplacement({ id: fileId });
    } catch (err) {
      setFileActionError({ id: fileId, message: err.message || 'Could not confirm.' });
    } finally {
      setFileBusy(null);
    }
  }

  async function handleReparse(fileId) {
    setReparsing(prev => new Set([...prev, fileId]));
    try {
      await reparseFile(fileId);
      setTimeout(() => {
        getVisit(visitId)
          .then(v => { setVisit(v); setReparsing(prev => { const s = new Set(prev); s.delete(fileId); return s; }); })
          .catch(() => { setReparsing(prev => { const s = new Set(prev); s.delete(fileId); return s; }); });
      }, 2000);
    } catch {
      setReparsing(prev => { const s = new Set(prev); s.delete(fileId); return s; });
    }
  }

  if (loading) {
    return (
      <div className="back-sheet-overlay">
        <div className="back-sheet">
          <div className="text-[13px] text-text-light py-6 text-center">Loading…</div>
        </div>
      </div>
    );
  }

  if (!visit) return null;

  const canAddFile     = daysSince(visit.visited_at) <= ADD_FILE_WINDOW_DAYS;
  // Files with errors (the Errors tab list) can be fixed at any time, but only by the uploader or a data manager with the admin flag.
  // Only files that could not be read are replaced; rainfall errors are retried with Reparse.
  const fileHasError   = f => f.parse_status === 'error' || f.rainfall_status === 'error';
  const canResolve     = (!!me?.isAdmin && me?.role === 'data_manager') || (me?.id != null && visit.technician_id === me.id);
  // Files with errors, and files someone confirmed as "right station" (in case that was wrong), can be replaced
  const canReplace     = f => (f.parse_status === 'error' || f.identity_status === 'confirmed') && canResolve;
  const fixableFiles   = (visit.files || []).filter(canReplace);
  const siteReading    = (visit.readings || []).find(r => r.reading_type === 'overall_site_condition');
  const requiredTypes  = REQUIRED_PER_FAMILY[visit.data_family] || [];
  const plainReadings  = (visit.readings || []).filter(r => !parseMaintType(r.reading_type));
  const requiredReadings = plainReadings.filter(r => requiredTypes.includes(r.reading_type));
  const optionalReadings = plainReadings.filter(r =>
    r.reading_type !== 'overall_site_condition' && !requiredTypes.includes(r.reading_type)
  );
  const maintBySensor = {};
  for (const r of (visit.readings || [])) {
    const m = parseMaintType(r.reading_type);
    if (m) (maintBySensor[m.sensorId] ??= []).push({ ...r, key: m.key });
  }
  const hasUnmapped    = (visit.files || []).some(f => f.has_unmapped_columns);
  const canAssign      = isOversight && visit.status === 'draft';  // a submitted visit is history: it cannot be reassigned

  const files        = visit.files || [];
  const failedFiles  = files.filter(f => f.parse_status === 'error');
  const readingRows  = [...requiredReadings, ...optionalReadings];
  const condition    = siteReading?.value_text ? siteReading.value_text.charAt(0).toUpperCase() + siteReading.value_text.slice(1) : null;
  const notes        = noteItems(visit.notes);
  const followups    = visit.followup_notes || [];
  const canFollowUp  = ['submitted', 'approved', 'flagged'].includes(visit.status);

  const facts = [
    condition && ['Site condition', condition],
    ['Logger files', files.length ? `${files.length}${failedFiles.length ? ` · ${failedFiles.length} failed` : ''}` : 'None'],
    ['Readings', String(readingRows.length + (siteReading ? 1 : 0))],
    visit.data_family === 'rainfall' && ['Rainfall',
      rainfallSummary
        ? `${rainfallSummary.totalMm.toFixed(1)} mm · ${rainfallSummary.days} day${rainfallSummary.days !== 1 ? 's' : ''}`
        : rainfallPendingShort(files)],
  ].filter(Boolean);

  return (
    <div className="back-sheet-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="back-sheet" style={{ maxHeight: '88vh', display: 'flex', flexDirection: 'column' }}>

        {/* Handle */}
        <div className="flex justify-center pt-2.5 pb-0 shrink-0">
          <div className="w-9 h-1 rounded-full bg-border" />
        </div>

        {/* Header */}
        <div className="flex items-start justify-between gap-3 px-5 pt-3 pb-3 shrink-0" style={{ borderBottom: '1px solid var(--color-border)' }}>
          <BackButton onClick={onClose} variant="light" label="Back to visits" />
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <div className="text-[15px] font-bold text-text-dark truncate">{visit.station_display_name}</div>
              {STATUS_TAG[visit.status] && <Tag>{STATUS_TAG[visit.status]}</Tag>}
            </div>
            <div className="text-[12px] text-text-light mt-0.5">
              {fmtDateTime(visit.visited_at)} · {visit.technician_name}
            </div>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            {canAssign && (
              <button onClick={() => setAssignOpen(true)} className="detail-link-btn">
                {visit.assigned_technician_id ? 'Reassign' : 'Assign'}
              </button>
            )}
          </div>
        </div>

        {/* Scrollable body */}
        <div className="flex-1 overflow-y-auto px-4 pt-3 pb-6 flex flex-col gap-4">

          {/* Problems first */}
          {(hasUnmapped || failedFiles.length > 0) && (
            <div className="detail-notice">
              {failedFiles.length > 0 && (
                <div>⚠ {failedFiles.length === 1 ? 'A logger file' : `${failedFiles.length} logger files`} could not be read. See Logger files below.</div>
              )}
              {hasUnmapped && (
                onGoToColumns ? (
                  <button onClick={() => { onGoToColumns(); onClose(); }} className="detail-link-btn p-0 text-left">
                    ⚠ Unrecognised column names in a logger file. Match them in Pheno →
                  </button>
                ) : <div>⚠ Unrecognised column names in a logger file. A data manager will match them.</div>
              )}
            </div>
          )}

          {/* Key facts */}
          <dl className="detail-facts">
            {facts.map(([label, value]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value}</dd>
              </div>
            ))}
          </dl>

          {/* Visit notes — as written during the visit; locked once submitted */}
          {notes.length > 0 && (
            <DetailSection title="Visit notes">
              <div className="detail-panel px-3.5 py-2.5">
                {notes.length > 1 ? (
                  <ul className="text-[13px] text-text-med leading-relaxed m-0 pl-4" style={{ listStyle: 'disc' }}>
                    {notes.map((n, i) => <li key={i}>{n}</li>)}
                  </ul>
                ) : (
                  <div className="text-[13px] text-text-med leading-relaxed whitespace-pre-wrap">{notes[0]}</div>
                )}
              </div>
            </DetailSection>
          )}

          {/* Follow-up notes — the only notes that stay editable after submission */}
          {canFollowUp && (
            <DetailSection
              title="Follow-up notes"
              action={!addingNote && (
                <button onClick={() => setAddingNote(true)}
                  className="h-8 px-3 rounded-lg border-none bg-navy text-white text-[12px] font-medium">
                  + Add note
                </button>
              )}
            >
              {followups.length === 0 && !addingNote && (
                <div className="text-[12px] text-text-light px-1">No follow-up notes yet.</div>
              )}
              {(followups.length > 0 || addingNote) && (
                <div className="detail-panel">
                  {followups.map(n => {
                    const canEdit = n.author_id === me?.id;   // only the person who wrote a follow-up note can change it
                    return (
                      <div key={n.id} className="px-3.5 py-2.5" style={{ borderBottom: '1px solid var(--color-border)' }}>
                        {editingId === n.id ? (
                          <>
                            <textarea value={editText} onChange={e => setEditText(e.target.value)} rows={3}
                              className="notes-textarea w-full" style={{ fontSize: 12 }} />
                            <div className="flex gap-3 mt-1">
                              <button onClick={() => handleSaveEdit(n.id)} disabled={!editText.trim() || followupNoteSaving}
                                className="text-[12px] font-bold" style={{ color: 'var(--color-navy)' }}>Save</button>
                              <button onClick={() => { setEditingId(null); setFollowupNoteErr(null); }}
                                className="text-[12px] text-text-light">Cancel</button>
                            </div>
                          </>
                        ) : (
                          <>
                            <div className="text-[13px] text-text-med leading-relaxed whitespace-pre-wrap">{n.note}</div>
                            <div className="text-[11px] text-text-light mt-0.5">
                              {n.author_name || 'Unknown'} · {new Date(n.created_at).toLocaleString('en-ZA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}
                              {n.edited_at && ` · edited by ${n.edited_by_name || 'Unknown'}, ${new Date(n.edited_at).toLocaleString('en-ZA', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}`}
                              {canEdit && (
                                <button onClick={() => { setEditingId(n.id); setEditText(n.note); setFollowupNoteErr(null); }}
                                  className="ml-2 font-medium" style={{ color: 'var(--color-navy)' }}>Edit</button>
                              )}
                            </div>
                          </>
                        )}
                      </div>
                    );
                  })}
                  {addingNote && (
                    <div className="px-3.5 py-2.5">
                      <textarea value={followupNote} onChange={e => setFollowupNote(e.target.value)}
                        placeholder="Add a note to this visit…" rows={2} autoFocus
                        className="notes-textarea w-full" style={{ fontSize: 12 }} />
                      {followupNoteErr && <div className="text-[11px] mt-1" style={{ color: '#C62828' }}>{followupNoteErr}</div>}
                      <div className="flex gap-3 mt-2 items-center">
                        <button onClick={async () => { await handleAddFollowupNote(); }}
                          disabled={!followupNote.trim() || followupNoteSaving}
                          className="text-[12px] font-medium text-white px-3 py-1.5 rounded-md border-none"
                          style={{ background: 'var(--color-navy)', opacity: !followupNote.trim() || followupNoteSaving ? 0.5 : 1 }}>
                          {followupNoteSaving ? 'Saving…' : 'Save note'}
                        </button>
                        <button onClick={() => { setAddingNote(false); setFollowupNote(''); setFollowupNoteErr(null); }}
                          className="text-[12px] text-text-light bg-transparent border-none">Cancel</button>
                      </div>
                    </div>
                  )}
                </div>
              )}
            </DetailSection>
          )}

          {/* Manual readings */}
          {readingRows.length > 0 && (
            <DetailSection title="Readings">
              <div className="detail-panel">
                {readingRows.map(r => {
                  const meta = READING_META[r.reading_type] || { label: r.reading_type.replace(/_/g, ' '), unit: '' };
                  return (
                    <div key={r.id} className="detail-row">
                      <span className="text-[12px] text-text-med">{meta.label}</span>
                      <span className="text-[13px] font-bold text-text-dark text-right">{readingValue(r)}</span>
                    </div>
                  );
                })}
              </div>
            </DetailSection>
          )}

          {/* Sensor maintenance */}
          {Object.keys(maintBySensor).length > 0 && (
            <DetailSection title="Sensor maintenance">
              <div className="flex flex-col gap-2">
                {Object.entries(maintBySensor).map(([sensorId, rows]) => (
                  <div key={sensorId} className="detail-panel">
                    <div className="px-3.5 py-2 text-[12px] font-bold text-text-dark bg-surface" style={{ borderBottom: '1px solid var(--color-border)' }}>
                      {sensorNames[sensorId] || `Sensor #${sensorId}`}
                    </div>
                    {rows.map(r => (
                      <div key={r.id} className="detail-row">
                        <span className="text-[12px] text-text-med">{maintFieldLabel(r.key)}</span>
                        <span className="text-[13px] font-bold text-text-dark text-right">{formatIfDate(maintValueLabel(r.key, r))}</span>
                      </div>
                    ))}
                  </div>
                ))}
              </div>
            </DetailSection>
          )}

          {/* Logger files */}
          <DetailSection
            title="Logger files"
            action={canAddFile && <button onClick={() => setShowAdd(true)} className="detail-link-btn">+ Add file</button>}
            hint={!canAddFile
              ? `Files can be added for 7 days after the visit.${fixableFiles.length ? ' Files with errors can still be replaced.' : ''}`
              : null}
          >
            {files.length === 0 ? (
              <div className="detail-panel px-3.5 py-3 text-[12px] text-text-light">No logger file was uploaded for this visit.</div>
            ) : (
              <div className="detail-panel">
                {files.map(f => {
                  const isParsed = f.parse_status === 'parsed';
                  const isError  = f.parse_status === 'error';
                  const isRep    = reparsing.has(f.id);
                  return (
                    <div key={f.id} className="detail-row items-start">
                      <div className="min-w-0 flex-1">
                        <div className="text-[12px] font-medium text-text-dark truncate">{f.original_name}</div>
                        {f.date_range_start && (
                          <div className="text-[11px] text-text-light mt-0.5">
                            {fmtDate(f.date_range_start)} – {fmtDate(f.date_range_end)}
                            {f.record_count != null && ` · ${Number(f.record_count).toLocaleString()} records`}
                          </div>
                        )}
                        {f.logger_program && (
                          <div className="text-[11px] text-text-light mt-0.5 truncate" title={f.logger_program}>
                            {[f.logger_model, f.logger_serial].filter(Boolean).join(' ')}
                            {' · '}{shortProgram(f.logger_program)}
                            {f.logger_program_sig && ` · sig ${f.logger_program_sig}`}
                          </div>
                        )}
                        {f.program_changed && (
                          <div className="text-[11px] text-text-dark mt-0.5">
                            Program changed{f.prev_program_sig ? ` (was sig ${f.prev_program_sig})` : ''}
                          </div>
                        )}
                        {f.uploaded_by_name && <div className="text-[11px] text-text-light mt-0.5">Uploaded by: {f.uploaded_by_name}{f.uploaded_at ? `, ${fmtDate(f.uploaded_at)}` : ''}</div>}
                        {f.identity_status === 'confirmed' && (
                          <div className="text-[11px] text-text-dark mt-0.5">
                            Confirmed by: {f.identity_confirmed_by_name || '—'}{f.identity_confirmed_at ? `, ${fmtDate(f.identity_confirmed_at)}` : ''}
                          </div>
                        )}
                        {removingId === f.id && (
                          <div className="mt-1.5 flex items-center gap-2 flex-wrap">
                            <span className="text-[11px] text-text-dark">Remove file and its data?</span>
                            <button disabled={fileBusy === f.id} onClick={() => removeConfirmedFile(f.id)}
                              className="detail-link-btn p-0 text-[11px]" style={{ color: 'var(--color-error)' }}>
                              {fileBusy === f.id ? 'Removing…' : 'Remove'}
                            </button>
                            <button onClick={() => setRemovingId(null)} className="detail-link-btn p-0 text-[11px]">Cancel</button>
                          </div>
                        )}
                        {fileActionError?.id === f.id && <div className="text-[11px] text-error mt-0.5">{fileActionError.message}</div>}
                        {f.parse_error && <div className="text-[11px] text-text-dark mt-0.5">⚠ {f.parse_error}</div>}
                        {f.rainfall_status && f.rainfall_status !== 'done' && (
                          <div className="text-[11px] text-text-light mt-0.5">
                            {calculationName(visit.data_family)}: {f.rainfall_status}{f.rainfall_error && ` — ${f.rainfall_error}`}
                          </div>
                        )}
                        {/* Only the uploader or an admin data manager sees this file's names in Pheno, so only they get the link */}
                        {f.has_unmapped_columns && onGoToColumns && canResolve && (
                          <button onClick={() => { onGoToColumns(); onClose(); }} className="detail-link-btn p-0 mt-0.5 text-[11px]">
                            Unrecognised column names: match them in Pheno →
                          </button>
                        )}
                        {f.has_unmapped_columns && onGoToColumns && !canResolve && (
                          <div className="text-[11px] text-text-light mt-0.5">Unrecognised column names</div>
                        )}
                      </div>
                      <div className="flex flex-col items-end gap-1 shrink-0">
                        <span className="text-[11px] font-medium text-text-light">
                          {isParsed ? 'Parsed' : isError ? '⚠ Failed' : 'Processing'}
                        </span>
                        {f.identity_status === 'needs_confirm' && canResolve && (
                          <button disabled={fileBusy === f.id} onClick={() => confirmHeld(f.id)} className="detail-link-btn p-0 text-[11px]">
                            Yes, right station
                          </button>
                        )}
                        {f.identity_status === 'confirmed' && canResolve && removingId !== f.id && (
                          <button onClick={() => { setRemovingId(f.id); setFileActionError(null); }} className="detail-link-btn p-0 text-[11px]">
                            Remove
                          </button>
                        )}
                        {f.identity_status !== 'needs_confirm' && (fileHasError(f) ? canResolve : isOversight) && (
                          <button disabled={isRep} onClick={() => handleReparse(f.id)} className="detail-link-btn p-0 text-[11px]"
                            style={{ opacity: isRep ? 0.5 : 1 }}>
                            {isRep ? 'Reparsing…' : '↺ Reparse'}
                          </button>
                        )}
                        {canReplace(f) && (
                          <ReplaceFileButton
                            file={f}
                            family={visit.data_family}
                            onReplaced={followReplacement}
                            className="detail-link-btn p-0 text-[11px]"
                          />
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
          </DetailSection>


        </div>
      </div>

      {showAdd && (
        <AddFileSheet visit={visit} onClose={() => setShowAdd(false)} onVisit={setVisit} />
      )}

      {assignOpen && (
        <AssignVisitSheet
          visit={visit}
          technicians={technicians}
          onClose={() => setAssignOpen(false)}
          onAssigned={(visitId, techId) => {
            setVisit(prev => ({ ...prev, assigned_technician_id: techId }));
            onVisitAssigned?.(visitId, techId);
          }}
        />
      )}
    </div>
  );
}

// ── History Tab ───────────────────────────────────────────────────────────────

// ── Compact list ──────────────────────────────────────────────────────────────

const PAGE_SIZE = 50;

// History filters. "Needs attention" = a logger file failed to read, has a data gap or has unrecognised
// columns. Approved and Flagged visit statuses exist but nothing sets them yet (no review step), so they
// are not offered; such visits still show under All with a tag.
const STATUS_FILTERS = ['all', 'draft', 'submitted', 'attention', 'overdue'];
const STATUS_FILTER_LABEL = { all: 'All', draft: 'Draft', submitted: 'Submitted', attention: 'Needs attention', overdue: 'Overdue' };

function groupByMonth(visits) {
  const groups = [];
  for (const v of visits) {
    const d = new Date(v.visited_at);
    const key = `${d.getFullYear()}-${d.getMonth()}`;
    let g = groups[groups.length - 1];
    if (!g || g.key !== key) {
      g = { key, label: d.toLocaleDateString('en-ZA', { month: 'long', year: 'numeric' }), visits: [] };
      groups.push(g);
    }
    g.visits.push(v);
  }
  return groups;
}

function SearchBox({ value, onChange }) {
  return (
    <div className="relative flex-1 min-w-0" style={{ maxWidth: 340 }}>
      <input
        type="search" value={value} onChange={e => onChange(e.target.value)}
        placeholder="Search station…" aria-label="Search by station name"
        className="w-full h-8 pl-3 pr-8 rounded-lg border border-border bg-white text-text-dark"
        style={{ fontSize: 12 }}
      />
      {value && (
        <button onClick={() => onChange('')} aria-label="Clear search"
          className="absolute right-1 top-1/2 -translate-y-1/2 w-6 h-6 border-none bg-transparent text-text-light"
          style={{ fontSize: 14, lineHeight: 1 }}>×</button>
      )}
    </div>
  );
}

// Plain tag for the few things worth noticing; normal cases (submitted, good) show nothing
function Tag({ children }) {
  return (
    <span className="text-[10px] font-medium px-1.5 py-0.5 rounded whitespace-nowrap"
      style={{ border: '1px solid var(--color-border)', color: 'var(--color-text-med)', background: 'var(--color-surface)' }}>
      {children}
    </span>
  );
}

const STATUS_TAG = { draft: 'Draft', approved: 'Approved', flagged: 'Flagged' };

function VisitRow({ v, showWho, onOpen }) {
  const d = new Date(v.visited_at);
  const condition = (v.site_condition || '').trim();
  const unusualCondition = condition && condition.toLowerCase() !== 'good';
  const details = [
    showWho ? (v.technician_name || 'Unknown') : null,
    v.file_count > 0 ? `${v.file_count} file${v.file_count !== 1 ? 's' : ''}` : 'no file',
    `${v.reading_count} reading${v.reading_count !== 1 ? 's' : ''}`,
  ].filter(Boolean).join(' · ');
  const warnings = [
    v.file_error_count > 0 ? `${v.file_error_count} failed to read` : null,
    v.file_gap_count > 0 ? `${v.file_gap_count} gap${v.file_gap_count !== 1 ? 's' : ''}` : null,
    v.file_unmapped_count > 0 ? 'unrecognised columns' : null,
  ].filter(Boolean);

  return (
    <button onClick={onOpen} className="compact-row">
      <div className="compact-date">
        <div className="text-[15px] text-text-dark tabular-nums leading-none">{String(d.getDate()).padStart(2, '0')}</div>
        <div className="text-[10px] text-text-light mt-0.5">{d.toLocaleDateString('en-ZA', { month: 'short' })}</div>
      </div>
      <div className="flex-1 min-w-0">
        <div className="text-[13px] font-medium text-text-dark truncate">{v.station_display_name}</div>
        <div className="text-[11px] text-text-light truncate">
          {details}
          {warnings.length > 0 && <span className="text-text-dark"> · ⚠ {warnings.join(' · ')}</span>}
        </div>
      </div>
      <div className="flex items-center gap-1 shrink-0">
        {unusualCondition && <Tag>{condition.charAt(0).toUpperCase() + condition.slice(1)}</Tag>}
        {STATUS_TAG[v.status] && <Tag>{STATUS_TAG[v.status]}</Tag>}
        <span className="text-border text-[18px] leading-none ml-1" aria-hidden="true">›</span>
      </div>
    </button>
  );
}

export default function HistoryTab({ defaultScope = 'mine', onGoToColumns, initialStatus = 'all', initialVisitId = null }) {
  const user  = useAuth();
  const isOversight = OVERSIGHT_ROLES.has(user?.role);
  const { family: streamFamily } = useStream();

  const [scope,         setScope]         = useState(defaultScope);
  const [statusFilter,  setStatusFilter]  = useState(initialStatus);
  const [familyFilter,  setFamilyFilter]  = useState('all');
  const [techFilter,    setTechFilter]    = useState('');
  const [search,        setSearch]        = useState('');   // what is typed
  const [query,         setQuery]         = useState('');   // what is searched (after a short pause)

  const [visits,          setVisits]          = useState([]);
  const [overdueStations, setOverdueStations] = useState([]);
  const [technicians,     setTechnicians]     = useState([]);
  const [loading,         setLoading]         = useState(true);
  const [hasMore,         setHasMore]         = useState(false);
  const [loadingMore,     setLoadingMore]     = useState(false);
  const [selectedId,      setSelectedId]      = useState(initialVisitId);
  const [assignTarget,    setAssignTarget]    = useState(null);

  const isOverdueMode = scope === 'all' && statusFilter === 'overdue';
  // Inside a stream every list shows only that stream; otherwise the family chips filter (mine scope only)
  const family = streamFamily ?? (scope === 'mine' && familyFilter !== 'all' ? familyFilter : null);

  // Search a moment after typing stops, so the server is not asked on every key press
  useEffect(() => {
    const t = setTimeout(() => setQuery(search.trim()), 300);
    return () => clearTimeout(t);
  }, [search]);

  // The same filters for the first page and for "Show older visits"
  const visitParams = useCallback(() => {
    const params = { limit: PAGE_SIZE, family: family || undefined, q: query || undefined };
    if (scope === 'all') {
      if (statusFilter === 'attention') params.attention = true;
      else if (statusFilter !== 'all') params.status = statusFilter;
      if (techFilter) params.person_id = techFilter;   // their visits, and visits they uploaded files to
    } else {
      params.status = 'submitted';
      params.technician_id = user?.id;
    }
    return params;
  }, [scope, statusFilter, techFilter, family, query, user?.id]);

  const load = useCallback(async () => {
    if (!user?.id) return;
    setLoading(true);
    try {
      if (isOverdueMode) {
        const [s, u] = await Promise.all([getOverdueStations(), getUsers()]);
        setOverdueStations(s || []);
        setTechnicians(assignableUsers(u));
      } else {
        const [v, u] = await Promise.all([getVisits(visitParams()), scope === 'all' ? getUsers() : null]);
        setVisits(v || []);
        setHasMore((v || []).length === PAGE_SIZE);
        if (u) setTechnicians(assignableUsers(u));
      }
    } catch {}
    finally { setLoading(false); }
  }, [user?.id, scope, isOverdueMode, visitParams]);

  useEffect(() => { load(); }, [load]);
  useOnReconnect(load);

  async function loadMore() {
    const last = visits[visits.length - 1];
    if (!last) return;
    setLoadingMore(true);
    try {
      const older = await getVisits({ ...visitParams(), before: last.visited_at });
      setVisits(prev => [...prev, ...(older || []).filter(v => !prev.some(p => p.id === v.id))]);
      setHasMore((older || []).length === PAGE_SIZE);
    } catch { /* offline: the button stays so it can be tried again */ }
    finally { setLoadingMore(false); }
  }

  const displayedVisits = family ? visits.filter(v => v.data_family === family) : visits;
  const monthGroups = groupByMonth(displayedVisits);

  // Overdue station filtering (the search box matches the station name here too)
  const filteredOverdue = overdueStations.filter(s => {
    if (streamFamily && s.data_family !== streamFamily)                             return false;
    if (techFilter   && String(s.assigned_technician_id) !== String(techFilter))  return false;
    if (query        && !s.display_name.toLowerCase().includes(query.toLowerCase())) return false;
    return true;
  });

  function handleStationAssigned(stationId, techId) {
    const tech = technicians.find(t => t.id === techId);
    setOverdueStations(prev => prev.map(s =>
      s.id === stationId
        ? { ...s, assigned_technician_id: techId, assigned_technician_name: tech?.full_name ?? null }
        : s
    ));
  }

  const firstLoad = loading && visits.length === 0 && overdueStations.length === 0;
  if (firstLoad && !search) {
    return (
      <div className="flex-1 flex items-center justify-center text-[13px] text-text-light">
        Loading…
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1 overflow-hidden">

      {/* Scope toggle — leads/managers only */}
      {isOversight && (
        <div className="flex shrink-0 bg-white" style={{ borderBottom: '1px solid var(--color-border)' }}>
          {['all', 'mine'].map(s => (
            <button
              key={s}
              onClick={() => { setScope(s); setStatusFilter('all'); setFamilyFilter('all'); setTechFilter(''); setSearch(''); }}
              className="flex-1 py-2 text-[12px] font-medium border-none bg-transparent"
              style={{
                fontSize: 12,
                color: scope === s ? 'var(--color-navy)' : 'var(--color-text-light)',
                borderBottom: scope === s ? '2px solid var(--color-navy)' : '2px solid transparent',
              }}
            >
              {s === 'all' ? 'All visits' : 'My visits'}
            </button>
          ))}
        </div>
      )}

      {/* Filter bar */}
      {scope === 'all' ? (
        <div className="shrink-0 bg-white" style={{ borderBottom: '1px solid var(--color-border)' }}>
          {/* Status chips */}
          <div className="flex gap-1.5 px-4 pt-2.5 pb-1.5 overflow-x-auto">
            {STATUS_FILTERS.map(s => (
              <button
                key={s}
                onClick={() => setStatusFilter(s)}
                className="filter-chip shrink-0"
                style={{ height: 26, fontSize: 10, padding: '0 10px' }}
                data-active={statusFilter === s ? 'true' : undefined}
              >
                {STATUS_FILTER_LABEL[s]}
              </button>
            ))}
          </div>
          {/* Station search + technician */}
          <div className="flex gap-2 px-4 pb-2.5">
            <SearchBox value={search} onChange={setSearch} />
            {!isOverdueMode && (
              <select
                value={techFilter}
                onChange={e => setTechFilter(e.target.value)}
                className="text-[12px] h-8 px-2 rounded-lg border border-border bg-white text-text-med shrink-0"
                style={{ fontSize: 12 }}
              >
                <option value="">All technicians</option>
                {technicians.map(t => (
                  <option key={t.id} value={t.id}>{t.full_name}</option>
                ))}
              </select>
            )}
          </div>
        </div>
      ) : (
        /* My visits: station search, plus family chips when no stream is chosen */
        <div className="shrink-0 bg-white" style={{ borderBottom: '1px solid var(--color-border)' }}>
        <div className="px-4 pt-2.5 pb-2.5"><SearchBox value={search} onChange={setSearch} /></div>
        {!streamFamily && (
        <div className="flex gap-1.5 px-4 pb-2.5 overflow-x-auto">
          {['all', 'rainfall', 'groundwater', 'met'].map(f => {
            const cfg = f !== 'all' ? FAMILY_CONFIG[f] : null;
            return (
              <button
                key={f}
                data-family={f}
                data-active={familyFilter === f ? 'true' : undefined}
                onClick={() => setFamilyFilter(f)}
                className="filter-chip"
                style={{ height: 26, fontSize: 10, padding: '0 10px' }}
              >
                {cfg && <span>{cfg.icon}</span>}
                {f === 'all' ? 'All' : cfg.label}
              </button>
            );
          })}
        </div>
        )}
        </div>
      )}

      {/* Content */}
      <div className="flex-1 overflow-y-auto px-4 pt-3 pb-6">

        {/* ── Overdue stations view ── */}
        {isOverdueMode && (
          filteredOverdue.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 pt-16 text-center">
              <div className="text-[13px] font-medium text-text-dark">All stations are current</div>
              <div className="text-[13px] text-text-light leading-relaxed">
                No stations are overdue based on their configured visit frequency.
              </div>
            </div>
          ) : (
            <div className="compact-list">
              {filteredOverdue.map(station => (
                <div key={station.id} className="compact-row" style={{ cursor: 'default' }}>
                  <div className="compact-date">
                    <div className="text-[15px] text-text-dark tabular-nums leading-none">{station.days_since_visit ?? '—'}</div>
                    <div className="text-[10px] text-text-light mt-0.5">{station.days_since_visit == null ? 'never' : 'days'}</div>
                  </div>
                  <div className="flex-1 min-w-0">
                    <div className="text-[13px] font-medium text-text-dark truncate">{station.display_name}</div>
                    <div className="text-[11px] text-text-light truncate">
                      {[streamFamily ? null : FAMILY_CONFIG[station.data_family]?.label, station.region, `every ${station.visit_frequency_days}d`,
                        station.assigned_technician_name ?? 'Not assigned'].filter(Boolean).join(' · ')}
                    </div>
                  </div>
                  <button
                    onClick={() => setAssignTarget(station)}
                    className="font-medium shrink-0"
                    style={{ fontSize: 12, height: 30, padding: '0 10px', borderRadius: 8, lineHeight: 1,
                             background: 'white', color: '#374151', border: '1px solid var(--color-border)' }}
                  >
                    {station.assigned_technician_id ? 'Reassign' : 'Assign'}
                  </button>
                </div>
              ))}
            </div>
          )
        )}

        {/* ── Visit list ── */}
        {!isOverdueMode && (
          displayedVisits.length === 0 ? (
            <div className="flex flex-col items-center justify-center gap-3 pt-16 text-center">
              <div className="text-[13px] font-medium text-text-dark">
                {query ? `No visits match "${query}"`
                  : scope === 'mine' && familyFilter === 'all' ? 'No submitted visits yet'
                  : scope === 'mine' ? `No ${FAMILY_CONFIG[familyFilter]?.label} visits`
                  : 'No visits found'}
              </div>
              <div className="text-[13px] text-text-light leading-relaxed">
                {query ? 'Check the spelling, or clear the search.'
                  : scope === 'mine' && familyFilter === 'all'
                  ? 'Completed visits will appear here once submitted.'
                  : scope === 'mine' ? 'Try switching the filter to All.'
                  : 'Try adjusting the filters above.'}
              </div>
            </div>
          ) : (
            <>
              {monthGroups.map(g => (
                <section key={g.key} className="mb-4">
                  <h3 className="text-[12px] font-medium text-text-med mb-1.5 px-1">
                    {g.label} <span className="text-text-light font-normal">· {g.visits.length} visit{g.visits.length !== 1 ? 's' : ''}</span>
                  </h3>
                  <div className="compact-list">
                    {g.visits.map(v => (
                      <VisitRow key={v.id} v={v} showWho={scope === 'all' && !techFilter} onOpen={() => setSelectedId(v.id)} />
                    ))}
                  </div>
                </section>
              ))}
              {hasMore && (
                <button onClick={loadMore} disabled={loadingMore}
                  className="w-full h-10 rounded-xl border border-border bg-white text-[13px] font-medium text-text-med">
                  {loadingMore ? 'Loading…' : 'Show older visits'}
                </button>
              )}
            </>
          )
        )}
      </div>

      {selectedId && (
        <VisitDetailSheet
          visitId={selectedId}
          onClose={() => setSelectedId(null)}
          technicians={isOversight && scope === 'all' ? technicians : []}
          onGoToColumns={onGoToColumns}
          onVisitAssigned={(visitId, techId) => {
            setVisits(prev => prev.map(v => v.id === visitId ? { ...v, assigned_technician_id: techId } : v));
          }}
        />
      )}

      {assignTarget && (
        <AssignStationSheet
          station={assignTarget}
          technicians={technicians}
          onClose={() => setAssignTarget(null)}
          onAssigned={handleStationAssigned}
        />
      )}
    </div>
  );
}
