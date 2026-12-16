const express = require('express');
const router  = express.Router();
const multer  = require('multer');
const crypto  = require('crypto');
const fs      = require('fs');
const { requireAuth, requireRole, ROLE_HIERARCHY } = require('../middleware/auth');
const { log } = require('../middleware/logger');

router.use(requireAuth);
const path    = require('path');
const db      = require('../db/queries');
const { reprocessStation, unlinkIfUnused } = require('../services/stationFiles');
const gaiaSync = require('../services/gaiaSync');

// Multer — store in memory so we can hash before writing to disk
const upload = multer({ storage: multer.memoryStorage() });

// Detect logger format from file extension + buffer peek for CSV disambiguation
function detectFileFormat(filename, buffer) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === '.hobo') return 'hobo_binary';
  if (ext === '.xle') return 'solinst_xle';
  if (ext === '.dat') return 'campbell_toa5';
  if (ext === '.csv') {
    // STOM exports have ISO 8601 "Timestamp" column or "# Citation link:" header.
    // HOBO exports use "Date Time, GMT..." as the datetime column name.
    const head = buffer.toString('utf8', 0, 512);
    if (head.includes('# Citation link:') || /(?:^|\n)Timestamp,/i.test(head)) {
      return 'saeon_stom';
    }
    return 'hobo_csv';
  }
  return 'generic_csv';
}

// Build storage path: FILE_STORAGE_PATH/{year}/{month}/{hash}_{originalname}
function buildStoragePath(fileHash, originalName, uploadedAt) {
  const year  = uploadedAt.getFullYear().toString();
  const month = String(uploadedAt.getMonth() + 1).padStart(2, '0');
  const dir   = path.join(process.env.FILE_STORAGE_PATH, year, month);
  fs.mkdirSync(dir, { recursive: true });
  return path.join(dir, `${fileHash}_${originalName}`);
}

// Write an upload to disk, or reuse the copy already stored for identical content.
async function storeFile(fileHash, file) {
  const anyExisting = await db.getFileByHash(fileHash);
  if (anyExisting?.storage_path && fs.existsSync(anyExisting.storage_path)) return anyExisting.storage_path;
  const storagePath = buildStoragePath(fileHash, file.originalname, new Date());
  fs.writeFileSync(storagePath, file.buffer);
  return storagePath;
}

// Logger file types a replacement may have, per station type (matches the upload screen).
const REPLACE_FORMATS = {
  met:         { formats: ['campbell_toa5', 'saeon_stom', 'hobo_csv'], label: 'Campbell .dat or STOM / HOBO .csv files' },
  rainfall:    { formats: ['hobo_csv'],                               label: 'HOBOware .csv files' },
  groundwater: { formats: ['solinst_xle'],                            label: 'Solinst .xle files' },
};

// A file shown in the Errors tab: it could not be read, or its rainfall processing failed.
function hasError(fileRecord) {
  return fileRecord.parse_status === 'error' || fileRecord.rainfall_status === 'error';
}

// Errors on a file are resolved (reparse, delete, replace) only by the person who uploaded it
// or a data manager with the admin flag. The uploader is the visit's technician.
async function canResolveErrors(user, fileRecord) {
  if (user.isAdmin && user.roles?.[0] === 'data_manager') return true;
  const visit = await db.getVisitById(fileRecord.visit_id);
  return visit?.technician_id === user.id;
}
const NOT_YOURS = 'Only the person who uploaded this file or a data manager with admin rights can resolve its errors.';

