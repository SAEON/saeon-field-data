// After a file is uploaded or replaced, the server reads it in the background and then, for rainfall and
// groundwater stations, runs the station's calculation. Poll the visit until that is finished so the screen shows the real outcome.
import { getVisitDetail } from '../services/api.js';
import { CALCULATION } from './calculation.js';

const hasCalculation = family => !!CALCULATION[family];

const INTERVAL_MS = 3000;
const LIMIT_MS    = 3 * 60 * 1000;

// Returns 'ok' | 'failed' | 'pending' (still being processed), or null if the file is not on the visit.
export function fileOutcome(file, family) {
  if (!file) return null;
  if (file.parse_status === 'error') return 'failed';
  if (file.parse_status !== 'parsed') return 'pending';
  if (!hasCalculation(family)) return 'ok';   // met: reading the file is the whole job
  if (file.rainfall_status === 'error') return 'failed';
  return file.rainfall_status === 'done' ? 'ok' : 'pending';
}

// Resolves to { outcome: 'ok' | 'failed' | 'timeout' | 'gone', file }. onUpdate(visit) is called after every check.
export async function waitForFile({ visitId, fileId, family, onUpdate, isCancelled = () => false }) {
  const started = Date.now();
  for (;;) {
    await new Promise(r => setTimeout(r, INTERVAL_MS));
    if (isCancelled()) return { outcome: 'cancelled' };
    let visit;
    try { visit = await getVisitDetail(visitId); } catch { visit = null; }   // weak signal: keep trying until the limit
    if (visit) {
      onUpdate?.(visit);
      const file    = (visit.files || []).find(f => f.id === fileId);
      const outcome = fileOutcome(file, family ?? visit.data_family);
      if (outcome === null) return { outcome: 'gone' };
      if (outcome !== 'pending') return { outcome, file };
    }
    if (Date.now() - started > LIMIT_MS) return { outcome: 'timeout' };
  }
}
