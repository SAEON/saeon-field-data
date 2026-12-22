const express = require('express');
const fs      = require('fs');
const router  = express.Router();
const db      = require('../db/queries');
const { requireAuth, requireRole, requireAdmin } = require('../middleware/auth');
const { parseInBackground } = require('./files');

const VALID_PARAMETERS = new Set(['temperature', 'humidity', 'pressure']);
// Calibration pressure is typed in hPa; outside this range it is a typo or another unit (a kPa value is 10 times smaller)
const PRESSURE_HPA_RANGE = [500, 1100];
function pressureReadingError(n) {
  if (n == null || (n >= PRESSURE_HPA_RANGE[0] && n <= PRESSURE_HPA_RANGE[1])) return null;
  const hint = n >= 50 && n <= 110 ? ` ${n} looks like kPa: enter ${Number((n * 10).toFixed(2))}.` : '';
  return `Pressure is in hPa (${PRESSURE_HPA_RANGE[0]}–${PRESSURE_HPA_RANGE[1]}).${hint}`;
}
const CALIBRATION_ACTIONS = new Set(['passed', 'offset_applied', 'raw_kept', 'replace_sensor']);
// Errors are rounded to 6 decimals before they are compared or stored: 872 − 872.1 is −0.1, not −0.10000000000002274
const round6 = v => Math.round(v * 1e6) / 1e6;

router.use(requireAuth);

router.get('/met/instrument-types', async (req, res, next) => {
  try {
    const types = await db.getAllMetInstrumentTypes();
    res.json(types);
  } catch (err) {
    next(err);
  }
});

router.get('/met/instrument-types/:category', async (req, res, next) => {
  try {
    const types = await db.getMetInstrumentTypesByCategory(req.params.category);
    res.json(types);
  } catch (err) {
    next(err);
  }
});

router.get('/met/transfer-standards', async (req, res, next) => {
  try {
    const standards = await db.getActiveTransferStandards();
    res.json(standards);
  } catch (err) {
    next(err);
  }
});

router.get('/stations/:id/sensors', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const station   = await db.getStationById(stationId);
    if (!station) return res.status(404).json({ error: 'Station not found' });

    const sensors = await db.getActiveSensorsForStation(stationId);
    res.json(sensors);
  } catch (err) {
    next(err);
  }
});

router.get('/stations/:id/sensors/history', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const station   = await db.getStationById(stationId);
    if (!station) return res.status(404).json({ error: 'Station not found' });

    const history = await db.getSensorHistoryForStation(stationId);
    res.json(history);
  } catch (err) {
    next(err);
  }
});

router.get('/stations/:id/met', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const { from, to, category = 'temperature', resolution = 'hour' } = req.query;

    const CATEGORY_PHENOMENA = {
      temperature:  ['temp_air_avg', 'temp_air_min', 'temp_air_max', 'humid_rel_avg', 'temp_dew_avg', 'temp_ground_min'],
      wind:         ['wind_speed_avg', 'wind_dir_avg', 'wind_dir_sd'],
      radiation:    ['rad_short_in_avg'],
      uv:           ['rad_uv_avg'],
      pressure:     ['pressure_atm_avg', 'pressure_vpd_avg'],
      rainfall:     ['rain_tot'],
      soil_temp:    ['temp_soil_avg', 'temp_ground_avg'],
      leaf_wetness: ['leaf_wet_avg'],
      soil_moisture:['moisture_soil_avg'],
      evapo:        ['et_ref_tot'],
    };

    const phenomena = CATEGORY_PHENOMENA[category];
    if (!phenomena) return res.status(400).json({ error: 'Invalid category' });

    const VALID_RES = ['raw', 'hour', 'day'];
    if (!VALID_RES.includes(resolution)) return res.status(400).json({ error: 'Invalid resolution' });

    const fromDate = from || new Date(Date.now() - 30 * 24 * 3600 * 1000).toISOString();
    const toDate   = to   || new Date().toISOString();

    const rows = await db.getMetData(stationId, { from: fromDate, to: toDate, phenomena, resolution });
    res.json(rows);
  } catch (err) {
    next(err);
  }
});

