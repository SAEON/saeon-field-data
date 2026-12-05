// rainfall.js — query processed rainfall data. Rerunning the calculation lives in calculation.js.

const express = require('express');
const router  = express.Router();
const db      = require('../db/queries');
const { requireAuth } = require('../middleware/auth');

const VALID_RESOLUTIONS = ['5min', '10min', 'hourly', 'daily', 'saws_daily', 'monthly', 'yearly'];

router.use(requireAuth);

// GET /api/stations/:id/rainfall
router.get('/:id/rainfall', async (req, res, next) => {
  try {
    const stationId  = parseInt(req.params.id, 10);
    const resolution = req.query.resolution || 'daily';

    if (!VALID_RESOLUTIONS.includes(resolution)) {
      return res.status(400).json({ error: `resolution must be one of: ${VALID_RESOLUTIONS.join(', ')}` });
    }

    const defaultFrom = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
    const from = req.query.from || defaultFrom;
    const to   = req.query.to   || new Date().toISOString();

    const data = await db.getRainfallData(stationId, from, to, resolution);
    res.json({ station_id: stationId, resolution, from, to, count: data.length, data });
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/:id/rainfall/summary
router.get('/:id/rainfall/summary', async (req, res, next) => {
  try {
    const stationId  = parseInt(req.params.id, 10);
    const defaultFrom = new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString();
    const from = req.query.from || defaultFrom;
    const to   = req.query.to   || new Date().toISOString();

    const summary = await db.getRainfallSummary(stationId, from, to);
    res.json({ station_id: stationId, from, to, ...summary });
  } catch (err) {
    next(err);
  }
});

// GET /api/stations/:id/gaps
router.get('/:id/gaps', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const gaps = await db.getStationGaps(stationId);
    res.json({ station_id: stationId, count: gaps.length, gaps });
  } catch (err) {
    next(err);
  }
});

// POST /api/stations/:id/rainfall/process → routes/calculation.js (shared with groundwater)

module.exports = router;
