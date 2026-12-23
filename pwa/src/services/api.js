import { cachedGet } from './refCache.js';
import { isLocalVisit } from '../utils/visitId.js';
import { ensureLink, noteSuccess, noteFailure, noteSlow, isLinkDown } from './link.js';

const BASE = import.meta.env.VITE_API_URL ?? '';

let _onUnauthorized = null;
export function setUnauthorizedHandler(fn) { _onUnauthorized = fn; }

// A visit started offline has no server id yet. Anything addressed to it behaves like "no signal",
// so each caller's existing offline handling (queue it, keep it on the device) applies unchanged.
function targetsUnregisteredVisit(path, options) {
  return /\/visits\/local-/.test(path) || (typeof options.body === 'string' && options.body.includes('"visit_id":"local-'));
}

async function request(path, options = {}) {
  // bypassLink: try even in offline mode (only for the profile right after a first sign-in, see getMe)
  if (targetsUnregisteredVisit(path, options) || (!options.bypassLink && !(await ensureLink()))) {
    // Offline, or a link too weak to use: fail at once so the caller's offline handling (queue it, use the saved copy) runs
    throw Object.assign(new Error('Offline'), { offline: true, network: true });
  }
  const method = (options.method || 'GET').toUpperCase();
  // Reads give up after 8 s (screens with a saved copy already show it after a few seconds).
  // Sends allow longer; most go through the background queue, so nobody watches them.
  const timeoutMs = options.timeoutMs ?? (method === 'POST' ? 30000 : 8000);
  // Requests that are slow by nature (file uploads, recalculations, reports) do not count as a poor link
  const slowOk    = options.slowOk ?? (options.timeoutMs != null && options.timeoutMs > 30000);
  const started   = Date.now();
  const controller = new AbortController();
  let callerAborted = false;

  function forwardAbort() {
    callerAborted = true;
    controller.abort();
  }

  if (options.signal) {
    if (options.signal.aborted) {
      callerAborted = true;
      controller.abort();
    } else {
      options.signal.addEventListener('abort', forwardAbort, { once: true });
    }
  }

  const timeoutId = window.setTimeout(() => controller.abort(), timeoutMs);

  try {
    const headers = { ...(options.headers || {}) };

    const res = await fetch(`${BASE}${path}`, { ...options, headers, credentials: 'include', signal: controller.signal });
    noteSuccess();
    if (!slowOk && Date.now() - started > 5000) noteSlow();   // it worked, but slowly: check whether the link is poor
    if (res.status === 401) {
      _onUnauthorized?.();
      const authErr = new Error('Session expired');
      authErr.status = 401;
      throw authErr;
    }
    if (!res.ok) {
      const body = await res.text();
      // The API answers errors as {"error": "..."}: use that sentence as the message
      let message = body;
      try { const parsed = JSON.parse(body); if (typeof parsed?.error === 'string') message = parsed.error; } catch { /* plain text */ }
      // An HTML page is not from FDS (e.g. the network firewall): never show its markup
      if (/^\s*</.test(message)) message = /firewall/i.test(message) ? 'Blocked by the network firewall. Please tell the FDS admin.' : `Request failed (${res.status}). Please try again.`;
      const httpErr = new Error(message || `HTTP ${res.status}`);
      httpErr.status = res.status;
      throw httpErr;
    }
    if (res.status === 204) return null;
    return res.json();
  } catch (err) {
    if (callerAborted) throw err;

    if (err?.name === 'AbortError' || err instanceof TypeError) {
      noteFailure(err?.name === 'AbortError' ? 'timeout' : 'no_answer');   // no usable answer: stay offline until the link has recovered
      const wrapped = new Error(!navigator.onLine ? 'Offline' : 'Request timed out');
      wrapped.offline = !navigator.onLine;
      wrapped.timeout = navigator.onLine;
      wrapped.network = true; // no usable response — connection down, flaky, or timed out
      throw wrapped;
    }

    throw err;
  } finally {
    window.clearTimeout(timeoutId);
    if (options.signal) {
      options.signal.removeEventListener('abort', forwardAbort);
    }
  }
}