// Async background parser — called after response is sent
async function parseInBackground(fileRecord, visitId, opts = {}) {
  const format = fileRecord.file_format;

  // Parsers are loaded dynamically. If a parser does not exist yet, skip silently.
  let parser;
  try {
    parser = require(`../parsers/${formatToModule(format)}`);
  } catch (e) {
    log.warn('[parse] No parser available — skipping', { file_id: fileRecord.id, format });
    return;
  }

  const parseStart = Date.now();
  log.info('[parse] Started', { file_id: fileRecord.id, format, file: fileRecord.original_name });

  try {
    const visit          = await db.getVisitById(visitId);
    const phenMap        = await db.getAllPhenomena();
    const activeColMaps  = await db.getActiveColumnMappings();
    log.info('[parse] Station context', { file_id: fileRecord.id, station_id: visit?.station_id, data_family: visit?.data_family });

    // Streaming parsers receive filePath and return { streamName, stream: AsyncGenerator }.
    // Buffer-based parsers (e.g. solonist XML) receive a Buffer and return { streamName, measurements[], metadata }.
    // Both are normalised below into a single async-iterable interface.
    let result;
    if (parser.streaming) {
      const standardNames = Object.fromEntries(Object.keys(phenMap).map(n => [n.toLowerCase(), n]));
      result = await parser(fileRecord.storage_path, { extraMappings: activeColMaps, standardNames });
    } else {
      const buffer = fs.readFileSync(fileRecord.storage_path);
      const parsed = await parser(buffer);
      result = {
        streamName: parsed.streamName || format,
        stream:     (async function* () { yield parsed.measurements; })(),
        _metadata:  parsed.metadata,
      };
    }

    // ── Barologger/level mismatch guard (groundwater XLE only) ────────────────
    if (visit.data_family === 'groundwater' && result._metadata?.is_barologger_file !== undefined) {
      const station       = await db.getStationById(visit.station_id);
      const fileIsBaro    = result._metadata.is_barologger_file;
      const stationIsBaro = station?.is_barologger ?? false;
      if (fileIsBaro !== stationIsBaro) {
        throw new Error(
          fileIsBaro
            ? 'File is from a barologger (pressure in psi/kPa) but this station is not marked as a barologger.'
            : 'File is from a level logger (depth in metres) but this station is marked as a barologger.'
        );
      }
    }

    const streamId = await db.getOrCreateStream(visit.station_id, result.streamName);

    // Clear any previous parse of this file (handles reparse), then clear any
    // overlapping measurements from other files so new data wins on re-upload.
    await db.deleteMeasurementsByFile(fileRecord.id);
    const preMeta = result._metadata || {};
    if (preMeta.date_range_start && preMeta.date_range_end) {
      await db.deleteMeasurementsInRange(streamId, preMeta.date_range_start, preMeta.date_range_end, fileRecord.id);
    }

    // Insert in 20K-row chunks, up to 4 chunks concurrently.
    const CHUNK_SIZE  = 20000;
    const CONCURRENCY = 4;

    let chunk   = [];
    let pending = []; // full chunks waiting to be inserted
    let dateRangeStart = null;
    let dateRangeEnd   = null;
    let recordCount    = 0;

    async function flush(force = false) {
      while (pending.length >= CONCURRENCY || (force && pending.length > 0)) {
        const batch = pending.splice(0, CONCURRENCY);
        await Promise.all(batch.map(c => db.bulkInsertMeasurements(fileRecord.id, c)));
      }
    }

    for await (const rowMeasurements of result.stream) {
      for (const m of rowMeasurements) {
        const phenomenon = phenMap[m.phenomenon_name];
        if (!phenomenon) continue;

        if (!m.is_interference) {
          recordCount++;
          if (!dateRangeStart || m.measured_at < dateRangeStart) dateRangeStart = m.measured_at;
          if (!dateRangeEnd   || m.measured_at > dateRangeEnd)   dateRangeEnd   = m.measured_at;
        }

        chunk.push({
          streamId,
          phenomenonId:   phenomenon.id,
          measuredAt:     m.measured_at,
          valueNumeric:   m.value_numeric  ?? null,
          valueText:      m.value_text     ?? null,
          isInterference: m.is_interference ?? false,
        });
        if (chunk.length === CHUNK_SIZE) {
          pending.push(chunk);
          chunk = [];
          await flush();
        }
      }
    }
    if (chunk.length > 0) pending.push(chunk);
    await flush(true);

    // Use parser-provided metadata when available (buffer-based parsers); otherwise use tracked values.
    const meta           = result._metadata || {};
    const resolvedStart  = meta.date_range_start ?? dateRangeStart;
    const resolvedEnd    = meta.date_range_end   ?? dateRangeEnd;
    const resolvedCount  = meta.record_count     ?? recordCount;

    await db.updateFileParsed(fileRecord.id, {
      dateRangeStart: resolvedStart,
      dateRangeEnd:   resolvedEnd,
      recordCount:    resolvedCount,
      streamName:     result.streamName,
      loggerLabel:         meta.label               ?? null,
      loggerSerial:        meta.serial              ?? null,
      loggerLaunchedAt:    meta.logger_launched_at  ?? null,
      loggerDownloadedAt:  meta.logger_downloaded_at ?? null,
    });

    log.info('[parse] Complete', {
      file_id:    fileRecord.id,
      records:    resolvedCount,
      stream:     result.streamName,
      from:       resolvedStart,
      to:         resolvedEnd,
      ms:         Date.now() - parseStart,
    });

    // ── Flag unmapped columns ─────────────────────────────────────────────────
    // Every unrecognised name is recorded (and linked to this file). Names someone chose to ignore stay ignored
    // and do not count towards the file's "unrecognised columns" warning.
    const unmapped = meta.unmappedColumns || [];
    if (unmapped.length > 0) {
      const ignored = await db.getIgnoredColumnNames();
      const nameOf  = col => (typeof col === 'string' ? col : col.name);
      for (const col of unmapped) {
        await db.upsertPendingColumnMapping(nameOf(col), {
          dataFamily:   visit.data_family,
          sourceFileId: fileRecord.id,
          stationId:    visit.station_id,
          uzUnits:      typeof col === 'object' ? col.uz_units   : null,
          uzMeasure:    typeof col === 'object' ? col.uz_measure : null,
        });
      }
      const open = unmapped.filter(col => !ignored.has(String(nameOf(col)).toLowerCase()));
      if (open.length > 0) {
        await db.flagFileUnmappedColumns(fileRecord.id);
        log.warn('[parse] Unmapped columns flagged', { file_id: fileRecord.id, columns: open });
      } else {
        await db.clearFileUnmappedColumns(fileRecord.id);
      }
    } else {
      await db.clearFileUnmappedColumns(fileRecord.id);
    }

    // ── Serial mismatch detection ──────────────────────────────────────────
    if (meta.serial) {
      const station = await db.getStationById(visit.station_id);
      if (station?.serial_no && station.serial_no !== meta.serial) {
        log.warn('[parse] Datalogger serial mismatch', {
          file_id:           fileRecord.id,
          station_id:        visit.station_id,
          registered_serial: station.serial_no,
          file_serial:       meta.serial,
        });
        await db.createManualReading({
          visitId:      fileRecord.visit_id,
          readingType:  'serial_mismatch_detected',
          valueText:    meta.serial,
          valueNumeric: null,
          unit:         null,
          recordedAt:   new Date().toISOString(),
          notes:        `File serial ${meta.serial} does not match registered ${station.serial_no}`,
        });
      }
    }

    // Trigger gap and rainfall processing after a successful parse
    reprocessStation(visit);
  } catch (err) {
    log.error('[parse] Failed', { file_id: fileRecord.id, error: err.message, stack: err.stack?.split('\n')[1]?.trim() });
    await db.updateFileParseError(fileRecord.id, err.message);
    // A replacement removed the old file's readings: recalculate even though the new file failed,
    // so derived results no longer include data that is gone.
    if (opts.reprocessOnFailure) {
      db.getVisitById(visitId).then(v => reprocessStation(v))
        .catch(e => log.error('[parse] Reprocess after failure failed', { file_id: fileRecord.id, error: e.message }));
    }
  }
}

