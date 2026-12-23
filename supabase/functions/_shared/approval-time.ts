// Approvals are due at 10 AM Central on a Friday and at noon Central Monday-Thursday
// (a deadline never falls on a weekend). Mirrors approvalTime() in src/intake-shared.js.
export function approvalTime(iso: string): string {
  return new Date(`${iso}T00:00:00Z`).getUTCDay() === 5 ? '10:00 AM CST' : '12:00 PM CST';
}
