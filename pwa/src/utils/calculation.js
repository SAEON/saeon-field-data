// Per station type: what the station's calculation produces and where its usual causes of failure live.
// Met stations have no calculation (their readings are used as read).
export const CALCULATION = {
  rainfall:    { name: 'Rainfall calculation',    hint: "for example the station's rainfall settings" },
  groundwater: { name: 'Water level calculation', hint: 'for example the barologger assigned to the borehole or its dipper readings' },
};

export function calculationName(family) {
  return CALCULATION[family]?.name ?? 'Calculation';
}
