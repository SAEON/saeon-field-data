import { useEffect, useState } from 'react';
import { useAuth } from '../auth/AuthContext.jsx';
import ProfileButton from '../auth/ProfileSheet.jsx';
import { useOutboxStatus } from '../hooks/useSyncEngine.js';
import { loadDraft } from '../hooks/useDraftVisit.js';
import { getFilesWithErrors, getVisits, getPendingColumnMappings, getNetworkCalibrationReview, getMyVisitSummary } from '../services/api.js';
import { useStream } from '../stream/StreamContext.jsx';
import { STREAMS, streamForFamily, stationStatus, isLate } from '../streams.js';
import FaqPage from './FaqPage.jsx';
import { ProfileScreenContext } from '../auth/profileScreen.js';

function greeting() {
  const h = new Date().getHours();
  return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening';
}

const card = {
  background: 'white', border: '1px solid var(--color-border)', borderRadius: 12,
  padding: 16, display: 'flex', flexDirection: 'column', gap: 6,
};

// ── Stream icons: the same symbols as the station list and History ─────────
function StreamIcon({ id, size = 26 }) {
  const stream = STREAMS.find(s => s.id === id);
  return (
    <span aria-hidden="true"
      style={{ fontSize: Math.round(size * 0.85), width: size, lineHeight: 1, textAlign: 'center', display: 'inline-block', fontWeight: 500 }}>
      {stream?.icon}
    </span>
  );
}

// ── Stream cards ───────────────────────────────────────────────────────────
function StreamCard({ stream, stations, mine, onOpen }) {
  const list    = stations.filter(s => s.data_family === stream.family);
  const status  = list.map(stationStatus);
  const overdue = status.filter(isLate).length;
  const dueSoon = status.filter(st => st === 'Due soon').length;

  return (
    <button onClick={onOpen} className="home-stream-card"
      style={{ ...card, textAlign: 'left', cursor: 'pointer', font: 'inherit', color: 'inherit', height: '100%' }}>
      <div style={{ display: 'flex', alignItems: 'center', gap: 10, color: 'var(--color-navy)' }}>
        <StreamIcon id={stream.id} />
        <div style={{ flex: 1, fontSize: 15, fontWeight: 700, color: 'var(--color-text-dark)' }}>{stream.label}</div>
      </div>
      <div style={{ fontSize: 12, color: 'var(--color-text-med)' }}>{stream.description}</div>
      <div style={{ fontSize: 12, color: 'var(--color-text-light)', fontVariantNumeric: 'tabular-nums' }}>
        {list.length} station{list.length !== 1 ? 's' : ''}{mine ? ' assigned to you' : ''}
        {overdue > 0 && <> · <strong style={{ color: 'var(--color-text-dark)' }}>{overdue} overdue</strong></>}
        {dueSoon > 0 && ` · ${dueSoon} due soon`}
      </div>
      {/* Pinned to the bottom so the buttons line up whatever the description length */}
      <span style={{
        marginTop: 'auto', paddingTop: 6, height: 46, display: 'flex', alignItems: 'flex-end',
      }}>
        <span style={{
          width: '100%', height: 40, borderRadius: 8, fontSize: 13, fontWeight: 700,
          background: 'var(--color-navy)', color: 'white',
          display: 'flex', alignItems: 'center', justifyContent: 'center' }}>Open</span>
      </span>
    </button>
  );
}

function ComingSoonStrip({ stream }) {
  return (
    <div style={{ ...card, flexDirection: 'row', alignItems: 'center', gap: 10, padding: '10px 14px', marginTop: 12, color: 'var(--color-text-light)' }}>
      <StreamIcon id={stream.id} size={20} />
      <span style={{ fontSize: 13, fontWeight: 500, color: 'var(--color-text-med)' }}>{stream.label}</span>
      <span style={{ fontSize: 12, flex: 1 }}>{stream.description}</span>
      <span style={{
        fontSize: 10, fontWeight: 500, letterSpacing: '0.02em', padding: '2px 8px', borderRadius: 999,
        border: '1px solid var(--color-border)', color: 'var(--color-text-med)', background: 'var(--color-surface)',
        whiteSpace: 'nowrap' }}>Coming soon</span>
    </div>
  );
}

