// Replace a file that has errors with a corrected copy. The server removes the old file and its readings,
// reads the new one, and recalculates the station's results.
// Picking a file opens a confirmation sheet; problems (e.g. wrong file type) are shown there so another file can be chosen.
import { useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { replaceFile } from '../services/api.js';
import { MISMATCH_LEAD } from '../utils/fileIdentity.js';
import { HEAD_BYTES, checkTable } from '../utils/loggerTable.js';

// File picker filter per station type; the server enforces the same rule.
const ACCEPT = { met: '.dat,.csv', rainfall: '.csv', groundwater: '.xle' };

function formatSize(bytes) {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export default function ReplaceFileButton({ file, family, onReplaced, className, style, label = 'Replace' }) {
  const input = useRef(null);
  const [picked, setPicked] = useState(null);   // the corrected file waiting for confirmation
  const [busy,   setBusy]   = useState(false);
  const [error,  setError]  = useState(null);
  const [askStation, setAskStation] = useState(null);   // the server asks whether the file belongs to this station

  function choose() { input.current?.click(); }

  async function handlePick(e) {
    const f = e.target.files?.[0];
    e.target.value = '';   // allow choosing the same name again
    if (!f) return;
    setError(null);
    setAskStation(null);
    setPicked(f);
    // Campbell .dat and STOM .csv files: only five-minute, 10-minute, hourly and daily tables (the server checks the same again)
    if (['dat', 'csv'].includes(f.name.split('.').pop().toLowerCase())) {
      const head  = await f.slice(0, HEAD_BYTES).text().catch(() => null);
      const table = head == null ? null : checkTable(f.name, head, f.size > HEAD_BYTES);
      if (table && !table.ok) setError(table.message);
    }
  }

  function close() {
    if (busy) return;
    setPicked(null);
    setError(null);
    setAskStation(null);
  }

  async function confirm(confirmStation = false) {
    setBusy(true);
    setError(null);
    try {
      const created = await replaceFile(file.id, picked, { confirmStation });
      setPicked(null);
      setAskStation(null);
      onReplaced?.(created);
    } catch (err) {
      if (err?.status === 409 && String(err.message || '').startsWith(MISMATCH_LEAD)) setAskStation(err.message);
      else setError(err.message || 'The file could not be replaced. Please try again.');
    } finally {
      setBusy(false);
    }
  }

  const btn = { height: 48, fontSize: 13 };

  return (
    <>
      <input ref={input} type="file" hidden accept={ACCEPT[family]} onChange={handlePick} />
      <button type="button" onClick={choose}
        title="Upload the corrected file in place of this one"
        className={className} style={style}>
        {label}
      </button>

      {picked && createPortal(
        <div className="back-sheet-overlay" onClick={close}>
          <div className="back-sheet" onClick={e => e.stopPropagation()} role="dialog" aria-modal="true" aria-labelledby="replace-title">
            <div id="replace-title" className="text-[14px] font-bold text-text-dark mb-3">Replace file?</div>

            <div className="rounded-xl mb-3" style={{ border: '1px solid var(--color-border)' }}>
              <div className="px-3 py-2.5" style={{ borderBottom: '1px solid var(--color-border)' }}>
                <div className="text-[11px] text-text-light mb-0.5">Remove</div>
                <div className="text-[12px] font-medium text-text-dark break-all">{file.original_name}</div>
              </div>
              <div className="px-3 py-2.5">
                <div className="text-[11px] text-text-light mb-0.5">Upload instead</div>
                <div className="text-[12px] font-medium text-text-dark break-all">{picked.name}</div>
                <div className="text-[11px] text-text-light">{formatSize(picked.size)}</div>
              </div>
            </div>

            <div className="text-[12px] text-text-med leading-relaxed mb-4">
              This will replace current file and data read from it.
            </div>

            {error && (
              <div className="text-[12px] text-error leading-relaxed mb-4">{error}</div>
            )}
            {askStation && (
              <div className="rounded-lg px-2.5 py-1.5 text-[12px] font-medium leading-relaxed mb-4"
                style={{ background: '#FFF3E0', color: '#E65100', border: '1px solid #E6510033' }}>
                {askStation}
              </div>
            )}

            <div className="flex gap-2.5">
              <button onClick={close} disabled={busy}
                className="flex-1 border-[1.5px] border-border rounded-xl bg-white text-text-med font-medium" style={btn}>
                Cancel
              </button>
              {askStation ? (
                <button onClick={() => confirm(true)} disabled={busy}
                  className="flex-1 rounded-xl text-white font-medium border-none"
                  style={{ ...btn, background: 'var(--color-navy)', opacity: busy ? 0.6 : 1 }}>
                  {busy ? 'Replacing…' : 'Yes, upload here'}
                </button>
              ) : error ? (
                <button onClick={choose} disabled={busy}
                  className="flex-1 rounded-xl text-white font-medium border-none"
                  style={{ ...btn, background: 'var(--color-navy)' }}>
                  Choose another file
                </button>
              ) : (
                <button onClick={() => confirm(false)} disabled={busy}
                  className="flex-1 rounded-xl text-white font-medium border-none"
                  style={{ ...btn, background: 'var(--color-navy)', opacity: busy ? 0.6 : 1 }}>
                  {busy ? 'Replacing…' : 'Replace file'}
                </button>
              )}
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
}
