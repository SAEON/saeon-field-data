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
const fileIdentity = require('../services/fileIdentity');
const loggerTable  = require('../services/loggerTable');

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

// Start of a stored file as text; cut: the file is longer than what was read
function readStoredHead(storagePath) {
  const fd = fs.openSync(storagePath, 'r');
  try {
    const buf = Buffer.alloc(loggerTable.HEAD_BYTES);
    const n   = fs.readSync(fd, buf, 0, buf.length, 0);
    return { text: buf.toString('utf8', 0, n), cut: n === buf.length };
  } finally {
    fs.closeSync(fd);
  }
}

// May this file be added to the visit? Checks the number of files on the visit and, for Campbell and STOM files, that
// it is a five-minute, 10-minute, hourly or daily table the visit does not already have. Returns null, or { code, message }.
async function checkVisitSlot({ visit, fileName, buffer, format, replacingId = null }) {
  const others = (await db.getVisitFileHeads(visit.id)).filter(f => f.id !== replacingId);
  if (replacingId == null && others.length >= loggerTable.maxFilesFor(visit.data_family)) {
    return { code: 'file_limit', message: loggerTable.fileLimitMessage(visit.data_family, others.length) };
  }
  const TABLE_FORMATS = ['campbell_toa5', 'saeon_stom'];
  if (!TABLE_FORMATS.includes(format)) return null;
  const table = loggerTable.checkTable(fileName, buffer.subarray(0, loggerTable.HEAD_BYTES).toString('utf8'), buffer.length > loggerTable.HEAD_BYTES);
  if (!table.ok) return { code: 'table_not_allowed', message: table.message };
  for (const f of others) {
    if (!TABLE_FORMATS.includes(f.file_format) || !f.storage_path) continue;
    let step = null;
    try { const head = readStoredHead(f.storage_path); step = loggerTable.readTable(head.text, head.cut)?.step ?? null; }
    catch { /* stored copy not readable: not compared */ }
    if (step === table.step) return { code: 'table_repeated', message: loggerTable.sameTableMessage(step, f.original_name) };
  }
  return null;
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

  let stationId    = null;
  let clearedRange = null;   // other files' values this read removed (buffer parsers), to bring back if it fails
  try {
    const visit          = await db.getVisitById(visitId);
    stationId            = visit?.station_id ?? null;
    const phenMap        = await db.getAllPhenomena();
    const activeColMaps  = await db.getActiveColumnMappings();
    log.info('[parse] Station context', { file_id: fileRecord.id, station_id: visit?.station_id, data_family: visit?.data_family });

    // Streaming parsers receive filePath and return { streamName, stream: AsyncGenerator }.
    // Buffer-based parsers (e.g. solonist XML) receive a Buffer and return { streamName, measurements[], metadata }.
    // Both are normalised below into a single async-iterable interface.
    // A file held by the wrong-station check is only read again after someone says Yes
    const current = await db.getFileById(fileRecord.id);
    if (current?.identity_status === 'needs_confirm') {
      throw new Error(current.parse_error || 'Held: answer "Yes, right station" first.');
    }

    let result;
    let parserOpts = null;
    let bufferRows = null;
    if (parser.streaming) {
      const standardNames = Object.fromEntries(Object.keys(phenMap).map(n => [n.toLowerCase(), n]));
      parserOpts = { extraMappings: activeColMaps, standardNames, phenomena: phenMap };
      result = await parser(fileRecord.storage_path, parserOpts);
    } else {
      const buffer = fs.readFileSync(fileRecord.storage_path);
      const parsed = await parser(buffer);
      bufferRows = parsed.measurements;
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
            ? 'File is from a barologger (air pressure) but this station is not marked as a barologger.'
            : 'File is from a level logger (depth in metres) but this station is marked as a barologger.'
        );
      }
    }

    const streamId = await db.getOrCreateStream(visit.station_id, result.streamName);

    // ── Wrong-station check: values (new uploads and replacements, before any data changes) ──
    if (opts.checkStation && current?.identity_status !== 'confirmed') {
      const range = await db.getStreamRangeExcludingFile(streamId, fileRecord.id);
      if (range) {
        const rows = bufferRows
          ? bufferRows
          : await rowsInRange((await parser(fileRecord.storage_path, parserOpts)).stream, range);
        const verdict = await fileIdentity.checkOverlap({ streamId, fileId: fileRecord.id, rows });
        if (verdict.mismatch) {
          await db.holdFileForStation(fileRecord.id, { ...(current?.identity_detail || {}), values: verdict.detail });
          log.warn('[parse] Held: values differ from FDS data', { file_id: fileRecord.id, station_id: visit.station_id, ...verdict.detail });
          throw new Error(verdict.message);
        }
      }
    }

    // Clear any previous parse of this file (handles reparse), then clear any
    // overlapping measurements from other files so new data wins on re-upload.
    await db.deleteMeasurementsByFile(fileRecord.id);
    const preMeta = result._metadata || {};
    if (preMeta.date_range_start && preMeta.date_range_end) {
      await db.deleteMeasurementsInRange(streamId, preMeta.date_range_start, preMeta.date_range_end, fileRecord.id);
      clearedRange = { stream_name: result.streamName, date_range_start: preMeta.date_range_start, date_range_end: preMeta.date_range_end };
    }

    // Insert in 20K-row chunks, up to 4 chunks concurrently.
    const CHUNK_SIZE  = 20000;
    const CONCURRENCY = 4;

    let chunk   = [];
    let pending = []; // full chunks waiting to be inserted
    let dateRangeStart = null;
    let dateRangeEnd   = null;
    let recordCount    = 0;
    let valuesFrom     = null;   // first and last time of every value written, for the overlap step below
    let valuesTo       = null;

    async function flush(force = false) {
      while (pending.length >= CONCURRENCY || (force && pending.length > 0)) {
        const batch = pending.splice(0, CONCURRENCY);
        // Wait for every insert of the batch, so none finishes after a failure has cleaned up the file's values
        const results = await Promise.allSettled(batch.map(c => db.bulkInsertMeasurements(fileRecord.id, c)));
        const failed  = results.find(r => r.status === 'rejected');
        if (failed) throw failed.reason;
      }
    }

    for await (const rowMeasurements of result.stream) {
      for (const m of rowMeasurements) {
        const phenomenon = phenMap[m.phenomenon_name];
        if (!phenomenon) continue;

        if (!valuesFrom || m.measured_at < valuesFrom) valuesFrom = m.measured_at;
        if (!valuesTo   || m.measured_at > valuesTo)   valuesTo   = m.measured_at;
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

    // Streamed files are added next to what is stored: where another file holds the same logger table, phenomenon
    // and time, keep only the value of the file uploaded last (so a reread of an older file never takes over)
    if (parser.streaming && valuesFrom) {
      await db.removeOverlappedValues(fileRecord.id, streamId, valuesFrom, valuesTo);
    }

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
      loggerModel:         meta.logger_model        ?? null,
      loggerOs:            meta.logger_os           ?? null,
      loggerProgram:       meta.logger_program      ?? null,
      loggerProgramSig:    meta.logger_program_sig  ?? null,
      loggerTable:         meta.logger_table        ?? null,
    });

    log.info('[parse] Complete', {
      file_id:    fileRecord.id,
      records:    resolvedCount,
      stream:     result.streamName,
      from:       resolvedStart,
      to:         resolvedEnd,
      ms:         Date.now() - parseStart,
    });

    if (meta.unitConversions?.length) {
      log.info('[parse] Pressure converted to the FDS unit', { file_id: fileRecord.id, columns: meta.unitConversions });
    }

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
      if (station?.serial_no && station.serial_no !== meta.serial
          && !(await db.hasSerialMismatchReading(fileRecord.visit_id, meta.serial))) {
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
        // The file may have been removed while it was being read: then its note goes too
        if (!(await db.getFileById(fileRecord.id))) await db.removeSerialMismatchReading(fileRecord.visit_id, meta.serial);
      }
    }

    // Trigger gap and rainfall processing after a successful parse
    reprocessStation(visit);
  } catch (err) {
    log.error('[parse] Failed', { file_id: fileRecord.id, error: err.message, stack: err.stack?.split('\n')[1]?.trim() });
    await db.updateFileParseError(fileRecord.id, err.message);
    // A file that could not be read keeps no values: remove what it wrote before failing, and read again the
    // files whose values it had already removed for its period.
    const removed = await db.deleteMeasurementsByFile(fileRecord.id).catch(() => 0);
    if (clearedRange) {
      await restoreOverlappingFiles({ ...fileRecord, ...clearedRange }, stationId)
        .catch(e => log.error('[parse] Restore after failure failed', { file_id: fileRecord.id, error: e.message }));
    }
    // A replacement removed the old file's readings: recalculate even though the new file failed,
    // so derived results no longer include data that is gone.
    if (opts.reprocessOnFailure || removed > 0 || clearedRange) {
      db.getVisitById(visitId).then(v => reprocessStation(v))
        .catch(e => log.error('[parse] Reprocess after failure failed', { file_id: fileRecord.id, error: e.message }));
    }
  }
}

