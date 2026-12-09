// Per station type: the name of the station's calculation.
// Met stations have no calculation (their readings are used as read).
export const CALCULATION = {
  rainfall:    { name: 'Rainfall calculation' },
  groundwater: { name: 'Water level calculation' },
};

export function calculationName(family) {
  return CALCULATION[family]?.name ?? 'Calculation';
}
