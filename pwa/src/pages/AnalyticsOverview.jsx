// Analytics → Overview: headline numbers, what needs attention, station visit status, and fieldwork and
// upload trends for the chosen period. Every chart has a table view, and hovering or tapping a column shows its value.
import { useState, useRef, useLayoutEffect } from 'react';
import { stationStatus, isLate } from '../streams.js';

// Chart colours come from the app tokens. Late stations are the one emphasised status; the rest stay neutral.
const C = {
  series:  '#3B7DD8',   // --color-blue
  failed:  '#B71C1C',   // --color-error
  late:    '#B71C1C',
  dueSoon: '#94A3B8',
  current: '#E2E8F0',   // --color-surface-dark
  grid:    '#E2E8F0',
  axis:    '#CBD5E1',   // --color-border
  ink2:    '#64748B',   // --color-text-light
};
const FAMILY_LABEL = { rainfall: 'Rain gauges', met: 'Meteorological', groundwater: 'Groundwater' };
const ISSUE_KIND = { calibration: 'Calibration', review: 'Calibration', condition: 'Condition', serial: 'Logger serial', file: 'File', overdue: 'Visit due',
  rain: 'Gauge vs logger', logger: 'Logger', data: 'Rain data',
  dipper: 'Dipper', drift: 'Logger drift', casing: 'Casing height', baro: 'Barologger',
  calculation: 'Calculation', gap: 'Data gap', stuck: 'Stuck value', outlier: 'Outliers' };

const fmtDay = d => d.toLocaleDateString('en-ZA', { day: '2-digit', month: 'short' });
const fmtDate = v => v ? new Date(v).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric' }) : '';
const pct = (a, b) => b ? Math.round((a / b) * 100) : null;

// Daily rows → one bucket per day (up to 31 days) or per week (Monday start), zeros filled in
function bucketize(perDay, days, keys) {
  const weekly = days > 31;
  const dayKey = d => d.toISOString().slice(0, 10);
  const startOf = d => {
    const x = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
    if (weekly) x.setUTCDate(x.getUTCDate() - ((x.getUTCDay() + 6) % 7));
    return x;
  };
  const today = new Date();
  const first = startOf(new Date(today.getTime() - (days - 1) * 86400000));
  const buckets = [];
  for (let d = new Date(first); d <= today; d.setUTCDate(d.getUTCDate() + (weekly ? 7 : 1))) {
    buckets.push({ key: dayKey(d), start: new Date(d), ...Object.fromEntries(keys.map(k => [k, 0])) });
  }
  const index = new Map(buckets.map((b, i) => [b.key, i]));
  for (const r of perDay) {
    const i = index.get(dayKey(startOf(new Date(`${String(r.day).slice(0, 10)}T00:00:00Z`))));
    if (i == null) continue;
    for (const k of keys) buckets[i][k] += Number(r[k]) || 0;
  }
  return { weekly, buckets: buckets.map(b => ({ ...b, label: weekly ? `Week of ${fmtDay(b.start)}` : fmtDay(b.start) })) };
}

// ── Pieces ────────────────────────────────────────────────────────────────────

function Card({ title, sub, action, children, className = '' }) {
  return (
    <section className={`bg-white rounded-2xl px-4 py-3 flex flex-col ${className}`} style={{ border: '1px solid #E5E7EB' }}>
      <div className="flex items-start justify-between gap-2 mb-2">
        <div className="min-w-0">
          <div className="text-[13px] font-semibold text-text-dark">{title}</div>
          {sub && <div className="text-[11px] text-text-light">{sub}</div>}
        </div>
        {action}
      </div>
      {children}
    </section>
  );
}

function LinkBtn({ onClick, children }) {
  return (
    <button onClick={onClick} className="text-[11px] font-medium bg-transparent border-none p-0 text-blue-dark cursor-pointer whitespace-nowrap">
      {children}
    </button>
  );
}

