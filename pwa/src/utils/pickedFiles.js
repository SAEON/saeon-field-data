import { HEAD_BYTES, checkTable, maxFilesFor, fileLimitMessage, sameTableMessage } from './loggerTable.js';

// Which picked files may be added to a visit (the API checks the same again).
// already: number of files on the visit; known: [{ name, step }] for files on the visit whose table is known.
// Returns { allowed: [{ raw, step }], problems: [text] }. Over the file limit nothing is allowed.
export async function checkPickedFiles(picked, { family, already, known = [] }) {
  const max = maxFilesFor(family);
  if (already + picked.length > max) {
    const chose = picked.length > 1 ? ` You chose ${picked.length}.` : '';
    return { allowed: [], problems: [`${fileLimitMessage(family, already)}${chose}`] };
  }
  const allowed = [], problems = [], seen = [...known];
  for (const raw of picked) {
    // Campbell .dat and STOM .csv files (checkTable passes other files, e.g. HOBO .csv)
    if (!['dat', 'csv'].includes(String(raw.name).split('.').pop().toLowerCase())) { allowed.push({ raw, step: null }); continue; }
    let head = '';
    try { head = await raw.slice(0, HEAD_BYTES).text(); } catch { allowed.push({ raw, step: null }); continue; }
    const table = checkTable(raw.name, head, raw.size > HEAD_BYTES);
    if (!table.ok) { problems.push(`${raw.name}: ${table.message}`); continue; }
    const same = table.step != null && seen.find(f => f.step === table.step);
    if (same) { problems.push(`${raw.name}: ${sameTableMessage(table.step, same.name)}`); continue; }
    seen.push({ name: raw.name, step: table.step });
    allowed.push({ raw, step: table.step });
  }
  return { allowed, problems };
}
