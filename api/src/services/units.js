'use strict';
// Pressure from a file is stored in the unit of the FDS phenomenon it maps to (met pressure is hPa, barologgers kPa),
// whatever unit the logger program writes. The column's unit comes from the file's units row.

const HPA_PER = { hpa: 1, mbar: 1, mb: 1, millibar: 1, kpa: 10, pa: 0.01, bar: 1000, psi: 68.9476, inhg: 33.8639, mmhg: 1.33322 };
const unitKey = u => String(u ?? '').trim().toLowerCase().replace(/\s+/g, '');
const hpaPer  = u => HPA_PER[unitKey(u)] ?? null;
const round   = v => Math.round(v * 1e6) / 1e6;

// Atmospheric pressure is never under 200 hPa or over 200 kPa at a station, so its size tells the unit when the file doesn't
const ATMOSPHERIC = /^(pressure_atm|baro_pressure)/;

// How a column's values are converted, or null when they are stored as they are.
// Returns { convert(v) → v, note: { from, to, by }, used } — used turns true once a value was actually changed.
function pressureConversion(columnUnit, phenomenon) {
  const to = phenomenon ? hpaPer(phenomenon.unit) : null;
  if (!to) return null;                                   // not a pressure phenomenon
  const from = hpaPer(columnUnit);
  if (from) {
    if (from === to) return null;
    const k = from / to;
    const c = { note: { from: columnUnit, to: phenomenon.unit, by: 'unit' }, used: false };
    c.convert = v => { c.used = true; return round(v * k); };
    return c;
  }
  if (!ATMOSPHERIC.test(phenomenon.name)) return null;    // unknown unit on a vapour pressure: stored as it is
  // Unknown unit: go by size. In an hPa field a value under 200 is kPa; in a kPa field a value over 200 is hPa.
  const toHpa = unitKey(phenomenon.unit) !== 'kpa';
  const c = { note: { from: columnUnit || '(none)', to: phenomenon.unit, by: 'size' }, used: false };
  c.convert = v => {
    if (toHpa ? Math.abs(v) >= 200 : Math.abs(v) <= 200) return v;
    c.used = true;
    return round(toHpa ? v * 10 : v / 10);
  };
  return c;
}

// The file's note: which columns were converted
const conversionNotes = cols => cols.filter(c => c.conv?.used).map(c => ({ column: c.name, ...c.conv.note }));

// A logger value is a number only when the whole of it is one: a time such as "2026-05-02 14:20:00" (time of the
// maximum) stays text, where parseFloat would keep only the year
const NUMBER = /^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/;
const numberOrNull = raw => (NUMBER.test(raw) ? Number(raw) : null);

module.exports = { pressureConversion, conversionNotes, hpaPer, numberOrNull };