function formatToModule(format) {
  const map = {
    hobo_binary:   'hobo_binary',
    hobo_csv:      'hobo',
    solinst_xle:   'solinst',
    campbell_toa5: 'campbell_toa5',
    saeon_stom:    'saeon_stom',
  };
  return map[format] || null;
}


// =============================================================
// POST /api/visits/:id/files
// =============================================================
router.post('/:id/files', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) {
      return res.status(400).json({ error: 'No file uploaded. Use multipart field name: file' });
    }

    const visitId = parseInt(req.params.id, 10);

    // Verify visit exists
    const visit = await db.getVisitById(visitId);
    if (!visit) {
      return res.status(404).json({ error: 'Visit not found' });
    }

    // Plain technicians can only upload to their own visits
    const isPriv = (ROLE_HIERARCHY[req.user.roles[0]] ?? 0) >= ROLE_HIERARCHY['technician_lead'];
    if (!isPriv && visit.technician_id !== req.user.id) {
      return res.status(403).json({ error: 'You can only upload files to your own visits' });
    }

    // Validate format against station family
    const fileFormat = detectFileFormat(req.file.originalname, req.file.buffer);
    if (visit.data_family === 'rainfall' && fileFormat !== 'hobo_csv') {
      return res.status(400).json({ error: 'Rainfall stations only accept HOBOware CSV (.csv) files.' });
    }

    // SHA-256 hash of file contents
    const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');

    // Deduplication — same file uploaded twice to the SAME visit: return existing record
    const existingInVisit = await db.getFileByHashAndVisit(fileHash, visitId);
    if (existingInVisit) {
      return res.status(200).json({ ...existingInVisit, duplicate: true });
    }

    // Check if the file already exists on disk from a previous visit (same content, different visit)
    const storagePath = await storeFile(fileHash, req.file);

    // Insert DB record
    const fileRecord = await db.createUploadedFile({
      visitId,
      originalName:  req.file.originalname,
      fileHash,
      fileSizeBytes: req.file.size,
      storagePath,
      fileFormat,
      uploadedBy:    req.user.id,
    });

    log.info('[upload] File accepted', {
      file_id:  fileRecord.id,
      visit_id: visitId,
      file:     req.file.originalname,
      size_kb:  Math.round(req.file.size / 1024),
      format:   fileRecord.file_format,
    });

    // Respond immediately — parse happens in background
    res.status(201).json(fileRecord);

    // Kick off background parse (does not block response)
    setImmediate(() => parseInBackground(fileRecord, visitId));
    gaiaSync.kick();   // copied to GAIA only once the visit is submitted
  } catch (err) {
    next(err);
  }
});

