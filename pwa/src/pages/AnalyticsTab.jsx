import React, { useState, useEffect, useCallback } from 'react';
import ProfileButton from '../auth/ProfileSheet.jsx';
import { useOnReconnect } from '../hooks/useOnReconnect.js';
import { getAnalytics, getAnalyticsAudit, getDashboardStations } from '../services/api.js';
import CalibrationHistoryPanel from '../components/CalibrationHistoryPanel.jsx';
import { stationStatus, STATUS_ORDER, isLate, DEFAULT_FREQUENCY } from '../streams.js';

const PERIODS = [
  { days: 7,   label: '7 days'  },
  { days: 30,  label: '30 days' },
  { days: 90,  label: '90 days' },
  { days: 365, label: '1 year'  },
];

const SECTIONS = [
  { id: 'summary',       label: 'Overview'    },
  { id: 'stations',      label: 'Stations'    },
  { id: 'users',         label: 'Users'       },
  { id: 'visits',        label: 'Fieldwork'   },
  { id: 'files',         label: 'Files'       },
  { id: 'sign-ins',      label: 'Sign-ins'    },
  { id: 'device-events', label: 'Devices'     },
  { id: 'audit',         label: 'Changes'     },
];

const ROLE_LABEL = { technician: 'Technician', technician_lead: 'Lead', data_manager: 'Data manager' };
const EVENT_LABEL = {
  op_failed: 'Change rejected by server', op_synced: 'Queued change synced late', link_down: 'Lost signal',
  link_restored: 'Signal back', offline_start: 'Visit started offline', reauth_prompt: 'Signed-out prompt shown', reauth_done: 'Signed in again',
};
const FORMAT_LABEL = {
  hobo_csv: 'HOBO CSV', hobo_binary: 'HOBO binary', solonist_xle: 'Solinst XLE',
  campbell_toa5: 'Campbell TOA5', saeon_stom: 'SAEON STOM', generic_csv: 'Generic CSV',
};