// True when a failure means "couldn't get a usable answer" (retry later) rather than a server rejection.
export function isTransientError(err) {
  return !!(err?.network || err?.offline || err?.timeout || err?.status === 401 || (err?.status >= 500));
}

// Is the server usable right now? Follows the same verdict as every other request (see link.js).
export async function isReachable() {
  return ensureLink();
}

// ── Stations ───────────────────────────────────────────────────────────────

// tryAnyway: no list saved on this device yet, so ask even in offline mode (see getMe)
export function getStations({ tryAnyway = false } = {}) {
  return request('/api/stations', { bypassLink: tryAnyway });
}

export function getStationById(id) {
  return cachedGet(`station:${id}`, noCopy => request(`/api/stations/${id}`, { bypassLink: noCopy }));
}

// Loggers seen at every station, kept on the device so the upload screen can ask before uploading a file
// that may be from another station (also offline)
export function getLoggerIdentities() {
  return cachedGet('logger-identities', noCopy => request('/api/stations/logger-identities', { bypassLink: noCopy }));
}

export function getStationLoggerPrograms(id) {
  return request(`/api/stations/${id}/logger-programs`);
}

export function getStationCoverage(id) {
  return request(`/api/stations/${id}/coverage`);
}

// ── Visits ─────────────────────────────────────────────────────────────────

// timeoutMs: when a person is waiting to start a visit, give up quickly and start it on the device instead
// (client_ref makes a later retry return the same visit, so a slow answer can never create a second one)
export function createVisit({ station_id, technician_id, visited_at, notes, status, client_ref }, { timeoutMs } = {}) {
  return request('/api/visits', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ station_id, technician_id, visited_at, notes, status, client_ref }),
    timeoutMs,
  });
}

export function getVisit(visitId) {
  // Not on the server yet: nothing to fetch, nothing to cache
  if (isLocalVisit(visitId)) return Promise.resolve({ id: visitId, status: 'draft', files: [], readings: [], local: true });
  return cachedGet(`visit:${visitId}`, () => request(`/api/visits/${visitId}`));
}

// The "My visits" number on the station list: kept on the device so it still shows with no signal
// Visits the signed-in user has submitted, in one stream when family is given (drafts never count)
// The signed-in user's own activity for the home screen; the last copy is kept for when there is no signal
export function getMyVisitSummary() {
  return cachedGet('visits:summary', () => request('/api/visits/summary'));
}

export function getMyVisitCount(family = null) {
  const qs = family ? `?family=${encodeURIComponent(family)}` : '';
  return cachedGet(`visits:count:${family || 'all'}`, async () => (await request(`/api/visits/count${qs}`)).count);
}

export function getVisits({ status, technician_id, person_id, station_id, q, before, limit, family, attention } = {}) {
  const params = new URLSearchParams();
  if (status)       params.set('status', status);
  if (technician_id) params.set('technician_id', technician_id);
  if (person_id)    params.set('person_id', person_id);
  if (station_id)   params.set('station_id', station_id);
  if (q)            params.set('q', q);
  if (before)       params.set('before', before);
  if (limit)        params.set('limit', limit);
  if (family)       params.set('family', family);
  if (attention)    params.set('attention', '1');
  const qs = params.toString() ? `?${params}` : '';
  return request(`/api/visits${qs}`);
}

export function assignVisit(visitId, technicianId) {
  return request(`/api/visits/${visitId}/assign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ technician_id: technicianId }),
  });
}

export function updateVisit(visitId, { visited_at, notes }) {
  return request(`/api/visits/${visitId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ visited_at, notes }),
  });
}

export function addVisitFollowupNote(visitId, note) {
  return request(`/api/visits/${visitId}/followup-notes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note }),
  });
}

export function updateVisitFollowupNote(visitId, noteId, note) {
  return request(`/api/visits/${visitId}/followup-notes/${noteId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ note }),
  });
}

export function submitVisit(visitId) {
  return request(`/api/visits/${visitId}/status`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status: 'submitted' }),
  });
}

export function abandonVisit(visitId) {
  return request(`/api/visits/${visitId}/abandon`, { method: 'POST' });
}

