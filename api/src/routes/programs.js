// Logger program files per station (met and groundwater).
// Anyone signed in can list, upload and download; only an admin data manager removes a version uploaded by mistake.
//   GET  /api/stations/:id/programs
//   POST /api/stations/:id/programs                    (multipart: file)
//   GET  /api/stations/:id/programs/:pid/download
//   POST /api/stations/:id/programs/:pid/remove
const express = require('express');
const router  = express.Router();
const multer  = require('multer');
const crypto  = require('crypto');
const fs      = require('fs');
const path    = require('path');
const pool    = require('../db/pool');
const db      = require('../db/queries');
const { requireAuth } = require('../middleware/auth');

router.use(requireAuth);

const MAX_BYTES = 5 * 1024 * 1024;
const FAMILIES  = ['met', 'groundwater'];
const upload    = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_BYTES, files: 1 } });

const isAdminDm = user => !!(user?.isAdmin && user.roles?.[0] === 'data_manager');

// Keeps the name readable but safe as a file name and in a download header
function cleanName(name) {
  const base = path.basename(String(name || '')).replace(/[^\w.\- ]+/g, '_').trim();
  return base.slice(0, 120) || 'program';
}

async function stationFor(req, res) {
  const id = parseInt(req.params.id, 10);
  const station = Number.isInteger(id) ? await db.getStationById(id) : null;
  if (!station) { res.status(404).json({ error: 'Station not found' }); return null; }
  if (!FAMILIES.includes(station.data_family)) {
    res.status(400).json({ error: 'Programs are kept for met and groundwater stations only.' });
    return null;
  }
  return station;
}

async function listVersions(stationId) {
  const { rows } = await pool.query(
    `SELECT p.id, p.file_name, p.size_bytes, p.uploaded_at, u.full_name AS uploaded_by_name
     FROM   station_programs p LEFT JOIN users u ON u.id = p.uploaded_by
     WHERE  p.station_id = $1
     ORDER  BY p.uploaded_at DESC, p.id DESC`,
    [stationId]
  );
  return rows;
}

// The program named in the station's latest read logger file (Campbell files carry it)
async function runningProgram(stationId) {
  const { rows } = await pool.query(
    `SELECT uf.logger_program AS name, uf.logger_program_sig AS sig, uf.date_range_end AS seen_at
     FROM   uploaded_files uf JOIN field_visits fv ON fv.id = uf.visit_id
     WHERE  fv.station_id = $1 AND uf.parse_status = 'parsed' AND uf.logger_program IS NOT NULL
     ORDER  BY uf.date_range_end DESC NULLS LAST, uf.id DESC
     LIMIT  1`,
    [stationId]
  );
  return rows[0] || null;
}

router.get('/:id/programs', async (req, res, next) => {
  try {
    const station = await stationFor(req, res);
    if (!station) return;
    const [versions, running] = await Promise.all([listVersions(station.id), runningProgram(station.id)]);
    res.json({ versions, running, can_remove: isAdminDm(req.user) });
  } catch (err) {
    next(err);
  }
});

router.post('/:id/programs', (req, res, next) => {
  upload.single('file')(req, res, async (upErr) => {
    try {
      if (upErr) {
        const tooBig = upErr.code === 'LIMIT_FILE_SIZE';
        return res.status(400).json({ error: tooBig ? 'File is larger than 5 MB.' : 'Upload failed.' });
      }
      const station = await stationFor(req, res);
      if (!station) return;
      const file = req.file;
      if (!file || !file.size) return res.status(400).json({ error: 'Choose a program file.' });

      const hash = crypto.createHash('sha256').update(file.buffer).digest('hex');
      const name = cleanName(file.originalname);

      const same = await pool.query(
        'SELECT uploaded_at FROM station_programs WHERE station_id = $1 AND file_hash = $2', [station.id, hash]);
      if (same.rows[0]) {
        const day = new Date(same.rows[0].uploaded_at).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric' });
        return res.status(409).json({ error: `This version is already stored (uploaded ${day}).` });
      }

      const dir = path.join(process.env.FILE_STORAGE_PATH, 'programs', String(station.id));
      fs.mkdirSync(dir, { recursive: true });
      const storagePath = path.join(dir, `${hash}_${name}`);
      if (!fs.existsSync(storagePath)) fs.writeFileSync(storagePath, file.buffer);

      let row;
      try {
        ({ rows: [row] } = await pool.query(
          `INSERT INTO station_programs (station_id, file_name, storage_path, file_hash, size_bytes, uploaded_by)
           VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
          [station.id, name, storagePath, hash, file.size, req.user.id]
        ));
      } catch (dbErr) {
        if (dbErr.code === '23505') return res.status(409).json({ error: 'This version is already stored.' });
        throw dbErr;
      }

      db.recordAudit({ actorId: req.user.id, action: 'program.upload', targetType: 'station', targetId: station.id,
        requestId: req.id, detail: { program_id: row.id, file_name: name, file_hash: hash, size_bytes: file.size } });
      res.status(201).json({ id: row.id });
    } catch (err) {
      next(err);
    }
  });
});

async function programFor(req, res, station) {
  const pid = parseInt(req.params.pid, 10);
  const { rows } = Number.isInteger(pid)
    ? await pool.query('SELECT * FROM station_programs WHERE id = $1 AND station_id = $2', [pid, station.id])
    : { rows: [] };
  if (!rows[0]) { res.status(404).json({ error: 'Program not found' }); return null; }
  return rows[0];
}

router.get('/:id/programs/:pid/download', async (req, res, next) => {
  try {
    const station = await stationFor(req, res);
    if (!station) return;
    const program = await programFor(req, res, station);
    if (!program) return;
    if (!fs.existsSync(program.storage_path)) return res.status(404).json({ error: 'File not found on disk' });

    res.setHeader('Content-Disposition', `attachment; filename="${cleanName(program.file_name)}"`);
    res.setHeader('Content-Type', 'application/octet-stream');
    fs.createReadStream(program.storage_path).pipe(res);
  } catch (err) {
    next(err);
  }
});

router.post('/:id/programs/:pid/remove', async (req, res, next) => {
  try {
    if (!isAdminDm(req.user)) return res.status(403).json({ error: 'Only an admin data manager can remove a program.' });
    const station = await stationFor(req, res);
    if (!station) return;
    const program = await programFor(req, res, station);
    if (!program) return;

    await pool.query('DELETE FROM station_programs WHERE id = $1', [program.id]);
    const stillUsed = await pool.query('SELECT 1 FROM station_programs WHERE storage_path = $1 LIMIT 1', [program.storage_path]);
    if (!stillUsed.rows[0]) fs.rmSync(program.storage_path, { force: true });

    db.recordAudit({ actorId: req.user.id, action: 'program.remove', targetType: 'station', targetId: station.id,
      requestId: req.id, detail: { program_id: program.id, file_name: program.file_name, file_hash: program.file_hash } });
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

module.exports = router;
