import { useState, useEffect, useCallback, useRef } from 'react';
import { assignableUsers, matchesPerson } from '../utils/assignable.js';
import { sensorIdentity, hasIdentifier, identifierHint } from '../utils/sensorIdentity.js';
import { useOnReconnect } from '../hooks/useOnReconnect.js';
import ProfileButton from '../auth/ProfileSheet.jsx';
import { useStream } from '../stream/StreamContext.jsx';
import HeaderTitle from '../components/HeaderTitle.jsx';
import { getStationsRegistry, createStation, updateStation, deactivateStation, getStationCoverage, getUsers, getInstrumentHistory, createInstrumentRecord, getVisits, getMetInstrumentTypes, getStationSensors, getStationSensorHistory, assignSensor, decommissionSensor, correctSensor, removeSensor, getStationLogger, correctStationLogger, getBarologgerStations, getDepartments, getStationLoggerPrograms } from '../services/api.js';
import StationProgram from '../components/StationProgram.jsx';

const DATA_FAMILY_OPTIONS = [
  { value: 'groundwater', label: 'Groundwater' },
  { value: 'rainfall',    label: 'Rainfall' },
  { value: 'met',         label: 'Meteorological' },
  { value: 'other',       label: 'Other' },
];

function slugify(text) {
  return text.toLowerCase().trim()
    .replace(/[^a-z0-9\s_]/g, '')
    .replace(/\s+/g, '_')
    .slice(0, 60);
}

function AppBar({ title }) {
  return (
    <header className="bg-navy h-14 flex items-center px-4 sticky top-0 z-50 shrink-0">
      <div className="w-10" />
      <HeaderTitle title={title} />
      <ProfileButton />
    </header>
  );
}

function Fab({ label, onPress }) {
  return (
    <button
      onClick={onPress}
      className="fixed flex items-center gap-1.5 rounded-full bg-navy text-white text-[12px] font-medium shadow-lg border-none z-40"
      style={{ fontSize: 12, bottom: 72, right: 16, height: 36, paddingLeft: 14, paddingRight: 14 }}
    >
      <span style={{ fontSize: 16, lineHeight: 1, marginTop: -1 }}>+</span>
      {label}
    </button>
  );
}

function FamilyBadge({ family }) {
  const LABELS = {
    groundwater: 'Groundwater',
    rainfall:    'Rainfall',
    met:         'Meteorological',
    other:       'Other',
  };
  const s = { label: LABELS[family] || LABELS.other };
  return (
    <span style={{
      fontSize: 10, fontWeight: 500, padding: '2px 6px',
      borderRadius: 4, background: 'var(--color-surface-dark)', color: 'var(--color-text-med)' }}>
      {s.label}
    </span>
  );
}

function formatDate(iso) {
  if (!iso) return 'Never';
  return new Date(iso).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' });
}

// ── Station form sheet ───────────────────────────────────────────────────────
// One box holding the technician's name. Matches show only while typing; picking one fills the box.
// Emptying the box means no technician.
function TechnicianPicker({ people, selectedId, onSelect, large = false }) {
  const selectedName = people.find(u => String(u.id) === String(selectedId))?.full_name ?? '';
  const [text, setText] = useState(selectedName);
  useEffect(() => { setText(selectedName); }, [selectedName]);   // the list loads after the form opens

  const typing  = text.trim() !== '' && text !== selectedName;
  const matches = typing ? people.filter(u => matchesPerson(u, text)) : [];
  const size    = large ? { h: 'h-10', font: 13 } : { h: 'h-9', font: 12 };

  return (
    <div>
      <input type="search" value={text} placeholder="Search by name or email"
        onChange={e => { setText(e.target.value); if (!e.target.value.trim()) onSelect(''); }}
        className={`w-full ${size.h} px-2.5 rounded-lg border border-border bg-white text-text-dark`} style={{ fontSize: size.font }} />
      {typing && (
        <div className="flex flex-col gap-1 mt-1.5 overflow-y-auto" style={{ maxHeight: 200 }}>
          {matches.map(u => (
            <button key={u.id} type="button" onClick={() => { onSelect(u.id); setText(u.full_name ?? ''); }}
              className="text-left px-2.5 py-2 rounded-lg border border-border bg-white" style={{ fontSize: size.font }}>
              <div className="text-text-dark">{u.full_name}</div>
              <div className="text-[11px] text-text-light">{u.email}</div>
            </button>
          ))}
          {matches.length === 0 && <div className="text-[12px] text-text-light py-1">No matches.</div>}
        </div>
      )}
    </div>
  );
}

