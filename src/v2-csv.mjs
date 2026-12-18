// Preserve the existing export schema for runs without V2.0.
export function appendV2(head, rows, history) {
  if (!history.some(s => s.demo?.ratios)) return;
  head.push('v2_scan_s','v2_reference_kmh','v2_all_slide','v2_force2');
  const fields = { ratios:'ratio_pct', flags:'slide', heavy:'heavy', recovering:'recover', faults:'feedback_fault' };
  for (let i=1; i<=4; i++) {
    for (const field of Object.values(fields)) head.push('axle'+i+'_v2_'+field);
  }
  const keys = Object.keys(fields);
  rows.forEach((row, n) => {
    const d = history[n].demo?.ratios ? history[n].demo : null;
    row.push(d?.time, d?.referenceKmh, d?.all, d?.force2);
    for (let i=0; i<4; i++) for (const key of keys) row.push(d?.[key]?.[i]);
  });
}
