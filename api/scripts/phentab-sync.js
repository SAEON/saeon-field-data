#!/usr/bin/env node
'use strict';
// Compare FDS with the SAEON phentab sheet (FinTab standard nomenclature) and optionally bring FDS in line.
//
//   node scripts/phentab-sync.js <standard list> <logger-name sheet>              report only, changes nothing
//   node scripts/phentab-sync.js <standard list> <logger-name sheet> --apply      add missing phenomena, resolve Pending
//                                                       names the sheets cover, correct wrong database mappings
//   ... --apply --reparse                               also re-read the files those names came from
// Each sheet is tab- or comma-separated with a header row. The standard list (phen_name, units, measure ...) defines
// phenomena; the logger-name sheet (uz_phen_name → phen_name) maps logger column names. One sheet with both also works.
//
// Never deletes a phenomenon or a mapping. Sheet names in FDS_NAMES go to the name FDS keeps. Names that need a unit conversion, or that the sheet maps two ways,
// are reported and left for a person. The parser's built-in names (PHEN_NAME_MAP) are only reported: changing
// them is a code change.
require('dotenv').config({ path: require('path').join(__dirname, '../../.env'), quiet: true });
const fs   = require('fs');
const pool = require('../src/db/pool');

const args    = process.argv.slice(2);
const sheetFiles = args.filter(a => !a.startsWith('--'));
const APPLY   = args.includes('--apply');
const REPARSE = args.includes('--reparse');
if (!sheetFiles.length) { console.error('Usage: node scripts/phentab-sync.js <standard list> [<logger-name sheet>] [--apply] [--reparse]'); process.exit(1); }

// Sheet names that FDS keeps under its own name: map to these, never add the sheet name
const FDS_NAMES = {
  temp_dew_point_avg:      'temp_dew_avg',
  pressure_vapour_def_avg: 'pressure_vpd_avg',
  // Temporary: keep these on the names the met charts show
  rad_short_in_avg:        'rad_solar_avg',
  humid_rel:               'humid_rel_avg',
  pressure_atm:            'pressure_atm_avg',
};

// Phenomena that lost a built-in column name: files holding them are re-read so the data moves
const RESPLIT = ['temp_soil_avg'];

// Rows that describe file structure, not measurements
const SKIP_TYPES = new Set(['Timestamp', 'Record identification', 'Interference event']);
const UNIT = {
  deg_c: '°C', pcnt: '%', w_per_m2: 'W/m²', hpa: 'hPa', v: 'V', mm: 'mm', m_per_sec: 'm/s', deg: '°',
  mj_per_m2: 'MJ/m²', mv: 'mV', mins: 'min', cnt: 'count', m: 'm', usec: 'µs', m_sec: 'ms', sec: 's',
  deci_siemens_per_m: 'dS/m', umol_per_mol: 'µmol/mol', mmol_per_mol: 'mmol/mol', mg_per_m3: 'mg/m³',
  g_per_m3: 'g/m³', kg_per_m3: 'kg/m³', umol_per_m2_per_s: 'µmol/m²/s', mg_per_m2_per_s: 'mg/m²/s',
  mm_per_hour: 'mm/h', j_per_m2: 'J/m²', j_per_g: 'J/g', cm: 'cm', dd: '°', m2_per_s2: 'm²/s²',
  kg_per_m_per_s2: 'kg/m/s²', m3_per_m3: 'm³/m³', time: '', desc: '', adim: '', event: '', uid: '',
};
const MEASURES = new Set(['avg', 'cumm', 'event', 'logi', 'max', 'min', 'mode', 'sd', 'smp', 'text', 'tot']);
const VARTYPES = new Set(['chr', 'difftime', 'fac', 'int', 'logi', 'num', 'posix', 'text']);

const blank   = v => !v || ['0', 'na', '#n/a'].includes(String(v).trim().toLowerCase());
const factor  = r => { const n = parseFloat(r.f_convert); return Number.isFinite(n) && n !== 1 ? n : null; };

// ── Read the sheet (tab- or comma-separated, header row as exported from Google Sheets) ──
function readSheet(path) {
  const text  = fs.readFileSync(path, 'utf8').replace(/^﻿/, '');
  const lines = text.split(/\r?\n/).filter(l => l.trim());
  const sep   = lines[0].includes('\t') ? '\t' : ',';
  const split = line => {
    if (sep === '\t') return line.split('\t');
    const out = []; let cur = '', q = false;
    for (const ch of line) {
      if (ch === '"') { q = !q; continue; }
      if (ch === ',' && !q) { out.push(cur); cur = ''; continue; }
      cur += ch;
    }
    out.push(cur); return out;
  };
  const hdr = split(lines[0]).map(h => h.trim());
  for (const need of ['qa', 'phen_name_full', 'phen_type', 'phen_name', 'units', 'measure', 'var_type']) {
    if (!hdr.includes(need)) throw new Error(`Sheet has no "${need}" column`);
  }
  return lines.slice(1).map(l => Object.fromEntries(split(l).map((v, i) => [hdr[i], (v || '').trim()])));
}

