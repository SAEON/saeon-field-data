// "← Back", styled like the profile button so it is easy to see and tap.
// variant "dark" sits on the navy header; "light" sits on white sheets (e.g. the visit detail sheet).
export default function BackButton({ onClick, label = 'Back', variant = 'dark' }) {
  const light = variant === 'light';
  return (
    <button
      onClick={onClick}
      aria-label={label}
      style={{
        display: 'flex', alignItems: 'center', gap: 6,
        height: 34, borderRadius: 20, padding: '0 12px 0 10px',
        background: light ? 'white' : 'rgba(255,255,255,0.18)',
        border: light ? '1.5px solid var(--color-border)' : '1.5px solid rgba(255,255,255,0.35)',
        color: light ? 'var(--color-text-dark)' : 'white', cursor: 'pointer', fontSize: 13, fontWeight: 600,
        flexShrink: 0,
      }}
    >
      <span aria-hidden="true" style={{ fontSize: 16, lineHeight: 1 }}>←</span>
      Back
    </button>
  );
}
