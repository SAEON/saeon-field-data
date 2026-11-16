import { useState, useEffect } from 'react';
import { calibrationSensorIdentity, sensorIdentity } from '../utils/sensorIdentity.js';
import { offsetText } from '../utils/calibration.js';
import { getStationCalibrationHistory, getCalibrationReview } from '../services/api.js';

// ── Calibration history panel (met stations) ──────────────────────────────────

const CAL_PARAM_UNIT = { temperature: '°C', humidity: '%', pressure: ' hPa' };

const CAL_ACTION_LABEL = { passed: 'Passed', offset_applied: 'Offset applied', raw_kept: 'Raw values kept', replace_sensor: 'Replace sensor' };

export default function CalibrationHistoryPanel({ stationId }) {
  const [records, setRecords] = useState(null);
  const [review,  setReview]  = useState([]);
  const [error,   setError]   = useState(null);

  useEffect(() => {
    getStationCalibrationHistory(stationId)
      .then(setRecords)
      .catch(() => setError('Failed to load calibration history'));
    getCalibrationReview(stationId).then(setReview).catch(() => {});
  }, [stationId]);

  if (error)   return <div className="text-[11px] text-error px-3 py-2">{error}</div>;
  if (!records) return <div className="text-[11px] text-text-light px-3 py-2">Loading…</div>;
  if (records.length === 0) return <div className="text-[11px] text-text-light px-3 py-2">No calibration checks recorded yet.</div>;

  return (
    <>
    {review.length > 0 && (
      <div className="rounded-lg px-3 py-2 mt-2" style={{ border: '1px solid var(--color-border)', background: 'var(--color-surface)' }}>
        <div className="text-[10px] font-medium text-text-light mb-1">Review recommended</div>
        {review.map(f => (
          <div key={`${f.station_sensor_id}:${f.parameter}`} className="text-[11px] text-text-dark py-0.5">
            <span className="font-medium">{f.sensor_label}</span>
            {sensorIdentity(f) && <span className="text-text-light"> ({sensorIdentity(f)})</span>}
            <span className="capitalize text-text-light"> · {f.parameter}</span> — {f.reason}
          </div>
        ))}
      </div>
    )}
    <div className="rounded-lg overflow-hidden mt-2" style={{ border: '1px solid var(--color-border)' }}>
      {records.map((r, i) => {
        const unit      = CAL_PARAM_UNIT[r.parameter] ?? '';
        const outcomeLabel = CAL_ACTION_LABEL[r.action_taken] ?? (r.within_tolerance === false ? 'Out of tolerance' : 'Passed');
        const calDate = r.calibration_date
          ? new Date(r.calibration_date).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short', year: 'numeric' })
          : '—';
        return (
          <div key={r.id} className="px-3 py-2 border-b border-border last:border-0"
            style={{ background: i % 2 === 0 ? 'transparent' : 'var(--color-surface)' }}>
            <div className="flex items-center justify-between gap-2">
              <div className="min-w-0">
                <span className="text-[11px] font-medium text-text-dark">{r.sensor_label}</span>
                <span className="text-[10px] text-text-light ml-1.5 capitalize">{r.parameter}</span>
                {calibrationSensorIdentity(r) && <span className="text-[10px] text-text-light ml-1.5">{calibrationSensorIdentity(r)}</span>}
              </div>
              <span className="text-[10px] font-medium shrink-0 px-1.5 py-0.5 rounded-full"
                style={{ background: 'var(--color-surface-dark)', color: 'var(--color-text-med)' }}>
                {outcomeLabel}
              </span>
            </div>
            <div className="text-[10px] text-text-light mt-0.5 flex flex-wrap gap-x-2">
              {r.as_found_error != null && (
                <span>Error: {r.as_found_error >= 0 ? '+' : ''}{Number(r.as_found_error).toFixed(3)}{unit}</span>
              )}
              {r.raw_error != null && r.offset_before != null && Number(r.offset_before) !== 0 && (
                <span>Without offset: {r.raw_error >= 0 ? '+' : ''}{Number(r.raw_error).toFixed(3)}{unit}</span>
              )}
              {offsetText(r, unit) && <span>{offsetText(r, unit)}</span>}
              <span>{r.kit_label} {r.transfer_std_model} (S/N: {r.transfer_std_serial})</span>
            </div>
            <div className="text-[10px] text-text-light mt-0.5">
              {calDate}
              {r.technician_name && <span className="ml-1">· <span className="font-medium text-text-dark">{r.technician_name}</span></span>}
            </div>
            {r.remarks && (
              <div className="text-[10px] mt-0.5 italic" style={{ color: '#E53935' }}>Remarks: {r.remarks}</div>
            )}
          </div>
        );
      })}
    </div>
    </>
  );
}
