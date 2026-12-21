// A short message with one OK button, e.g. why a file cannot be added
export default function NoticeSheet({ title, lines, onClose }) {
  return (
    <div className="back-sheet-overlay">
      <div className="back-sheet" role="alertdialog" aria-modal="true" aria-labelledby="notice-title">
        <div id="notice-title" className="text-[15px] font-bold text-text-dark mb-2">{title}</div>
        {lines.map((line, i) => (
          <div key={i} className="text-[12px] text-text-med mb-2 leading-relaxed">{line}</div>
        ))}
        <button onClick={onClose} className="cta-btn mt-3">OK</button>
      </div>
    </div>
  );
}
