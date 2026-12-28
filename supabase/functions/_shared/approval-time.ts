// Approvals are due at 10 AM Central on a Friday and at noon Central Monday-Thursday
// (a deadline never falls on a weekend). Mirrors approvalTime() in src/intake-shared.js.
// '' for a weekend date: only deadlines saved before the weekend rule have one, and they carry no time.
export function approvalTime(iso: string): string {
  const dow = new Date(`${iso}T00:00:00Z`).getUTCDay();
  if (dow === 0 || dow === 6) return '';
  return dow === 5 ? '10:00 AM CT' : '12:00 PM CT';
}

export function atApprovalTime(iso: string): string {
  return approvalTime(iso) ? ` at ${approvalTime(iso)}` : '';
}
