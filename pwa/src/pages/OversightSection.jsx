// Analytics → Oversight (admins): issues across stations, and one station's records over time
// (visits and what was recorded on them, calibration, sensor changes, uploaded files), each downloadable as CSV.
import { useState, useEffect, useMemo } from 'react';
import { getDashboardStations, getOversightStation, getOversightCompare, getOversightContext, downloadStoredFile } from '../services/api.js';
import TrendLine from '../components/TrendLine.jsx';
import { robustRange } from '../utils/robustRange.js';
import { readingLabel } from '../utils/queueLabels.js';
import { parseMaintType, maintFieldLabel, maintValueLabel } from '../utils/sensorMaintenance.js';
import { downloadCsv } from '../utils/csv.js';

const FAMILY_LABEL = { rainfall: 'Rain gauges', met: 'Meteorological', groundwater: 'Groundwater' };
const KIND_LABEL = {
  calibration: 'Calibration', review: 'Calibration', condition: 'Condition',
  serial: 'Logger serial', file: 'File', overdue: 'Visit due',
  rain: 'Gauge vs logger', logger: 'Logger', data: 'Rain data',
  dipper: 'Dipper', drift: 'Logger drift', casing: 'Casing height', baro: 'Barologger',
  calculation: 'Calculation', gap: 'Data gap', stuck: 'Stuck value', outlier: 'Outliers',
};
const EXTRA_LABEL = {
  logger_activities: 'Logger activities', raingauge_activities: 'Raingauge activities', met_activities: 'Purpose of visit',
  raining: 'Was it raining', did_tip: 'Tipped bucket', memory_used_pct: 'Logger memory used',
  no_rainfall_confirmed: 'No rainfall confirmed', casing_ht_verification: 'Casing height check',
  logger_maintenance_checks: 'Logger checks', raingauge_maintenance_checks: 'Raingauge checks',
  raingauge_problem_notes: 'Raingauge problem', serial_mismatch_detected: 'Serial mismatch',
};
const UNIT = { battery_voltage: '%', memory_used_pct: '%', gauge_reading: 'mm', dipper_depth: 'm' };
const CAL_UNIT = { temperature: '°C', humidity: '%', pressure: 'hPa' };
const ACTION_LABEL = { passed: 'Passed', offset_applied: 'Offset applied', raw_kept: 'Raw values kept', replace_sensor: 'Replace sensor' };
const FAMILY_ORDER = ['met', 'rainfall', 'groundwater'];
// Reading charted first for each station type
const DEFAULT_READING = { met: 'battery_voltage_connected', rainfall: 'battery_voltage', groundwater: 'dipper_depth' };
const DEFAULT_COMPARE = { rainfall: 'rain:diff_pct', groundwater: 'gw:offset_change_m' };
const SERIES = { main: '#3B7DD8', context: '#94A3B8' };   // app blue; grey for the secondary line
const CAL_PARAMS = ['temperature', 'humidity', 'pressure'];
const GW_MEASURES = [
  ['gw:offset_change_m', 'Logger drift change since last dipper'],
  ['gw:casing_diff_m', 'Casing height vs record'],
  ['gw:uncompensated_pct', 'Readings without barologger, per month'],
];
const categoryLabel = c => c ? `${c[0].toUpperCase()}${c.slice(1).replace(/_/g, ' / ')}` : 'Sensor';
const readingName = t => EXTRA_LABEL[t] ?? readingLabel(t);
const readingUnit = (t, unit) => UNIT[t] ?? unit ?? '';
const byFamilyOrder = (a, b) => (FAMILY_ORDER.indexOf(a) + 99 * (FAMILY_ORDER.indexOf(a) < 0)) - (FAMILY_ORDER.indexOf(b) + 99 * (FAMILY_ORDER.indexOf(b) < 0));
const tOf = v => new Date(v).getTime();

// Calibration points grouped either per physical sensor, or per position and parameter so the history
// carries on across a sensor swap (each swap marked)
function calibrationGroups(rows, mode) {
  const groups = new Map();
  for (const r of rows) {
    const key = mode === 'sensor'
      ? `${r.station_sensor_id}:${r.parameter}`
      : `${r.sensor_category ?? r.category}|${r.sensor_position_label ?? r.position_label ?? ''}|${r.parameter}`;
    if (!groups.has(key)) {
      const serial = r.sensor_serial_no ?? r.serial_no;
      const position = r.sensor_position_label ?? r.position_label;
      groups.set(key, {
        key, parameter: r.parameter, tolerance: r.tolerance == null ? null : Math.abs(Number(r.tolerance)),
        label: mode === 'sensor'
          ? `${r.sensor_label}${serial ? ` (${serial})` : ''} · ${r.parameter}`
          : `${categoryLabel(r.sensor_category ?? r.category)}${position ? ` (${position})` : ''} · ${r.parameter}`,
        rows: [],
      });
    }
    groups.get(key).rows.push(r);
  }
  for (const g of groups.values()) {
    g.rows.sort((a, b) => tOf(a.performed_at || a.calibration_date || a.at) - tOf(b.performed_at || b.calibration_date || b.at));
    g.markers = [];
    for (let i = 1; i < g.rows.length; i++) {
      if (g.rows[i].station_sensor_id !== g.rows[i - 1].station_sensor_id) {
        const serial = g.rows[i].sensor_serial_no ?? g.rows[i].serial_no;
        g.markers.push({ t: tOf(g.rows[i].performed_at || g.rows[i].calibration_date || g.rows[i].at), label: `Sensor changed${serial ? `: ${serial}` : ''}` });
      }
    }
  }
  return [...groups.values()].sort((a, b) => CAL_PARAMS.indexOf(a.parameter) - CAL_PARAMS.indexOf(b.parameter) || a.label.localeCompare(b.label));
}

const fmtDate = v => v ? new Date(v).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
const fmtDateTime = v => v ? new Date(v).toLocaleString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
const isoDay = v => v ? new Date(v).toISOString().slice(0, 10) : '';
const signed = v => v == null || v === '' ? '' : `${Number(v) >= 0 ? '+' : ''}${Number(Number(v).toFixed(3))}`;

function Card({ title, action, children }) {
  return (
    <section className="bg-white rounded-2xl px-4 py-3" style={{ border: '1px solid #E5E7EB' }}>
      <div className="flex items-center justify-between gap-2 mb-2">
        <div className="text-[11px] font-medium text-text-light">{title}</div>
        {action}
      </div>
      {children}
    </section>
  );
}

function Empty({ children = 'Nothing recorded in this period.' }) {
  return <div className="text-[12px] text-text-light py-1">{children}</div>;
}