function buildStandard(rows) {
  // Names are lower case (the sheets have e.g. temp_air_EC100_avg and temp_air_ec100_avg)
  const valid = rows.filter(r => !blank(r.phen_name) && !SKIP_TYPES.has(r.phen_type))
                    .map(r => ({ ...r, phen_name: r.phen_name.toLowerCase() }))
                    .map(r => FDS_NAMES[r.phen_name] ? { ...r, phen_name: FDS_NAMES[r.phen_name], aliased: true } : r);
  const qa    = r => r.qa.toUpperCase() === 'TRUE';

  // One definition per phen_name: the first QA-checked row, else the first row
  const phenomena = new Map();
  const defConflicts = [];
  for (const r of [...valid.filter(qa), ...valid.filter(r => !qa(r))]) {
    const cur = phenomena.get(r.phen_name);
    if (!cur) { phenomena.set(r.phen_name, r); continue; }
    if (!cur.aliased && !r.aliased && (cur.units !== r.units || cur.measure !== r.measure)) defConflicts.push({ name: r.phen_name, a: `${cur.units}/${cur.measure}`, b: `${r.units}/${r.measure}` });
  }

  // Raw (logger) column name → target. QA-checked rows win; two different targets = ambiguous
  const byRaw = new Map();
  for (const r of valid) {
    if (!r.uz_phen_name) continue;
    const key = r.uz_phen_name.toLowerCase();
    (byRaw.get(key) || byRaw.set(key, []).get(key)).push(r);
  }
  const targets = new Map();
  for (const [key, list] of byRaw) {
    const pool_ = list.some(qa) ? list.filter(qa) : list;
    const names = [...new Set(pool_.map(r => r.phen_name))];
    const facts = [...new Set(pool_.map(r => factor(r)))];
    targets.set(key, names.length === 1
      ? { phen: names[0], factor: facts.length === 1 ? facts[0] : 'mixed' }
      : { ambiguous: names });
  }
  // A standard name used as a column name means itself (or the FDS name kept for it)
  for (const name of phenomena.keys()) if (!targets.has(name.toLowerCase())) targets.set(name.toLowerCase(), { phen: name, factor: null });
  for (const [sheetName, fdsName] of Object.entries(FDS_NAMES)) if (!targets.has(sheetName)) targets.set(sheetName, { phen: fdsName, factor: null });
  return { phenomena, targets, defConflicts };
}

function phenomenonRow(r) {
  const measure  = MEASURES.has(r.measure) ? r.measure : 'smp';
  const varType  = VARTYPES.has(r.var_type) ? r.var_type : 'num';
  const unit     = r.units in UNIT ? UNIT[r.units] : r.units;
  const display  = blank(r.phen_name_full) ? r.phen_name : r.phen_name_full;
  const family   = /rainfall pendant/i.test(r.notes || '') ? 'rainfall' : 'met';
  return [r.phen_name, display, family, unit || '', measure, varType, r.phen_type || null];
}

const table = (rows, cols) => {
  if (!rows.length) { console.log('  (none)'); return; }
  const w = cols.map(c => Math.max(c.length, ...rows.map(r => String(r[c] ?? '').length)));
  console.log('  ' + cols.map((c, i) => c.padEnd(w[i])).join('  '));
  for (const r of rows) console.log('  ' + cols.map((c, i) => String(r[c] ?? '').padEnd(w[i])).join('  '));
};