// ── Files ──────────────────────────────────────────────────────────────────

// Logger files can be several MB on a weak link: allow ~20 KB/s (min 60 s, max 10 min) instead of the flat 30 s.
// confirmStation: the person said Yes, this file belongs to this station (sent after the wrong-station question)
export function uploadFile(visitId, file, signal, { confirmStation = false } = {}) {
  const form = new FormData();
  form.append('file', file);
  if (confirmStation) form.append('confirm_station', '1');
  const timeoutMs = Math.min(10 * 60 * 1000, Math.max(60 * 1000, Math.ceil((file.size || 0) / 20000) * 1000));
  return request(`/api/visits/${visitId}/files`, {
    method: 'POST',
    body: form,
    signal,
    timeoutMs,
  });
}

export function getVisitDetail(visitId) {
  return request(`/api/visits/${visitId}`);
}

export function reparseFile(fileId) {
  return request(`/api/files/${fileId}/reparse`, { method: 'POST' });
}

// Swap a file that has errors for the corrected one. Same upload timeout as uploadFile.
export function replaceFile(fileId, file, { confirmStation = false } = {}) {
  const form = new FormData();
  form.append('file', file);
  if (confirmStation) form.append('confirm_station', '1');
  const timeoutMs = Math.min(10 * 60 * 1000, Math.max(60 * 1000, Math.ceil((file.size || 0) / 20000) * 1000));
  return request(`/api/files/${fileId}/replace`, { method: 'POST', body: form, timeoutMs });
}

// A file held because its values differ from FDS data: Yes, it belongs to this station
export function confirmFileStation(fileId) {
  return request(`/api/files/${fileId}/confirm-station`, { method: 'POST' });
}

export function deleteFile(fileId) {
  return request(`/api/files/${fileId}/delete`, { method: 'POST' });
}

// ── Station registry (technician_lead) ─────────────────────────────────────

export function getStationsRegistry() {
  return request('/api/stations?registry=true');
}

export function createStation(data) {
  return request('/api/stations', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

export function updateStation(stationId, data) {
  return request(`/api/stations/${stationId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

export function deactivateStation(stationId) {
  return request(`/api/stations/${stationId}/deactivate`, { method: 'POST' });
}

export function getBarologgerStations() {
  return request('/api/stations/barologgers');
}

// ── Dashboard ──────────────────────────────────────────────────────────────

export function getOverdueStations() {
  return request('/api/dashboard/overdue');
}

export function getDashboardStations() {
  return request('/api/dashboard/stations');
}

export function getRecentVisits(limit = 50) {
  return request(`/api/dashboard/visits/recent?limit=${limit}`);
}

export function getFilesWithErrors() {
  return request('/api/dashboard/files/errors');
}

// ── Users ──────────────────────────────────────────────────────────────────

// tryAnyway: there is no saved profile on this device (first sign-in), so the role must come from the server.
// The sign-in itself just reached the server, so try even if the app has switched to offline mode.
export function getMe({ tryAnyway = false } = {}) {
  return request('/api/users/me', { bypassLink: tryAnyway });
}

export function getUsers() {
  return request('/api/users');
}

export function createUser({ email, full_name, role, department, password }) {
  return request('/api/users', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, full_name, role, department, password }),
  });
}

export function updateUser(userId, { role, active, department, is_admin }) {
  return request(`/api/users/${userId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role, active, department, is_admin }),
  });
}

// Admin only: gives a user who forgot their password a temporary one (returned once)
export function resetUserPassword(userId) {
  return request(`/api/users/${userId}/reset-password`, { method: 'POST' });
}

export function acknowledgePasswordChange() {
  return request('/api/users/me/password-changed', { method: 'POST' });
}

export function getDepartments() {
  return request('/api/users/departments');
}

// ── Rainfall ───────────────────────────────────────────────────────────────

export function getStationRainfall(stationId, { resolution = 'daily', from, to } = {}) {
  const params = new URLSearchParams({ resolution });
  if (from) params.set('from', from);
  if (to)   params.set('to',   to);
  return request(`/api/stations/${stationId}/rainfall?${params}`);
}

