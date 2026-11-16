const express = require('express');
const router  = express.Router();
const an      = require('../db/analytics');
const { requireAuth, requireAdmin } = require('../middleware/auth');

router.use(requireAuth);

// Device events: any signed-in user may report their own (no field data, counts only)
router.post('/events', async (req, res, next) => {
  try {
    const events = Array.isArray(req.body?.events) ? req.body.events : [];
    const stored = await an.recordClientEvents(req.user.id, req.body?.app_version, events);
    res.status(202).json({ stored });
  } catch (err) { next(err); }
});

// Everything below is for admins only
router.use(requireAdmin);

const days = (req) => an.clampDays(req.query.days);
const handler = (fn) => async (req, res, next) => {
  try { res.json(await fn(req)); } catch (err) { next(err); }
};

router.get('/summary', handler(req => an.getSummary(days(req))));
router.get('/users',   handler(req => an.getUsers(days(req))));
router.get('/visits',  handler(req => an.getVisits(days(req))));
router.get('/files',   handler(req => an.getFiles(days(req))));
router.get('/sign-ins', handler(req => an.getSignIns(days(req))));
router.get('/device-events', handler(req => an.getDeviceEvents(days(req))));
router.get('/sessions', handler(() => an.getKratosSessions()));
router.get('/audit',   handler(req => an.getAudit(Math.min(parseInt(req.query.limit, 10) || 100, 500))));

module.exports = router;
