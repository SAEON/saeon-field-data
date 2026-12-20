const express = require('express');
const router  = express.Router();
const db      = require('../db/queries');
const { requireAuth, requireRole, ROLE_HIERARCHY } = require('../middleware/auth');

router.use(requireAuth);

// GET /api/stations
// ?registry=true (technician_lead+) — includes inactive stations for the registry UI
router.get('/', async (req, res, next) => {
  try {
    const callerLevel = ROLE_HIERARCHY[req.user.roles[0]] ?? 0;
    if (req.query.registry === 'true' && callerLevel >= ROLE_HIERARCHY['technician_lead']) {
      const stations = await db.getAllStationsRegistry();
      return res.json(stations);
    }
    const assignedTo = callerLevel < ROLE_HIERARCHY['technician_lead'] ? req.user.id : null;
    const stations = await db.getAllStationsWithLastVisit(assignedTo);
    res.json(stations);
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/barologgers
router.get('/barologgers', async (req, res, next) => {
  try {
    res.json(await db.getBarologgerStations());
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/logger-snapshots
// Returns the most recent temp_c and batt_v from raw_measurements per station —
// used to surface logger conditions on the station list screen.
router.get('/logger-snapshots', async (req, res, next) => {
  try {
    res.json(await db.getStationLoggerSnapshots());
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/logger-identities
// Loggers seen on accepted files at every station; the app keeps a copy to ask before uploading a file
// that may be from another station (also offline).
router.get('/logger-identities', async (req, res, next) => {
  try {
    const [loggers, stations] = await Promise.all([db.getLoggerIdentities(), db.getStationSerials()]);
    res.json({ loggers, stations });
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/:id/raw-tips?from=&to=
router.get('/:id/raw-tips', async (req, res, next) => {
  try {
    const id   = parseInt(req.params.id, 10);
    const from = req.query.from || null;
    const to   = req.query.to   || null;
    const tips = await db.getRawTipsForStationFiltered(id, { from, to });
    res.json({ tips });
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/:id/last-visit
// What earlier visits recorded here (site notes, condition answers, per-sensor maintenance answers) so the
// next visit can offer them as a starting point.
router.get('/:id/last-visit', async (req, res, next) => {
  try {
    res.json(await db.getLastVisitSnapshot(parseInt(req.params.id, 10)));
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/:id/power-specs
// Latest solar capacity / charge controller model / battery capacity recorded at this station
// (any technician) — used to prefill the met visit form.
router.get('/:id/power-specs', async (req, res, next) => {
  try {
    const rows = await db.getLatestPowerSpecs(parseInt(req.params.id, 10));
    res.json(Object.fromEntries(rows.map(r => [r.reading_type, r.value_numeric ?? r.value_text])));
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/:id/logger-programs
// Logger programs (name + signature) seen in this station's Campbell files, newest first.
router.get('/:id/logger-programs', async (req, res, next) => {
  try {
    res.json(await db.getStationLoggerPrograms(parseInt(req.params.id, 10)));
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/:id
router.get('/:id', async (req, res, next) => {
  try {
    const id      = parseInt(req.params.id, 10);
    const station = await db.getStationById(id);

    if (!station) {
      return res.status(404).json({ error: 'Station not found' });
    }

    const [streams, lastVisit] = await Promise.all([
      db.getStationStreams(id),
      db.getStationLastVisit(id),
    ]);

    res.json({ ...station, streams, last_visit: lastVisit });
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/:id/coverage
// Data date coverage per stream for a station.
router.get('/:id/coverage', async (req, res, next) => {
  try {
    const id       = parseInt(req.params.id, 10);
    const station  = await db.getStationById(id);
    if (!station) return res.status(404).json({ error: 'Station not found' });

    const coverage = await db.getStationDataCoverage(id);
    res.json({ station_id: id, coverage });
  } catch (err) {
    next(err);
  }
});

// =============================================================
// POST /api/stations  (technician_lead only)
// =============================================================
router.post('/', requireRole('technician_lead'), async (req, res, next) => {
  try {
    const {
      name, display_name, data_family, region, node,
      latitude, longitude, elevation_m, notes,
      visit_frequency_days, assigned_technician_id, serial_no, asset_no,
      is_barologger, casing_ht_m, baro_station_id,
      well_depth_m, survey_method, surveyed_at,
    } = req.body;

    if (!name || !display_name || !data_family || !node) {
      return res.status(400).json({ error: 'name, display_name, data_family, and node are required' });
    }

    const station = await db.createStation({
      name, displayName: display_name, dataFamily: data_family,
      region, node, latitude, longitude, elevationM: elevation_m,
      notes, visitFrequencyDays: visit_frequency_days,
      assignedTechnicianId: assigned_technician_id, serialNo: serial_no ?? null, assetNo: asset_no ?? null,
      isBarologger: is_barologger ?? false,
      casingHtM: casing_ht_m ?? null, baroStationId: baro_station_id ?? null,
      wellDepthM: well_depth_m ?? null, surveyMethod: survey_method ?? null,
      surveyedAt: surveyed_at ?? null,
    });

    // Seed instrument_history for rainfall stations created with a serial or asset number
    if (data_family === 'rainfall' && (serial_no || asset_no)) {
      await db.createInstrumentRecord({
        stationId:      station.id,
        instrumentType: 'raingauge',
        serialNo:       serial_no || null,
        assetNo:        asset_no || null,
        mmPerTip:       0.254,
        visitId:        null,
        effectiveFrom:  new Date().toISOString(),
        recordedBy:     req.user.id,
        notes:          'Initial instrument registered at station creation',
      });
    }

    res.status(201).json(station);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Station name already exists' });
    next(err);
  }
});

// =============================================================
// POST /api/stations/:id  (technician_lead only)
// =============================================================
router.post('/:id', requireRole('technician_lead'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const station = await db.getStationById(id);
    if (!station) return res.status(404).json({ error: 'Station not found' });

    const {
      name, display_name, data_family, region, node,
      latitude, longitude, elevation_m, notes,
      visit_frequency_days, assigned_technician_id, active, serial_no, asset_no,
      is_barologger, casing_ht_m, baro_station_id,
      well_depth_m, survey_method, surveyed_at,
    } = req.body;

    const updated = await db.updateStation(id, {
      name, displayName: display_name, dataFamily: data_family,
      region, node, latitude, longitude, elevationM: elevation_m,
      notes, visitFrequencyDays: visit_frequency_days,
      assignedTechnicianId: assigned_technician_id, active,
      serialNo: serial_no, assetNo: asset_no,
      isBarologger: is_barologger, casingHtM: casing_ht_m,
      baroStationId: baro_station_id,
      wellDepthM: well_depth_m, surveyMethod: survey_method, surveyedAt: surveyed_at,
    });

    res.json(updated);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'Station name already exists' });
    next(err);
  }
});

// =============================================================
// DELETE /api/stations/:id  (technician_lead only — soft delete)
// Sets active = false. Hard delete not permitted (visit history preserved).
// =============================================================
router.post('/:id/deactivate', requireRole('technician_lead'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const station = await db.getStationById(id);
    if (!station) return res.status(404).json({ error: 'Station not found' });

    await db.deactivateStation(id);
    res.status(204).end();
  } catch (err) {
    next(err);
  }
});

module.exports = router;
