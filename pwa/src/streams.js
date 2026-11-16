// Monitoring streams shown on the landing page. A stream is a station data family:
// every tab inside a stream shows only that family's stations, visits and data.
// `icon` is the same symbol the station list and History use for that family.
// To add a stream, add an entry here. An entry with `comingSoon: true` shows as a
// "Coming soon" strip on Home and cannot be opened.

export const STREAMS = [
  {
    id: 'rainfall', family: 'rainfall', icon: '≀',
    label: 'Rain gauges',
    description: 'Rainfall stations and field visits.',
  },
  {
    id: 'met', family: 'met', icon: '△',
    label: 'Meteorological',
    description: 'Meteorological station visits and instrument checks.',
  },
  {
    id: 'groundwater', family: 'groundwater', icon: '⊥',
    label: 'Groundwater',
    description: 'Boreholes, barologgers and field records.',
  },
];

// Visit status of a station against its own visit interval (30 days when none is set).
// Used by Home and Analytics so both count overdue stations the same way.
export const DEFAULT_FREQUENCY = 30;
export const STATUS_ORDER = { 'Never visited': 0, 'Overdue': 1, 'Due soon': 2, 'Current': 3 };
export const isLate = status => status === 'Overdue' || status === 'Never visited';

export function daysSinceVisit(station) {
  if (station?.days_since_visit != null) return station.days_since_visit;
  if (!station?.last_visited_at) return null;
  return Math.floor((Date.now() - new Date(station.last_visited_at).getTime()) / 86400000);
}

export function stationStatus(station) {
  const days = daysSinceVisit(station);
  if (days == null) return 'Never visited';
  const ratio = days / (Number(station.visit_frequency_days) || DEFAULT_FREQUENCY);
  return ratio >= 1 ? 'Overdue' : ratio >= 0.75 ? 'Due soon' : 'Current';
}

export function streamById(id) {
  return STREAMS.find(s => s.id === id) ?? null;
}

export function streamForFamily(family) {
  return STREAMS.find(s => !s.comingSoon && s.family === family) ?? null;
}
