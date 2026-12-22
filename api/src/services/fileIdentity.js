// Wrong-station check: does an uploaded logger file belong to the station it is being uploaded to?
// readIdentity() and decide() are copied in pwa/src/utils/fileIdentity.js so the app can ask before
// uploading (also offline). Keep the two copies the same.

const db = require('../db/queries');

const MISMATCH_LEAD = 'Wrong station?';

// HOBO binary and HOBO CSV files come from the same loggers
const formatGroup = format => (format === 'hobo_binary' ? 'hobo_csv' : format);

function splitCsvLine(line) {
  const out = [];
  let cur = '', inQ = false;
  for (const ch of line) {
    if (ch === '"') inQ = !inQ;
    else if (ch === ',' && !inQ) { out.push(cur.trim()); cur = ''; }
    else cur += ch;
  }
  out.push(cur.trim());
  return out;
}

// The logger serial and name written in the start of the file ({ serial, label }), or null if the file has none.
function readIdentity(format, head) {
  const text = String(head || '').replace(/^\uFEFF/, '');
  if (format === 'campbell_toa5') {
    const f = splitCsvLine(text.split(/\r?\n/)[0] || '');
    if (f[0] !== 'TOA5') return null;
    return { serial: f[3] || null, label: f[1] || null };
  }
  if (format === 'hobo_csv') {
    const lines  = text.split(/\r?\n/);
    const header = lines.slice(0, 3).find(l => /date|time/i.test(l)) || '';
    const m = header.match(/LGR\s+S\/N:\s*(\d+)/i) || header.match(/#(\d+)/);
    if (!m) return null;
    const title = text.match(/Plot Title:\s*([^"\r\n]+)/i);
    return { serial: m[1], label: title ? title[1].trim() : null };
  }
  if (format === 'solinst_xle') {
    const tag = name => (text.match(new RegExp(`<${name}>\\s*([^<]*?)\\s*</${name}>`)) || [])[1] || null;
    const serial = tag('Serial_number');
    return serial ? { serial, label: tag('Project_ID') } : null;
  }
  return null;
}

const describe = (serial, label) => (label ? `${serial} (${label})` : String(serial));

// file: { format, serial, label }. station: { id, serial_no }.
// known: one row per station + logger seen on files FDS accepted:
//   { station_id, station_name, file_format, serial, label, last_at }
// Returns { status: 'ok' | 'no_history' | 'mismatch', reasons: [], message }.
function decide(file, station, known) {
  if (!file?.serial) return { status: 'no_history', reasons: [], message: null };
  const group = formatGroup(file.format);
  const latestFirst = (a, b) => new Date(b.last_at) - new Date(a.last_at);
  const same     = (known || []).filter(k => formatGroup(k.file_format) === group);
  const bySerial = same.filter(k => String(k.serial) === String(file.serial)).sort(latestFirst);
  const here     = same.filter(k => k.station_id === station.id).sort(latestFirst);
  const reasons  = [];

  // The station's registered logger (e.g. a logger swap recorded at a visit) is never "another station"
  const registered = station.serial_no && String(station.serial_no).trim() === String(file.serial);
  if (registered) {
    // no reason to hold it
  } else if (bySerial.length && bySerial[0].station_id !== station.id) {
    reasons.push(`Logger ${describe(file.serial, file.label)} was last used at ${bySerial[0].station_name}.`);
  } else if (!bySerial.length) {
    if (here.length) {
      reasons.push(`This station uses logger ${describe(here[0].serial, here[0].label)}. This file: ${describe(file.serial, file.label)}.`);
    } else if (station.serial_no && String(station.serial_no).trim() !== String(file.serial)) {
      reasons.push(`Registered logger: ${String(station.serial_no).trim()}. This file: ${describe(file.serial, file.label)}.`);
    }
  }

  if (reasons.length) return { status: 'mismatch', reasons, message: `${MISMATCH_LEAD} ${reasons.join(' ')}` };
  return { status: bySerial.length || here.length ? 'ok' : 'no_history', reasons: [], message: null };
}

// Upload / Replace: compare the file's header with the station's history. Reads only the start of the buffer.
async function checkUpload({ format, buffer, stationId, excludeFileId = null }) {
  const file = readIdentity(format, buffer.subarray(0, 16384).toString('utf8'));
  if (!file?.serial) return { status: 'no_history', reasons: [], message: null, file };
  const station = await db.getStationById(stationId);
  const known   = await db.getLoggerIdentities({ stationId, serial: file.serial, excludeFileId });
  return { ...decide({ ...file, format }, station || { id: stationId }, known), file };
}

// Values check, before a new file changes any data: compare the file's values with what FDS already holds
// at the same times (other files on the same stream). rows: the parser's measurements in the stored period.
// Values are compared per timestamp whatever variable they are stored under, so a column that was renamed or
// re-mapped since the older file was read does not count as different. Zeros are skipped (rain, calm wind:
// they match at any station). A re-download from the same logger matches about 100%.
const MAX_TIMES   = 50;    // timestamps compared
const MIN_PAIRS   = 10;    // fewer pairs than this: no verdict
const MIN_MATCH   = 0.8;   // share of stored values that must be found in the file
const closeEnough = (a, b) => Math.abs(a - b) <= 0.001 + 0.001 * Math.abs(b);

async function checkOverlap({ streamId, fileId, rows }) {
  const fileValues = new Map();   // ms → [values]
  for (const m of rows) {
    if (m.is_interference || m.value_numeric == null) continue;
    const ms = new Date(m.measured_at).getTime();
    const v  = Number(m.value_numeric);
    if (Number.isNaN(ms) || Number.isNaN(v)) continue;
    if (!fileValues.has(ms)) fileValues.set(ms, []);
    fileValues.get(ms).push(v);
  }
  if (fileValues.size === 0) return { mismatch: false };

  const stored = await db.getStoredValuesAt(streamId, fileId, [...fileValues.keys()].map(t => new Date(t)));
  const useful = stored.filter(r => Number(r.value_numeric) !== 0);
  if (useful.length === 0) return { mismatch: false };

  // The latest MAX_TIMES timestamps that FDS holds
  const keep = new Set([...new Set(useful.map(r => new Date(r.measured_at).getTime()))].sort((a, b) => b - a).slice(0, MAX_TIMES));
  let pairs = 0, matches = 0;
  for (const r of useful) {
    const ms = new Date(r.measured_at).getTime();
    if (!keep.has(ms)) continue;
    const b = Number(r.value_numeric);
    pairs++;
    if (fileValues.get(ms).some(a => closeEnough(a, b))) matches++;
  }
  const detail = { pairs, matches, times: keep.size };
  if (pairs < MIN_PAIRS || matches >= pairs * MIN_MATCH) return { mismatch: false, detail };
  return {
    mismatch: true,
    detail,
    message: `Wrong station? Values don't match this station's data (${pairs - matches} of ${pairs}).`,
  };
}

module.exports = { readIdentity, decide, checkUpload, checkOverlap, MISMATCH_LEAD };