router.get('/stations/:id/calibration-history', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const history   = await db.getCalibrationHistoryForStation(stationId);
    res.json(history);
  } catch (err) {
    next(err);
  }
});

router.post('/stations/:id/sensors', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const { instrument_type_id, sensitivity_value, visit_id, effective_from, notes, replaces_sensor_id } = req.body;
    const clean = v => (typeof v === 'string' && v.trim()) ? v.trim() : null;
    const serial_no      = clean(req.body.serial_no);
    const asset_no       = clean(req.body.asset_no);
    const position_label = clean(req.body.position_label);

    if (!instrument_type_id) {
      return res.status(400).json({ error: 'instrument_type_id is required' });
    }
    if (!visit_id && !effective_from) {
      return res.status(400).json({ error: 'visit_id or effective_from is required' });
    }

    const station = await db.getStationById(stationId);
    if (!station) return res.status(404).json({ error: 'Station not found' });

    let effectiveFrom;
    if (visit_id) {
      const visit = await db.getVisitById(parseInt(visit_id, 10));
      if (!visit) return res.status(404).json({ error: 'Visit not found' });
      effectiveFrom = visit.visited_at || visit.created_at;
    } else {
      effectiveFrom = effective_from;
    }

    const typeRow = await db.getMetInstrumentTypeById(parseInt(instrument_type_id, 10));
    if (!typeRow) return res.status(400).json({ error: 'instrument_type_id not found' });

    // Every sensor needs a serial or an asset number. Models that normally have no serial (soil probes,
    // leaf wetness) may instead be identified by where they are installed.
    if (!serial_no && !asset_no && !(position_label && !typeRow.serial_expected)) {
      return res.status(400).json({ error: typeRow.serial_expected
        ? 'A serial number or an asset number is required for this sensor type'
        : 'A serial number, an asset number or a position label is required for this sensor type' });
    }
    if (typeRow.requires_sensitivity && sensitivity_value == null) {
      return res.status(400).json({ error: 'sensitivity_value is required for this sensor type' });
    }

    const record = await db.assignSensorToStation({
      stationId,
      instrumentTypeId:  parseInt(instrument_type_id, 10),
      serialNo:          serial_no,
      assetNo:           asset_no,
      positionLabel:     position_label,
      replacesSensorId:  replaces_sensor_id ? parseInt(replaces_sensor_id, 10) : null,
      sensitivityValue:  sensitivity_value ?? null,
      effectiveFrom,
      deployedBy:        req.user.id,
      visitId:           visit_id ? parseInt(visit_id, 10) : null,
      notes:             notes ?? null,
    });

    res.status(201).json(record);
  } catch (err) {
    // The database refuses a second active sensor of the same model with the same serial or asset number
    if (err.code === '23505' && /station_sensors_active_(serial|asset)_uq/.test(err.constraint || err.message || '')) {
      const what = /asset/.test(err.constraint || err.message) ? 'asset number' : 'serial number';
      return res.status(409).json({ error: `Another sensor of this model with that ${what} is already deployed. Check the number, or retire the other sensor first.` });
    }
    next(err);
  }
});