const fmtDate = (v) => v ? new Date(v).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
const fmtDateTime = (v) => v ? new Date(v).toLocaleString('en-ZA', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : '—';
const FAMILY_LABEL = { rainfall: 'Rain gauges', met: 'Meteorological', groundwater: 'Groundwater' };


const fmtBytes = (n) => { n = Number(n) || 0; return n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.round(n / 1e3)} KB`; };

function Stat({ label, value, sub }) {
  return (
    <div className="bg-white rounded-2xl px-4 py-3" style={{ border: '1px solid #E5E7EB' }}>
      <div className="text-[22px] font-bold text-text-dark leading-tight">{value ?? '—'}</div>
      <div className="text-[11px] font-medium text-text-light">{label}</div>
      {sub && <div className="text-[11px] text-text-light mt-0.5">{sub}</div>}
    </div>
  );
}

function Card({ title, children }) {
  return (
    <section className="bg-white rounded-2xl px-4 py-3" style={{ border: '1px solid #E5E7EB' }}>
      <div className="text-[11px] font-medium text-text-light mb-2">{title}</div>
      {children}
    </section>
  );
}

function Empty({ children = 'Nothing recorded in this period.' }) {
  return <div className="text-[12px] text-text-light py-1">{children}</div>;
}

function Table({ head, rows }) {
  if (!rows.length) return <Empty />;
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-[12px]">
        <thead>
          <tr className="text-left text-text-light">
            {head.map((h, i) => <th key={i} className={`font-medium py-1 pr-3 whitespace-nowrap ${i > 0 && h.num ? 'text-right' : ''}`}>{h.label ?? h}</th>)}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i} className="border-t border-[#F0F0F0] text-text-dark">
              {r.map((c, j) => <td key={j} className={`py-1.5 pr-3 ${head[j]?.num ? 'text-right tabular-nums' : ''}`}>{c}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

function Bars({ rows, valueKey, labelKey = 'day', secondKey }) {
  if (!rows.length) return <Empty />;
  const max = Math.max(1, ...rows.map(r => r[valueKey]));
  return (
    <div className="flex items-end gap-[2px] h-20" role="img" aria-label="Daily counts">
      {rows.map((r, i) => (
        <div key={i} className="flex-1 min-w-[3px] flex flex-col justify-end h-full" title={`${fmtDate(r[labelKey])}: ${r[valueKey]}${secondKey ? ` (${r[secondKey]} ${secondKey})` : ''}`}>
          <div style={{ height: `${(r[valueKey] / max) * 100}%`, background: '#1F3A5F', minHeight: 2 }} />
        </div>
      ))}
    </div>
  );
}

function Overview({ d, stations }) {
  const late = stations ? stations.filter(s => isLate(stationStatus(s))).length : null;
  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-2">
        <Stat label="Stations overdue" value={late} sub={stations ? `of ${stations.length} active stations` : 'loading'} />
        <Stat label="Active users" value={d.users.active_in_period} sub={`${d.users.active} accounts active · ${d.users.total} total`} />
        <Stat label="Never signed in" value={d.users.never_signed_in} sub="active accounts" />
        <Stat label="Visits" value={d.visits.total} sub={`${d.visits.started_offline} started offline · ${d.visits.drafts} drafts`} />
        <Stat label="Files" value={d.files.total} sub={`${d.files.errors} failed to parse · ${d.files.pending} pending`} />
        <Stat label="Sign-ins" value={d.sign_ins.total} sub={`${d.sign_ins.distinct_users} people`} />
        <Stat label="Unmapped columns" value={d.column_mappings.pending} sub="waiting for a decision" />
        <Stat label="Rejected changes" value={d.device_events.failed_ops} sub="reported by devices" />
        <Stat label="Signal drops" value={d.device_events.link_drops} sub="reported by devices" />
      </div>
    </div>
  );
}

function Stations({ stations }) {
  const [calOpen, setCalOpen] = useState(null);
  if (!stations) return <Empty>Loading…</Empty>;
  const rows = stations.map(s => ({ ...s, status: stationStatus(s) }))
    .sort((a, b) => STATUS_ORDER[a.status] - STATUS_ORDER[b.status] || (b.days_since_visit ?? 1e9) - (a.days_since_visit ?? 1e9));
  const count = st => rows.filter(r => r.status === st).length;
  const families = [...new Set(rows.map(r => r.data_family))];

  return (
    <div className="flex flex-col gap-3">
      <div className="grid grid-cols-2 gap-2">
        <Stat label="Overdue" value={count('Overdue') + count('Never visited')} sub={`${count('Never visited')} never visited`} />
        <Stat label="Due soon" value={count('Due soon')} sub="within a quarter of their visit interval" />
        <Stat label="Current" value={count('Current')} />
        <Stat label="Active stations" value={rows.length} />
      </div>
      <Card title="By stream">
        <Table head={['Stream', { label: 'Stations', num: true }, { label: 'Overdue', num: true }, { label: 'Due soon', num: true }]}
          rows={families.map(f => {
            const r = rows.filter(x => x.data_family === f);
            return [FAMILY_LABEL[f] ?? f, r.length, r.filter(x => isLate(x.status)).length, r.filter(x => x.status === 'Due soon').length];
          })} />
      </Card>
      <Card title="Stations, most overdue first">
        {rows.length === 0 ? <Empty>No active stations.</Empty> : (
          <div className="flex flex-col">
            {rows.map(s => (
              <div key={s.id} className="py-2 border-t border-[#F0F0F0] first:border-t-0">
                <div className="flex items-start justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-text-dark truncate">{s.display_name}</div>
                    <div className="text-[11px] text-text-light">
                      {FAMILY_LABEL[s.data_family] ?? s.data_family} · {s.region ?? 'No region'}
                      {s.assigned_technician_name && <> · {s.assigned_technician_name}</>}
                    </div>
                    <div className="text-[11px] text-text-light tabular-nums">
                      {s.last_visited_at ? <>Last visit {fmtDate(s.last_visited_at)} · {s.days_since_visit}d ago</> : 'No visit recorded'}
                      {' · '}every {Number(s.visit_frequency_days) || DEFAULT_FREQUENCY}d
                    </div>
                  </div>
                  <span className="text-[10px] shrink-0 px-2 py-0.5 rounded-full"
                    style={{ border: '1px solid #D1D5DB', color: 'var(--color-text-med)', fontWeight: isLate(s.status) ? 700 : 600 }}>
                    {s.status}
                  </span>
                </div>
                {s.data_family === 'met' && (
                  <>
                    <button onClick={() => setCalOpen(id => id === s.id ? null : s.id)}
                      className="mt-1.5 text-[11px] font-medium bg-transparent border-none p-0 text-navy cursor-pointer">
                      {calOpen === s.id ? '▾ Hide calibration history' : '▸ Calibration history'}
                    </button>
                    {calOpen === s.id && <CalibrationHistoryPanel stationId={s.id} />}
                  </>
                )}
              </div>
            ))}
          </div>
        )}
      </Card>
    </div>
  );
}

function Users({ rows }) {
  return (
    <Card title="Users">
      <Table
        head={['Name', 'Role', 'Node', { label: 'Visits', num: true }, { label: 'Files', num: true }, { label: 'Sign-ins', num: true }, { label: 'Rejected', num: true }, { label: 'Signal drops', num: true }, 'Last active']}
        rows={rows.map(u => [
          <span key="n">{u.full_name}{!u.active && <span className="text-text-light"> (inactive)</span>}</span>,
          ROLE_LABEL[u.role] ?? u.role, u.department || '—', u.visits, u.files, u.sign_ins, u.failed_ops, u.link_drops, fmtDateTime(u.last_seen_at),
        ])}
      />
    </Card>
  );
}

function Fieldwork({ d }) {
  return (
    <div className="flex flex-col gap-3">
      <Card title="Visits per day"><Bars rows={d.per_day} valueKey="started" secondKey="submitted" /></Card>
      <Card title="By status"><Table head={['Status', { label: 'Visits', num: true }]} rows={d.by_status.map(s => [s.status, s.count])} /></Card>
      <Card title="By stream"><Table head={['Stream', { label: 'Visits', num: true }]} rows={d.by_family.map(s => [FAMILY_LABEL[s.data_family] ?? s.data_family, s.visits])} /></Card>
      <Card title="Stations visited"><Table head={['Station', 'Type', { label: 'Visits', num: true }, 'Last visit']} rows={d.by_station.map(s => [s.display_name, FAMILY_LABEL[s.data_family] ?? s.data_family, s.visits, fmtDate(s.last_visit)])} /></Card>
      <Card title="Not visited in this period"><Table head={['Station', 'Type', 'Last visit']} rows={d.stations_not_visited.map(s => [s.display_name, FAMILY_LABEL[s.data_family] ?? s.data_family, fmtDate(s.last_visit)])} /></Card>
    </div>
  );
}

function Files({ d }) {
  return (
    <div className="flex flex-col gap-3">
      <Card title="Uploads per day"><Bars rows={d.per_day} valueKey="files" secondKey="errors" /></Card>
      <Card title="By file type">
        <Table head={['Type', { label: 'Files', num: true }, { label: 'Failed', num: true }, { label: 'Size', num: true }]}
          rows={d.by_format.map(f => [FORMAT_LABEL[f.file_format] ?? f.file_format, f.files, f.errors, fmtBytes(f.bytes)])} />
      </Card>
      <Card title="Flags"><Table head={['Flag', { label: 'Files', num: true }]} rows={[['Data gap', d.flags?.with_gap ?? 0], ['Unmapped columns', d.flags?.with_unmapped_columns ?? 0]]} /></Card>
      <Card title="Parse failures, by reason (all attempts)"><Table head={['Reason', { label: 'Times', num: true }]} rows={d.error_history.map(e => [e.error, e.count])} /></Card>
      <Card title="Files failing now">
        <Table head={['File', 'Station', 'Problem', 'Uploaded']} rows={d.recent_errors.map(f => [f.original_name, f.station, f.parse_error || f.rainfall_error || '—', fmtDate(f.uploaded_at)])} />
      </Card>
    </div>
  );
}

function SignIns({ d, sessions }) {
  return (
    <div className="flex flex-col gap-3">
      <Card title="Signed in now">
        {!sessions ? <Empty>Loading…</Empty> : !sessions.available ? <Empty>The sign-in service could not be reached.</Empty> : (
          <Table head={['Name', 'Node', { label: 'Open sessions', num: true }, 'Last sign-in', 'Next expiry']}
            rows={sessions.users.map(u => [u.full_name, u.department || '—', u.active_sessions, fmtDateTime(u.last_authenticated_at), fmtDateTime(u.next_expiry)])} />
        )}
        {sessions?.failed > 0 && sessions.available && <div className="text-[11px] text-text-light mt-2">{sessions.failed} account(s) could not be checked.</div>}
      </Card>
      <Card title="Sign-ins per day"><Bars rows={d.per_day} valueKey="sign_ins" secondKey="users" /></Card>
      <Card title="By person"><Table head={['Name', 'Node', { label: 'Sign-ins', num: true }, 'Last sign-in']} rows={d.per_user.map(u => [u.full_name, u.department || '—', u.sign_ins, fmtDateTime(u.last_sign_in)])} /></Card>
      <Card title="Failed sign-ins"><Empty>The sign-in service does not keep these as records, so they are not shown.</Empty></Card>
    </div>
  );
}

function Devices({ d }) {
  return (
    <div className="flex flex-col gap-3">
      <Card title="What devices reported"><Table head={['Event', { label: 'Times', num: true }]} rows={d.by_event.map(e => [EVENT_LABEL[e.event] ?? e.event, e.count])} /></Card>
      <Card title="By person"><Table head={['Name', 'Node', 'Event', { label: 'Times', num: true }]} rows={d.per_user.map(e => [e.full_name, e.department || '—', EVENT_LABEL[e.event] ?? e.event, e.count])} /></Card>
      <Card title="App version"><Table head={['Version', { label: 'Reports', num: true }]} rows={d.by_version.map(v => [v.app_version, v.count])} /></Card>
    </div>
  );
}

function Changes({ rows }) {
  const text = (a) => {
    const det = a.detail ? Object.entries(a.detail).filter(([, v]) => v !== undefined && v !== null).map(([k, v]) => `${k}: ${v}`).join(', ') : '';
    return det;
  };
  return (
    <Card title="Recent changes by people">
      <Table head={['When', 'Who', 'What', 'Details']} rows={rows.map(a => [fmtDateTime(a.at), a.actor ?? '—', `${a.action}${a.target_id ? ` #${a.target_id}` : ''}`, text(a)])} />
    </Card>
  );
}

export default function AnalyticsTab({ initialSection = 'summary' }) {
  const [section, setSection] = useState(initialSection);
  const [days, setDays]       = useState(30);
  // Data is kept with the section and period it was loaded for, so a section never draws another section's data
  const [loaded, setLoaded]   = useState({ key: null, data: null });
  const [error, setError]     = useState(null);
  const [loading, setLoading] = useState(true);
  const [sessions, setSessions] = useState(null);
  const [stations, setStations] = useState(null);   // station visit status: not tied to the period

  const key = `${section}:${days}`;
  const data = loaded.key === key ? loaded.data : null;

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      // The stations section uses the station list only; the overview adds its overdue count
      if (section === 'stations' || section === 'summary') getDashboardStations().then(setStations).catch(() => setStations([]));
      const d = section === 'audit' ? await getAnalyticsAudit(100)
        : section === 'stations' ? {}
        : await getAnalytics(section, days);
      setLoaded({ key: `${section}:${days}`, data: d });
    } catch (err) {
      setLoaded({ key: null, data: null });
      setError(err.offline ? 'No network connection. Try again when you are back online.' : err.message);
    } finally {
      setLoading(false);
    }
  }, [section, days]);

  useEffect(() => { load(); }, [load]);
  useEffect(() => {
    if (section !== 'sign-ins') return;
    getAnalytics('sessions').then(setSessions).catch(() => setSessions({ available: false, failed: 0, users: [] }));
  }, [section]);
  useOnReconnect(load);

  return (
    <div className="flex flex-col flex-1 overflow-hidden">
      <header className="bg-navy h-14 flex items-center px-4 shrink-0">
        <div className="w-10" />
        <div className="flex-1 text-center"><div className="text-white text-[17px] font-bold">Analytics</div></div>
        <ProfileButton />
      </header>
      <div className="bg-white px-4 pt-3 pb-2 flex flex-col gap-2 shrink-0" style={{ borderBottom: '1px solid #E5E7EB' }}>
        <div className="flex gap-1.5 overflow-x-auto">
          {SECTIONS.map(s => (
            <button key={s.id} onClick={() => setSection(s.id)} data-active={section === s.id ? 'true' : undefined}
              className="px-3 h-8 rounded-full text-[12px] font-medium whitespace-nowrap border border-[#D1D5DB] text-text-dark data-[active=true]:bg-navy data-[active=true]:text-white data-[active=true]:border-navy">
              {s.label}
            </button>
          ))}
        </div>
        {section !== 'audit' && section !== 'stations' && (
          <div className="flex gap-1.5">
            {PERIODS.map(p => (
              <button key={p.days} onClick={() => setDays(p.days)} data-active={days === p.days ? 'true' : undefined}
                className="px-2.5 h-7 rounded-full text-[11px] font-medium border border-[#D1D5DB] text-text-light data-[active=true]:text-navy data-[active=true]:border-navy data-[active=true]:bg-[#EEF2F7]">
                {p.label}
              </button>
            ))}
          </div>
        )}
      </div>
      <main className="flex-1 overflow-y-auto w-full max-w-[var(--max-width)] mx-auto p-4">
        {(loading || (!error && !data)) && <div className="flex items-center justify-center h-40 text-text-light text-sm">Loading…</div>}
        {!loading && error && <div className="p-4 bg-warning-light rounded-xl text-[13px] text-warning">{error}</div>}
        {!loading && !error && data && (
          <>
            {section === 'summary'       && <Overview d={data} stations={stations} />}
            {section === 'stations'      && <Stations stations={stations} />}
            {section === 'users'         && <Users rows={data} />}
            {section === 'visits'        && <Fieldwork d={data} />}
            {section === 'files'         && <Files d={data} />}
            {section === 'sign-ins'      && <SignIns d={data} sessions={sessions} />}
            {section === 'device-events' && <Devices d={data} />}
            {section === 'audit'         && <Changes rows={data} />}
          </>
        )}
      </main>
    </div>
  );
}