function Table({ head, rows }) {
  if (!rows.length) return <Empty />;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[12px]">
        <thead>
          <tr className="text-left text-text-light">
            {head.map((h, i) => <th key={i} className="font-medium py-1 pr-3 whitespace-nowrap align-bottom">{h}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-[#F0F0F0] text-text-dark align-top">
              {r.map((c, j) => <td key={j} className="py-1.5 pr-3 tabular-nums">{c === '' || c == null ? '—' : c}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function CsvButton({ onClick, disabled }) {
  return (
    <button onClick={onClick} disabled={disabled}
      className="text-[11px] font-medium bg-transparent border-none p-0 text-navy cursor-pointer disabled:text-text-light disabled:cursor-default">
      Download CSV
    </button>
  );
}

const csvName = (station, table, days) => {
  const to = new Date();
  const from = new Date(to.getTime() - days * 86400000);
  return `${station.display_name}_${table}_${isoDay(from)}_${isoDay(to)}.csv`;
};

// ── Issues ────────────────────────────────────────────────────────────────────

function Issues({ issues, onOpenIssue, title = 'Issues' }) {
  const [kind, setKind] = useState('all');
  const kinds = [...new Set(issues.map(i => KIND_LABEL[i.kind]))];
  const shown = kind === 'all' ? issues : issues.filter(i => KIND_LABEL[i.kind] === kind);
  const head = ['Date', 'Station', 'Issue', 'Detail', 'Technician'];
  const csvRows = shown.map(i => [fmtDate(i.at), i.station_name, i.issue, i.detail, i.technician_name ?? '']);

  return (
    <Card title={`${title} (${shown.length})`}
      action={<CsvButton disabled={!shown.length} onClick={() => downloadCsv(`issues_${isoDay(new Date())}.csv`, head, csvRows)} />}>
      {kinds.length > 1 && (
        <div className="flex gap-1.5 flex-wrap mb-2">
          {['all', ...kinds].map(k => (
            <button key={k} onClick={() => setKind(k)} data-active={kind === k ? 'true' : undefined}
              className="px-2.5 h-7 rounded-full text-[11px] font-medium border border-[#D1D5DB] text-text-light data-[active=true]:text-navy data-[active=true]:border-navy data-[active=true]:bg-[#EEF2F7]">
              {k === 'all' ? 'All' : k}
            </button>
          ))}
        </div>
      )}
      {shown.length === 0 ? <Empty>No issues in this period.</Empty> : (
        <div className="flex flex-col">
          {shown.map(i => (
            <div key={i.key} className="py-2 border-t border-[#F0F0F0] first:border-t-0 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-text-dark">{i.issue}</div>
                <div className="text-[11px] text-text-light">
                  {i.station_name}{i.at && <> · {fmtDate(i.at)}</>}{i.technician_name && <> · {i.technician_name}</>}
                </div>
                {i.detail && <div className="text-[11px] text-text-light break-words">{i.detail}</div>}
              </div>
              <div className="flex flex-col items-end gap-1 shrink-0">
                <span className="text-[10px] px-2 py-0.5 rounded-full whitespace-nowrap" style={{ border: '1px solid #D1D5DB', color: 'var(--color-text-med)' }}>
                  {KIND_LABEL[i.kind]}
                </span>
                <button onClick={() => onOpenIssue(i)} className="text-[11px] font-medium bg-transparent border-none p-0 text-navy cursor-pointer whitespace-nowrap">Look into →</button>
              </div>
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// ── Calibration trend (error found and offset over time, with the tolerance band) ─

function CalibrationTrend({ rows }) {
  const [mode, setMode] = useState('position');
  const [pick, setPick] = useState(null);
  const groups = useMemo(() => calibrationGroups(rows, mode), [rows, mode]);
  const g = groups.find(x => x.key === pick) ?? groups[0];
  if (!g) return null;
  const unit = CAL_UNIT[g.parameter] ?? '';
  const t = r => tOf(r.performed_at || r.calibration_date);
  const note = r => [r.sensor_serial_no && `S/N ${r.sensor_serial_no}`, r.technician_name].filter(Boolean).join(' · ');
  const series = [
    { key: 'err', label: 'Error found', color: SERIES.main,
      points: g.rows.filter(r => r.as_found_error != null).map(r => ({ t: t(r), v: Number(r.as_found_error), alert: r.within_tolerance === false, note: note(r) })) },
    { key: 'off', label: 'Offset applied', color: SERIES.context, hollow: true,
      points: g.rows.filter(r => r.offset_applied != null).map(r => ({ t: t(r), v: Number(r.offset_applied), note: note(r) })) },
  ].filter(x => x.points.length);

  return (
    <div className="mb-3">
      <div className="flex gap-2 flex-wrap items-center mb-2">
        <select value={g.key} onChange={e => setPick(e.target.value)}
          className="h-8 px-2 rounded-lg text-[12px] border border-[#D1D5DB] bg-white text-text-dark max-w-full">
          {groups.map(x => <option key={x.key} value={x.key}>{x.label}</option>)}
        </select>
        <div className="flex gap-1">
          {[['position', 'Across swaps'], ['sensor', 'Per sensor']].map(([id, label]) => (
            <button key={id} onClick={() => { setMode(id); setPick(null); }} data-active={mode === id ? 'true' : undefined}
              className="px-2.5 h-7 rounded-full text-[11px] font-medium border border-[#D1D5DB] text-text-light data-[active=true]:text-navy data-[active=true]:border-navy data-[active=true]:bg-[#EEF2F7]">
              {label}
            </button>
          ))}
        </div>
      </div>
      {series.length === 0
        ? <Empty>No error or offset recorded for this sensor.</Empty>
        : <TrendLine series={series} unit={unit} band={g.tolerance} zero markers={mode === 'position' ? g.markers : []} />}
    </div>
  );
}

// ── Readings over time (any numeric value recorded on visits) ────────────────

function ReadingsTrend({ family, visits, readings, stationName, days, limits }) {
  const numeric = useMemo(() => {
    const m = new Map();
    for (const r of readings) {
      if (r.value_numeric == null || parseMaintType(r.reading_type)) continue;
      if (!m.has(r.reading_type)) m.set(r.reading_type, { type: r.reading_type, unit: r.unit, rows: [] });
      m.get(r.reading_type).rows.push(r);
    }
    return [...m.values()].sort((a, b) => readingName(a.type).localeCompare(readingName(b.type)));
  }, [readings]);
  const [pick, setPick] = useState(null);
  const [table, setTable] = useState(false);
  if (numeric.length === 0) return null;
  const cur = numeric.find(x => x.type === pick) ?? numeric.find(x => x.type === DEFAULT_READING[family]) ?? numeric[0];
  const visitAt = new Map(visits.map(v => [v.id, v]));
  const pts = cur.rows.map(r => ({ v: Number(r.value_numeric), visit: visitAt.get(r.visit_id) }))
    .filter(p => p.visit).map(p => ({ t: tOf(p.visit.visited_at), v: p.v, note: p.visit.technician_name ?? '' }));
  const unit = readingUnit(cur.type, cur.unit);
  const head = ['Date', `${readingName(cur.type)}${unit ? ` (${unit})` : ''}`, 'Technician'];
  const rowsOut = [...pts].sort((a, b) => b.t - a.t).map(p => [fmtDate(p.t), p.v, p.note]);

  return (
    <Card title="Readings over time"
      action={<div className="flex gap-3">
        <button onClick={() => setTable(x => !x)} className="text-[11px] font-medium bg-transparent border-none p-0 text-navy cursor-pointer">{table ? 'Chart' : 'Table'}</button>
        <CsvButton disabled={!rowsOut.length} onClick={() => downloadCsv(csvName({ display_name: stationName }, cur.type, days), head, rowsOut)} />
      </div>}>
      <select value={cur.type} onChange={e => setPick(e.target.value)}
        className="mb-2 h-8 px-2 rounded-lg text-[12px] border border-[#D1D5DB] bg-white text-text-dark max-w-full self-start">
        {numeric.map(x => <option key={x.type} value={x.type}>{readingName(x.type)} ({x.rows.length})</option>)}
      </select>
      {table
        ? <Table head={head} rows={rowsOut} />
        : <TrendLine series={[{ key: 'v', label: readingName(cur.type), color: SERIES.main, points: pts }]} unit={unit}
            refLine={cur.type === 'memory_used_pct' ? { v: MEMORY_LIMIT(limits), label: 'Limit' } : null} />}
    </Card>
  );
}

// ── Rainfall: gauge vs logger, data quality, gauge calibration ───────────────

const GAUGE_RESULT = {
  within: 'Within limit', outside: 'Outside limit', too_little: 'Under 5 mm, not compared',
  no_logger_data: 'No logger data for this period', no_start: 'No start time', no_gauge: 'No gauge reading',
};
const QUALITY = [
  ['valid_tips', 'Valid tips'], ['anomalies', 'Heavy-rain totals (>10 mm / 5 min)'], ['double_tips', 'Double tips'],
  ['interference', 'Tips during visits'], ['pseudo_events', 'Pseudo events'], ['manual_tips', 'Manual tips'], ['non_rainfall', 'Non-rainfall water'],
];
const mm = v => v == null ? '' : Number(Number(v).toFixed(2));
const MEMORY_LIMIT = limits => limits?.MEMORY_LIMIT_PCT ?? 80;

function ToggleChips({ value, options, onChange }) {
  return (
    <div className="flex gap-1">
      {options.map(([id, label]) => (
        <button key={id} onClick={() => onChange(id)} data-active={value === id ? 'true' : undefined}
          className="px-2.5 h-7 rounded-full text-[11px] font-medium border border-[#D1D5DB] text-text-light data-[active=true]:text-navy data-[active=true]:border-navy data-[active=true]:bg-[#EEF2F7]">
          {label}
        </button>
      ))}
    </div>
  );
}

function TableChartButton({ table, onClick }) {
  return <button onClick={onClick} className="text-[11px] font-medium bg-transparent border-none p-0 text-navy cursor-pointer">{table ? 'Chart' : 'Table'}</button>;
}

function GaugeVsLogger({ rain, limits, station, days }) {
  const [mode, setMode] = useState('diff');
  const [table, setTable] = useState(false);
  const tol = limits?.GAUGE_TOLERANCE_PCT ?? 10, minMm = limits?.GAUGE_MIN_MM ?? 5;
  const withGauge = rain.filter(r => r.gauge_mm != null);
  if (withGauge.length === 0) return null;
  const compared = withGauge.filter(r => r.gauge_check === 'within' || r.gauge_check === 'outside');
  const outside = compared.filter(r => r.gauge_check === 'outside').length;
  const note = r => [GAUGE_RESULT[r.gauge_check], r.manual_tipped && 'bucket tipped by hand', r.technician_name].filter(Boolean).join(' · ');
  const head = ['Visit', 'Gauge since', 'Gauge (mm)', 'Logger (mm)', 'Difference (mm)', 'Difference (%)', 'Result', 'Bucket tipped by hand', 'Technician'];
  const rowsOut = withGauge.map(r => [fmtDateTime(r.visited_at), fmtDateTime(r.gauge_from), mm(r.gauge_mm), mm(r.logger_mm), signed(r.diff_mm),
    r.diff_pct == null ? '' : `${r.diff_pct > 0 ? '+' : ''}${r.diff_pct}`, GAUGE_RESULT[r.gauge_check], r.manual_tipped ? 'Yes' : 'No', r.technician_name ?? '']);
  const pointsDiff = compared.filter(r => r.diff_pct != null).map(r => ({ t: tOf(r.visited_at), v: r.diff_pct, alert: r.gauge_check === 'outside', note: note(r) }));
  const totals = withGauge.filter(r => r.logger_mm != null);
  const series = mode === 'diff'
    ? [{ key: 'd', label: 'Logger vs gauge', color: SERIES.main, points: pointsDiff }]
    : [{ key: 'l', label: 'Logger', color: SERIES.main, points: totals.map(r => ({ t: tOf(r.visited_at), v: r.logger_mm, alert: r.gauge_check === 'outside', note: note(r) })) },
       { key: 'g', label: 'Gauge', color: SERIES.context, hollow: true, points: totals.map(r => ({ t: tOf(r.visited_at), v: r.gauge_mm, note: note(r) })) }];

  return (
    <Card title="Gauge vs logger"
      action={<div className="flex gap-3"><TableChartButton table={table} onClick={() => setTable(x => !x)} />
        <CsvButton disabled={!rowsOut.length} onClick={() => downloadCsv(csvName(station, 'gauge_vs_logger', days), head, rowsOut)} /></div>}>
      <div className="text-[11px] text-text-light mb-2">
        Manual gauge against the logger's valid rain since the gauge was last checked. Limit ±{tol}% when the gauge holds {minMm} mm or more.
        {compared.length > 0 && <> <span className="font-semibold text-text-dark">{compared.length - outside} of {compared.length}</span> compared visits within the limit{outside > 0 && <>, <span className="font-semibold" style={{ color: 'var(--color-error)' }}>{outside} outside</span></>}.</>}
      </div>
      {!table && <div className="mb-2"><ToggleChips value={mode} onChange={setMode} options={[['diff', 'Difference %'], ['totals', 'Totals mm']]} /></div>}
      {table ? <Table head={head} rows={rowsOut} />
        : series[0].points.length === 0 ? <Empty>No visits could be compared: {[...new Set(withGauge.map(r => GAUGE_RESULT[r.gauge_check].toLowerCase()))].join('; ')}.</Empty>
        : <TrendLine series={series} unit={mode === 'diff' ? '%' : 'mm'} band={mode === 'diff' ? tol : null} zero={mode === 'diff'} />}
    </Card>
  );
}

function RainQuality({ rain, station, days }) {
  const [pick, setPick] = useState('valid_tips');
  const [table, setTable] = useState(false);
  const rows = rain.filter(r => r.prev_visit && r.tips != null);
  if (rows.length === 0) return null;
  const [key, label] = QUALITY.find(([k]) => k === pick);
  const head = ['Visit', 'Since previous visit', ...QUALITY.map(([, l]) => l), 'All tips'];
  const rowsOut = rows.map(r => [fmtDate(r.visited_at), fmtDate(r.prev_visit), ...QUALITY.map(([k]) => r[k]), r.tips]);
  return (
    <Card title="Rain data quality, between visits"
      action={<div className="flex gap-3"><TableChartButton table={table} onClick={() => setTable(x => !x)} />
        <CsvButton onClick={() => downloadCsv(csvName(station, 'rain_quality', days), head, rowsOut)} /></div>}>
      {!table && (
        <select value={pick} onChange={e => setPick(e.target.value)}
          className="mb-2 h-8 px-2 rounded-lg text-[12px] border border-[#D1D5DB] bg-white text-text-dark max-w-full self-start">
          {QUALITY.map(([k, l]) => <option key={k} value={k}>{l}</option>)}
        </select>
      )}
      {table ? <Table head={head} rows={rowsOut} />
        : <TrendLine series={[{ key, label, color: SERIES.main, points: rows.map(r => ({ t: tOf(r.visited_at), v: r[key], alert: key === 'anomalies' && r[key] > 0, note: `since ${fmtDate(r.prev_visit)}` })) }]} />}
    </Card>
  );
}

function GaugeCalibration({ rain, gauges, limits, station, days }) {
  const tests = rain.filter(r => r.tip_test_pct != null);
  if (tests.length === 0 && gauges.length === 0) return null;
  const tol = limits?.TIP_TEST_TOLERANCE_PCT ?? 3;
  const head = ['Visit', 'Expected tips', 'Actual tips', 'Off by (%)', 'Result', 'Technician'];
  const rowsOut = tests.map(r => [fmtDate(r.visited_at), r.cal_expected, r.cal_actual, `${r.tip_test_pct > 100 ? '+' : ''}${Number((r.tip_test_pct - 100).toFixed(1))}`, r.tip_test_pass ? 'Pass' : 'Fail', r.technician_name ?? '']);
  return (
    <Card title="Gauge calibration"
      action={<CsvButton disabled={!rowsOut.length} onClick={() => downloadCsv(csvName(station, 'gauge_calibration', days), head, rowsOut)} />}>
      {tests.length > 0 ? (
        <>
          <div className="text-[11px] text-text-light mb-2">Known volume poured through the gauge. Pass when actual tips are within ±{tol}% of expected.</div>
          {tests.length > 1 && <TrendLine series={[{ key: 'acc', label: 'Accuracy', color: SERIES.main, points: tests.map(r => ({ t: tOf(r.visited_at), v: r.tip_test_pct - 100, alert: !r.tip_test_pass, note: `${r.cal_actual} of ${r.cal_expected} tips` })) }]} unit="% off" band={tol} zero />}
          <Table head={head} rows={rowsOut} />
        </>
      ) : <Empty>No calibration checks recorded in this period.</Empty>}
      {gauges.length > 0 && (
        <div className="mt-3">
          <div className="text-[11px] font-medium text-text-light mb-1">Calibration factor on record</div>
          <Table head={['From', 'Gauge', 'mm per tip', 'Recorded by', 'Notes']}
            rows={gauges.map(g => [fmtDate(g.effective_from), g.serial_no || g.asset_no || '', g.mm_per_tip == null ? '' : Number(g.mm_per_tip), g.recorded_by_name ?? '', g.notes ?? ''])} />
        </div>
      )}
    </Card>
  );
}

// ── Groundwater checks (logbook) ──────────────────────────────────────────────

const DIPPER_RESULT = {
  within: 'Within limit', outside: 'Outside limit', first: 'First dipper reading', no_logger_data: 'No logger data at the dipper time',
  no_elevation: 'No elevation on record', no_dipper: 'No dipper reading',
};
const metres = v => v == null ? '' : Number(Number(v).toFixed(3));

function DipperVsLogger({ gw, daily, limits, station, days }) {
  const [mode, setMode] = useState('change');
  const [table, setTable] = useState(false);
  const lim = limits?.DRIFT_CHANGE_M ?? 0.05;
  const rows = gw?.visits ?? [];
  if (rows.length === 0) return null;
  const compared = rows.filter(r => r.dipper_check === 'within' || r.dipper_check === 'outside');
  const outside = compared.filter(r => r.dipper_check === 'outside').length;
  const missing = rows.filter(r => r.dipper_check === 'no_dipper').length;
  const note = r => [DIPPER_RESULT[r.dipper_check], r.technician_name].filter(Boolean).join(' · ');
  const head = ['Visit', 'Dipper time', 'Dipper (m)', 'Casing (m)', 'Level from dipper (m asl)', 'Logger level (m)', 'Drift (m)', 'Change since last (m)', 'Result', 'Technician'];
  const rowsOut = rows.map(r => [fmtDateTime(r.visited_at), fmtDateTime(r.dipper_at), metres(r.dipper_m), metres(r.casing_m ?? r.casing_on_record),
    metres(r.manual_level_m), metres(r.logger_m), metres(r.offset_m), signed(r.offset_change_m),
    r.dipper_check === 'no_dipper' && r.dipper_reason ? `No dipper reading: ${r.dipper_reason}` : DIPPER_RESULT[r.dipper_check], r.technician_name ?? '']);
  const levels = (daily ?? []).filter(d => d.level_m_asl != null);
  const series = mode === 'change'
    ? [{ key: 'c', label: 'Drift change', color: SERIES.main, points: compared.map(r => ({ t: tOf(r.visited_at), v: r.offset_change_m, alert: r.dipper_check === 'outside', note: note(r) })) }]
    : [{ key: 'l', label: 'Logger (daily)', color: SERIES.main, dots: false, gapMs: 2 * 86400000, points: levels.map(d => ({ t: tOf(d.day), v: d.level_m_asl })) },
       { key: 'd', label: 'Dipper', color: SERIES.context, hollow: true, points: rows.filter(r => r.manual_level_m != null).map(r => ({ t: tOf(r.dipper_at ?? r.visited_at), v: r.manual_level_m, note: note(r) })) }];
  const empty = mode === 'change'
    ? `No dipper readings could be compared: ${[...new Set(rows.map(r => DIPPER_RESULT[r.dipper_check].toLowerCase()))].join('; ')}.`
    : 'No logger levels corrected to sea level in this period.';

  return (
    <Card title="Dipper vs logger"
      action={<div className="flex gap-3"><TableChartButton table={table} onClick={() => setTable(x => !x)} />
        <CsvButton disabled={!rowsOut.length} onClick={() => downloadCsv(csvName(station, 'dipper_vs_logger', days), head, rowsOut)} /></div>}>
      <div className="text-[11px] text-text-light mb-2">
        Water level from the dipper against the logger at the dipper time. Flagged when the logger's drift changes by more than {lim * 100} cm between dipper readings.
        {compared.length > 0 && <> <span className="font-semibold text-text-dark">{compared.length - outside} of {compared.length}</span> compared within the limit{outside > 0 && <>, <span className="font-semibold" style={{ color: 'var(--color-error)' }}>{outside} outside</span></>}.</>}
        {missing > 0 && <> <span className="font-semibold text-text-dark">{missing}</span> visit{missing === 1 ? '' : 's'} with no dipper reading.</>}
      </div>
      {!table && <div className="mb-2"><ToggleChips value={mode} onChange={setMode} options={[['change', 'Drift change'], ['level', 'Water level']]} /></div>}
      {table ? <Table head={head} rows={rowsOut} />
        : series.every(x => x.points.length === 0) || (mode === 'change' && series[0].points.length === 0) || (mode === 'level' && levels.length === 0) ? <Empty>{empty}</Empty>
        : <TrendLine series={series} unit={mode === 'change' ? 'm' : 'm asl'} band={mode === 'change' ? lim : null} zero={mode === 'change'} />}
    </Card>
  );
}

function BaroCoverage({ gw, limits }) {
  const [table, setTable] = useState(false);
  const b = gw?.boreholes?.[0];
  if (!b) return null;
  const lim = limits?.UNCOMPENSATED_PCT ?? 10;
  const head = ['Month', 'Logger readings', 'Without barologger', '%'];
  const rowsOut = b.monthly.map(m => [new Date(m.month).toLocaleDateString('en-ZA', { month: 'short', year: 'numeric' }), m.levels, m.uncompensated, m.uncompensated_pct]);
  return (
    <Card title="Barologger coverage" action={b.monthly.length > 0 && <TableChartButton table={table} onClick={() => setTable(x => !x)} />}>
      <div className="text-[11px] text-text-light mb-2">
        Barologger: <span className="font-semibold text-text-dark">{b.baro_name ?? 'none assigned'}</span>.
        {b.levels > 0 ? <>
          {' '}<span className="font-semibold" style={b.baro_low ? { color: 'var(--color-error)' } : { color: 'var(--color-text-dark)' }}>{b.uncompensated_pct}%</span> of {b.levels.toLocaleString()} logger readings without compensation (limit {lim}%).
          {' '}Outliers removed: {b.outliers}. Corrected to sea level: {b.corrected_pct}%{b.not_corrected_reason && ` (${b.not_corrected_reason.toLowerCase()})`}.
        </> : ' No logger data in this period.'}
      </div>
      {b.monthly.length > 0 && (table ? <Table head={head} rows={rowsOut} />
        : <TrendLine series={[{ key: 'u', label: 'Without barologger', color: SERIES.main, points: b.monthly.map(m => ({ t: tOf(m.month), v: m.uncompensated_pct, alert: m.uncompensated_pct > lim, note: `${m.uncompensated} of ${m.levels} readings` })) }]}
            unit="%" refLine={{ v: lim, label: 'Limit' }} />)}
    </Card>
  );
}

function CasingCheck({ gw, limits, station, days }) {
  const lim = limits?.CASING_DIFF_M ?? 0.02;
  const rows = (gw?.visits ?? []).filter(r => r.casing_m != null);
  if (rows.length === 0) return null;
  const onRecord = gw.boreholes?.[0]?.casing_ht_m;
  const outside = rows.filter(r => r.casing_outside).length;
  const head = ['Visit', 'Measured (m)', 'On record (m)', 'Difference (m)', 'Result', 'Technician'];
  const rowsOut = rows.map(r => [fmtDateTime(r.visited_at), metres(r.casing_m), metres(r.casing_on_record), signed(r.casing_diff_m),
    r.casing_diff_m == null ? 'No height on record' : r.casing_outside ? 'Outside limit' : 'Within limit', r.technician_name ?? '']);
  const points = rows.filter(r => r.casing_diff_m != null).map(r => ({ t: tOf(r.visited_at), v: r.casing_diff_m, alert: r.casing_outside }));
  return (
    <Card title="Casing height" action={<CsvButton onClick={() => downloadCsv(csvName(station, 'casing_height', days), head, rowsOut)} />}>
      <div className="text-[11px] text-text-light mb-2">
        On record: <span className="font-semibold text-text-dark">{onRecord == null ? 'not set' : `${onRecord} m`}</span>. Limit ±{lim * 100} cm.
        {' '}<span className="font-semibold text-text-dark">{rows.length - outside} of {rows.length}</span> checks within the limit{outside > 0 && <>, <span className="font-semibold" style={{ color: 'var(--color-error)' }}>{outside} outside</span></>}.
      </div>
      {points.length > 1 && <TrendLine series={[{ key: 'c', label: 'Measured minus record', color: SERIES.main, points }]} unit="m" band={lim} zero />}
      <Table head={head} rows={rowsOut} />
    </Card>
  );
}

// ── Compare stations (one small chart per station, shared scales) ────────────

function Compare({ days, onOpenStation }) {
  const [family, setFamily] = useState('met');
  const [state, setState] = useState({ key: null, data: null, error: null });
  const [measure, setMeasure] = useState(null);
  const [table, setTable] = useState(false);
  const key = `${family}:${days}`;

  useEffect(() => {
    let alive = true;
    getOversightCompare(family, days)
      .then(d => alive && setState({ key, data: d, error: null, at: Date.now() }))
      .catch(err => alive && setState({ key, data: null, error: err.offline ? 'No network connection.' : err.message }));
    return () => { alive = false; };
  }, [family, days, key]);

  const data = state.key === key ? state.data : null;
  const measures = useMemo(() => {
    if (!data) return [];
    const out = [];
    const params = [...new Set(data.calibration.map(c => c.parameter))].sort((a, b) => CAL_PARAMS.indexOf(a) - CAL_PARAMS.indexOf(b));
    for (const p of params) {
      out.push({ id: `cal:${p}:err`, label: `Calibration: ${p} error found`, group: 'Calibration' });
      out.push({ id: `cal:${p}:off`, label: `Calibration: ${p} offset applied`, group: 'Calibration' });
    }
    if (data.rain?.length) {
      out.push({ id: 'rain:diff_pct', label: 'Gauge vs logger difference', group: 'Rainfall checks' });
      for (const [k, l] of QUALITY) out.push({ id: `rain:${k}`, label: `${l}, between visits`, group: 'Rainfall checks' });
    }
    if (data.gw) {
      for (const [id, label] of GW_MEASURES) out.push({ id, label, group: 'Groundwater checks' });
    }
    const types = [...new Set(data.readings.map(r => r.reading_type))].sort((a, b) => readingName(a).localeCompare(readingName(b)));
    for (const t of types) out.push({ id: `read:${t}`, label: readingName(t), group: 'Visit readings' });
    return out;
  }, [data]);

  const controls = (
    <div className="flex gap-2 flex-wrap">
      <select value={family} onChange={e => { setFamily(e.target.value); setMeasure(null); }}
        className="h-9 px-2 rounded-lg text-[13px] border border-[#D1D5DB] bg-white text-text-dark">
        {FAMILY_ORDER.map(f => <option key={f} value={f}>{FAMILY_LABEL[f]}</option>)}
      </select>
      {measures.length > 0 && (
        <select value={measures.find(m => m.id === measure)?.id ?? (measures.find(m => m.id === DEFAULT_COMPARE[family]) ?? measures.find(m => m.id === `read:${DEFAULT_READING[family]}`) ?? measures[0]).id}
          onChange={e => setMeasure(e.target.value)}
          className="h-9 px-2 rounded-lg text-[13px] border border-[#D1D5DB] bg-white text-text-dark flex-1 min-w-[200px]">
          {['Rainfall checks', 'Groundwater checks', 'Calibration', 'Visit readings'].map(gr => {
            const list = measures.filter(m => m.group === gr);
            return list.length ? <optgroup key={gr} label={gr}>{list.map(m => <option key={m.id} value={m.id}>{m.label}</option>)}</optgroup> : null;
          })}
        </select>
      )}
    </div>
  );

  if (state.error) return <>{controls}<div className="p-3 bg-warning-light rounded-xl text-[13px] text-warning">{state.error}</div></>;
  if (!data) return <>{controls}<Empty>Loading…</Empty></>;
  if (measures.length === 0) return <>{controls}<Empty>No calibration or numeric readings for this station type in this period.</Empty></>;

  const m = measures.find(x => x.id === measure) ?? measures.find(x => x.id === DEFAULT_COMPARE[family]) ?? measures.find(x => x.id === `read:${DEFAULT_READING[family]}`) ?? measures[0];
  const [kind, a, b] = m.id.split(':');
  let unit = '', band = null;
  const perStation = new Map(data.stations.map(st => [st.id, { station: st, points: [], markers: [] }]));
  if (kind === 'cal') {
    unit = CAL_UNIT[a] ?? '';
    const rows = data.calibration.filter(c => c.parameter === a && (b === 'err' ? c.as_found_error != null : c.offset_applied != null));
    const tols = [...new Set(rows.map(c => c.tolerance).filter(v => v != null).map(Number))];
    if (b === 'err' && tols.length === 1) band = Math.abs(tols[0]);
    for (const st of perStation.values()) {
      const mine = rows.filter(c => c.station_id === st.station.id);
      st.points = mine.map(c => ({ t: tOf(c.at), v: Number(b === 'err' ? c.as_found_error : c.offset_applied), alert: b === 'err' && c.within_tolerance === false, note: c.serial_no ? `S/N ${c.serial_no}` : '' }));
      st.markers = calibrationGroups(mine, 'position').flatMap(g => g.markers);
    }
  } else if (kind === 'rain') {
    const isDiff = a === 'diff_pct';
    unit = isDiff ? '%' : '';
    if (isDiff) band = data.limits?.GAUGE_TOLERANCE_PCT ?? 10;
    const rows = data.rain.filter(r => isDiff ? (r.gauge_check === 'within' || r.gauge_check === 'outside') && r.diff_pct != null : r.prev_visit && r.tips != null);
    for (const st of perStation.values()) {
      st.points = rows.filter(r => r.station_id === st.station.id).map(r => ({ t: tOf(r.visited_at), v: Number(r[a]), alert: isDiff ? r.gauge_check === 'outside' : a === 'anomalies' && r[a] > 0 }));
    }
  } else if (kind === 'gw') {
    unit = a === 'uncompensated_pct' ? '%' : 'm';
    if (a === 'offset_change_m') band = data.limits?.DRIFT_CHANGE_M ?? 0.05;
    if (a === 'casing_diff_m') band = data.limits?.CASING_DIFF_M ?? 0.02;
    for (const st of perStation.values()) {
      st.points = a === 'uncompensated_pct'
        ? (data.gw.boreholes.find(bh => bh.station_id === st.station.id)?.monthly ?? []).map(r => ({ t: Math.max(tOf(r.month), state.at - days * 86400000), v: r.uncompensated_pct, alert: r.uncompensated_pct > (data.limits?.UNCOMPENSATED_PCT ?? 10), note: `${r.uncompensated} of ${r.levels} readings` }))
        : data.gw.visits.filter(r => r.station_id === st.station.id && r[a] != null)
          .map(r => ({ t: tOf(r.visited_at), v: r[a], alert: a === 'offset_change_m' ? r.dipper_check === 'outside' : r.casing_outside }));
    }
  } else {
    const rows = data.readings.filter(r => r.reading_type === a);
    unit = readingUnit(a, null);
    for (const st of perStation.values()) {
      st.points = rows.filter(r => r.station_id === st.station.id).map(r => ({ t: tOf(r.at), v: Number(r.value) }));
    }
  }
  const withData = [...perStation.values()].filter(x => x.points.length);
  // borehole checks don't apply to barologgers
  const without = [...perStation.values()].filter(x => !x.points.length && (kind !== 'gw' || data.gw.boreholes.some(bh => bh.station_id === x.station.id)));
  const allV = withData.flatMap(x => x.points.map(p => p.v));
  // calculated checks: the far-off value is the finding, so show the full range
  let [lo, hi] = kind === 'gw' && allV.length ? [Math.min(...allV), Math.max(...allV)] : robustRange(allV);
  const refV = kind === 'read' && a === 'memory_used_pct' ? (data.limits?.MEMORY_LIMIT_PCT ?? 80)
    : kind === 'gw' && a === 'uncompensated_pct' ? (data.limits?.UNCOMPENSATED_PCT ?? 10) : null;
  const zeroLine = kind === 'cal' || kind === 'rain' || (kind === 'gw' && a !== 'uncompensated_pct');
  const extra = [...(kind === 'cal' || (kind === 'rain' && a === 'diff_pct') || kind === 'gw' ? [0] : []), ...(band != null ? [band, -band] : []), ...(refV != null ? [refV] : [])];
  lo = Math.min(lo, ...extra); hi = Math.max(hi, ...extra);
  if (hi - lo < 1e-9) { hi += Math.abs(hi) * 0.1 || 1; lo -= Math.abs(lo) * 0.1 || 1; }
  const pad = (hi - lo) * 0.12;
  const now = state.at;   // when the data was loaded
  const domain = { x: [now - days * 86400000, now], y: [lo - pad, hi + pad] };
  const head = ['Station', 'Date', `${m.label}${unit ? ` (${unit})` : ''}`];
  const rowsOut = withData.flatMap(x => [...x.points].sort((p, q) => q.t - p.t).map(p => [x.station.display_name, fmtDate(p.t), p.v]));

  return (
    <>
      {controls}
      <Card title={`${m.label}${unit ? ` (${unit})` : ''}`}
        action={<div className="flex gap-3">
          <button onClick={() => setTable(x => !x)} className="text-[11px] font-medium bg-transparent border-none p-0 text-navy cursor-pointer">{table ? 'Charts' : 'Table'}</button>
          <CsvButton disabled={!rowsOut.length} onClick={() => downloadCsv(`${FAMILY_LABEL[family]}_${m.label}_${isoDay(domain.x[0])}_${isoDay(domain.x[1])}.csv`, head, rowsOut)} />
        </div>}>
        <div className="text-[11px] text-text-light mb-2">
          Same scale on every chart{band != null && `; shaded band is the ±${band}${unit ? ` ${unit}` : ''} limit`}{kind === 'cal' && '; red points were out of tolerance; dashed lines mark a sensor change'}{((kind === 'rain' && a === 'diff_pct') || kind === 'gw') && '; red points were outside the limit'}{refV != null && `; dashed line is the ${refV}% limit`}.
        </div>
        {table ? <Table head={head} rows={rowsOut} /> : withData.length === 0 ? <Empty>No values in this period.</Empty> : (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">
            {withData.map(x => {
              const last = [...x.points].sort((p, q) => q.t - p.t)[0];
              return (
                <div key={x.station.id} className="rounded-xl px-3 py-2" style={{ border: '1px solid #EEF0F3' }}>
                  <div className="flex items-baseline justify-between gap-2">
                    <button onClick={() => onOpenStation(x.station.id)} className="text-[12px] font-medium text-text-dark bg-transparent border-none p-0 cursor-pointer text-left truncate">{x.station.display_name}</button>
                    <span className="text-[11px] text-text-light whitespace-nowrap">latest <span className="font-semibold text-text-dark">{Number(Number(last.v).toFixed(3))}{unit && ` ${unit}`}</span></span>
                  </div>
                  <TrendLine compact series={[{ key: 'v', label: m.label, color: SERIES.main, points: x.points }]} unit={unit} band={band} zero={zeroLine} markers={x.markers} domain={domain} refLine={refV != null ? { v: refV, label: 'Limit' } : null} />
                </div>
              );
            })}
          </div>
        )}
        {without.length > 0 && <div className="text-[11px] text-text-light mt-2">No values: {without.map(x => x.station.display_name).join(', ')}</div>}
      </Card>
    </>
  );
}

// ── Issue page: what was recorded, the data held around it, the files holding it, and where to fix it ─

const RESOLUTION_LABEL = { raw: 'every reading', hour: 'hourly', day: 'daily' };
const FIX_IN_STATIONS = new Set(['baro', 'dipper', 'casing', 'drift']);   // barologger, elevation and casing are station settings
const dateInput = v => { const d = new Date(v); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; };
const readingText = r => {
  if (r.value_numeric != null) { const u = readingUnit(r.reading_type, r.unit); return `${Number(r.value_numeric)}${u ? ` ${u}` : ''}`; }
  const t = r.value_text ?? '';
  if (t === 'true' || t === 'yes') return 'Yes';
  if (t === 'false' || t === 'no') return 'No';
  if (t.startsWith('[')) { try { const a = JSON.parse(t); if (Array.isArray(a)) return a.map(v => String(v).replace(/_/g, ' ')).join(', '); } catch { /* plain text */ } }
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(t)) return fmtDateTime(t);
  return t.replace(/_/g, ' ');
};
const fileState = f => f.identity_status === 'needs_confirm' ? 'Held' : f.parse_status === 'parsed' ? 'Read' : f.parse_status === 'error' ? 'Failed' : 'Reading';

// Download a stored logger file; shows a short message if the copy is missing
function DownloadFileButton({ file }) {
  const [state, setState] = useState(null);
  const go = () => { setState('…'); downloadStoredFile(file.id, file.original_name).then(() => setState(null)).catch(e => setState(e.message)); };
  return (
    <span className="whitespace-nowrap">
      <LinkButton onClick={go}>{state === '…' ? 'Downloading…' : 'Download'}</LinkButton>
      {state && state !== '…' && <div className="text-[11px] whitespace-normal" style={{ color: 'var(--color-error)' }}>{state}</div>}
    </span>
  );
}

function LinkButton({ onClick, children }) {
  return <button onClick={onClick} className="text-[12px] font-medium bg-transparent border-none p-0 text-navy cursor-pointer text-left whitespace-nowrap">{children}</button>;
}

function IssuePage({ issue, onBack, onOpenVisit, onOpenStation, onOpenTab }) {
  // opens on the issue's own day (a stretch: its first to last day; overdue: last visit to today); widen the dates to see more
  const [from, setFrom] = useState(() => dateInput(issue.start ?? issue.at ?? issue.from ?? Date.now()));
  const [to, setTo] = useState(() => dateInput(issue.kind === 'overdue' ? Date.now() : issue.at ?? issue.to ?? Date.now()));
  const [focus, setFocus] = useState(issue.focus ?? null);
  const [table, setTable] = useState(false);
  const [state, setState] = useState({ key: null, data: null, error: null });

  const fromD = new Date(`${from}T00:00:00`), toD = new Date(`${to}T23:59:59`);
  const spanDays = (toD - fromD) / 86400000;
  const invalid = !from || !to || isNaN(fromD) || isNaN(toD) ? 'Choose both dates.'
    : toD <= fromD ? 'The end date must be after the start date.'
    : spanDays > 366 ? 'Choose at most 366 days.' : null;
  const key = `${issue.key}|${from}|${to}|${focus ?? ''}`;

  useEffect(() => {
    if (invalid) return undefined;
    let alive = true;
    getOversightContext({ station: issue.station_id, from: fromD.toISOString(), to: toD.toISOString(), focus, visit: issue.visit_id })
      .then(d => alive && setState({ key, data: d, error: null }))
      .catch(err => alive && setState({ key, data: null, error: err.offline ? 'No network connection.' : err.message }));
    return () => { alive = false; };
  }, [key]);   // eslint-disable-line react-hooks/exhaustive-deps -- key holds every input

  const data = state.key === key ? state.data : null;
  const station = data?.station;
  const measure = data?.measures.find(m => m.name === data.focus);
  const unit = measure?.unit ?? '';

  // What the technician recorded on the issue's visit
  const visitReadings = data && issue.visit_id ? data.readings.filter(r => r.visit_id === issue.visit_id) : [];
  const visitCal = data && issue.visit_id ? data.calibration.filter(c => c.visit_id === issue.visit_id) : [];

  // The data held, with visits marked and what was recorded drawn on the same axis
  const points = (data?.series ?? []).map(r => ({ t: tOf(r.t), v: Number(r.v), alert: !!r.flag }));
  const step = data?.resolution === 'day' ? 86400000 : data?.resolution === 'hour' ? 3600000
    : points.length > 2 ? [...points.slice(1).map((p, i) => p.t - points[i].t)].sort((a, b) => a - b)[Math.floor((points.length - 2) / 2)] : 3600000;
  const isRain = station?.data_family === 'rainfall';
  // rain totals are separate amounts, never joined by a line
  const series = [{ key: 'd', label: measure?.label ?? 'Logger', color: SERIES.main, points, dots: isRain || points.length <= 120 ? undefined : false, gapMs: isRain ? 1 : step * 3 }];
  if (data?.recorded.length) series.push({ key: 'r', label: data.recorded[0].label, color: SERIES.context, hollow: true,
    points: data.recorded.map(r => ({ t: tOf(r.t), v: r.v, alert: r.alert, note: r.label })) });
  // visits close together share one marker (this visit's label kept), so labels never overlap
  const markers = [];
  const minGap = (toD - fromD) / 60;
  for (const v of [...(data?.visits ?? [])].sort((a, b) => tOf(a.visited_at) - tOf(b.visited_at))) {
    const m = { t: tOf(v.visited_at), label: v.id === issue.visit_id ? 'This visit' : 'Visit' };
    const last = markers[markers.length - 1];
    if (last && m.t - last.t < minGap) { if (m.label === 'This visit') markers[markers.length - 1] = m; } else markers.push(m);
  }
  // full range on this page: the far-off value is usually what is being looked into
  const allV = series.flatMap(x => x.points.map(q => q.v));
  let [ylo, yhi] = allV.length ? [Math.min(...allV), Math.max(...allV)] : [0, 1];
  if (yhi - ylo < 1e-9) { yhi += Math.abs(yhi) * 0.05 || 1; ylo -= Math.abs(ylo) * 0.05 || 1; }
  const domain = { x: [fromD.getTime(), toD.getTime()], y: [ylo - (yhi - ylo) * 0.08, yhi + (yhi - ylo) * 0.08] };
  const csvHead = ['Time', `${measure?.label ?? 'Value'}${unit ? ` (${unit})` : ''}`, 'Flagged'];
  const csvRows = (data?.series ?? []).map(r => [fmtDateTime(r.t), r.v, r.flag ? 'Yes' : '']);
  const csvFile = `${(issue.station_name ?? 'station').replace(/[^\w-]+/g, '_')}_${data?.focus ?? 'data'}_${from}_${to}.csv`;
  const otherStation = f => station && f.visit_station_id !== station.id;

  return (
    <div className="flex flex-col gap-3">
      <div><LinkButton onClick={onBack}>← Back</LinkButton></div>
      <section className="bg-white rounded-2xl px-4 py-3" style={{ border: '1px solid #E5E7EB' }}>
        <div className="flex items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="text-[15px] font-semibold text-text-dark">{issue.issue}</div>
            <div className="text-[12px] text-text-light">{issue.station_name}{issue.at && ` · ${fmtDate(issue.at)}`}{issue.technician_name && ` · ${issue.technician_name}`}</div>
            {issue.detail && <div className="text-[12px] text-text-dark mt-1 break-words">{issue.detail}</div>}
          </div>
          <span className="text-[10px] px-2 py-0.5 rounded-full whitespace-nowrap" style={{ border: '1px solid #D1D5DB', color: 'var(--color-text-med)' }}>{KIND_LABEL[issue.kind]}</span>
        </div>
        <div className="flex gap-4 flex-wrap mt-2">
          {issue.visit_id && <LinkButton onClick={() => onOpenVisit?.(issue.visit_id)}>Open visit →</LinkButton>}
          <LinkButton onClick={() => onOpenStation(issue.station_id)}>Station logbook →</LinkButton>
          {(issue.kind === 'file' || station?.data_family === 'groundwater' || isRain) && onOpenTab &&
            <LinkButton onClick={() => onOpenTab('errors')}>Errors: replace, delete, rerun →</LinkButton>}
          {(FIX_IN_STATIONS.has(issue.kind) || (issue.kind === 'calculation' && station?.data_family === 'groundwater')) && onOpenTab && <LinkButton onClick={() => onOpenTab('stations')}>Stations: barologger, elevation, casing →</LinkButton>}
        </div>
      </section>

      {issue.visit_id && (
        <Card title="Visit metadata">
          {!data ? <Empty>{state.error ?? 'Loading…'}</Empty> : (
            <>
              {data.visit && <div className="text-[11px] text-text-light mb-1">Visit {fmtDateTime(data.visit.visited_at)}{data.visit.technician_name && ` · ${data.visit.technician_name}`}{data.visit.notes && ` · ${data.visit.notes}`}</div>}
              {visitCal.length > 0 && <Table head={['Sensor', 'Parameter', 'Transfer standard', 'Sensor', 'Error found', 'Offset applied', 'Outcome']}
                rows={visitCal.map(c => [`${c.sensor_label}${c.serial_no ? ` (${c.serial_no})` : ''}`, c.parameter, signedOrPlain(c.transfer_std_reading), signedOrPlain(c.sensor_reading),
                  signed(c.as_found_error), signed(c.offset_applied), ACTION_LABEL[c.action_taken] ?? (c.within_tolerance === false ? 'Out of tolerance' : 'Passed')])} />}
              {visitReadings.length > 0
                ? <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6 mt-1">
                    {visitReadings.map((r, i) => (
                      <div key={i} className="flex justify-between gap-3 py-1 border-t border-[#F0F0F0] text-[12px]">
                        <span className="text-text-light">{readingName(r.reading_type)}</span>
                        <span className="text-text-dark text-right break-words">{readingText(r) || '—'}</span>
                      </div>
                    ))}
                  </div>
                : visitCal.length === 0 && <Empty>No readings on this visit.</Empty>}
            </>
          )}
        </Card>
      )}

      {issue.stretches?.length > 1 && (
        <Card title={`${issue.kind === 'gap' ? 'Gaps' : 'Stretches'} (${issue.stretches.length})`}>
          <div className="text-[11px] text-text-light mb-1">Newest first. Show opens that one's data below.</div>
          <div className="overflow-auto" style={{ maxHeight: 320 }}>
            <table className="w-full text-[12px]">
              <thead>
                <tr className="text-left text-text-light">
                  {['From', 'To', 'What', ''].map((h, i) => <th key={i} className="font-medium py-1 pr-3 whitespace-nowrap align-bottom">{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {issue.stretches.map((x, i) => {
                  const shown = from === dateInput(x.start) && to === dateInput(x.end) && (focus ?? null) === (x.focus ?? null);
                  return (
                    <tr key={i} className="border-t border-[#F0F0F0] text-text-dark align-top" style={shown ? { background: 'var(--color-surface)' } : undefined}>
                      <td className="py-1.5 pr-3 tabular-nums whitespace-nowrap">{fmtDateTime(x.start)}</td>
                      <td className="py-1.5 pr-3 tabular-nums whitespace-nowrap">{fmtDateTime(x.end)}</td>
                      <td className="py-1.5 pr-3">{x.issue}</td>
                      <td className="py-1.5 pr-1 whitespace-nowrap text-right">
                        {shown ? <span className="text-[11px] text-text-light">Shown</span>
                          : <LinkButton onClick={() => { setFrom(dateInput(x.start)); setTo(dateInput(x.end)); setFocus(x.focus ?? null); }}>Show</LinkButton>}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </Card>
      )}

      <Card title="Data held"
        action={data && points.length > 0 && <div className="flex gap-3"><TableChartButton table={table} onClick={() => setTable(x => !x)} />
          <CsvButton onClick={() => downloadCsv(csvFile, csvHead, csvRows)} /></div>}>
        <div className="flex gap-2 flex-wrap items-end mb-2">
          <label className="text-[11px] text-text-light flex flex-col">From
            <input type="date" value={from} onChange={e => setFrom(e.target.value)} className="h-9 px-2 rounded-lg text-[13px] border border-[#D1D5DB] bg-white text-text-dark" />
          </label>
          <label className="text-[11px] text-text-light flex flex-col">To
            <input type="date" value={to} onChange={e => setTo(e.target.value)} className="h-9 px-2 rounded-lg text-[13px] border border-[#D1D5DB] bg-white text-text-dark" />
          </label>
          {data?.measures.length > 0 && (
            <label className="text-[11px] text-text-light flex flex-col flex-1 min-w-[180px]">Measure
              <select value={data.focus ?? ''} onChange={e => setFocus(e.target.value)} className="h-9 px-2 rounded-lg text-[13px] border border-[#D1D5DB] bg-white text-text-dark">
                {data.measures.map(m => <option key={m.name} value={m.name}>{m.label}{m.unit ? ` (${m.unit})` : ''}</option>)}
              </select>
            </label>
          )}
        </div>
        {invalid ? <Empty>{invalid}</Empty>
          : state.error && state.key === key ? <div className="p-3 bg-warning-light rounded-xl text-[13px] text-warning">{state.error}</div>
          : !data ? <Empty>Loading…</Empty>
          : points.length === 0 ? <Empty>No logger data for this station between {fmtDate(fromD)} and {fmtDate(toD)}.</Empty>
          : (
            <>
              <div className="text-[11px] text-text-light mb-1">
                {points.length.toLocaleString()} values ({RESOLUTION_LABEL[data.resolution]}){points.some(p => p.alert) && <>, <span style={{ color: 'var(--color-error)' }}>red = flagged</span></>}; dashed lines are visits{data.recorded.length > 0 && `; hollow points are what was recorded (${data.recorded[0].label.toLowerCase()})`}.
                {data.gaps.length > 0 && <> Gaps on record: {data.gaps.map(g => `${fmtDate(g.gap_start)} to ${fmtDate(g.gap_end)}`).join('; ')}.</>}
              </div>
              {table ? <Table head={csvHead} rows={csvRows} /> : <TrendLine series={series} unit={unit} markers={markers} markerLabel="Visit" alertLabel="Flagged" domain={domain} />}
            </>
          )}
      </Card>

      <Card title={`Files holding this data${data ? ` (${data.files.length})` : ''}`}>
        {!data ? <Empty>{invalid ?? 'Loading…'}</Empty> : data.files.length === 0 ? <Empty>No files hold data for these dates.</Empty> : (
          <div className="overflow-x-auto">
            <table className="w-full text-[12px]">
              <thead>
                <tr className="text-left text-text-light">
                  {['File', 'Uploaded', 'Uploaded by', 'Readings in these dates', 'File covers', 'Status', ''].map(h => <th key={h} className="font-medium py-1 pr-3 whitespace-nowrap">{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {data.files.map(f => (
                  <tr key={f.id} className="border-t border-[#F0F0F0] text-text-dark align-top">
                    <td className="py-1.5 pr-3 break-all min-w-[160px]">{f.original_name}
                      {otherStation(f) && <div className="text-[11px]" style={{ color: 'var(--color-error)' }}>Uploaded on a {f.visit_station_name} visit</div>}</td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">{fmtDateTime(f.uploaded_at)}</td>
                    <td className="py-1.5 pr-3">{f.uploaded_by_name ?? '—'}</td>
                    <td className="py-1.5 pr-3 tabular-nums">{f.readings ? f.readings.toLocaleString() : 'None'}</td>
                    <td className="py-1.5 pr-3 whitespace-nowrap">{f.date_range_start ? `${fmtDate(f.date_range_start)} to ${fmtDate(f.date_range_end)}` : '—'}</td>
                    <td className="py-1.5 pr-3">{fileState(f)}</td>
                    <td className="py-1.5 pr-3"><div className="flex gap-3"><DownloadFileButton file={f} />{onOpenVisit && <LinkButton onClick={() => onOpenVisit(f.visit_id)}>Open visit →</LinkButton>}</div></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}

const signedOrPlain = v => v == null ? '' : Number(Number(v).toFixed(3));

// ── Station logbook ───────────────────────────────────────────────────────────

// The station's own metadata, as registered in Stations
function StationDetails({ station: s, loggers, program }) {
  const num = (v, unit) => v == null || v === '' ? '' : `${Number(v)} ${unit}`;
  const instrument = { met: 'Datalogger', rainfall: 'Raingauge', groundwater: 'Instrument' }[s.data_family] ?? 'Instrument';
  const codes = s.external_codes && typeof s.external_codes === 'object' ? Object.entries(s.external_codes).map(([k, v]) => `${k}: ${v}`).join(', ') : '';
  const items = [
    ['Station type', `${FAMILY_LABEL[s.data_family] ?? s.data_family}${s.is_barologger ? ' (barologger)' : ''}`],
    ['Node', s.node], ['Region', s.region],
    ['Location', s.latitude != null && s.longitude != null ? `${Number(s.latitude).toFixed(5)}, ${Number(s.longitude).toFixed(5)}` : ''],
    ['Elevation', num(s.elevation_m, 'm')],
    ['Visit every', s.visit_frequency_days ? `${s.visit_frequency_days} days` : ''],
    ['Technician', s.assigned_technician_name],
    [`${instrument} serial`, s.serial_no], ['Asset number', s.asset_no],
    ['Logger on latest file', program ? [program.logger_model, program.logger_serial && `S/N ${program.logger_serial}`, program.logger_program].filter(Boolean).join(' · ') : ''],
    ['Barologger', s.baro_station_name],
    ['Casing height', num(s.casing_ht_m, 'm')], ['Well depth', num(s.well_depth_m, 'm')],
    ['Casing reference', s.casing_reference_mark],
    ['Surveyed', [s.survey_method, s.surveyed_at && fmtDate(s.surveyed_at)].filter(Boolean).join(' · ')],
    ['Other codes', codes], ['Status', s.active ? 'Active' : 'Inactive'], ['Notes', s.notes],
  ].filter(([, v]) => v != null && v !== '');
  return (
    <Card title="Station details">
      <div className="grid grid-cols-1 sm:grid-cols-2 gap-x-6">
        {items.map(([k, v]) => (
          <div key={k} className="flex justify-between gap-3 py-1 border-t border-[#F0F0F0] text-[12px]">
            <span className="text-text-light">{k}</span>
            <span className="text-text-dark text-right break-words">{v}</span>
          </div>
        ))}
      </div>
      {loggers.length > 0 && (
        <div className="mt-2 text-[11px] text-text-light">
          Loggers recorded: {loggers.map(l => `${fmtDate(l.effective_from)} S/N ${l.serial_no || l.asset_no}`).join(' · ')}
        </div>
      )}
    </Card>
  );
}

function Logbook({ stationId, days, onOpenVisit, issues = [], onOpenIssue }) {
  const [state, setState] = useState({ key: null, data: null, error: null });
  const key = `${stationId}:${days}`;

  useEffect(() => {
    let alive = true;
    getOversightStation(stationId, days)
      .then(d => alive && setState({ key, data: d, error: null }))
      .catch(err => alive && setState({ key, data: null, error: err.offline ? 'No network connection.' : err.message }));
    return () => { alive = false; };
  }, [stationId, days, key]);

  if (state.key !== key) return <Empty>Loading…</Empty>;
  if (state.error) return <div className="p-3 bg-warning-light rounded-xl text-[13px] text-warning">{state.error}</div>;
  const { station, visits, readings, notes, calibration, sensors, files, rain = [], gauges = [], gw = null, gwDaily = [], limits } = state.data;

  // Visits: one column per reading recorded at this station in the period
  const sensorName = Object.fromEntries(sensors.map(s => [String(s.id), `${s.sensor_label}${s.serial_no ? ` (${s.serial_no})` : ''}`]));
  const colLabel = type => {
    const m = parseMaintType(type);
    if (m) return `${sensorName[m.sensorId] ?? `Sensor ${m.sensorId}`}: ${maintFieldLabel(m.key)}`;
    return EXTRA_LABEL[type] ?? readingLabel(type);
  };
  const cellValue = r => {
    const m = parseMaintType(r.reading_type);
    if (m) return maintValueLabel(m.key, r);
    if (r.value_numeric != null) {
      const unit = UNIT[r.reading_type] ?? r.unit ?? '';
      return unit ? `${Number(r.value_numeric)} ${unit}` : String(Number(r.value_numeric));
    }
    const t = r.value_text ?? '';
    if (t.startsWith('[')) { try { const a = JSON.parse(t); if (Array.isArray(a)) return a.map(v => String(v).replace(/_/g, ' ')).join(', '); } catch { /* plain text */ } }
    if (t === 'true' || t === 'yes') return 'Yes';
    if (t === 'false' || t === 'no') return 'No';
    return t.replace(/_/g, ' ');
  };
  const types = [...new Set(readings.map(r => r.reading_type))];
  const byVisit = new Map();
  for (const r of readings) {
    if (!byVisit.has(r.visit_id)) byVisit.set(r.visit_id, {});
    byVisit.get(r.visit_id)[r.reading_type] = cellValue(r);
  }
  const notesBy = new Map();
  for (const n of notes) notesBy.set(n.visit_id, [...(notesBy.get(n.visit_id) ?? []), `${n.note}${n.author_name ? ` (${n.author_name})` : ''}`]);
  const visitHead = ['Date', 'Technician', ...types.map(colLabel), 'Notes'];
  const visitRow = v => [fmtDateTime(v.visited_at), v.technician_name ?? '', ...types.map(t => byVisit.get(v.id)?.[t] ?? ''),
    [v.notes, ...(notesBy.get(v.id) ?? [])].filter(Boolean).join(' | ')];

  const calHead = ['Date', 'Sensor', 'Serial', 'Parameter', 'Error found', 'Offset before', 'Offset applied', 'Error after', 'Outcome', 'Transfer standard', 'Technician', 'Remarks'];
  const calRow = c => [fmtDate(c.performed_at || c.calibration_date), c.sensor_label, c.sensor_serial_no ?? '', c.parameter,
    signed(c.as_found_error), signed(c.offset_before), signed(c.offset_applied), signed(c.as_left_error),
    ACTION_LABEL[c.action_taken] ?? (c.within_tolerance === false ? 'Out of tolerance' : 'Passed'),
    [c.kit_label, c.transfer_std_model, c.transfer_std_serial && `S/N ${c.transfer_std_serial}`].filter(Boolean).join(' '),
    c.technician_name ?? '', c.remarks ?? ''];

  const sensorHead = ['Sensor', 'Serial', 'Asset', 'Position', 'From', 'To', 'Deployed by', 'Notes'];
  const sensorRow = s => [s.sensor_label, s.serial_no ?? '', s.asset_no ?? '', s.position_label ?? '', fmtDate(s.effective_from),
    s.effective_to ? fmtDate(s.effective_to) : 'In use', s.deployed_by_name ?? '', s.notes ?? ''];

  const fileStatus = f => f.identity_status === 'needs_confirm' ? 'Held' : f.parse_status === 'parsed' ? 'Read' : f.parse_status === 'error' ? 'Failed' : 'Reading';
  const fileHead = ['Uploaded', 'File', 'Uploaded by', 'From', 'To', 'Records', 'Status', 'Program'];
  const fileRow = f => [fmtDateTime(f.uploaded_at), f.original_name, f.uploaded_by_name ?? '', fmtDate(f.date_range_start), fmtDate(f.date_range_end),
    f.record_count ?? '', fileStatus(f), [f.logger_program, f.logger_table].filter(Boolean).join(' · ')];

  const csv = (table, head, rowsOut) => <CsvButton disabled={!rowsOut.length} onClick={() => downloadCsv(csvName(station, table, days), head, rowsOut)} />;
  const visitRows = visits.map(visitRow), calRows = calibration.map(calRow), sensorRows = sensors.map(sensorRow), fileRows = files.map(fileRow);

  return (
    <div className="flex flex-col gap-3">
      <StationDetails station={station} loggers={state.data.loggers ?? []} program={state.data.program} />
      {issues.length > 0 && <Issues issues={issues} onOpenIssue={onOpenIssue} title="Issues at this station" />}
      {station.data_family === 'rainfall' && (
        <>
          <GaugeVsLogger rain={rain} limits={limits} station={station} days={days} />
          <RainQuality rain={rain} station={station} days={days} />
          <GaugeCalibration rain={rain} gauges={gauges} limits={limits} station={station} days={days} />
        </>
      )}
      {station.data_family === 'groundwater' && gw && (
        <>
          <DipperVsLogger gw={gw} daily={gwDaily} limits={limits} station={station} days={days} />
          <BaroCoverage gw={gw} limits={limits} />
          <CasingCheck gw={gw} limits={limits} station={station} days={days} />
        </>
      )}
      <ReadingsTrend family={station.data_family} visits={visits} readings={readings} stationName={station.display_name} days={days} limits={limits} />
      <Card title={`Visits (${visits.length})`} action={csv('visits', visitHead, visitRows)}>
        {visits.length === 0 ? <Empty /> : (
          <div className="overflow-x-auto">
            <table className="text-[12px]">
              <thead>
                <tr className="text-left text-text-light">
                  {visitHead.map((h, i) => <th key={i} className={`font-medium py-1 pr-3 align-bottom ${i === visitHead.length - 1 ? 'min-w-[280px]' : 'min-w-[90px]'}`}>{h}</th>)}
                </tr>
              </thead>
              <tbody>
                {visits.map((v, i) => (
                  <tr key={v.id} className="border-t border-[#F0F0F0] text-text-dark align-top">
                    {visitRows[i].map((c, j) => (
                      <td key={j} className="py-1.5 pr-3 tabular-nums">
                        {j === 0 && onOpenVisit
                          ? <button onClick={() => onOpenVisit(v.id)} className="bg-transparent border-none p-0 text-navy cursor-pointer text-left text-[12px]">{c}</button>
                          : (c === '' ? '—' : c)}
                      </td>
                    ))}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </Card>
      {station.data_family === 'met' && (
        <Card title={`Calibration (${calibration.length})`} action={csv('calibration', calHead, calRows)}>
          {calibration.length > 0 && <CalibrationTrend rows={calibration} />}
          <Table head={calHead} rows={calRows} />
        </Card>
      )}
      {(station.data_family === 'met' || sensors.length > 0) && (
        <Card title={`Sensors (${sensors.length})`} action={csv('sensors', sensorHead, sensorRows)}>
          {sensors.length === 0 ? <Empty>No sensors registered.</Empty> : <Table head={sensorHead} rows={sensorRows} />}
        </Card>
      )}
      <Card title={`Files uploaded (${files.length})`} action={csv('files', fileHead, fileRows)}>
        <Table head={[...fileHead, '']} rows={files.map((f, i) => [...fileRows[i], <DownloadFileButton key={f.id} file={f} />])} />
      </Card>
    </div>
  );
}

// ── Section ───────────────────────────────────────────────────────────────────

export default function OversightSection({ issues, days, onOpenVisit, openIssue = null, onOpenIssue, onOpenTab }) {
  const [view, setView] = useState('issues');
  const [stations, setStations] = useState(null);
  const [family, setFamily] = useState(null);
  const [stationId, setStationId] = useState(null);

  useEffect(() => { getDashboardStations().then(setStations).catch(() => setStations([])); }, []);

  const families = stations ? [...new Set(stations.map(s => s.data_family))].sort(byFamilyOrder) : [];
  const fam = family ?? families[0] ?? null;
  const inFamily = (stations ?? []).filter(s => s.data_family === fam).sort((a, b) => a.display_name.localeCompare(b.display_name));

  const openStation = id => {
    const s = stations?.find(x => x.id === id);
    if (s) setFamily(s.data_family);
    setStationId(id);
    setView('logbook');
    onOpenIssue(null);
  };

  if (openIssue) {
    return <IssuePage key={openIssue.key} issue={openIssue} onBack={() => onOpenIssue(null)} onOpenVisit={onOpenVisit} onOpenStation={openStation} onOpenTab={onOpenTab} />;
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex gap-1.5 flex-wrap">
        {[['issues', 'Issues'], ['logbook', 'Station logbook'], ['compare', 'Compare stations']].map(([id, label]) => (
          <button key={id} onClick={() => setView(id)} data-active={view === id ? 'true' : undefined}
            className="px-3 h-8 rounded-lg text-[12px] font-medium border border-[#D1D5DB] text-text-dark data-[active=true]:bg-[#EEF2F7] data-[active=true]:border-navy data-[active=true]:text-navy">
            {label}
          </button>
        ))}
      </div>
      {view === 'issues' && <Issues issues={issues} onOpenIssue={onOpenIssue} />}
      {view === 'compare' && <Compare days={days} onOpenStation={openStation} />}
      {view === 'logbook' && (
        <>
          <div className="flex gap-2 flex-wrap">
            <select value={fam ?? ''} onChange={e => { setFamily(e.target.value); setStationId(null); }}
              className="h-9 px-2 rounded-lg text-[13px] border border-[#D1D5DB] bg-white text-text-dark">
              {families.map(f => <option key={f} value={f}>{FAMILY_LABEL[f] ?? f}</option>)}
            </select>
            <select value={stationId ?? ''} onChange={e => setStationId(e.target.value ? Number(e.target.value) : null)}
              className="h-9 px-2 rounded-lg text-[13px] border border-[#D1D5DB] bg-white text-text-dark flex-1 min-w-[180px]">
              <option value="">Choose a station</option>
              {inFamily.map(s => <option key={s.id} value={s.id}>{s.display_name}</option>)}
            </select>
          </div>
          {stations == null ? <Empty>Loading…</Empty>
            : stationId ? <Logbook stationId={stationId} days={days} onOpenVisit={onOpenVisit} issues={issues.filter(i => i.station_id === stationId)} onOpenIssue={onOpenIssue} />
            : <Empty>Choose a station to see its visits, calibration, sensors and files.</Empty>}
        </>
      )}
    </div>
  );
}
