// Date rules shared by send-prestige-order (the email/order record) and prestige-schedule
// (the public line-up page), so both always agree on in-hand date and rush.

// Vendor requires the in-hand date to be 2 business days (Mon-Fri) before the
// event. Mirrors subtractBusinessDays() in src/orderSummaryPdf.js.
export function subtractBusinessDays(y: number, m: number, d: number, n: number): Date {
  const dt = new Date(Date.UTC(y, m - 1, d));
  while (n > 0) {
    dt.setUTCDate(dt.getUTCDate() - 1);
    const dow = dt.getUTCDay();
    if (dow !== 0 && dow !== 6) n--;
  }
  return dt;
}

// In-hand date (event date - 2 business days) as YYYY-MM-DD, or '' when the
// project has no event date.
export function inHandDateIso(iso: string): string {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return '';
  return subtractBusinessDays(+m[1], +m[2], +m[3], 2).toISOString().slice(0, 10);
}

// Rush = sent inside the standard approval window: the event (moved back to the
// preceding Friday if Sat/Sun/Mon) is less than 17 days away, 24 for Canada (an
// extra week for customs). Mirrors calcEffectiveDeadline() in src/intake-shared.js.
// Compared in UTC against `refIso` (YYYY-MM-DD, default today) - pass the approval date to
// judge an order by when it was approved rather than today.
export function isRush(iso: string, country = 'US', refIso?: string, savedDeadline?: string | null): boolean {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  if (!m) return false;
  const dt = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  const back = { 6: 1, 0: 2, 1: 3 }[dt.getUTCDay() as 0 | 1 | 6] ?? 0;
  dt.setUTCDate(dt.getUTCDate() - back - 17 - (country === 'CA' ? 7 : 0));
  // A deadline never falls on a weekend: move to the Friday before.
  dt.setUTCDate(dt.getUTCDate() - ({ 6: 1, 0: 2 }[dt.getUTCDay() as 0 | 6] ?? 0));
  // An order's saved deadline wins over the computed one.
  return (refIso || new Date().toISOString().slice(0, 10)) > (savedDeadline || dt.toISOString().slice(0, 10));
}
