import { createContext, useContext, useEffect, useState, useCallback } from 'react';
import { getStations } from '../services/api.js';
import { getDB } from '../hooks/idb.js';
import { loadDraft } from '../hooks/useDraftVisit.js';
import { streamById, streamForFamily } from '../streams.js';

// The monitoring stream the user is working in. null = show the landing page.
const StreamContext = createContext({
  ready: true, stream: null, family: null, landing: null,
  stations: [],
  chooseStream: () => {}, openPicker: () => {},
});

// The hook lives beside its provider on purpose (like useAuth); this only affects hot reload in development
// eslint-disable-next-line react-refresh/only-export-components
export const useStream = () => useContext(StreamContext);

// Kept for this browser session only, so a reload stays in the stream but opening the app again shows the landing page
const keyFor = userId => `fds_stream:${userId}`;
function readSaved(userId) {
  try { return sessionStorage.getItem(keyFor(userId)); } catch { return null; }
}
function writeSaved(userId, id) {
  try {
    if (id) sessionStorage.setItem(keyFor(userId), id);
    else    sessionStorage.removeItem(keyFor(userId));
  } catch { /* storage blocked — the landing page simply shows again */ }
}

async function loadStations() {
  let saved = [];
  try { saved = await (await getDB()).getAll('stations'); } catch { /* IDB unavailable */ }
  try {
    return await getStations({ tryAnyway: saved.length === 0 });   // nothing saved yet: ask even on a poor link
  } catch {
    return saved;
  }
}

export function StreamProvider({ userId, role, children }) {
  const [ready,      setReady]      = useState(false);
  const [stream,     setStream]     = useState(null);
  const [stations,   setStations]   = useState([]);
  // Where to open inside the stream: { tab: 'visit' | 'queue' | 'stations', stationId? } or null
  const [landing,    setLanding]    = useState(null);

  useEffect(() => {
    let alive = true;
    (async () => {
      const [list, draft] = await Promise.all([loadStations(), loadDraft(userId)]);
      if (!alive) return;
      setStations(list || []);

      // Technicians whose stations are all in one stream skip the landing page
      const families = new Set((list || []).map(s => s.data_family));
      const only = role === 'technician' && families.size === 1 ? streamForFamily([...families][0]) : null;

      const saved = readSaved(userId);
      const savedOk = !!streamById(saved) && !streamById(saved).comingSoon;
      const draftStream = draft && !draft.unowned ? streamForFamily(draft.station?.data_family) : null;

      // An open visit always comes first, so a technician returns straight to it
      const start = draftStream?.id ?? (savedOk ? saved : null) ?? only?.id ?? null;
      setStream(start);
      if (draftStream && start === draftStream.id) setLanding({ tab: 'visit' });
      if (start) writeSaved(userId, start);
      setReady(true);
    })();
    return () => { alive = false; };
  }, [userId, role]);

  const chooseStream = useCallback((id, to = null) => {
    setLanding(to);
    setStream(id);
    writeSaved(userId, id);
  }, [userId]);

  const openPicker = useCallback(() => {
    setLanding(null);
    setStream(null);
    writeSaved(userId, null);
    // Station counts on the landing page may have changed while working in a stream
    loadStations().then(list => setStations(list || []));
  }, [userId]);

  const current = streamById(stream);
  const value = {
    ready, stream, stations, landing,
    family: current?.family ?? null,
    label:  current?.short ?? current?.label ?? null,
    chooseStream, openPicker,
  };
  return <StreamContext.Provider value={value}>{children}</StreamContext.Provider>;
}
