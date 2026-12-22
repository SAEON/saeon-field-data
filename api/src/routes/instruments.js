const express = require('express');
const router  = express.Router();
const db      = require('../db/queries');
const { requireAuth } = require('../middleware/auth');
const { calculateInBackground } = require('../services/stationFiles');

router.use(requireAuth);

// GET /api/stations/:id/instruments
router.get('/:id/instruments', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const station   = await db.getStationById(stationId);
    if (!station) return res.status(404).json({ error: 'Station not found' });

    const history = await db.getInstrumentHistory(stationId);
    res.json(history);
  } catch (err) {
    next(err);
  }
});

// POST /api/stations/:id/instruments
// Records an instrument swap. All roles may record.
// effective_from is derived from the linked visit's visited_at.
router.post('/:id/instruments', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const { instrument_type, mm_per_tip, visit_id, notes } = req.body;
    const clean = v => (typeof v === 'string' && v.trim()) ? v.trim() : null;
    const serial_no = clean(req.body.serial_no);
    const asset_no  = clean(req.body.asset_no);

    if (!instrument_type || (!serial_no && !asset_no)) {
      return res.status(400).json({ error: 'instrument_type and a serial number or an asset number are required' });
    }
    if (!['raingauge', 'datalogger'].includes(instrument_type)) {
      return res.status(400).json({ error: 'instrument_type must be raingauge or datalogger' });
    }
    if (instrument_type === 'raingauge' && mm_per_tip == null) {
      return res.status(400).json({ error: 'mm_per_tip is required for raingauge' });
    }
    if (!visit_id) {
      return res.status(400).json({ error: 'visit_id is required to anchor the effective date' });
    }

    const station = await db.getStationById(stationId);
    if (!station) return res.status(404).json({ error: 'Station not found' });

    const visit = await db.getVisitById(parseInt(visit_id, 10));
    if (!visit) return res.status(404).json({ error: 'Visit not found' });

    const effectiveFrom = visit.visited_at || visit.created_at;

    const record = await db.createInstrumentRecord({
      stationId,
      instrumentType: instrument_type,
      serialNo:       serial_no,
      assetNo:        asset_no,
      mmPerTip:       mm_per_tip ?? null,
      visitId:        parseInt(visit_id, 10),
      effectiveFrom,
      recordedBy:     req.user.id,
      notes,
    });

    // Keep the station's quick-read identifier in sync with the latest registered instrument.
    // Met stations: the registered logger is the latest datalogger record (a swap entered for an older visit does not replace it).
    const latestLogger = station.data_family === 'met' && instrument_type === 'datalogger' ? (await db.getStationLogger(stationId))?.latest_record : null;
    if (!latestLogger || latestLogger.id === record.id) {
      await db.updateStation(stationId, { serialNo: serial_no, assetNo: asset_no });
    }

    // Rainfall reprocess — calibration may have changed
    if (station.data_family === 'rainfall' && instrument_type === 'raingauge') {
      setImmediate(() => calculateInBackground(stationId, 'rainfall'));   // records the outcome on the files
    }

    res.status(201).json(record);
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/:id/logger
// The station's registered logger, and whether its number may still be corrected (no file read from it yet)
router.get('/:id/logger', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const logger = await db.getStationLogger(stationId);
    if (!logger) return res.status(404).json({ error: 'Station not found' });
    const files = await db.countFilesFromLogger(stationId, logger.serial_no);
    res.json({ serial_no: logger.serial_no, asset_no: logger.asset_no, files, can_correct: files === 0 });
  } catch (err) {
    next(err);
  }
});

// POST /api/stations/:id/logger/correct
// Fix a wrongly entered logger serial. Only while no file from that logger has been read at the station;
// after that a new logger is recorded as a swap at a station visit.
router.post('/:id/logger/correct', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const clean = v => (typeof v === 'string' && v.trim()) ? v.trim() : null;
    const serial_no = clean(req.body?.serial_no);
    const asset_no  = clean(req.body?.asset_no);
    if (!serial_no && !asset_no) return res.status(400).json({ error: 'A serial number or an asset number is required' });
    const logger = await db.getStationLogger(stationId);
    if (!logger) return res.status(404).json({ error: 'Station not found' });
    if (await db.countFilesFromLogger(stationId, logger.serial_no) > 0) {
      return res.status(409).json({ error: 'Files from this logger have been read, so its number cannot be changed here. Record a logger swap at a station visit instead.' });
    }
    const rec = logger.latest_record && logger.latest_record.serial_no === logger.serial_no ? logger.latest_record.id : null;
    await db.correctStationLogger(stationId, { serialNo: serial_no, assetNo: asset_no, recordId: rec });
    db.recordAudit({ actorId: req.user?.id, action: 'logger.correct', targetType: 'station', targetId: stationId, requestId: req.id,
      detail: { from: { serial_no: logger.serial_no, asset_no: logger.asset_no }, to: { serial_no, asset_no } } });
    res.json({ serial_no, asset_no });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
