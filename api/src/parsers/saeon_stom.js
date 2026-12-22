'use strict';
const readline = require('readline');
const fs       = require('fs');
const { pressureConversion, conversionNotes, numberOrNull } = require('../services/units');

const PHEN_NAME_MAP = {
  'humid_rel':        'humid_rel_avg',
  'humid_rel_avg':    'humid_rel_avg',
  'rh_avg':           'humid_rel_avg',
  'rad_solar_avg':    'rad_short_in_avg',
  'solar_rad_avg':    'rad_short_in_avg',
  'rain_tot':         'rain_tot',
  'temp_air_avg':     'temp_air_avg',
  'temp_air_min':     'temp_air_min',
  'temp_air_max':     'temp_air_max',
  'air_temp_avg':     'temp_air_avg',
  'air_temp_min':     'temp_air_min',
  'air_temp_max':     'temp_air_max',
  'wind_dir_avg':     'wind_dir_avg',
  'wind_speed_avg':   'wind_speed_avg',
  'wind_speed_max':   'wind_speed_max',
  'atm_press_avg':    'pressure_atm_avg',
  'atm_pressure_avg': 'pressure_atm_avg',
  'pressure_atm_avg': 'pressure_atm_avg',
};

function splitCsvLine(line) {
  const fields = [];
  let cur = '', inQ = false;
  for (const ch of line) {
    if (ch === '"') { inQ = !inQ; continue; }
    if (ch === ',' && !inQ) { fields.push(cur.trim()); cur = ''; continue; }
    cur += ch;
  }
  fields.push(cur.trim());
  return fields;
}

function parseStomDate(raw) {
  const s = raw.replace(/"/g, '').trim();
  const m = s.match(/^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/);
  if (m) {
    const [, yr, mo, dy, hr, mn, sc] = m;
    return new Date(Date.UTC(+yr, +mo - 1, +dy, +hr, +mn, +sc));
  }
  throw new Error(`Unrecognised STOM timestamp: "${s}"`);
}

function readHeaderLine(filePath) {
  return new Promise((resolve, reject) => {
    const rl = readline.createInterface({ input: fs.createReadStream(filePath), crlfDelay: Infinity });
    let found = false;
    rl.on('line', line => {
      if (found) return;
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith('#')) {
        found = true;
        rl.close();
        resolve(line);
      }
    });
    rl.on('close', () => { if (!found) resolve(null); });
    rl.on('error', reject);
  });
}

module.exports = async function parseSaeonStom(filePath, { extraMappings = {}, standardNames = {}, phenomena = null } = {}) {
  const headerLine = await readHeaderLine(filePath);
  if (!headerLine) throw new Error('STOM file: no header row found');

  const headerRow = splitCsvLine(headerLine);
  const tsIdx = headerRow.findIndex(h => h.toLowerCase() === 'timestamp');
  if (tsIdx === -1) throw new Error('STOM file: no TIMESTAMP column');

  const unmappedColumns = [];
  const cols = [];
  for (let i = 0; i < headerRow.length; i++) {
    if (i === tsIdx) continue;
    const name = headerRow[i].trim();
    if (!name || name.toUpperCase() === 'RECORD') continue;
    const key      = name.toLowerCase();
    // A mapping someone chose in Pheno wins; then a column already named with an FDS standard name; then the built-in list
    const phenName = extraMappings[key] || standardNames[key] || PHEN_NAME_MAP[key] || null;
    if (phenName) {
      // no unit until the units row (if the file has one); pressure is stored in the FDS phenomenon's unit
      cols.push({ index: i, name, phenName, conv: phenomena ? pressureConversion('', phenomena[phenName]) : null });
    } else {
      unmappedColumns.push({ name });
    }
  }

  async function* stream() {
    const rl = readline.createInterface({
      input:     fs.createReadStream(filePath),
      crlfDelay: Infinity,
    });

    let phase = 'comments';

    for await (const line of rl) {
      const trimmed = line.trim();
      if (!trimmed) continue;

      // Skip comment lines and the header row (already parsed above)
      if (phase === 'comments') {
        if (trimmed.startsWith('#')) continue;
        phase = 'units_check';
        continue; // this is the header line — skip it
      }

      if (phase === 'units_check') {
        const fields = splitCsvLine(line);
        if (fields[tsIdx] === '' || fields[tsIdx].toLowerCase() === 'unit') {
          if (phenomena) for (const col of cols) col.conv = pressureConversion(fields[col.index] || '', phenomena[col.phenName]);
          phase = 'data';
          continue;
        }
        phase = 'data';
      }

      const fields = splitCsvLine(line);
      if (fields.length < 2) continue;

      let measuredAt;
      try {
        measuredAt = parseStomDate(fields[tsIdx]);
        if (isNaN(measuredAt.getTime())) continue;
      } catch (e) { continue; }

      const rowMeasurements = [];
      for (const col of cols) {
        const raw = (fields[col.index] !== undefined ? fields[col.index] : '')
          .replace(/"/g, '').trim();
        if (raw === '' || raw === 'NA' || raw === 'NaN') continue;
        const num = numberOrNull(raw);
        rowMeasurements.push({
          phenomenon_name: col.phenName,
          measured_at:     measuredAt,
          value_numeric:   num == null ? null : col.conv ? col.conv.convert(num) : num,
          value_text:      num == null ? raw : null,
          is_interference: false,
        });
      }
      if (rowMeasurements.length > 0) yield rowMeasurements;
    }
  }

  const _metadata = { unmappedColumns };
  // filled in as the rows are read: the pressure columns whose values were converted
  Object.defineProperty(_metadata, 'unitConversions', { enumerable: true, get: () => conversionNotes(cols) });
  return { streamName: 'raw_stom', stream: stream(), _metadata };
};

module.exports.streaming = true;
module.exports.PHEN_NAME_MAP = PHEN_NAME_MAP;
