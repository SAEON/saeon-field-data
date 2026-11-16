// Offline and sync events, kept on the device until there is signal, then sent in one batch.
// Counts only: an event name, a time and a few small facts (e.g. which kind of change failed).
// Uses plain fetch on purpose: it must never switch the app offline or retry in a loop.

const BASE      = import.meta.env.VITE_API_URL ?? '';
const KEY       = 'fds_events';
const MAX_KEEP  = 200;
const BATCH     = 100;
const EVERY_MS  = 60 * 1000;
const APP_VERSION = import.meta.env.VITE_APP_VERSION ?? 'dev';

let signedIn = false;
let sending  = false;
let timer    = null;

function load() {
  try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; }
}
function save(list) {
  try { localStorage.setItem(KEY, JSON.stringify(list.slice(-MAX_KEEP))); } catch { /* storage unavailable */ }
}

export function track(event, detail) {
  const list = load();
  list.push({ event, at: new Date().toISOString(), ...(detail ? { detail } : {}) });
  save(list);
}

export async function flushEvents() {
  if (!signedIn || sending || !navigator.onLine) return;
  const list = load();
  if (!list.length) return;
  const batch = list.slice(0, BATCH);
  sending = true;
  try {
    const res = await fetch(`${BASE}/api/analytics/events`, {
      method: 'POST',
      credentials: 'include',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_version: APP_VERSION, events: batch }),
    });
    if (res.ok) save(load().slice(batch.length));
  } catch { /* try again on the next tick */ }
  finally { sending = false; }
}

// Call with the signed-in state: starts or stops the background sending
export function setTelemetryUser(isSignedIn) {
  signedIn = !!isSignedIn;
  if (signedIn && !timer) {
    timer = setInterval(flushEvents, EVERY_MS);
    window.addEventListener('online', flushEvents);
    window.addEventListener('fds-link-restored', flushEvents);
    document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'hidden') flushEvents(); });
    flushEvents();
  } else if (!signedIn && timer) {
    clearInterval(timer);
    timer = null;
  }
}