export function getStationRainfallSummary(stationId, { from, to } = {}) {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to)   params.set('to',   to);
  return request(`/api/stations/${stationId}/rainfall/summary?${params}`);
}

// Rerun the station's calculation (rainfall totals or groundwater levels); waits for the result.
export function recalculateStation(stationId) {
  return request(`/api/stations/${stationId}/calculate`, { method: 'POST', timeoutMs: 2 * 60 * 1000 });
}

export function getStationGaps(stationId) {
  return request(`/api/stations/${stationId}/gaps`);
}

export function getStationGroundwater(stationId, { from, to } = {}) {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to)   params.set('to',   to);
  return request(`/api/stations/${stationId}/groundwater?${params}`);
}

export function getStationRawTips(stationId, { from, to } = {}) {
  const params = new URLSearchParams();
  if (from) params.set('from', from);
  if (to)   params.set('to',   to);
  return request(`/api/stations/${stationId}/raw-tips?${params}`);
}

// ── Readings ───────────────────────────────────────────────────────────────

export function createReading(visitId, { reading_type, value_numeric, value_text, unit, recorded_at, notes }) {
  return request(`/api/visits/${visitId}/readings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ reading_type, value_numeric, value_text, unit, recorded_at, notes }),
    timeoutMs: 8000, // small payload — on a dead link, fall back to the queue quickly
  });
}

export function deleteReading(visitId, readingType) {
  return request(`/api/visits/${visitId}/readings/${encodeURIComponent(readingType)}/delete`, { method: 'POST', timeoutMs: 8000 });
}

// ── Instruments ────────────────────────────────────────────────────────────

export function getInstrumentHistory(stationId) {
  return cachedGet(`station:${stationId}:instruments`, noCopy => request(`/api/stations/${stationId}/instruments`, { bypassLink: noCopy }));
}

export function createInstrumentRecord(stationId, { instrument_type, serial_no, asset_no, mm_per_tip, visit_id, notes }) {
  return request(`/api/stations/${stationId}/instruments`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ instrument_type, serial_no, asset_no, mm_per_tip, visit_id, notes }),
  });
}

export function getLoggerSnapshot(visitId) {
  return request(`/api/visits/${visitId}/logger-snapshot`);
}

export function getStationLoggerSnapshots() {
  return cachedGet('stations:logger-snapshots', () => request(`/api/stations/logger-snapshots`));
}

// ── Met instruments ────────────────────────────────────────────────────────

export function getMetInstrumentTypes() {
  return cachedGet('met:instrument-types', noCopy => request('/api/met/instrument-types', { bypassLink: noCopy }));
}

export function getTransferStandards() {
  return cachedGet('met:transfer-standards', noCopy => request('/api/met/transfer-standards', { bypassLink: noCopy }));
}

export function getStationSensors(stationId) {
  return cachedGet(`station:${stationId}:sensors`, noCopy => request(`/api/stations/${stationId}/sensors`, { bypassLink: noCopy }));
}

// What earlier visits recorded here, to offer as a starting point for the next one (cached for offline use)
export function getStationLastVisit(stationId) {
  return cachedGet(`station:${stationId}:last-visit`, noCopy => request(`/api/stations/${stationId}/last-visit`, { bypassLink: noCopy }));
}

export function getStationPowerSpecs(stationId) {
  return cachedGet(`station:${stationId}:power-specs`, noCopy => request(`/api/stations/${stationId}/power-specs`, { bypassLink: noCopy }));
}

export function getStationSensorHistory(stationId) {
  return cachedGet(`station:${stationId}:sensor-history`, noCopy => request(`/api/stations/${stationId}/sensors/history`, { bypassLink: noCopy }));
}

export function getStationCalibrationHistory(stationId) {
  return request(`/api/stations/${stationId}/calibration-history`);
}

export function getStationMetData(stationId, { from, to, category = 'temperature', resolution = 'hour' } = {}) {
  const params = new URLSearchParams({ category, resolution });
  if (from) params.set('from', from);
  if (to)   params.set('to',   to);
  return request(`/api/stations/${stationId}/met?${params}`);
}

// effectiveTo (optional, 'YYYY-MM-DD'): when the sensor came off. Omitted: retired now.
export function decommissionSensor(stationId, sensorId, effectiveTo = null) {
  return request(`/api/stations/${stationId}/sensors/${sensorId}/decommission`, effectiveTo
    ? { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ effective_to: effectiveTo }) }
    : { method: 'POST' });
}

// Fix a wrongly entered sensor number (only while nothing is recorded against the sensor)
export function correctSensor(stationId, sensorId, { serial_no, asset_no }) {
  return request(`/api/stations/${stationId}/sensors/${sensorId}/edit`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serial_no, asset_no }),
  });
}

// Remove a sensor added by mistake (only while nothing is recorded against it)
export function removeSensor(stationId, sensorId) {
  return request(`/api/stations/${stationId}/sensors/${sensorId}/remove`, { method: 'POST' });
}

// The station's registered datalogger, and whether its number can still be corrected
// Save a stored logger file to the device (signed-in session; errors come back as a message)
export async function downloadStoredFile(fileId, name) {
  const res = await fetch(`${BASE}/api/files/${fileId}/download`, { credentials: 'include' });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Download failed (${res.status})`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement('a'), { href: url, download: name || `file_${fileId}` });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

// Logger program files kept for a station: { versions (newest first), running, can_remove }
export function getStationPrograms(stationId) {
  return request(`/api/stations/${stationId}/programs`);
}

export function uploadStationProgram(stationId, file) {
  const form = new FormData();
  form.append('file', file);
  return request(`/api/stations/${stationId}/programs`, { method: 'POST', body: form, timeoutMs: 120000 });
}

export async function downloadStationProgram(stationId, programId, name) {
  const res = await fetch(`${BASE}/api/stations/${stationId}/programs/${programId}/download`, { credentials: 'include' });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `Download failed (${res.status})`);
  }
  const url = URL.createObjectURL(await res.blob());
  const a = Object.assign(document.createElement('a'), { href: url, download: name || `program_${programId}` });
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

