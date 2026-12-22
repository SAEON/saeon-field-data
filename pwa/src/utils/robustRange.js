// Range that ignores far-off values (beyond 3 × the spread around the middle half), so one bad entry
// can't flatten everything else. Far-off values are drawn at the edge, marked off scale.
export function robustRange(values) {
  const v = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (v.length === 0) return [0, 1];
  if (v.length < 5) return [v[0], v[v.length - 1]];
  const q = f => v[Math.floor(f * (v.length - 1))];
  // spread never counts as less than half the typical value: only gross entry errors (e.g. 588 V on a 13 V battery) go off scale
  // mostly zero (e.g. % of readings missing, casing difference): every non-zero value is the story, so show them all
  if (q(0.25) === 0 && q(0.75) === 0) return [v[0], v[v.length - 1]];
  const q1 = q(0.25), q3 = q(0.75), iqr = Math.max(q3 - q1, Math.abs(q(0.5)) * 0.5, 1e-6);
  const lo = q1 - 3 * iqr, hi = q3 + 3 * iqr;
  const inside = v.filter(x => x >= lo && x <= hi);
  return [inside[0], inside[inside.length - 1]];
}
