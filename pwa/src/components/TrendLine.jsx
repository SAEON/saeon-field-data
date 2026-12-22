// A value over time: one or two series on one axis, an optional band (e.g. tolerance), a zero line and
// event markers (e.g. a sensor swap). Draws at its container's width so text stays readable on a phone.
// Hovering, tapping or focusing a point shows its values in the readout line above the plot (no floating tooltip).
import { useState, useRef, useLayoutEffect } from 'react';
import { robustRange } from '../utils/robustRange.js';

const INK2 = '#64748B', GRID = '#E2E8F0', AXIS = '#CBD5E1', ALERT = '#B71C1C';
const fmtDay = t => new Date(t).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: '2-digit' });
const fmtTime = t => new Date(t).toLocaleString('en-ZA', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
const num = v => Number(Number(v).toFixed(3)).toString();

function useWidth(fallback) {
  const ref = useRef(null);
  const [width, setWidth] = useState(fallback);
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(([e]) => setWidth(Math.max(160, Math.round(e.contentRect.width))));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

// Clean ticks for a range
function niceTicks(lo, hi, count) {
  const span = hi - lo || 1;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= raw) ?? 10 * mag;
  const out = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + step * 1e-9; v += step) out.push(Number(v.toFixed(10)));
  return out;
}

/**
 * series:  [{ key, label, color, points: [{ t, v, alert?, note? }] }]  (one or two)
 *          optional per series: hollow (open dots), dots: false (line only), gapMs (break the line at longer gaps)
 * band:    number | null  → shaded ±band around zero
 * zero:    draw the 0 line
 * markers: [{ t, label }]  → dashed vertical lines (e.g. "Sensor changed"); markerLabel names them in the legend
 * domain:  { x: [t0, t1], y: [lo, hi] } to share scales across small multiples
 * compact: small-multiple size (fewer ticks, no readout)
 * refLine: { v, label } → dashed horizontal limit line (e.g. memory limit)
 */
