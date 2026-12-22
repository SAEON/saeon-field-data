// Build a CSV from a header row and data rows, and download it in the browser.
// Values with commas, quotes or line breaks are quoted; a BOM lets Excel read accents correctly.
export function toCsv(head, rows) {
  const cell = v => {
    if (v == null) return '';
    const s = String(v);
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [head, ...rows].map(r => r.map(cell).join(',')).join('\r\n');
}

export function downloadCsv(fileName, head, rows) {
  const blob = new Blob(['\uFEFF' + toCsv(head, rows)], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName.replace(/[^\w.-]+/g, '_');
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
