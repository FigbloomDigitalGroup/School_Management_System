/**
 * Kenyan mobile numbers for Celcom: `2547XXXXXXXX` or `2541XXXXXXXX`, digits only, no `+`. Returns null for anything else
 * (the text is then recorded as `invalid_number` and never sent).
 */
export function normaliseKenyaPhone(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  let digits = raw.replace(/\D+/g, "");
  if (digits.startsWith("00")) digits = digits.slice(2);
  if (/^254[71]\d{8}$/.test(digits)) return digits;
  if (/^0[71]\d{8}$/.test(digits)) return `254${digits.slice(1)}`;
  if (/^[71]\d{8}$/.test(digits)) return `254${digits}`;
  return null;
}

/** Every character but the last three hidden (the log is read by school administrators, not the numbers). */
export function maskPhone(phone: string): string {
  if (phone.length <= 3) return "*".repeat(phone.length);
  return `${"*".repeat(phone.length - 3)}${phone.slice(-3)}`;
}
