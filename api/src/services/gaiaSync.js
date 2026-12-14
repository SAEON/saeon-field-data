// Copies submitted visits' logger files to GAIA in the background; off unless GAIA_ROOT is set.
// Layout: <GAIA_ROOT>/<NODE>/<type>/<station>/<year>/<visit date>_<original name>_v<n>.<ext>
// Never overwrites; replaced or removed files move to <year>/_superseded/.

const fs    = require('fs');
const path  = require('path');
const pool  = require('../db/pool');
const gaia  = require('./gaia');
const { log } = require('../middleware/logger');

const SUBMITTED   = ['submitted', 'approved', 'flagged'];
const SWEEP_MS    = (Number(process.env.GAIA_SWEEP_MINUTES) || 10) * 60_000;
const PAUSE_MS    = 60 * 60_000;      // after GAIA refuses the account, so its brute-force protection is not triggered
const BATCH       = 100;
const TZ          = 'Africa/Johannesburg';
const NODE_ALIAS  = { grasslands: 'gfw' };
const TYPE_FOLDER = { met: 'weather', rainfall: 'rainfall', groundwater: 'groundwater' };

const slug = s => String(s ?? '').normalize('NFKD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '');

// null when the station has no node yet
function nodeFolder(node) {
  const s = slug(node);
  if (!s || s === 'unknown') return null;
  return (NODE_ALIAS[s] || s).toUpperCase();
}

const localDate = d => new Date(d).toLocaleDateString('en-CA', { timeZone: TZ });

function folderFor(f) {
  return [gaia.ROOT, nodeFolder(f.node), TYPE_FOLDER[f.data_family] || slug(f.data_family),
          slug(f.station_name), localDate(f.visited_at).slice(0, 4)].join('/');
}

function extOf(name) {
  return (path.extname(name || '').slice(1).toLowerCase().replace(/[^a-z0-9]/g, '')) || 'bin';
}

function baseFor(f) {
  const stem = slug(path.basename(f.original_name || 'file', path.extname(f.original_name || ''))).slice(0, 40).replace(/_+$/, '') || 'file';
  return `${localDate(f.visited_at)}_${stem}`;
}

const escapeRe = s => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function nextVersion(taken, base, ext) {
  const re = new RegExp(`^${escapeRe(base)}_v(\\d+)\\.${escapeRe(ext)}$`);
  return taken.reduce((max, name) => Math.max(max, Number((name.match(re) || [])[1] || 0)), 0) + 1;
}

const FILE_SELECT = `
  SELECT uf.*, fv.visited_at, fv.status AS visit_status, fv.technician_id,
         s.id AS station_id, s.name AS station_name, s.display_name AS station_display_name, s.node, s.data_family,
         u.full_name AS uploader_name, u.email AS uploader_email,
         t.full_name AS technician_name
  FROM   uploaded_files uf
  JOIN   field_visits fv ON fv.id = uf.visit_id
  JOIN   stations s      ON s.id  = fv.station_id
  LEFT JOIN users u      ON u.id  = uf.uploaded_by
  LEFT JOIN users t      ON t.id  = fv.technician_id`;

async function filesToCopy() {
  const r = await pool.query(
    `${FILE_SELECT}
     WHERE fv.status = ANY($1) AND uf.gaia_status IS DISTINCT FROM 'copied'
     ORDER BY uf.id LIMIT ${BATCH}`, [SUBMITTED]);
  return r.rows;
}

async function setStatus(id, status, error = null) {
  await pool.query(`UPDATE uploaded_files SET gaia_status = $2, gaia_error = $3 WHERE id = $1`, [id, status, error]);
}

async function setCopied(id, gaiaPath, fileId) {
  await pool.query(
    `UPDATE uploaded_files SET gaia_status = 'copied', gaia_path = $2, gaia_file_id = $3, gaia_copied_at = NOW(), gaia_error = NULL
     WHERE id = $1`, [id, gaiaPath, fileId]);
}

function uploadedLine(f) {
  const who = f.uploader_name
    ? `${f.uploader_name} (${f.uploader_email})`
    : `an unrecorded uploader (visit technician: ${f.technician_name || 'unknown'})`;
  return `Uploaded via FDS by ${who} on ${localDate(f.uploaded_at)} · Visit #${f.visit_id} on ${localDate(f.visited_at)} · `
       + `${f.station_display_name || f.station_name} · FDS file #${f.id} · original name: ${f.original_name}`;
}

async function copyFile(f) {
  const node = nodeFolder(f.node);
  if (!node) {
    if (f.gaia_status !== 'waiting_node') await setStatus(f.id, 'waiting_node', 'The station has no node yet');
    return false;
  }

  // Same content already in GAIA for this station: point to it instead of copying again
  const same = await pool.query(
    `SELECT uf.gaia_path, uf.gaia_file_id FROM uploaded_files uf JOIN field_visits fv ON fv.id = uf.visit_id
     WHERE fv.station_id = $1 AND uf.file_hash = $2 AND uf.gaia_status = 'copied' AND uf.id <> $3
     ORDER BY uf.id LIMIT 1`, [f.station_id, f.file_hash, f.id]);
  if (same.rows[0]) {
    const { gaia_path, gaia_file_id } = same.rows[0];
    await setCopied(f.id, gaia_path, gaia_file_id);
    if (gaia_file_id) await gaia.addComment(gaia_file_id, `Same file also on: ${uploadedLine(f)}`).catch(e => log.warn('[gaia] Comment failed', { file_id: f.id, error: e.message }));
    log.info('[gaia] Identical file already in GAIA — linked', { file_id: f.id, gaia_path });
    return true;
  }

  if (!f.storage_path || !fs.existsSync(f.storage_path)) throw new Error('The file is missing on the FDS server');

  const dir = folderFor(f);
  const ext = extOf(f.original_name);
  // A replacement continues the name of the file it replaced
  const prev = await pool.query(
    `SELECT gaia_path FROM gaia_superseded_files WHERE replaced_by_file_id = $1 ORDER BY id DESC LIMIT 1`, [f.id]);
  const prevName = prev.rows[0] && path.posix.basename(prev.rows[0].gaia_path);
  const base = prevName && prevName.endsWith(`.${ext}`) && path.posix.dirname(prev.rows[0].gaia_path) === dir
    ? prevName.replace(/_v\d+\.[^.]+$/, '')
    : baseFor(f);

  await gaia.ensureFolder(dir);
  const taken = [...await gaia.listFiles(dir), ...await gaia.listFiles(`${dir}/_superseded`)];
  let version = nextVersion(taken, base, ext);
  let target;
  for (;; version++) {
    if (version > 999) throw new Error('No free version number');
    target = `${dir}/${base}_v${version}.${ext}`;
    if (await gaia.putFile(f.storage_path, target)) break;       // false: name taken meanwhile
  }
  const id = await gaia.fileId(target);
  await setCopied(f.id, target, id);
  log.info('[gaia] File copied', { file_id: f.id, gaia_path: target });

  // A failure here does not undo the copy
  try {
    if (id) {
      await gaia.addComment(id, uploadedLine(f));
      await gaia.addTags(id, ['FDS', node, TYPE_FOLDER[f.data_family] || slug(f.data_family), 'raw']);
    }
  } catch (e) {
    log.warn('[gaia] Comment or tags failed', { file_id: f.id, error: e.message });
  }
  return true;
}

// Call before the uploaded_files row is deleted. Only files already in GAIA are recorded.
async function recordSuperseded(file, reason, { replacedById = null, userId = null } = {}) {
  if (!file?.gaia_path) return;
  try {
    await pool.query(
      `INSERT INTO gaia_superseded_files
         (fds_file_id, visit_id, station_id, original_name, file_hash, file_size_bytes, file_format,
          uploaded_by, uploaded_at, gaia_path, gaia_file_id, reason, replaced_by_file_id, superseded_by)
       SELECT $1, $2, fv.station_id, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13
       FROM field_visits fv WHERE fv.id = $2`,
      [file.id, file.visit_id, file.original_name, file.file_hash, file.file_size_bytes, file.file_format,
       file.uploaded_by ?? null, file.uploaded_at, file.gaia_path, file.gaia_file_id, reason, replacedById, userId]);
    kick();
  } catch (e) {
    log.error('[gaia] Could not record superseded file', { file_id: file.id, error: e.message });
  }
}

// For an abandoned draft whose files reached GAIA (submitted, then put back to draft)
async function recordSupersededForVisit(visitId, userId) {
  try {
    const r = await pool.query(`SELECT * FROM uploaded_files WHERE visit_id = $1 AND gaia_path IS NOT NULL`, [visitId]);
    for (const f of r.rows) await recordSuperseded(f, 'removed', { userId });
  } catch (e) {
    log.error('[gaia] Could not record superseded files for visit', { visit_id: visitId, error: e.message });
  }
}

async function moveSuperseded(s) {
  // Still the current copy of an identical file on another visit: leave it where it is
  const shared = await pool.query(`SELECT 1 FROM uploaded_files WHERE gaia_path = $1 AND gaia_status = 'copied' LIMIT 1`, [s.gaia_path]);
  if (shared.rows[0]) {
    await pool.query(`UPDATE gaia_superseded_files SET moved_at = NOW(), move_error = NULL WHERE id = $1`, [s.id]);
    return;
  }
  const dir  = path.posix.dirname(s.gaia_path);
  const name = path.posix.basename(s.gaia_path);
  const to   = `${dir}/_superseded/${name}`;
  if (await gaia.exists(s.gaia_path)) {
    await gaia.ensureFolder(`${dir}/_superseded`);
    if (!(await gaia.move(s.gaia_path, to))) throw new Error(`${to} already exists`);
  } else if (!(await gaia.exists(to))) {
    throw new Error(`Not found in GAIA at ${s.gaia_path}`);
  }
  await pool.query(`UPDATE gaia_superseded_files SET moved_at = NOW(), superseded_path = $2, move_error = NULL WHERE id = $1`, [s.id, to]);
  log.info('[gaia] File moved to _superseded', { fds_file_id: s.fds_file_id, gaia_path: to });

  try {
    if (s.gaia_file_id) {
      const who  = s.by_name ? ` by ${s.by_name}` : '';
      const note = s.reason === 'replaced'
        ? `Superseded on ${localDate(s.superseded_at)}${who}: replaced by FDS file #${s.replaced_by_file_id}.`
        : `Removed from FDS on ${localDate(s.superseded_at)}${who}. Kept here for traceability.`;
      await gaia.addComment(s.gaia_file_id, note);
      await gaia.addTags(s.gaia_file_id, ['superseded']);
    }
  } catch (e) {
    log.warn('[gaia] Comment or tag on superseded file failed', { fds_file_id: s.fds_file_id, error: e.message });
  }
}

const README = `# FDS — Field Data System logger files

This folder is written by FDS (the SAEON Field Data System) through its service account. **Please do not add,
rename, move or delete anything here** — FDS keeps track of every file by its location.

## Layout

\`\`\`
<NODE>/<data type>/<station>/<year>/
\`\`\`

- **NODE** — SAEON node in capitals (GFW, EFTEON, …)
- **data type** — groundwater, rainfall or weather
- **station** — the station's name in FDS
- **year** — year of the field visit
- **_superseded/** — files that were replaced or removed in FDS; kept, never deleted

## File names

\`\`\`
<visit date yyyy-mm-dd>_<original file name>_v<n>.<ext>
\`\`\`

Files are exactly as downloaded from the logger. A name is never reused: a different file with the same name
gets the next version (v2, v3 …).

## Traceability

- Each file has a comment saying who uploaded it, the visit, the station and its FDS file number.
- Tags: FDS, the node, the data type and raw (plus superseded for replaced or removed files).
- FDS keeps the full record of every file (uploader, visit, station, checksum, status).
`;

let readmeChecked = false;
async function ensureReadme() {
  if (readmeChecked) return;
  await gaia.ensureFolder(gaia.ROOT);
  if (!(await gaia.exists(`${gaia.ROOT}/README.md`))) await gaia.writeText(`${gaia.ROOT}/README.md`, README);
  readmeChecked = true;
}

let running = false, again = false, pausedUntil = 0, kickTimer = null;

async function sweep() {
  if (!gaia.isConfigured() || Date.now() < pausedUntil) return;
  if (running) { again = true; return; }
  running = true;
  try {
    await ensureReadme();

    const supers = await pool.query(
      `SELECT g.*, u.full_name AS by_name FROM gaia_superseded_files g LEFT JOIN users u ON u.id = g.superseded_by
       WHERE g.moved_at IS NULL ORDER BY g.id LIMIT ${BATCH}`);
    for (const s of supers.rows) {
      try { await moveSuperseded(s); }
      catch (e) {
        await pool.query(`UPDATE gaia_superseded_files SET move_error = $2 WHERE id = $1`, [s.id, e.message]);
        throw e;
      }
    }

    for (const f of await filesToCopy()) {
      try { await copyFile(f); }
      catch (e) {
        await setStatus(f.id, 'error', e.message);
        if (e instanceof gaia.GaiaError || e.name === 'TimeoutError' || e.cause) throw e;   // GAIA-wide problem: stop this round
        log.warn('[gaia] File not copied', { file_id: f.id, error: e.message });
      }
    }
  } catch (e) {
    if ([401, 429].includes(e.status)) {
      pausedUntil = Date.now() + PAUSE_MS;
      log.error('[gaia] GAIA refused the account — copying paused for an hour', { status: e.status });
    } else {
      log.warn('[gaia] Copy round stopped; will retry', { error: e.message });
    }
  } finally {
    running = false;
    if (again) { again = false; setImmediate(sweep); }
  }
}

// Debounced; safe to call from request handlers
function kick() {
  if (!gaia.isConfigured()) return;
  clearTimeout(kickTimer);
  kickTimer = setTimeout(() => sweep().catch(e => log.error('[gaia] Sweep crashed', { error: e.message })), 3000);
}

function start() {
  if (!gaia.isConfigured()) {
    log.info('[gaia] Copying to GAIA is off (GAIA_ROOT, GAIA_USER or GAIA_PASS not set)');
    return;
  }
  log.info('[gaia] Copying to GAIA is on', { root: gaia.ROOT, every_minutes: SWEEP_MS / 60_000 });
  setTimeout(kick, 30_000);
  setInterval(kick, SWEEP_MS).unref();
}

module.exports = {
  start, kick, sweep, recordSuperseded, recordSupersededForVisit,
};
