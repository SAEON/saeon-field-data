// useDraftVisit — persists the active draft visit to IndexedDB.
// Draft shape:
//   { visitId, station, formState: { visitDate, visitTime, accessNotes,
//     weatherNotes, equipmentNotes, freeText }, files: [...serialisable] }
//
// raw File objects and abortControllers are NOT serialisable — strip them
// before saving. On restore, files that were 'uploading' become 'error'.

import { useState, useEffect } from 'react';
import { getDB } from './idb.js';

const CHANGED = 'fds-draft-changed';
const announce = () => { try { window.dispatchEvent(new Event(CHANGED)); } catch { /* non-fatal */ } };

const STORE  = 'draft_visit';
const LEGACY = 'current';                       // single shared slot used before drafts belonged to a user
const keyFor = userId => `user:${userId}`;

// The draft belonging to this user. A draft saved by an older version of the app has no owner:
// it is returned flagged `unowned` so the caller can confirm it really is theirs before showing it.
export async function loadDraft(userId) {
  if (userId == null) return null;
  try {
    const db = await getDB();
    const own = await db.get(STORE, keyFor(userId));
    if (own) return own;
    const legacy = await db.get(STORE, LEGACY);
    if (!legacy) return null;
    if (legacy.user_id === userId) return legacy;       // saved by this user under the old slot name
    if (legacy.user_id == null)    return { ...legacy, unowned: true };
    return null;                                        // someone else's
  } catch {
    return null;
  }
}

// Strip non-serialisable fields from the files array
function serialisable(draft) {
  return {
    ...draft,
    files: (draft.files || []).map(f => ({
      localId:   f.localId,
      name:      f.name,
      size:      f.size,
      // An upload in flight is resumed by the sync engine from the stored file; a reparse is re-polled
      parseState:  f.parseState === 'uploading' ? (f.dbId ? 'pending' : 'queued') : f.parseState === 'retrying' ? 'pending' : f.parseState,
      dbId:        f.dbId,
      dateRange:   f.dateRange,
      records:     f.records,
      parseError:  f.parseError  ?? null,
      hasGap:             f.hasGap             ?? false,
      gapDays:            f.gapDays            ?? null,
      hasUnmappedColumns: f.hasUnmappedColumns ?? false,
      // raw, abortController intentionally omitted
    })),
  };
}

export async function saveDraft(draft) {
  try {
    if (draft.user_id == null) return;          // never store a draft nobody owns
    const db = await getDB();
    await db.put(STORE, serialisable(draft), keyFor(draft.user_id));
    announce();
  } catch {
    // IDB write failure is non-fatal — session still works via in-memory state
  }
}

export async function clearDraft(userId) {
  if (userId == null) return;
  try {
    const db = await getDB();
    await db.delete(STORE, keyFor(userId));
    // A shared-slot draft stamped with this user's id goes too (never one that is unowned or someone else's)
    const legacy = await db.get(STORE, LEGACY);
    if (legacy && legacy.user_id === userId) await db.delete(STORE, LEGACY);
    announce();
  } catch {
    // non-fatal
  }
}

// Remove the old shared slot once its draft has been claimed by its real owner
export async function removeLegacyDraft() {
  try { await (await getDB()).delete(STORE, LEGACY); } catch { /* non-fatal */ }
}

// True while this user has a visit in progress on this device (for the Field tab badge).
// Tracks saves/clears made anywhere in the app; unowned legacy drafts are not counted.
export function useHasDraft(userId) {
  const [has, setHas] = useState(false);
  useEffect(() => {
    let alive = true;
    const check = () => loadDraft(userId).then(d => { if (alive) setHas(!!d && !d.unowned); });
    check();
    window.addEventListener(CHANGED, check);
    return () => { alive = false; window.removeEventListener(CHANGED, check); };
  }, [userId]);
  return has;
}

// ── Visits kept for later ───────────────────────────────────────────────────
// Only one visit is open at a time, but others can be kept on this device and resumed later, also with no
// connection. They live in the same store as the open visit, so a visit started offline gets its server id
// here too once it is registered (outbox remapVisit). Their readings and files keep sending in the background.
// Each is keyed by its owner: nobody else on the device sees, resumes or deletes them.
const PARKED = userId => `parked:${userId}:`;

export async function keepDraftForLater(draft) {
  if (draft?.user_id == null) return;
  try {
    const db = await getDB();
    await db.put(STORE, { ...serialisable(draft), keptAt: new Date().toISOString() }, `${PARKED(draft.user_id)}${Date.now()}`);
    announce();
  } catch { /* non-fatal */ }
}

// This user's kept visits, most recently kept first: [{ key, visitId, station, keptAt, ... }]
export async function listKeptDrafts(userId) {
  if (userId == null) return [];
  try {
    const db = await getDB();
    const keys = (await db.getAllKeys(STORE)).filter(k => typeof k === 'string' && k.startsWith(PARKED(userId)));
    const list = [];
    for (const key of keys) {
      const d = await db.get(STORE, key);
      if (d) list.push({ ...d, key });
    }
    return list.sort((a, b) => String(b.keptAt).localeCompare(String(a.keptAt)));
  } catch {
    return [];
  }
}

// Take a kept visit out of the list to open it (only the owner's own keys are accepted)
export async function takeKeptDraft(userId, key) {
  if (userId == null || !String(key).startsWith(PARKED(userId))) return null;
  try {
    const db = await getDB();
    const d = await db.get(STORE, key);
    if (d) await db.delete(STORE, key);
    announce();
    if (!d) return null;
    const { keptAt: _k, key: _key, ...draft } = d;
    return draft;
  } catch {
    return null;
  }
}

export function useKeptDrafts(userId) {
  const [list, setList] = useState([]);
  useEffect(() => {
    let alive = true;
    const check = () => listKeptDrafts(userId).then(l => { if (alive) setList(l); });
    check();
    window.addEventListener(CHANGED, check);
    return () => { alive = false; window.removeEventListener(CHANGED, check); };
  }, [userId]);
  return list;
}
