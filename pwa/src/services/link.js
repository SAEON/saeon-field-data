// Connection health, decided for the user. On a weak link a request can hang for many seconds before it
// fails, so a form that saves several readings would crawl. Instead, the app switches to offline mode for
// everything as soon as the link looks poor: changes go straight into the queue, reads use the saved copies,
// nothing waits. A background check watches for the link to recover, and once it has held up the app
// switches back and everything queued is sent. The user never has to do anything.
//
// "Poor" means any of:
//   - no answer, or a request that failed or timed out
//   - the server's tiny health check taking longer than GOOD_MS (a slow but working link — roughly 2 bars)
//   - a request that was slow (SLOW_MS) where a follow-up health check is also slow (so it is the network,
//     not a heavy query on the server), or two slow requests within two minutes
//   - on a phone or tablet: the browser rating the connection 3G or worse, or data saver on (Chrome on
//     Android; iPhones do not report this, the health check covers them). Laptops and desktops ignore the
//     rating: on Wi-Fi or a dongle it often says "3g" on a link that works fine, so only the checks decide.

import { track } from './telemetry.js';

const BASE = import.meta.env.VITE_API_URL ?? '';

const VERIFIED_MS      = 30 * 1000;   // a recent quick success counts as proof the link works
const PROBE_TIMEOUT_MS = 3 * 1000;    // give up on the health check after this
const GOOD_MS          = 1500;        // a usable link answers the health check at least this quickly
const SLOW_MS          = 5 * 1000;    // a request slower than this makes us check the link
const RECOVER_NEEDS    = 2;           // to switch back, the check must be quick this many times in a row…
const RECOVER_NEEDS_WEAK = 6;         // …or for a full minute while the browser still rates the connection weak
// How often to check for recovery while offline: quick at first so the app comes back soon after a dip,
// then slower so a day with no signal doesn't keep the radio and CPU busy (battery in the field)
const RECOVER_STEPS_MS = [10 * 1000, 10 * 1000, 10 * 1000, 10 * 1000, 10 * 1000, 10 * 1000, 30 * 1000];
const RECOVER_LONG_MS  = 60 * 1000;   // after ~10 minutes down
const RECOVER_LONG_AFTER_MS = 10 * 60 * 1000;
const SLOW_WINDOW_MS   = 2 * 60 * 1000;   // two slow requests this close together: the link is poor
const WEAK_TYPES       = new Set(['slow-2g', '2g', '3g']);

let down         = false;
let downSince    = 0;
let lastOk       = 0;
let inflight     = null;
let goodStreak   = 0;
let recoverTimer = null;
let lastSlow     = 0;
const listeners  = new Set();

const deviceOffline = () => typeof navigator !== 'undefined' && navigator.onLine === false;
const connection    = () => (typeof navigator !== 'undefined' ? navigator.connection : null);

// Phones and tablets (where the bars on the device match the browser's rating)
function isMobileDevice() {
  if (typeof navigator === 'undefined') return false;
  if (navigator.userAgentData && typeof navigator.userAgentData.mobile === 'boolean') {
    return navigator.userAgentData.mobile || /Android/i.test(navigator.userAgent ?? '');
  }
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent ?? '');
}

// The browser's own rating of the connection, where it gives one (null = no rating, or a laptop/desktop)
export function connectionLooksWeak() {
  if (!isMobileDevice()) return null;
  const c = connection();
  if (!c) return null;
  if (c.saveData) return true;
  if (c.effectiveType) return WEAK_TYPES.has(c.effectiveType);
  return null;
}

export const isLinkDown = () => down || deviceOffline();

// Screens subscribe to show they are offline (the Field app banner) while the app is in offline mode
export function subscribeLink(fn) {
  listeners.add(fn);
  return () => listeners.delete(fn);
}
function emit() {
  const state = isLinkDown();
  for (const fn of listeners) { try { fn(state); } catch { /* a listener's problem is its own */ } }
}