(async () => {
  // Standard list first, so its QA-checked definitions win over the logger-name sheet's copies
  const { phenomena: std, targets, defConflicts } = buildStandard(sheetFiles.flatMap(readSheet));
  const { PHEN_NAME_MAP } = require('../src/parsers/campbell_toa5');

  const fds = new Map((await pool.query('SELECT id, name FROM phenomena')).rows.map(r => [r.name, r.id]));
  const counts = new Map((await pool.query(
    'SELECT phenomenon_id, COUNT(*)::int n FROM raw_measurements GROUP BY phenomenon_id')).rows.map(r => [r.phenomenon_id, r.n]));
  const maps = (await pool.query(`
    SELECT cnm.id, cnm.raw_name, cnm.status, cnm.uz_measure, p.name AS phen,
           (SELECT COALESCE(array_agg(DISTINCT f), '{}') FROM (
              SELECT file_id AS f FROM column_mapping_files WHERE mapping_id = cnm.id
              UNION SELECT cnm.source_file_id WHERE cnm.source_file_id IS NOT NULL) x) AS file_ids
    FROM column_name_mappings cnm LEFT JOIN phenomena p ON p.id = cnm.phenomenon_id
    ORDER BY cnm.raw_name`)).rows.map(m => ({ ...m, files: m.file_ids.length }));

  const note   = t => t.ambiguous ? `sheet maps two ways: ${t.ambiguous.join(' / ')}`
                    : t.factor === 'mixed' ? 'sheet unit conversion differs by row'
                    : t.factor ? `needs ×${t.factor} unit conversion (FDS cannot convert yet)` : '';
  const usable = t => t && !t.ambiguous && !t.factor;
  // Measure written in the file's header vs the phenomenon's measure (TMx/TMn are times; WVc is a wind vector, not checked)
  const FILE_MEASURE = { avg: 'avg', max: 'max', min: 'min', tot: 'tot', std: 'sd', smp: 'smp', tmx: 'smp', tmn: 'smp' };
  const stdMeasure = name => std.get(name)?.measure;
  const measureClash = m => {
    const fm = (m.uz_measure || '').toLowerCase();
    if (!fm || fm === 'wvc' || !m.t?.phen) return false;
    const want = stdMeasure(m.t.phen); if (!want) return false;
    return FILE_MEASURE[fm] ? FILE_MEASURE[fm] !== want : true;
  };

  // 1. Built-in parser names that disagree with the sheet (used only when no Pheno mapping or standard name applies)
  const builtIn = Object.entries(PHEN_NAME_MAP)
    .map(([raw, cur]) => ({ raw, cur, t: targets.get(raw) }))
    .filter(x => x.t && (x.t.ambiguous || x.t.phen !== x.cur || x.t.factor))
    .map(x => ({ column: x.raw, fds_stores_as: x.cur, sheet_says: x.t.phen || '-', note: note(x.t) }));

  // 2. Database mappings that disagree with the sheet (these win over standard names and the built-in list)
  const wrong = maps.filter(m => m.status === 'active')
    .map(m => ({ ...m, t: targets.get(m.raw_name) }))
    .filter(m => m.t && (m.t.ambiguous || m.t.phen !== m.phen || m.t.factor));

  // 3. Pending names the sheet resolves, and those it does not know
  const pending  = maps.filter(m => m.status === 'pending');
  const known    = pending.filter(m => targets.has(m.raw_name)).map(m => ({ ...m, t: targets.get(m.raw_name) }));
  const unknown  = pending.filter(m => !targets.has(m.raw_name));

  // Never map a column onto a phenomenon that another column in the same file already fills
  // (e.g. Mokala has AirTemp_Avg and a warmer Temp_Avg; the sheet maps both to temp_air_avg)
  const claimed = new Map(); // "file:phen" → pending names in that file wanting that phen
  for (const m of known.filter(m => usable(m.t))) for (const f of m.file_ids) {
    const k = `${f}:${m.t.phen}`; claimed.set(k, (claimed.get(k) || 0) + 1);
  }
  for (const m of known.filter(m => usable(m.t))) {
    const id = fds.get(m.t.phen);
    const filled = id && m.file_ids.length ? (await pool.query(
      'SELECT 1 FROM raw_measurements WHERE file_id = ANY($1) AND phenomenon_id = $2 LIMIT 1', [m.file_ids, id])).rowCount > 0 : false;
    if (filled || m.file_ids.some(f => claimed.get(`${f}:${m.t.phen}`) > 1)) m.clash = 'skipped: another column in the same file already fills it';
    else if (measureClash(m)) m.clash = `skipped: file says ${m.uz_measure}, ${m.t.phen} is ${stdMeasure(m.t.phen)}`;
  }

  // 4. Phenomena the sheet defines that FDS lacks; 5. FDS phenomena the sheet does not define
  const missing  = [...std.values()].filter(r => !fds.has(r.phen_name));
  const extra    = [...fds.entries()].filter(([name]) => !std.has(name)).map(([name, id]) => ({ name, measurements: counts.get(id) || 0 }));

  console.log(`\nSheet: ${std.size} standard phenomena, ${targets.size} column names.  FDS: ${fds.size} phenomena, ${maps.length} mapped names.\n`);

  console.log(`1. Built-in parser names that disagree with the sheet (code change + reparse; not changed here): ${builtIn.length}`);
  table(builtIn, ['column', 'fds_stores_as', 'sheet_says', 'note']);

  console.log(`\n2. Database mappings that disagree with the sheet: ${wrong.length}`);
  table(wrong.map(m => ({ column: m.raw_name, mapped_to: m.phen, sheet_says: m.t.phen || '-', files: m.files, action: usable(m.t) ? 'correct' : note(m.t) })),
        ['column', 'mapped_to', 'sheet_says', 'files', 'action']);

  console.log(`\n3. Pending names the sheet covers: ${known.length}`);
  table(known.map(m => ({ column: m.raw_name, sheet_says: m.t.phen || '-', files: m.files,
                          action: !usable(m.t) ? note(m.t)
                                : m.clash ? m.clash
                                : fds.has(m.t.phen) ? 'map' : 'add phenomenon + map' })),
        ['column', 'sheet_says', 'files', 'action']);
  console.log(`\n   Pending names the sheet does not know (an admin decides): ${unknown.length}`);
  if (unknown.length) console.log('  ' + unknown.map(m => m.raw_name).join(', '));

  console.log(`\n4. Standard phenomena missing from FDS (would be added): ${missing.length}`);
  if (missing.length) console.log('  ' + missing.map(r => r.phen_name).join(', '));

  console.log(`\n5. FDS phenomena not in the sheet (review only; never deleted): ${extra.length}`);
  table(extra, ['name', 'measurements']);

  if (defConflicts.length) {
    console.log(`\n6. Sheet rows that define the same phenomenon differently (first QA row used): ${defConflicts.length}`);
    table(defConflicts, ['name', 'a', 'b']);
  }

  if (!APPLY) { console.log('\nReport only. Run again with --apply to make the changes in 3, 4 and the "correct" rows of 2.\n'); await pool.end(); return; }

  // ── Apply: one transaction ──
  const client = await pool.connect();
  const touched = new Set(); // mapping ids whose files need reparsing
  let added = 0, mapped = 0, corrected = 0;
  try {
    await client.query('BEGIN');
    for (const r of missing) {
      const res = await client.query(`
        INSERT INTO phenomena (name, display_name, data_family, unit, measure, var_type, phen_type)
        VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (name) DO NOTHING RETURNING id`, phenomenonRow(r));
      if (res.rows[0]) { fds.set(r.phen_name, res.rows[0].id); added++; }
    }
    for (const m of known.filter(m => usable(m.t) && !m.clash && fds.has(m.t.phen))) {
      await client.query(`UPDATE column_name_mappings SET status = 'active', phenomenon_id = $2, resolved_at = NOW()
                          WHERE id = $1 AND status = 'pending'`, [m.id, fds.get(m.t.phen)]);
      touched.add(m.id); mapped++;
    }
    for (const m of wrong.filter(m => usable(m.t) && fds.has(m.t.phen))) {
      await client.query(`UPDATE column_name_mappings SET phenomenon_id = $2, resolved_at = NOW()
                          WHERE id = $1 AND status = 'active'`, [m.id, fds.get(m.t.phen)]);
      touched.add(m.id); corrected++;
    }
    await client.query('COMMIT');
  } catch (e) {
    await client.query('ROLLBACK'); client.release(); throw e;
  }
  client.release();
  console.log(`\nApplied: ${added} phenomena added, ${mapped} Pending names mapped, ${corrected} wrong mappings corrected.`);

  // Files that raised the changed names, any file still flagged with unrecognised columns, and files holding
  // phenomena a built-in name was moved off (T107/temp_ground_avg left temp_soil_avg)
  const files = (await pool.query(`
    SELECT uf.* FROM uploaded_files uf
    WHERE uf.has_unmapped_columns
       OR uf.id IN (SELECT file_id FROM column_mapping_files WHERE mapping_id = ANY($1)
                    UNION SELECT source_file_id FROM column_name_mappings WHERE id = ANY($1))
       OR EXISTS (SELECT 1 FROM raw_measurements rm JOIN phenomena p ON p.id = rm.phenomenon_id
                  WHERE rm.file_id = uf.id AND p.name = ANY($2))
    ORDER BY uf.id`, [[...touched], RESPLIT])).rows;
  console.log(`Files to re-read: ${files.length}${files.length ? ' (ids ' + files.map(f => f.id).join(', ') + ')' : ''}`);

  if (REPARSE && files.length) {
    const { parseInBackground } = require('../src/routes/files');
    const db = require('../src/db/queries');
    for (const f of files) {
      if (!f.storage_path || !fs.existsSync(f.storage_path)) { console.log(`  #${f.id} skipped: file not on disk`); continue; }
      await db.resetFileToPending(f.id);
      await parseInBackground(f, f.visit_id);
      const after = await db.getFileById(f.id);
      console.log(`  #${f.id} ${f.original_name}: ${after.parse_status}${after.has_unmapped_columns ? ' (still has unrecognised columns)' : ''}`);
    }
  } else if (files.length) {
    console.log('Run again with --apply --reparse to re-read them.');
  }
  await pool.end();
})().catch(async e => { console.error('Failed:', e.message); try { await pool.end(); } catch {} process.exit(1); });