export function removeStationProgram(stationId, programId) {
  return request(`/api/stations/${stationId}/programs/${programId}/remove`, { method: 'POST' });
}

export function getStationLogger(stationId) {
  return request(`/api/stations/${stationId}/logger`);
}

export function correctStationLogger(stationId, { serial_no, asset_no }) {
  return request(`/api/stations/${stationId}/logger/correct`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ serial_no, asset_no }),
  });
}

export function assignSensor(stationId, data) {
  return request(`/api/stations/${stationId}/sensors`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

export function createCalibrationCheck(visitId, data) {
  return request(`/api/visits/${visitId}/calibration-checks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

// Offset now set in the datalogger for each of the station's calibrated sensor parameters
export function getStationOffsets(stationId) {
  return cachedGet(`station:${stationId}:offsets`, noCopy => request(`/api/stations/${stationId}/offsets`, { bypassLink: noCopy }));
}

// Sensors that repeated checks or a technician's choice say are worth a second look (managers)
export function getCalibrationReview(stationId) {
  return request(`/api/stations/${stationId}/calibration-review`);
}

// Admin only: sensors flagged for calibration review across every station
export function getNetworkCalibrationReview() {
  return request('/api/met/calibration-review');
}

export function getCalibrationChecks(visitId) {
  if (isLocalVisit(visitId)) return Promise.resolve([]);
  return cachedGet(`visit:${visitId}:calibration-checks`, () => request(`/api/visits/${visitId}/calibration-checks`));
}

// Warm the cache with everything a visit at this station needs, while there is still signal.
export function prefetchVisitData(station) {
  if (!station?.id) return Promise.resolve([]);
  const id = station.id;
  // Station detail, what the last visits recorded, and the gauge / logger records (to prefill the next visit)
  const jobs = [getStationById(id), getStationLastVisit(id), getInstrumentHistory(id)];
  if (station.data_family === 'met') {
    jobs.push(
      getStationSensors(id),
      getMetInstrumentTypes(),
      getTransferStandards(),
      getStationPowerSpecs(id),
      getStationSensorHistory(id),
      getStationOffsets(id),
    );
  }
  return Promise.allSettled(jobs);
}

// Keep reference data for every station the user can start a visit at, so a visit can be started with no
// signal. Skips a station fetched in the last 12 hours; runs a few at a time.
const PREFETCH_MS = 12 * 60 * 60 * 1000;
let prefetching = false;
export async function prefetchAllStations(stations) {
  if (prefetching || !Array.isArray(stations) || stations.length === 0) return;
  if (!(await ensureLink())) return;          // nothing can be saved without a usable connection
  prefetching = true;
  getLoggerIdentities().catch(() => {});   // for the wrong-station question offline
  try {
    const due = stations.filter(s => {
      try { return Date.now() - Number(localStorage.getItem(`fds_prefetched_${s.id}`) || 0) > PREFETCH_MS; }
      catch { return true; }
    });
    for (let i = 0; i < due.length; i += 3) {
      const batch = due.slice(i, i + 3);
      const results = await Promise.all(batch.map(async s => {
        const res = await prefetchVisitData(s);
        return { s, ok: res.every(r => r.status === 'fulfilled') };
      }));
      for (const { s, ok } of results) {
        // a saved copy served from the cache because the link dropped does not count as refreshed
        if (ok && !isLinkDown()) { try { localStorage.setItem(`fds_prefetched_${s.id}`, String(Date.now())); } catch { /* storage unavailable */ } }
      }
      if (results.some(r => !r.ok) && !(await isReachable())) break;   // signal dropped — try again later
    }
  } finally {
    prefetching = false;
  }
}

export function getAllPhenomena() {
  return request('/api/phenomena');
}

export function createPhenomenon(data) {
  return request('/api/phenomena', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

export function updatePhenomenon(id, data) {
  return request(`/api/phenomena/${id}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data),
  });
}