// Correct a wrongly entered serial or asset number. Only while nothing is recorded against the sensor:
// after that the sensor is changed by a swap at a station visit, so its history is kept.
router.post('/stations/:id/sensors/:sensorId/edit', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const sensorId  = parseInt(req.params.sensorId, 10);
    const sensor    = await db.getStationSensorById(sensorId);
    if (!sensor || sensor.station_id !== stationId || sensor.effective_to) {
      return res.status(404).json({ error: 'Sensor not found or already retired' });
    }
    const clean = v => (typeof v === 'string' && v.trim()) ? v.trim() : null;
    const serial_no = clean(req.body?.serial_no);
    const asset_no  = clean(req.body?.asset_no);
    const typeRow   = await db.getMetInstrumentTypeById(sensor.instrument_type_id);
    if (!serial_no && !asset_no && !(sensor.position_label && typeRow && !typeRow.serial_expected)) {
      return res.status(400).json({ error: 'A serial number or an asset number is required' });
    }
    if (await db.sensorHasRecords(sensorId)) {
      return res.status(409).json({ error: 'Checks or readings are recorded against this sensor, so its number cannot be changed here. Record a sensor swap at a station visit instead.' });
    }
    const row = await db.updateSensorIdentity(sensorId, { serialNo: serial_no, assetNo: asset_no });
    if (!row) return res.status(404).json({ error: 'Sensor not found or already retired' });
    db.recordAudit({ actorId: req.user?.id, action: 'sensor.correct', targetType: 'station_sensor', targetId: sensorId, requestId: req.id,
      detail: { station_id: stationId, from: { serial_no: sensor.serial_no, asset_no: sensor.asset_no }, to: { serial_no, asset_no } } });
    res.json(row);
  } catch (err) {
    if (err.code === '23505' && /station_sensors_active_(serial|asset)_uq/.test(err.constraint || err.message || '')) {
      const what = /asset/.test(err.constraint || err.message) ? 'asset number' : 'serial number';
      return res.status(409).json({ error: `Another sensor of this model with that ${what} is already deployed. Check the number.` });
    }
    next(err);
  }
});

// Remove a sensor added by mistake. Only while nothing is recorded against it; otherwise retire it.
router.post('/stations/:id/sensors/:sensorId/remove', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const sensorId  = parseInt(req.params.sensorId, 10);
    const sensor    = await db.getStationSensorById(sensorId);
    if (!sensor || sensor.station_id !== stationId) return res.status(404).json({ error: 'Sensor not found' });
    const row = await db.removeUnusedSensor(sensorId, stationId);
    if (!row) {
      return res.status(409).json({ error: 'Checks or readings are recorded against this sensor, so it cannot be removed. Retire it instead.' });
    }
    db.recordAudit({ actorId: req.user?.id, action: 'sensor.remove', targetType: 'station_sensor', targetId: sensorId, requestId: req.id,
      detail: { station_id: stationId, instrument_type_id: row.instrument_type_id, serial_no: row.serial_no, asset_no: row.asset_no,
                position_label: row.position_label, effective_from: row.effective_from, effective_to: row.effective_to } });
    res.json({ removed: sensorId });
  } catch (err) {
    if (err.code === '23503') return res.status(409).json({ error: 'Checks or readings are recorded against this sensor, so it cannot be removed. Retire it instead.' });
    next(err);
  }
});

// Body (optional): { effective_to: 'YYYY-MM-DD' } — the date the sensor came off. Without it the sensor is
// retired now (a field visit). With it, past changes can be recorded when setting up a station's history.
router.post('/stations/:id/sensors/:sensorId/decommission', async (req, res, next) => {
  try {
    const stationId = parseInt(req.params.id, 10);
    const sensorId  = parseInt(req.params.sensorId, 10);
    const sensor    = await db.getStationSensorById(sensorId);
    if (!sensor || sensor.station_id !== stationId || sensor.effective_to) {
      return res.status(404).json({ error: 'Sensor not found or already retired' });
    }

    let effectiveTo = null;
    const raw = req.body?.effective_to;
    if (raw != null && raw !== '') {
      if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw) || isNaN(new Date(raw).getTime())) {
        return res.status(400).json({ error: 'The end date must be a date (YYYY-MM-DD)' });
      }
      const saDate = d => new Date(d).toLocaleDateString('en-CA', { timeZone: 'Africa/Johannesburg' });   // YYYY-MM-DD, local
      const today = saDate(Date.now());
      if (raw > today) return res.status(400).json({ error: 'The end date cannot be in the future' });
      const deployed = saDate(sensor.effective_from);
      if (raw < deployed) return res.status(400).json({ error: `The end date cannot be before the sensor was deployed (${deployed})` });
      effectiveTo = raw === today ? null : raw;   // today: use the current time, as a visit would
    }

    const row = await db.decommissionSensor(sensorId, { stationId, effectiveTo });
    if (!row) return res.status(404).json({ error: 'Sensor not found or already retired' });
    db.recordAudit({ actorId: req.user?.id, action: 'sensor.retire', targetType: 'station_sensor', targetId: sensorId, requestId: req.id, detail: { station_id: stationId, effective_to: row.effective_to } });
    res.json(row);
  } catch (err) {
    next(err);
  }
});