// Measurements of a (second) read of a streaming file that fall within the stored range. Stops once the
// file has passed the range (files are in time order) or enough times were found.
async function rowsInRange(stream, range) {
  const from = new Date(range.from_at).getTime();
  const to   = new Date(range.to_at).getTime();
  const rows = [];
  const times = new Set();
  for await (const rowMeasurements of stream) {
    let past = false;
    for (const m of rowMeasurements) {
      const ms = new Date(m.measured_at).getTime();
      if (ms > to) { past = true; continue; }
      if (ms < from) continue;
      rows.push(m);
      times.add(ms);
    }
    if ((past && rows.length) || times.size >= 2000) break;
  }
  return rows;
}

// After a read file is removed, replaced or fails: read the station's other files for the same period again, so
// values it pushed out come back.
async function restoreOverlappingFiles(removedFile, stationId) {
  let parser;
  try { parser = require(`../parsers/${formatToModule(removedFile.file_format)}`); } catch { return; }
  let others = await db.getOverlappingParsedFiles(removedFile, stationId);
  // A streamed file only took over values of files uploaded before it
  if (parser.streaming) others = others.filter(f => uploadedBefore(f, removedFile));
  for (const f of others) {
    log.info('[restore] Re-reading file after a file was removed', { file_id: f.id, removed_file_id: removedFile.id });
    await parseInBackground(f, f.visit_id);
  }
}