// ── Needs attention ────────────────────────────────────────────────────────
function AttentionRow({ title, detail, action, onAction }) {
  return (
    <div style={{ display: 'flex', alignItems: 'center', gap: 12, padding: '10px 0', borderTop: '1px solid var(--color-border)' }}
      className="attention-row">
      <div style={{ flex: 1, minWidth: 0 }}>
        <div style={{ fontSize: 13, fontWeight: 500, color: 'var(--color-text-dark)' }}>{title}</div>
        {detail && <div style={{ fontSize: 12, color: 'var(--color-text-light)', marginTop: 1 }}>{detail}</div>}
      </div>
      <button onClick={onAction}
        style={{
          flexShrink: 0, height: 34, padding: '0 12px', borderRadius: 8, fontSize: 12, fontWeight: 700,
          border: '1.5px solid var(--color-navy)', background: 'white', color: 'var(--color-navy)', cursor: 'pointer' }}>
        {action}
      </button>
    </div>
  );
}

const STALE_DRAFT_DAYS = 7;
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

// Oversight items for leads and data managers. These need the server: when offline they are simply not shown.
function useOversight({ isLeadOrManager, isManager, isAdmin }) {
  const [state, setState] = useState({ errors: [], drafts: [], unmapped: [], review: [] });
  useEffect(() => {
    if (!isLeadOrManager) return undefined;
    let alive = true;
    const quiet = p => p.catch(() => []);
    Promise.all([
      quiet(getFilesWithErrors()),
      quiet(getVisits({ status: 'draft' })),
      isManager ? quiet(getPendingColumnMappings()) : [],
      isAdmin   ? quiet(getNetworkCalibrationReview()) : [],
    ]).then(([errors, drafts, unmapped, review]) => {
      // Drafts started over a week ago, with their age in days, worked out when the data arrives
      const now = Date.now();
      const stale = (drafts || [])
        .map(v => ({ ...v, age: v.visited_at ? Math.floor((now - new Date(v.visited_at).getTime()) / 86400000) : null }))
        .filter(v => v.age != null && v.age >= STALE_DRAFT_DAYS);
      if (alive) setState({ errors: errors || [], drafts: stale, unmapped: unmapped || [], review: review || [] });
    });
    return () => { alive = false; };
  }, [isLeadOrManager, isManager, isAdmin]);
  return state;
}

// Group rows by stream so each Needs attention line can open the right stream
function byStream(rows) {
  const groups = new Map();
  for (const r of rows) {
    const s = streamForFamily(r.data_family);
    if (!s) continue;
    if (!groups.has(s.id)) groups.set(s.id, { stream: s, rows: [] });
    groups.get(s.id).rows.push(r);
  }
  return [...groups.values()];
}

// Latest submitted visits: the technician's own, or across the network for leads and managers.
// Needs the server; when offline the section is not shown.
function useRecentVisits(userId, count) {
  const [visits, setVisits] = useState([]);
  useEffect(() => {
    if (!userId) return undefined;
    let alive = true;
    getVisits({ status: 'submitted' })
      .then(v => { if (alive) setVisits((v || []).slice(0, count)); })
      .catch(() => {});
    return () => { alive = false; };
  }, [userId, count]);
  return visits;
}

const fmtDay = v => new Date(v).toLocaleDateString('en-ZA', { day: 'numeric', month: 'short' });

// ── Your activity: the signed-in person's own visits and files ─────────────
function useMySummary(userId) {
  const [summary, setSummary] = useState(null);
  useEffect(() => {
    if (!userId) return undefined;
    let alive = true;
    getMyVisitSummary().then(s => { if (alive) setSummary(s); }).catch(() => {});
    return () => { alive = false; };
  }, [userId]);
  return summary;
}

function Stat({ value, label }) {
  return (
    <div style={{ flex: '1 1 90px', minWidth: 0 }}>
      <div style={{ fontSize: 22, fontWeight: 700, color: 'var(--color-text-dark)', fontVariantNumeric: 'tabular-nums', lineHeight: 1.1 }}>{value}</div>
      <div style={{ fontSize: 12, color: 'var(--color-text-light)', marginTop: 2 }}>{label}</div>
    </div>
  );
}