function StationSheet({ station, onClose, onSaved }) {
  const isNew = !station?.id;
  const [createdStation, setCreatedStation] = useState(null); // met stations stay open after create
  const [form, setForm] = useState({
    name:                    station?.name                    ?? '',
    display_name:            station?.display_name            ?? '',
    data_family:             station?.data_family             ?? 'groundwater',
    node:                    station?.node                    ?? '',
    region:                  station?.region                  ?? '',
    latitude:                station?.latitude                ?? '',
    longitude:               station?.longitude               ?? '',
    elevation_m:             station?.elevation_m             ?? '',
    visit_frequency_days:    station?.visit_frequency_days    ?? '',
    notes:                   station?.notes                   ?? '',
    serial_no:               station?.serial_no               ?? '',
    asset_no:                station?.asset_no                ?? '',
    active:                  station?.active                  ?? true,
    assigned_technician_id:  station?.assigned_technician_id  ?? '',
    is_barologger:           station?.is_barologger           ?? false,
    casing_ht_m:             station?.casing_ht_m             ?? '',
    baro_station_id:         station?.baro_station_id         ?? '',
    well_depth_m:            station?.well_depth_m            ?? '',
    survey_method:           station?.survey_method           ?? '',
    surveyed_at:             station?.surveyed_at ? station.surveyed_at.slice(0, 10) : '',
  });
  const [technicians,        setTechnicians]        = useState([]);
  const [barologgerStations, setBarologgerStations] = useState([]);
  const [nodes,              setNodes]              = useState([]);
  const [saving, setSaving] = useState(false);
  const [error,  setError]  = useState(null);
  const [nestedBarologger,   setNestedBarologger]   = useState(false);

  // Cancel, the X, Esc or the grey area close the form; unsaved changes are dropped
  function requestClose() {
    if (saving) return;
    onClose();
  }

  const closeRef = useRef(requestClose);
  closeRef.current = requestClose;
  useEffect(() => {
    if (nestedBarologger) return;          // the nested sheet handles Esc itself
    const onKey = e => { if (e.key === 'Escape') closeRef.current(); };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [nestedBarologger]);

  useEffect(() => {
    getUsers()
      .then(all => {
        const people = assignableUsers(all);
        setTechnicians(people);   // the picker shows the assigned person's name from this list
      })
      .catch(() => setTechnicians([]));
    getBarologgerStations().then(setBarologgerStations).catch(() => {});
    getDepartments().then(setNodes).catch(() => {});
  }, [station?.assigned_technician_id]);

  function set(field, value) {
    setForm(f => {
      const next = { ...f, [field]: value };
      if (field === 'display_name' && isNew) next.name = slugify(value);
      return next;
    });
  }

  async function handleSave() {
    if (!form.display_name.trim() || !form.data_family) {
      setError('Display name and data family are required.');
      return;
    }
    if (!form.node) {
      setError('Node is required.');
      return;
    }
    if (form.latitude === '' || form.longitude === '') {
      setError('Latitude and longitude are required.');
      return;
    }
    if (!form.region.trim()) {
      setError('Region is required.');
      return;
    }
    if (!form.visit_frequency_days || parseInt(form.visit_frequency_days, 10) < 1) {
      setError('Visit frequency (days) is required.');
      return;
    }
    if (form.data_family === 'groundwater' && !form.is_barologger) {
      if (form.elevation_m === '' || form.casing_ht_m === '') {
        setError('Casing elevation (m asl) and casing height are required for groundwater stations.');
        return;
      }
    }
    setSaving(true);
    setError(null);
    try {
      const payload = {
        name:                   form.name || slugify(form.display_name),
        display_name:           form.display_name.trim(),
        data_family:            form.data_family,
        node:                   form.node,
        region:                 form.region.trim() || null,
        latitude:               form.latitude !== '' ? parseFloat(form.latitude) : null,
        longitude:              form.longitude !== '' ? parseFloat(form.longitude) : null,
        elevation_m:            form.elevation_m !== '' ? parseFloat(form.elevation_m) : null,
        visit_frequency_days:   parseInt(form.visit_frequency_days, 10),
        notes:                  form.notes.trim() || null,
        assigned_technician_id: form.assigned_technician_id ? parseInt(form.assigned_technician_id, 10) : null,
        serial_no:              form.serial_no.trim() || null,
        asset_no:               form.asset_no.trim() || null,
        is_barologger:          form.is_barologger,
        casing_ht_m:            form.casing_ht_m !== '' ? parseFloat(form.casing_ht_m) : null,
        baro_station_id:        form.baro_station_id ? parseInt(form.baro_station_id, 10) : null,
        well_depth_m:           form.well_depth_m !== '' ? parseFloat(form.well_depth_m) : null,
        survey_method:          form.survey_method.trim() || null,
        surveyed_at:            form.surveyed_at || null,
      };
      let saved;
      if (isNew) {
        saved = await createStation(payload);
        onSaved(saved, isNew);
        if (saved.data_family === 'met') {
          setCreatedStation(saved);
          return;
        }
      } else {
        saved = await updateStation(station.id, { ...payload, active: form.active });
        onSaved(saved, isNew);
      }
      onClose();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  }

  const inputCls = 'w-full h-9 px-2.5 rounded-lg border border-border bg-white text-[12px] text-text-dark';
  const labelCls = 'text-[10px] font-medium text-text-light mb-1';

  // After creating a met station, show sensor setup inline before closing
  if (createdStation) {
    return (
      <div className="back-sheet-overlay">
        <div className="back-sheet" style={{ maxHeight: '90dvh', overflowY: 'auto', paddingBottom: 24 }}>
          <div className="flex items-center justify-between mb-1">
            <div className="text-[13px] font-bold text-text-dark">Station created</div>
            <span className="text-[11px] px-2 py-0.5 rounded-full font-medium"
              style={{ background: '#FFF3E0', color: '#E65100' }}>Meteorological</span>
          </div>
          <div className="text-[12px] text-text-light mb-4">{createdStation.display_name}</div>
          <MetSensorsSection station={createdStation} />
          <button onClick={onClose}
            className="w-full h-10 rounded-xl bg-navy text-white text-[12px] font-medium border-none mt-4" style={{ fontSize: 12 }}>
            Done
          </button>
        </div>
      </div>
    );
  }

  return (
    <>
    <div className="back-sheet-overlay" onClick={e => e.target === e.currentTarget && requestClose()}>
      <div className="back-sheet" style={{ maxHeight: '90dvh', overflowY: 'auto', paddingBottom: 24 }}>
        <div style={{ position: 'sticky', top: 0, zIndex: 2, background: 'white', margin: '-24px -20px 12px', padding: '20px 20px 10px' }}>
          <div className="flex items-center justify-between">
            <div className="text-[13px] font-bold text-text-dark">
              {isNew ? 'Add station' : 'Edit station'}
            </div>
            <button onClick={requestClose} aria-label="Close"
              className="flex items-center justify-center rounded-lg border-none bg-transparent text-text-light"
              style={{ width: 32, height: 32, fontSize: 18, lineHeight: 1 }}>✕</button>
          </div>
        </div>

        <div className="flex flex-col gap-3.5">
          <div>
            <div className={labelCls}>Name</div>
            <input className={inputCls} value={form.display_name}
              onChange={e => set('display_name', e.target.value)}
              placeholder="e.g. Klein Nuwejaar Groundwater 01" style={{ fontSize: 12 }}/>
          </div>

          <div className="flex gap-2">
            <div className="flex-1">
              <div className={labelCls}>Data family</div>
              <select className={inputCls} value={form.data_family} onChange={e => set('data_family', e.target.value)} style={{ fontSize: 12 }}>
                {DATA_FAMILY_OPTIONS.map(o => (
                  <option key={o.value} value={o.value}>{o.label}</option>
                ))}
              </select>
            </div>
            <div className="flex-1">
              <div className={labelCls}>Node</div>
              <select className={inputCls} value={form.node} onChange={e => set('node', e.target.value)} style={{ fontSize: 12 }}>
                <option value="">Select node</option>
                {nodes.map(n => <option key={n} value={n}>{n}</option>)}
              </select>
            </div>
          </div>

          <div className="flex gap-2">
            <div className="flex-1">
              <div className={labelCls}>Region</div>
              <input className={inputCls} value={form.region} onChange={e => set('region', e.target.value)}
                placeholder="e.g. Western Cape" style={{ fontSize: 12 }}/>
            </div>
          </div>

          <div className="flex gap-2">
            <div className="flex-1">
              <div className={labelCls}>Latitude</div>
              <input className={inputCls} type="number" step="any" value={form.latitude}
                onChange={e => set('latitude', e.target.value)} placeholder="-34.123" style={{ fontSize: 12 }}/>
            </div>
            <div className="flex-1">
              <div className={labelCls}>Longitude</div>
              <input className={inputCls} type="number" step="any" value={form.longitude}
                onChange={e => set('longitude', e.target.value)} placeholder="18.456" style={{ fontSize: 12 }}/>
            </div>
          </div>

          <div className="flex gap-2">
            {!(form.data_family === 'groundwater' && form.is_barologger) && (
              <div className="flex-1">
                <div className={labelCls}>
                  {form.data_family === 'groundwater' ? 'Casing elevation (m asl)' : 'Elevation (m)'}
                </div>
                <input className={inputCls} type="number" step="0.001" value={form.elevation_m}
                  onChange={e => set('elevation_m', e.target.value)}
                  placeholder="e.g. 62.0" style={{ fontSize: 12 }}/>
              </div>
            )}
            <div className={form.data_family === 'groundwater' && form.is_barologger ? 'w-1/2' : 'flex-1'}>
              <div className={labelCls}>Visit frequency (days)</div>
              <input className={inputCls} type="number" min="1" value={form.visit_frequency_days}
                onChange={e => set('visit_frequency_days', e.target.value)} style={{ fontSize: 12 }}/>
            </div>
          </div>

          {form.data_family === 'groundwater' && (
            <>
              <div className="flex items-center justify-between px-2.5 py-2 rounded-lg bg-surface">
                <div>
                  <div className="text-[12px] font-medium text-text-dark">This station is a barologger</div>
                  <div className="text-[10px] text-text-light">Barologgers provide atmospheric pressure compensation for level loggers</div>
                </div>
                <button
                  onClick={() => set('is_barologger', !form.is_barologger)}
                  className="relative w-10 h-5 rounded-full transition-colors duration-200 border-none shrink-0"
                  style={{ background: form.is_barologger ? 'var(--color-navy)' : '#BDBDBD' }}
                  aria-pressed={form.is_barologger}
                >
                  <span
                    className="absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform duration-200"
                    style={{ transform: form.is_barologger ? 'translateX(20px)' : 'translateX(0)' }}
                  />
                </button>
              </div>

              {!form.is_barologger && (
                <>
                  <div className="flex gap-2">
                    <div className="flex-1">
                      <div className={labelCls}>Casing height (m)</div>
                      <input className={inputCls} type="number" step="0.001" min="0"
                        value={form.casing_ht_m}
                        onChange={e => set('casing_ht_m', e.target.value)}
                        placeholder="e.g. 0.17" style={{ fontSize: 12 }}/>
                    </div>
                    <div className="flex-1">
                      <div className={labelCls}>Well depth (m)</div>
                      <input className={inputCls} type="number" step="0.01" min="0"
                        value={form.well_depth_m}
                        onChange={e => set('well_depth_m', e.target.value)}
                        placeholder="e.g. 12.5" style={{ fontSize: 12 }}/>
                    </div>
                  </div>

                  <div>
                    <div className={labelCls}>Baro station</div>
                    {barologgerStations.length === 0 ? (
                      <div className="flex items-center gap-3 px-2.5 py-2 rounded-lg bg-surface">
                        <span className="text-[11px] text-text-light flex-1">No barologgers registered yet.</span>
                        <button
                          type="button"
                          onClick={() => setNestedBarologger(true)}
                          className="text-[11px] font-medium text-navy border-none bg-transparent px-0" style={{ fontSize: 11 }}>
                          + New barologger
                        </button>
                      </div>
                    ) : (
                      <div className="flex items-center gap-2">
                        <select className={`${inputCls} flex-1`} value={form.baro_station_id}
                          onChange={e => set('baro_station_id', e.target.value)} style={{ fontSize: 12 }}>
                          <option value="">Select barologger…</option>
                          {barologgerStations.map(s => (
                            <option key={s.id} value={s.id}>{s.display_name}</option>
                          ))}
                        </select>
                        <button
                          type="button"
                          onClick={() => setNestedBarologger(true)}
                          className="shrink-0 text-[11px] font-medium text-navy border-none bg-transparent px-0 whitespace-nowrap" style={{ fontSize: 11 }}>
                          + New
                        </button>
                      </div>
                    )}
                    {!form.baro_station_id && barologgerStations.length > 0 && (
                      <div className="text-[10px] text-warning mt-0.5">Processing skipped until a barologger is linked.</div>
                    )}
                  </div>

                  <div className="flex gap-2">
                    <div className="flex-1">
                      <div className={labelCls}>Survey method <span className="normal-case font-normal text-text-light">(optional)</span></div>
                      <input className={inputCls} value={form.survey_method}
                        onChange={e => set('survey_method', e.target.value)}
                        placeholder="e.g. GPS-SRTM" style={{ fontSize: 12 }}/>
                    </div>
                    <div className="flex-1">
                      <div className={labelCls}>Survey date <span className="normal-case font-normal text-text-light">(optional)</span></div>
                      <input className={inputCls} type="date" value={form.surveyed_at}
                        onChange={e => set('surveyed_at', e.target.value)} style={{ fontSize: 12 }}/>
                    </div>
                  </div>
                </>
              )}
            </>
          )}

          <div>
            <div className={labelCls}>Assigned technician</div>
            <TechnicianPicker people={technicians} selectedId={form.assigned_technician_id}
              onSelect={id => set('assigned_technician_id', id)} />
          </div>

          <div>
            <div className={labelCls}>Notes</div>
            <textarea
              className="w-full px-2.5 py-2 rounded-lg border border-border bg-white text-[12px] text-text-dark resize-none"
              rows={2}
              value={form.notes}
              onChange={e => set('notes', e.target.value)}
              placeholder="Access instructions, special conditions, etc." style={{ fontSize: 12 }}/>
          </div>

          {isNew && form.data_family !== 'met' && (
            <div>
              <div className={labelCls}>
                {form.data_family === 'rainfall' ? 'Raingauge serial no.' : 'Instrument serial no.'}
              </div>
              <input className={inputCls} value={form.serial_no}
                onChange={e => set('serial_no', e.target.value)}
                placeholder="e.g. 20102577  (optional)" style={{ fontSize: 12 }}/>
              <div className={labelCls} style={{ marginTop: 8 }}>Asset number (if no serial)</div>
              <input className={inputCls} value={form.asset_no}
                onChange={e => set('asset_no', e.target.value)}
                placeholder="optional" style={{ fontSize: 12 }}/>
              {form.data_family === 'rainfall' && (form.serial_no.trim() || form.asset_no.trim()) && (
                <div className="text-[10px] text-text-light mt-1">Calibration defaults to 0.254 mm/tip — update via instrument history after first visit.</div>
              )}
            </div>
          )}

          {!isNew && (
            <div className="flex items-center justify-between px-2.5 py-2 rounded-lg bg-surface">
              <div>
                <div className="text-[12px] font-medium text-text-dark">Active</div>
                <div className="text-[10px] text-text-light">Inactive stations are hidden from technicians</div>
              </div>
              <button
                onClick={() => set('active', !form.active)}
                className="relative w-10 h-5 rounded-full transition-colors duration-200 border-none shrink-0"
                style={{ background: form.active ? 'var(--color-navy)' : '#BDBDBD' }}
                aria-pressed={form.active}
              >
                <span
                  className="absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform duration-200"
                  style={{ transform: form.active ? 'translateX(20px)' : 'translateX(0)' }}
                />
              </button>
            </div>
          )}
        </div>

        {!isNew && station?.data_family === 'rainfall' && (
          <InstrumentsSection station={station} />
        )}

        {!isNew && station?.data_family === 'met' && (
          <MetSensorsSection station={station} />
        )}

        {!isNew && station?.data_family === 'met' && (
          <MetLoggerSection station={station} />
        )}

        {!isNew && station?.data_family === 'met' && (
          <LoggerProgramSection station={station} />
        )}

        {!isNew && (station?.data_family === 'met' || station?.data_family === 'groundwater') && (
          <StationProgram station={station} />
        )}

        {error && <div className="text-[11px] text-error mt-2">{error}</div>}

        <div className="flex gap-2 mt-4">
          <button onClick={requestClose} disabled={saving}
            className="flex-1 h-10 border-[1.5px] border-border rounded-xl bg-white text-text-med text-[12px] font-medium" style={{ fontSize: 12 }}>
            Cancel
          </button>
          <button onClick={handleSave} disabled={saving}
            className="flex-1 h-10 rounded-xl bg-navy text-white text-[12px] font-medium border-none" style={{ fontSize: 12 }}>
            {saving ? 'Saving…' : isNew ? 'Add station' : 'Save'}
          </button>
        </div>
      </div>
    </div>
    {nestedBarologger && (
      <StationSheet
        station={{ data_family: 'groundwater', is_barologger: true }}
        onClose={() => setNestedBarologger(false)}
        onSaved={(saved) => {
          setBarologgerStations(prev => [...prev, saved]);
          set('baro_station_id', String(saved.id));
          setNestedBarologger(false);
        }}
      />
    )}
    </>
  );
}

// ── Instrument history section ───────────────────────────────────────────────
function InstrumentsSection({ station }) {
  const [history,      setHistory]      = useState(null);
  const [showForm,     setShowForm]     = useState(false);
  const [instrType,    setInstrType]    = useState('raingauge');
  const [serial,       setSerial]       = useState('');
  const [asset,        setAsset]        = useState('');
  const [mmPerTip,     setMmPerTip]     = useState('');
  const [visitId,      setVisitId]      = useState('');
  const [notes,        setNotes]        = useState('');
  const [saveState,    setSaveState]    = useState('idle');
  const [visits,       setVisits]       = useState([]);

  useEffect(() => {
    if (!station?.id) return;
    getInstrumentHistory(station.id).then(setHistory).catch(() => setHistory([]));
  }, [station?.id]);

  // Load recent visits for the visit picker
  useEffect(() => {
    if (!showForm || !station?.id) return;
    getVisits({ station_id: station.id }).then(v => setVisits(v || [])).catch(() => {});
  }, [showForm, station?.id]);

  async function handleSave() {
    if ((!serial.trim() && !asset.trim()) || !visitId || (instrType === 'raingauge' && !mmPerTip)) return;
    setSaveState('saving');
    try {
      await createInstrumentRecord(station.id, {
        instrument_type: instrType,
        serial_no:       serial.trim() || null,
        asset_no:        asset.trim() || null,
        mm_per_tip:      instrType === 'raingauge' ? parseFloat(mmPerTip) : null,
        visit_id:        parseInt(visitId, 10),
        notes:           notes.trim() || null,
      });
      const updated = await getInstrumentHistory(station.id);
      setHistory(updated);
      setShowForm(false);
      setSerial(''); setAsset(''); setMmPerTip(''); setVisitId(''); setNotes('');
      setSaveState('idle');
    } catch {
      setSaveState('error');
    }
  }

  const byType = (type) => (history || []).filter(h => h.instrument_type === type);

  return (
    <div style={{ marginTop: 16 }}>
      <div className="flex items-center justify-between mb-2">
        <div className="text-[12px] font-medium text-text-dark">Instrument history</div>
        <button onClick={() => setShowForm(v => !v)}
          className="text-[11px] font-medium text-navy border-none bg-transparent p-0" style={{ fontSize: 11 }}>
          {showForm ? 'Cancel' : '+ Record change'}
        </button>
      </div>

      {showForm && (
        <div className="form-card mb-3" style={{ borderColor: '#BBF7D0' }}>
          <select value={instrType} onChange={e => setInstrType(e.target.value)}
            className={`field-input w-full field-input--active`} style={{ height: 36 }}>
            <option value="raingauge">Raingauge</option>
            <option value="datalogger">Datalogger</option>
          </select>
          <div className="flex flex-col gap-2">
            <input type="text" value={serial} onChange={e => setSerial(e.target.value)}
              placeholder="Serial number (from instrument label)"
              className={`field-input w-full ${serial ? 'field-input--active' : ''}`} style={{ height: 36 }} />
            <input type="text" value={asset} onChange={e => setAsset(e.target.value)}
              placeholder="Asset number (if no serial)"
              className={`field-input w-full ${asset ? 'field-input--active' : ''}`} style={{ height: 36 }} />
            {instrType === 'raingauge' && (
              <div className="relative">
                <input type="number" step="0.001" value={mmPerTip}
                  onChange={e => setMmPerTip(e.target.value)}
                  placeholder="mm per tip (e.g. 0.254)"
                  className={`field-input w-full ${mmPerTip ? 'field-input--active' : ''}`} style={{ height: 36, paddingRight: 60 }} />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">mm/tip</span>
              </div>
            )}
            <select value={visitId} onChange={e => setVisitId(e.target.value)}
              className={`field-input w-full ${visitId ? 'field-input--active' : ''}`} style={{ height: 36 }}>
              <option value="">Select visit when swap occurred</option>
              {visits.map(v => (
                <option key={v.id} value={v.id}>
                  {v.visited_at ? new Date(v.visited_at).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' }) : `Visit #${v.id}`}
                </option>
              ))}
            </select>
            <textarea value={notes} onChange={e => setNotes(e.target.value)}
              placeholder="Notes (optional)" rows={2} className="notes-textarea w-full" />
            <button onClick={handleSave}
              disabled={(!serial.trim() && !asset.trim()) || !visitId || (instrType === 'raingauge' && !mmPerTip) || saveState === 'saving'}
              className="save-btn" style={{ alignSelf: 'flex-start' }}>
              {saveState === 'saving' ? 'Saving…' : saveState === 'error' ? 'Error — retry' : 'Save'}
            </button>
          </div>
        </div>
      )}

      {history === null && <div className="text-[11px] text-text-light">Loading…</div>}

      {['raingauge', 'datalogger'].map(type => {
        const rows = byType(type);
        if (!rows.length) return null;
        return (
          <div key={type} className="mb-3">
            <div className="text-[11px] font-medium text-text-light mb-1">{type === 'raingauge' ? 'Raingauge' : 'Datalogger'}</div>
            {rows.map(r => (
              <div key={r.id} className="flex items-start justify-between py-1.5 border-b border-border last:border-0">
                <div>
                  <div className="text-[12px] font-medium text-text-dark">{sensorIdentity(r)}
                    {r.mm_per_tip && <span className="ml-2 text-[11px] font-normal text-text-light">{r.mm_per_tip} mm/tip</span>}
                  </div>
                  <div className="text-[11px] text-text-light">
                    From {r.effective_from ? new Date(r.effective_from).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'}
                    {' · '}{r.recorded_by_name}
                  </div>
                  {r.notes && <div className="text-[11px] text-text-light italic">{r.notes}</div>}
                </div>
              </div>
            ))}
          </div>
        );
      })}

      {history?.length === 0 && !showForm && (
        <div className="text-[11px] text-text-light">No instrument changes recorded yet.</div>
      )}
    </div>
  );
}

// ── Met sensor section ───────────────────────────────────────────────────────
const CAL_UNIT  = { temperature: '°C', humidity: '%', pressure: ' hPa' };

const CATEGORY_LABEL = {
  temperature_humidity: 'Temp / Humidity',
  pressure:             'Pressure',
  wind:                 'Wind',
  radiation:            'Radiation',
  rain_gauge:           'Rain gauge',
  soil:                 'Soil / Ground Level',   // T107/T108/T109 are also used at ground level (grass minimum)
  leaf_wetness:         'Leaf wetness',
  snow:                 'Snow',
  weather_station:      'Weather station',
  datalogger:           'Datalogger',
};

// Logger programs read from the first line of this station's Campbell files (read-only)
// The met station's datalogger: the registered serial and the loggers recorded at visits.
// The number can be corrected only while no file from that logger has been read; a new logger is a swap at a visit.
function MetLoggerSection({ station }) {
  const [logger, setLogger] = useState(null);
  const [swaps, setSwaps] = useState([]);
  const [edit, setEdit] = useState(null);   // { serial, asset, saving, error }
  const [swap, setSwap] = useState(null);   // { visitId, serial, asset, saving, error } — a logger change at an earlier visit
  const [visits, setVisits] = useState([]);

  const [reload, setReload] = useState(0);
  const load = () => setReload(n => n + 1);
  useEffect(() => {
    if (!station?.id) return;
    getStationLogger(station.id).then(setLogger).catch(() => setLogger({ serial_no: null, can_correct: false }));
    getInstrumentHistory(station.id).then(h => setSwaps((h || []).filter(r => r.instrument_type === 'datalogger'))).catch(() => setSwaps([]));
  }, [station?.id, reload]);

  useEffect(() => {
    if (!swap || !station?.id) return;
    getVisits({ station_id: station.id }).then(v => setVisits(v || [])).catch(() => {});
  }, [swap !== null, station?.id]);   // eslint-disable-line react-hooks/exhaustive-deps

  async function saveSwap() {
    setSwap(x => ({ ...x, saving: true, error: null }));
    try {
      await createInstrumentRecord(station.id, { instrument_type: 'datalogger', serial_no: swap.serial.trim() || null, asset_no: swap.asset.trim() || null,
        mm_per_tip: null, visit_id: parseInt(swap.visitId, 10), notes: 'Logger change recorded for this visit' });
      setSwap(null); load();
    } catch (err) {
      setSwap(x => ({ ...x, saving: false, error: err.message }));
    }
  }

  async function save() {
    setEdit(e => ({ ...e, saving: true, error: null }));
    try {
      await correctStationLogger(station.id, { serial_no: edit.serial.trim() || null, asset_no: edit.asset.trim() || null });
      setEdit(null); load();
    } catch (err) {
      setEdit(e => ({ ...e, saving: false, error: err.message }));
    }
  }

  const day = iso => iso ? new Date(iso).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
  const ok = edit && (edit.serial.trim() || edit.asset.trim()) && !edit.saving;
  return (
    <div style={{ marginTop: 16 }}>
      <div className="flex items-center justify-between mb-2">
        <div className="text-[12px] font-medium text-text-dark">Datalogger</div>
        {!edit && !swap && (
          <div className="flex gap-3">
            {logger?.can_correct && (
              <button onClick={() => setEdit({ serial: logger.serial_no || '', asset: logger.asset_no || '', saving: false, error: null })}
                className="text-[11px] font-medium text-text-light bg-transparent border-none p-0" style={{ fontSize: 11 }}>
                Edit
              </button>
            )}
            <button onClick={() => setSwap({ visitId: '', serial: '', asset: '', saving: false, error: null })}
              className="text-[11px] font-medium text-navy bg-transparent border-none p-0" style={{ fontSize: 11 }}>
              + Logger changed
            </button>
          </div>
        )}
      </div>
      {logger === null ? <div className="text-[11px] text-text-light">Loading…</div> : (
        <div className="px-2.5 py-2 rounded-lg bg-surface">
          <div className="text-[12px] text-text-dark">{logger.serial_no ? `S/N ${logger.serial_no}` : logger.asset_no ? `Asset ${logger.asset_no}` : 'No logger registered'}</div>
          <div className="text-[10px] text-text-light mt-0.5">A new logger is recorded against the visit it was changed at.</div>
        </div>
      )}
      {edit && (
        <div className="mt-2 flex flex-col gap-2 rounded-lg p-2.5" style={{ background: 'var(--color-surface)' }}>
          <input type="text" value={edit.serial} onChange={e => setEdit(x => ({ ...x, serial: e.target.value, error: null }))}
            placeholder="Logger serial number" className="field-input w-full" style={{ height: 36, fontSize: 12 }} />
          <input type="text" value={edit.asset} onChange={e => setEdit(x => ({ ...x, asset: e.target.value, error: null }))}
            placeholder="Asset number (if no serial)" className="field-input w-full" style={{ height: 36, fontSize: 12 }} />
          <div className="text-[10px] text-text-light">To fix a wrongly entered number. No file from this logger has been read yet.</div>
          {edit.error && <div className="text-[11px] text-error">{edit.error}</div>}
          <div className="flex gap-2">
            <button onClick={() => setEdit(null)} disabled={edit.saving}
              className="flex-1 h-8 rounded-lg text-[12px] font-medium bg-white text-text-dark" style={{ border: '1px solid var(--color-border)' }}>Cancel</button>
            <button onClick={save} disabled={!ok} className="flex-1 h-8 rounded-lg text-[12px] font-bold border-none bg-navy text-white"
              style={{ opacity: ok ? 1 : 0.5 }}>{edit.saving ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      )}
      {swap && (
        <div className="mt-2 flex flex-col gap-2 rounded-lg p-2.5" style={{ background: 'var(--color-surface)' }}>
          <select value={swap.visitId} onChange={e => setSwap(x => ({ ...x, visitId: e.target.value, error: null }))}
            className="field-input w-full" style={{ height: 36, fontSize: 12 }}>
            <option value="">Visit when the logger was changed</option>
            {visits.map(v => <option key={v.id} value={v.id}>{day(v.visited_at)}</option>)}
          </select>
          <input type="text" value={swap.serial} onChange={e => setSwap(x => ({ ...x, serial: e.target.value, error: null }))}
            placeholder="New logger serial number" className="field-input w-full" style={{ height: 36, fontSize: 12 }} />
          <input type="text" value={swap.asset} onChange={e => setSwap(x => ({ ...x, asset: e.target.value, error: null }))}
            placeholder="Asset number (if no serial)" className="field-input w-full" style={{ height: 36, fontSize: 12 }} />
          {swap.error && <div className="text-[11px] text-error">{swap.error}</div>}
          <div className="flex gap-2">
            <button onClick={() => setSwap(null)} disabled={swap.saving}
              className="flex-1 h-8 rounded-lg text-[12px] font-medium bg-white text-text-dark" style={{ border: '1px solid var(--color-border)' }}>Cancel</button>
            <button onClick={saveSwap} disabled={swap.saving || !swap.visitId || !(swap.serial.trim() || swap.asset.trim())}
              className="flex-1 h-8 rounded-lg text-[12px] font-bold border-none bg-navy text-white"
              style={{ opacity: swap.saving || !swap.visitId || !(swap.serial.trim() || swap.asset.trim()) ? 0.5 : 1 }}>{swap.saving ? 'Saving…' : 'Save'}</button>
          </div>
        </div>
      )}
      {swaps.length > 0 && (
        <div className="flex flex-col gap-1 mt-2">
          {swaps.map(r => (
            <div key={r.id} className="text-[11px] text-text-light">
              {day(r.effective_from)} · S/N {r.serial_no || r.asset_no}{r.recorded_by_name && ` · ${r.recorded_by_name}`}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function LoggerProgramSection({ station }) {
  const [rows, setRows] = useState(null);

  useEffect(() => {
    if (!station?.id) return;
    getStationLoggerPrograms(station.id).then(setRows).catch(() => setRows([]));
  }, [station?.id]);

  const day = iso => iso ? new Date(iso).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';

  return (
    <div style={{ marginTop: 16 }}>
      <div className="text-[12px] font-medium text-text-dark mb-2">Logger program</div>
      {rows === null ? (
        <div className="text-[11px] text-text-light">Loading…</div>
      ) : rows.length === 0 ? (
        <div className="text-[11px] text-text-light">No logger files yet.</div>
      ) : (
        <div className="flex flex-col gap-1.5">
          {rows.map((r, i) => (
            <div key={i} className="px-2.5 py-2 rounded-lg bg-surface">
              <div className="text-[12px] text-text-dark break-all">
                {r.logger_program}{r.logger_program_sig && <span className="text-text-light"> · sig {r.logger_program_sig}</span>}
                {i === 0 && <span className="text-[10px] text-text-light"> · current</span>}
              </div>
              <div className="text-[10px] text-text-light mt-0.5">
                {[r.logger_model, r.logger_serial && `S/N ${r.logger_serial}`].filter(Boolean).join(' ')}
                {' · '}{day(r.from_date)} – {day(r.to_date)} · {r.file_count} file{r.file_count === 1 ? '' : 's'}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function MetSensorsSection({ station }) {
  const [sensors,       setSensors]       = useState(null);
  const [types,         setTypes]         = useState([]);
  const [showForm,      setShowForm]      = useState(false);
  const [typeId,        setTypeId]        = useState('');
  const [serial,        setSerial]        = useState('');
  const [asset,         setAsset]         = useState('');
  const [position,      setPosition]      = useState('');
  const [sensitivity,   setSensitivity]   = useState('');
  const [effectiveFrom, setEffectiveFrom] = useState(() => new Date().toISOString().split('T')[0]);
  const [notes,         setNotes]         = useState('');
  const [saveState,     setSaveState]     = useState('idle');
  const [error,         setError]         = useState(null);
  const [historyOpen,   setHistoryOpen]   = useState(false);
  const [history,       setHistory]       = useState(null);
  const [retiring,      setRetiring]      = useState(null);   // { id, date, saving, error } — the sensor being retired
  const [correcting,    setCorrecting]    = useState(null);   // { id, serial, asset, saving, error } — fixing a wrongly entered number
  const [removing,      setRemoving]      = useState(null);   // { id, saving, error } — a sensor added by mistake

  useEffect(() => {
    if (!station?.id) return;
    getStationSensors(station.id).then(setSensors).catch(() => setSensors([]));
    getMetInstrumentTypes().then(setTypes).catch(() => {});
  }, [station?.id]);

  function toggleHistory() {
    if (!historyOpen && !history) {
      getStationSensorHistory(station.id).then(setHistory).catch(() => setHistory([]));
    }
    setHistoryOpen(v => !v);
  }

  const selectedType = types.find(t => t.id === parseInt(typeId, 10));
  const serialExpected   = selectedType ? selectedType.serial_expected !== false : true;
  const needsSensitivity = selectedType?.requires_sensitivity;

  const canSave = typeId && effectiveFrom &&
    hasIdentifier({ serial, asset, position }, serialExpected) &&
    (!needsSensitivity || sensitivity !== '');

  async function handleSave() {
    setSaveState('saving');
    setError(null);
    try {
      await assignSensor(station.id, {
        instrument_type_id: parseInt(typeId, 10),
        serial_no:          serial.trim() || null,
        asset_no:           asset.trim() || null,
        position_label:     position.trim() || null,
        sensitivity_value:  needsSensitivity ? parseFloat(sensitivity) : null,
        effective_from:     effectiveFrom,
        notes:              notes.trim() || null,
      });
      const updated = await getStationSensors(station.id);
      setSensors(updated);
      setHistory(null);   // invalidate cached history so next open refetches
      setShowForm(false);
      setTypeId(''); setSerial(''); setAsset(''); setPosition(''); setSensitivity(''); setNotes('');
      setSaveState('idle');
    } catch (err) {
      setError(err.message);
      setSaveState('error');
    }
  }

  async function handleRetire() {
    setRetiring(r => ({ ...r, saving: true, error: null }));
    try {
      await decommissionSensor(station.id, retiring.id, retiring.date);
      setSensors(await getStationSensors(station.id));
      setHistory(null);   // refetch on next open
      setRetiring(null);
    } catch (err) {
      setRetiring(r => ({ ...r, saving: false, error: err.message }));
    }
  }

  async function handleRemove() {
    setRemoving(r => ({ ...r, saving: true, error: null }));
    try {
      await removeSensor(station.id, removing.id);
      setSensors(await getStationSensors(station.id));
      setHistory(null);
      setRemoving(null);
    } catch (err) {
      setRemoving(r => ({ ...r, saving: false, error: err.message }));
    }
  }

  async function handleCorrect() {
    setCorrecting(c => ({ ...c, saving: true, error: null }));
    try {
      await correctSensor(station.id, correcting.id, { serial_no: correcting.serial.trim() || null, asset_no: correcting.asset.trim() || null });
      setSensors(await getStationSensors(station.id));
      setHistory(null);
      setCorrecting(null);
    } catch (err) {
      setCorrecting(c => ({ ...c, saving: false, error: err.message }));
    }
  }

  // Group instrument types by category for the select
  const byCategory = types.reduce((acc, t) => {
    (acc[t.category] = acc[t.category] || []).push(t);
    return acc;
  }, {});

  return (
    <div style={{ marginTop: 16 }}>
      <div className="flex items-center justify-between mb-2">
        <div className="text-[12px] font-medium text-text-dark">Station sensors</div>
        <button onClick={() => { setShowForm(v => !v); setError(null); setSaveState('idle'); }}
          className="text-[11px] font-medium text-navy border-none bg-transparent p-0" style={{ fontSize: 11 }}>
          {showForm ? 'Cancel' : '+ Add sensor'}
        </button>
      </div>

      {showForm && (
        <div className="form-card mb-3" style={{ borderColor: '#BBF7D0' }}>
          <div className="flex flex-col gap-2">
            <select value={typeId} onChange={e => { setTypeId(e.target.value); setSerial(''); setAsset(''); setPosition(''); setSensitivity(''); }}
              className={`field-input w-full ${typeId ? 'field-input--active' : ''}`} style={{ height: 36 }}>
              <option value="">Select sensor type…</option>
              {Object.entries(byCategory).map(([cat, items]) => (
                <optgroup key={cat} label={CATEGORY_LABEL[cat] ?? cat}>
                  {items.map(t => (
                    <option key={t.id} value={t.id}>{t.label}</option>
                  ))}
                </optgroup>
              ))}
            </select>

            {selectedType && (
              <>
                <input type="text" value={serial} onChange={e => setSerial(e.target.value)}
                  placeholder="Serial number (from sensor label)"
                  className={`field-input w-full ${serial ? 'field-input--active' : ''}`} style={{ height: 36 }} />
                <input type="text" value={asset} onChange={e => setAsset(e.target.value)}
                  placeholder="Asset number (if no serial)"
                  className={`field-input w-full ${asset ? 'field-input--active' : ''}`} style={{ height: 36 }} />
                {!serialExpected && (
                  <input type="text" value={position} onChange={e => setPosition(e.target.value)}
                    placeholder='Position (e.g. "10 cm depth")'
                    className={`field-input w-full ${position ? 'field-input--active' : ''}`} style={{ height: 36 }} />
                )}
                <div className="text-[10px] text-text-light">{identifierHint(serialExpected)}</div>
              </>
            )}

            {needsSensitivity && (
              <div className="relative">
                <input type="number" step="any" value={sensitivity} onChange={e => setSensitivity(e.target.value)}
                  placeholder="Sensitivity value"
                  className={`field-input w-full ${sensitivity !== '' ? 'field-input--active' : ''}`}
                  style={{ height: 36, paddingRight: 80 }} />
                <span className="absolute right-3 top-1/2 -translate-y-1/2 text-[11px] font-medium text-text-light pointer-events-none">
                  µV/(W·m⁻²)
                </span>
              </div>
            )}

            <div className="flex flex-col gap-1">
              <span className="text-[11px] text-text-light font-medium">Deployment date</span>
              <input type="date" value={effectiveFrom} onChange={e => setEffectiveFrom(e.target.value)}
                className={`field-input w-full field-input--active`} style={{ height: 36 }} />
            </div>

            <textarea value={notes} onChange={e => setNotes(e.target.value)}
              placeholder="Notes (optional)" rows={2} className="notes-textarea w-full" />

            {error && <div className="text-[11px] text-error">{error}</div>}

            <button onClick={handleSave} disabled={!canSave || saveState === 'saving'}
              className="w-full h-10 rounded-xl text-white text-[12px] font-medium border-none transition-colors"
              style={{ fontSize: 12, background: canSave ? 'var(--color-navy)' : '#BDBDBD' }}>
              {saveState === 'saving' ? 'Saving…' : saveState === 'error' ? 'Error — retry' : 'Add to station'}
            </button>
          </div>
        </div>
      )}

      {sensors === null && <div className="text-[11px] text-text-light">Loading…</div>}

      {sensors?.length === 0 && !showForm && (
        <div className="text-[11px] text-text-light">No sensors assigned yet. Use "+ Add sensor" to set up this station.</div>
      )}

      {sensors?.map(s => (
        <div key={s.id} className="py-1.5 border-b border-border last:border-0">
        <div className="flex items-start justify-between gap-3">
          <div>
            <div className="text-[12px] font-medium text-text-dark">
              {s.label}
              {sensorIdentity(s) && <span className="ml-2 text-[11px] font-normal text-text-light">{sensorIdentity(s)}</span>}
            </div>
            {s.sensitivity_value != null && (
              <div className="text-[11px] text-text-light">Sensitivity: {s.sensitivity_value} µV/(W·m⁻²)</div>
            )}
            <div className="text-[11px] text-text-light">
              Deployed {s.effective_from ? new Date(s.effective_from).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' }) : '—'}
              {s.deployed_by_name && <span className="ml-1">by <span className="font-medium text-text-dark">{s.deployed_by_name}</span></span>}
            </div>
            {s.requires_transfer_std && (
              <div className="text-[10px] mt-0.5" style={{ color: 'var(--color-navy)' }}>
                Cal required: {(s.transfer_std_parameters || []).map(p => {
                  const tol = s.parameters?.[p]?.tolerance;
                  return `${p}${tol != null ? ` ±${tol}${CAL_UNIT[p] ?? ''}` : ''}`;
                }).join(', ')}
              </div>
            )}
          </div>
          {retiring?.id !== s.id && correcting?.id !== s.id && removing?.id !== s.id && (
            <div className="flex gap-3 shrink-0">
              {!s.has_records && (
                <button onClick={() => { setRetiring(null); setRemoving(null); setCorrecting({ id: s.id, serial: s.serial_no || '', asset: s.asset_no || '', saving: false, error: null }); }}
                  className="text-[11px] font-medium text-text-light bg-transparent border-none p-0" style={{ fontSize: 11 }}>
                  Edit
                </button>
              )}
              {!s.has_records && (
                <button onClick={() => { setRetiring(null); setCorrecting(null); setRemoving({ id: s.id, saving: false, error: null }); }}
                  className="text-[11px] font-medium text-text-light bg-transparent border-none p-0" style={{ fontSize: 11 }}>
                  Remove
                </button>
              )}
              {s.has_records && (
                <button onClick={() => { setCorrecting(null); setRemoving(null); setRetiring({ id: s.id, date: new Date().toLocaleDateString('en-CA'), saving: false, error: null }); }}
                  className="text-[11px] font-medium text-text-light bg-transparent border-none p-0" style={{ fontSize: 11 }}>
                  Retire
                </button>
              )}
            </div>
          )}
        </div>
        {removing?.id === s.id && (
          <div className="mt-2 flex flex-col gap-2 rounded-lg p-2.5" style={{ background: 'var(--color-surface)' }}>
            <div className="text-[11px] text-text-dark">For a sensor added by mistake. It is removed completely, with no deployment history.</div>
            {removing.error && <div className="text-[11px] text-error">{removing.error}</div>}
            <div className="flex gap-2">
              <button onClick={() => setRemoving(null)} disabled={removing.saving}
                className="flex-1 h-8 rounded-lg text-[12px] font-medium bg-white text-text-dark" style={{ border: '1px solid var(--color-border)' }}>
                Cancel
              </button>
              <button onClick={handleRemove} disabled={removing.saving}
                className="flex-1 h-8 rounded-lg text-[12px] font-bold border-none bg-navy text-white" style={{ opacity: removing.saving ? 0.5 : 1 }}>
                {removing.saving ? 'Removing…' : 'Remove sensor'}
              </button>
            </div>
          </div>
        )}
        {correcting?.id === s.id && (
          <div className="mt-2 flex flex-col gap-2 rounded-lg p-2.5" style={{ background: 'var(--color-surface)' }}>
            <input type="text" value={correcting.serial} onChange={e => setCorrecting(c => ({ ...c, serial: e.target.value, error: null }))}
              placeholder="Serial number" className="field-input w-full" style={{ height: 36, fontSize: 12 }} />
            <input type="text" value={correcting.asset} onChange={e => setCorrecting(c => ({ ...c, asset: e.target.value, error: null }))}
              placeholder="Asset number (if no serial)" className="field-input w-full" style={{ height: 36, fontSize: 12 }} />
            <div className="text-[10px] text-text-light">To fix a wrongly entered number. A new sensor is recorded at a station visit.</div>
            {correcting.error && <div className="text-[11px] text-error">{correcting.error}</div>}
            <div className="flex gap-2">
              <button onClick={() => setCorrecting(null)} disabled={correcting.saving}
                className="flex-1 h-8 rounded-lg text-[12px] font-medium bg-white text-text-dark" style={{ border: '1px solid var(--color-border)' }}>
                Cancel
              </button>
              <button onClick={handleCorrect} disabled={correcting.saving || !(correcting.serial.trim() || correcting.asset.trim())}
                className="flex-1 h-8 rounded-lg text-[12px] font-bold border-none bg-navy text-white"
                style={{ opacity: correcting.saving || !(correcting.serial.trim() || correcting.asset.trim()) ? 0.5 : 1 }}>
                {correcting.saving ? 'Saving…' : 'Save'}
              </button>
            </div>
          </div>
        )}
        {retiring?.id === s.id && (
          <div className="mt-2 flex flex-col gap-2 rounded-lg p-2.5" style={{ background: 'var(--color-surface)' }}>
            <label className="text-[11px] font-medium text-text-dark">
              Removed from the station on
              <input type="date" value={retiring.date}
                min={s.effective_from ? new Date(s.effective_from).toLocaleDateString('en-CA') : undefined}
                max={new Date().toLocaleDateString('en-CA')}
                onChange={e => setRetiring(r => ({ ...r, date: e.target.value, error: null }))}
                className="field-input mt-1" style={{ height: 36, fontSize: 12 }} />
            </label>
            <div className="text-[10px] text-text-light">It stays in the deployment history.</div>
            {retiring.error && <div className="text-[11px] text-error">{retiring.error}</div>}
            <div className="flex gap-2">
              <button onClick={() => setRetiring(null)} disabled={retiring.saving}
                className="flex-1 h-8 rounded-lg text-[12px] font-medium bg-white text-text-dark" style={{ border: '1px solid var(--color-border)' }}>
                Cancel
              </button>
              <button onClick={handleRetire} disabled={!retiring.date || retiring.saving}
                className="flex-1 h-8 rounded-lg text-[12px] font-bold border-none bg-navy text-white" style={{ opacity: !retiring.date || retiring.saving ? 0.5 : 1 }}>
                {retiring.saving ? 'Retiring…' : 'Retire sensor'}
              </button>
            </div>
          </div>
        )}
        </div>
      ))}

      {sensors?.length > 0 && (
        <div className="mt-2">
          <button
            onClick={toggleHistory}
            className="text-[11px] font-medium text-navy bg-transparent border-none p-0" style={{ fontSize: 11 }}>
            {historyOpen ? '▾ Hide deployment history' : '▸ Show deployment history'}
          </button>
          {historyOpen && (
            <div className="mt-2 rounded-lg overflow-hidden" style={{ border: '1px solid var(--color-border)' }}>
              {!history && <div className="text-[11px] text-text-light px-3 py-2">Loading…</div>}
              {history?.length === 0 && <div className="text-[11px] text-text-light px-3 py-2">No history found.</div>}
              {history?.map((h, i) => (
                <div key={h.id} className="px-3 py-2 border-b border-border last:border-0" style={{ background: i % 2 === 0 ? 'transparent' : 'var(--color-surface)' }}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[11px] font-medium text-text-dark">{h.label}</span>
                    <span className="text-[10px] text-text-light shrink-0">
                      {h.effective_to ? 'Retired' : <span className="text-success font-medium">Active</span>}
                    </span>
                  </div>
                  {sensorIdentity(h) && <div className="text-[10px] text-text-light">{sensorIdentity(h)}</div>}
                  <div className="text-[10px] text-text-light">
                    {new Date(h.effective_from).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' })}
                    {h.effective_to && <> → {new Date(h.effective_to).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' })}</>}
                    {h.deployed_by_name && <span className="ml-1">· <span className="font-medium text-text-dark">{h.deployed_by_name}</span></span>}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Link barologger to level logger(s) after creation ───────────────────────
function LinkBarologgerSheet({ barologger, stations, onClose, onLinked }) {
  const unlinked = stations.filter(
    s => s.data_family === 'groundwater' && !s.is_barologger && !s.baro_station_id && s.active
  );
  const [selected, setSelected] = useState(null);
  const [saving,   setSaving]   = useState(false);
  const [error,    setError]    = useState(null);

  async function handleLink() {
    if (!selected) return;
    setSaving(true);
    setError(null);
    try {
      const updated = await updateStation(selected.id, { baro_station_id: barologger.id });
      onLinked(updated);
      onClose();
    } catch (err) {
      setError(err.message);
      setSaving(false);
    }
  }

  return (
    <div className="back-sheet-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="back-sheet">
        <div className="text-[13px] font-bold text-text-dark mb-1">Link barologger</div>
        <div className="text-[11px] text-text-light mb-4">
          Select a level logger station to link <span className="font-medium">{barologger.display_name}</span> to.
        </div>
        {unlinked.length === 0 ? (
          <div className="text-[12px] text-text-light py-4 text-center">All level logger stations already have a barologger linked.</div>
        ) : (
          <div className="space-y-2 mb-4">
            {unlinked.map(s => (
              <button key={s.id}
                onClick={() => setSelected(s)}
                className={`w-full text-left px-3 py-2.5 rounded-xl border text-[12px] transition-colors ${
                  selected?.id === s.id
                    ? 'border-navy bg-navy/5 font-medium text-text-dark'
                    : 'border-border text-text-med'
                }`} style={{ fontSize: 12 }}>
                {s.display_name}
                {s.region && <span className="ml-2 text-[10px] text-text-light">{s.region}</span>}
              </button>
            ))}
          </div>
        )}
        {error && <div className="text-[11px] text-error mb-2">{error}</div>}
        <div className="flex gap-2">
          <button onClick={onClose} disabled={saving}
            className="flex-1 h-10 border-[1.5px] border-border rounded-xl bg-white text-text-med text-[12px] font-medium" style={{ fontSize: 12 }}>
            Skip
          </button>
          {unlinked.length > 0 && (
            <button onClick={handleLink} disabled={!selected || saving}
              style={{ fontSize: 12, opacity: (!selected || saving) ? 0.4 : 1 }}
              className="flex-1 h-10 rounded-xl bg-navy text-white text-[12px] font-medium border-none">
              {saving ? 'Linking…' : 'Link'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

// ── Confirm deactivate sheet ─────────────────────────────────────────────────
function DeactivateSheet({ station, onClose, onDeactivated }) {
  const [saving, setSaving] = useState(false);
  const [error,  setError]  = useState(null);

  async function handleConfirm() {
    setSaving(true);
    setError(null);
    try {
      await deactivateStation(station.id);
      onDeactivated(station.id);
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
        <div className="text-[15px] font-bold text-text-dark mb-1">Deactivate station?</div>
        <div className="text-[13px] text-text-light mb-4 leading-relaxed">
          <strong>{station.display_name}</strong> will be hidden from technicians. Visit history is preserved.
          You can re-activate it by editing the station.
        </div>
        {error && <div className="text-[12px] text-error mb-3">{error}</div>}
        <div className="flex gap-2.5">
          <button onClick={onClose} disabled={saving}
            className="flex-1 h-12 border-[1.5px] border-border rounded-xl bg-white text-text-med text-sm font-medium" style={{ fontSize: 13 }}>
            Cancel
          </button>
          <button onClick={handleConfirm} disabled={saving}
            className="flex-1 h-12 rounded-xl text-white text-sm font-medium border-none"
            style={{ fontSize: 13, background: 'var(--color-error)' }}>
            {saving ? 'Deactivating…' : 'Deactivate'}
          </button>
        </div>
      </div>
    </div>
  );
}

const STREAM_LABEL = {
  raw_rainfall:    { label: 'Rainfall',       icon: '≀'  },
  raw_groundwater: { label: 'Groundwater',    icon: '⊥'  },
  raw_5_min:       { label: 'Met (5-min)',    icon: '△'  },
  raw_hourly:      { label: 'Met (hourly)',   icon: '△'  },
  raw_stom:        { label: 'STOM',           icon: '↯'  },
};

function AssignTechnicianSheet({ station, onClose, onAssigned }) {
  const [users,    setUsers]    = useState([]);
  const [loading,  setLoading]  = useState(true);
  const [selected, setSelected] = useState(station.assigned_technician_id ?? '');
  const [saving,   setSaving]   = useState(false);
  const [error,    setError]    = useState(null);

  useEffect(() => {
    getUsers()
      .then(all => {
        setUsers(all || []);
      })
      .catch(() => {})
      .finally(() => setLoading(false));
  }, [station.assigned_technician_id]);

  const assignable = assignableUsers(users);

  async function handleSave() {
    setSaving(true);
    setError(null);
    try {
      const saved = await updateStation(station.id, {
        assigned_technician_id: selected ? parseInt(selected, 10) : null,
      });
      onAssigned(saved);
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
        <div className="text-[15px] font-bold text-text-dark mb-1">Assign technician</div>
        <div className="text-[12px] text-text-light mb-3">{station.display_name}</div>

        <div className="mb-3">
          {loading
            ? <div className="text-center text-[13px] text-text-light py-4">Loading…</div>
            : <TechnicianPicker people={assignable} selectedId={selected} onSelect={setSelected} large />}
        </div>

        {error && <div className="text-[12px] text-error mb-3">{error}</div>}

        <div className="flex gap-2.5">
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

function CoverageSheet({ station, onClose }) {
  const [coverage, setCoverage] = useState(null);
  const [loading,  setLoading]  = useState(true);
  const [error,    setError]    = useState(null);

  useEffect(() => {
    getStationCoverage(station.id)
      .then(data => setCoverage(data.coverage || []))
      .catch(err => setError(err.message))
      .finally(() => setLoading(false));
  }, [station.id]);

  function fmtDate(iso) {
    if (!iso) return '—';
    return new Date(iso).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric' });
  }

  return (
    <div className="back-sheet-overlay" onClick={e => e.target === e.currentTarget && onClose()}>
      <div className="back-sheet" style={{ maxHeight: '80vh', display: 'flex', flexDirection: 'column' }}>

        <div className="flex justify-center pt-2.5 pb-0 shrink-0">
          <div className="w-9 h-1 rounded-full bg-border" />
        </div>

        <div className="flex items-center justify-between px-5 pt-3 pb-2 shrink-0">
          <div>
            <div className="text-[15px] font-bold text-text-dark">{station.display_name}</div>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-lg flex items-center justify-center text-text-light text-[16px] shrink-0 bg-transparent border-none"
            style={{ fontSize: 16, border: '1px solid var(--color-border)' }}
          >✕</button>
        </div>

        <div className="text-[11px] font-medium text-text-light px-5 pb-2 shrink-0">
          Data Coverage
        </div>

        <div className="flex-1 overflow-y-auto px-4 pb-6">
          {loading && (
            <div className="text-[13px] text-text-light py-6 text-center">Loading…</div>
          )}
          {error && (
            <div className="text-[12px] text-error py-4 text-center">{error}</div>
          )}
          {!loading && !error && coverage?.length === 0 && (
            <div className="text-[13px] text-text-light py-6 text-center">
              No data uploaded yet for this station.
            </div>
          )}
          {!loading && !error && coverage?.length > 0 && (
            <div className="bg-white rounded-xl overflow-hidden" style={{ border: '1.5px solid var(--color-border)' }}>
              {coverage.map((row, i) => {
                const meta = STREAM_LABEL[row.stream_name] || { label: row.stream_name, icon: '▢' };
                return (
                  <div
                    key={row.stream_name}
                    className="px-3.5 py-3"
                    style={{ borderBottom: i < coverage.length - 1 ? '1px solid var(--color-surface-dark)' : 'none' }}
                  >
                    <div className="flex items-center justify-between mb-1">
                      <span className="text-[12px] font-medium text-text-dark">
                        {meta.icon} {meta.label}
                      </span>
                      <span className="text-[11px] text-text-light">
                        {row.file_count} {row.file_count === 1 ? 'file' : 'files'}
                      </span>
                    </div>
                    <div className="text-[11px] text-text-light">
                      {fmtDate(row.coverage_start)} — {fmtDate(row.coverage_end)}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

export default function StationRegistry() {
  const { family } = useStream();
  const [stations,         setStations]         = useState([]);
  const [loading,          setLoading]          = useState(true);
  const [error,            setError]            = useState(null);
  const [showInactive,     setShowInactive]     = useState(false);
  const [editTarget,       setEditTarget]       = useState(undefined);
  const [deactivateTarget, setDeactivateTarget] = useState(null);
  const [coverageTarget,   setCoverageTarget]   = useState(null);
  const [assignTarget,     setAssignTarget]     = useState(null);
  const [linkBarologger,   setLinkBarologger]   = useState(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const s = await getStationsRegistry();
      setStations(s);
    } catch (err) {
      setError(err.message);
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { load(); }, [load]);
  useOnReconnect(load);

  function handleSaved(saved, isNew) {
    setStations(prev => {
      if (isNew) return [saved, ...prev];
      return prev.map(s => s.id === saved.id ? saved : s);
    });
    if (isNew && saved.is_barologger) setLinkBarologger(saved);
  }

  function handleDeactivated(stationId) {
    setStations(prev => prev.map(s =>
      s.id === stationId ? { ...s, active: false } : s
    ));
  }

  function handleAssigned(saved) {
    setStations(prev => prev.map(s => s.id === saved.id ? { ...s, ...saved } : s));
  }

  const inStream  = family ? stations.filter(s => s.data_family === family) : stations;
  const displayed = showInactive ? inStream : inStream.filter(s => s.active);

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <AppBar title="Station Registry" />

      {/* Show inactive toggle */}
      <div className="shrink-0 px-4 py-2 flex items-center justify-between"
        style={{ borderBottom: '1px solid var(--color-border)' }}>
        <span className="text-[12px] text-text-med">
          {inStream.filter(s => !s.active).length} inactive
        </span>
        <label className="flex items-center gap-2 cursor-pointer">
          <span className="text-[12px] text-text-med">Show inactive</span>
          <div
            onClick={() => setShowInactive(v => !v)}
            className="relative w-10 h-5 rounded-full cursor-pointer transition-colors duration-200"
            style={{ background: showInactive ? 'var(--color-navy)' : '#BDBDBD' }}
          >
            <span
              className="absolute top-0.5 left-0.5 w-4 h-4 bg-white rounded-full shadow transition-transform duration-200"
              style={{ transform: showInactive ? 'translateX(20px)' : 'translateX(0)' }}
            />
          </div>
        </label>
      </div>

      <main className="flex-1 overflow-y-auto w-full max-w-[var(--max-width)] mx-auto pb-24">
        {loading && (
          <div className="flex items-center justify-center h-40 text-text-light text-sm">Loading…</div>
        )}

        {!loading && error && (
          <div className="mx-4 mt-4 p-4 bg-warning-light rounded-xl text-[13px] text-warning">{error}</div>
        )}

        {!loading && !error && (
          <div className="flex flex-col gap-2.5 p-3">
            {displayed.map(station => (
              <div
                key={station.id}
                className="bg-white rounded-xl px-3 py-2"
                style={{
                  border: '1px solid var(--color-border)',
                  boxShadow: '0 1px 2px rgba(0,0,0,0.04)',
                  opacity: station.active ? 1 : 0.6,
                }}
              >
                <div className="mb-0.5">
                  <div className="text-[12px] font-bold text-text-dark truncate">
                    {station.display_name}
                    {!station.active && (
                      <span className="ml-1.5 text-[10px] font-normal text-text-light">(inactive)</span>
                    )}
                  </div>
                </div>

                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5 text-[10px] text-text-light min-w-0">
                    {!family && <FamilyBadge family={station.data_family} />}
                    {station.region ?? 'No region'}
                    {' · '}every {station.visit_frequency_days}d
                    {station.last_visited_at && (
                      <> · Last: {formatDate(station.last_visited_at)}</>
                    )}
                    <span className="ml-1 font-medium text-blue">
                      · {station.assigned_technician_name ?? 'Unassigned'}
                    </span>
                  </div>

                  <div className="flex gap-1 shrink-0">
                    {[
                      { label: 'Assign',     onClick: () => setAssignTarget(station) },
                      { label: 'History',    onClick: () => setCoverageTarget(station) },
                      { label: 'Edit',       onClick: () => setEditTarget(station) },
                      ...(station.active ? [{ label: 'Deactivate', onClick: () => setDeactivateTarget(station) }] : []),
                    ].map(btn => (
                      <button key={btn.label} onClick={btn.onClick}
                        className="font-medium"
                        style={{ fontSize: 12, height: 32, padding: '0 12px', borderRadius: 8, lineHeight: 1,
                                 background: 'white', color: '#374151', border: '1px solid var(--color-border)' }}>
                        {btn.label}
                      </button>
                    ))}
                  </div>
                </div>

              {station.data_family === 'groundwater' && !station.is_barologger && !station.baro_station_id && (
                <div className="text-[10px] text-text-light font-medium mt-1.5">
                  No baro station — processing skipped until one is linked
                </div>
              )}
              </div>
            ))}

            {displayed.length === 0 && !loading && (
              <div className="text-center text-text-light text-[13px] mt-10">No stations found.</div>
            )}
          </div>
        )}
      </main>

      {/* A new station starts in the current stream's family */}
      <Fab label="Add station" onPress={() => setEditTarget(family ? { data_family: family } : null)} />

      {editTarget !== undefined && (
        <StationSheet
          station={editTarget}
          onClose={() => setEditTarget(undefined)}
          onSaved={handleSaved}
        />
      )}

      {deactivateTarget && (
        <DeactivateSheet
          station={deactivateTarget}
          onClose={() => setDeactivateTarget(null)}
          onDeactivated={handleDeactivated}
        />
      )}

      {coverageTarget && (
        <CoverageSheet
          station={coverageTarget}
          onClose={() => setCoverageTarget(null)}
        />
      )}

      {assignTarget && (
        <AssignTechnicianSheet
          station={assignTarget}
          onClose={() => setAssignTarget(null)}
          onAssigned={handleAssigned}
        />
      )}

      {linkBarologger && (
        <LinkBarologgerSheet
          barologger={linkBarologger}
          stations={stations}
          onClose={() => setLinkBarologger(null)}
          onLinked={(updated) => {
            setStations(prev => prev.map(s => s.id === updated.id ? { ...s, ...updated } : s));
            setLinkBarologger(null);
          }}
        />
      )}
    </div>
  );
}