// Offset now set in the datalogger, per current sensor and parameter (0 if none recorded)
router.get('/stations/:id/offsets', async (req, res, next) => {
  try {
    res.json(await db.getCurrentOffsetsForStation(parseInt(req.params.id, 10)));
  } catch (err) {
    next(err);
  }
});

// Network-wide calibration review for the admin's Home page (same rule as the per-station list)
router.get('/met/calibration-review', requireAdmin, async (req, res, next) => {
  try {
    res.json(await db.getCalibrationReview(null));
  } catch (err) {
    next(err);
  }
});

// Sensors worth a second look (repeated failures, or marked for replacement / factory calibration)
router.get('/stations/:id/calibration-review', async (req, res, next) => {
  try {
    res.json(await db.getCalibrationReview(parseInt(req.params.id, 10)));
  } catch (err) {
    next(err);
  }
});

router.get('/visits/:id/calibration-checks', async (req, res, next) => {
  try {
    const visitId = parseInt(req.params.id, 10);
    const checks  = await db.getCalibrationChecksForVisit(visitId);
    res.json(checks);
  } catch (err) {
    next(err);
  }
});

router.post('/visits/:id/calibration-checks', async (req, res, next) => {
  try {
    const visitId = parseInt(req.params.id, 10);
    const {
      station_sensor_id,
      transfer_standard_id,
      parameter,
      calibration_date,
      transfer_std_reading,
      sensor_reading,
      offset_applied,
      station_reading_post_cal,
      transfer_std_verification_reading,
      certificate_issued,
      certificate_number,
      remarks,
    } = req.body;

    if (!station_sensor_id)    return res.status(400).json({ error: 'station_sensor_id is required' });
    if (!transfer_standard_id) return res.status(400).json({ error: 'transfer_standard_id is required' });
    if (!parameter)            return res.status(400).json({ error: 'parameter is required' });
    if (!calibration_date)     return res.status(400).json({ error: 'calibration_date is required' });
    if (!VALID_PARAMETERS.has(parameter)) {
      return res.status(400).json({ error: 'parameter must be temperature, humidity, or pressure' });
    }

    // Readings and the offset must be real numbers when given
    const toNum = v => (v == null || v === '' ? null : Number(v));
    const nums = { transfer_std_reading, sensor_reading, offset_applied, station_reading_post_cal, transfer_std_verification_reading };
    for (const [name, v] of Object.entries(nums)) {
      const n = toNum(v);
      if (n !== null && !Number.isFinite(n)) return res.status(400).json({ error: `${name} must be a number` });
    }
    // Pressure readings are hPa, an air pressure any station can have
    if (parameter === 'pressure') {
      for (const v of [transfer_std_reading, sensor_reading, station_reading_post_cal, transfer_std_verification_reading]) {
        const msg = pressureReadingError(toNum(v));
        if (msg) return res.status(400).json({ error: msg });
      }
    }
    if (req.body.action_taken != null && !CALIBRATION_ACTIONS.has(req.body.action_taken)) {
      return res.status(400).json({ error: 'action_taken must be passed, offset_applied, raw_kept or replace_sensor' });
    }

    // When the check was done on the device (a check saved offline reaches the server later)
    let performedAt = null;
    if (req.body.performed_at != null) {
      const when = new Date(req.body.performed_at);
      if (Number.isNaN(when.getTime())) return res.status(400).json({ error: 'performed_at must be a date and time' });
      performedAt = when.toISOString();
    }

    // A queued request can arrive twice if the first reply was lost: keep one check per sensor × parameter per visit
    const already = await db.findCalibrationCheck(visitId, parseInt(station_sensor_id, 10), parameter);
    if (already) return res.status(200).json(already);

    const sensorParams = await db.getSensorParametersForCalibration(parseInt(station_sensor_id, 10));
    const tolerance    = sensorParams?.[parameter]?.tolerance ?? null;

    const tReading = toNum(transfer_std_reading);
    const sReading = toNum(sensor_reading);

    const asFoundError     = (tReading != null && sReading != null) ? round6(tReading - sReading) : null;
    const withinTolerance  = (asFoundError != null && tolerance != null)
      ? Math.abs(asFoundError) <= tolerance
      : null;

    // What was done after the as-found check. Applying an offset is optional: the raw values are kept either way.
    //   passed         — within tolerance, nothing done        offset_applied — offset keyed into the datalogger
    //   raw_kept       — out of tolerance, no offset applied   replace_sensor  — to be replaced / sent for factory calibration
    // A request from an older client (or a queued one) has no action: work it out from what it sent.
    let action = req.body.action_taken ?? null;
    const offsetNum = toNum(offset_applied);
    if (withinTolerance === false) {
      if (!action || action === 'passed') action = offsetNum != null ? 'offset_applied' : 'raw_kept';
    } else if (action !== 'offset_applied' && action !== 'replace_sensor') {
      action = 'passed';
    }
    if (action === 'offset_applied' && offsetNum == null) {
      return res.status(400).json({ error: 'offset_applied is required when an offset was applied' });
    }
    const applied = action === 'offset_applied';

    const postCalReading   = applied ? toNum(station_reading_post_cal)          : null;
    const verifyReading    = applied ? toNum(transfer_std_verification_reading) : null;

    const offsetBefore = await db.getOffsetInEffect(parseInt(station_sensor_id, 10), parameter, performedAt);

    const asLeftError              = (verifyReading != null && postCalReading != null) ? round6(verifyReading - postCalReading) : null;
    const postCalWithinTolerance   = (asLeftError != null && tolerance != null)
      ? Math.abs(asLeftError) <= tolerance
      : null;

    const check = await db.createCalibrationCheck({
      visitId,
      stationSensorId:              parseInt(station_sensor_id, 10),
      transferStandardId:           parseInt(transfer_standard_id, 10),
      parameter,
      calibrationDate:              calibration_date,
      calibrationMethod:            'Field verification',
      transferStdReading:           tReading,
      sensorReading:                sReading,
      asFoundError,
      withinTolerance,
      correctionApplied:            applied,
      offsetApplied:                applied ? offsetNum : null,
      actionTaken:                  action,
      offsetBefore,
      performedAt,
      stationReadingPostCal:        postCalReading,
      transferStdVerificationReading: verifyReading,
      asLeftError,
      postCalWithinTolerance,
      certificateIssued:            certificate_issued ?? null,
      certificateNumber:            certificate_number ?? null,
      technicianId:                 req.user.id,
      remarks:                      remarks ?? null,
    });

    res.status(201).json(check);
  } catch (err) {
    next(err);
  }
});