function uploadedBefore(a, b) {
  const ta = new Date(a.uploaded_at).getTime();
  const tb = new Date(b.uploaded_at).getTime();
  return ta < tb || (ta === tb && a.id < b.id);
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

    // File limit per visit and the logger table check: refused before anything is stored
    const slot = await checkVisitSlot({ visit, fileName: req.file.originalname, buffer: req.file.buffer, format: fileFormat });
    if (slot) {
      log.warn('[upload] Refused', { visit_id: visitId, file: req.file.originalname, code: slot.code });
      return res.status(400).json({ error: slot.message, code: slot.code });
    }

    // Wrong-station check (header): refused before anything is stored unless the person said Yes
    const identity  = await fileIdentity.checkUpload({ format: fileFormat, buffer: req.file.buffer, stationId: visit.station_id });
    const saidYes   = ['1', 'true'].includes(String(req.body?.confirm_station || ''));
    if (identity.status === 'mismatch' && !saidYes) {
      log.warn('[upload] Refused: file may be from another station', { visit_id: visitId, station_id: visit.station_id, file: req.file.originalname, reasons: identity.reasons });
      return res.status(409).json({ error: identity.message, code: 'station_mismatch', reasons: identity.reasons });
    }
    const confirmed = identity.status === 'mismatch';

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
      identityStatus:      confirmed ? 'confirmed' : identity.status,
      identityDetail:      { file: identity.file || null, reasons: identity.reasons },
      identityConfirmedBy: confirmed ? req.user.id : null,
    });
    if (confirmed) {
      db.recordAudit({
        actorId: req.user.id, action: 'file.station_confirmed', targetType: 'file', targetId: fileRecord.id, requestId: req.id,
        detail: { visit_id: visitId, station_id: visit.station_id, name: fileRecord.original_name, reasons: identity.reasons },
      });
    }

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
    setImmediate(() => parseInBackground(fileRecord, visitId, { checkStation: true }));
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
    if (fileRecord.identity_status === 'needs_confirm') {
      return res.status(409).json({ error: 'Held: answer "Yes, right station", or remove the file.' });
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
    const wasConfirmed = fileRecord.identity_status === 'confirmed';
    if ((hasError(fileRecord) || wasConfirmed) && !(await canResolveErrors(req.user, fileRecord))) {
      return res.status(403).json({ error: wasConfirmed ? 'Only the uploader or an admin data manager can remove this file.' : NOT_YOURS });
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
    if (wasConfirmed) {
      db.recordAudit({
        actorId: req.user.id, action: 'file.confirmed_removed', targetType: 'file', targetId: fileRecord.id, requestId: req.id,
        detail: { visit_id: fileRecord.visit_id, name: fileRecord.original_name, hash: fileRecord.file_hash },
      });
    }
    await db.removeSerialMismatchReading(fileRecord.visit_id, fileRecord.logger_serial).catch(() => {});
    if (fileRecord.parse_status === 'parsed') {
      db.getVisitById(fileRecord.visit_id)
        .then(v => restoreOverlappingFiles(fileRecord, v?.station_id))
        .catch(e => log.error('[delete] Restore failed', { file_id: fileRecord.id, error: e.message }));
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
    const oldConfirmed = oldFile.identity_status === 'confirmed';
    if (oldFile.parse_status !== 'error' && !oldConfirmed) {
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

    // Logger table check (the file being replaced does not count)
    const slot = await checkVisitSlot({ visit, fileName: req.file.originalname, buffer: req.file.buffer, format: fileFormat, replacingId: oldFile.id });
    if (slot) {
      log.warn('[replace] Refused', { old_file_id: oldFile.id, file: req.file.originalname, code: slot.code });
      return res.status(400).json({ error: slot.message, code: slot.code });
    }

    // Wrong-station check on the new file (the file being replaced does not count as history)
    const identity = await fileIdentity.checkUpload({ format: fileFormat, buffer: req.file.buffer, stationId: visit.station_id, excludeFileId: oldFile.id });
    const saidYes  = ['1', 'true'].includes(String(req.body?.confirm_station || ''));
    if (identity.status === 'mismatch' && !saidYes) {
      log.warn('[replace] Refused: file may be from another station', { old_file_id: oldFile.id, station_id: visit.station_id, reasons: identity.reasons });
      return res.status(409).json({ error: identity.message, code: 'station_mismatch', reasons: identity.reasons });
    }
    const confirmed = identity.status === 'mismatch';

    const storagePath = await storeFile(fileHash, req.file);
    const newFile = await db.createUploadedFile({
      visitId:       oldFile.visit_id,
      originalName:  req.file.originalname,
      fileHash,
      fileSizeBytes: req.file.size,
      storagePath,
      fileFormat,
      uploadedBy:    req.user.id,
      identityStatus:      confirmed ? 'confirmed' : identity.status,
      identityDetail:      { file: identity.file || null, reasons: identity.reasons },
      identityConfirmedBy: confirmed ? req.user.id : null,
    });
    if (confirmed) {
      db.recordAudit({
        actorId: req.user.id, action: 'file.station_confirmed', targetType: 'file', targetId: newFile.id, requestId: req.id,
        detail: { visit_id: oldFile.visit_id, station_id: visit.station_id, name: newFile.original_name, reasons: identity.reasons },
      });
    }

    // A copy of the old file already in GAIA moves to _superseded/; the new one continues its name
    await gaiaSync.recordSuperseded(oldFile, 'replaced', { replacedById: newFile.id, userId: req.user.id });
    // CASCADE on file_id FK removes the old file's raw_measurements
    await db.deleteUploadedFile(oldFile.id);
    await unlinkIfUnused(oldFile.storage_path);
    await db.removeSerialMismatchReading(oldFile.visit_id, oldFile.logger_serial).catch(() => {});

    db.recordAudit({
      actorId: req.user.id, action: 'file.replace', targetType: 'file', targetId: newFile.id, requestId: req.id,
      detail: {
        visit_id: oldFile.visit_id, station_id: visit.station_id,
        old_file_id: oldFile.id, old_name: oldFile.original_name, old_hash: oldFile.file_hash,
        old_error: oldFile.parse_error ?? oldFile.rainfall_error ?? null,
        old_confirmed_station: oldConfirmed,
        new_name: newFile.original_name, new_hash: fileHash,
      },
    });
    log.info('[replace] File replaced', { old_file_id: oldFile.id, new_file_id: newFile.id, visit_id: oldFile.visit_id });

    res.status(201).json(newFile);

    setImmediate(async () => {
      // A file that was read: bring back the values it pushed out before the new file is read
      if (oldFile.parse_status === 'parsed') {
        await restoreOverlappingFiles(oldFile, visit.station_id)
          .catch(e => log.error('[replace] Restore failed', { old_file_id: oldFile.id, error: e.message }));
      }
      parseInBackground(newFile, newFile.visit_id, { reprocessOnFailure: true, checkStation: true });
    });
    gaiaSync.kick();
  } catch (err) {
    next(err);
  }
});

// =============================================================
// POST /api/files/:id/confirm-station
// A file held because its values differ from FDS data: the uploader or an admin data manager says it does
// belong to this station. Recorded (who, when, audit) and the file is read.
// =============================================================
router.post('/:id/confirm-station', async (req, res, next) => {
  try {
    const fileRecord = await db.getFileById(parseInt(req.params.id, 10));
    if (!fileRecord) return res.status(404).json({ error: 'File not found' });
    if (fileRecord.identity_status !== 'needs_confirm') {
      return res.status(409).json({ error: 'This file is not waiting for an answer.' });
    }
    if (!(await canResolveErrors(req.user, fileRecord))) return res.status(403).json({ error: NOT_YOURS });

    const updated = await db.confirmFileStation(fileRecord.id, req.user.id);
    if (!updated) return res.status(409).json({ error: 'This file is not waiting for an answer.' });
    await db.resetFileToPending(fileRecord.id);

    db.recordAudit({
      actorId: req.user.id, action: 'file.station_confirmed', targetType: 'file', targetId: fileRecord.id, requestId: req.id,
      detail: { visit_id: fileRecord.visit_id, name: fileRecord.original_name, values: fileRecord.identity_detail?.values ?? null },
    });
    log.info('[confirm-station] File confirmed as this station', { file_id: fileRecord.id });

    res.json({ id: fileRecord.id, identity_status: 'confirmed' });
    setImmediate(() => parseInBackground(updated, updated.visit_id));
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
module.exports.restoreOverlappingFiles = restoreOverlappingFiles;
