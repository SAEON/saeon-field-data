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
router.get('/oversight/issues', handler(req => an.getOversightIssues(days(req))));
router.get('/oversight/compare', async (req, res, next) => {
  try {
    const family = ['met', 'rainfall', 'groundwater'].includes(req.query.family) ? req.query.family : 'met';
    res.json(await an.getOversightCompare(family, days(req)));
  } catch (err) { next(err); }
});
router.get('/oversight/stations/:id', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!Number.isInteger(id)) return res.status(400).json({ error: 'Invalid station' });
    const d = await an.getOversightStation(id, days(req));
    if (!d) return res.status(404).json({ error: 'Station not found' });
    res.json(d);
  } catch (err) { next(err); }
});
// The data held around a place of interest: ?station=&from=&to=[&focus=&visit=]
router.get('/oversight/context', async (req, res, next) => {
  try {
    const id = parseInt(req.query.station, 10);
    const from = new Date(req.query.from), to = new Date(req.query.to);
    const visit = req.query.visit ? parseInt(req.query.visit, 10) : null;
    if (!Number.isInteger(id) || isNaN(from) || isNaN(to) || to <= from || (req.query.visit && !Number.isInteger(visit))) {
      return res.status(400).json({ error: 'Invalid station, dates or visit' });
    }
    if ((to - from) / 86400000 > an.MAX_WINDOW_DAYS) return res.status(400).json({ error: `Choose at most ${an.MAX_WINDOW_DAYS} days` });
    const focus = typeof req.query.focus === 'string' && /^[a-z0-9_]{1,64}$/.test(req.query.focus) ? req.query.focus : null;
    const d = await an.getOversightContext(id, from, to, focus, visit);
    if (!d) return res.status(404).json({ error: 'Station not found' });
    res.json(d);
  } catch (err) { next(err); }
});
router.get('/audit',   handler(req => an.getAudit(Math.min(parseInt(req.query.limit, 10) || 100, 500))));

module.exports = router;