router.get('/phenomena', async (req, res, next) => {
  try {
    const phenMap = await db.getAllPhenomena();
    res.json(Object.values(phenMap).sort((a, b) => a.name.localeCompare(b.name)));
  } catch (err) { next(err); }
});

router.post('/phenomena', async (req, res, next) => {
  try {
    // Only admin data managers add phenomena, so the standard list stays controlled
    if (!isAdminDM(req.user))
      return res.status(403).json({ error: 'Only an admin data manager can add phenomena' });
    const { name, display_name, data_family, unit, measure, var_type, phen_type } = req.body;
    if (!name || !display_name || !data_family || !unit || !measure || !var_type)
      return res.status(400).json({ error: 'name, display_name, data_family, unit, measure, var_type are required' });
    const VALID = {
      data_family: ['met', 'groundwater', 'rainfall', 'all'],
      measure:     ['avg', 'cumm', 'event', 'logi', 'max', 'min', 'mode', 'sd', 'smp', 'text', 'tot'],
      var_type:    ['chr', 'difftime', 'fac', 'int', 'logi', 'num', 'posix', 'text'],
    };
    for (const [field, allowed] of Object.entries(VALID)) {
      if (!allowed.includes(req.body[field]))
        return res.status(400).json({ error: `Invalid ${field}` });
    }
    const row = await db.createPhenomenon({
      name, displayName: display_name, dataFamily: data_family,
      unit, measure, varType: var_type, phenType: phen_type ?? null,
    });
    res.status(201).json(row);
  } catch (err) {
    if (err.code === '23505') return res.status(409).json({ error: 'A phenomenon with that name already exists' });
    next(err);
  }
});

