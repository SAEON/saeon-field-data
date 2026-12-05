// Shared clean-up after logger files are removed or replaced: stored copies on disk and the
// station's derived results (rainfall totals, gaps, groundwater levels).
const fs  = require('fs');
const db  = require('../db/queries');
const { log } = require('../middleware/logger');
const { processRainfall }    = require('../processors/rainfall');
const { processGaps }        = require('../processors/gaps');
const { processGroundwater } = require('../processors/groundwater');

// Identical uploads share one copy on disk: remove it only when no other file record still points at it.
async function unlinkIfUnused(storagePath) {
  if (!storagePath || !fs.existsSync(storagePath)) return;
  if (await db.countFilesByStoragePath(storagePath) > 0) return;
  fs.unlinkSync(storagePath);
}

// The station's calculation turns raw readings into results: rainfall totals, or groundwater levels.
// Its outcome is recorded on the station's read files (uploaded_files.rainfall_status / rainfall_error — named
// before groundwater used them) so failures show in the Errors tab for every station type alike.
const CALCULATORS = { rainfall: processRainfall, groundwater: processGroundwater };
const NO_BAROLOGGER = 'No barologger assigned to this borehole. Assign one in the station settings, then rerun.';

function hasCalculation(family) {
  return !!CALCULATORS[family];
}

// Runs the calculation and records pending → done / error. Throws on failure (after recording it).
// Groundwater: boreholes that use this station as their barologger are recalculated too.
async function calculateStation(stationId, family) {
  const run = CALCULATORS[family];
  if (!run) return null;
  await db.setCalcStatusForStation(stationId, 'pending');
  let result;
  try {
    // A borehole needs a barologger to correct its levels for air pressure; without one no levels are produced.
    // Barologger stations themselves have none by design.
    if (family === 'groundwater') {
      const station = await db.getStationById(stationId);
      if (station && !station.is_barologger && !station.baro_station_id) {
        throw new Error(NO_BAROLOGGER);
      }
    }
    result = await run(stationId);
  } catch (e) {
    log.error('[calc] Failed', { station_id: stationId, family, error: e.message });
    await db.setCalcStatusForStation(stationId, 'error', e.message).catch(() => {});
    throw e;
  }
  await db.setCalcStatusForStation(stationId, 'done');
  log.info('[calc] Complete', { station_id: stationId, family, ...result });

  if (family === 'groundwater') {
    const dependents = await db.getStationsByBaroStationId(stationId).catch(() => []);
    for (const { id } of dependents) calculateInBackground(id, 'groundwater');
  }
  return result;
}

// Fire-and-forget version for background triggers (uploads, deletes, submits, calibration changes).
function calculateInBackground(stationId, family) {
  calculateStation(stationId, family).catch(() => { /* already logged and recorded */ });
}

// Recalculate everything derived from the station's raw readings after files were added, replaced or removed.
function reprocessStation(visit) {
  if (!visit) return;
  if (visit.data_family === 'rainfall') {
    processGaps(visit.station_id)
      .then(() => log.info('[gaps] Complete', { station_id: visit.station_id }))
      .catch(e  => log.error('[gaps] Processing failed', { station_id: visit.station_id, error: e.message }));
  }
  calculateInBackground(visit.station_id, visit.data_family);
}

module.exports = { unlinkIfUnused, reprocessStation, calculateStation, calculateInBackground, hasCalculation };