function Sparkline({ values }) {
  if (values.length < 2) return null;
  const max = Math.max(1, ...values);
  const W = 100, H = 24;
  const pts = values.map((v, i) => [(i / (values.length - 1)) * W, H - 2 - (v / max) * (H - 4)]);
  const d = pts.map(([x, y], i) => `${i ? 'L' : 'M'}${x.toFixed(1)},${y.toFixed(1)}`).join(' ');
  const [lx, ly] = pts[pts.length - 1];
  return (
    <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none" className="w-full h-6 mt-1.5" aria-hidden="true">
      <path d={`${d} L${W},${H} L0,${H} Z`} fill={C.series} opacity="0.1" />
      <path d={d} fill="none" stroke={C.series} strokeWidth="1.5" vectorEffect="non-scaling-stroke" strokeLinejoin="round" />
      <circle cx={lx} cy={ly} r="2" fill={C.series} />
    </svg>
  );
}

// KPI tile: label, value, one line of context; optional trend and action
function Kpi({ label, value, sub, trend, onClick, alert = false }) {
  const body = (
    <>
      <div className="text-[11px] font-medium text-text-light">{label}</div>
      <div className="flex items-baseline gap-1.5 mt-0.5">
        <span className="text-[26px] font-semibold leading-none" style={{ color: alert ? 'var(--color-error)' : 'var(--color-text-dark)' }}>{value ?? '—'}</span>
        {alert && <span className="text-[11px] font-medium" style={{ color: 'var(--color-error)' }}>⚠ needs action</span>}
      </div>
      {sub && <div className="text-[11px] text-text-light mt-1">{sub}</div>}
      {trend && <Sparkline values={trend} />}
    </>
  );
  const cls = 'bg-white rounded-2xl px-4 py-3 text-left w-full flex flex-col justify-start';
  return onClick
    ? <button onClick={onClick} className={`${cls} cursor-pointer hover:border-blue focus-visible:border-blue`} style={{ border: '1px solid #E5E7EB' }}>{body}</button>
    : <div className={cls} style={{ border: '1px solid #E5E7EB' }}>{body}</div>;
}

function TableToggle({ open, onClick }) {
  return <LinkBtn onClick={onClick}>{open ? 'Chart' : 'Table'}</LinkBtn>;
}