router.post('/phenomena/:id', async (req, res, next) => {
  try {
    // Only admin data managers edit phenomena, so the standard list stays controlled
    if (!isAdminDM(req.user))
      return res.status(403).json({ error: 'Only an admin data manager can edit phenomena' });
    const id = parseInt(req.params.id, 10);
    const { display_name, phen_type, data_family, unit, measure, var_type } = req.body;
    if (!display_name || !data_family || !unit || !measure || !var_type)
      return res.status(400).json({ error: 'display_name, data_family, unit, measure, var_type are required' });
    const VALID = {
      data_family: ['met', 'groundwater', 'rainfall', 'all'],
      measure:     ['avg', 'cumm', 'event', 'logi', 'max', 'min', 'mode', 'sd', 'smp', 'text', 'tot'],
      var_type:    ['chr', 'difftime', 'fac', 'int', 'logi', 'num', 'posix', 'text'],
    };
    for (const [field, allowed] of Object.entries(VALID)) {
      if (!allowed.includes(req.body[field]))
        return res.status(400).json({ error: `Invalid ${field}` });
    }
    const row = await db.updatePhenomenon(id, {
      displayName: display_name, phenType: phen_type ?? null,
      dataFamily: data_family, unit, measure, varType: var_type,
    });
    if (!row) return res.status(404).json({ error: 'Phenomenon not found' });
    res.json(row);
  } catch (err) { next(err); }
});

// Pending column names: each person sees (and resolves) those raised by files they uploaded;
// data managers with the admin flag see and resolve them all.
const isAdminDM = user => !!user?.isAdmin && user.roles?.[0] === 'data_manager';
async function canActOnMapping(user, mappingId) {
  return isAdminDM(user) || db.isMappingFromUser(mappingId, user.id);
}
const NOT_YOUR_MAPPING = 'Only the person whose upload raised this column name or a data manager with admin rights can resolve it.';

router.get('/column-mappings/pending', async (req, res, next) => {
  try {
    const rows = await db.getPendingColumnMappings({ userId: isAdminDM(req.user) ? null : req.user.id });
    res.json(rows);
  } catch (err) { next(err); }
});

// Ignored column names (same scope as pending), so a name ignored by mistake can be restored or mapped
router.get('/column-mappings/ignored', async (req, res, next) => {
  try {
    const rows = await db.getColumnMappingsByStatus('ignored', { userId: isAdminDM(req.user) ? null : req.user.id });
    res.json(rows);
  } catch (err) { next(err); }
});