export default function TrendLine({ series, unit = '', band = null, zero = false, markers = [], markerLabel = 'Sensor changed', alertLabel = 'Out of tolerance', domain = null, compact = false, height, refLine = null }) {
  const [box, W] = useWidth(compact ? 260 : 600);
  const [active, setActive] = useState(null);   // { si, i }
  const all = series.flatMap(s => s.points);
  if (all.length === 0) return <div ref={box} className="text-[12px] text-text-light py-4">No values in this period.</div>;

  const H = height ?? (compact ? 130 : 190);
  const L = compact ? 34 : 44, R = 8, T = compact ? 8 : 12, B = 20;
  let [t0, t1] = domain?.x ?? [Math.min(...all.map(p => p.t)), Math.max(...all.map(p => p.t))];
  if (t1 - t0 < 86400000) { t0 -= 43200000; t1 += 43200000; }
  let lo, hi;
  if (domain?.y) [lo, hi] = domain.y;
  else {
    [lo, hi] = robustRange(all.map(p => p.v));
    const extra = [...(zero ? [0] : []), ...(band != null ? [band, -band] : []), ...(refLine ? [refLine.v] : [])];
    lo = Math.min(lo, ...extra); hi = Math.max(hi, ...extra);
    if (hi - lo < 1e-9) { hi += Math.abs(hi) * 0.1 || 1; lo -= Math.abs(lo) * 0.1 || 1; }
    const pad = (hi - lo) * 0.12; lo -= pad; hi += pad;
  }
  const x = t => L + ((t - t0) / (t1 - t0)) * (W - L - R);
  const yRaw = v => T + ((hi - v) / (hi - lo)) * (H - T - B);
  const y = v => Math.min(H - B, Math.max(T, yRaw(v)));   // off-scale values sit at the edge
  const off = v => v > hi || v < lo;
  const yTicks = niceTicks(lo, hi, 4).filter(v => v >= lo && v <= hi);
  const xTickCount = Math.max(2, Math.min(compact ? 2 : 6, Math.floor((W - L) / 90)));
  const xTicks = Array.from({ length: xTickCount }, (_, i) => t0 + (i / (xTickCount - 1)) * (t1 - t0));

  const sel = active ? series[active.si].points[active.i] : null;
  const last = series[0].points.reduce((a, b) => (b.t >= a.t ? b : a), series[0].points[0]);
  const readout = sel ?? last;

  return (
    <div ref={box}>
      {!compact && (
        <div className="text-[11px] text-text-light mb-1 min-h-[16px]" aria-live="polite">
          <span className="font-semibold text-text-dark">{fmtDay(readout.t)}</span>
          {series.map(s => {
            const p = s.points.find(q => q.t === readout.t);
            return p ? <span key={s.key}> · {s.label} <span className="font-semibold text-text-dark">{num(p.v)}{unit && ` ${unit}`}</span></span> : null;
          })}
          {readout.note && <span> · {readout.note}</span>}
          {!sel && <span> (latest)</span>}
        </div>
      )}
      <svg width={W} height={H} viewBox={`0 0 ${W} ${H}`} className="block" role="img" onMouseLeave={() => setActive(null)}
        aria-label={`${series.map(s => s.label).join(' and ')} over time${unit ? ` in ${unit}` : ''}, ${all.length} values`}>
        {band != null && <rect x={L} width={W - L - R} y={y(band)} height={Math.max(0, y(-band) - y(band))} fill="#E8F5E9" />}
        {yTicks.map(v => (
          <g key={v}>
            <line x1={L} x2={W - R} y1={y(v)} y2={y(v)} stroke={GRID} strokeWidth="1" />
            <text x={L - 6} y={y(v) + 3} textAnchor="end" fontSize="10" fill={INK2}>{num(v)}</text>
          </g>
        ))}
        {zero && lo < 0 && hi > 0 && <line x1={L} x2={W - R} y1={y(0)} y2={y(0)} stroke={AXIS} strokeWidth="1" />}
        <line x1={L} x2={W - R} y1={H - B} y2={H - B} stroke={AXIS} strokeWidth="1" />
        {xTicks.map((t, i) => (
          <text key={i} x={x(t)} y={H - 6} fontSize="10" fill={INK2}
            textAnchor={i === 0 ? 'start' : i === xTicks.length - 1 ? 'end' : 'middle'}>{t1 - t0 < 3 * 86400000 ? fmtTime(t) : fmtDay(t)}</text>
        ))}
        {band != null && !compact && (
          <text x={W - R - 2} y={y(band) - 3} textAnchor="end" fontSize="10" fill={INK2}>±{num(band)} tolerance</text>
        )}
        {refLine && (
          <g>
            <line x1={L} x2={W - R} y1={y(refLine.v)} y2={y(refLine.v)} stroke={INK2} strokeWidth="1.5" strokeDasharray="6 4" />
            {!compact && <text x={W - R - 2} y={y(refLine.v) - 3} textAnchor="end" fontSize="10" fill={INK2}>{refLine.label} {num(refLine.v)}{unit && ` ${unit}`}</text>}
          </g>
        )}
        {markers.filter(m => m.t >= t0 && m.t <= t1).map((m, i) => (
          <g key={i}>
            <line x1={x(m.t)} x2={x(m.t)} y1={T} y2={H - B} stroke={INK2} strokeWidth="1.5" strokeDasharray="6 4" />
            {!compact && <text x={x(m.t) + 4} y={T + 9} fontSize="10" fill={INK2}>{m.label}</text>}
            <title>{m.label}</title>
          </g>
        ))}
        {series.map(s => {
          const pts = [...s.points].sort((a, b) => a.t - b.t);
          const d = pts.map((p, i) => `${i && !(s.gapMs && p.t - pts[i - 1].t > s.gapMs) ? 'L' : 'M'}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`).join(' ');
          return (
            <g key={s.key}>
              <path d={d} fill="none" stroke={s.color} strokeWidth="2" strokeLinejoin="round" strokeLinecap="round" />
              {pts.map((p, i) => (
                off(p.v)
                  ? <path key={i} d={p.v > hi ? `M${x(p.t) - 5},${y(p.v) + 7} L${x(p.t) + 5},${y(p.v) + 7} L${x(p.t)},${y(p.v)} Z` : `M${x(p.t) - 5},${y(p.v) - 7} L${x(p.t) + 5},${y(p.v) - 7} L${x(p.t)},${y(p.v)} Z`}
                      fill="#fff" stroke={p.alert ? ALERT : s.color} strokeWidth="1.5"><title>{`Off scale: ${num(p.v)}${unit ? ` ${unit}` : ''}`}</title></path>
                  : s.dots === false && !p.alert ? null
                  : <circle key={i} cx={x(p.t)} cy={y(p.v)} r={compact ? 3 : 4}
                      fill={p.alert ? ALERT : s.hollow ? '#fff' : s.color} stroke={s.hollow ? s.color : '#fff'} strokeWidth="2" />
              ))}
            </g>
          );
        })}
        {!compact && series.map((s, si) => [...s.points].sort((a, b) => a.t - b.t).map((p, i) => (
          <circle key={`${si}:${i}`} cx={x(p.t)} cy={y(p.v)} r="12" fill="transparent" tabIndex={0}
            aria-label={`${fmtDay(p.t)}: ${s.label} ${num(p.v)}${unit ? ` ${unit}` : ''}${p.note ? `, ${p.note}` : ''}`}
            onMouseEnter={() => setActive({ si, i: s.points.indexOf(p) })} onFocus={() => setActive({ si, i: s.points.indexOf(p) })}
            onBlur={() => setActive(null)} onClick={() => setActive({ si, i: s.points.indexOf(p) })} />
        )))}
      </svg>
      {!compact && (series.length > 1 || all.some(p => p.alert) || all.some(p => off(p.v)) || markers.length > 0) && (
        <div className="flex flex-wrap gap-x-3 text-[11px] text-text-light mt-1">
          {series.length > 1 && series.map(s => (
            <span key={s.key} className="flex items-center gap-1">
              <svg width="16" height="8" aria-hidden="true"><line x1="0" x2="16" y1="4" y2="4" stroke={s.color} strokeWidth="2" /><circle cx="8" cy="4" r="3" fill={s.hollow ? '#fff' : s.color} stroke={s.color} strokeWidth="1.5" /></svg>
              {s.label}
            </span>
          ))}
          {all.some(p => off(p.v)) && <span className="flex items-center gap-1"><svg width="10" height="9" aria-hidden="true"><path d="M1,8 L9,8 L5,1 Z" fill="#fff" stroke={INK2} strokeWidth="1.5" /></svg>Off scale (value in readout and table)</span>}
          {all.some(p => p.alert) && <span className="flex items-center gap-1"><span className="inline-block w-2 h-2 rounded-full" style={{ background: ALERT }} />{alertLabel}</span>}
          {markers.length > 0 && <span className="flex items-center gap-1"><svg width="14" height="10" aria-hidden="true"><line x1="7" x2="7" y1="0" y2="10" stroke={INK2} strokeWidth="1.5" strokeDasharray="3 2" /></svg>{markerLabel}</span>}
        </div>
      )}
    </div>
  );
}