// Width of an element, so charts draw at their real size and their text stays readable on a phone
function useWidth(fallback = 600) {
  const ref = useRef(null);
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(240, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

// Column chart over time. One or two stacked series on one axis; the hovered or tapped column's
// values show in the readout line above the plot (no floating tooltip).
function ColumnChart({ buckets, series, emptyText }) {
  const [active, setActive] = useState(null);
  const [box, W] = useWidth();
  const totals = buckets.map(b => series.reduce((s, x) => s + b[x.key], 0));
  if (!totals.some(Boolean)) return <div ref={box} className="text-[12px] text-text-light py-6 text-center">{emptyText}</div>;
  const max = Math.max(...totals);
  const step = max <= 5 ? 1 : max <= 10 ? 2 : Math.ceil(max / 4 / 5) * 5;
  const top = Math.ceil(max / step) * step;
  const ticks = []; for (let v = 0; v <= top; v += step) ticks.push(v);
  const H = 180, L = 28, R = 6, T = 18, B = 22;
  const band = (W - L - R) / buckets.length;
  const bw = Math.min(24, Math.max(2, band - 2));
  const y = v => T + (1 - v / top) * (H - T - B);
  const maxIdx = totals.indexOf(max);
  const shown = active ?? maxIdx;
  const sel = buckets[shown];
  const labelEvery = Math.ceil(buckets.length / Math.max(2, Math.floor((W - L) / 70)));

  return (
    <div ref={box}>
      <div className="text-[11px] text-text-light mb-1 min-h-[16px]" aria-live="polite">
        <span className="font-semibold text-text-dark">{sel.label}</span>
        {series.map(s => <span key={s.key}> · <span className="font-semibold text-text-dark">{sel[s.key]}</span> {s.label.toLowerCase()}</span>)}
        {active == null && <span> (busiest)</span>}
      </div>
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block" role="img"
        aria-label={`${series.map(s => s.label).join(' and ')} per ${buckets.length > 31 ? 'week' : 'period'}; busiest ${sel.label}`}
        onMouseLeave={() => setActive(null)}>
        {ticks.map(v => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke={v === 0 ? C.axis : C.grid} strokeWidth="1" />
            <text x={L - 6} y={y(v) + 3} textAnchor="end" fontSize="10" fill={C.ink2}>{v}</text>
          </g>
        ))}
        {buckets.map((b, i) => {
          const x = L + i * band + (band - bw) / 2;
          let base = 0;
          return (
            <g key={b.key}>
              {series.map((s, si) => {
                const v = b[s.key];
                if (!v) return null;
                const y0 = y(base), y1 = y(base + v);
                base += v;
                const isTop = series.slice(si + 1).every(n => !b[n.key]);
                const h = Math.max(1, y0 - y1 - (si > 0 ? 2 : 0));   // 2px surface gap between stacked parts
                const r = isTop ? Math.min(4, bw / 2, h) : 0;
                return (
                  <path key={s.key} fill={s.color} opacity={active != null && active !== i ? 0.45 : 1}
                    d={`M${x},${y0 - (si > 0 ? 2 : 0)} V${y0 - h + r} Q${x},${y0 - h} ${x + r},${y0 - h} H${x + bw - r} Q${x + bw},${y0 - h} ${x + bw},${y0 - h + r} V${y0 - (si > 0 ? 2 : 0)} Z`} />
                );
              })}
              {i === maxIdx && <text x={x + bw / 2} y={y(totals[i]) - 4} textAnchor="middle" fontSize="10" fontWeight="600" fill="#1E293B">{totals[i]}</text>}
              {i % labelEvery === 0 && <text x={x + bw / 2} y={H - 6} textAnchor="middle" fontSize="10" fill={C.ink2}>{fmtDay(b.start)}</text>}
              <rect x={L + i * band} y={T} width={band} height={H - T - B} fill="transparent" tabIndex={0}
                aria-label={`${b.label}: ${series.map(s => `${b[s.key]} ${s.label.toLowerCase()}`).join(', ')}`}
                onMouseEnter={() => setActive(i)} onFocus={() => setActive(i)} onBlur={() => setActive(null)} onClick={() => setActive(i)} />
            </g>
          );
        })}
      </svg>
      {series.length > 1 && (
        <div className="flex gap-3 text-[11px] text-text-light mt-1">
          {series.map(s => <span key={s.key} className="flex items-center gap-1"><span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: s.color }} />{s.label}</span>)}
        </div>
      )}
    </div>
  );
}

