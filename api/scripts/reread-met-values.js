#!/usr/bin/env node
'use strict';
// Read again the stored met files (Campbell .dat, STOM .csv) that were stored wrongly by older FDS versions:
//   - pressure columns in another unit than FDS uses (now converted to the FDS unit, met pressure hPa)
//   - text values stored as a number (a time of maximum/minimum "2026-05-02 14:20:00" was stored as 2026)
// Run migration 046 first.
//
//   node scripts/reread-met-values.js           dry run: lists the files and columns, changes nothing
//   node scripts/reread-met-values.js --apply   reads those files again, oldest upload first
//
// A file is read again the normal way (same as Rerun on the Errors tab): its values are replaced, and where
// files overlap the newest upload keeps each reading. Held files are skipped.
// Uses the same .env as the API (DB_*).

require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env'), quiet: true });
const fs   = require('fs');
const pool = require('../src/db/pool');
const db   = require('../src/db/queries');

const apply = process.argv.includes('--apply');
const PARSERS = { campbell_toa5: require('../src/parsers/campbell_toa5'), saeon_stom: require('../src/parsers/saeon_stom') };

(async () => {
  const phenomena = await db.getAllPhenomena();
  if (phenomena.pressure_vpd_avg && phenomena.pressure_vpd_avg.unit !== 'hPa') {
    console.log('Stopped: run migration 046 first (pressure_vpd_avg is still labelled kPa).');
    process.exitCode = 1; return;
  }
  const extraMappings = await db.getActiveColumnMappings();
  const standardNames = Object.fromEntries(Object.keys(phenomena).map(n => [n.toLowerCase(), n]));

  const { rows } = await pool.query(
    `SELECT f.*, st.display_name AS station
     FROM   uploaded_files f
     JOIN   field_visits v ON v.id = f.visit_id
     JOIN   stations st    ON st.id = v.station_id
     WHERE  f.file_format = ANY($1) AND f.parse_status = 'parsed'
     ORDER  BY f.uploaded_at, f.id`, [Object.keys(PARSERS)]);
  console.log(`${rows.length} read met file(s) to check${apply ? '' : ' (dry run: nothing will change)'}`);

  const affected = [];
  let missing = 0;
  for (const f of rows) {
    if (!f.storage_path || !fs.existsSync(f.storage_path)) { missing++; continue; }
    const result = await PARSERS[f.file_format](f.storage_path, { extraMappings, standardNames, phenomena });
    const textIn = new Set();   // phenomena with text values in the file
    for await (const rows of result.stream) for (const m of rows) if (m.value_text != null) textIn.add(m.phenomenon_name);
    const conv = result._metadata.unitConversions;
    // text in the file, but stored as a number by an older version
    const asNumber = textIn.size ? (await pool.query(
      `SELECT DISTINCT p.name FROM raw_measurements rm JOIN phenomena p ON p.id = rm.phenomenon_id
       WHERE rm.file_id = $1 AND p.name = ANY($2) AND rm.value_numeric IS NOT NULL`, [f.id, [...textIn]])).rows.map(r => r.name) : [];
    if (conv.length || asNumber.length) {
      affected.push(f);
      console.log(`  file ${f.id} | ${f.station} | ${f.original_name}${f.identity_status === 'needs_confirm' ? ' | HELD: skipped' : ''}`);
      for (const c of conv) console.log(`      ${c.column}: ${c.from} → ${c.to}${c.by === 'size' ? ' (no unit in the file: by size)' : ''}`);
      for (const n of asNumber) console.log(`      ${n}: text stored as a number`);
    }
  }
  console.log(`${affected.length} file(s) to read again; ${missing} not on disk`);
  if (!apply || !affected.length) { await pool.end(); return; }

  const { parseInBackground } = require('../src/routes/files');
  let ok = 0, failed = 0;
  for (const f of affected) {
    if (f.identity_status === 'needs_confirm') continue;
    await db.resetFileToPending(f.id);
    await parseInBackground(f, f.visit_id);
    const after = await db.getFileById(f.id);
    if (after.parse_status === 'parsed') ok++; else { failed++; console.log(`  file ${f.id}: ${after.parse_status} ${after.parse_error ?? ''}`); }
  }
  console.log(`Read again: ${ok}; failed: ${failed}`);
  await pool.end();
})().catch(async e => { console.error(e.message); process.exitCode = 1; await pool.end().catch(() => {}); });
