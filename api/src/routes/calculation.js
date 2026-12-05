// calculation.js — rerun a station's calculation (rainfall totals or groundwater levels) and record the outcome,
// so a fixed calculation error clears from the Errors tab. Met stations have no calculation.
//
// While the station has calculation errors, only the person who uploaded one of those files or a data manager
// with the admin flag may rerun it (the same rule as resolving file errors). Otherwise leads and above may.

const express = require('express');
const router  = express.Router();
const db      = require('../db/queries');
const { requireAuth, ROLE_HIERARCHY } = require('../middleware/auth');
const { calculateStation, hasCalculation } = require('../services/stationFiles');

router.use(requireAuth);

async function rerun(req, res, next) {
  try {
    const stationId = parseInt(req.params.id, 10);
    const station   = await db.getStationById(stationId);
    if (!station) return res.status(404).json({ error: 'Station not found' });
    if (!hasCalculation(station.data_family)) {
      return res.status(400).json({ error: 'This station type has no calculation to rerun.' });
    }

    const isAdminDM = req.user.isAdmin && req.user.roles?.[0] === 'data_manager';
    const uploaders = await db.getCalcErrorUploaders(stationId);
    const allowed   = uploaders.length > 0
      ? isAdminDM || uploaders.includes(req.user.id)
      : isAdminDM || (ROLE_HIERARCHY[req.user.roles?.[0]] ?? 0) >= ROLE_HIERARCHY['technician_lead'];
    if (!allowed) {
      return res.status(403).json({ error: 'Only the person who uploaded these files or a data manager with admin rights can rerun the calculation.' });
    }

    const audit = detail => db.recordAudit({ actorId: req.user.id, action: 'calculation.rerun', targetType: 'station',
      targetId: stationId, requestId: req.id, detail: { family: station.data_family, ...detail } });
    try {
      const result = await calculateStation(stationId, station.data_family);
      audit({ ok: true });
      res.json({ ok: true, station_id: stationId, ...result });
    } catch (e) {
      audit({ ok: false, error: e.message });
      res.status(422).json({ error: e.message });
    }
  } catch (err) {
    next(err);
  }
}

// POST /api/stations/:id/calculate
router.post('/:id/calculate', rerun);
// Older paths, kept so existing callers keep working
router.post('/:id/rainfall/process', rerun);

module.exports = router;