// One tiny request to the server. Returns how long it took in ms, or null if it failed or timed out.
async function probeOnce() {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  const started = performance.now();
  try {
    const res = await fetch(`${BASE}/api/health`, { cache: 'no-store', credentials: 'include', signal: controller.signal });
    return res.status < 500 ? performance.now() - started : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

const quick = ms => ms !== null && ms <= GOOD_MS;

// Any answer from the server (even a rejection) proves the link works
export function noteSuccess() { lastOk = Date.now(); }

// No usable answer, or the link is too poor to use: go offline and start watching for recovery
export function noteFailure(reason = 'no_answer') {
  if (!down) { downSince = Date.now(); track('link_down', { reason }); }
  down = true;
  goodStreak = 0;
  scheduleRecovery(true);
  emit();
}

// A request took a long time. Weak rating, or a second slow request soon after: the link is poor.
// Otherwise check the link itself: if that is slow too, the network is the problem (not a heavy query).
export function noteSlow() {
  if (down) return;
  const now = Date.now();
  const repeated = now - lastSlow < SLOW_WINDOW_MS;
  lastSlow = now;
  if (connectionLooksWeak() || repeated) { noteFailure('slow'); return; }
  if (inflight) return;
  inflight = probeOnce().then(ms => {
    inflight = null;
    if (!quick(ms)) noteFailure('slow');
  });
}

let recoverStep = 0;

// Watch for recovery with a timer that slows down the longer the app stays offline. It does not run while
// the device reports no network at all, or while the screen is hidden: the 'online' event and coming back
// to the app both check straight away instead.
function scheduleRecovery(fresh = false) {
  if (fresh) { recoverStep = 0; clearTimeout(recoverTimer); recoverTimer = null; }
  if (!down || recoverTimer) return;
  const long = Date.now() - downSince > RECOVER_LONG_AFTER_MS;
  // A good check was just seen: confirm it quickly instead of waiting out the slow cadence
  const delay = goodStreak > 0 ? RECOVER_STEPS_MS[0] : long ? RECOVER_LONG_MS : RECOVER_STEPS_MS[Math.min(recoverStep, RECOVER_STEPS_MS.length - 1)];
  recoverStep += 1;
  recoverTimer = setTimeout(async () => {
    recoverTimer = null;
    await checkRecovery();
    scheduleRecovery();
  }, delay);
}

async function checkRecovery() {
  if (!down) return;
  if (deviceOffline() || (typeof document !== 'undefined' && document.hidden)) { goodStreak = 0; return; }
  const ms = await probeOnce();
  goodStreak = quick(ms) ? goodStreak + 1 : 0;
  if (goodStreak >= (connectionLooksWeak() ? RECOVER_NEEDS_WEAK : RECOVER_NEEDS)) restore();
}

function restore() {
  track('link_restored', { down_s: Math.round((Date.now() - downSince) / 1000) });
  down = false;
  goodStreak = 0;
  lastSlow = 0;
  lastOk = Date.now();
  clearTimeout(recoverTimer);
  recoverTimer = null;
  emit();
  window.dispatchEvent(new Event('fds-link-restored'));   // the sync engine, lists and session check pick it up
}

// Call before a request. False means "treat as offline right now" — no waiting.
export async function ensureLink() {
  if (isLinkDown()) return false;
  if (Date.now() - lastOk < VERIFIED_MS) return true;
  if (!inflight) {
    inflight = probeOnce().then(ms => {
      inflight = null;
      if (!quick(ms)) { noteFailure(ms === null ? 'no_answer' : 'slow'); return false; }
      lastOk = Date.now();
      return true;
    });
  }
  return inflight;
}

if (typeof window !== 'undefined') {
  // The device itself says the network is back: check straight away instead of waiting for the next tick
  window.addEventListener('online', () => { emit(); if (down) { checkRecovery(); scheduleRecovery(); } });
  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !down) return;
    checkRecovery();          // back on screen: look now rather than wait for the next tick
    scheduleRecovery();
  });
  window.addEventListener('offline', emit);

  // The browser rates the connection as poor (3G or worse, data saver): go offline at once. Only a change
  // to "weak" does this; switching back is always decided by the quick health checks, so a stale rating
  // can never keep the app offline on a good link.
  const c = connection();
  if (connectionLooksWeak()) noteFailure('weak_connection');
  c?.addEventListener?.('change', () => { if (connectionLooksWeak()) noteFailure('weak_connection'); });
}