function MyActivity({ summary, onOpenVisit }) {
  if (!summary) return null;
  const { visits, by_family: byFamily, files, last_visit: last } = summary;
  const perStream = STREAMS
    .filter(s => !s.comingSoon && byFamily?.[s.family] > 0)
    .map(s => `${s.label} ${byFamily[s.family]}`);
  const lastStream = last ? streamForFamily(last.data_family) : null;
  return (
    <section style={{ ...card, marginTop: 16, gap: 10 }} aria-label="Your activity">
      <h2 style={{ fontSize: 11, fontWeight: 500, color: 'var(--color-text-light)', margin: 0 }}>Your activity</h2>
      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12 }}>
        <Stat value={visits.month} label="Visits this month" />
        <Stat value={visits.year}  label="Visits this year" />
        <Stat value={visits.total} label="Visits in total" />
        <Stat value={files.uploaded} label="Files uploaded" />
      </div>
      {(perStream.length > 0 || last || files.failing > 0) && (
        <div style={{ fontSize: 12, color: 'var(--color-text-med)', display: 'flex', flexDirection: 'column', gap: 3,
          borderTop: '1px solid var(--color-border)', paddingTop: 8 }}>
          {perStream.length > 0 && <div>{perStream.join(' · ')}</div>}
          {last && (
            <div>
              Last visit:{' '}
              <button onClick={() => lastStream && onOpenVisit(lastStream.id, last.id)}
                style={{ background: 'none', border: 'none', padding: 0, font: 'inherit', fontWeight: 500,
                  color: 'var(--color-navy)', cursor: lastStream ? 'pointer' : 'default' }}>
                {last.station_name}
              </button>
              {' · '}{fmtDay(last.visited_at)}
            </div>
          )}
          {files.failing > 0 && <div>{files.failing} of your files could not be read. See the Errors tab.</div>}
        </div>
      )}
    </section>
  );
}

