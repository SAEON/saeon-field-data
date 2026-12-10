// Readable labels for the things waiting in the outbox (shared by the Queue screens).
import { parseMaintType, maintFieldLabel } from './sensorMaintenance.js';

const READING_META = {
  dipper_depth:           { label: 'Dipper depth',          unit: 'm'  },
  dipper_time:            { label: 'Time of measurement',   unit: ''   },
  dipper_not_taken:       { label: 'No dipper reading',     unit: ''   },
  file_downloaded:        { label: 'File downloaded',       unit: ''   },
  water_colour:           { label: 'Water colour',          unit: ''   },
  battery_voltage:        { label: 'Battery level',         unit: '%'  },
  overall_site_condition: { label: 'Site condition',        unit: ''   },
  gauge_condition:        { label: 'Gauge condition',       unit: ''   },
  gauge_reading:          { label: 'Gauge reading',         unit: 'mm' },
  last_emptied:           { label: 'Gauge last checked',    unit: ''   },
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
};

// State → visual style (color bar on card left edge carries the state meaning — no emojis)

const OP_LABEL = {
  visit_create:  'Start visit',
  visit_update:  'Visit details',
  instrument:    'Instrument record',
  calibration:   'Calibration check',
  sensor_change: 'Sensor change',
  upload:        'Logger file',
  submit:        'Submit visit',
  abandon:       'Abandon visit',
};

export function readingLabel(type) {
  const maint = parseMaintType(type);
  return READING_META[type]?.label
    || (maint ? `Sensor #${maint.sensorId} — ${maintFieldLabel(maint.key)}` : (type?.replace(/_/g, ' ') || '—'));
}

export function opLabel(op) {
  if (op.type === 'reading')        return readingLabel(op.payload?.reading_type);
  if (op.type === 'reading_delete') return `Remove: ${readingLabel(op.payload?.reading_type)}`;
  return OP_LABEL[op.type] || op.type;
}

export function opDetail(op) {
  if (op.type === 'reading')     return readingValue(op.payload || {});
  if (op.type === 'upload')      return op.payload?.name || '';
  if (op.type === 'calibration') return [op.payload?.parameter, op.payload?.calibration_date].filter(Boolean).join(' · ');
  if (op.type === 'sensor_change') return op.payload?.mode === 'decommission' ? 'Decommission' : 'New sensor';
  if (op.type === 'visit_create') return 'Registers the visit with the server first';
  if (op.type === 'submit')      return 'Sends when every change above has synced';
  return '';
}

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

function readingValue(payload) {
  if (payload.value_numeric != null) {
    const meta = READING_META[payload.reading_type];
    // A logger's battery is always a percentage, even on changes queued with the unit "V"
    const unit = payload.reading_type === 'battery_voltage' ? '%' : (payload.unit || meta?.unit || '');
    return unit ? `${payload.value_numeric} ${unit}` : String(payload.value_numeric);
  }
  if (payload.value_text) return formatIfDate(payload.value_text);
  return payload.value_text || '—';
}

// ── Main component ────────────────────────────────────────────────────────────