// =============================================================
// POST /api/files/:id/reparse
// Re-triggers background parsing for a file stuck in pending/error.
// =============================================================
router.post('/:id/reparse', requireRole('technician'), async (req, res, next) => {
  try {
    const fileRecord = await db.getFileById(parseInt(req.params.id, 10));
    if (!fileRecord) return res.status(404).json({ error: 'File not found' });

    if (!fs.existsSync(fileRecord.storage_path)) {
      return res.status(404).json({ error: 'File not found on disk — cannot reparse' });
    }
    if (hasError(fileRecord) && !(await canResolveErrors(req.user, fileRecord))) {
      return res.status(403).json({ error: NOT_YOURS });
    }

    // Reset status so background parse will run cleanly
    await db.resetFileToPending(fileRecord.id);

    res.json({ message: 'Reparse triggered', file_id: fileRecord.id });

    setImmediate(() => parseInBackground(fileRecord, fileRecord.visit_id));
  } catch (err) {
    next(err);
  }
});

// =============================================================
// POST /api/files/:id/delete
// Removes DB record, raw_measurements, and the file from disk.
// =============================================================
router.post('/:id/delete', requireRole('technician'), async (req, res, next) => {
  try {
    const fileRecord = await db.getFileById(parseInt(req.params.id, 10));
    if (!fileRecord) return res.status(404).json({ error: 'File not found' });
    if (hasError(fileRecord) && !(await canResolveErrors(req.user, fileRecord))) {
      return res.status(403).json({ error: NOT_YOURS });
    }

    // A copy already in GAIA is kept there under _superseded/
    await gaiaSync.recordSuperseded(fileRecord, 'removed', { userId: req.user.id });
    // CASCADE on file_id FK removes raw_measurements automatically
    await db.deleteUploadedFile(fileRecord.id);
    await unlinkIfUnused(fileRecord.storage_path);

    // The file's readings are gone: recalculate the station's results so they no longer include them
    if (fileRecord.parse_status === 'parsed') {
      db.getVisitById(fileRecord.visit_id).then(v => reprocessStation(v))
        .catch(e => log.error('[delete] Reprocess failed', { file_id: fileRecord.id, error: e.message }));
    }

    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

// =============================================================
// POST /api/files/:id/replace   (multipart field: file)
// Swap a file that could not be read for a corrected one on the same visit. The old file, its readings
// and its stored copy are removed, the new file is parsed, and the station's derived results are
// recalculated. Not limited by the 7-day add-file window.
// =============================================================
router.post('/:id/replace', upload.single('file'), async (req, res, next) => {
  try {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded. Use multipart field name: file' });

    const oldFile = await db.getFileById(parseInt(req.params.id, 10));
    if (!oldFile) return res.status(404).json({ error: 'File not found' });
    // Rainfall errors are set on every file at the station and usually come from processing, not one
    // bad file: those are retried with Reparse. Only files that could not be read are replaced.
    if (oldFile.parse_status !== 'error') {
      return res.status(409).json({ error: 'Only files that could not be read can be replaced. Use Reparse for rainfall errors.' });
    }
    if (!(await canResolveErrors(req.user, oldFile))) {
      return res.status(403).json({ error: NOT_YOURS });
    }

    const visit      = await db.getVisitById(oldFile.visit_id);
    // Only the logger file types this kind of station produces (all of them have a parser).
    const fileFormat = detectFileFormat(req.file.originalname, req.file.buffer);
    const allowed    = REPLACE_FORMATS[visit.data_family];
    if (!allowed || !allowed.formats.includes(fileFormat)) {
      return res.status(400).json({ error: allowed ? `This station only accepts ${allowed.label}.` : 'Files on this station cannot be replaced.' });
    }

    const fileHash = crypto.createHash('sha256').update(req.file.buffer).digest('hex');
    if (fileHash === oldFile.file_hash) {
      return res.status(400).json({ error: 'This is the same file that has errors. Choose the corrected file.' });
    }
    const sameInVisit = await db.getFileByHashAndVisit(fileHash, oldFile.visit_id);
    if (sameInVisit) {
      return res.status(409).json({ error: `This file is already on the visit as ${sameInVisit.original_name}.` });
    }

    const storagePath = await storeFile(fileHash, req.file);
    const newFile = await db.createUploadedFile({
      visitId:       oldFile.visit_id,
      originalName:  req.file.originalname,
      fileHash,
      fileSizeBytes: req.file.size,
      storagePath,
      fileFormat,
      uploadedBy:    req.user.id,
    });

    // A copy of the old file already in GAIA moves to _superseded/; the new one continues its name
    await gaiaSync.recordSuperseded(oldFile, 'replaced', { replacedById: newFile.id, userId: req.user.id });
    // CASCADE on file_id FK removes the old file's raw_measurements
    await db.deleteUploadedFile(oldFile.id);
    await unlinkIfUnused(oldFile.storage_path);

    db.recordAudit({
      actorId: req.user.id, action: 'file.replace', targetType: 'file', targetId: newFile.id, requestId: req.id,
      detail: {
        visit_id: oldFile.visit_id, station_id: visit.station_id,
        old_file_id: oldFile.id, old_name: oldFile.original_name, old_hash: oldFile.file_hash,
        old_error: oldFile.parse_error ?? oldFile.rainfall_error ?? null,
        new_name: newFile.original_name, new_hash: fileHash,
      },
    });
    log.info('[replace] File replaced', { old_file_id: oldFile.id, new_file_id: newFile.id, visit_id: oldFile.visit_id });

    res.status(201).json(newFile);

    setImmediate(() => parseInBackground(newFile, newFile.visit_id, { reprocessOnFailure: true }));
    gaiaSync.kick();
  } catch (err) {
    next(err);
  }
});

// =============================================================
// GET /api/files/:id/download
// =============================================================
router.get('/:id/download', async (req, res, next) => {
  try {
    const fileRecord = await db.getFileById(parseInt(req.params.id, 10));

    if (!fileRecord) {
      return res.status(404).json({ error: 'File not found' });
    }

    if (!fs.existsSync(fileRecord.storage_path)) {
      return res.status(404).json({ error: 'File not found on disk' });
    }

    res.setHeader('Content-Disposition', `attachment; filename="${fileRecord.original_name}"`);
    res.setHeader('Content-Type', 'application/octet-stream');
    fs.createReadStream(fileRecord.storage_path).pipe(res);
  } catch (err) {
    next(err);
  }
});

module.exports = router;
module.exports.parseInBackground = parseInBackground;