function DataTable({ head, rows }) {
  return (
    <div className="overflow-x-auto max-h-[220px] overflow-y-auto">
      <table className="w-full text-[12px]">
        <thead><tr className="text-left text-text-light">{head.map((h, i) => <th key={i} className={`font-medium py-1 pr-3 ${i ? 'text-right' : ''}`}>{h}</th>)}</tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-[#F0F0F0] text-text-dark">
              {r.map((c, j) => <td key={j} className={`py-1 pr-3 ${j ? 'text-right tabular-nums' : ''}`}>{c}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function TrendCard({ title, sub, buckets, series, emptyText }) {
  const [table, setTable] = useState(false);
  return (
    <Card title={title} sub={sub} action={<TableToggle open={table} onClick={() => setTable(t => !t)} />}>
      {table
        ? <DataTable head={['Period', ...series.map(s => s.label)]} rows={[...buckets].reverse().map(b => [b.label, ...series.map(s => b[s.key])])} />
        : <ColumnChart buckets={buckets} series={series} emptyText={emptyText} />}
    </Card>
  );
}

// Station visit status per stream: a thin split bar with the counts beside it
function StationStatus({ stations, onOpen }) {
  if (!stations) return <Card title="Station visits"><div className="text-[12px] text-text-light">Loading…</div></Card>;
  const rows = Object.entries(stations.reduce((acc, s) => {
    const st = stationStatus(s);
    const g = acc[s.data_family] ??= { late: 0, due: 0, current: 0 };
    if (isLate(st)) g.late++; else if (st === 'Due soon') g.due++; else g.current++;
    return acc;
  }, {}));
  const parts = [['late', 'Late', C.late], ['due', 'Due soon', C.dueSoon], ['current', 'Current', C.current]];
  return (
    <Card title="Station visits" sub="Against each station's visit interval" action={<LinkBtn onClick={onOpen}>Stations →</LinkBtn>}>
      {rows.length === 0 ? <div className="text-[12px] text-text-light">No active stations.</div> : (
        <div className="flex flex-col gap-3">
          {rows.map(([fam, g]) => {
            const total = g.late + g.due + g.current;
            return (
              <div key={fam}>
                <div className="flex items-baseline justify-between gap-2 text-[12px]">
                  <span className="font-medium text-text-dark">{FAMILY_LABEL[fam] ?? fam}</span>
                  <span className="text-text-light">
                    {g.late > 0 && <span className="font-semibold" style={{ color: 'var(--color-error)' }}>{g.late} late</span>}
                    {g.late > 0 && ' · '}{g.due} due soon · {g.current} current
                  </span>
                </div>
                <div className="flex gap-[2px] h-2 mt-1" role="img" aria-label={`${FAMILY_LABEL[fam] ?? fam}: ${g.late} late, ${g.due} due soon, ${g.current} current of ${total}`}>
                  {parts.filter(([k]) => g[k] > 0).map(([k, label, color]) => (
                    <div key={k} title={`${label}: ${g[k]}`} className="first:rounded-l-full last:rounded-r-full" style={{ flex: g[k], background: color }} />
                  ))}
                </div>
              </div>
            );
          })}
          <div className="flex gap-3 text-[11px] text-text-light">
            {parts.map(([k, label, color]) => <span key={k} className="flex items-center gap-1"><span className="inline-block w-2.5 h-2.5 rounded-sm" style={{ background: color }} />{label}</span>)}
          </div>
        </div>
      )}
    </Card>
  );
}

// The most recent issues, each with its next step; the full list is in Oversight
function NeedsAttention({ issues, onSeeAll, onOpenIssue }) {
  const byKind = issues.reduce((acc, i) => { const k = ISSUE_KIND[i.kind]; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {});
  const top = issues.slice(0, 5);
  return (
    <Card title="Needs attention" sub={issues.length ? `${issues.length} open in this period` : 'Nothing open in this period'}
      action={issues.length > 0 && <LinkBtn onClick={onSeeAll}>All in Oversight →</LinkBtn>}>
      {issues.length > 0 && (
        <div className="flex flex-wrap gap-1.5 mb-2">
          {Object.entries(byKind).sort((a, b) => b[1] - a[1]).map(([k, n]) => (
            <span key={k} className="text-[11px] px-2 py-0.5 rounded-full text-text-med" style={{ border: '1px solid var(--color-border)' }}>
              {k} <span className="font-semibold text-text-dark">{n}</span>
            </span>
          ))}
        </div>
      )}
      {top.length === 0 ? <div className="text-[12px] text-text-light">✓ No open issues.</div> : (
        <div className="flex flex-col">
          {top.map(i => (
            <div key={i.key} className="py-1.5 border-t border-[#F0F0F0] first:border-t-0 flex items-start justify-between gap-2">
              <div className="min-w-0">
                <div className="text-[12px] font-medium text-text-dark">{i.issue}</div>
                <div className="text-[11px] text-text-light truncate">{i.station_name}{i.at && ` · ${fmtDate(i.at)}`}</div>
              </div>
              {onOpenIssue && <LinkBtn onClick={() => onOpenIssue(i)}>Look into →</LinkBtn>}
            </div>
          ))}
        </div>
      )}
    </Card>
  );
}

// ── Overview ──────────────────────────────────────────────────────────────────

export default function AnalyticsOverview({ d, stations, onGo, onOpenIssue }) {
  const { summary: s, visits: v, files: f, issues } = d;
  const late = stations ? stations.filter(x => isLate(stationStatus(x))).length : null;
  const visitTrend = bucketize(v.per_day, s.days, ['submitted']);
  const fileRows = f.per_day.map(r => ({ day: r.day, read: r.files - r.errors, failed: r.errors }));
  const fileTrend = bucketize(fileRows, s.days, ['read', 'failed']);
  const per = visitTrend.weekly ? 'per week' : 'per day';
  const readPct = pct(s.files.parsed, s.files.total);
  const calIssues = issues.filter(i => i.kind === 'calibration' || i.kind === 'review').length;

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 lg:grid-cols-4 gap-2">
        <Kpi label="Stations late for a visit" value={late} alert={late > 0} onClick={() => onGo('stations')}
          sub={stations ? `of ${stations.length} active stations` : 'Loading…'} />
        <Kpi label="Open issues" value={issues.length} alert={issues.length > 0} onClick={() => onGo('oversight')}
          sub={calIssues ? `${calIssues} calibration` : 'calibration, condition, files'} />
        <Kpi label="Visits submitted" value={s.visits.total} onClick={() => onGo('visits')}
          sub={`${s.visits.drafts} draft${s.visits.drafts === 1 ? '' : 's'} open`} trend={visitTrend.buckets.map(b => b.submitted)} />
        <Kpi label="Files read" value={readPct == null ? '—' : `${readPct}%`} onClick={() => onGo('files')}
          alert={s.files.errors > 0}
          sub={`${s.files.parsed} of ${s.files.total}${s.files.errors ? ` · ${s.files.errors} failed` : ''}`} trend={fileTrend.buckets.map(b => b.read + b.failed)} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <NeedsAttention issues={issues} onSeeAll={() => onGo('oversight')} onOpenIssue={onOpenIssue} />
        <StationStatus stations={stations} onOpen={() => onGo('stations')} />
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
        <TrendCard title="Visits submitted" sub={`${per[0].toUpperCase()}${per.slice(1)}`} buckets={visitTrend.buckets}
          series={[{ key: 'submitted', label: 'Visits', color: C.series }]} emptyText="No visits in this period." />
        <TrendCard title="Files uploaded" sub={`${per[0].toUpperCase()}${per.slice(1)}, read and failed`} buckets={fileTrend.buckets}
          series={[{ key: 'read', label: 'Read', color: C.series }, { key: 'failed', label: 'Failed', color: C.failed }]} emptyText="No files in this period." />
      </div>

      <Card title="People and devices" sub="Sign-ins, mapping and sync in this period">
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-x-4 gap-y-2">
          {[
            ['Active users', s.users.active_in_period, `of ${s.users.active} accounts`, 'users'],
            ['Never signed in', s.users.never_signed_in, 'active accounts', 'users'],
            ['Sign-ins', s.sign_ins.total, `${s.sign_ins.distinct_users} people`, 'sign-ins'],
            ['Columns not recognised', s.column_mappings.pending, 'waiting in Pheno', null],
            ['Rejected changes', s.device_events.failed_ops, 'reported by devices', 'device-events'],
            ['Signal drops', s.device_events.link_drops, 'reported by devices', 'device-events'],
          ].map(([label, value, sub, go]) => (
            <button key={label} onClick={go ? () => onGo(go) : undefined} disabled={!go}
              className="text-left bg-transparent border-none p-0 cursor-pointer disabled:cursor-default">
              <div className="text-[18px] font-semibold text-text-dark leading-tight">{value ?? '—'}</div>
              <div className="text-[11px] font-medium text-text-med">{label}</div>
              <div className="text-[11px] text-text-light">{sub}</div>
            </button>
          ))}
        </div>
      </Card>
    </div>
  );
}
