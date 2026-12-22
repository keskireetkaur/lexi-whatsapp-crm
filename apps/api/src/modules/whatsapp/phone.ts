/**
 * Turns a phone number into one standard form (E.164, like +919876543210) so the same
 * person is always recognised as the same customer, however the number was written.
 *
 * WhatsApp sends numbers as digits with the country code and no "+" (e.g. 919876543210).
 * Returns undefined when the input cannot be a real international number.
 */
export function normalizePhone(input: unknown): string | undefined {
  if (typeof input !== 'string' && typeof input !== 'number') return undefined;
  let digits = String(input).replace(/\D/g, '');
  if (digits.startsWith('00')) digits = digits.slice(2); // 00 91 ... is the same as +91 ...
  // E.164: at most 15 digits, and a country code never starts with 0.
  if (digits.length < 8 || digits.length > 15 || digits.startsWith('0')) return undefined;
  return `+${digits}`;
}