function RecentActivity({ visits, showWho, onOpen }) {
  if (!visits.length) return null;
  return (
    <section style={{ ...card, gap: 0, marginTop: 16, paddingTop: 12, paddingBottom: 4 }} aria-label="Recent activity">
      <h2 style={{ fontSize: 11, fontWeight: 500, color: 'var(--color-text-light)', margin: '0 0 2px' }}>
        {showWho ? 'Recent visits' : 'Your recent visits'}
      </h2>
      {visits.map(v => {
        const stream = streamForFamily(v.data_family);
        return (
          <button key={v.id} onClick={() => stream && onOpen(stream.id, v.id)} className="recent-row"
            style={{
              display: 'flex', alignItems: 'center', gap: 12, padding: '9px 0', width: '100%',
              background: 'none', border: 'none', borderTop: '1px solid var(--color-border)',
              textAlign: 'left', cursor: stream ? 'pointer' : 'default', font: 'inherit',
            }}>
            <span style={{ color: 'var(--color-navy)', flexShrink: 0 }}>{stream && <StreamIcon id={stream.id} size={18} />}</span>
            <span style={{ flex: 1, minWidth: 0 }}>
              <span style={{ display: 'block', fontSize: 13, fontWeight: 500, color: 'var(--color-text-dark)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                {v.station_display_name}
              </span>
              <span style={{ display: 'block', fontSize: 12, color: 'var(--color-text-light)' }}>
                {showWho && v.technician_name ? `${v.technician_name} · ` : ''}
                {v.file_count > 0 ? `${v.file_count} file${v.file_count !== 1 ? 's' : ''}` : 'No files'}
                {v.file_error_count > 0 && ` · ${v.file_error_count} failed to read`}
              </span>
            </span>
            <span style={{ fontSize: 12, color: 'var(--color-text-light)', flexShrink: 0, fontVariantNumeric: 'tabular-nums' }}>
              {fmtDay(v.visited_at)}
            </span>
          </button>
        );
      })}
    </section>
  );
}

export default function StreamPicker() {
  const auth   = useAuth();
  const outbox = useOutboxStatus();
  const { stations, chooseStream } = useStream();
  const [showFaq, setShowFaq] = useState(false);
  const [draft,   setDraft]   = useState(null);

  const firstName = (auth?.full_name || auth?.name || '').split(' ')[0];
  const mine      = auth?.role === 'technician';
  const isManager = auth?.role === 'data_manager';
  const recent    = useRecentVisits(auth?.id, mine ? 3 : 5);
  const summary   = useMySummary(auth?.id);
  // Needs attention: everyone sees their open visit and sync status; the oversight items are for admins
  // only, so nothing else is fetched for anyone else
  const showAttention = !!auth?.isAdmin;
  const oversight = useOversight({
    isLeadOrManager: showAttention,
    isManager, isAdmin: showAttention,
  });

  useEffect(() => {
    let alive = true;
    loadDraft(auth?.id).then(d => { if (alive) setDraft(d && !d.unowned ? d : null); });
    return () => { alive = false; };
  }, [auth?.id]);

  if (showFaq) return (
    <ProfileScreenContext.Provider value="help">
      <FaqPage onBack={() => setShowFaq(false)} backLabel="Back to home" />
    </ProfileScreenContext.Provider>
  );

  const ready  = STREAMS.filter(s => !s.comingSoon);
  const soon   = STREAMS.filter(s => s.comingSoon);

  // Queue is the same in every stream: open it in the stream of the open visit, or the first one with stations
  const queueStream = streamForFamily(draft?.station?.data_family)
    ?? ready.find(s => stations.some(st => st.data_family === s.family)) ?? ready[0];

  const attention = [];

  if (draft?.station) {
    const s = streamForFamily(draft.station.data_family);
    if (s) attention.push({
      key: 'draft',
      title: `Visit in progress at ${draft.station.display_name}`,
      detail: `${s.label} · saved on this device`,
      action: 'Continue',
      onAction: () => chooseStream(s.id, { tab: 'visit' }),
    });
  }

  if (outbox.failed > 0) {
    attention.push({
      key: 'failed',
      title: `${outbox.failed} change${outbox.failed !== 1 ? 's' : ''} could not be sent`,
      detail: 'Open Queue to see why and try again.',
      action: 'Open Queue',
      onAction: () => chooseStream(queueStream.id, { tab: 'queue' }),
    });
  } else if (outbox.queued > 0) {
    attention.push({
      key: 'queued',
      title: `${outbox.queued} change${outbox.queued !== 1 ? 's' : ''} waiting to send`,
      detail: 'They send by themselves when there is signal.',
      action: 'Open Queue',
      onAction: () => chooseStream(queueStream.id, { tab: 'queue' }),
    });
  }


  // ── Leads and data managers ──
  for (const { stream, rows } of byStream(oversight.errors)) {
    attention.push({
      key: `errors-${stream.id}`,
      title: `${plural(rows.length, 'file')} failing to read`,
      detail: `${stream.label} · latest: ${rows[0].original_name}`,
      action: 'Review',
      // History's "Needs attention" filter: the visits with failed files, gaps or unrecognised columns
      onAction: () => chooseStream(stream.id, { tab: 'history', status: 'attention' }),
    });
  }

  for (const { stream, rows } of byStream(oversight.drafts)) {
    const oldest = Math.max(...rows.map(v => v.age));
    attention.push({
      key: `drafts-${stream.id}`,
      title: `${plural(rows.length, 'visit')} left as a draft for over a week`,
      detail: `${stream.label} · oldest started ${oldest} days ago`,
      action: 'Review',
      onAction: () => chooseStream(stream.id, { tab: 'history', status: 'draft' }),
    });
  }

  // ── Data managers ──
  if (oversight.unmapped.length > 0) {
    attention.push({
      key: 'unmapped',
      title: `${plural(oversight.unmapped.length, 'unrecognised column name')} waiting`,
      detail: 'Match them to a standard phenomenon in Pheno so their data is read.',
      action: 'Open Pheno',
      onAction: () => chooseStream(queueStream.id, { tab: 'columns' }),
    });
  }

  // ── Admins (calibration history lives in Analytics) ──
  if (oversight.review.length > 0) {
    const stationsFlagged = new Set(oversight.review.map(r => r.station_id)).size;
    const met = streamForFamily('met') ?? queueStream;
    attention.push({
      key: 'calibration',
      title: `${plural(oversight.review.length, 'sensor')} flagged for calibration review`,
      detail: `${plural(stationsFlagged, 'station')} · repeated failed checks or marked for replacement`,
      action: 'Review',
      onAction: () => chooseStream(met.id, { tab: 'analytics', section: 'stations' }),
    });
  }

  return (
    <div className="flex flex-col min-h-dvh home-layout" style={{ background: 'var(--color-surface)' }}>
      {/* Desktop: the same white sidebar column and brand as inside a stream (hidden on smaller screens) */}
      <aside className="home-sidebar" aria-hidden="true">
        <div className="sidebar-brand">
          <span style={{ fontSize: '22px' }}>🛰</span>
          <div>
            <div style={{ fontSize: '13px', fontWeight: '700', color: 'var(--color-navy)' }}>SAEON FDS</div>
            <div style={{ fontSize: '10px', color: 'var(--color-text-light)' }}>Field Data System</div>
          </div>
        </div>
      </aside>
      <style>{`
        .home-stream-card { transition: border-color .15s, box-shadow .15s; }
        .home-stream-card:hover { border-color: var(--color-navy); box-shadow: 0 2px 8px rgba(13,27,46,.08); }
        .home-stream-card:focus-visible { outline: 2px solid var(--color-navy); outline-offset: 2px; }
        .attention-row:first-of-type { border-top: none; }
        .recent-row:first-of-type { border-top: none !important; }
        .recent-row:hover span span:first-child { text-decoration: underline; }
      `}</style>
      <header className="bg-navy h-14 flex items-center px-4 shrink-0">
        <div className="w-10" />
        <div className="flex-1 text-center text-white text-[17px] font-bold">Home</div>
        <ProfileButton />
      </header>

      <main className="flex-1 overflow-y-auto w-full mx-auto"
        style={{ maxWidth: attention.length > 0 ? 1180 : 880, padding: '20px 16px 32px' }}>
        <h1 style={{ fontSize: 22, fontWeight: 700, color: 'var(--color-text-dark)', margin: 0 }}>
          {greeting()}{firstName ? `, ${firstName}` : ''}
        </h1>
        <p style={{ fontSize: 13, color: 'var(--color-text-med)', margin: '4px 0 16px' }}>
          Choose the monitoring stream you are working in.
        </p>

        {/* Wide screens: streams on the left, Needs attention as a column on the right.
            Narrow screens: one column, with Needs attention first. */}
        <div className={attention.length > 0 ? 'home-columns' : undefined}>
          <div className="home-main">
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(210px, 1fr))', gap: 12 }}>
              {ready.map(s => (
                <StreamCard key={s.id} stream={s} stations={stations} mine={mine} onOpen={() => chooseStream(s.id)} />
              ))}
            </div>
            {soon.map(s => <ComingSoonStrip key={s.id} stream={s} />)}

            <MyActivity summary={summary}
              onOpenVisit={(streamId, visitId) => chooseStream(streamId, { tab: 'history', visitId })} />

            <RecentActivity visits={recent} showWho={!mine}
              onOpen={(streamId, visitId) => chooseStream(streamId, { tab: 'history', visitId })} />

            <section style={{ ...card, marginTop: 28 }}>
              <h2 style={{ fontSize: 15, fontWeight: 700, color: 'var(--color-text-dark)', margin: 0, display: 'flex', alignItems: 'center', gap: 8 }}>
                Need assistance?
              </h2>
              <p style={{ fontSize: 13, color: 'var(--color-text-med)', margin: 0 }}>
                Answers to common field questions, and how to report a problem.
              </p>
              <button onClick={() => setShowFaq(true)}
                style={{ alignSelf: 'flex-start', background: 'transparent', border: 'none', padding: 0, fontSize: 13, fontWeight: 700, color: 'var(--color-navy)', cursor: 'pointer' }}>
                Read the FAQ →
              </button>
            </section>
          </div>

          {attention.length > 0 && (
            <aside className="home-aside" aria-label="Needs attention">
              <section style={{ ...card, gap: 0, paddingTop: 12, paddingBottom: 6 }}>
                <h2 style={{ fontSize: 11, fontWeight: 500, color: 'var(--color-text-light)', margin: '0 0 2px' }}>
                  Needs attention
                </h2>
                {attention.map(({ key, ...row }) => <AttentionRow key={key} {...row} />)}
              </section>
            </aside>
          )}
        </div>
      </main>
    </div>
  );
}
