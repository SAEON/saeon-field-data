import { useState, useEffect, useRef } from 'react';
import { createReading, deleteReading, getVisit, createInstrumentRecord, getStationSensors, getTransferStandards, createCalibrationCheck, getCalibrationChecks, getMetInstrumentTypes, assignSensor, decommissionSensor, getStationById, getStationPowerSpecs, getStationOffsets, getStationLastVisit, getInstrumentHistory } from '../services/api.js';
import { useOfflineQueue } from '../hooks/useOfflineQueue.js';
import { enqueueOp, getOps, overlayPending, onOpSynced, retryAllFailed } from '../services/outbox.js';
import { isTransientError } from '../services/api.js';
import { MAINT_FIELDS, maintType, parseMaintType } from '../utils/sensorMaintenance.js';
import { sensorIdentity, hasIdentifier } from '../utils/sensorIdentity.js';
import { cacheSet } from '../services/refCache.js';
import CopyLastPill from '../components/CopyLastPill.jsx';
import { lastSensorAnswers, latestInstrument, rememberTransferStandard, lastTransferStandard } from '../utils/prefill.js';
import { readingLabel } from '../utils/queueLabels.js';
import { isRoutine, purposesFromReadings, readingsComplete, missingReadings, scopedSensors, scopeIsEmpty, addToScope, addAllToScope, removeFromScope, replaceInScope } from '../utils/visitPurpose.js';
import { CHOICES, evaluateCheck, buildCheckBody, outcomeText, offsetText } from '../utils/calibration.js';

const REQUIRED_TYPES = {
  rainfall:           ['logger_activities', 'raingauge_activities', 'gauge_condition', 'overall_site_condition'],
  groundwater_level:  ['logger_activities', 'dipper_depth', 'dipper_time', 'overall_site_condition'],
  groundwater_baro:   ['logger_activities', 'overall_site_condition'],
  met:                ['met_activities', 'solar_panel_capacity_w', 'solar_panel_voltage', 'charge_controller_model', 'charge_controller_voltage', 'charge_controller_condition', 'battery_capacity_ah', 'battery_voltage_disconnected', 'battery_voltage_connected', 'cables_condition', 'overall_site_condition'],
};

// Run a form's saves one by one. An offline/queued save does not stop the rest — every value
// is either sent or queued, never dropped. Returns true if anything was queued.
// A borehole whose dipper could not be read (logger washed away, flooded …) records the reason instead
// of a depth, so no made-up value reaches the water-level correction. The reason then counts as the reading.
function requiredWithNoDipper(required, saved) {
  if (!saved.some(r => r.reading_type === 'dipper_not_taken')) return required;
  return required.filter(t => t !== 'dipper_depth' && t !== 'dipper_time');
}

async function runSaves(saves) {
  let queued = false;
  for (const save of saves) {
    try { await save(); }
    catch (err) { if (err?.offline) queued = true; else throw err; }
  }
  return queued;
}

// Instrument records have no reading row, so queue them in the outbox when the server can't be reached.
async function saveInstrument(visitId, stationId, data) {
  try {
    if (!navigator.onLine) throw Object.assign(new Error('offline'), { network: true });
    return await createInstrumentRecord(stationId, data);
  } catch (err) {
    if (!isTransientError(err)) throw err;
    await enqueueOp('instrument', visitId, { station_id: stationId, data });
    throw Object.assign(new Error('offline'), { offline: true });
  }
}

const MET_ACTS = [
  { value: 'download',          label: 'Download' },
  { value: 'maintenance',       label: 'Maintenance' },
  { value: 'calibration_check', label: 'Calibration check' },
  { value: 'instrument_change', label: 'Instrument change' },
];

const LOGGER_ACTS = [
  { value: 'logger_download',     label: 'Download' },
  { value: 'logger_maintenance',  label: 'Maintenance' },
  { value: 'logger_missing',      label: 'Missing' },
  { value: 'logger_deploy',       label: 'Deployed' },
  { value: 'logger_decommission', label: 'Decommission' },
  { value: 'logger_program',      label: 'Programmed' },
  { value: 'logger_stopped',      label: 'Stopped' },
  { value: 'logger_none',         label: 'None' },
];

const RAINGAUGE_ACTS = [
  { value: 'raingauge_download',          label: 'Download' },
  { value: 'raingauge_maintenance',       label: 'Maintenance' },
  { value: 'raingauge_deploy',            label: 'Deploy' },
  { value: 'raingauge_calibration_check', label: 'Calibration check' },
  { value: 'raingauge_decommission',      label: 'Decommission' },
  { value: 'raingauge_calibrate',         label: 'Calibrate' },
];

const RG_MAINT_CHECKS     = ['Funnel removed & inspected', 'Funnel clear of obstruction', 'Tipping mechanism checked', 'Tipping mechanism cleaned', 'Bubble level OK', 'Cable connection intact', 'Bracket secure', 'Bucket test done'];
const LOGGER_MAINT_CHECKS = ['Display checked', 'Battery changed', 'Cable intact', 'Connections checked', 'Memory full — reset', 'Memory reset', 'Logger relaunched', 'Mount secure', 'Enclosure inspected'];

const LOGGER_PROBLEM    = new Set(['logger_missing', 'logger_stopped', 'logger_decommission']);
const RAINGAUGE_PROBLEM = new Set(['raingauge_decommission']);


// ── Save button ───────────────────────────────────────────────────────────────

function SaveBtn({ state, hasValue, onClick }) {
  return (
    <button
      onClick={onClick}
      disabled={!hasValue || state === 'saving' || state === 'saved' || state === 'queued'}
      className={`px-3 h-8 rounded-lg text-[11px] font-medium border-none shrink-0 transition-colors ${
        state === 'saved'  ? 'bg-success-light text-success' :
        state === 'error'  ? 'bg-error-light text-error'     :
        state === 'queued' ? 'bg-surface-dark text-blue'     :
        hasValue           ? 'bg-navy text-white'             :
        'bg-surface-dark text-text-light'
      }`}
    >
      {state === 'saving' ? '…'
        : state === 'saved'  ? '✓ Saved'
        : state === 'error'  ? 'Retry'
        : state === 'queued' ? '≡ Queued'
        : 'Save'}
    </button>
  );
}

// ── Chip select field (single-select pills) ────────────────────────────────────

function ChipsField({ readingType, label, required, hint, options, existingReading, onSave }) {
  const init = existingReading?.value_text ?? null;
  const [value,     setValue]    = useState(init);
  const [saveState, setSaveState] = useState(existingReading ? 'saved' : 'idle');
  const saved = saveState === 'saved';

  async function handleSave() {
    setSaveState('saving');
    try {
      await onSave({ reading_type: readingType, value_text: value, recorded_at: new Date().toISOString() });
      setSaveState('saved');
    } catch (err) {
      setSaveState(err?.offline ? 'queued' : 'error');
    }
  }

  return (
    <div className="form-card">
      <div className="flex items-baseline justify-between mb-2">
        <div className="text-[12px] font-medium text-text-dark">
          {label} {required && <span className="text-warning text-[11px]">*</span>}
        </div>
        {hint && <span className="text-[10px] text-text-light">{hint}</span>}
      </div>
      <div className="flex flex-wrap gap-1.5 mb-2.5">
        {options.map(opt => (
          <button
            key={opt.value}
            data-selected={value === opt.value ? 'true' : undefined}
            data-danger={opt.danger ? 'true' : undefined}
            onClick={() => !saved && setValue(value === opt.value ? null : opt.value)}
            disabled={saved}
            className="note-chip"
          >
            {opt.label}
          </button>
        ))}
      </div>
      <div className="flex justify-end">
        <SaveBtn state={saveState} hasValue={!!value} onClick={handleSave} />
      </div>
    </div>
  );
}

// ── Yes / No toggle field ─────────────────────────────────────────────────────

function ToggleField({ readingType, label, required, existingReading, onSave }) {
  const init = existingReading ? existingReading.value_text === 'Yes' : null;
  const [value,     setValue]    = useState(init);
  const [saveState, setSaveState] = useState(existingReading ? 'saved' : 'idle');
  const saved = saveState === 'saved';

  async function handleSave() {
    setSaveState('saving');
    try {
      await onSave({ reading_type: readingType, value_text: value ? 'Yes' : 'No', recorded_at: new Date().toISOString() });
      setSaveState('saved');
    } catch (err) {
      setSaveState(err?.offline ? 'queued' : 'error');
    }
  }

  return (
    <div
      className="form-card flex items-center justify-between"
      style={{ borderColor: value !== null ? '#BBF7D0' : undefined }}
    >
      <div className="text-[12px] font-medium text-text-dark">
        {label} {required && <span className="text-warning text-[10px]">*</span>}
      </div>
      <div className="flex items-center gap-2">
        <div className="flex gap-1.5">
          {[true, false].map(isYes => {
            const active = value === isYes;
            const lbl    = isYes ? 'Yes' : 'No';
            return (
              <button
                key={lbl}
                onClick={() => !saved && setValue(active ? null : isYes)}
                disabled={saved}
                className="w-10 h-7 rounded-md text-[11px] font-medium"
                style={{
                  border:     `1.5px solid ${active ? (isYes ? '#2E7D32' : '#B71C1C') : 'var(--color-border)'}`,
                  background: active ? (isYes ? '#E8F5E9' : '#FFEBEE') : 'var(--color-surface)',
                  color:      active ? (isYes ? '#2E7D32' : '#B71C1C') : 'var(--color-text-light)',
                }}
              >{lbl}</button>
            );
          })}
        </div>
        <SaveBtn state={saveState} hasValue={value !== null} onClick={handleSave} />
      </div>
    </div>
  );
}

// ── Number input field ────────────────────────────────────────────────────────

function NumberField({ readingType, label, required, hint, unit, placeholder, step = '0.01', existingReading, onSave }) {
  const init = existingReading?.value_numeric != null ? String(existingReading.value_numeric) : '';
  const [value,     setValue]    = useState(init);
  const [saveState, setSaveState] = useState(existingReading ? 'saved' : 'idle');
  const saved = saveState === 'saved';

  async function handleSave() {
    setSaveState('saving');
    try {
      await onSave({ reading_type: readingType, value_numeric: parseFloat(value), unit: unit || null, recorded_at: new Date().toISOString() });
      setSaveState('saved');
    } catch (err) {
      setSaveState(err?.offline ? 'queued' : 'error');
    }
  }

  return (
    <div className="form-card">
      <div className="flex items-baseline justify-between mb-1.5">
        <div className="text-[12px] font-medium text-text-dark">
          {label} {required && <span className="text-warning text-[11px]">*</span>}
        </div>
        {hint && <span className="text-[10px] text-text-light">{hint}</span>}
      </div>
      <div className="flex gap-2">
        <div className="relative flex-1">
          <input
            type="number"
            step={step}
            value={value}
            onChange={e => { setValue(e.target.value); setSaveState('idle'); }}
            placeholder={placeholder}
            disabled={saved}
            className={`field-input w-full ${value ? 'field-input--active' : ''}`}
            style={{ height: '38px', ...(unit && { paddingRight: '44px' }) }}
          />
          {unit && (
            <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[12px] font-medium text-text-light pointer-events-none">
              {unit}
            </span>
          )}
        </div>
        <SaveBtn state={saveState} hasValue={value.trim() !== ''} onClick={handleSave} />
      </div>
    </div>
  );
}

// ── Time input field ──────────────────────────────────────────────────────────

function TimeField({ readingType, label, required, hint, existingReading, onSave }) {
  const init = existingReading?.value_text ?? '';
  const [value,     setValue]    = useState(init);
  const [saveState, setSaveState] = useState(existingReading ? 'saved' : 'idle');
  const saved = saveState === 'saved';

  async function handleSave() {
    setSaveState('saving');
    try {
      await onSave({ reading_type: readingType, value_text: value, recorded_at: new Date().toISOString() });
      setSaveState('saved');
    } catch (err) {
      setSaveState(err?.offline ? 'queued' : 'error');
    }
  }

  return (
    <div className="form-card">
      <div className="flex items-baseline justify-between mb-1.5">
        <div className="text-[12px] font-medium text-text-dark">
          {label} {required && <span className="text-warning text-[11px]">*</span>}
        </div>
        {hint && <span className="text-[10px] text-text-light">{hint}</span>}
      </div>
      <div className="flex gap-2">
        <input
          type="time"
          value={value}
          onChange={e => { setValue(e.target.value); setSaveState('idle'); }}
          disabled={saved}
          className={`field-input flex-1 ${value ? 'field-input--active' : ''}`}
          style={{ height: '38px' }}
        />
        <SaveBtn state={saveState} hasValue={!!value} onClick={handleSave} />
      </div>
    </div>
  );
}

