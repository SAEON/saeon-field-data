// Wrong-station check in the app: read the logger serial from the start of a file and compare it with the
// station's earlier files, so the technician is asked before uploading (also offline).
// Copy of readIdentity() and decide() in api/src/services/fileIdentity.js. Keep the two copies the same.

export const MISMATCH_LEAD = 'Wrong station?';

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
export function readIdentity(format, head) {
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
export function decide(file, station, known) {
  if (!file?.serial) return { status: 'no_history', reasons: [], message: null };
  const group = formatGroup(file.format);
  const latestFirst = (a, b) => new Date(b.last_at) - new Date(a.last_at);
  const same     = (known || []).filter(k => formatGroup(k.file_format) === group);
  const bySerial = same.filter(k => String(k.serial) === String(file.serial)).sort(latestFirst);
  const here     = same.filter(k => k.station_id === station.id).sort(latestFirst);
  const reasons  = [];

  if (bySerial.length && bySerial[0].station_id !== station.id) {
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

// Logger file type from the file name and its first line (as the API detects it)
export function formatOf(name, head) {
  const ext = String(name || '').split('.').pop().toLowerCase();
  if (ext === 'xle') return 'solinst_xle';
  if (ext === 'dat') return 'campbell_toa5';
  if (ext === 'csv') {
    if (String(head || '').includes('# Citation link:') || /(?:^|\n)Timestamp,/i.test(String(head || '').slice(0, 512))) return 'saeon_stom';
    return 'hobo_csv';
  }
  return null;
}

// Check a picked file against the saved copy of logger identities ({ loggers, stations }). Returns null when
// nothing can be checked (no saved copy, or no logger serial in the file).
export async function checkPickedFile(raw, stationId, identities) {
  if (!identities?.loggers) return null;
  let head = '';
  try { head = await raw.slice(0, 16384).text(); } catch { return null; }
  const format = formatOf(raw.name, head);
  const file   = readIdentity(format, head);
  if (!file?.serial) return null;
  const serialNo = (identities.stations || []).find(s => s.id === stationId)?.serial_no || null;
  return decide({ ...file, format }, { id: stationId, serial_no: serialNo }, identities.loggers);
}