export function getPendingColumnMappings() {
  return request('/api/column-mappings/pending');
}

export function resolveColumnMapping(id, phenomenonId) {
  return request(`/api/column-mappings/${id}/resolve`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phenomenon_id: phenomenonId }),
  });
}

export function ignoreColumnMapping(id) {
  return request(`/api/column-mappings/${id}/ignore`, {
    method: 'POST',
  });
}

// Column names someone chose to ignore (same scope as pending): can be restored or mapped
export function getIgnoredColumnMappings() {
  return request('/api/column-mappings/ignored');
}

export function restoreColumnMapping(id) {
  return request(`/api/column-mappings/${id}/restore`, { method: 'POST' });
}

export function getActiveMappings() {
  return request('/api/column-mappings/active');
}

export function updateColumnMappingNodes(id, nodes) {
  return request(`/api/column-mappings/${id}/nodes`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(nodes),
  });
}

export function reassignColumnMapping(id, phenomenonId) {
  return request(`/api/column-mappings/${id}/reassign`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phenomenon_id: phenomenonId }),
  });
}

export function ignoreActiveColumnMapping(id) {
  return request(`/api/column-mappings/${id}/ignore-active`, { method: 'POST' });
}

// ── Analytics (data manager) ───────────────────────────────────────────────

export function getAnalytics(section, days = 30) {
  return request(`/api/analytics/${section}?days=${days}`, { slowOk: true });   // reports can take a while on the server
}

export function getOversightIssues(days = 365) {
  return request(`/api/analytics/oversight/issues?days=${days}`, { slowOk: true });
}

export function getOversightCompare(family = 'met', days = 365) {
  return request(`/api/analytics/oversight/compare?family=${family}&days=${days}`, { slowOk: true });
}

export function getOversightContext({ station, from, to, focus, visit }) {
  const q = new URLSearchParams({ station, from, to });
  if (focus) q.set('focus', focus);
  if (visit) q.set('visit', visit);
  return request(`/api/analytics/oversight/context?${q}`, { slowOk: true });
}

export function getOversightStation(stationId, days = 365) {
  return request(`/api/analytics/oversight/stations/${stationId}?days=${days}`, { slowOk: true });
}

export function getAnalyticsAudit(limit = 100) {
  return request(`/api/analytics/audit?limit=${limit}`, { slowOk: true });
}