function isoToLocalInput(isoStr) {
  if (!isoStr) return '';
  const d = new Date(isoStr);
  if (isNaN(d)) return '';
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// ── Datetime-local field ──────────────────────────────────────────────────────

function DateTimeField({ readingType, label, hint, existingReading, onSave }) {
  const init = isoToLocalInput(existingReading?.value_text);
  const [value,     setValue]    = useState(init);
  const [saveState, setSaveState] = useState(existingReading ? 'saved' : 'idle');

  async function handleSave() {
    setSaveState('saving');
    try {
      const iso = value ? new Date(value).toISOString() : value;
      await onSave({ reading_type: readingType, value_text: iso, recorded_at: new Date().toISOString() });
      setSaveState('saved');
    } catch (err) {
      setSaveState(err?.offline ? 'queued' : 'error');
    }
  }

  return (
    <div className="form-card">
      <div className="flex items-baseline justify-between mb-1.5">
        <div className="text-[12px] font-medium text-text-dark">{label}</div>
        {hint && <span className="text-[10px] text-text-light">{hint}</span>}
      </div>
      <div className="flex gap-2">
        <input
          type="datetime-local"
          value={value}
          onChange={e => { setValue(e.target.value); setSaveState('idle'); }}
          className={`field-input flex-1 ${value ? 'field-input--active' : ''}`}
          style={{ height: '38px' }}
        />
        <SaveBtn state={saveState} hasValue={!!value} onClick={handleSave} />
      </div>
    </div>
  );
}

// ── Wind vane (3-option) ──────────────────────────────────────────────────────

function WindVaneField({ existingReading, onSave }) {
  const init = existingReading?.value_text ?? null;
  const [value,     setValue]    = useState(init);
  const [saveState, setSaveState] = useState(existingReading ? 'saved' : 'idle');
  const saved = saveState === 'saved';

  async function handleSave() {
    setSaveState('saving');
    try {
      await onSave({ reading_type: 'wind_vane', value_text: value, recorded_at: new Date().toISOString() });
      setSaveState('saved');
    } catch (err) {
      setSaveState(err?.offline ? 'queued' : 'error');
    }
  }

  return (
    <div className="form-card">
      <div className="flex items-baseline justify-between mb-2">
        <div className="text-[12px] font-medium text-text-dark">Wind vane readable?</div>
        <span className="text-[10px] text-text-light">Optional</span>
      </div>
      <div className="flex gap-1.5 mb-2.5">
        {['Yes', 'No', 'N/A'].map(opt => (
          <button
            key={opt}
            onClick={() => !saved && setValue(value === opt ? null : opt)}
            disabled={saved}
            className="flex-1 h-8 rounded-lg text-[11px] font-medium transition-colors"
            style={{
              border:     `1.5px solid ${value === opt ? 'var(--color-blue)' : 'var(--color-border)'}`,
              background: value === opt ? 'var(--color-blue-light)' : 'var(--color-surface)',
              color:      value === opt ? 'var(--color-blue-dark)'  : 'var(--color-text-light)',
            }}
          >
            {opt}
          </button>
        ))}
      </div>
      <div className="flex justify-end">
        <SaveBtn state={saveState} hasValue={!!value} onClick={handleSave} />
      </div>
    </div>
  );
}

// ── Shared site condition ─────────────────────────────────────────────────────

function SiteConditionSection({ existingReading, onSave }) {
  const init = existingReading?.value_text ?? null;
  const [value,     setValue]    = useState(init);
  const [saveState, setSaveState] = useState(existingReading ? 'saved' : 'idle');
  const saved = saveState === 'saved';

  async function handleSave() {
    setSaveState('saving');
    try {
      await onSave({ reading_type: 'overall_site_condition', value_text: value, recorded_at: new Date().toISOString() });
      setSaveState('saved');
    } catch (err) {
      setSaveState(err?.offline ? 'queued' : 'error');
    }
  }

  return (
    <div className="form-card">
      <div className="text-[13px] font-bold text-text-dark mb-3">
        Overall site condition <span className="text-warning text-[11px]">*</span>
      </div>
      <div className="flex flex-wrap gap-1.5 mb-2.5">
        {[
          { value: 'good',     label: 'Good'     },
          { value: 'fair',     label: 'Fair'     },
          { value: 'poor',     label: 'Poor',     danger: true },
          { value: 'critical', label: 'Critical', danger: true },
        ].map(opt => (
          <button
            key={opt.value}
            data-selected={value === opt.value ? 'true' : undefined}
            data-danger={opt.danger ? 'true' : undefined}
            onClick={() => !saved && setValue(value === opt.value ? null : opt.value)}
            disabled={saved}
            className="note-chip"
          >
            {opt.label}
          </button>
        ))}
      </div>
      <div className="flex justify-end">
        <SaveBtn state={saveState} hasValue={!!value} onClick={handleSave} />
      </div>
    </div>
  );
}

// ── Section divider ───────────────────────────────────────────────────────────

function SectionDivider({ label }) {
  return (
    <div style={{
      fontSize: 10, fontWeight: 500, color: 'var(--color-text-light)',
      borderTop: '1px solid var(--color-border)',
      paddingTop: 10, marginTop: 6, marginBottom: 4 }}>
      {label}
    </div>
  );
}

// ── Family form components ────────────────────────────────────────────────────

function RainfallForm({ saved, onSave, onDelete, visitId, stationId }) {
  function ex(type) { return saved.find(r => r.reading_type === type); }

  function parseActs(reading) {
    if (!reading?.value_text) return new Set();
    try { return new Set(JSON.parse(reading.value_text)); }
    catch { return new Set(); }
  }

  const [loggerActs, setLoggerActs] = useState(() => parseActs(ex('logger_activities')));
  const [rgActs,     setRgActs]     = useState(() => parseActs(ex('raingauge_activities')));
  const [fileDownloaded, setFileDownloaded] = useState(ex('file_downloaded')?.value_text ?? null);
  const isDownload = loggerActs.has('logger_download') || rgActs.has('raingauge_download');
  const [loggerSerial,      setLoggerSerial]      = useState('');
  const [loggerAsset,       setLoggerAsset]       = useState('');
  const [loggerNotes,       setLoggerNotes]        = useState(ex('logger_problem_notes')?.value_text ?? '');
  const [loggerMaintChecks, setLoggerMaintChecks]  = useState(() => parseActs(ex('logger_maintenance_checks')));
  const [battery, setBattery] = useState(ex('battery_voltage')?.value_numeric != null ? String(ex('battery_voltage').value_numeric) : '');
  const [memory,  setMemory]  = useState(ex('memory_used_pct')?.value_numeric != null ? String(ex('memory_used_pct').value_numeric) : '');
  const [rgSerial,      setRgSerial]      = useState('');
  const [rgAsset,       setRgAsset]       = useState('');
  const [rgMmPerTip,    setRgMmPerTip]    = useState('');
  const [rgCalSerial,       setRgCalSerial]       = useState('');
  const [rgCalAsset,        setRgCalAsset]        = useState('');
  const [rgCalMm,           setRgCalMm]           = useState('');
  const [gaugePrefilled,    setGaugePrefilled]    = useState(false);
  const [rgCalExpectedTips, setRgCalExpectedTips] = useState('');
  const [rgCalActualTips,   setRgCalActualTips]   = useState('');
  const [rgNotes,       setRgNotes]       = useState(ex('raingauge_problem_notes')?.value_text ?? '');
  const [rgMaintChecks, setRgMaintChecks] = useState(() => parseActs(ex('raingauge_maintenance_checks')));
  const [gaugeCondition, setGaugeCondition] = useState(() => parseActs(ex('gauge_condition')));
  const [gaugeReading,   setGaugeReading]   = useState(ex('gauge_reading')?.value_numeric != null ? String(ex('gauge_reading').value_numeric) : '');
  const [lastEmptied,    setLastEmptied]     = useState(isoToLocalInput(ex('last_emptied')?.value_text));
  const [didTip,         setDidTip]          = useState(() => { const r = ex('did_tip'); return r ? r.value_text === 'yes' : null; });
  const [siteCondition,  setSiteCondition]   = useState(ex('overall_site_condition')?.value_text ?? null);
  const [saveState,      setSaveState]       = useState('idle');

  function toggleAct(setFn, value) {
    setFn(prev => {
      const next = new Set(prev);
      next.has(value) ? next.delete(value) : next.add(value);
      return next;
    });
  }

  function toggleGaugeCondition(value) {
    setGaugeCondition(prev => {
      if (prev.has(value)) return new Set();
      if (value === 'good' || value === 'missing') return new Set([value]);
      const next = new Set(prev);
      next.delete('good');
      next.delete('missing'); // any observable condition means gauge is present
      next.add(value);
      return next;
    });
  }

  // The gauge on site, from its latest instrument record, fills the calibration card (only empty fields)
  useEffect(() => {
    if (!stationId) return;
    getInstrumentHistory(stationId).then(h => {
      const g = latestInstrument(h, 'raingauge');
      if (!g) return;
      setRgCalSerial(v => v || g.serial_no);
      setRgCalAsset(v => v || g.asset_no);
      setRgCalMm(v => v || (g.mm_per_tip != null ? String(g.mm_per_tip) : ''));
      setGaugePrefilled(true);
    }).catch(() => {});
  }, [stationId]);

  const hasLoggerDeploy       = loggerActs.has('logger_deploy');
  const hasLoggerMaintenance  = loggerActs.has('logger_maintenance') || loggerActs.has('logger_download');
  const hasLoggerProblem      = [...loggerActs].some(v => LOGGER_PROBLEM.has(v));
  const hasRgDeploy       = rgActs.has('raingauge_deploy');
  const hasRgCal          = rgActs.has('raingauge_calibrate') || rgActs.has('raingauge_calibration_check');
  const hasRgProblem      = [...rgActs].some(v => RAINGAUGE_PROBLEM.has(v)) || gaugeCondition.has('missing');
  const hasMaintenance    = rgActs.has('raingauge_maintenance');

  async function handleSaveAll() {
    setSaveState('saving');
    const now = new Date().toISOString();
    const saves = [];

    if (loggerActs.size > 0)
      saves.push(() => onSave({ reading_type: 'logger_activities', value_text: JSON.stringify([...loggerActs]), recorded_at: now }));
    if (rgActs.size > 0)
      saves.push(() => onSave({ reading_type: 'raingauge_activities', value_text: JSON.stringify([...rgActs]), recorded_at: now }));

    if (hasLoggerDeploy && (loggerSerial.trim() || loggerAsset.trim()))
      saves.push(() => saveInstrument(visitId, stationId, {
        instrument_type: 'datalogger', serial_no: loggerSerial.trim() || null, asset_no: loggerAsset.trim() || null,
        mm_per_tip: null, visit_id: visitId,
        notes: 'Recorded on-site by technician during visit',
      }));

    if (hasLoggerMaintenance && loggerMaintChecks.size > 0)
      saves.push(() => onSave({ reading_type: 'logger_maintenance_checks', value_text: JSON.stringify([...loggerMaintChecks]), recorded_at: now }));
    if (hasLoggerProblem && loggerNotes.trim())
      saves.push(() => onSave({ reading_type: 'logger_problem_notes', value_text: loggerNotes, recorded_at: now }));
    if (battery)
      saves.push(() => onSave({ reading_type: 'battery_voltage', value_numeric: parseFloat(battery), unit: '%', recorded_at: now }));
    if (memory)
      saves.push(() => onSave({ reading_type: 'memory_used_pct', value_numeric: parseFloat(memory), unit: '%', recorded_at: now }));

    if (hasRgDeploy && (rgSerial.trim() || rgAsset.trim()))
      saves.push(() => saveInstrument(visitId, stationId, {
        instrument_type: 'raingauge', serial_no: rgSerial.trim() || null, asset_no: rgAsset.trim() || null,
        mm_per_tip: rgMmPerTip ? parseFloat(rgMmPerTip) : 0.254,
        visit_id: visitId,
        notes: 'Recorded on-site by technician during visit',
      }));

    if (hasRgCal && (rgCalSerial.trim() || rgCalAsset.trim()) && rgCalMm)
      saves.push(() => saveInstrument(visitId, stationId, {
        instrument_type: 'raingauge', serial_no: rgCalSerial.trim() || null, asset_no: rgCalAsset.trim() || null,
        mm_per_tip: parseFloat(rgCalMm), visit_id: visitId,
        notes: rgActs.has('raingauge_calibrate') ? 'Calibration recorded on-site' : 'Calibration check — factor confirmed',
      }));
    if (rgActs.has('raingauge_calibration_check')) {
      if (rgCalExpectedTips) saves.push(() => onSave({ reading_type: 'cal_check_expected_tips', value_numeric: parseFloat(rgCalExpectedTips), recorded_at: now }));
      if (rgCalActualTips)   saves.push(() => onSave({ reading_type: 'cal_check_actual_tips',   value_numeric: parseFloat(rgCalActualTips),   recorded_at: now }));
    }

    if (hasMaintenance && rgMaintChecks.size > 0)
      saves.push(() => onSave({ reading_type: 'raingauge_maintenance_checks', value_text: JSON.stringify([...rgMaintChecks]), recorded_at: now }));
    if (hasRgProblem && rgNotes.trim())
      saves.push(() => onSave({ reading_type: 'raingauge_problem_notes', value_text: rgNotes, recorded_at: now }));
    if (gaugeCondition.size > 0)
      saves.push(() => onSave({ reading_type: 'gauge_condition', value_text: JSON.stringify([...gaugeCondition]), recorded_at: now }));
    if (gaugeReading)
      saves.push(() => onSave({ reading_type: 'gauge_reading', value_numeric: parseFloat(gaugeReading), unit: 'mm', recorded_at: now }));
    if (lastEmptied)
      saves.push(() => onSave({ reading_type: 'last_emptied', value_text: new Date(lastEmptied).toISOString(), recorded_at: now }));
    if (didTip !== null)
      saves.push(() => onSave({ reading_type: 'did_tip', value_text: didTip ? 'yes' : 'no', recorded_at: now }));
    if (siteCondition)
      saves.push(() => onSave({ reading_type: 'overall_site_condition', value_text: siteCondition, recorded_at: now }));
    if (isDownload && fileDownloaded) saves.push(() => onSave({ reading_type: 'file_downloaded', value_text: fileDownloaded, recorded_at: now }));
    else if (!isDownload && ex('file_downloaded')) saves.push(() => onDelete('file_downloaded'));

    try {
      const queued = await runSaves(saves);
      setSaveState(queued ? 'queued' : 'idle');
    } catch {
      setSaveState('error');
    }
  }

  // Collecting data (a download) needs the full set; any other purpose needs the work done and the site condition
  const routine = isRoutine([...loggerActs, ...rgActs]);
  const canSave = !routine
    ? (loggerActs.size > 0 || rgActs.size > 0) && !!siteCondition
    : loggerActs.size > 0 && rgActs.size > 0 && gaugeCondition.size > 0 && !!siteCondition
      && (hasRgProblem || didTip !== null);
  const canSaveAll = canSave && (!isDownload || !!fileDownloaded);

  return (
    <>
      {/* ── RAINGAUGE ────────────────────────────────────────────── */}
      <SectionDivider label="Raingauge" />

      <div className="form-card">
        <div className="text-[12px] font-medium text-text-dark mb-2">
          Purpose of visit? <span className="text-warning text-[11px]">*</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {RAINGAUGE_ACTS.map(opt => (
            <button key={opt.value}
              data-selected={rgActs.has(opt.value) ? 'true' : undefined}
              onClick={() => toggleAct(setRgActs, opt.value)}
              className="note-chip">
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {hasRgDeploy && (
        <div className="form-card" style={{ borderColor: '#BBF7D0' }}>
          <div className="text-[12px] font-medium text-text-dark mb-2">New raingauge</div>
          <div className="flex flex-col gap-2">
            <input type="text" value={rgSerial} onChange={e => setRgSerial(e.target.value)}
              placeholder="New serial no. (from instrument label)"
              className={`field-input w-full ${rgSerial ? 'field-input--active' : ''}`}
              style={{ height: 36 }} />
            <input type="text" value={rgAsset} onChange={e => setRgAsset(e.target.value)}
              placeholder="Asset no. (if no serial)"
              className={`field-input w-full ${rgAsset ? 'field-input--active' : ''}`}
              style={{ height: 36 }} />
            <div className="relative">
              <input type="number" step="0.001" value={rgMmPerTip} onChange={e => setRgMmPerTip(e.target.value)}
                placeholder="mm per tip — leave blank for 0.254 default"
                className={`field-input w-full ${rgMmPerTip ? 'field-input--active' : ''}`}
                style={{ height: 36, paddingRight: 60 }} />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">mm/tip</span>
            </div>
          </div>
        </div>
      )}

      {hasRgCal && (
        <div className="form-card" style={{ borderColor: '#DBEAFE' }}>
          <div className="text-[12px] font-medium text-text-dark mb-2">
            {rgActs.has('raingauge_calibrate') ? 'Calibration details' : 'Calibration check'}
          </div>
          {gaugePrefilled && (
            <div className="text-[11px] text-text-light mb-2">Filled from the gauge on record. Change anything that differs.</div>
          )}
          <div className="flex flex-col gap-2">
            <input type="text" value={rgCalSerial} onChange={e => setRgCalSerial(e.target.value)}
              placeholder="Gauge serial no."
              className={`field-input w-full ${rgCalSerial ? 'field-input--active' : ''}`}
              style={{ height: 36 }} />
            <input type="text" value={rgCalAsset} onChange={e => setRgCalAsset(e.target.value)}
              placeholder="Gauge asset no. (if no serial)"
              className={`field-input w-full ${rgCalAsset ? 'field-input--active' : ''}`}
              style={{ height: 36 }} />
            <div className="relative">
              <input type="number" step="0.001" value={rgCalMm} onChange={e => setRgCalMm(e.target.value)}
                placeholder="Confirmed mm per tip (e.g. 0.254)"
                className={`field-input w-full ${rgCalMm ? 'field-input--active' : ''}`}
                style={{ height: 36, paddingRight: 60 }} />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">mm/tip</span>
            </div>
          </div>
          {rgActs.has('raingauge_calibration_check') && (
            <div className="mt-3 pt-3" style={{ borderTop: '1px solid var(--color-border)' }}>
              <div className="text-[11px] text-text-light mb-2">
                Pour a known volume through the gauge and record the tip counts.
              </div>
              <div className="flex gap-3">
                <div className="flex flex-col gap-1 flex-1">
                  <span className="text-[11px] text-text-light font-medium">Expected tips</span>
                  <input type="number" step="1" min="0" value={rgCalExpectedTips} onChange={e => setRgCalExpectedTips(e.target.value)}
                    placeholder="e.g. 100"
                    className={`field-input w-full ${rgCalExpectedTips ? 'field-input--active' : ''}`}
                    style={{ height: 36 }} />
                </div>
                <div className="flex flex-col gap-1 flex-1">
                  <span className="text-[11px] text-text-light font-medium">Actual tips</span>
                  <input type="number" step="1" min="0" value={rgCalActualTips} onChange={e => setRgCalActualTips(e.target.value)}
                    placeholder="e.g. 97"
                    className={`field-input w-full ${rgCalActualTips ? 'field-input--active' : ''}`}
                    style={{ height: 36 }} />
                </div>
              </div>
              {rgCalExpectedTips && rgCalActualTips && (() => {
                const pct = ((parseFloat(rgCalActualTips) / parseFloat(rgCalExpectedTips)) * 100).toFixed(1);
                const drift = Math.abs(100 - parseFloat(pct));
                const pass = drift <= 3;
                return (
                  <div className="mt-2 flex items-center gap-2">
                    <span className="text-[11px] font-medium" style={{ color: pass ? 'var(--color-success)' : 'var(--color-error)' }}>
                      {pass ? '✓ Pass' : '⚠ Fail'}
                    </span>
                    <span className="text-[11px] text-text-light">
                      {pct}% accuracy ({drift.toFixed(1)}% drift) —{' '}
                      {pass ? 'proceed to calibration' : 'do not calibrate, flag for inspection'}
                    </span>
                  </div>
                );
              })()}
            </div>
          )}
        </div>
      )}

      {hasMaintenance && (
        <div className="form-card">
          <div className="text-[12px] font-medium text-text-dark mb-1.5">Routine maintenance checks</div>
          <div className="text-[11px] text-text-light mb-2.5">Select all completed.</div>
          <div className="flex flex-wrap gap-1.5">
            {RG_MAINT_CHECKS.map(opt => (
              <button key={opt}
                data-selected={rgMaintChecks.has(opt) ? 'true' : undefined}
                onClick={() => toggleAct(setRgMaintChecks, opt)}
                className="note-chip">
                {opt}
              </button>
            ))}
          </div>
        </div>
      )}

      {!hasRgProblem && (
        <>
          <div className="form-card">
            <div className="flex items-baseline justify-between mb-1.5">
              <div className="text-[12px] font-medium text-text-dark">Rainfall accumulated in gauge</div>
              <span className="text-[10px] text-text-light">Optional</span>
            </div>
            <div className="relative" style={{ display: 'inline-block' }}>
              <input type="number" step="0.01" value={gaugeReading} onChange={e => setGaugeReading(e.target.value)}
                placeholder="0.0"
                className={`field-input ${gaugeReading ? 'field-input--active' : ''}`}
                style={{ height: '36px', width: 120, paddingRight: '34px' }} />
              <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">mm</span>
            </div>
          </div>

          <div className="form-card">
            <div className="flex items-baseline justify-between mb-1.5">
              <div className="text-[12px] font-medium text-text-dark">When did you last check the gauge?</div>
              <span className="text-[10px] text-text-light">Optional</span>
            </div>
            <div className="flex gap-2.5">
              <div className="flex-1">
                <div className="text-[11px] text-text-light font-medium mb-1">Date</div>
                <input type="date"
                  value={lastEmptied ? lastEmptied.slice(0, 10) : ''}
                  onChange={e => setLastEmptied(e.target.value + 'T' + (lastEmptied ? lastEmptied.slice(11) : '00:00'))}
                  className={`field-input ${lastEmptied ? 'field-input--active' : ''}`} />
              </div>
              <div className="flex-1">
                <div className="text-[11px] text-text-light font-medium mb-1">Time</div>
                <input type="time"
                  value={lastEmptied ? lastEmptied.slice(11) : ''}
                  onChange={e => setLastEmptied((lastEmptied ? lastEmptied.slice(0, 10) : new Date().toISOString().slice(0, 10)) + 'T' + e.target.value)}
                  className={`field-input ${lastEmptied ? 'field-input--active' : ''}`} />
              </div>
            </div>
          </div>

          <div className="form-card">
            <div className="text-[12px] font-medium text-text-dark mb-2">
              Did you tip the bucket manually?
              {didTip === null && <span style={{ color: 'var(--color-error)', marginLeft: 4 }}>*</span>}
            </div>
            <div className="flex flex-wrap gap-1.5">
              <button className="note-chip" data-selected={didTip === true  ? 'true' : undefined}
                onClick={() => setDidTip(v => v === true  ? null : true)}>Yes</button>
              <button className="note-chip" data-selected={didTip === false ? 'true' : undefined}
                onClick={() => setDidTip(v => v === false ? null : false)}>No</button>
            </div>
          </div>
        </>
      )}

      <div className="form-card">
        <div className="flex items-baseline justify-between mb-2">
          <div className="text-[12px] font-medium text-text-dark">Raingauge condition <span className="text-warning text-[11px]">*</span></div>
          <span className="text-[10px] text-text-light">How did you find the gauge?</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {[{ value: 'good', label: 'Good' }, { value: 'missing', label: 'Missing' }, { value: 'mechanism_washed', label: 'Mechanism washed' }, { value: 'blocked', label: 'Blocked' }, { value: 'bucket_obstructed', label: 'Bucket obstructed' }, { value: 'orifice_missing', label: 'Orifice missing' }, { value: 'debris', label: 'Debris inside' }, { value: 'damaged', label: 'Damaged' }, { value: 'submerged', label: 'Submerged' }].map(opt => (
            <button key={opt.value} data-selected={gaugeCondition.has(opt.value) ? 'true' : undefined}
              onClick={() => toggleGaugeCondition(opt.value)}
              className="note-chip">{opt.label}</button>
          ))}
        </div>
      </div>

      {hasRgProblem && (
        <div className="form-card" style={{ borderColor: '#FDE68A' }}>
          <div className="text-[12px] font-medium text-text-dark mb-1">
            Notes <span className="text-warning text-[11px]">*</span>
          </div>
          <textarea value={rgNotes} onChange={e => setRgNotes(e.target.value)}
            placeholder="e.g. Raingauge was missing — mounting bracket removed."
            rows={3} className="notes-textarea w-full" />
        </div>
      )}

      {/* ── LOGGER ──────────────────────────────────────────────── */}
      <SectionDivider label="Logger" />

      <div className="form-card">
        <div className="text-[12px] font-medium text-text-dark mb-2">
          Logger activity <span className="text-warning text-[11px]">*</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {LOGGER_ACTS.map(opt => (
            <button key={opt.value}
              data-selected={loggerActs.has(opt.value) ? 'true' : undefined}
              onClick={() => toggleAct(setLoggerActs, opt.value)}
              className="note-chip">
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {hasLoggerProblem && (
        <div className="form-card" style={{ borderColor: '#FDE68A' }}>
          <div className="text-[12px] font-medium text-text-dark mb-1">
            Notes <span className="text-warning text-[11px]">*</span>
          </div>
          <textarea value={loggerNotes} onChange={e => setLoggerNotes(e.target.value)}
            placeholder="e.g. Logger was missing from mount — bracket broken. No data since last visit."
            rows={3} className="notes-textarea w-full" />
        </div>
      )}

      {hasLoggerDeploy && (
        <div className="form-card" style={{ borderColor: '#BBF7D0' }}>
          <div className="text-[12px] font-medium text-text-dark mb-2">New logger serial or asset no.</div>
          <div className="flex flex-col gap-2">
            <input type="text" value={loggerSerial} onChange={e => setLoggerSerial(e.target.value)}
              placeholder="Serial no. (from instrument label)"
              className={`field-input w-full ${loggerSerial ? 'field-input--active' : ''}`}
              style={{ height: 36 }} />
            <input type="text" value={loggerAsset} onChange={e => setLoggerAsset(e.target.value)}
              placeholder="Asset no. (if no serial)"
              className={`field-input w-full ${loggerAsset ? 'field-input--active' : ''}`}
              style={{ height: 36 }} />
          </div>
        </div>
      )}

      {!hasLoggerProblem && (
        <div className="form-card">
          <div className="flex items-baseline justify-between mb-2">
            <div className="text-[12px] font-medium text-text-dark">Logger readings</div>
            <span className="text-[10px] text-text-light">From HOBO display (Optional)</span>
          </div>
          <div className="flex gap-8">
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-text-light font-medium">Battery</span>
              <div className="relative">
                <input type="number" step="1" min="0" max="100" value={battery} onChange={e => setBattery(e.target.value)}
                  placeholder="—"
                  className={`field-input ${battery ? 'field-input--active' : ''}`}
                  style={{ height: '36px', width: 120, paddingRight: '28px' }} />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">%</span>
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-text-light font-medium">Memory used</span>
              <div className="relative">
                <input type="number" step="1" min="0" max="100" value={memory} onChange={e => setMemory(e.target.value)}
                  placeholder="—"
                  className={`field-input ${memory ? 'field-input--active' : ''}`}
                  style={{ height: '36px', width: 120, paddingRight: '28px' }} />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">%</span>
              </div>
            </div>
          </div>
        </div>
      )}

      {hasLoggerMaintenance && (
        <div className="form-card">
          <div className="text-[12px] font-medium text-text-dark mb-1.5">Logger checks</div>
          <div className="text-[11px] text-text-light mb-2.5">Select all that apply.</div>
          <div className="flex flex-wrap gap-1.5">
            {LOGGER_MAINT_CHECKS.map(opt => (
              <button key={opt}
                data-selected={loggerMaintChecks.has(opt) ? 'true' : undefined}
                onClick={() => toggleAct(setLoggerMaintChecks, opt)}
                className="note-chip">
                {opt}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* ── SITE ─────────────────────────────────────────────────── */}
      <SectionDivider label="Site" />

      <div className="form-card">
        <div className="text-[13px] font-bold text-text-dark mb-3">
          Overall site condition <span className="text-warning text-[11px]">*</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {[
            { value: 'good',     label: 'Good'     },
            { value: 'fair',     label: 'Fair'     },
            { value: 'poor',     label: 'Poor',     danger: true },
            { value: 'critical', label: 'Critical', danger: true },
          ].map(opt => (
            <button key={opt.value}
              data-selected={siteCondition === opt.value ? 'true' : undefined}
              data-danger={opt.danger ? 'true' : undefined}
              onClick={() => setSiteCondition(v => v === opt.value ? null : opt.value)}
              className="note-chip">
              {opt.label}
            </button>
          ))}
        </div>
      </div>

      {isDownload && (
        <div className="form-card">
          <div className="text-[12px] font-medium text-text-dark mb-2">
            File downloaded? <span className="text-warning text-[11px]">*</span>
          </div>
          <div className="flex gap-1.5">
            {[['yes', 'Yes'], ['no', 'No']].map(([value, label]) => (
              <button key={value}
                data-selected={fileDownloaded === value ? 'true' : undefined}
                onClick={() => { setFileDownloaded(fileDownloaded === value ? null : value); setSaveState('idle'); }}
                className="note-chip">
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {saveState === 'error' && (
        <div className="text-[12px] text-error text-center mb-2">Save failed — check connection and try again.</div>
      )}
      <button
        onClick={handleSaveAll}
        disabled={!canSaveAll || saveState === 'saving'}
        className="w-full h-12 rounded-xl text-[15px] font-bold border-none transition-opacity mt-1 mb-2 bg-navy text-white"
        style={{ opacity: (!canSaveAll || saveState === 'saving') ? 0.4 : 1 }}
      >
        {saveState === 'saving' ? 'Saving…' : saveState === 'queued' ? '≡ Queued' : saveState === 'error' ? 'Retry' : 'Save'}
      </button>
    </>
  );
}

function BarologgerForm({ saved, onSave, onDelete }) {
  function ex(type) { return saved.find(r => r.reading_type === type); }

  function parseActs(reading) {
    if (!reading?.value_text) return new Set();
    try { return new Set(JSON.parse(reading.value_text)); } catch { return new Set(); }
  }

  const isAlreadySaved = !!(ex('logger_activities') && ex('overall_site_condition'));
  const [saveState,   setSaveState]   = useState(isAlreadySaved ? 'saved' : 'idle');
  const locked = saveState === 'saved';

  const [loggerActs,  setLoggerActs]  = useState(() => parseActs(ex('logger_activities')));
  const [battery,     setBattery]     = useState(ex('battery_voltage')?.value_numeric != null ? String(ex('battery_voltage').value_numeric) : '');
  const [loggerCond,  setLoggerCond]  = useState(ex('overall_site_condition')?.value_text ?? null);
  // Asked last on a download visit: a damaged logger (water inside) may not give up its file
  const [fileDownloaded, setFileDownloaded] = useState(ex('file_downloaded')?.value_text ?? null);
  const isDownload = loggerActs.has('logger_download');

  function toggleAct(value) {
    if (locked) return;
    setLoggerActs(prev => {
      const next = new Set(prev);
      next.has(value) ? next.delete(value) : next.add(value);
      return next;
    });
    setSaveState('idle');
  }

  async function handleSaveAll() {
    setSaveState('saving');
    const now = new Date().toISOString();
    const saves = [];
    saves.push(() => onSave({ reading_type: 'logger_activities', value_text: JSON.stringify([...loggerActs]), recorded_at: now }));
    if (battery) saves.push(() => onSave({ reading_type: 'battery_voltage', value_numeric: parseFloat(battery), unit: '%', recorded_at: now }));
    saves.push(() => onSave({ reading_type: 'overall_site_condition', value_text: loggerCond, recorded_at: now }));
    if (isDownload && fileDownloaded) saves.push(() => onSave({ reading_type: 'file_downloaded', value_text: fileDownloaded, recorded_at: now }));
    else if (!isDownload && ex('file_downloaded')) saves.push(() => onDelete('file_downloaded'));
    try {
      const queued = await runSaves(saves);
      setSaveState(queued ? 'queued' : 'saved');
    } catch {
      setSaveState('error');
    }
  }

  const canSave = !locked && loggerActs.size > 0 && !!loggerCond && (!isDownload || !!fileDownloaded);

  const SITE_CONDS = [
    { value: 'good',     label: 'Good' },
    { value: 'fair',     label: 'Fair' },
    { value: 'poor',     label: 'Poor' },
    { value: 'critical', label: 'Critical' },
  ];

  return (
    <>
      <div className="form-card">
        <div className="text-[12px] font-medium text-text-dark mb-2">
          Logger activity <span className="text-warning text-[11px]">*</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {LOGGER_ACTS.map(({ value, label }) => (
            <button key={value}
              data-selected={loggerActs.has(value) ? 'true' : undefined}
              onClick={() => toggleAct(value)}
              className="note-chip">
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="form-card">
        <div className="flex items-baseline justify-between mb-1.5">
          <div className="text-[12px] font-medium text-text-dark">Battery level</div>
        </div>
        <div className="relative" style={{ display: 'inline-block' }}>
          <input type="number" step="1" min="0" max="100" placeholder="0"
            value={battery} onChange={e => { setBattery(e.target.value); setSaveState('idle'); }}
            disabled={locked}
            className={`field-input ${battery ? 'field-input--active' : ''}`}
            style={{ height: 36, width: 110, paddingRight: 28 }} />
          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">%</span>
        </div>
      </div>

      <div className="form-card">
        <div className="text-[12px] font-medium text-text-dark mb-2">
          Logger condition <span className="text-warning text-[11px]">*</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {SITE_CONDS.map(({ value, label }) => (
            <button key={value}
              data-selected={loggerCond === value ? 'true' : undefined}
              onClick={() => { if (!locked) { setLoggerCond(loggerCond === value ? null : value); setSaveState('idle'); } }}
              className="note-chip">
              {label}
            </button>
          ))}
        </div>
      </div>

      {isDownload && (
        <div className="form-card">
          <div className="text-[12px] font-medium text-text-dark mb-2">
            File downloaded? <span className="text-warning text-[11px]">*</span>
          </div>
          <div className="flex gap-1.5">
            {[['yes', 'Yes'], ['no', 'No']].map(([value, label]) => (
              <button key={value}
                data-selected={fileDownloaded === value ? 'true' : undefined}
                onClick={() => { if (!locked) { setFileDownloaded(fileDownloaded === value ? null : value); setSaveState('idle'); } }}
                disabled={locked}
                className="note-chip">
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {saveState === 'error' && (
        <div className="form-card" style={{ borderColor: 'var(--color-error)' }}>
          <div className="text-[12px] text-error">Save failed — tap to retry.</div>
        </div>
      )}
      <button
        onClick={handleSaveAll}
        disabled={!canSave || saveState === 'saving'}
        style={{ opacity: (!canSave || saveState === 'saving') ? 0.4 : 1, background: 'var(--color-navy)' }}
        className="w-full h-12 rounded-xl font-bold text-white transition-colors">
        {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? '✓ Saved' : saveState === 'queued' ? '≡ Queued' : saveState === 'error' ? 'Retry' : 'Save'}
      </button>
    </>
  );
}

function GroundwaterForm({ saved, onSave, onDelete, stationId }) {
  function ex(type) { return saved.find(r => r.reading_type === type); }

  const [stationCasingHt, setStationCasingHt] = useState(null);
  const [wellDepth, setWellDepth] = useState(null);
  useEffect(() => {
    if (stationId) getStationById(stationId).then(s => {
      const ht = s?.casing_ht_m ?? null;
      setStationCasingHt(ht);
      setWellDepth(s?.well_depth_m != null ? Number(s.well_depth_m) + Number(ht ?? 0) : null);
      if (ht != null && !ex('casing_ht_verification')) setCasingVerify(String(ht));
    }).catch(() => {});
  }, [stationId]);

  function parseActs(reading) {
    if (!reading?.value_text) return new Set();
    try { return new Set(JSON.parse(reading.value_text)); } catch { return new Set(); }
  }

  const isAlreadySaved = !!(
    ex('logger_activities') && ((ex('dipper_depth') && ex('dipper_time')) || ex('dipper_not_taken')) &&
    ex('overall_site_condition')
  );
  const [saveState,    setSaveState]    = useState(isAlreadySaved ? 'saved' : 'idle');
  const locked = saveState === 'saved';

  const [loggerActs,   setLoggerActs]   = useState(() => parseActs(ex('logger_activities')));
  const [maintChecks,  setMaintChecks]  = useState(() => parseActs(ex('logger_maintenance_checks')));
  const [dipperDepth,  setDipperDepth]  = useState(ex('dipper_depth')?.value_numeric != null ? String(ex('dipper_depth').value_numeric) : '');
  const [dipperTime,   setDipperTime]   = useState(ex('dipper_time')?.value_text ?? '');
  const [noDipper,     setNoDipper]     = useState(!!ex('dipper_not_taken'));
  const [noDipperWhy,  setNoDipperWhy]  = useState(ex('dipper_not_taken')?.value_text ?? '');
  // Asked last on a download visit: a damaged logger (water inside) may not give up its file
  const [fileDownloaded, setFileDownloaded] = useState(ex('file_downloaded')?.value_text ?? null);
  const isDownload = loggerActs.has('logger_download');
  const [casingVerify, setCasingVerify] = useState(ex('casing_ht_verification')?.value_numeric != null ? String(ex('casing_ht_verification').value_numeric) : '');
  const [waterColour,  setWaterColour]  = useState(ex('water_colour')?.value_text ?? null);
  const [battery,      setBattery]      = useState(ex('battery_voltage')?.value_numeric != null ? String(ex('battery_voltage').value_numeric) : '');
  const [siteCond,     setSiteCond]     = useState(ex('overall_site_condition')?.value_text ?? null);

  const hasMaintenance = loggerActs.has('logger_maintenance');

  function toggleAct(value) {
    if (locked) return;
    setLoggerActs(prev => {
      const next = new Set(prev);
      next.has(value) ? next.delete(value) : next.add(value);
      return next;
    });
    setSaveState('idle');
  }

  function toggleMaint(label) {
    if (locked) return;
    setMaintChecks(prev => {
      const next = new Set(prev);
      next.has(label) ? next.delete(label) : next.add(label);
      return next;
    });
  }

  async function handleSaveAll() {
    setSaveState('saving');
    const now = new Date().toISOString();
    const saves = [];

    saves.push(() => onSave({ reading_type: 'logger_activities', value_text: JSON.stringify([...loggerActs]), recorded_at: now }));
    if (hasMaintenance && maintChecks.size > 0)
      saves.push(() => onSave({ reading_type: 'logger_maintenance_checks', value_text: JSON.stringify([...maintChecks]), recorded_at: now }));
    if (noDipper) {
      saves.push(() => onSave({ reading_type: 'dipper_not_taken', value_text: noDipperWhy.trim(), recorded_at: now }));
      if (ex('dipper_depth')) saves.push(() => onDelete('dipper_depth'));
      if (ex('dipper_time'))  saves.push(() => onDelete('dipper_time'));
    } else if (dipperDepth !== '' && dipperTime) {   // optional in a maintenance visit
      saves.push(() => onSave({ reading_type: 'dipper_depth', value_numeric: parseFloat(dipperDepth), unit: 'm', recorded_at: now }));
      saves.push(() => onSave({ reading_type: 'dipper_time', value_text: dipperTime, recorded_at: now }));
      if (ex('dipper_not_taken')) saves.push(() => onDelete('dipper_not_taken'));
    }
    if (casingVerify)
      saves.push(() => onSave({ reading_type: 'casing_ht_verification', value_numeric: parseFloat(casingVerify), unit: 'm', recorded_at: now }));
    if (waterColour)
      saves.push(() => onSave({ reading_type: 'water_colour', value_text: waterColour, recorded_at: now }));
    if (battery)
      saves.push(() => onSave({ reading_type: 'battery_voltage', value_numeric: parseFloat(battery), unit: '%', recorded_at: now }));
    saves.push(() => onSave({ reading_type: 'overall_site_condition', value_text: siteCond, recorded_at: now }));
    if (isDownload && fileDownloaded) saves.push(() => onSave({ reading_type: 'file_downloaded', value_text: fileDownloaded, recorded_at: now }));
    else if (!isDownload && ex('file_downloaded')) saves.push(() => onDelete('file_downloaded'));

    try {
      const queued = await runSaves(saves);
      setSaveState(queued ? 'queued' : 'saved');
    } catch {
      setSaveState('error');
    }
  }

  // Measured from the top of the casing, so it can't be more than the well depth plus the casing
  const tooDeep = !noDipper && wellDepth != null && dipperDepth !== '' && parseFloat(dipperDepth) > wellDepth;

  // The dipper reading goes with a download; other purposes need only the work done and the site condition
  const canSave = !locked && !tooDeep && loggerActs.size > 0 && !!siteCond
    && (!isRoutine([...loggerActs]) || (noDipper ? !!noDipperWhy.trim() : (!!dipperDepth && !!dipperTime)))
    && (!isDownload || !!fileDownloaded);

  const WATER_COLOURS = [
    { value: 'clear',  label: 'Clear' },
    { value: 'turbid', label: 'Turbid' },
    { value: 'brown',  label: 'Brown' },
    { value: 'black',  label: 'Black' },
    { value: 'dry',    label: 'Dry — no water' },
  ];
  const SITE_CONDS = [
    { value: 'good',     label: 'Good' },
    { value: 'fair',     label: 'Fair' },
    { value: 'poor',     label: 'Poor' },
    { value: 'critical', label: 'Critical' },
  ];

  return (
    <>
      {/* A — Logger activity */}
      <SectionDivider label="Logger" />

      <div className="form-card">
        <div className="text-[12px] font-medium text-text-dark mb-2">
          Logger activity <span className="text-warning text-[11px]">*</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {LOGGER_ACTS.map(({ value, label }) => (
            <button key={value}
              data-selected={loggerActs.has(value) ? 'true' : undefined}
              onClick={() => toggleAct(value)}
              className="note-chip">
              {label}
            </button>
          ))}
        </div>
      </div>

      {hasMaintenance && (
        <div className="form-card">
          <div className="text-[12px] font-medium text-text-dark mb-1.5">Maintenance checks</div>
          <div className="text-[11px] text-text-light mb-2.5">Select all completed.</div>
          <div className="flex flex-wrap gap-1.5">
            {LOGGER_MAINT_CHECKS.map(label => (
              <button key={label}
                data-selected={maintChecks.has(label) ? 'true' : undefined}
                onClick={() => toggleMaint(label)}
                className="note-chip">
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {/* B — Dipper reading */}
      <SectionDivider label="Dipper reading" />

      <div className="form-card">
        <button
          data-selected={noDipper ? 'true' : undefined}
          onClick={() => { if (!locked) { setNoDipper(v => !v); setSaveState('idle'); } }}
          disabled={locked}
          className="note-chip mb-2.5"
        >No dipper reading</button>
        {noDipper ? (
          <div className="flex flex-col gap-1">
            <span className="text-[11px] text-text-light font-medium">Reason <span className="text-warning">*</span></span>
            <textarea rows={2} value={noDipperWhy} disabled={locked}
              onChange={e => { setNoDipperWhy(e.target.value); setSaveState('idle'); }}
              placeholder="e.g. Logger washed away, borehole flooded"
              className={`field-input ${noDipperWhy.trim() ? 'field-input--active' : ''}`}
              style={{ height: 'auto', padding: 8 }} />
          </div>
        ) : (
          <div className="flex gap-3 flex-wrap">
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-text-light font-medium">Depth <span className="text-warning">*</span></span>
              <div className="relative" style={{ display: 'inline-block' }}>
                <input type="number" step="0.001" placeholder="0.000"
                  value={dipperDepth} onChange={e => { setDipperDepth(e.target.value); setSaveState('idle'); }}
                  disabled={locked}
                  className={`field-input ${dipperDepth ? 'field-input--active' : ''}`}
                  style={{ height: 36, width: 110, paddingRight: 28 }} />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">m</span>
              </div>
            </div>
            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-text-light font-medium">Read time <span className="text-warning">*</span></span>
              <input type="time"
                value={dipperTime} onChange={e => { setDipperTime(e.target.value); setSaveState('idle'); }}
                disabled={locked}
                className={`field-input ${dipperTime ? 'field-input--active' : ''}`}
                style={{ height: 36 }} />
            </div>
            {tooDeep && <p className="w-full text-[11px] text-error">Deeper than the well ({wellDepth.toFixed(2)} m). Check the reading.</p>}
          </div>
        )}
      </div>

      <div className="form-card">
        <div className="flex items-baseline gap-2 mb-1.5">
          <span className="text-[12px] font-medium text-text-dark">Casing height</span>
          <span className="text-[10px] text-text-light">(optional)</span>
        </div>
        <div className="relative" style={{ display: 'inline-block' }}>
          <input type="number" step="0.001" placeholder="0.000"
            value={casingVerify} onChange={e => { setCasingVerify(e.target.value); setSaveState('idle'); }}
            disabled={locked}
            className={`field-input ${casingVerify ? 'field-input--active' : ''}`}
            style={{ height: 36, width: 110, paddingRight: 28 }} />
          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">m</span>
        </div>
        {casingVerify && stationCasingHt != null && Math.abs(parseFloat(casingVerify) - stationCasingHt) > 0.005 && (
          <div className="mt-1.5 text-[11px] text-warning font-medium">
            ⚠ Differs from station default by {(parseFloat(casingVerify) - stationCasingHt).toFixed(3)}m — update station record.
          </div>
        )}
      </div>

      {/* C — Wellhead condition */}
      <SectionDivider label="Wellhead condition" />

      <div className="form-card">
        <div className="flex items-baseline justify-between mb-2">
          <div className="text-[12px] font-medium text-text-dark">Water colour / clarity</div>
          <span className="text-[10px] text-text-light">Optional</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {WATER_COLOURS.map(({ value, label }) => (
            <button key={value}
              data-selected={waterColour === value ? 'true' : undefined}
              onClick={() => { if (!locked) { setWaterColour(waterColour === value ? null : value); setSaveState('idle'); } }}
              className="note-chip">
              {label}
            </button>
          ))}
        </div>
      </div>

      <div className="form-card">
        <div className="flex items-baseline justify-between mb-1.5">
          <div className="text-[12px] font-medium text-text-dark">Battery level</div>
        </div>
        <div className="relative" style={{ display: 'inline-block' }}>
          <input type="number" step="1" min="0" max="100" placeholder="0"
            value={battery} onChange={e => { setBattery(e.target.value); setSaveState('idle'); }}
            disabled={locked}
            className={`field-input ${battery ? 'field-input--active' : ''}`}
            style={{ height: 36, width: 110, paddingRight: 28 }} />
          <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">%</span>
        </div>
      </div>

      <div className="form-card">
        <div className="text-[12px] font-medium text-text-dark mb-2">
          Site condition <span className="text-warning text-[11px]">*</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {SITE_CONDS.map(({ value, label }) => (
            <button key={value}
              data-selected={siteCond === value ? 'true' : undefined}
              onClick={() => { if (!locked) { setSiteCond(siteCond === value ? null : value); setSaveState('idle'); } }}
              className="note-chip">
              {label}
            </button>
          ))}
        </div>
      </div>

      {isDownload && (
        <div className="form-card">
          <div className="text-[12px] font-medium text-text-dark mb-2">
            File downloaded? <span className="text-warning text-[11px]">*</span>
          </div>
          <div className="flex gap-1.5">
            {[['yes', 'Yes'], ['no', 'No']].map(([value, label]) => (
              <button key={value}
                data-selected={fileDownloaded === value ? 'true' : undefined}
                onClick={() => { if (!locked) { setFileDownloaded(fileDownloaded === value ? null : value); setSaveState('idle'); } }}
                disabled={locked}
                className="note-chip">
                {label}
              </button>
            ))}
          </div>
        </div>
      )}

      {saveState === 'error' && (
        <div className="form-card" style={{ borderColor: 'var(--color-error)' }}>
          <div className="text-[12px] text-error">Save failed — tap to retry.</div>
        </div>
      )}
      <button
        onClick={handleSaveAll}
        disabled={!canSave || saveState === 'saving'}
        style={{ opacity: (!canSave || saveState === 'saving') ? 0.4 : 1, background: 'var(--color-navy)' }}
        className="w-full h-12 rounded-xl font-bold text-white transition-colors">
        {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? '✓ Saved' : saveState === 'queued' ? '≡ Queued' : saveState === 'error' ? 'Retry' : 'Save'}
      </button>
    </>
  );
}

const POWER_COND = [['good', 'Good'], ['fair', 'Fair'], ['poor', 'Poor'], ['damaged', 'Damaged']];
const LEGACY_COND = { yes: 'good', no: 'poor', true: 'good', false: 'poor' };
const STATIC_POWER = ['solar_panel_capacity_w', 'charge_controller_model', 'battery_capacity_ah'];

function PowerNumRow({ label, val, onChange, unit, ph, locked, fromLast }) {
  return (
    <div className="flex items-center justify-between gap-3">
      <div className="text-[12px] font-medium text-text-dark" style={{ minWidth: 150 }}>
        {label}<span className="text-warning text-[11px] ml-0.5">*</span>
        {fromLast && <div className="text-[10px] font-normal text-text-light">from last visit</div>}
      </div>
      <div className="relative" style={{ width: 150, flexShrink: 0 }}>
        <input type="number" step="0.01" min="0" inputMode="decimal" value={val}
          onChange={e => onChange(e.target.value)}
          disabled={locked} placeholder={ph}
          className={`field-input w-full ${val ? 'field-input--active' : ''}`}
          style={{ height: 34, fontSize: 12, paddingRight: 30 }}
        />
        <span className="absolute right-2 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">{unit}</span>
      </div>
    </div>
  );
}

function MetForm({ saved, onSave, onDelete, stationId, onActsChange, stagedConfirmed = [], extraReady = true, children }) {
  const ex  = type => saved.find(r => r.reading_type === type);
  const num = type => ex(type)?.value_numeric != null ? String(ex(type).value_numeric) : '';

  function normYesNo(v) {
    if (!v) return null;
    if (v === 'true')  return 'yes';
    if (v === 'false') return 'no';
    return v;
  }

  const [metActs,   setMetActs]   = useState(() => {
    const r = ex('met_activities');
    if (!r?.value_text) return new Set();
    try { return new Set(JSON.parse(r.value_text)); } catch { return new Set(); }
  });
  const [cablesCond,  setCablesCond]  = useState(() => normYesNo(ex('cables_condition')?.value_text));
  const [solarCap,    setSolarCap]    = useState(num('solar_panel_capacity_w'));
  const [solarOcv,    setSolarOcv]    = useState(num('solar_panel_voltage'));
  const [ctrlModel,   setCtrlModel]   = useState(ex('charge_controller_model')?.value_text ?? '');
  const [ctrlOut,     setCtrlOut]     = useState(num('charge_controller_voltage'));
  const [ctrlCond,    setCtrlCond]    = useState(() => {
    const v = ex('charge_controller_condition')?.value_text;
    return v ? (LEGACY_COND[v] ?? (POWER_COND.some(([k]) => k === v) ? v : null)) : null;
  });
  const [battAh,      setBattAh]      = useState(num('battery_capacity_ah'));
  const [battDisc,    setBattDisc]    = useState(num('battery_voltage_disconnected'));
  const [battConn,    setBattConn]    = useState(num('battery_voltage_connected'));
  const [siteCond,  setSiteCond]  = useState(ex('overall_site_condition')?.value_text ?? null);
  const [prefilled, setPrefilled] = useState({});
  const maint = !isRoutine([...metActs]);   // not collecting data: the power system and cables are not asked for

  const isAlreadySaved = REQUIRED_TYPES.met.every(t => !!ex(t));
  const [saveState, setSaveState] = useState(isAlreadySaved ? 'saved' : 'idle');
  const locked = saveState === 'saved';

  useEffect(() => {
    if (isAlreadySaved || !stationId) return;
    if (STATIC_POWER.every(t => ex(t))) return;
    getStationPowerSpecs(stationId)
      .then(specs => {
        const filled = {};
        if (!ex('solar_panel_capacity_w') && specs.solar_panel_capacity_w != null) {
          setSolarCap(v => v || String(specs.solar_panel_capacity_w)); filled.solar_panel_capacity_w = true;
        }
        if (!ex('charge_controller_model') && specs.charge_controller_model) {
          setCtrlModel(v => v || String(specs.charge_controller_model)); filled.charge_controller_model = true;
        }
        if (!ex('battery_capacity_ah') && specs.battery_capacity_ah != null) {
          setBattAh(v => v || String(specs.battery_capacity_ah)); filled.battery_capacity_ah = true;
        }
        setPrefilled(filled);
      })
      .catch(() => {});
  }, [stationId]);

  // The previous visit's answers to the condition questions, offered once as a starting point
  const [lastVisit, setLastVisit] = useState(null);
  useEffect(() => {
    if (!isAlreadySaved && stationId) getStationLastVisit(stationId).then(setLastVisit).catch(() => {});
  }, [stationId]); // eslint-disable-line react-hooks/exhaustive-deps
  const lastCtrl   = lastVisit?.readings?.charge_controller_condition?.value_text;
  const lastCables = lastVisit?.readings?.cables_condition?.value_text;
  const lastCtrlOk = lastCtrl ? (LEGACY_COND[lastCtrl] ?? (POWER_COND.some(([k]) => k === lastCtrl) ? lastCtrl : null)) : null;
  const lastCablesOk = lastCables ? normYesNo(lastCables) : null;
  const canCopyLast = !locked && ((lastCtrlOk && !ctrlCond) || (lastCablesOk && !cablesCond));
  function copyLast() {
    if (lastCtrlOk && !ctrlCond) setCtrlCond(lastCtrlOk);
    if (lastCablesOk && !cablesCond) setCablesCond(lastCablesOk);
    setSaveState('idle');
  }

  function toggleAct(value) {
    if (locked) return;
    const next = new Set(metActs);
    next.has(value) ? next.delete(value) : next.add(value);
    setMetActs(next);
    onActsChange(next);
    setSaveState('idle');
  }

  const touch = setter => v => { setter(v); setSaveState('idle'); };

  async function handleSave() {
    setSaveState('saving');
    const now = new Date().toISOString();
    let wentOffline = false;
    async function put(reading) {
      try { await onSave(reading); }
      catch (err) { if (err?.offline) wentOffline = true; else throw err; }
    }
    const numeric = (reading_type, v, unit) => put({ reading_type, value_numeric: parseFloat(v), unit, recorded_at: now });
    try {
      await put({ reading_type: 'met_activities', value_text: JSON.stringify([...metActs]), recorded_at: now });
      if (!maint) {
        await numeric('solar_panel_capacity_w', solarCap, 'W');
        await numeric('solar_panel_voltage', solarOcv, 'V');
        await put({ reading_type: 'charge_controller_model', value_text: ctrlModel.trim(), recorded_at: now });
        await numeric('charge_controller_voltage', ctrlOut, 'V');
        await put({ reading_type: 'charge_controller_condition', value_text: ctrlCond, recorded_at: now });
        await numeric('battery_capacity_ah', battAh, 'Ah');
        await numeric('battery_voltage_disconnected', battDisc, 'V');
        await numeric('battery_voltage_connected', battConn, 'V');
        await put({ reading_type: 'cables_condition', value_text: cablesCond, recorded_at: now });
      }
      await put({ reading_type: 'overall_site_condition', value_text: siteCond, recorded_at: now });

      // Sensor "No change" confirmations are staged on the page and written here, with the rest of the form.
      const staged = new Set(stagedConfirmed.map(String));
      for (const id of staged) {
        await put({ reading_type: maintType(id, 'confirmation'), value_text: 'no_change', recorded_at: now });
      }
      for (const r of saved) {
        const m = parseMaintType(r.reading_type);
        if (m?.key === 'confirmation' && r.value_text === 'no_change' && !staged.has(String(m.sensorId))) {
          await onDelete(r.reading_type);
        }
      }
      setSaveState(wentOffline ? 'queued' : 'saved');
    } catch {
      setSaveState('error');
    }
  }

  const isNum = v => v !== '' && !isNaN(parseFloat(v));
  const canSave = !locked && metActs.size > 0 && !!siteCond && extraReady
    && (maint || (
      isNum(solarCap) && isNum(solarOcv) && ctrlModel.trim() !== '' && isNum(ctrlOut) && !!ctrlCond
      && isNum(battAh) && isNum(battDisc) && isNum(battConn) && !!cablesCond
    ));

  return (
    <>
    <div className="form-card">
      <div className="text-[12px] font-medium text-text-dark mb-2">
        Purpose of visit <span className="text-warning text-[11px]">*</span>
      </div>
      <div className="flex flex-wrap gap-1.5 mb-4">
        {MET_ACTS.map(opt => (
          <button
            key={opt.value}
            data-selected={metActs.has(opt.value) ? 'true' : undefined}
            onClick={() => toggleAct(opt.value)}
            disabled={locked}
            className="note-chip"
          >{opt.label}</button>
        ))}
      </div>

      <div style={{ borderTop: '1px solid var(--color-border)', marginBottom: '0.75rem' }} />

      {!maint && (<>
      <div className="mb-3">
        <div className="text-[11px] font-medium text-text-light mb-2" style={{ letterSpacing: '0.06em' }}>Power system</div>
        {canCopyLast && (
          <div className="mb-2">
            <CopyLastPill onClick={copyLast} />
          </div>
        )}
        <div className="flex flex-col gap-2.5">
          <PowerNumRow label="Solar panel capacity" val={solarCap} onChange={touch(setSolarCap)} unit="W" locked={locked} fromLast={prefilled.solar_panel_capacity_w} />
          <PowerNumRow label="Solar panel voltage (open circuit)" val={solarOcv} onChange={touch(setSolarOcv)} unit="V" locked={locked} />

          <div className="flex items-center justify-between gap-3">
            <div className="text-[12px] font-medium text-text-dark" style={{ minWidth: 150 }}>
              Charge controller model<span className="text-warning text-[11px] ml-0.5">*</span>
              {prefilled.charge_controller_model && <div className="text-[10px] font-normal text-text-light">from last visit</div>}
            </div>
            <input type="text" value={ctrlModel} disabled={locked} placeholder="e.g. 4A MPPT"
              onChange={e => touch(setCtrlModel)(e.target.value)}
              className={`field-input ${ctrlModel ? 'field-input--active' : ''}`}
              style={{ width: 150, height: 34, fontSize: 12, flexShrink: 0 }} />
          </div>

          <PowerNumRow label="Charge controller output voltage" val={ctrlOut} onChange={touch(setCtrlOut)} unit="V" locked={locked} />

          <div className="flex items-center justify-between gap-3">
            <div className="text-[12px] font-medium text-text-dark" style={{ minWidth: 150 }}>
              Charge controller condition<span className="text-warning text-[11px] ml-0.5">*</span>
            </div>
            <select value={ctrlCond ?? ''} disabled={locked}
              onChange={e => touch(setCtrlCond)(e.target.value || null)}
              className="rounded-lg px-2 bg-surface-dark text-text-dark border-none" style={{ width: 150, height: 34, fontSize: 12, flexShrink: 0 }}>
              <option value="">Select…</option>
              {POWER_COND.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
            </select>
          </div>

          <PowerNumRow label="Battery capacity" val={battAh} onChange={touch(setBattAh)} unit="Ah" locked={locked} fromLast={prefilled.battery_capacity_ah} />
          <PowerNumRow label="Battery voltage, charge controller disconnected" val={battDisc} onChange={touch(setBattDisc)} unit="V" locked={locked} />
          <PowerNumRow label="Battery voltage, charge controller connected" val={battConn} onChange={touch(setBattConn)} unit="V" locked={locked} />
        </div>
      </div>

      <div style={{ borderTop: '1px solid var(--color-border)', marginBottom: '0.75rem' }} />

      <div className="mb-3">
        <div className="text-[12px] font-medium text-text-dark mb-1.5">
          Cables intact? <span className="text-warning text-[11px]">*</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {[['Yes', 'yes'], ['No', 'no'], ['N/A', 'n/a']].map(([lbl, v]) => (
            <button key={lbl} onClick={() => !locked && touch(setCablesCond)(cablesCond === v ? null : v)} disabled={locked}
              data-selected={cablesCond === v ? 'true' : undefined}
              className="note-chip"
            >{lbl}</button>
          ))}
        </div>
      </div>

      <div style={{ borderTop: '1px solid var(--color-border)', marginBottom: '0.75rem' }} />

      </>)}

      <div className="mb-4">
        <div className="text-[13px] font-bold text-text-dark mb-2">
          Overall site condition <span className="text-warning text-[11px]">*</span>
        </div>
        <div className="flex flex-wrap gap-1.5">
          {[
            { value: 'good',     label: 'Good' },
            { value: 'fair',     label: 'Fair' },
            { value: 'poor',     label: 'Poor',     danger: true },
            { value: 'critical', label: 'Critical', danger: true },
          ].map(opt => (
            <button key={opt.value}
              data-selected={siteCond === opt.value ? 'true' : undefined}
              data-danger={opt.danger ? 'true' : undefined}
              onClick={() => { if (!locked) { setSiteCond(siteCond === opt.value ? null : opt.value); setSaveState('idle'); } }}
              disabled={locked}
              className="note-chip"
            >{opt.label}</button>
          ))}
        </div>
      </div>

    </div>

      {typeof children === 'function' ? children({ locked }) : children}

      <button
        onClick={handleSave}
        disabled={!canSave || saveState === 'saving'}
        className="w-full h-12 rounded-xl text-[15px] font-bold border-none transition-opacity mt-1 bg-navy text-white"
        style={{ opacity: (!canSave || saveState === 'saving') ? 0.4 : 1 }}
      >
        {saveState === 'saving' ? 'Saving…' : saveState === 'saved' ? '✓ Saved' : saveState === 'queued' ? '≡ Queued' : saveState === 'error' ? 'Retry' : 'Save'}
      </button>
    </>
  );
}

// ── Met sensor confirmation ───────────────────────────────────────────────────


function MetSensorConfirmationSection({ stationId, visitId, saved, locked, onSave, onAllConfirmed, onSensorsChanged, onStaged, sensorScope = null, onScopeChange }) {
  const [sensors,    setSensors]    = useState(null);
  const [types,      setTypes]      = useState([]);
  const [cardState,  setCardState]  = useState({});
  const [changeData, setChangeData] = useState({});
  const [rowErr,     setRowErr]     = useState({});
  const [error,      setError]      = useState(null);

  const confKey = id => maintType(id, 'confirmation');
  const initialState = id => {
    const c = saved.find(r => r.reading_type === confKey(id))?.value_text;
    return c === 'no_change' ? 'confirmed' : c === 'changed' ? 'saved' : 'idle';
  };

  useEffect(() => {
    Promise.all([getStationSensors(stationId), getMetInstrumentTypes()])
      .then(([s, t]) => {
        setSensors(s);
        setTypes(t);
        const init = {};
        s.forEach(sensor => { init[sensor.id] = initialState(sensor.id); });
        setCardState(init);
      })
      .catch(() => setError('Could not load deployed sensors.'));
  }, [stationId]);

  useEffect(() => {
    if (!sensors) return;
    // In a maintenance visit only the chosen sensors need confirming (none chosen = not done)
    const list = scopedSensors(sensors, sensorScope);
    const allDone = list.every(s => ['confirmed', 'saved'].includes(cardState[s.id]));
    onAllConfirmed(scopeIsEmpty(sensorScope) ? false : (list.length === 0 || allDone));
    onStaged(list.filter(s => cardState[s.id] === 'confirmed').map(s => s.id));
  }, [cardState, sensors, sensorScope]);

  function setField(sensorId, field, value) {
    setChangeData(prev => ({ ...prev, [sensorId]: { ...prev[sensorId], [field]: value } }));
  }

  const setRowError = (id, msg) => setRowErr(prev => ({ ...prev, [id]: msg }));
  const setState    = (id, st)  => setCardState(prev => ({ ...prev, [id]: st }));

  async function persistConfirmation(id, value) {
    try {
      await onSave({ reading_type: confKey(id), value_text: value, recorded_at: new Date().toISOString() });
      return true;
    } catch (err) {
      return !!err?.offline;
    }
  }

  function chooseNoChange(sensorId) {
    if (locked) return;
    setRowError(sensorId, null);
    if (cardState[sensorId] === 'confirmed') { setState(sensorId, 'idle'); return; }
    setChangeData(prev => { const n = { ...prev }; delete n[sensorId]; return n; });
    setState(sensorId, 'confirmed');
  }

  function chooseChanged(sensorId) {
    if (locked) return;
    setRowError(sensorId, null);
    const state = cardState[sensorId];
    if (state === 'changing' || state === 'error') { setState(sensorId, 'idle'); return; }
    setState(sensorId, 'changing');
    setChangeData(prev => ({ ...prev, [sensorId]: { mode: 'swap', newTypeId: '', newSerial: '', newAsset: '' } }));
  }

  async function saveChange(sensor) {
    const data = changeData[sensor.id] || {};
    setRowError(sensor.id, null);
    setState(sensor.id, 'saving');
    let created = null;
    try {
      if (data.mode === 'decommission') {
        await decommissionSensor(stationId, sensor.id);
        onScopeChange?.(prev => removeFromScope(prev, sensor.id));
      } else {
        const typeId = data.mode === 'swap' ? sensor.instrument_type_id : parseInt(data.newTypeId, 10);
        created = await assignSensor(stationId, {
          instrument_type_id: typeId,
          serial_no:          data.newSerial?.trim() || null,
          asset_no:           data.newAsset?.trim()  || null,
          // a replacement stays where the old sensor was unless the technician says otherwise
          position_label:     (data.newPosition !== undefined ? data.newPosition : sensor.position_label)?.trim() || null,
          replaces_sensor_id: sensor.id,
          sensitivity_value:  data.newSensitivity ? parseFloat(data.newSensitivity) : null,
          effective_from:     new Date().toISOString(),
          visit_id:           visitId,
        });
      }
    } catch (err) {
      // Nothing reached the server. A swap creates a new sensor id, so it cannot be queued:
      // keep the form as typed and let the technician retry when there is coverage.
      if (isTransientError(err) || !navigator.onLine) {
        setState(sensor.id, 'changing');
        setRowError(sensor.id, 'No signal — nothing was changed. Your entries are kept; tap Save change when you have coverage.');
      } else {
        setState(sensor.id, 'error');
        setRowError(sensor.id, err.message || null);   // the server's reason, e.g. "already retired"
      }
      return;
    }

    // The change is on the server from here on. The confirmation reading queues itself if needed.
    if (created?.id) {
      onScopeChange?.(prev => replaceInScope(prev, sensor.id, created.id));   // the new sensor takes the old one's place in the scope
      await persistConfirmation(created.id, 'changed');
    }
    try {
      const fresh = await getStationSensors(stationId);
      setSensors(fresh);
      setCardState(prev => {
        const next = {};
        fresh.forEach(sn => {
          next[sn.id] = created && sn.id === created.id ? 'saved' : (prev[sn.id] ?? initialState(sn.id));
        });
        return next;
      });
    } catch {
      setState(sensor.id, 'saved');
    }
    onSensorsChanged();
  }

  if (error) return <div className="form-card text-[12px] text-error">{error}</div>;
  if (!sensors) return <div className="form-card text-[12px] text-text-light">Loading deployed sensors…</div>;
  if (scopeIsEmpty(sensorScope)) return null;   // the picker above asks which sensors first
  const shown = scopedSensors(sensors, sensorScope);

  if (sensors.length === 0) {
    return (
      <div className="form-card text-[12px] text-text-light">
        No sensors registered for this station. Add sensors via the Station Registry before recording a visit.
      </div>
    );
  }

  return (
    <>
      <div className="flex items-center gap-1.5 pb-2 pt-1 text-[12px] font-medium text-text-dark">
        Confirm deployed sensors
      </div>
      {shown.map(sensor => {
        const state = cardState[sensor.id];
        const data  = changeData[sensor.id] || {};

        if (state === 'saved') {
          return (
            <div key={sensor.id} className="form-card flex items-center justify-between">
              <div>
                <div className="font-bold text-text-dark" style={{ fontSize: 13 }}>{sensor.label}</div>
                {sensorIdentity(sensor) && <div className="text-text-light" style={{ fontSize: 11 }}>{sensorIdentity(sensor)}</div>}
              </div>
              <span className="font-medium text-success" style={{ fontSize: 11 }}>✓ Changed</span>
            </div>
          );
        }

        const mode = data.mode || 'swap';
        const selectedType = mode === 'upgrade' ? types.find(t => t.id === parseInt(data.newTypeId)) : null;
        const swapNeedsSensitivity  = mode === 'swap'    && sensor.requires_sensitivity;
        const upgNeedsSensitivity   = mode === 'upgrade' && selectedType?.requires_sensitivity;
        const serialExpected = mode === 'upgrade' ? selectedType?.serial_expected !== false : sensor.serial_expected !== false;
        const positionValue  = data.newPosition !== undefined ? data.newPosition : (sensor.position_label || '');
        const hasId = hasIdentifier({ serial: data.newSerial, asset: data.newAsset, position: positionValue }, serialExpected);
        const canSave = state !== 'saving' && (
          mode === 'decommission' ||
          (mode === 'swap'    && hasId && (!swapNeedsSensitivity || data.newSensitivity?.trim())) ||
          (mode === 'upgrade' && data.newTypeId && hasId &&
            (!upgNeedsSensitivity || data.newSensitivity?.trim()))
        );

        return (
          <div key={sensor.id} className="form-card">
            <div className="flex items-center justify-between mb-2">
              <div>
                <div className="font-bold text-text-dark" style={{ fontSize: 13 }}>{sensor.label}</div>
                {sensorIdentity(sensor) && <div className="text-text-light" style={{ fontSize: 11 }}>{sensorIdentity(sensor)}</div>}
              </div>
              <div className="flex gap-2">
                <button
                  onClick={() => chooseNoChange(sensor.id)}
                  disabled={state === 'saving' || locked}
                  className={state === 'confirmed' ? 'bg-success-light text-success' : 'bg-white text-text-med'}
                  style={{ fontSize: 12, height: 32, padding: '0 12px', lineHeight: 1, borderRadius: 8, fontWeight: 500,
                           border: state === 'confirmed' ? '1.5px solid currentColor' : '1.5px solid #D7DCE3' }}
                >
                  {state === 'confirmed' ? '✓ No change' : 'No change'}
                </button>
                <button
                  onClick={() => chooseChanged(sensor.id)}
                  disabled={state === 'saving' || locked}
                  className={state === 'changing' || state === 'error' || state === 'saving' ? 'bg-navy text-white' : 'bg-white text-text-med'}
                  style={{ fontSize: 12, height: 32, padding: '0 12px', lineHeight: 1, borderRadius: 8, fontWeight: 500,
                           border: state === 'changing' || state === 'error' || state === 'saving' ? '1.5px solid var(--color-navy)' : '1.5px solid #D7DCE3' }}
                >
                  Changed
                </button>
              </div>
            </div>
            {rowErr[sensor.id] && <div className="text-[11px] text-error mb-2 text-right">{rowErr[sensor.id]}</div>}

            {state === 'changing' || state === 'saving' || state === 'error' ? (
              <div className="pt-2" style={{ borderTop: '1px solid var(--color-border)' }}>

                {mode === 'upgrade' && (
                  <select
                    value={data.newTypeId || ''}
                    onChange={e => setField(sensor.id, 'newTypeId', e.target.value)}
                    className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none mb-3"
                  >
                    <option value="">Select new instrument type…</option>
                    {Object.entries(
                      types.reduce((acc, t) => { (acc[t.category] ??= []).push(t); return acc; }, {})
                    ).map(([cat, items]) => (
                      <optgroup key={cat} label={cat.replace(/_/g, ' ')}>
                        {items.map(t => <option key={t.id} value={t.id}>{t.label}</option>)}
                      </optgroup>
                    ))}
                  </select>
                )}

                {mode !== 'decommission' && (
                  <>
                    <input
                      type="text"
                      placeholder="New serial number"
                      value={data.newSerial || ''}
                      onChange={e => setField(sensor.id, 'newSerial', e.target.value)}
                      className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none mb-3"
                    />
                    <input
                      type="text"
                      placeholder="New asset number (if no serial)"
                      value={data.newAsset || ''}
                      onChange={e => setField(sensor.id, 'newAsset', e.target.value)}
                      className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none mb-3"
                    />
                    {!serialExpected && (
                      <input
                        type="text"
                        placeholder='Position (e.g. "10 cm depth")'
                        value={positionValue}
                        onChange={e => setField(sensor.id, 'newPosition', e.target.value)}
                        className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none mb-3"
                      />
                    )}
                  </>
                )}

                {(swapNeedsSensitivity || upgNeedsSensitivity) && (
                  <input
                    type="number"
                    step="0.01"
                    placeholder="Sensitivity value (µV/W·m⁻²)"
                    value={data.newSensitivity || ''}
                    onChange={e => setField(sensor.id, 'newSensitivity', e.target.value)}
                    className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none mb-3"
                  />
                )}

                {mode === 'decommission' && (
                  <div className="text-[11px] text-warning mb-3">
                    This sensor will be marked as removed from {new Date().toLocaleDateString()}.
                  </div>
                )}

                <div className="flex gap-3 mb-3 text-[11px]">
                  {[
                    { value: 'swap',         label: `Same model (${sensor.model || sensor.label})` },
                    { value: 'upgrade',      label: 'Different model' },
                    { value: 'decommission', label: 'Decommission' },
                  ].map(opt => (
                    <label key={opt.value} className="flex items-center gap-1 cursor-pointer text-text-light">
                      <input
                        type="radio"
                        name={`mode-${sensor.id}`}
                        value={opt.value}
                        checked={mode === opt.value}
                        onChange={() => setField(sensor.id, 'mode', opt.value)}
                      />
                      {opt.label}
                    </label>
                  ))}
                </div>

                <div className="flex gap-2">
                  <button
                    onClick={() => setCardState(prev => ({ ...prev, [sensor.id]: 'idle' }))}
                    className="px-3 h-8 rounded-lg text-[11px] font-medium bg-surface-dark text-text-light border-none"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => saveChange(sensor)}
                    disabled={!canSave}
                    className="flex-1 h-8 rounded-lg text-[11px] font-medium border-none text-white transition-colors"
                    style={{ background: canSave ? 'var(--color-navy)' : '#BDBDBD' }}
                  >
                    {state === 'saving' ? 'Saving…' : 'Save change'}
                  </button>
                </div>
                {state === 'error' && !rowErr[sensor.id] && (
                  <div className="text-[11px] text-error mt-1">Save failed — tap to retry</div>
                )}
              </div>
            ) : null}
          </div>
        );
      })}
    </>
  );
}

// ── Datalogger change (met) ───────────────────────────────────────────────────
// A new logger at the station is recorded here, at the visit, so the date of the change and the old serial are kept.
function DataloggerChangeCard({ stationId, visitId, locked }) {
  const [current, setCurrent] = useState(null);   // registered logger serial
  const [savedHere, setSavedHere] = useState(null);   // logger recorded at this visit
  const [open, setOpen] = useState(false);
  const [serial, setSerial] = useState('');
  const [asset, setAsset] = useState('');
  const [state, setState] = useState('idle');
  const [error, setError] = useState(null);

  useEffect(() => {
    if (!stationId) return;
    getStationById(stationId).then(st => setCurrent(st?.serial_no || st?.asset_no || '')).catch(() => setCurrent(''));
    getInstrumentHistory(stationId).then(h => {
      const here = (h || []).find(r => r.instrument_type === 'datalogger' && Number(r.visit_id) === Number(visitId));
      if (here) setSavedHere(here.serial_no || here.asset_no);
    }).catch(() => {});
  }, [stationId, visitId]);

  async function save() {
    setState('saving'); setError(null);
    try {
      await saveInstrument(visitId, stationId, {
        instrument_type: 'datalogger', serial_no: serial.trim() || null, asset_no: asset.trim() || null,
        mm_per_tip: null, visit_id: visitId, notes: 'Logger changed during visit',
      });
      setSavedHere(serial.trim() || asset.trim()); setOpen(false); setState('idle');
    } catch (err) {
      if (err?.offline) { setSavedHere(serial.trim() || asset.trim()); setOpen(false); setState('queued'); return; }
      setError(err.message); setState('error');
    }
  }

  const canSave = state !== 'saving' && (serial.trim() || asset.trim());
  return (
    <div className="form-card">
      <div className="flex items-center justify-between gap-2">
        <div>
          <div className="font-bold text-text-dark" style={{ fontSize: 13 }}>Datalogger</div>
          <div className="text-text-light" style={{ fontSize: 11 }}>
            {savedHere ? `Changed to S/N ${savedHere}${state === 'queued' ? ' · sends when online' : ''}` : current ? `S/N ${current}` : 'No logger registered'}
          </div>
        </div>
        {savedHere ? <span className="font-medium text-success" style={{ fontSize: 11 }}>✓ Changed</span>
          : !locked && !open && (
            <button onClick={() => setOpen(true)} className="px-3 h-8 rounded-lg text-[11px] font-medium bg-surface-dark text-text-dark border-none">
              Logger changed
            </button>
          )}
      </div>
      {open && (
        <div className="flex flex-col gap-2 mt-2">
          <input type="text" value={serial} onChange={e => setSerial(e.target.value)} placeholder="New logger serial number"
            className={`field-input w-full ${serial ? 'field-input--active' : ''}`} style={{ height: 36 }} />
          <input type="text" value={asset} onChange={e => setAsset(e.target.value)} placeholder="Asset number (if no serial)"
            className={`field-input w-full ${asset ? 'field-input--active' : ''}`} style={{ height: 36 }} />
          {error && <div className="text-[11px] text-error">{error}</div>}
          <div className="flex gap-2">
            <button onClick={() => { setOpen(false); setError(null); }} className="px-3 h-8 rounded-lg text-[11px] font-medium bg-surface-dark text-text-light border-none">Cancel</button>
            <button onClick={save} disabled={!canSave} className="flex-1 h-8 rounded-lg text-[11px] font-medium border-none text-white"
              style={{ background: canSave ? 'var(--color-navy)' : '#BDBDBD' }}>{state === 'saving' ? 'Saving…' : 'Save change'}</button>
          </div>
        </div>
      )}
    </div>
  );
}

// ── Calibration check card ────────────────────────────────────────────────────

const PARAM_UNIT = { temperature: '°C', humidity: '%', pressure: ' hPa' };
// Errors rounded to 6 decimals, as the API stores them (872 − 872.1 is −0.1), so pass/fail matches at the tolerance edge
const round6 = v => Math.round(v * 1e6) / 1e6;
// Pressure is typed in hPa; outside this range it is a typo or another unit (a kPa value is 10 times smaller)
function pressureReadingError(n) {
  if (n == null || (n >= 500 && n <= 1100)) return null;
  return `Pressure is in hPa (500–1100).${n >= 50 && n <= 110 ? ` ${n} looks like kPa: enter ${Number((n * 10).toFixed(2))}.` : ''}`;
}

function CalibrationCheckCard({ card, transferStandards, visitId, onSaved, existingCheck, previousOffset = 0 }) {
  // the kit used last time for this parameter on this device, if it is still on offer
  const [tsId,           setTsId]           = useState(() => {
    const last = lastTransferStandard(card.parameter);
    return transferStandards.some(ts => String(ts.id) === last && Array.isArray(ts.parameters) && ts.parameters.includes(card.parameter)) ? last : '';
  });
  const [tsReading,      setTsReading]      = useState('');
  const [sensorReading,  setSensorReading]  = useState('');
  const [offsetApplied,  setOffsetApplied]  = useState('');
  const [postCalReading, setPostCalReading] = useState('');
  const [verifyReading,  setVerifyReading]  = useState('');
  const [remarks,        setRemarks]        = useState('');
  const [choice,         setChoice]         = useState(null);   // what was done after the as-found check
  const [saveState,      setSaveState]      = useState('idle');
  const [savedCheck,     setSavedCheck]     = useState(existingCheck ?? null);

  const { station_sensor_id, parameter, label, identity, tolerance } = card;
  const unit = PARAM_UNIT[parameter] ?? '';

  const relevant = transferStandards.filter(ts => Array.isArray(ts.parameters) && ts.parameters.includes(parameter));
  const byKit = {};
  for (const ts of relevant) { (byKit[ts.kit_label] ??= []).push(ts); }

  const tsNum = tsReading     !== '' ? Number(tsReading)     : null;
  const snNum = sensorReading !== '' ? Number(sensorReading) : null;
  const asFoundError = tsNum != null && snNum != null ? round6(tsNum - snNum) : null;
  const phase1HasReadings = !!tsId && tsNum != null && snNum != null;
  const phase1Pass =
    asFoundError == null ? null
    : tolerance  != null ? Math.abs(asFoundError) <= tolerance
    : true;

  const postNum   = postCalReading !== '' ? Number(postCalReading) : null;
  const verifyNum = verifyReading  !== '' ? Number(verifyReading)  : null;
  const asLeftError = verifyNum != null && postNum != null ? round6(verifyNum - postNum) : null;
  const phase2Complete = postNum != null && verifyNum != null;
  const phase2Pass =
    asLeftError == null ? null
    : tolerance  != null ? Math.abs(asLeftError) <= tolerance
    : true;

  const decision = evaluateCheck({
    hasReadings: phase1HasReadings, phase1Pass, choice,
    offsetEntered: offsetApplied !== '', phase2Complete, phase2Pass, remarks,
  });
  const pressureMsg = parameter === 'pressure'
    ? [tsNum, snNum, postNum, verifyNum].map(pressureReadingError).find(Boolean) ?? null
    : null;
  const canSave   = !savedCheck && saveState !== 'saving' && decision.canSave && !pressureMsg;
  const saveLabel = savedCheck ? '✓ Saved' : saveState === 'saving' ? 'Saving…' : decision.label;
  const showOffsetBlock = choice === 'offset';

  async function handleSave() {
    if (!canSave) return;
    setSaveState('saving');
    const body = buildCheckBody({
      base: {
        station_sensor_id,
        transfer_standard_id: parseInt(tsId, 10),
        parameter,
        calibration_date:  new Date().toISOString().slice(0, 10),
        performed_at:      new Date().toISOString(),     // device time: kept even if the check only syncs later
        transfer_std_reading: tsNum,
        sensor_reading:       snNum,
      },
      action: decision.action, offsetApplied, postNum, verifyNum, remarks,
    });
    try {
      let check;
      try {
        if (!navigator.onLine) throw Object.assign(new Error('offline'), { network: true });
        check = await createCalibrationCheck(visitId, body);
        rememberTransferStandard(parameter, tsId);
      } catch (err) {
        if (!isTransientError(err)) throw err;
        // No signal: keep the check on this device; the server works out tolerance when it syncs
        await enqueueOp('calibration', visitId, body);
        check = {
          calibration_date: body.calibration_date,
          within_tolerance: phase1Pass !== false,
          post_cal_within_tolerance: body.action_taken === 'offset_applied' ? phase2Pass !== false : null,
          action_taken: body.action_taken,
          offset_applied: body.offset_applied ?? null,
          offset_before: previousOffset,
          pending: true,
        };
      }
      setSavedCheck(check);
      setSaveState('saved');
      onSaved(body);
    } catch {
      setSaveState('error');
    }
  }

  function ErrorBadge({ error, pass }) {
    if (error == null) return null;
    const sign = error >= 0 ? '+' : '';
    const tolStr = tolerance != null ? ` (tol. ±${tolerance}${unit})` : '';
    const passTag = tolerance != null ? ` — ${pass ? 'PASS' : 'FAIL'}` : '';
    return (
      <span className={`text-[11px] font-medium px-2 py-0.5 rounded-full ml-2 ${
        pass === false ? 'bg-error-light text-error' : 'bg-success-light text-success'
      }`}>
        {sign}{error.toFixed(3)}{unit}{tolStr}{passTag}
      </span>
    );
  }

  if (savedCheck) {
    const outcome = outcomeText(savedCheck);
    const offsetLine = offsetText(savedCheck, unit);
    const calDate = savedCheck.calibration_date
      ? new Date(savedCheck.calibration_date).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' })
      : null;
    return (
      <div className="form-card">
        <div className="flex items-center justify-between mb-1">
          <span className="text-[12px] font-medium text-text-dark">{label}</span>
          <span className="text-[11px] capitalize px-2 py-0.5 rounded-full bg-surface-dark text-text-light">{parameter}</span>
        </div>
        <div className="text-[11px] text-success font-medium mt-1">
          {savedCheck.pending ? '✓ Saved on this device — will sync when connected' : '✓ Calibration check saved'}
        </div>
        <div className="text-[11px] text-text-light mt-0.5">{outcome}</div>
        {offsetLine && <div className="text-[11px] text-text-light mt-0.5">{offsetLine}</div>}
        {(savedCheck.technician_name || calDate) && (
          <div className="text-[10px] text-text-light mt-1">
            {calDate && <span>{calDate}</span>}
            {savedCheck.technician_name && <span className="ml-1">· <span className="font-medium text-text-dark">{savedCheck.technician_name}</span></span>}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="form-card">
      <div className="flex items-start justify-between mb-3">
        <div>
          <span className="text-[12px] font-medium text-text-dark">{label}</span>
          {identity && (
            <div className="text-[11px] text-text-light mt-0.5">
              Confirm this is the right instrument: <span className="font-medium text-text-dark">{identity}</span>
            </div>
          )}
        </div>
        <span className="text-[11px] capitalize px-2 py-0.5 rounded-full bg-surface-dark text-text-light shrink-0 ml-2">{parameter}</span>
      </div>

      <div className="mb-2">
        <label className="text-[11px] text-text-light block mb-1">Transfer standard</label>
        <select
          value={tsId}
          onChange={e => setTsId(e.target.value)}
          className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none"
        >
          <option value="">Select kit…</option>
          {Object.entries(byKit).map(([kit, stds]) => (
            <optgroup key={kit} label={kit}>
              {stds.map(ts => (
                <option key={ts.id} value={ts.id}>
                  {ts.overdue ? '⚠ ' : ''}{kit} — {ts.model} (S/N: {ts.serial_no})
                </option>
              ))}
            </optgroup>
          ))}
        </select>
        {relevant.some(ts => ts.overdue) && (
          <div className="text-[11px] text-warning mt-1">⚠ One or more kits are past their calibration due date.</div>
        )}
      </div>

      <div className="grid grid-cols-2 gap-2 mb-1">
        <div>
          <label className="text-[11px] text-text-light block mb-1">Transfer std reading</label>
          <input
            type="number" step="any" value={tsReading}
            onChange={e => setTsReading(e.target.value)}
            placeholder={`value in ${unit.trim() || 'units'}`}
            className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none"
          />
        </div>
        <div>
          <label className="text-[11px] text-text-light block mb-1">Station sensor reading</label>
          <input
            type="number" step="any" value={sensorReading}
            onChange={e => setSensorReading(e.target.value)}
            placeholder={`value in ${unit.trim() || 'units'}`}
            className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none"
          />
        </div>
      </div>

      {pressureMsg && <div className="text-[11px] text-error mb-2">{pressureMsg}</div>}

      {asFoundError != null && (
        <div className="flex items-center mb-2 text-[11px] text-text-light">
          As-found error: <ErrorBadge error={asFoundError} pass={phase1Pass} />
        </div>
      )}

      {phase1HasReadings && (
        <div className="mt-3 pt-3" style={{ borderTop: '1px solid var(--color-border)' }}>
          {phase1Pass === false ? (
            <>
              <div className="text-[11px] text-text-light mb-1.5">Choose option</div>
              <div className="flex flex-col gap-1.5 mb-1">
                {CHOICES.map(c => (
                  <button
                    key={c.id}
                    onClick={() => setChoice(choice === c.id ? null : c.id)}
                    className={choice === c.id ? 'bg-navy text-white' : 'bg-white text-text-med'}
                    style={{ fontSize: 12, minHeight: 32, padding: '6px 12px', textAlign: 'left', borderRadius: 8, fontWeight: 500,
                             border: choice === c.id ? '1.5px solid var(--color-navy)' : '1.5px solid #D7DCE3' }}
                  >
                    {c.label}
                  </button>
                ))}
              </div>
              {choice === 'replace' && (
                <div className="text-[11px] text-text-light mt-1.5">
                  Record the swap itself under Instrument change, so the new sensor's serial or asset number is kept.
                </div>
              )}
            </>
          ) : (
            <button
              onClick={() => setChoice(choice === 'offset' ? null : 'offset')}
              className="bg-transparent border-none p-0 text-[11px] font-medium"
              style={{ color: 'var(--color-navy)' }}
            >
              {choice === 'offset' ? 'Cancel offset' : 'Apply an offset anyway (optional)'}
            </button>
          )}

          {showOffsetBlock && (
            <div className="mt-2">
              <div className="grid grid-cols-3 gap-2 mb-1">
                <div>
                  <label className="text-[11px] text-text-light block mb-1">Offset now in the datalogger</label>
                  <input
                    type="number" step="any" value={offsetApplied}
                    onChange={e => setOffsetApplied(e.target.value)}
                    className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-text-light block mb-1">Station (post-cal)</label>
                  <input
                    type="number" step="any" value={postCalReading}
                    onChange={e => setPostCalReading(e.target.value)}
                    className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none"
                  />
                </div>
                <div>
                  <label className="text-[11px] text-text-light block mb-1">Transfer std (verify)</label>
                  <input
                    type="number" step="any" value={verifyReading}
                    onChange={e => setVerifyReading(e.target.value)}
                    className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none"
                  />
                </div>
              </div>
              <div className="text-[11px] text-text-light mb-2">
                Enter the total offset set in the logger now (it replaces the previous one: {previousOffset >= 0 ? '+' : ''}{previousOffset}{unit}).
                {offsetApplied !== '' && Number.isFinite(Number(offsetApplied)) && (
                  <> Change: {Number(offsetApplied) - previousOffset >= 0 ? '+' : ''}{+(Number(offsetApplied) - previousOffset).toFixed(4)}{unit}.</>
                )}
              </div>
              {asLeftError != null && (
                <div className="flex items-center mb-2 text-[11px] text-text-light">
                  Post-cal error: <ErrorBadge error={asLeftError} pass={phase2Pass} />
                </div>
              )}
            </div>
          )}

          {choice != null && (
            <div className="mt-1">
              <label className="text-[11px] text-text-light block mb-1">
                Remarks{choice === 'offset' && phase2Pass === false ? <span className="text-warning"> *</span> : ' (optional)'}
              </label>
              <textarea
                value={remarks}
                onChange={e => setRemarks(e.target.value)}
                rows={2}
                placeholder={choice === 'offset' ? 'Describe what was done, and why it stayed out of tolerance if it did…' : 'Anything worth noting for this sensor…'}
                className="w-full rounded-lg px-2 py-1.5 text-[12px] bg-surface-dark text-text-dark border-none resize-none"
              />
            </div>
          )}
        </div>
      )}

      {/* After a failed check there is nothing to save until an option is chosen, so no button is shown yet */}
      {!(phase1HasReadings && phase1Pass === false && choice == null) && (
        <button
          onClick={handleSave}
          disabled={!canSave || saveState === 'saving'}
          className="mt-3 w-full h-9 rounded-xl text-[12px] font-medium border-none transition-colors"
          style={{ background: canSave ? 'var(--color-navy)' : '#BDBDBD', color: '#fff' }}
        >
          {saveLabel}
        </button>
      )}
      {saveState === 'error' && (
        <div className="text-[11px] text-error mt-1 text-center">Save failed — tap to retry</div>
      )}
    </div>
  );
}

// ── Met calibration section ────────────────────────────────────────────────────

function MetCalibrationSection({ visitId, stationId, onComplete, sensorScope = null }) {
  const [sensors,    setSensors]    = useState(null);
  const [standards,  setStandards]  = useState(null);
  const [existing,   setExisting]   = useState([]);
  const [offsets,    setOffsets]    = useState([]);   // offset now set in the datalogger, per sensor and parameter
  const [savedCards, setSavedCards] = useState(new Set());
  const [error,      setError]      = useState(null);

  function buildRequired(sensorList) {
    const cards = [];
    for (const s of scopedSensors(sensorList || [], sensorScope)) {
      if (!s.requires_transfer_std || !s.transfer_std_parameters?.length) continue;
      for (const param of s.transfer_std_parameters) {
        cards.push({
          key: `${s.id}:${param}`,
          station_sensor_id: s.id,
          parameter: param,
          label: s.label,
          identity: sensorIdentity(s) || null,
          tolerance: s.parameters?.[param]?.tolerance ?? null,
        });
      }
    }
    return cards;
  }

  useEffect(() => {
    Promise.all([
      getStationSensors(stationId),
      getTransferStandards(),
      getCalibrationChecks(visitId),
      getStationOffsets(stationId).catch(() => []),    // only a hint on the card: never blocks the checks
    ])
      .then(([s, ts, checks, offs]) => {
        setOffsets(offs || []);
        setSensors(s);
        setStandards(ts);
        setExisting(checks);
        const preKeys = new Set(checks.map(c => `${c.station_sensor_id}:${c.parameter}`));
        setSavedCards(preKeys);
      })
      .catch(() => setError('Could not load calibration data — check connection and reload.'));
  }, [visitId, stationId]);

  useEffect(() => {
    if (!sensors) return;
    const required = buildRequired(sensors);
    onComplete(!scopeIsEmpty(sensorScope) && (required.length === 0 || required.every(c => savedCards.has(c.key))));
  }, [savedCards, sensors, sensorScope]);

  function handleCardSaved(card, body) {
    const key = card.key;
    // Keep the saved offsets current, so the next check on this sensor (even offline) shows the right "previous" value
    if (body?.action_taken === 'offset_applied') {
      setOffsets(prev => {
        const next = [
          ...prev.filter(o => !(o.station_sensor_id === card.station_sensor_id && o.parameter === card.parameter)),
          { station_sensor_id: card.station_sensor_id, parameter: card.parameter, offset: body.offset_applied },
        ];
        cacheSet(`station:${stationId}:offsets`, next);
        return next;
      });
    }
    setSavedCards(prev => {
      const next = new Set(prev);
      next.add(key);
      return next;
    });
  }

  if (error) return <div className="form-card text-[12px] text-error">{error}</div>;

  if (!sensors || !standards) {
    return <div className="form-card text-[12px] text-text-light">Loading calibration data…</div>;
  }

  const required = buildRequired(sensors);

  if (required.length === 0) {
    return (
      <div className="form-card text-[12px] text-text-light">
        No transfer standard checks required for this station's sensors.
      </div>
    );
  }

  return (
    <>
      <div className="flex items-center gap-1.5 pb-2 pt-1 text-[12px] font-medium text-text-dark">
        Calibration checks ({savedCards.size}/{required.length} complete)
      </div>
      {required.map(card => (
        <CalibrationCheckCard
          key={card.key}
          card={card}
          transferStandards={standards}
          visitId={visitId}
          onSaved={body => handleCardSaved(card, body)}
          previousOffset={offsets.find(o => o.station_sensor_id === card.station_sensor_id && o.parameter === card.parameter)?.offset ?? 0}
          existingCheck={existing.find(c =>
            c.station_sensor_id === card.station_sensor_id && c.parameter === card.parameter
          ) ?? null}
        />
      ))}
    </>
  );
}

// ── Which sensors the work was done on (maintenance visits, met stations) ────

function SensorScopePicker({ stationId, scope, onChange }) {
  const [sensors, setSensors] = useState(null);

  useEffect(() => {
    getStationSensors(stationId).then(setSensors).catch(() => setSensors([]));
  }, [stationId]);

  if (!sensors) return null;
  const chosen    = scopedSensors(sensors, scope);
  const available = sensors.filter(s => !(scope || []).includes(s.id));
  const nameOf    = s => (sensorIdentity(s) ? `${s.label} (${sensorIdentity(s)})` : s.label);

  return (
    <div className="form-card">
      <div className="text-[12px] font-medium text-text-dark mb-2">
        Choose sensor <span className="text-warning text-[11px]">*</span>
      </div>
      {chosen.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mb-2">
          {chosen.map(s => (
            <span key={s.id} className="inline-flex items-center gap-1.5 rounded-lg bg-surface-dark text-text-dark"
              style={{ fontSize: 12, padding: '4px 8px', fontWeight: 500 }}>
              {nameOf(s)}
              <button onClick={() => onChange(prev => removeFromScope(prev, s.id))} aria-label={`Remove ${s.label}`}
                className="bg-transparent border-none p-0 text-text-light" style={{ fontSize: 13, lineHeight: 1 }}>✕</button>
            </span>
          ))}
        </div>
      )}
      <select
        value=""
        onChange={e => {
          if (e.target.value === 'all') { onChange(prev => addAllToScope(prev, sensors)); return; }
          const id = parseInt(e.target.value, 10);
          if (id) onChange(prev => addToScope(prev, id));
        }}
        className="w-full h-9 rounded-lg px-2 text-[12px] bg-surface-dark text-text-dark border-none"
      >
        <option value="">Select…</option>
        {available.length > 1 && <option value="all">All sensors</option>}
        {available.map(s => <option key={s.id} value={s.id}>{nameOf(s)}</option>)}
      </select>
      {chosen.length === 0 && (
        <div className="text-[11px] text-text-light mt-1.5">Choose at least one sensor to continue.</div>
      )}
    </div>
  );
}

// ── Met sensor maintenance (per sensor, per visit) ────────────────────────────
// Fields shown per sensor come from met_instrument_types.maintenance_checks (QMS sensor lookup).
// Each answer is stored as a manual reading: reading_type = smaint:<station_sensor_id>:<field key>.

const maintSaved = (saved, sensorId, key) => saved.find(r => r.reading_type === maintType(sensorId, key));
const sensorFields = sensor => MAINT_FIELDS.filter(f => sensor.maintenance_checks?.[f.key]);

function sensorMaintComplete(sensor, saved) {
  return sensorFields(sensor).every(f => {
    if (f.onlyWhen && maintSaved(saved, sensor.id, f.onlyWhen.key)?.value_text !== f.onlyWhen.value) return true;
    return !!maintSaved(saved, sensor.id, f.key);
  });
}

function SensorMaintenanceCard({ sensor, saved, onSave, onDelete, lastVisit = null }) {
  const fields = sensorFields(sensor);
  const complete = sensorMaintComplete(sensor, saved);

  const [open,   setOpen]   = useState(!complete);
  const [status, setStatus] = useState('idle'); // idle | saving | queued | error
  const [values, setValues] = useState(() => {
    const v = {};
    for (const f of fields) {
      const r = maintSaved(saved, sensor.id, f.key);
      if (!r) continue;
      v[f.key] = f.type === 'orientation'
        ? (r.value_text === 'n/a' ? 'n/a' : (r.value_numeric != null ? String(r.value_numeric) : ''))
        : (r.value_text ?? '');
    }
    v.remarks = maintSaved(saved, sensor.id, 'remarks')?.value_text ?? '';
    return v;
  });

  const visible = f => !f.onlyWhen || values[f.onlyWhen.key] === f.onlyWhen.value;

  async function run(fn) {
    setStatus('saving');
    try { await fn(); setStatus('idle'); }
    catch (err) { setStatus(err?.offline ? 'queued' : 'error'); }
  }

  const setVal = (key, v) => setValues(prev => ({ ...prev, [key]: v }));

  function saveValue(key, reading) {
    return run(() => onSave({ reading_type: maintType(sensor.id, key), recorded_at: new Date().toISOString(), ...reading }));
  }
  function clearValue(key) {
    if (!maintSaved(saved, sensor.id, key)) return Promise.resolve();
    return run(() => onDelete(maintType(sensor.id, key)));
  }

  function changeSelect(f, v) {
    setVal(f.key, v);
    if (f.key === 'level_as_found' && v !== 'not_level') {
      setVal('level_if_adjusted', '');
      clearValue('level_if_adjusted');
    }
    return v ? saveValue(f.key, { value_text: v }) : clearValue(f.key);
  }

  function commitText(f) {
    const v = (values[f.key] ?? '').trim();
    if (v === (maintSaved(saved, sensor.id, f.key)?.value_text ?? '')) return;
    return v ? saveValue(f.key, { value_text: v }) : clearValue(f.key);
  }

  function commitOrientation(f, raw = values[f.key]) {
    if (raw === 'n/a') return saveValue(f.key, { value_text: 'n/a' });
    if (raw === '' || raw == null) return clearValue(f.key);
    const n = parseFloat(raw);
    if (isNaN(n) || n < 0 || n > 360) return;
    if (maintSaved(saved, sensor.id, f.key)?.value_numeric === n) return;
    return saveValue(f.key, { value_numeric: n, unit: '°' });
  }

  function commitRemarks() {
    const v = (values.remarks ?? '').trim();
    if (v === (maintSaved(saved, sensor.id, 'remarks')?.value_text ?? '')) return;
    return v ? saveValue('remarks', { value_text: v }) : clearValue('remarks');
  }

  // Last visit's answers for this sensor's condition questions (never events or measurements), only into empty fields
  const lastAnswers = lastSensorAnswers(lastVisit, sensor.id, fields.map(f => f.key));
  const copyable = fields.filter(f => f.options && lastAnswers[f.key] && !values[f.key]
    && f.options.some(([v]) => v === lastAnswers[f.key]) && visible(f));
  async function copyLast() {
    for (const f of copyable) await changeSelect(f, lastAnswers[f.key]);
  }

  const ctlStyle = { width: 150, height: 34, fontSize: 12, flexShrink: 0 };
  const selectCls = 'rounded-lg px-2 bg-surface-dark text-text-dark border-none';

  return (
    <div className="form-card">
      <button
        onClick={() => setOpen(o => !o)}
        className="w-full flex items-center justify-between text-left bg-transparent border-none p-0"
      >
        <div>
          <div className="text-[13px] font-bold text-text-dark">{sensor.label}</div>
          {sensorIdentity(sensor) && <div className="text-[11px] text-text-light">{sensorIdentity(sensor)}</div>}
        </div>
        <div className="text-[11px] font-medium text-text-light">
          {status === 'saving' ? 'Saving…' : status === 'queued' ? '≡ Queued' : status === 'error' ? 'Not saved'
            : complete ? '✓ Saved' : ''} {open ? '▾' : '▸'}
        </div>
      </button>

      {open && (
        <div className="mt-3 flex flex-col gap-2.5">
          {copyable.length > 0 && (
            <div>
              <CopyLastPill onClick={copyLast} />
            </div>
          )}
          {fields.filter(visible).map(f => (
            <div key={f.key} className="flex items-center justify-between gap-3">
              <label className="text-[12px] font-medium text-text-dark">
                {f.label} <span className="text-warning text-[11px]">*</span>
              </label>
              {f.options && (
                <select value={values[f.key] ?? ''} onChange={e => changeSelect(f, e.target.value)}
                  className={selectCls} style={ctlStyle}>
                  <option value="">Select…</option>
                  {f.options.map(([v, l]) => <option key={v} value={v}>{l}</option>)}
                </select>
              )}
              {f.type === 'text' && (
                <input type="text" value={values[f.key] ?? ''} placeholder={f.placeholder}
                  onChange={e => setVal(f.key, e.target.value)}
                  onBlur={() => commitText(f)}
                  className="field-input" style={ctlStyle} />
              )}
              {f.type === 'orientation' && (
                <div className="flex items-center gap-2" style={{ flexShrink: 0 }}>
                  <input type="number" step="1" min="0" max="360" inputMode="numeric"
                    value={values[f.key] === 'n/a' ? '' : (values[f.key] ?? '')}
                    disabled={values[f.key] === 'n/a'} placeholder="0–360"
                    onChange={e => setVal(f.key, e.target.value)}
                    onBlur={() => commitOrientation(f)}
                    className="field-input" style={{ width: 80, height: 34, fontSize: 12 }} />
                  <button
                    data-selected={values[f.key] === 'n/a' ? 'true' : undefined}
                    onClick={() => { const next = values[f.key] === 'n/a' ? '' : 'n/a'; setVal(f.key, next); commitOrientation(f, next); }}
                    className="note-chip"
                  >N/A</button>
                </div>
              )}
            </div>
          ))}

          <div>
            <label className="text-[12px] font-medium text-text-dark block mb-1">Remarks <span className="text-text-light font-normal">(optional)</span></label>
            <textarea value={values.remarks ?? ''} rows={2}
              onChange={e => setVal('remarks', e.target.value)}
              onBlur={commitRemarks}
              className="field-input w-full" style={{ height: 'auto', padding: '8px' }} />
          </div>
        </div>
      )}
    </div>
  );
}

function MetSensorMaintenanceSection({ stationId, saved, onSave, onDelete, onComplete, sensorScope = null }) {
  const [sensors, setSensors] = useState(null);
  const [error,   setError]   = useState(null);
  const [lastVisit, setLastVisit] = useState(null);

  useEffect(() => {
    getStationLastVisit(stationId).then(setLastVisit).catch(() => {});
  }, [stationId]);

  useEffect(() => {
    getStationSensors(stationId)
      .then(setSensors)
      .catch(() => setError('Could not load sensors — check connection and reload.'));
  }, [stationId]);

  useEffect(() => {
    if (!sensors) return;
    onComplete(!scopeIsEmpty(sensorScope) && scopedSensors(sensors, sensorScope).every(s => sensorMaintComplete(s, saved)));
  }, [sensors, saved, sensorScope]);

  if (error) return <div className="form-card text-[12px] text-error">{error}</div>;
  if (!sensors) return <div className="form-card text-[12px] text-text-light">Loading sensors…</div>;
  if (sensors.length === 0 || scopeIsEmpty(sensorScope)) return null;
  const shown = scopedSensors(sensors, sensorScope);

  const done = shown.filter(s => sensorMaintComplete(s, saved)).length;

  return (
    <>
      <div className="flex items-center gap-1.5 pb-2 pt-1 text-[12px] font-medium text-text-dark">
        Sensor maintenance ({done}/{shown.length} complete)
      </div>
      {shown.map(s => (
        <SensorMaintenanceCard key={s.id} sensor={s} saved={saved} onSave={onSave} onDelete={onDelete} lastVisit={lastVisit} />
      ))}
    </>
  );
}

// ── Main export ───────────────────────────────────────────────────────────────

export default function ManualReadings({ visitId, stationId, dataFamily, isBarologger, onReadingsSaved, onLoggerUnavailable, sensorScope = null, onScopeChange, onPurposesChange, onMissingChange, scrollTopSignal = 0 }) {
  const scrollRef = useRef(null);
  const [saved,               setSaved]               = useState([]);
  const [loaded,              setLoaded]              = useState(false);
  const [metActs,                setMetActs]                = useState(() => new Set());
  const [sensorConfirmationDone, setSensorConfirmationDone] = useState(false);
  const [calibrationAllSaved,    setCalibrationAllSaved]    = useState(false);
  const [sensorMaintDone,         setSensorMaintDone]        = useState(false);
  const [stagedConfirmed,         setStagedConfirmed]        = useState([]);
  const [instrumentChangeKey,    setInstrumentChangeKey]    = useState(0);
  const calledDone  = useRef(false);

  const { enqueue, failedCount } = useOfflineQueue(visitId);

  useEffect(() => {
    if (!visitId) { setLoaded(true); return; }
    getVisit(visitId)
      .then(async v => {
        const merged = overlayPending(v.readings || [], await getOps(visitId));
        setSaved(merged);
        if (dataFamily === 'met') {
          const actR = merged.find(r => r.reading_type === 'met_activities');
          if (actR?.value_text) {
            try {
              const acts = JSON.parse(actR.value_text);
              setMetActs(new Set(acts));
            } catch {}
          }
        }
        setLoaded(true);
      })
      .catch(async () => {
        // Server unreachable: show whatever is waiting on this device so nothing looks lost
        setSaved(overlayPending([], await getOps(visitId)));
        setLoaded(true);
      });
  }, [visitId, dataFamily]);

  useEffect(() => {
    // Detect logger unavailable — notify parent so upload step can be skipped (or re-enabled)
    const loggerActsReading = saved.find(r => r.reading_type === 'logger_activities');
    let isUnavailable = false;
    if (loggerActsReading?.value_text) {
      try {
        const acts = JSON.parse(loggerActsReading.value_text);
        isUnavailable = acts.some(a => LOGGER_PROBLEM.has(a)) || acts.includes('logger_deploy');
      } catch {}
    }
    // New rain gauge deployed without a download — no data file to upload
    if (!isUnavailable) {
      const rgActsReading = saved.find(r => r.reading_type === 'raingauge_activities');
      if (rgActsReading?.value_text) {
        try {
          const acts = JSON.parse(rgActsReading.value_text);
          isUnavailable = acts.includes('raingauge_deploy') && !acts.includes('raingauge_download');
        } catch {}
      }
    }
    // The technician said the file could not be downloaded (damaged logger): no file, and no upload offered
    if (!isUnavailable && saved.some(r => r.reading_type === 'file_downloaded' && r.value_text === 'no')) {
      isUnavailable = 'not_downloaded';
    }
    onLoggerUnavailable?.(isUnavailable);

    if (calledDone.current) return;
    const familyKey = dataFamily === 'groundwater'
      ? (isBarologger ? 'groundwater_baro' : 'groundwater_level')
      : dataFamily;
    const required = requiredWithNoDipper(REQUIRED_TYPES[familyKey] || [], saved);
    if (required.length === 0) return;
    const readingsDone = readingsComplete({ saved, required, routine: isRoutine(purposesFromReadings(saved)) });
    const calibDone   = dataFamily !== 'met' || !metActs.has('calibration_check') || calibrationAllSaved;
    const confirmDone = dataFamily !== 'met' || !metActs.has('instrument_change') || sensorConfirmationDone;
    const maintDone   = dataFamily !== 'met' || !metActs.has('maintenance')       || sensorMaintDone;
    if (readingsDone && confirmDone && maintDone && calibDone) {
      calledDone.current = true;
      onReadingsSaved?.();
    }
  }, [saved, dataFamily, sensorConfirmationDone, sensorMaintDone, metActs, calibrationAllSaved, onReadingsSaved]);

  // The sync engine (app-wide) delivers queued readings; fold each confirmed one back into state
  useEffect(() => onOpSynced(({ op, result }) => {
    if (op.visit_id !== visitId || op.type !== 'reading' || !result?.reading_type) return;
    setSaved(prev => [...prev.filter(r => r.reading_type !== result.reading_type), result]);
  }), [visitId]);

  // The bar under the visit asks for the readings still missing; tapping it brings the technician back here
  useEffect(() => {
    if (scrollTopSignal > 0) scrollRef.current?.scrollTo({ top: 0, behavior: 'smooth' });
  }, [scrollTopSignal]);

  // Tell the visit which required readings are still missing, by name, so it can say what to complete
  useEffect(() => {
    if (!loaded || !onMissingChange) return;
    const familyKey = dataFamily === 'groundwater' ? (isBarologger ? 'groundwater_baro' : 'groundwater_level') : dataFamily;
    const required = requiredWithNoDipper(REQUIRED_TYPES[familyKey] || [], saved);
    if (required.length === 0) { onMissingChange([]); return; }
    const missing = missingReadings({ saved, required, routine: isRoutine(purposesFromReadings(saved)) })
      .map(t => (t === 'activity' ? 'What was done' : readingLabel(t)));
    onMissingChange(missing);
  }, [loaded, saved, dataFamily, isBarologger, onMissingChange]);

  // Tell the visit what it is for, so the other steps ask only for what that purpose needs
  const purposesKey = JSON.stringify(purposesFromReadings(saved));
  useEffect(() => { onPurposesChange?.(JSON.parse(purposesKey)); }, [purposesKey]); // eslint-disable-line react-hooks/exhaustive-deps

  async function queueReading(reading) {
    await enqueue(reading);
    setSaved(prev => [...prev.filter(r => r.reading_type !== reading.reading_type), { ...reading, id: null, pending: true }]);
    const err = new Error('offline');
    err.offline = true;
    throw err;
  }

  async function handleSave(reading) {
    if (!navigator.onLine) return queueReading(reading);
    let result;
    try {
      result = await createReading(visitId, reading);
    } catch (err) {
      if (isTransientError(err)) return queueReading(reading);
      throw err;
    }
    setSaved(prev => [...prev.filter(r => r.reading_type !== result.reading_type), result]);
    return result;
  }

  async function handleDelete(readingType) {
    try {
      if (!navigator.onLine) throw Object.assign(new Error('offline'), { network: true });
      await deleteReading(visitId, readingType);
    } catch (err) {
      if (!isTransientError(err)) throw err;
      await enqueueOp('reading_delete', visitId, { reading_type: readingType });
    }
    setSaved(prev => prev.filter(r => r.reading_type !== readingType));
  }

  async function handleRetryFailed() {
    await retryAllFailed();
  }

  if (!loaded) {
    return (
      <div className="flex items-center justify-center flex-1 text-text-light text-sm">
        Loading…
      </div>
    );
  }

  return (
    <div className="flex flex-col flex-1" data-family={dataFamily}>
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-4 pt-3 pb-6">

        {failedCount > 0 && (
          <div
            className="flex items-center justify-between bg-error-light rounded-xl px-3 py-2.5 mb-3"
            style={{ border: '1px solid rgba(183,28,28,0.2)' }}
          >
            <span className="text-[12px] text-error font-medium">
              ⚠ {failedCount} change{failedCount !== 1 ? 's' : ''} could not be saved — the server rejected them.
            </span>
            <button
              onClick={handleRetryFailed}
              className="text-[11px] font-medium text-error bg-transparent border-none ml-3 shrink-0"
            >
              Retry →
            </button>
          </div>
        )}

        <div>
          {dataFamily === 'rainfall'    && <RainfallForm    saved={saved} onSave={handleSave} onDelete={handleDelete} visitId={visitId} stationId={stationId} />}
          {dataFamily === 'groundwater' && isBarologger  && <BarologgerForm  saved={saved} onSave={handleSave} onDelete={handleDelete} />}
          {dataFamily === 'groundwater' && !isBarologger && <GroundwaterForm saved={saved} onSave={handleSave} onDelete={handleDelete} stationId={stationId} />}
          {dataFamily === 'met'         && (
            <MetForm
              saved={saved}
              onSave={handleSave}
              onDelete={handleDelete}
              stationId={stationId}
              onActsChange={setMetActs}
              stagedConfirmed={stagedConfirmed}
              extraReady={!metActs.has('instrument_change') || sensorConfirmationDone}
            >
              {({ locked }) => (<>
          {/* Each section needs its own key: siblings sharing one key get duplicated or left behind as dead copies */}
          {(metActs.has('maintenance') || metActs.has('calibration_check') || metActs.has('instrument_change')) && (
            <SensorScopePicker key={`picker-${instrumentChangeKey}`} stationId={stationId} scope={sensorScope} onChange={onScopeChange} />
          )}
          {metActs.has('instrument_change') && (
            <MetSensorConfirmationSection
              stationId={stationId}
              visitId={visitId}
              saved={saved}
              locked={locked}
              onSave={handleSave}
              onStaged={setStagedConfirmed}
              onAllConfirmed={setSensorConfirmationDone}
              onSensorsChanged={() => setInstrumentChangeKey(k => k + 1)}
              sensorScope={sensorScope}
              onScopeChange={onScopeChange}
            />
          )}
          {metActs.has('instrument_change') && (
            <DataloggerChangeCard key="datalogger" stationId={stationId} visitId={visitId} locked={locked} />
          )}
          {metActs.has('maintenance') && (!metActs.has('instrument_change') || sensorConfirmationDone) && (
            <MetSensorMaintenanceSection
              key={`maintenance-${instrumentChangeKey}`}
              stationId={stationId}
              saved={saved}
              onSave={handleSave}
              onDelete={handleDelete}
              onComplete={setSensorMaintDone}
              sensorScope={sensorScope}
            />
          )}
          {metActs.has('calibration_check') && (!metActs.has('instrument_change') || sensorConfirmationDone) && (
            <MetCalibrationSection
              key={`calibration-${instrumentChangeKey}`}
              visitId={visitId}
              stationId={stationId}
              onComplete={setCalibrationAllSaved}
              sensorScope={sensorScope}
            />
          )}
              </>)}
            </MetForm>
          )}

        </div>

      </div>
    </div>
  );
}
