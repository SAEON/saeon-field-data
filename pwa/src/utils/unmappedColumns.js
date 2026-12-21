// One wording for column names a logger file has that FDS does not recognise yet
export function unmappedText(names) {
  const list = Array.isArray(names) ? names : [];
  if (list.length === 0) return 'Columns not recognised';
  const shown = list.slice(0, 2).join(', ');
  return `Columns not recognised: ${shown}${list.length > 2 ? ` +${list.length - 2}` : ''}`;
}