// Undo an ignore: the name goes back to the pending list
router.post('/column-mappings/:id/restore', async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    if (!(await canActOnMapping(req.user, id))) return res.status(403).json({ error: NOT_YOUR_MAPPING });
    const row = await db.restoreColumnMapping(id);
    if (!row) return res.status(404).json({ error: 'Ignored column name not found' });
    db.recordAudit({ actorId: req.user?.id, action: 'mapping.restore', targetType: 'column_mapping', targetId: id, requestId: req.id, detail: { raw_name: row.raw_name } });
    res.json(row);
  } catch (err) { next(err); }
});

router.post('/column-mappings/:id/resolve', async (req, res, next) => {
  try {
    const id          = parseInt(req.params.id, 10);
    const { phenomenon_id } = req.body;
    if (!phenomenon_id) return res.status(400).json({ error: 'phenomenon_id required' });
    if (!(await canActOnMapping(req.user, id))) return res.status(403).json({ error: NOT_YOUR_MAPPING });
    const row = await db.resolveColumnMapping(id, { phenomenonId: phenomenon_id, resolvedBy: req.user?.id });
    if (!row) return res.status(404).json({ error: 'Mapping not found' });

    // Reparse all files in the data_family that still have unmapped columns — not just source_file_id.
    // This clears has_unmapped_columns on every file that benefits from the new mapping.
    // Also the files linked to this name: a name that was ignored no longer flags its files.
    let filesQueued = 0;
    if (row.data_family) {
      const flagged  = await db.getFlaggedFilesForDataFamily(row.data_family);
      const linked   = await db.getFilesForMapping(id);
      const byId     = new Map([...flagged, ...linked].map(f => [f.id, f]));
      const reachable = [...byId.values()].filter(f => f.storage_path && fs.existsSync(f.storage_path));
      for (const f of reachable) await db.resetFileToPending(f.id);
      filesQueued = reachable.length;
      for (const f of reachable) setImmediate(() => parseInBackground(f, f.visit_id));
    } else if (row.source_file_id) {
      const fileRecord = await db.getFileById(row.source_file_id);
      if (fileRecord && fileRecord.storage_path && fs.existsSync(fileRecord.storage_path)) {
        await db.resetFileToPending(fileRecord.id);
        filesQueued = 1;
        setImmediate(() => parseInBackground(fileRecord, fileRecord.visit_id));
      }
    }

    db.recordAudit({ actorId: req.user?.id, action: 'mapping.resolve', targetType: 'column_mapping', targetId: id, requestId: req.id, detail: { raw_name: row.raw_name, phenomenon_id, files_queued: filesQueued } });
    res.json({ ...row, files_queued: filesQueued });
  } catch (err) { next(err); }
});

router.post('/column-mappings/:id/ignore', async (req, res, next) => {
  try {
    const id  = parseInt(req.params.id, 10);
    if (!(await canActOnMapping(req.user, id))) return res.status(403).json({ error: NOT_YOUR_MAPPING });
    const row = await db.ignoreColumnMapping(id, req.user?.id);
    if (!row) return res.status(404).json({ error: 'Mapping not found' });
    await db.clearUnmappedFlagsAfterIgnore(id);
    db.recordAudit({ actorId: req.user?.id, action: 'mapping.ignore', targetType: 'column_mapping', targetId: id, requestId: req.id, detail: { raw_name: row.raw_name } });
    res.json(row);
  } catch (err) { next(err); }
});

