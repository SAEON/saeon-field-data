// Turns the error-file list into what the Errors tab shows: one item per file that could not be read,
// and one item per station whose calculation (rainfall totals or groundwater levels) failed —
// that error is set on every read file at the station.
export function groupErrors(files) {
  const items = [];
  const stations = new Map();
  for (const f of files || []) {
    if (f.error_type !== 'calculation') { items.push({ kind: 'file', key: `f${f.id}`, file: f }); continue; }
    let s = stations.get(f.station_id);
    if (!s) {
      s = { kind: 'station', key: `s${f.station_id}`, station_id: f.station_id, station_name: f.station_name,
            data_family: f.data_family, error: f.rainfall_error, files: [], technician_ids: new Set() };
      stations.set(f.station_id, s);
      items.push(s);
    }
    s.files.push(f);
    s.technician_ids.add(f.technician_id);
  }
  return items;
}
