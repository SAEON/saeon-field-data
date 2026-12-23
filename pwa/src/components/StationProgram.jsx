import { useEffect, useState } from 'react';
import { getStationPrograms, uploadStationProgram, downloadStationProgram, removeStationProgram } from '../services/api.js';

const day = iso => iso ? new Date(iso).toLocaleDateString('en-ZA', { day: '2-digit', month: 'short', year: 'numeric' }) : '—';
const size = n => n >= 1024 * 1024 ? `${(n / 1024 / 1024).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1024))} KB`;

// Logger program files kept for a met or groundwater station: the current one, earlier versions, upload a new one
export default function StationProgram({ station }) {
  const [data, setData]       = useState(null);    // { versions, running, can_remove }
  const [failed, setFailed]   = useState(false);
  const [adding, setAdding]   = useState(null);    // { file, saving, error }
  const [removing, setRemoving] = useState(null);  // { id, saving, error }
  const [error, setError]     = useState(null);
  const [reload, setReload]   = useState(0);

  useEffect(() => {
    if (!station?.id) return;
    setFailed(false);
    getStationPrograms(station.id).then(setData).catch(() => setFailed(true));
  }, [station?.id, reload]);

  async function upload() {
    setAdding(a => ({ ...a, saving: true, error: null }));
    try {
      await uploadStationProgram(station.id, adding.file);
      setAdding(null); setReload(n => n + 1);
    } catch (err) {
      setAdding(a => ({ ...a, saving: false, error: err.message }));
    }
  }

  async function remove() {
    setRemoving(r => ({ ...r, saving: true, error: null }));
    try {
      await removeStationProgram(station.id, removing.id);
      setRemoving(null); setReload(n => n + 1);
    } catch (err) {
      setRemoving(r => ({ ...r, saving: false, error: err.message }));
    }
  }

  async function download(v) {
    setError(null);
    try { await downloadStationProgram(station.id, v.id, v.file_name); }
    catch (err) { setError(err.message); }
  }

  const versions = data?.versions || [];
  const current  = versions[0];
  const running  = data?.running;
  const differs  = running && current && running.name.toLowerCase() !== current.file_name.toLowerCase();

  function row(v, isCurrent) {
    const confirming = removing?.id === v.id;
    return (
      <div key={v.id} className="px-2.5 py-2 rounded-lg bg-surface">
        <div className="text-[12px] text-text-dark break-all">
          {v.file_name}{isCurrent && <span className="text-[10px] text-text-light"> · current</span>}
        </div>
        <div className="text-[10px] text-text-light mt-0.5">
          {day(v.uploaded_at)}{v.uploaded_by_name && ` · ${v.uploaded_by_name}`} · {size(v.size_bytes)}
        </div>
        {confirming ? (
          <div className="flex items-center gap-3 mt-1.5">
            <span className="text-[11px] text-text-dark">Remove this version?</span>
            <button onClick={remove} disabled={removing.saving}
              className="text-[11px] font-medium bg-transparent border-none p-0" style={{ fontSize: 11, color: 'var(--color-error)' }}>
              {removing.saving ? 'Removing…' : 'Yes'}
            </button>
            <button onClick={() => setRemoving(null)} disabled={removing.saving}
              className="text-[11px] font-medium text-text-light bg-transparent border-none p-0" style={{ fontSize: 11 }}>Cancel</button>
          </div>
        ) : (
          <div className="flex gap-3 mt-1.5">
            <button onClick={() => download(v)}
              className="text-[11px] font-medium text-navy bg-transparent border-none p-0" style={{ fontSize: 11 }}>Download</button>
            {data.can_remove && (
              <button onClick={() => setRemoving({ id: v.id, saving: false, error: null })}
                className="text-[11px] font-medium text-text-light bg-transparent border-none p-0" style={{ fontSize: 11 }}>Remove</button>
            )}
          </div>
        )}
        {confirming && removing.error && <div className="text-[11px] text-error mt-1">{removing.error}</div>}
      </div>
    );
  }

  return (
    <div style={{ marginTop: 16 }}>
      <div className="flex items-center justify-between mb-2">
        <div className="text-[12px] font-medium text-text-dark">Program files</div>
        {data && !adding && (
          <button onClick={() => setAdding({ file: null, saving: false, error: null })}
            className="text-[11px] font-medium text-navy bg-transparent border-none p-0" style={{ fontSize: 11 }}>
            + Upload program
          </button>
        )}
      </div>

      {failed ? <div className="text-[11px] text-text-light">Not available right now.</div>
        : data === null ? <div className="text-[11px] text-text-light">Loading…</div>
        : (
          <div className="flex flex-col gap-1.5">
            {differs && (
              <div className="text-[11px] text-warning">
                ⚠ Logger's current program is {running.name}. The uploaded program here is {current.file_name}.
              </div>
            )}
            {running && !current && (
              <div className="text-[11px] text-text-light">Logger runs {running.name}. No program file stored yet.</div>
            )}
            {!running && !current && <div className="text-[11px] text-text-light">No program file stored yet.</div>}

            {adding && (
              <div className="flex flex-col gap-2 rounded-lg p-2.5" style={{ background: 'var(--color-surface)' }}>
                <label className="flex items-center gap-2 cursor-pointer">
                  <span className="shrink-0 h-8 px-3 rounded-lg text-[12px] font-medium bg-white text-navy flex items-center"
                    style={{ border: '1px solid var(--color-border)' }}>Choose file</span>
                  <span className="text-[12px] text-text-light truncate">{adding.file ? adding.file.name : 'No file chosen'}</span>
                  <input type="file" className="hidden" disabled={adding.saving}
                    onChange={e => setAdding(a => ({ ...a, file: e.target.files?.[0] || null, error: null }))} />
                </label>
                {adding.error && <div className="text-[11px] text-error">{adding.error}</div>}
                <div className="flex gap-2">
                  <button onClick={() => setAdding(null)} disabled={adding.saving}
                    className="flex-1 h-8 rounded-lg text-[12px] font-medium bg-white text-text-dark" style={{ border: '1px solid var(--color-border)' }}>Cancel</button>
                  <button onClick={upload} disabled={!adding.file || adding.saving}
                    className="flex-1 h-8 rounded-lg text-[12px] font-bold border-none bg-navy text-white"
                    style={{ opacity: !adding.file || adding.saving ? 0.5 : 1 }}>{adding.saving ? 'Uploading…' : 'Upload'}</button>
                </div>
              </div>
            )}

            {current && row(current, true)}
            {versions.length > 1 && (
              <>
                <div className="text-[10px] text-text-light mt-1">Earlier versions</div>
                {versions.slice(1).map(v => row(v, false))}
              </>
            )}
            {error && <div className="text-[11px] text-error">{error}</div>}
          </div>
        )}
    </div>
  );
}
