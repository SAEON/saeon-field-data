#!/usr/bin/env node
'use strict';
// Fill in the logger details (model, serial, OS, program name and signature, table) for Campbell (TOA5)
// files uploaded before FDS started reading them.
//
//   node scripts/backfill-logger-header.js           dry run: counts what would be filled, changes nothing
//   node scripts/backfill-logger-header.js --apply   fills them in
//
// Reads only the first line of each stored file. Writes only the logger_* columns of uploaded_files
// (label and serial only where they are empty). Measurements are not touched.
// Uses the same .env as the API (DB_*).

require('dotenv').config({ path: require('path').resolve(__dirname, '../../.env'), quiet: true });
const fs   = require('fs');
const pool = require('../src/db/pool');
const { readToa5Header } = require('../src/parsers/campbell_toa5');

const apply = process.argv.includes('--apply');

(async () => {
  const { rows } = await pool.query(
    `SELECT id, storage_path FROM uploaded_files
     WHERE  file_format = 'campbell_toa5' AND logger_program IS NULL
     ORDER  BY id`
  );
  console.log(`${rows.length} Campbell file(s) without logger details${apply ? '' : ' (dry run: nothing will change)'}`);

  const tally = { filled: 0, would_fill: 0, missing_on_disk: 0, no_header: 0, failed: 0 };
  for (const f of rows) {
    try {
      if (!f.storage_path || !fs.existsSync(f.storage_path)) { tally.missing_on_disk++; continue; }
      const h = await readToa5Header(f.storage_path);
      if (!h || !h.logger_program) { tally.no_header++; continue; }
      if (!apply) { tally.would_fill++; continue; }
      await pool.query(
        `UPDATE uploaded_files
         SET    logger_label       = COALESCE(logger_label,  $2),
                logger_serial      = COALESCE(logger_serial, $3),
                logger_model       = $4,
                logger_os          = $5,
                logger_program     = $6,
                logger_program_sig = $7,
                logger_table       = $8
         WHERE  id = $1 AND logger_program IS NULL`,
        [f.id, h.label, h.serial, h.logger_model, h.logger_os, h.logger_program, h.logger_program_sig, h.logger_table]
      );
      tally.filled++;
    } catch (err) {
      console.log(`  FAILED file ${f.id}: ${err.message}`);
      tally.failed++;
    }
  }

  console.log(Object.entries(tally).filter(([, n]) => n).map(([k, n]) => `${k.replace(/_/g, ' ')}: ${n}`).join(' · ') || 'nothing to do');
  if (!apply && tally.would_fill) console.log('Run again with --apply to fill them in.');
  await pool.end();
  process.exit(tally.failed ? 1 : 0);
})().catch(err => { console.error(err.message); process.exit(1); });
