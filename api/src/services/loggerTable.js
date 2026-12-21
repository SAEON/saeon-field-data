// Which logger table a met file holds (Campbell .dat TOA5, or SAEON STOM .csv). Only five-minute, 10-minute, hourly
// and daily tables may be uploaded (not Constants, Status, Public and the like). Decided from the time between the
// readings; the table name in the file (TOA5 only) and the file name are a second check. Also: how many files a visit may hold.
// This file is copied in pwa/src/utils/loggerTable.js so the app can check before uploading. Keep the two the same.

const ALLOWED_STEPS = { 5: 'five-minute', 10: '10-minute', 60: 'hourly', 1440: 'daily' };
const SAMPLE_ROWS   = 50;          // readings looked at
const HEAD_BYTES    = 65536;       // start of the file that is read
const MAX_FILES     = { met: 4 };  // per visit; every other station type: DEFAULT_MAX_FILES
const DEFAULT_MAX_FILES = 3;

function maxFilesFor(family) {
  return MAX_FILES[family] || DEFAULT_MAX_FILES;
}

function fileLimitMessage(family, already) {
  const max = maxFilesFor(family);
  return `A visit can have at most ${max} files. This visit already has ${already}.`;
}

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

function stepWords(min) {
  if (min % 1440 === 0) return min === 1440 ? '1 day' : `${min / 1440} days`;
  if (min % 60 === 0)   return min === 60 ? '1 hour' : `${min / 60} hours`;
  if (min < 1)          return `${Math.round(min * 60)} seconds`;
  return min === 1 ? '1 minute' : `${Math.round(min * 100) / 100} minutes`;
}

function tableWords(step) {
  if (step === 'other') return 'a Constants or Status table';
  const words = ALLOWED_STEPS[step] || stepWords(step);
  return `${/^(hourly|8|11|18)/.test(words) ? 'an' : 'a'} ${words} table`;
}

// What a name says about the table: minutes between readings, 'other' (Constants, Status, Public), or null when
// it says nothing or says two different things. Names are free text, so this is only ever a second check.
function stepFromName(name) {
  const tokens = String(name || '')
    .replace(/\.[A-Za-z0-9]{1,4}$/, '')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Za-z])(\d)/g, '$1 $2')
    .replace(/(\d)([A-Za-z])/g, '$1 $2')
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
  const found = new Set();
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i], next = tokens[i + 1] || '';
    const minWord  = /^(m|min|mins|minute|minutes)$/.test(next);
    const hourWord = /^(h|hr|hrs|hour|hours)$/.test(next);
    if (/^\d+$/.test(t) && minWord)       { found.add(+t);      i++; }
    else if (/^\d+$/.test(t) && hourWord) { found.add(+t * 60); i++; }
    else if (t === 'five' && minWord)     { found.add(5);       i++; }
    else if (t === 'ten'  && minWord)     { found.add(10);      i++; }
    else if (/^(hour|hourly|hr|hrs|hours)$/.test(t)) found.add(60);
    else if (/^(day|daily|days)$/.test(t))           found.add(1440);
    else if (/^(const|consts|constant|constants|status|public)$/.test(t)) found.add('other');
  }
  return found.size === 1 ? [...found][0] : null;
}

// SAEON STOM export, detected as the API does: a "# Citation link:" line or a "Timestamp," header near the start
function isStom(text) {
  const start = text.slice(0, 512);
  return start.includes('# Citation link:') || /(?:^|\n)Timestamp,/i.test(start);
}

// Table name and the usual time between readings (minutes) from the start of a TOA5 or STOM file.
// null: neither (e.g. a HOBO file). cut: the text is only the start of the file, so its last line may be incomplete.
function readTable(head, cut) {
  const text  = String(head || '').replace(/^\uFEFF/, '');
  const lines = text.split(/\r?\n/);
  const row0  = splitCsvLine(lines[0] || '');
  let tableName = null, header, rows;
  if ((row0[0] || '').toUpperCase() === 'TOA5') {
    tableName = row0[7] || null;
    header    = lines[1] || '';
    rows      = lines.slice(4);
  } else if (isStom(text)) {
    const at = lines.findIndex(l => l.trim() && !l.trim().startsWith('#'));   // first line after the # notes
    if (at < 0) return { tableName: null, step: null, readings: 0 };
    header = lines[at];
    rows   = lines.slice(at + 1);
  } else {
    return null;
  }
  const tsIdx = splitCsvLine(header).findIndex(n => n.toUpperCase() === 'TIMESTAMP');
  if (cut && rows.length) rows.pop();
  const times = [];
  for (const line of rows) {
    if (times.length > SAMPLE_ROWS) break;
    if (!line.trim() || tsIdx < 0) continue;
    const m = (splitCsvLine(line)[tsIdx] || '').match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)/);
    if (m) times.push(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]) + parseFloat(m[6]) * 1000);
  }
  // The most common gap: a logger that was off for a while leaves one long gap, not a different table
  const counts = new Map();
  for (let i = 1; i < times.length; i++) {
    const gap = (times[i] - times[i - 1]) / 60000;
    if (gap > 0) counts.set(gap, (counts.get(gap) || 0) + 1);
  }
  let step = null, best = 0;
  for (const [gap, n] of counts) if (n > best || (n === best && gap < step)) { step = gap; best = n; }
  return { tableName, step, readings: times.length };
}

// Check one file. Returns { ok: true, step } (step null for files that are not TOA5) or { ok: false, message }.
function checkTable(fileName, head, cut) {
  const table = readTable(head, cut);
  if (!table) return { ok: true, step: null };
  const kinds = 'Only five-minute, 10-minute, hourly and daily tables can be uploaded.';
  if (table.step == null) {
    return { ok: false, message: `This file has too few readings to tell which table it is. ${kinds}` };
  }
  if (!ALLOWED_STEPS[table.step]) {
    return { ok: false, message: `The readings in this file are ${stepWords(table.step)} apart. ${kinds}` };
  }
  // Second check: a name that says another table
  for (const [what, name] of [['table name in the file', table.tableName], ['file name', fileName]]) {
    const named = stepFromName(name);
    if (named != null && named !== table.step) {
      return { ok: false, message: `The readings are ${stepWords(table.step)} apart (${tableWords(table.step)}), but the ${what} "${name}" says ${tableWords(named)}. Check that this is the right file.` };
    }
  }
  return { ok: true, step: table.step };
}

// A second file of the same table on one visit
function sameTableMessage(step, otherName) {
  return `This visit already has ${tableWords(step)} (${otherName}). A visit can have one file per table.`;
}

module.exports = { ALLOWED_STEPS, HEAD_BYTES, maxFilesFor, fileLimitMessage, stepFromName, readTable, checkTable, sameTableMessage };