router.post('/column-mappings/:id/reassign', requireRole('data_manager'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const { phenomenon_id } = req.body;
    if (!phenomenon_id) return res.status(400).json({ error: 'phenomenon_id required' });

    const row = await db.resolveColumnMapping(id, { phenomenonId: phenomenon_id, resolvedBy: req.user?.id });
    if (!row) return res.status(404).json({ error: 'Mapping not found' });

    let filesQueued = 0;

    if (row.data_family) {
      const files     = await db.getParsedFilesForDataFamily(row.data_family);
      const reachable = files.filter(f => f.storage_path && fs.existsSync(f.storage_path));
      for (const f of reachable) {
        await db.resetFileToPending(f.id);
      }
      filesQueued = reachable.length;
      for (const f of reachable) {
        setImmediate(() => parseInBackground(f, f.visit_id));
      }
    } else if (row.source_file_id) {
      const fileRecord = await db.getFileById(row.source_file_id);
      if (fileRecord && fileRecord.storage_path && fs.existsSync(fileRecord.storage_path)) {
        await db.resetFileToPending(fileRecord.id);
        filesQueued = 1;
        setImmediate(() => parseInBackground(fileRecord, fileRecord.visit_id));
      }
    }

    db.recordAudit({ actorId: req.user?.id, action: 'mapping.reassign', targetType: 'column_mapping', targetId: id, requestId: req.id, detail: { raw_name: row.raw_name, phenomenon_id, files_queued: filesQueued } });
    res.json({ ...row, files_queued: filesQueued });
  } catch (err) { next(err); }
});

// Stop storing a mapped column name. Files are re-read so its stored values are removed.
// Names FDS recognises by itself (built-in or a phenomenon's own name) would still be stored, so they are refused.
router.post('/column-mappings/:id/ignore-active', requireRole('data_manager'), async (req, res, next) => {
  try {
    const id = parseInt(req.params.id, 10);
    const current = (await db.getAllActiveMappings()).find(m => m.id === id);
    if (!current) return res.status(404).json({ error: 'Mapping not found' });
    const key = current.raw_name.toLowerCase();
    const builtIn = [require('../parsers/campbell_toa5'), require('../parsers/saeon_stom')].some(p => p.PHEN_NAME_MAP?.[key]);
    const standard = Object.keys(await db.getAllPhenomena()).some(n => n.toLowerCase() === key);
    if (builtIn || standard) return res.status(400).json({ error: 'FDS recognises this name by itself, so ignoring it would not stop it being stored. Reassign it instead.' });

    const row = await db.ignoreActiveColumnMapping(id, req.user?.id);
    if (!row) return res.status(404).json({ error: 'Mapping not found' });

    const files     = row.data_family ? await db.getParsedFilesForDataFamily(row.data_family) : await db.getFilesForMapping(id);
    const reachable = files.filter(f => f.storage_path && fs.existsSync(f.storage_path));
    for (const f of reachable) await db.resetFileToPending(f.id);
    const filesQueued = reachable.length;
    for (const f of reachable) setImmediate(() => parseInBackground(f, f.visit_id));

    db.recordAudit({ actorId: req.user?.id, action: 'mapping.ignore_active', targetType: 'column_mapping', targetId: id, requestId: req.id, detail: { raw_name: row.raw_name, was_phenomenon_id: current.phenomenon_id, files_queued: filesQueued } });
    res.json({ ...row, files_queued: filesQueued });
  } catch (err) { next(err); }
});

router.get('/column-mappings/active', async (req, res, next) => {
  try {
    const rows = await db.getAllActiveMappings();
    res.json(rows);
  } catch (err) { next(err); }
});

// Nodes on an active mapping: data managers only (others see them read-only)
router.post('/column-mappings/:id/nodes', requireRole('data_manager'), async (req, res, next) => {
  try {
    const id   = parseInt(req.params.id, 10);
    const { arid = false, efteon = false, fynbos = false, gfw = false, ndlovu = false } = req.body;
    const row  = await db.updateColumnMappingNodes(id, { arid, efteon, fynbos, gfw, ndlovu });
    if (!row) return res.status(404).json({ error: 'Mapping not found' });
    res.json(row);
  } catch (err) { next(err); }
});

module.exports = router;
