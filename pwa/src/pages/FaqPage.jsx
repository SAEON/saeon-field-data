import { FAQ, SUPPORT_EMAIL } from '../content/faq.js';
import ProfileButton from '../auth/ProfileSheet.jsx';
import BackButton from '../components/BackButton.jsx';

const card = {
  background: 'white', border: '1px solid var(--color-border)', borderRadius: 12,
  display: 'flex', flexDirection: 'column',
};

// Help and FAQ page, opened from the home page and from "Help and FAQ" in the profile menu
export default function FaqPage({ onBack, backLabel = 'Back' }) {
  return (
    <div className="flex flex-col min-h-dvh" style={{ background: 'var(--color-surface)' }}>
      <header className="bg-navy h-14 flex items-center px-4 shrink-0">
        <BackButton onClick={onBack} label={backLabel} />
        <div className="flex-1 text-center text-white text-[17px] font-bold">Help and FAQ</div>
        <ProfileButton />
      </header>
      <main className="flex-1 overflow-y-auto w-full mx-auto" style={{ maxWidth: 720, padding: '16px 16px 32px' }}>
        <p style={{ fontSize: 13, color: 'var(--color-text-med)', margin: '0 0 12px' }}>
          Answers to common questions from the field. Tap a question to open it.
        </p>
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          {FAQ.map(item => (
            <details key={item.q} style={{ ...card, padding: '12px 14px' }}>
              <summary style={{ fontSize: 14, fontWeight: 500, color: 'var(--color-text-dark)', cursor: 'pointer' }}>{item.q}</summary>
              <p style={{ fontSize: 13, lineHeight: 1.5, color: 'var(--color-text-med)', margin: '8px 0 0' }}>{item.a}</p>
            </details>
          ))}
        </div>

        <section style={{ ...card, padding: 16, gap: 6, marginTop: 20 }}>
          <h2 style={{ fontSize: 15, fontWeight: 700, color: 'var(--color-text-dark)', margin: 0 }}>Still stuck?</h2>
          <p style={{ fontSize: 13, color: 'var(--color-text-med)', margin: 0 }}>
            Email the data science team. Include the date, the station, what you were doing and what went wrong.
          </p>
          <span style={{ fontSize: 13, fontWeight: 700, color: 'var(--color-navy)', wordBreak: 'break-all', userSelect: 'all' }}>
            {SUPPORT_EMAIL}
          </span>
        </section>
      </main>
    </div>
  );
}
